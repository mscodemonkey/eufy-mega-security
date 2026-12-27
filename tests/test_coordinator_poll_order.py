"""Exercise recovery-poll ordering against confirmed updates without HA I/O.

Tests execute the production coordinator methods with controlled HTTP waits.
The fixture owns all rows and callbacks. No device commands or network run.
"""
from __future__ import annotations

import ast
import asyncio
from datetime import datetime, timedelta, timezone
from pathlib import Path
from types import SimpleNamespace
from typing import Any
import unittest


_SOURCE = Path(__file__).parents[1] / "custom_components/eufy_event_gateway/coordinator.py"
_TREE = ast.parse(_SOURCE.read_text())
_CLASS = next(node for node in _TREE.body if isinstance(node, ast.ClassDef)
              and node.name == "EufyGatewayCoordinator")
_METHODS = ast.Module(body=[node for node in _CLASS.body
                           if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef))
                           and node.name in {"_async_update_data", "async_set_camera", "async_set_lock", "async_clear_lock_settings", "_apply_event"}],
                      type_ignores=[])


def _load(file: str, names: set[str], namespace: dict[str, Any]) -> dict[str, Any]:
    """Compile whole shipped functions and classes without Home Assistant."""
    tree = ast.parse((_SOURCE.parent / file).read_text())
    future = ast.ImportFrom(module="__future__", names=[ast.alias(name="annotations")], level=0)
    nodes = [node for node in tree.body if isinstance(node, (ast.ClassDef, ast.FunctionDef)) and node.name in names]
    exec(compile(ast.fix_missing_locations(ast.Module(body=[future, *nodes], type_ignores=[])), file, "exec"), namespace)
    return namespace


class _CoordinatorEntity:
    """Stand in for a connected Home Assistant coordinator entity."""

    available = True

    def __class_getitem__(cls, _item: Any) -> type:
        return cls

    def __init__(self, coordinator: Any) -> None:
        self.coordinator = coordinator

    def async_write_ha_state(self) -> None:
        """Ignore display updates."""


_CLIENT = _load("client.py", {"lock_reading_is_current", "lock_setting_is_current", "keep_newer_lock_facts", "merge_polled_lock",
                              "GatewayClientError"}, {"Any": Any, "datetime": datetime, "timezone": timezone})
_LOCK = _load("lock.py", {"EufyLockEntity", "EufySmartLock", "EufyLockSettingEntity"}, {
    **_CLIENT, "asyncio": asyncio, "CoordinatorEntity": _CoordinatorEntity, "LockEntity": type("LockEntity", (), {
        "_attr_is_locking": None, "_attr_is_unlocking": None}), "EufyGatewayCoordinator": object,
    "EntityCategory": SimpleNamespace(CONFIG="config"), "HomeAssistantError": RuntimeError})
_NAMESPACE = {"asyncio": asyncio, "Any": Any, "GatewayClientError": RuntimeError,
              "UpdateFailed": RuntimeError, "merge_polled_lock": _CLIENT["merge_polled_lock"]}
exec(compile(ast.fix_missing_locations(_METHODS), str(_SOURCE), "exec"), _NAMESPACE)


