"""Check lock commands from the HTTP reply to the cached state.

The tests run the shipped request, reply and lock parsers, the entity's command
and the coordinator's update together. Only the HTTP transport and Home Assistant's
framework are synthetic, so no gateway, account or lock is involved.
"""
from __future__ import annotations

import ast
import json
from datetime import datetime
from pathlib import Path
from types import SimpleNamespace
from typing import Any
import unittest
from urllib.parse import quote

ROOT = Path(__file__).parents[1] / "custom_components/eufy_event_gateway"
STAMP = "2026-12-27T00:00:00.000Z"
E30 = {"serial": "e30", "name": "Side door", "model": "T85F1", "state": "unlocked", "available": True,
       "batteryPercent": 75, "stateObservedAt": STAMP}
CLASSIC = {"serial": "classic", "name": "Front door", "model": "T8520", "state": "unlocked", "available": True,
           "batteryPercent": 70, "stateObservedAt": STAMP, "readOnly": True, "observationSource": "cloud_inventory",
           "controlSupported": True}
OTHER = {**CLASSIC, "serial": "other", "name": "Back door", "model": "T8502"}


def load(file: str, classes: dict[str, set[str] | None], namespace: dict[str, Any]) -> dict[str, Any]:
    """Compile shipped classes without their framework bases, keeping only the named methods where given."""
    kept = []
    for node in ast.parse((ROOT / file).read_text()).body:
        if not isinstance(node, ast.ClassDef) or node.name not in classes:
            continue
        names = classes[node.name]
        if names is not None:
            node.bases = []
            node.body = [item for item in node.body if isinstance(item, (ast.FunctionDef, ast.AsyncFunctionDef)) and item.name in names]
        kept.append(node)
    future = ast.ImportFrom(module="__future__", names=[ast.alias(name="annotations")], level=0)
    exec(compile(ast.fix_missing_locations(ast.Module(body=[future, *kept], type_ignores=[])), file, "exec"), namespace)
    return namespace


class TransportError(Exception):
    """Stand in for the HTTP library's status error."""

    def __init__(self, status: int) -> None:
        """Keep the only fact that the client reads."""
        super().__init__(status)
        self.status = status


