"""Check lock commands from the HTTP reply to the cached state.

The tests run the shipped request, reply and lock parsers, the entity's command
and the coordinator's update together. Only the HTTP transport and Home Assistant's
framework are synthetic, so no gateway, account or lock is involved.
"""
from __future__ import annotations

import ast
import asyncio
import json
from datetime import datetime, timedelta, timezone
from pathlib import Path
from types import SimpleNamespace
from typing import Any
import unittest
from urllib.parse import quote

ROOT = Path(__file__).parents[1] / "custom_components/eufy_event_gateway"
NOW = datetime(2026, 12, 27, tzinfo=timezone.utc)
STAMP = "2026-12-27T00:00:00.000Z"

# A command leaves part way through a second and its reply arrives ten seconds later.
SENT = NOW + timedelta(milliseconds=400)
RECEIVED = SENT + timedelta(seconds=10)
E30 = {"serial": "e30", "name": "Side door", "model": "T85F1", "state": "unlocked", "available": True,
       "batteryPercent": 75, "stateObservedAt": STAMP}
CLASSIC = {"serial": "classic", "name": "Front door", "model": "T8520", "state": "unlocked", "available": True,
           "batteryPercent": 70, "stateObservedAt": STAMP, "readOnly": True, "observationSource": "cloud_inventory",
           "controlSupported": True}
OTHER = {**CLASSIC, "serial": "other", "name": "Back door", "model": "T8502"}


class FrozenClock(datetime):
    """Move only when a test request is sent or answered, so every age is exact."""

    current = SENT

    @classmethod
    def now(cls, tz: Any = None) -> datetime:
        """Return the test's current time."""
        return cls.current.astimezone(tz)


def seconds(moment: datetime, offset: int = 0) -> int:
    """Return the whole Unix second of a moment, moved by some seconds, as the gateway writes it."""
    return int(moment.timestamp()) + offset


def stamp(moment: datetime) -> str:
    """Write a moment as the gateway writes observation times."""
    return moment.isoformat().replace("+00:00", "Z")