class PollOrderTests(unittest.IsolatedAsyncioTestCase):
    """Keep later gateway observations while allowing subsequent poll recovery."""

    def fixture(self):
        """Hold one poll until the test publishes an intervening observation."""
        gate = asyncio.Event()
        entered = asyncio.Event()
        old = {"serial": "camera", "motionDetectionEnabled": False}
        sibling = {"serial": "sibling", "battery": 10}
        data = {"cameras": {"camera": old, "sibling": sibling},
                "stations": {}, "sensors": {}, "locks": {}}
        fetched = {"cameras": [old, {"serial": "sibling", "battery": 20}],
                   "stations": [{"serial": "base"}], "sensors": [], "locks": []}
        owner = SimpleNamespace(data=data, _lock_events={}, _lock_inventories=0, _lock_settings_cleared={})

        async def read(family):
            entered.set()
            await gate.wait()
            return fetched[family]

        owner.client = SimpleNamespace(**{family: lambda f=family: read(f)
                                          for family in fetched})
        owner._sync_device_names = lambda value: None
        owner._sync_device_name = lambda *args: None

        def publish(value):
            owner.data = value
            for family, rows in value.items():
                setattr(owner, family, rows)

        publish(data)
        owner.async_set_updated_data = publish
        owner.async_set_camera = lambda row: _NAMESPACE["async_set_camera"](owner, row)
        return owner, gate, entered, fetched

    async def test_confirmation_wins_over_inflight_poll(self):
        """An old response cannot undo confirmed motion, but siblings recover."""
        owner, gate, entered, fetched = self.fixture()
        task = asyncio.create_task(_NAMESPACE["_async_update_data"](owner))
        await entered.wait()
        confirmed = {"serial": "camera", "motionDetectionEnabled": True}
        owner.async_set_camera(confirmed)
        gate.set()
        result = await task
        self.assertIs(result["cameras"]["camera"], confirmed)
        self.assertEqual(result["cameras"]["sibling"]["battery"], 20)
        self.assertIn("base", result["stations"])
        owner.async_set_updated_data(result)
        fetched["cameras"] = [{"serial": "camera", "motionDetectionEnabled": False}]
        later = await _NAMESPACE["_async_update_data"](owner)
        self.assertFalse(later["cameras"]["camera"]["motionDetectionEnabled"])
        self.assertNotIn("sibling", later["cameras"])

    async def test_inventory_event_additions_and_removals_win(self):
        """A stale poll cannot resurrect a device removed by a newer inventory."""
        owner, gate, entered, _ = self.fixture()
        task = asyncio.create_task(_NAMESPACE["_async_update_data"](owner))
        await entered.wait()
        replacement = {"serial": "new", "motionDetectionEnabled": True}
        _NAMESPACE["_apply_event"](owner, {"cameras": [replacement]})
        gate.set()
        result = await task
        self.assertEqual(result["cameras"], {"new": replacement})
        self.assertIs(result["cameras"]["new"], replacement)

    async def test_all_families_keep_intervening_updates(self):
        """The same ordering rule protects station, lock and sensor state."""
        owner, gate, entered, _ = self.fixture()
        task = asyncio.create_task(_NAMESPACE["_async_update_data"](owner))
        await entered.wait()
        for family in ("stations", "sensors", "locks"):
            owner.data = {**owner.data, family: {"fresh": {"serial": "fresh", "value": 1}}}
        gate.set()
        result = await task
        for family in ("stations", "sensors", "locks"):
            self.assertEqual(result[family]["fresh"]["value"], 1)

    async def test_initial_poll_and_failures_keep_existing_contract(self):
        """Startup has no prior rows and failed fetches do not publish partial data."""
        owner, gate, _, _ = self.fixture()
        owner.data = None
        gate.set()
        result = await _NAMESPACE["_async_update_data"](owner)
        self.assertEqual(result["cameras"]["sibling"]["battery"], 20)
        owner.data = result

        async def fail():
            raise RuntimeError("synthetic gateway failure")

        owner.client.cameras = fail
        with self.assertRaisesRegex(RuntimeError, "synthetic gateway failure"):
            await _NAMESPACE["_async_update_data"](owner)
        self.assertIs(owner.data, result)