class LockCommandReplyTest(unittest.IsolatedAsyncioTestCase):
    """Keep every reply tied to the lock, model and state that were requested."""

    def setUp(self) -> None:
        """Connect the shipped client, coordinator update and entity around one synthetic reply."""
        self.reply: tuple[int, Any] = (200, {})
        self.sent: list[tuple[str, str, Any]] = []
        owner = self

        class Response:
            """Return the test's status and body as an HTTP response would."""

            def __init__(self) -> None:
                self.status, self.text = owner.reply[0], json.dumps(owner.reply[1])

            async def __aenter__(self) -> Response:
                return self

            async def __aexit__(self, *_args: object) -> bool:
                return False

            async def json(self) -> Any:
                """Decode the body as sent."""
                return json.loads(self.text)

            def raise_for_status(self) -> None:
                """Raise for an error status, as the HTTP library does."""
                if self.status >= 400:
                    raise TransportError(self.status)

        def request(verb: str, url: str, **kwargs: Any) -> Response:
            self.sent.append((verb, url, kwargs.get("json")))
            return Response()

        client = load("client.py", {"GatewayClientError": None, "GatewayAuthenticationError": None, "GatewayClient": {
            "__init__", "_url", "_json", "_raise_for_status", "_lock_state", "_lock_confirmed", "set_lock_state"}},
            {"ClientError": TransportError, "ClientResponseError": TransportError, "ClientTimeout": lambda total: total,
             "quote": quote, "datetime": datetime})
        coordinator = load("coordinator.py", {"EufyGatewayCoordinator": {"async_set_lock"}}, {})["EufyGatewayCoordinator"]()
        coordinator.client = client["GatewayClient"](SimpleNamespace(request=request), "http://synthetic")
        coordinator.cameras, coordinator.stations, coordinator.sensors = {}, {}, {}
        coordinator.locks = {lock["serial"]: dict(lock) for lock in (E30, CLASSIC, OTHER)}
        coordinator._sync_device_names = lambda _data: None
        coordinator.async_set_updated_data = lambda data: setattr(coordinator, "locks", data["locks"])
        self.coordinator = coordinator
        self.entity = load("lock.py", {"EufySmartLock": {"_set_locked"}},
                           {"GatewayClientError": client["GatewayClientError"], "HomeAssistantError": RuntimeError})["EufySmartLock"]

    async def act(self, serial: str, locked: bool, status: int, body: Any) -> None:
        """Send one command through the entity and give it the chosen reply."""
        self.reply = (status, body)
        entity = self.entity()
        entity.serial, entity.coordinator = serial, self.coordinator
        entity.lock_state = self.coordinator.locks.get(serial, {})
        await entity._set_locked(locked)

    @staticmethod
    def confirmed(lock: dict[str, Any], state: str, /, **proof: Any) -> dict[str, Any]:
        """Author a complete gateway reply for one standalone lock."""
        return {**lock, "state": state, "confirmation": {"serial": lock["serial"], "state": state, "authenticated": True,
                                                         "reportedAt": 1_800_000_001, "requestedAt": 1_800_000_000, **proof}}

    async def test_refusal_and_unsent_commands_raise_and_keep_the_cached_state(self) -> None:
        """The gateway says that the bolt did not move, so the last reading still stands."""
        before = dict(self.coordinator.locks)
        for serial in ("classic", "e30"):
            for code, status in (("refused", 409), ("busy", 409), ("rate_limited", 429), ("unavailable", 503), ("disabled", 409)):
                with self.subTest(serial=serial, code=code), self.assertRaisesRegex(RuntimeError, "synthetic reason"):
                    await self.act(serial, True, status, {"error": "synthetic reason", "code": code})
                self.assertEqual(self.coordinator.locks, before)

    async def test_unknown_outcome_makes_only_that_lock_unavailable(self) -> None:
        """The bolt may have moved, so no old state may remain, and no other lock changes."""
        before = dict(self.coordinator.locks)
        for serial in ("classic", "e30"):
            for body in ({"error": "synthetic reason", "code": "outcome_unknown"}, {"error": "synthetic reason", "code": "unexpected"}, {}):
                self.coordinator.locks = dict(before)
                with self.subTest(serial=serial, body=body), self.assertRaises(RuntimeError):
                    await self.act(serial, True, 409, body)
                self.assertEqual(self.coordinator.locks, {**before, serial: {**before[serial], "state": "unknown", "available": False}})

    async def test_wrong_model_serial_or_state_fails_without_updating_another_lock(self) -> None:
        """A valid reply about something else is no answer to this command."""
        before = dict(self.coordinator.locks)
        locked = self.confirmed(CLASSIC, "locked")
        cases = {
            "E30 reply to a standalone command": ("classic", {**E30, "state": "locked"}),
            "E30 profile with the standalone serial": ("classic", {**E30, "serial": "classic", "state": "locked"}),
            "another standalone model": ("classic", {**locked, "model": "T8502"}),
            "another standalone lock": ("classic", self.confirmed(OTHER, "locked")),
            "another serial": ("classic", {**locked, "serial": "other"}),
            "unmoved standalone lock": ("classic", self.confirmed(CLASSIC, "unlocked")),
            "unknown standalone state": ("classic", {**locked, "state": "unknown"}),
            "standalone reply to an E30 command": ("e30", locked),
            "standalone profile with the E30 serial": ("e30", {**locked, "serial": "e30"}),
            "another E30": ("e30", {**E30, "serial": "other", "state": "locked"}),
            "unmoved E30": ("e30", E30),
            "missing lock": ("e30", None),
        }
        for name, (serial, lock) in cases.items():
            self.coordinator.locks = dict(before)
            with self.subTest(name), self.assertRaises(RuntimeError):
                await self.act(serial, True, 200, {"lock": lock})
            self.assertEqual(self.coordinator.locks, {**before, serial: {**before[serial], "state": "unknown", "available": False}}, name)

    async def test_standalone_success_needs_complete_proof(self) -> None:
        """Home Assistant repeats every gateway check before it reports success."""
        good = self.confirmed(CLASSIC, "locked")
        before = dict(self.coordinator.locks)
        for change in ({"reportedAt": 1_799_999_000}, {"reportedAt": 1_800_000_000}, {"reportedAt": None}, {"reportedAt": "1800000001"},
                       {"reportedAt": True}, {"requestedAt": None}, {"requestedAt": 0}, {"serial": "other"}, {"state": "unlocked"},
                       {"authenticated": False}, {"authenticated": None}):
            with self.subTest(proof=change), self.assertRaises(RuntimeError):
                await self.act("classic", True, 200, {"lock": self.confirmed(CLASSIC, "locked", **change)})
        for change in ({"available": False}, {"confirmation": None}, {"controlSupported": None}):
            with self.subTest(lock=change), self.assertRaises(RuntimeError):
                await self.act("classic", True, 200, {"lock": {**good, **change}})
        self.coordinator.locks = dict(before)
        for state in ("locked", "unlocked"):
            await self.act("classic", state == "locked", 200, {"lock": self.confirmed(CLASSIC, state)})
            self.assertEqual(self.coordinator.locks, {**before, "classic": {**CLASSIC, "state": state}})

    async def test_e30_commands_still_succeed_without_standalone_proof(self) -> None:
        """The E30 keeps its own confirmed readback."""
        before = dict(self.coordinator.locks)
        for state in ("locked", "unlocked"):
            await self.act("e30", state == "locked", 200, {"lock": {**E30, "state": state}})
            self.assertEqual(self.coordinator.locks, {**before, "e30": {**E30, "state": state}})
            self.assertEqual(self.sent[-1], ("POST", "http://synthetic/api/locks/e30/state", {"locked": state == "locked"}))

    async def test_unknown_model_sends_nothing(self) -> None:
        """Without a model there is no way to choose the checks, so the bolt must not move."""
        before = dict(self.coordinator.locks)
        with self.assertRaises(RuntimeError):
            await self.act("removed", True, 200, {"lock": E30})
        self.assertEqual((self.sent, self.coordinator.locks), ([], before))


if __name__ == "__main__":
    unittest.main()