def load(file: str, classes: dict[str, set[str] | None], namespace: dict[str, Any]) -> dict[str, Any]:
    """Compile shipped classes or functions without framework bases, keeping only the named methods where given."""
    kept = []
    for node in ast.parse((ROOT / file).read_text()).body:
        if isinstance(node, ast.Assign) and getattr(node.targets[0], "id", None) == "LOCK_SETTING_GROUPS":
            kept.append(node)
        if not isinstance(node, (ast.ClassDef, ast.FunctionDef)) or node.name not in classes:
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
        self.failure: Exception | None = None
        self.answered = asyncio.Event()
        self.answered.set()
        FrozenClock.current = SENT
        owner = self

        class Response:
            """Return the test's status and body as an HTTP response would. Bytes are sent as they are."""

            def __init__(self) -> None:
                self.status, body = owner.reply
                self.body = body if isinstance(body, (bytes, Exception)) else json.dumps(body).encode()

            async def __aenter__(self) -> Response:
                await owner.answered.wait()
                FrozenClock.current = RECEIVED
                return self

            async def __aexit__(self, *_args: object) -> bool:
                return False

            async def json(self) -> Any:
                """Read and decode the raw body. The HTTP library returns None for an empty one."""
                if isinstance(self.body, Exception):
                    raise self.body
                return json.loads(self.body.decode("utf-8")) if self.body.strip() else None

            def raise_for_status(self) -> None:
                """Raise for an error status, as the HTTP library does."""
                if self.status >= 400:
                    raise TransportError(self.status)

        def request(verb: str, url: str, **kwargs: Any) -> Response:
            self.sent.append((verb, url, kwargs.get("json")))
            FrozenClock.current = SENT + timedelta(milliseconds=100)
            if isinstance(owner.failure, Exception):
                raise owner.failure
            return Response()

        client = load("client.py", {"lock_reading_is_current": None, "lock_setting_is_current": None, "keep_newer_lock_facts": None, "lock_fact_time": None,
                                    "doubt_lock_facts": None, "settle_lock_facts": None, "keep_latest_lock_facts": None, "latest_lock_facts": None, "lock_time_is_impossible": None, "GatewayClientError": None, "GatewayAuthenticationError": None, "GatewayClient": {
            "__init__", "_url", "_json", "_raise_for_status", "_lock_state", "_lock_confirmed", "set_lock_state",
            "set_lock_setting"}},
            {"ClientError": TransportError, "ClientResponseError": TransportError, "ClientTimeout": lambda total: total,
             "quote": quote, "datetime": FrozenClock, "timezone": timezone})
        coordinator = load("coordinator.py", {"EufyGatewayCoordinator": {"async_set_lock", "async_doubt_lock", "_outdate_reading", "lock_doubt_counts", "async_confirm_lock", "_settle_lock", "_apply_event"}},
                           {name: client[name] for name in ("GatewayClientError", "keep_newer_lock_facts", "doubt_lock_facts", "settle_lock_facts",
                                                          "keep_latest_lock_facts", "latest_lock_facts")})["EufyGatewayCoordinator"]()
        coordinator.client = client["GatewayClient"](SimpleNamespace(request=request), "http://synthetic")
        coordinator.cameras, coordinator.stations, coordinator.sensors = {}, {}, {}
        coordinator.locks = {lock["serial"]: dict(lock) for lock in (E30, CLASSIC, OTHER)}
        coordinator._sync_device_names, coordinator._lock_events, coordinator._lock_inventories = lambda _data: None, {}, 0
        coordinator._lock_doubts, coordinator._lock_doubt_counts, coordinator._lock_latest = {}, {}, {}
        coordinator.async_set_updated_data = lambda data: setattr(coordinator, "locks", data["locks"])
        self.coordinator = coordinator
        self.error = client["GatewayClientError"]
        entities = load("lock.py", {"EufyLockEntity": {"lock_state"}, "EufySmartLock": {"async_lock", "async_unlock", "_operate", "_set_locked"},
                                    "EufyLockSettingEntity": {"async_set_setting"}},
                        {"asyncio": asyncio, "GatewayClientError": self.error, "HomeAssistantError": RuntimeError})
        self.entity, self.setting_entity = entities["EufySmartLock"], entities["EufyLockSettingEntity"]

        # Both entities read the coordinator's current record, as they do in Home Assistant.
        self.entity.lock_state = self.setting_entity.lock_state = entities["EufyLockEntity"].lock_state

        class CoordinatorEntity:
            """Stand in for a connected Home Assistant coordinator entity."""

            available = True

            def __class_getitem__(cls, _item: Any) -> type:
                return cls

            def __init__(self, coordinator: Any) -> None:
                self.coordinator = coordinator

        shipped = load("lock.py", {"EufyLockEntity": None, "EufySmartLock": None, "EufyLockSettingEntity": None}, {
            "CoordinatorEntity": CoordinatorEntity, "LockEntity": type("LockEntity", (), {}), "EufyGatewayCoordinator": object, "EntityCategory": SimpleNamespace(CONFIG="config"),
            **{name: client[name] for name in ("lock_reading_is_current", "lock_setting_is_current")}})
        self.shipped_lock_entity, self.shipped_setting_entity = shipped["EufySmartLock"], shipped["EufyLockSettingEntity"]

    async def act(self, serial: str, locked: bool, status: int, body: Any) -> None:
        """Send one command through the entity and give it the chosen reply."""
        FrozenClock.current = SENT
        self.reply = (status, body)
        entity = self.make_entity(serial)
        await (entity.async_lock() if locked else entity.async_unlock())

    def make_entity(self, serial: str) -> Any:
        """Create one idle entity that records the indicators it shows as (locking, unlocking)."""
        entity = self.entity()
        entity.serial, entity.coordinator, entity.shown = serial, self.coordinator, []
        entity._attr_is_locking = entity._attr_is_unlocking = None
        entity.async_write_ha_state = lambda: entity.shown.append((bool(entity._attr_is_locking), bool(entity._attr_is_unlocking)))
        return entity

    @staticmethod
    def confirmed(lock: dict[str, Any], state: str, /, **proof: Any) -> dict[str, Any]:
        """Author a complete gateway reply for one standalone lock, read just before the reply arrives."""
        return {**lock, "state": state, "stateObservedAt": stamp(RECEIVED - timedelta(seconds=1)), "confirmation": {"serial": lock["serial"], "state": state, "authenticated": True,
                                                         "reportedAt": seconds(SENT, 5), "requestedAt": seconds(SENT, 3), **proof}}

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
                self.restore(before)
                with self.subTest(serial=serial, body=body), self.assertRaises(RuntimeError):
                    await self.act(serial, True, 409, body)
                self.assertEqual(self.coordinator.locks, {**before, serial: {**before[serial], "state": "unknown", "available": False}})

    # Every reply that can be lost or unreadable after the gateway received the command.
    UNREADABLE = {
        "malformed JSON": b'{"lock": {"serial": ',
        "text that is not JSON": b"<html>proxy</html>",
        "bytes that are not text": b"\xff\xfe\x00{",
        "empty body": b"",
        "wrong JSON shape": b'["locked"]',
        "JSON null": b"null",
        "no lock": b"{}",
        "lock of the wrong shape": b'{"lock": "locked"}',
        "timeout while reading": TimeoutError(),
        "connection dropped while reading": TransportError(200),
    }

    async def test_unreadable_reply_after_a_command_is_an_unknown_outcome(self) -> None:
        """An HTTP 200 without a usable body may follow a moved bolt, so the old state must go."""
        before = dict(self.coordinator.locks)
        for serial in ("e30", "classic"):
            for locked in (True, False):
                for name, body in self.UNREADABLE.items():
                    with self.subTest(name, serial=serial, locked=locked):
                        self.restore(before)
                        self.sent, self.reply = [], (200, body)
                        entity = self.make_entity(serial)
                        with self.assertRaises(RuntimeError) as raised:
                            await (entity.async_lock() if locked else entity.async_unlock())
                        self.assertIsInstance(raised.exception.__cause__, self.error)
                        self.assertEqual(raised.exception.__cause__.code, "outcome_unknown")
                        self.assertEqual(len(self.sent), 1)
                        self.assertEqual(self.coordinator.locks, {**before, serial: {**before[serial], "state": "unknown", "available": False}})
                        self.assertEqual(entity.shown, [(locked, not locked), (False, False)])

    async def test_lost_or_undecodable_replies_carry_the_unknown_outcome_code(self) -> None:
        """Callers can tell an uncertain command from a refused one without reading the message."""
        client = self.coordinator.client
        for name in ("malformed JSON", "bytes that are not text", "empty body", "wrong JSON shape", "timeout while reading", "connection dropped while reading"):
            self.reply = (200, self.UNREADABLE[name])
            for command in (client.set_lock_state("e30", True, "T85F1"), client.set_lock_state("classic", True, "T8520"),
                            client.set_lock_setting("e30", "autoLock", True)):
                with self.subTest(name), self.assertRaises(self.error) as raised:
                    await command
                self.assertEqual(raised.exception.code, "outcome_unknown")

    async def test_connection_that_fails_before_a_reply_is_an_unknown_outcome(self) -> None:
        """The request may have arrived even when no response starts."""
        before = dict(self.coordinator.locks)
        for failure in (TimeoutError(), TransportError(0)):
            self.failure = failure
            self.restore(before)
            with self.subTest(failure=failure), self.assertRaises(RuntimeError):
                await self.make_entity("e30").async_lock()
            self.assertEqual(self.coordinator.locks, {**before, "e30": {**E30, "state": "unknown", "available": False}})

    async def test_unreadable_setting_reply_clears_only_the_settings(self) -> None:
        """An uncertain setting says nothing about the bolt, so its last reading stays."""
        for name, body in self.UNREADABLE.items():
            with self.subTest(name):
                await self.setting_fails_as_unknown("autoLock", True, (200, body))

    # Failures that name no known category, as a proxy in front of the gateway would send.
    UNNAMED = {
        "gateway timeout page": (504, b"<html>timeout</html>"),
        "bad gateway without a body": (502, b""),
        "server error without a code": (500, {"error": "synthetic reason"}),
        "unknown code": (409, {"error": "synthetic reason", "code": "unexpected"}),
        "conflict without details": (409, {}),
        "request timeout": (408, b""),
    }

    async def test_unnamed_failure_after_a_command_is_an_unknown_outcome(self) -> None:
        """The gateway may have passed the command on before something else failed."""
        before = dict(self.coordinator.locks)
        for name, reply in self.UNNAMED.items():
            for serial in ("e30", "classic"):
                for locked in (True, False):
                    with self.subTest(name, serial=serial, locked=locked):
                        self.restore(before)
                        self.sent = []
                        with self.assertRaises(RuntimeError) as raised:
                            await self.act(serial, locked, *reply)
                        self.assertEqual((raised.exception.__cause__.code, raised.exception.__cause__.status, len(self.sent)), ("outcome_unknown", reply[0], 1))
                        self.assertEqual(self.coordinator.locks, {**before, serial: {**before[serial], "state": "unknown", "available": False}})
            self.restore(before)
            with self.subTest(name, setting="autoLock"):
                await self.setting_fails_as_unknown("autoLock", True, reply)

    # Answers that the gateway gives before it contacts the lock.
    REJECTED = {
        "invalid request": (400, {"error": "Invalid lock request"}),
        "unknown lock": (404, {"error": "Lock not found"}),
        "wrong content type": (415, {"error": "Lock operations require application/json"}),
        "read-only profile": (409, {"error": "This lock profile is read-only", "code": "read_only"}),
        "wrong token": (401, {"error": "Unauthorized"}),
        "invalid request without details": (400, b""),
    }

    async def test_rejected_request_keeps_every_lock_as_it_was(self) -> None:
        """Nothing reached the lock, so its bolt state, availability and settings still stand."""
        for serial, lock in (("e30", E30), ("other", OTHER)):
            self.coordinator.locks[serial] = {**lock, "settings": {"autoLock": False, "volume": 3}}
        before = {serial: dict(lock) for serial, lock in self.coordinator.locks.items()}
        for name, reply in self.REJECTED.items():
            requests = {
                "lock": lambda: self.act("e30", True, *reply), "unlock": lambda: self.act("e30", False, *reply),
                "standalone lock": lambda: self.act("classic", True, *reply), "standalone unlock": lambda: self.act("classic", False, *reply),
                "setting": lambda: self.change_setting("autoLock", True, reply),
            }
            for request, send in requests.items():
                with self.subTest(name, request=request):
                    self.sent = []
                    with self.assertRaises(RuntimeError) as raised:
                        await send()
                    self.assertEqual((raised.exception.__cause__.code, raised.exception.__cause__.status, len(self.sent)), ("rejected", reply[0], 1))
                    self.assertEqual(self.coordinator.locks, before)
                    self.restore(before)

    async def test_named_failures_leave_the_settings_cache_alone(self) -> None:
        """Every category except an unknown outcome means that the setting did not change."""
        self.coordinator.locks["e30"] = {**E30, "settings": {"autoLock": False}}
        before = dict(self.coordinator.locks)
        for code, status in (("refused", 409), ("busy", 409), ("rate_limited", 429), ("unavailable", 503), ("disabled", 409)):
            with self.subTest(code=code), self.assertRaisesRegex(RuntimeError, "synthetic reason"):
                await self.change_setting("autoLock", True, (status, {"error": "synthetic reason", "code": code}))
            self.assertEqual((len(self.sent), self.coordinator.locks), (1, before))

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
            self.restore(before)
            with self.subTest(name), self.assertRaises(RuntimeError):
                await self.act(serial, True, 200, {"lock": lock})
            self.assertEqual(self.coordinator.locks, {**before, serial: {**before[serial], "state": "unknown", "available": False}}, name)

    async def test_standalone_success_needs_complete_proof(self) -> None:
        """Home Assistant repeats every gateway check before it reports success."""
        good = self.confirmed(CLASSIC, "locked")
        before = dict(self.coordinator.locks)
        for change in ({"reportedAt": seconds(SENT, 2)}, {"reportedAt": seconds(SENT, 3)}, {"reportedAt": None},
                       {"reportedAt": str(seconds(SENT, 5))}, {"reportedAt": float(seconds(SENT, 5))}, {"reportedAt": True},
                       {"requestedAt": None}, {"requestedAt": 0}, {"serial": "other"}, {"state": "unlocked"},
                       {"authenticated": False}, {"authenticated": None}):
            with self.subTest(proof=change), self.assertRaises(RuntimeError):
                await self.act("classic", True, 200, {"lock": self.confirmed(CLASSIC, "locked", **change)})
        for change in ({"available": False}, {"confirmation": None}, {"controlSupported": None}):
            with self.subTest(lock=change), self.assertRaises(RuntimeError):
                await self.act("classic", True, 200, {"lock": {**good, **change}})
        self.restore(before)
        for state in ("locked", "unlocked"):
            reply = self.confirmed(CLASSIC, state)
            await self.act("classic", state == "locked", 200, {"lock": reply})
            self.assertEqual(self.coordinator.locks, {**before, "classic": {**CLASSIC, "state": state, "stateObservedAt": reply["stateObservedAt"]}})

    async def test_proof_must_be_dated_between_the_request_and_its_reply(self) -> None:
        """The reading itself is current in every case, so only the proof's own times decide."""
        before = dict(self.coordinator.locks)
        refused = {
            "stale, from an earlier command": (seconds(SENT, -60), seconds(SENT, -58)),
            "requested just before this command, read during it": (seconds(SENT, -1), seconds(SENT, 5)),
            "future, both times": (seconds(RECEIVED, 60), seconds(RECEIVED, 62)),
            "read just after the reply": (seconds(SENT, 3), seconds(RECEIVED, 1)),
        }
        accepted = {
            "whole window": (seconds(SENT), seconds(RECEIVED)),
            "shortest wait": (seconds(SENT), seconds(SENT, 1)),
        }
        for serial, lock in (("classic", CLASSIC), ("other", OTHER)):
            for locked in (True, False):
                state = "locked" if locked else "unlocked"
                for name, (requested, reported) in {**refused, **accepted}.items():
                    with self.subTest(name, serial=serial, locked=locked):
                        reply = self.confirmed(lock, state, requestedAt=requested, reportedAt=reported)
                        if name in refused:
                            await self.fails_as_unknown(serial, locked, reply)
                        else:
                            await self.act(serial, locked, 200, {"lock": reply})
                            self.assertEqual(self.coordinator.locks[serial]["state"], state)
                            self.restore(before)

    async def test_e30_commands_still_succeed_without_standalone_proof(self) -> None:
        """The E30 keeps its own confirmed readback."""
        before = dict(self.coordinator.locks)
        for state in ("locked", "unlocked"):
            await self.act("e30", state == "locked", 200, {"lock": {**E30, "state": state}})
            self.assertEqual(self.coordinator.locks, {**before, "e30": {**E30, "state": state}})
            self.assertEqual(self.sent[-1], ("POST", "http://synthetic/api/locks/e30/state", {"locked": state == "locked"}))

    async def fails_as_unknown(self, serial: str, locked: bool, lock: dict[str, Any]) -> None:
        """Send one command and check that its contradictory HTTP 200 reply clears only the requested lock."""
        before = dict(self.coordinator.locks)
        FrozenClock.current = SENT
        self.sent, self.reply = [], (200, {"lock": lock})
        entity = self.make_entity(serial)
        with self.assertRaises(RuntimeError) as raised:
            await (entity.async_lock() if locked else entity.async_unlock())
        self.assertEqual((raised.exception.__cause__.code, len(self.sent)), ("outcome_unknown", 1))
        self.assertEqual(self.coordinator.locks, {**before, serial: {**before[serial], "state": "unknown", "available": False}})
        self.assertEqual(entity.shown, [(locked, not locked), (False, False)])
        self.restore(before)

    async def test_e30_lock_reply_marked_unavailable_is_not_success(self) -> None:
        """A matching state does not count when the gateway says that the lock is unavailable."""
        await self.fails_as_unknown("e30", True, {**E30, "state": "locked", "available": False})

    async def test_e30_unlock_reply_marked_unavailable_is_not_success(self) -> None:
        """The same applies when the bolt should have opened."""
        await self.fails_as_unknown("e30", False, {**E30, "state": "unlocked", "available": False})

    async def test_reply_without_a_dated_reading_is_not_success(self) -> None:
        """A state that was never observed cannot show what the bolt did."""
        undated = {key: value for key, value in E30.items() if key != "stateObservedAt"}
        for observed in (None, "", "bad", "2026-12-27T00:00:00", seconds(SENT, 5)):
            with self.subTest(observed=observed):
                await self.fails_as_unknown("e30", True, {**E30, "state": "locked", "stateObservedAt": observed})
        await self.fails_as_unknown("e30", True, {**undated, "state": "locked"})
        await self.fails_as_unknown("classic", True, {**self.confirmed(CLASSIC, "locked"), "stateObservedAt": None})

    async def test_reading_age_decides_success_as_it_does_for_the_entity(self) -> None:
        """A matching reading counts only from now back to six minutes ago, for either kind of lock."""

        # The cached readings are older than every reply, so only the reply's own age decides.
        for lock in self.coordinator.locks.values():
            lock["stateObservedAt"] = stamp(RECEIVED - timedelta(seconds=400))
        before = dict(self.coordinator.locks)
        for serial, lock in (("e30", E30), ("classic", CLASSIC)):
            for locked in (True, False):
                for age, current in ((0, True), (360, True), (-1, False), (361, False)):
                    with self.subTest(serial=serial, locked=locked, age=age):
                        observed = stamp(RECEIVED - timedelta(seconds=age))
                        state = "locked" if locked else "unlocked"
                        reply = {**self.confirmed(lock, state), "stateObservedAt": observed}
                        if current:
                            await self.act(serial, locked, 200, {"lock": reply})
                            self.assertEqual(self.coordinator.locks, {**before, serial: {**lock, "state": state, "stateObservedAt": observed}})
                            self.restore(before)
                        else:
                            await self.fails_as_unknown(serial, locked, reply)

    async def test_setting_reply_for_another_lock_changes_neither_bolt_state_nor_that_lock(self) -> None:
        """Settings are published by serial too, so the reply must name the lock that was asked."""
        settings = {"volume": 1, "autoLock": True, "notifications": True, "lockedNotifications": True, "unlockedNotifications": True,
                    "observedAt": STAMP, "notificationsObservedAt": STAMP}
        self.coordinator.locks["e30"] = {**E30, "settings": {**settings, "autoLock": False}}
        before = dict(self.coordinator.locks)
        entity = self.setting_entity()
        entity.serial, entity.setting, entity.coordinator = "e30", "autoLock", self.coordinator
        self.reply = (200, {"lock": {**E30, "serial": "other", "settings": settings}})
        with self.assertRaises(RuntimeError):
            await entity.async_set_setting(True)
        self.assertEqual(self.coordinator.locks, {**before, "e30": E30})
        self.restore(before)
        self.reply = (200, {"lock": {**E30, "settings": settings}})
        await entity.async_set_setting(True)
        self.assertEqual(self.coordinator.locks, {**before, "e30": {**E30, "settings": settings}})

    # Each setting with every value that an entity can request.
    SETTINGS = {"volume": (1, 2, 3), "autoLock": (True, False), "autoLockDelaySeconds": (30, 60, 90, 120, 150, 180, 300),
                "notifications": (True, False), "lockedNotifications": (True, False), "unlockedNotifications": (True, False)}

    @staticmethod
    def with_settings(**changes: Any) -> dict[str, Any]:
        """Author a complete E30 reply whose readings are current when it arrives."""
        observed = stamp(RECEIVED - timedelta(seconds=1))
        settings = {"volume": 2, "autoLock": True, "autoLockDelaySeconds": 60, "notifications": True, "lockedNotifications": True,
                    "unlockedNotifications": True, "observedAt": observed, "notificationsObservedAt": observed}
        return {**E30, "stateObservedAt": observed, "settings": {**settings, **changes}}

    async def change_setting(self, setting: str, value: bool | int, reply: dict[str, Any] | tuple[int, Any]) -> None:
        """Change one E30 setting through its entity and give it a lock with HTTP 200, or a chosen status and body."""
        FrozenClock.current = SENT
        self.sent, self.reply = [], reply if isinstance(reply, tuple) else (200, {"lock": reply})
        entity = self.setting_entity()
        entity.serial, entity.setting, entity.coordinator = "e30", setting, self.coordinator
        await entity.async_set_setting(value)

    def restore(self, records: dict[str, Any]) -> None:
        """Start the next case from these records, without what an earlier case put in doubt."""
        self.coordinator.locks = {serial: dict(lock) for serial, lock in records.items()}
        self.coordinator._lock_doubts.clear()
        self.coordinator._lock_latest.clear()

    async def setting_fails_as_unknown(self, setting: str, value: bool | int, reply: dict[str, Any] | tuple[int, Any]) -> None:
        """Check that one unconfirmed change clears only the requested lock's settings."""
        for serial, original in (("e30", E30), ("other", OTHER)):
            self.coordinator.locks[serial] = {**original, "settings": {"autoLock": False, "volume": 3}}
        before = dict(self.coordinator.locks)
        self.restore(before)
        with self.assertRaises(RuntimeError) as raised:
            await self.change_setting(setting, value, reply)
        self.assertIsInstance(raised.exception.__cause__, self.error)
        self.assertEqual(raised.exception.__cause__.code, "outcome_unknown")
        self.assertEqual(self.sent, [("POST", "http://synthetic/api/locks/e30/settings", {"setting": setting, "value": value})])
        self.assertEqual(self.coordinator.locks, {**before, "e30": E30})

    async def test_every_setting_value_is_confirmed_by_an_exact_reply(self) -> None:
        """The exact check must not refuse any change that the entities offer."""
        for setting, values in self.SETTINGS.items():
            for value in values:
                with self.subTest(setting=setting, value=value):
                    reply = self.with_settings(**{setting: value})
                    before = dict(self.coordinator.locks)
                    await self.change_setting(setting, value, reply)
                    self.assertEqual(self.coordinator.locks, {**before, "e30": reply})

    async def test_setting_reply_with_another_value_is_not_success(self) -> None:
        """The lock answered, but kept or chose something else."""
        for setting, values in self.SETTINGS.items():
            for value in values:
                for other in values:
                    if other != value:
                        with self.subTest(setting=setting, value=value, reported=other):
                            await self.setting_fails_as_unknown(setting, value, self.with_settings(**{setting: other}))

    async def test_setting_reply_of_another_type_is_not_success(self) -> None:
        """An equal number, switch or text is still not the requested value."""
        for setting, values in self.SETTINGS.items():
            for value in values:
                for reported in (int(value), str(value)) if type(value) is bool else (float(value), str(value), True):
                    with self.subTest(setting=setting, value=value, reported=reported):
                        await self.setting_fails_as_unknown(setting, value, self.with_settings(**{setting: reported}))

    async def test_setting_reply_without_a_value_is_not_success(self) -> None:
        """Neither null nor a missing field says what the lock did."""
        for setting, values in self.SETTINGS.items():
            for value in values:
                with self.subTest(setting=setting, value=value):
                    reply = self.with_settings(**{setting: None})
                    await self.setting_fails_as_unknown(setting, value, reply)
                    del reply["settings"][setting]
                    await self.setting_fails_as_unknown(setting, value, reply)

    async def test_setting_reply_needs_a_current_reading_of_the_same_lock(self) -> None:
        """A matching value does not count when the setting's own entity would show as unavailable."""
        old, future = stamp(RECEIVED - timedelta(seconds=361)), stamp(RECEIVED + timedelta(seconds=1))
        for setting, values in self.SETTINGS.items():
            value, reply = values[0], self.with_settings(**{setting: values[0]})
            own, unrelated = "observedAt", "notificationsObservedAt"
            if "otifications" in setting:
                own, unrelated = unrelated, own
            cases = {"unavailable": {**reply, "available": False}, "no settings": E30,
                     "another model": {**CLASSIC, "serial": "e30", "stateObservedAt": reply["stateObservedAt"], "settings": reply["settings"]}}
            for name, moment in (("old", old), ("future", future), ("undated", None)):
                cases[f"{name} lock reading"] = {**reply, "stateObservedAt": moment}
                cases[f"{name} setting reading"] = {**reply, "settings": {**reply["settings"], own: moment}}
            for name, lock in cases.items():
                with self.subTest(name, setting=setting):
                    await self.setting_fails_as_unknown(setting, value, lock)

            # The other group has its own age, so it does not decide.
            await self.change_setting(setting, value, {**reply, "settings": {**reply["settings"], unrelated: None}})

    async def test_unknown_model_sends_nothing(self) -> None:
        """Without a model there is no way to choose the checks, so the bolt must not move."""
        before = dict(self.coordinator.locks)
        with self.assertRaises(RuntimeError):
            await self.act("removed", True, 200, {"lock": E30})
        self.assertEqual((self.sent, self.coordinator.locks), ([], before))

    async def test_second_request_fails_while_the_first_command_is_running(self) -> None:
        """Only the first command reaches the gateway, and only its indicator shows until it ends."""
        before = dict(self.coordinator.locks)
        for serial, lock in (("e30", E30), ("classic", CLASSIC)):
            for first in (True, False):
                for status in (200, 409):
                    with self.subTest(serial=serial, first=first, status=status):
                        self.restore(before)
                        self.sent = []
                        self.answered.clear()
                        FrozenClock.current = SENT
                        state = "locked" if first else "unlocked"
                        self.reply = (200, {"lock": self.confirmed(lock, state)}) if status == 200 else (409, {"error": "synthetic", "code": "refused"})
                        entity = self.make_entity(serial)
                        running = asyncio.create_task(entity.async_lock() if first else entity.async_unlock())
                        await asyncio.sleep(0)
                        indicator = (first, not first)
                        self.assertEqual((entity.shown, len(self.sent)), ([indicator], 1))
                        for second in (entity.async_lock, entity.async_unlock):
                            with self.assertRaisesRegex(RuntimeError, "already running"):
                                await asyncio.wait_for(second(), 1)
                            self.assertEqual((entity._attr_is_locking or False, entity._attr_is_unlocking or False), indicator)
                        self.assertEqual((entity.shown, len(self.sent), self.coordinator.locks), ([indicator], 1, before))
                        self.answered.set()
                        if status == 200:
                            await running
                        else:
                            with self.assertRaisesRegex(RuntimeError, "synthetic"):
                                await running
                        self.assertEqual(entity.shown, [indicator, (False, False)])
                        self.assertEqual(self.coordinator.locks[serial]["state"], state if status == 200 else "unlocked")

                        # The entity accepts a new command once the first one has ended.
                        FrozenClock.current = SENT
                        self.reply = (200, {"lock": self.confirmed(lock, "locked")})
                        await entity.async_lock()
                        self.assertEqual((len(self.sent), entity.shown[-1]), (2, (False, False)))

    async def test_a_cancelled_command_clears_its_indicator_and_state(self) -> None:
        """The bolt may still move, and the entity must accept a later command."""
        before = dict(self.coordinator.locks)
        self.answered.clear()
        entity = self.make_entity("e30")
        running = asyncio.create_task(entity.async_lock())
        await asyncio.sleep(0)
        running.cancel()
        with self.assertRaises(asyncio.CancelledError):
            await running
        self.assertEqual(entity.shown, [(True, False), (False, False)])
        self.assertEqual(self.coordinator.locks, {**before, "e30": {**E30, "state": "unknown", "available": False}})

    async def test_a_cancelled_setting_change_clears_only_that_locks_settings(self) -> None:
        """The lock may already have applied the change, which says nothing about its bolt."""
        settings = {"autoLock": False, "volume": 1}
        for serial, lock in (("e30", E30), ("other", OTHER)):
            self.coordinator.locks[serial] = {**lock, "settings": dict(settings)}
        before = dict(self.coordinator.locks)
        self.answered.clear()
        entity = self.setting_entity()
        entity.serial, entity.setting, entity.coordinator = "e30", "autoLock", self.coordinator
        running = asyncio.create_task(entity.async_set_setting(True))
        await asyncio.sleep(0)
        self.assertEqual(self.sent, [("POST", "http://synthetic/api/locks/e30/settings", {"setting": "autoLock", "value": True})])
        self.assertEqual(self.coordinator.locks, before)
        running.cancel()
        with self.assertRaises(asyncio.CancelledError):
            await running
        self.assertEqual(len(self.sent), 1)
        self.assertEqual(self.coordinator.locks, {**before, "e30": E30})

    async def while_waiting(self, request: Any, arrive: Any, *, cancel: bool = False) -> None:
        """Hold a reply open until something else has reached the coordinator, then release it or cancel the request."""
        self.answered.clear()
        running = asyncio.create_task(request)
        await asyncio.sleep(0)
        self.assertEqual(len(self.sent), 1)
        arrive()
        if cancel:
            running.cancel()
        else:
            self.answered.set()
        await asyncio.wait_for(running, 1)

    async def test_no_reply_brings_back_a_lock_that_was_removed(self) -> None:
        """An inventory update without the lock stands, whatever becomes of the pending request."""
        self.coordinator.locks["e30"] = {**E30, "settings": self.with_settings()["settings"]}
        before = dict(self.coordinator.locks)
        uncertain = (409, {"error": "synthetic", "code": "outcome_unknown"})
        requests = {
            (serial, name): (serial, lambda reply, serial=serial, locked=locked: self.act(serial, locked, *reply),
                             self.confirmed(lock, "locked" if locked else "unlocked"))
            for serial, lock in (("e30", E30), ("classic", CLASSIC)) for name, locked in (("lock", True), ("unlock", False))
        }
        requests["e30", "setting"] = ("e30", lambda reply: self.change_setting("autoLock", True, reply), self.with_settings(autoLock=True))
        for name, (serial, send, answer) in requests.items():
            others = {key: lock for key, lock in before.items() if key != serial}
            for result, reply, error in (("success", (200, {"lock": answer}), None), ("uncertain", uncertain, RuntimeError),
                                         ("cancelled", uncertain, asyncio.CancelledError)):
                with self.subTest(request=name, result=result):
                    self.restore(before)
                    self.sent = []
                    waiting = self.while_waiting(send(reply), lambda: self.coordinator._apply_event({"locks": list(others.values())}),
                                                 cancel=result == "cancelled")
                    if error is None:
                        await waiting
                    else:
                        with self.assertRaises(error) as raised:
                            await waiting
                        if result == "uncertain":
                            self.assertEqual(raised.exception.__cause__.code, "outcome_unknown")
                    self.assertEqual((len(self.sent), self.coordinator.locks), (1, others))

    async def test_reply_does_not_restore_a_control_that_the_inventory_withdrew(self) -> None:
        """The command worked, but the lock may no longer be controlled from here."""
        before = dict(self.coordinator.locks)
        for locked in (True, False):
            for age, state in ((0.5, "newer"), (5, "older")):
                with self.subTest(locked=locked, reading=state):
                    self.restore(before)
                    self.sent = []
                    self.assertTrue(self.shipped_lock_entity(self.coordinator, "classic").available)
                    update = self.reading("classic", not locked, RECEIVED - timedelta(seconds=age), name="Renamed", firmware="2")
                    del update["controlSupported"]
                    reply = self.confirmed(CLASSIC, "locked" if locked else "unlocked")
                    await self.while_waiting(self.act("classic", locked, 200, {"lock": reply}),
                                             lambda: self.coordinator._apply_event({"locks": [E30, update, OTHER]}))
                    bolt = {} if state == "newer" else {key: reply[key] for key in ("state", "batteryPercent", "stateObservedAt")}
                    self.assertEqual((len(self.sent), self.coordinator.locks), (1, {**before, "classic": {**update, **bolt}}))
                    self.assertFalse(self.shipped_lock_entity(self.coordinator, "classic").available)

    def reading(self, serial: str, locked: bool, moment: datetime, **changes: Any) -> dict[str, Any]:
        """Author the gateway's update for a bolt reading taken at one moment."""
        return {**self.coordinator.locks[serial], "state": "locked" if locked else "unlocked", "batteryPercent": 40,
                "stateObservedAt": stamp(moment), **changes}

    async def test_newer_opposite_reading_survives_a_late_command_reply(self) -> None:
        """Someone moved the bolt back after the reading in the reply, so the command must not hide that."""
        before = dict(self.coordinator.locks)
        for serial, lock in (("e30", E30), ("classic", CLASSIC)):
            for locked in (True, False):
                for later in (True, False):
                    with self.subTest(serial=serial, locked=locked, later=later):
                        self.restore(before)
                        self.sent = []
                        reply = self.confirmed(lock, "locked" if locked else "unlocked")
                        update = self.reading(serial, not locked, RECEIVED - timedelta(seconds=0.5 if later else 5))
                        await self.while_waiting(self.act(serial, locked, 200, {"lock": reply}), lambda: self.coordinator.async_set_lock(update))
                        expected = update if later else {key: value for key, value in reply.items() if key != "confirmation"}
                        self.assertEqual(self.coordinator.locks, {**before, serial: expected})

    async def test_newer_opposite_reading_survives_a_late_setting_reply(self) -> None:
        """The change took effect, but the reply's bolt reading is already out of date."""
        old = {**self.with_settings()["settings"], "autoLock": False, "observedAt": STAMP, "notificationsObservedAt": STAMP}
        for locked in (True, False):
            with self.subTest(locked=locked):
                self.coordinator.locks["e30"] = {**E30, "settings": old}
                before = dict(self.coordinator.locks)
                reply = {**self.with_settings(autoLock=True), "state": "unlocked" if locked else "locked"}
                update = self.reading("e30", locked, RECEIVED - timedelta(milliseconds=500))
                self.answered.clear()
                await self.while_waiting(self.change_setting("autoLock", True, reply), lambda: self.coordinator.async_set_lock(update))
                self.assertEqual(self.coordinator.locks, {**before, "e30": {**update, "settings": reply["settings"]}})

    # Each group of settings with its time, one value that it can have, and a setting of the other group to change.
    GROUPS = (("observedAt", {"volume": 3, "autoLock": False, "autoLockDelaySeconds": 90}, "notifications"),
              ("notificationsObservedAt", {"notifications": False, "lockedNotifications": False, "unlockedNotifications": False}, "autoLock"))

    async def change_during_update(self, setting: str, before: Any, cached: Any, reply: dict[str, Any]) -> dict[str, Any]:
        """Turn a setting on, replace the cached settings while the reply is held, and return the resulting record."""
        self.coordinator._lock_latest.clear()
        for serial, lock in (("e30", E30), ("other", OTHER)):
            self.coordinator.locks[serial] = {**lock, **({"settings": before} if before else {})}
        others, record = dict(self.coordinator.locks), dict(E30)
        if cached:
            record["settings"] = cached
        await self.while_waiting(self.change_setting(setting, True, reply),
                                 lambda: cached is before or self.coordinator.async_set_lock(record))
        self.assertEqual({**self.coordinator.locks, "e30": None}, {**others, "e30": None})
        return self.coordinator.locks["e30"]

    def shows_available(self, setting: str) -> bool:
        """Ask the shipped availability rule about one E30 setting."""
        return self.shipped_setting_entity(self.coordinator, "e30", setting).available

    async def test_other_settings_that_arrive_during_a_change_survive_a_reply_without_them(self) -> None:
        """The reply confirms one group and has no reading of the other, which was just updated."""
        old = {**self.with_settings()["settings"], "observedAt": STAMP, "notificationsObservedAt": STAMP}
        fresh = stamp(RECEIVED - timedelta(seconds=3))
        for time, values, setting in self.GROUPS:
            missing = {time: None, **dict.fromkeys(values)}
            reply = self.with_settings(**{setting: True}, **missing)
            withdrawn = {**old, **missing}
            cases = {"updated": (old, {**old, **values, time: fresh}, {**values, time: fresh}),
                     "updated after being withdrawn": (withdrawn, {**old, **values, time: fresh}, {**values, time: fresh}),
                     "not updated": (old, old, missing),
                     "withdrawn before the request": (withdrawn, withdrawn, missing),
                     "withdrawn during the request": (old, withdrawn, missing)}
            for name, (before, cached, expected) in cases.items():
                with self.subTest(name, changed=setting):
                    record = await self.change_during_update(setting, before, cached, reply)
                    self.assertEqual(record, {**reply, "settings": {**reply["settings"], **expected}})
                    self.assertTrue(self.shows_available(setting))
                    for other in values:
                        self.assertEqual(self.shows_available(other), expected is not missing)

    async def test_every_order_of_times_for_a_group_of_settings(self) -> None:
        """Each row gives the group's second before the request, in the cache and in the reply, and which one stands."""
        rows = ((1, 1, 2, "reply"), (1, 2, 2, "reply"), (1, 3, 2, "cache"), (None, None, 2, "reply"), (None, 1, 2, "reply"), (None, 3, 2, "cache"),
                (1, 1, 1, "reply"), (2, 1, 2, "reply"), (3, 3, 2, "cache"),
                (1, 1, None, "reply"), (1, 2, None, "cache"), (2, 1, None, "reply"), (None, 1, None, "cache"), (None, None, None, "reply"), (1, None, None, "reply"),
                (1, None, 2, "reply"), (1, None, 1, "cache"), (2, None, 1, "cache"))
        for time, values, setting in self.GROUPS:
            def group(second: int | None, source: str) -> dict[str, Any]:
                """Author the settings with this group read at one second, and values that show their source."""
                own = dict.fromkeys(values) if second is None else {key: value if source == "cache" else
                                                                    60 if key == "autoLockDelaySeconds" else 2 if key == "volume" else True
                                                                    for key, value in values.items()}
                return {**self.with_settings(**{setting: True})["settings"], **own,
                        time: None if second is None else stamp(RECEIVED - timedelta(seconds=9 - second))}
            for before, cached, replied, stands in rows:
                with self.subTest(group=time, before=before, cached=cached, reply=replied):
                    first, second, answer = group(before, "cache"), group(cached, "cache"), group(replied, "reply")
                    record = await self.change_during_update(setting, first, second, self.with_settings(**answer))
                    expected = second if stands == "cache" else answer
                    self.assertEqual({key: record["settings"][key] for key in (time, *values)}, {key: expected[key] for key in (time, *values)})
                    self.assertIs(record["settings"][setting], True)

    async def test_command_reply_without_settings_keeps_only_those_that_just_arrived(self) -> None:
        """A lock or unlock reply may have no settings at all."""
        settings = self.with_settings()["settings"]
        reply = {**E30, "state": "locked", "stateObservedAt": stamp(RECEIVED - timedelta(seconds=1))}
        for before, kept in ((E30, True), ({**E30, "settings": settings}, False)):
            with self.subTest(kept=kept):
                self.coordinator.locks["e30"], self.sent = before, []
                await self.while_waiting(self.act("e30", True, 200, {"lock": reply}),
                                         lambda: self.coordinator.async_set_lock({**E30, "settings": settings}))
                self.assertEqual(self.coordinator.locks["e30"], {**reply, **({"settings": settings} if kept else {})})

    async def test_last_event_follows_its_own_time(self) -> None:
        """An event that arrives during the request stays, and one that the gateway has cleared does not come back."""
        reply = {**E30, "state": "locked", "stateObservedAt": stamp(RECEIVED - timedelta(seconds=1))}
        old, new = ({"action": "unlocked", "method": "manual", "userName": None, "receivedAt": stamp(SENT + timedelta(seconds=second))} for second in (1, 2))
        for name, before, cached, replied, expected in (("newer", old, new, old, new), ("older", old, old, new, new), ("arrived", None, new, None, new),
                                                        ("cleared", old, old, None, None), ("cleared during the request", old, None, old, None)):
            with self.subTest(name):
                record, update, answer = ({**lock, **({"lastEvent": event} if event else {})} for lock, event in ((E30, before), (E30, cached), (reply, replied)))
                self.coordinator.locks["e30"], self.sent = record, []
                await self.while_waiting(self.act("e30", True, 200, {"lock": answer}), lambda: self.coordinator.async_set_lock(update))
                self.assertEqual(self.coordinator.locks["e30"].get("lastEvent"), expected)

    async def test_reply_with_the_cached_reading_time(self) -> None:
        """The same reading may arrive twice, but one that the gateway has withdrawn does not come back."""
        reply = {**E30, "state": "locked", "stateObservedAt": stamp(RECEIVED - timedelta(seconds=1))}
        for withdrawn in (False, True):
            with self.subTest(withdrawn=withdrawn):
                cached = {**reply, **({"state": "unknown", "available": False, "batteryPercent": None} if withdrawn else {})}
                self.coordinator.locks["e30"] = cached
                await self.act("e30", True, 200, {"lock": reply})
                self.assertEqual(self.coordinator.locks["e30"], cached)

    async def test_uncertain_reply_after_a_newer_reading_still_makes_the_lock_unknown(self) -> None:
        """The command may act after that reading, so only a later one can say where the bolt is."""
        before = dict(self.coordinator.locks)
        update = self.reading("e30", False, RECEIVED - timedelta(milliseconds=500))
        with self.assertRaises(RuntimeError):
            await self.while_waiting(self.act("e30", True, 409, {"error": "synthetic", "code": "outcome_unknown"}),
                                     lambda: self.coordinator.async_set_lock(update))
        self.assertEqual(self.coordinator.locks, {**before, "e30": {**update, "state": "unknown", "available": False}})

    async def test_uncertain_setting_reply_keeps_a_newer_bolt_reading(self) -> None:
        """Only the settings are in doubt."""
        self.coordinator.locks["e30"] = {**E30, "settings": {"autoLock": False}}
        before = dict(self.coordinator.locks)
        update = self.reading("e30", True, RECEIVED - timedelta(milliseconds=500))
        with self.assertRaises(RuntimeError):
            await self.while_waiting(self.change_setting("autoLock", True, (409, {"error": "synthetic", "code": "outcome_unknown"})),
                                     lambda: self.coordinator.async_set_lock(update))
        self.assertEqual(self.coordinator.locks, {**before, "e30": {key: value for key, value in update.items() if key != "settings"}})

    async def test_two_locks_can_be_asked_at_the_same_time(self) -> None:
        """Each entity guards only its own lock. The gateway decides how to order them."""
        self.answered.clear()
        tasks = [asyncio.create_task(self.make_entity(serial).async_lock()) for serial in ("classic", "other")]
        await asyncio.sleep(0)
        self.assertEqual(len(self.sent), 2)
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)


if __name__ == "__main__":
    unittest.main()