class LockPollOrderTests(unittest.IsolatedAsyncioTestCase):
    """Keep a command's outcome, but let the poll describe the lock."""

    fixture = PollOrderTests.fixture

    BEFORE, POLLED, REPLIED, LATER = ((datetime.now(timezone.utc) - timedelta(seconds=age)).isoformat() for age in (40, 30, 20, 10))
    SETTINGS = {"volume": 2, "autoLock": False, "autoLockDelaySeconds": 60, "notifications": True, "lockedNotifications": True,
                "unlockedNotifications": True, "observedAt": BEFORE, "notificationsObservedAt": BEFORE}

    def lock(self, state: str, observed: str, **changes: Any) -> dict[str, Any]:
        """Author one controllable standalone lock."""
        return {"serial": "door", "name": "Door", "model": "T8520", "state": state, "available": True, "batteryPercent": 70,
                "stateObservedAt": observed, "readOnly": True, "observationSource": "cloud_inventory", "controlSupported": True, **changes}

    def lock_fixture(self, cached: dict[str, Any], polled: list[dict[str, Any]], outcome: Any):
        """Hold a poll of the given locks open while one lock request ends with a record or an error."""
        owner, gate, entered, fetched = self.fixture()
        sibling = {**self.lock("locked", self.BEFORE), "serial": "sibling"}
        owner.async_set_updated_data({**owner.data, "locks": {"door": cached, "sibling": sibling}})
        fetched["locks"] = [*polled, {**sibling, "name": "Recovered"}]

        async def finish(*_args: Any) -> dict[str, Any]:
            if isinstance(outcome, BaseException):
                raise outcome
            return outcome

        owner.async_clear_lock_settings = lambda serial: _NAMESPACE["async_clear_lock_settings"](owner, serial)
        owner.client._lock_state = lambda lock: lock
        owner.client.set_lock_state = owner.client.set_lock_setting = finish
        owner.async_set_lock = lambda row: _NAMESPACE["async_set_lock"](owner, row)
        return owner, gate, entered, sibling

    async def poll_around(self, owner: Any, gate: asyncio.Event, entered: asyncio.Event, during: Any) -> dict[str, Any]:
        """Run everything given while the poll is held, then publish the poll and return its locks."""
        task = asyncio.create_task(_NAMESPACE["_async_update_data"](owner))
        await asyncio.wait_for(entered.wait(), 1)
        await during()
        gate.set()
        result = await asyncio.wait_for(task, 1)
        owner.async_set_updated_data(result)
        self.assertEqual(result["locks"]["sibling"]["name"], "Recovered")
        return result["locks"]

    async def test_poll_decides_presence_and_control_after_a_command(self) -> None:
        """A successful command is no proof that the lock is still listed or controllable."""
        for locked in (True, False):
            wanted, old = ("locked", "unlocked") if locked else ("unlocked", "locked")
            for kept in (True, False):
                with self.subTest(locked=locked, kept=kept):
                    polled = self.lock(old, self.POLLED, name="Renamed", batteryPercent=50)
                    del polled["controlSupported"]
                    owner, gate, entered, _ = self.lock_fixture(self.lock(old, self.BEFORE), [polled] if kept else [], self.lock(wanted, self.REPLIED))
                    entity = _LOCK["EufySmartLock"](owner, "door")

                    async def command() -> None:
                        """Complete the command and check that the entity shows it."""
                        await (entity.async_lock() if locked else entity.async_unlock())
                        self.assertEqual((entity.available, entity.is_locked), (True, locked))

                    locks = await self.poll_around(owner, gate, entered, command)
                    self.assertFalse(entity.available)
                    if kept:
                        self.assertEqual(locks["door"], {**polled, "state": wanted, "stateObservedAt": self.REPLIED, "batteryPercent": 70})
                    else:
                        self.assertNotIn("door", locks)

    async def test_poll_with_a_still_newer_reading_wins_after_a_command(self) -> None:
        """Someone moved the bolt after the reading in the reply."""
        polled = self.lock("unlocked", self.LATER)
        owner, gate, entered, _ = self.lock_fixture(self.lock("unlocked", self.BEFORE), [polled], self.lock("locked", self.REPLIED))
        locks = await self.poll_around(owner, gate, entered, _LOCK["EufySmartLock"](owner, "door").async_lock)
        self.assertEqual(locks["door"], polled)

    async def test_inventory_event_during_the_poll_wins_before_or_after_a_command(self) -> None:
        """The event is newer than anything that the poll asked for."""
        for removed in (True, False):
            for first in (True, False):
                for single in (False,) if removed else (True, False):
                    with self.subTest(removed=removed, event_first=first, single=single):
                        reply = self.lock("locked", self.REPLIED)
                        owner, gate, entered, sibling = self.lock_fixture(self.lock("unlocked", self.BEFORE), [self.lock("unlocked", self.POLLED)], reply)
                        event = self.lock("unlocked", self.LATER, name="Event")
                        del event["controlSupported"]
                        entity = _LOCK["EufySmartLock"](owner, "door")
                        steps = [lambda: _NAMESPACE["_apply_event"](owner, {"lock": event} if single else {"locks": [] if removed else [event]}), entity.async_lock]

                        async def during() -> None:
                            """Run the event and the command in either order."""
                            for step in steps if first else reversed(steps):
                                result = step()
                                if result is not None:
                                    await result

                        task = asyncio.create_task(_NAMESPACE["_async_update_data"](owner))
                        await asyncio.wait_for(entered.wait(), 1)
                        await during()
                        gate.set()
                        locks = (await asyncio.wait_for(task, 1))["locks"]
                        self.assertEqual(locks.get("door"), None if removed else event)
                        owner.async_set_updated_data({**owner.data, "locks": locks})
                        self.assertFalse(entity.available)

    async def test_full_inventory_during_a_poll_keeps_unlisted_locks_absent(self) -> None:
        """A lock that only the poll lists stays absent after a newer full inventory, but not after a single update."""
        door, other = self.lock("locked", self.POLLED), {**self.lock("unlocked", self.LATER), "serial": "other"}
        cases = (("empty inventory", [{"locks": []}], {}),
                 ("inventory of another lock", [{"locks": [other]}], {"other": other}),
                 ("inventory, then a single lock", [{"locks": []}, {"lock": other}], {"other": other}),
                 ("single lock, then an inventory", [{"lock": other}, {"locks": []}], {}),
                 ("only a single lock", [{"lock": other}], {"door": door, "other": other}),
                 ("another family's inventory", [{"sensors": []}], {"door": door}))
        for name, events, expected in cases:
            with self.subTest(name):
                owner, gate, entered, fetched = self.fixture()
                fetched["locks"], owner.client._lock_state = [door], lambda lock: lock
                owner.async_set_lock = lambda row: _NAMESPACE["async_set_lock"](owner, row)
                self.assertEqual(owner.data["locks"], {})
                task = asyncio.create_task(_NAMESPACE["_async_update_data"](owner))
                await asyncio.wait_for(entered.wait(), 1)
                for event in events:
                    _NAMESPACE["_apply_event"](owner, event)
                gate.set()
                result = await asyncio.wait_for(task, 1)
                self.assertEqual(result["locks"], expected)

                # The next poll starts after the inventory, so it may list the lock again.
                owner.async_set_updated_data(result)
                self.assertIn("door", (await _NAMESPACE["_async_update_data"](owner))["locks"])

    async def test_uncertain_outcome_stays_unknown_after_the_poll(self) -> None:
        """The poll may have read the bolt before the command moved it, but it still describes the lock."""
        unknown = _CLIENT["GatewayClientError"]("synthetic", code="outcome_unknown")
        for error in (unknown, asyncio.CancelledError()):
            for kept in (True, False):
                with self.subTest(error=type(error).__name__, kept=kept):
                    polled = self.lock("unlocked", self.POLLED)
                    del polled["controlSupported"]
                    owner, gate, entered, _ = self.lock_fixture(self.lock("unlocked", self.BEFORE), [polled] if kept else [], error)

                    async def command() -> None:
                        """Expect the caller's own error."""
                        with self.assertRaises(RuntimeError if error is unknown else asyncio.CancelledError):
                            await _LOCK["EufySmartLock"](owner, "door").async_lock()

                    locks = await self.poll_around(owner, gate, entered, command)
                    self.assertEqual(locks.get("door"), {**polled, "state": "unknown", "available": False, "stateObservedAt": self.BEFORE} if kept else None)

    async def test_settings_change_during_a_poll_follows_the_same_rule(self) -> None:
        """A confirmed setting stays, an uncertain one stays unknown, and the poll still removes the lock."""
        cached = {"serial": "door", "name": "Door", "model": "T85F1", "state": "locked", "available": True, "batteryPercent": 70,
                  "stateObservedAt": self.BEFORE, "settings": self.SETTINGS}
        confirmed = {**self.SETTINGS, "autoLock": True, "observedAt": self.REPLIED}
        cases = (("confirmed", {**cached, "stateObservedAt": self.REPLIED, "settings": confirmed}, confirmed, self.REPLIED),
                 ("uncertain", _CLIENT["GatewayClientError"]("synthetic", code="outcome_unknown"), None, self.POLLED))
        for name, outcome, settings, observed in cases:
            for kept in (True, False):
                with self.subTest(name, kept=kept):
                    polled = {**cached, "name": "Renamed", "stateObservedAt": self.POLLED, "settings": {**self.SETTINGS, "observedAt": self.POLLED}}
                    owner, gate, entered, _ = self.lock_fixture(cached, [polled] if kept else [], outcome)
                    entity = _LOCK["EufyLockSettingEntity"](owner, "door", "autoLock")

                    async def change() -> None:
                        """Turn auto-lock on, expecting an error only if the outcome is uncertain."""
                        if settings:
                            await entity.async_set_setting(True)
                        else:
                            with self.assertRaises(RuntimeError):
                                await entity.async_set_setting(True)

                    locks = await self.poll_around(owner, gate, entered, change)
                    expected = {**{key: value for key, value in polled.items() if key != "settings"}, "stateObservedAt": observed}
                    self.assertEqual(locks.get("door"), {**expected, **({"settings": settings} if settings else {})} if kept else None)

    async def test_poll_cannot_restore_settings_withdrawn_before_an_uncertain_change(self) -> None:
        """The settings were already missing when the poll started, so only the request shows that they are in doubt."""
        unknown = _CLIENT["GatewayClientError"]("synthetic", code="outcome_unknown")
        cached = {"serial": "door", "name": "Door", "model": "T85F1", "state": "locked", "available": True, "batteryPercent": 70,
                  "stateObservedAt": self.BEFORE, "settings": self.SETTINGS}
        withdrawn = {key: value for key, value in cached.items() if key != "settings"}
        old = {**cached, "stateObservedAt": self.POLLED, "settings": {**self.SETTINGS, "observedAt": self.POLLED}}
        fresh = {**cached, "stateObservedAt": self.LATER, "settings": {**self.SETTINGS, "autoLock": True, "observedAt": self.LATER}}
        for name in ("cancelled", "uncertain", "lock command"):
            with self.subTest(name):
                owner, gate, entered, sibling = self.lock_fixture(cached, [old], None)
                sent, answer = asyncio.Event(), asyncio.Event()

                async def request(*_args: Any) -> dict[str, Any]:
                    """Hold the request until the poll is waiting, then end it."""
                    sent.set()
                    await answer.wait()
                    if name == "lock command":
                        return {**withdrawn, "stateObservedAt": self.REPLIED}
                    raise unknown

                owner.client.set_lock_state = owner.client.set_lock_setting = request
                entity = _LOCK["EufyLockSettingEntity"](owner, "door", "autoLock")
                self.assertTrue(entity.available)
                change = asyncio.create_task(_LOCK["EufySmartLock"](owner, "door").async_lock() if name == "lock command"
                                             else entity.async_set_setting(True))
                await asyncio.wait_for(sent.wait(), 1)
                _NAMESPACE["_apply_event"](owner, {"locks": [withdrawn, sibling]})
                self.assertFalse(entity.available)

                async def finish() -> None:
                    """End the request while the poll waits, and check the caller's own error."""
                    if name == "cancelled":
                        change.cancel()
                        with self.assertRaises(asyncio.CancelledError):
                            await change
                        return
                    answer.set()
                    if name == "uncertain":
                        with self.assertRaises(RuntimeError) as raised:
                            await change
                        self.assertIs(raised.exception.__cause__, unknown)
                    else:
                        await change

                locks = await self.poll_around(owner, gate, entered, finish)
                if name == "lock command":

                    # Nothing put the settings in doubt, so the poll may recover them.
                    self.assertEqual(locks["door"], {**old, "stateObservedAt": self.REPLIED})
                    self.assertTrue(entity.available)
                    continue
                self.assertEqual(locks["door"], {**withdrawn, "stateObservedAt": self.POLLED})
                self.assertFalse(entity.available)
                _NAMESPACE["_apply_event"](owner, {"locks": [fresh, sibling]})
                self.assertEqual((entity.available, entity.setting_value), (True, True))
