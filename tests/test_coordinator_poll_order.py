"""Exercise recovery-poll ordering against confirmed updates without HA I/O.

Tests execute the production coordinator methods with controlled HTTP waits.
The fixture owns all rows and callbacks. No device commands or network run.
"""
from __future__ import annotations

import ast
import asyncio
from datetime import datetime, timedelta, timezone
from functools import partial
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
                           and node.name in {"_async_update_data", "async_set_camera", "async_set_lock", "async_doubt_lock",
                                           "_outdate_reading", "lock_doubt_counts", "async_confirm_lock", "_settle_lock", "_apply_event"}],
                      type_ignores=[])


def _load(file: str, names: set[str], namespace: dict[str, Any]) -> dict[str, Any]:
    """Compile whole shipped functions and classes without Home Assistant."""
    tree = ast.parse((_SOURCE.parent / file).read_text())
    future = ast.ImportFrom(module="__future__", names=[ast.alias(name="annotations")], level=0)
    nodes = [node for node in tree.body if isinstance(node, (ast.ClassDef, ast.FunctionDef)) and node.name in names
             or isinstance(node, ast.Assign) and getattr(node.targets[0], "id", None) in names]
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


_CLIENT = _load("client.py", {"lock_reading_is_current", "lock_setting_is_current", "LOCK_SETTING_GROUPS", "lock_fact_time",
                              "keep_newer_lock_facts", "doubt_lock_facts", "settle_lock_facts", "keep_latest_lock_facts",
                              "latest_lock_facts", "lock_time_is_impossible",
                              "GatewayClientError"}, {"Any": Any, "datetime": datetime, "timezone": timezone})
_LOCK = _load("lock.py", {"EufyLockEntity", "EufySmartLock", "EufyLockSettingEntity", "EufyLockKeypadLockout"}, {
    **_CLIENT, "asyncio": asyncio, "CoordinatorEntity": _CoordinatorEntity, "LockEntity": type("LockEntity", (), {
        "_attr_is_locking": None, "_attr_is_unlocking": None}), "EufyGatewayCoordinator": object,
    "SensorEntity": type("SensorEntity", (), {}), "SensorDeviceClass": SimpleNamespace(TIMESTAMP="timestamp"), "datetime": datetime,
    "EntityCategory": SimpleNamespace(CONFIG="config"), "HomeAssistantError": RuntimeError})
_NAMESPACE = {"asyncio": asyncio, "Any": Any, "GatewayClientError": RuntimeError,
              "UpdateFailed": RuntimeError, **{name: _CLIENT[name] for name in (
                  "keep_newer_lock_facts", "doubt_lock_facts", "settle_lock_facts", "keep_latest_lock_facts", "latest_lock_facts")}}
exec(compile(ast.fix_missing_locations(_METHODS), str(_SOURCE), "exec"), _NAMESPACE)


def _project_lock() -> Any:
    """Load the client's own check of one lock record."""
    tree = ast.parse((_SOURCE.parent / "client.py").read_text())
    client = next(node for node in tree.body if isinstance(node, ast.ClassDef) and node.name == "GatewayClient")
    node = next(node for node in client.body if isinstance(node, ast.FunctionDef) and node.name == "_lock_state")
    node.decorator_list = []
    namespace = {"Any": Any, "datetime": datetime, "GatewayClientError": _CLIENT["GatewayClientError"]}
    exec(compile(ast.fix_missing_locations(ast.Module(body=[node], type_ignores=[])), "client.py", "exec"), namespace)
    return namespace["_lock_state"]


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
        owner = SimpleNamespace(data=data, _lock_events={}, _lock_inventories=0, _lock_doubts={},
                                _lock_doubt_counts={}, _lock_latest={})
        for name in ("_settle_lock", "_outdate_reading"):
            setattr(owner, name, partial(_NAMESPACE[name], owner))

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

        for name in ("async_doubt_lock", "lock_doubt_counts", "async_confirm_lock"):
            setattr(owner, name, partial(_NAMESPACE[name], owner))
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

    async def test_keypad_lockout_during_a_poll_is_not_lost(self) -> None:
        """A C33 lockout has its own time and changes neither the reading nor the last event, so the newer time stays."""
        base = {"serial": "door", "name": "Door", "model": "T85L0", "state": "locked", "available": True, "batteryPercent": 70, "readOnly": True,
                "observationSource": "device_query", "stateObservedAt": self.BEFORE,
                "lastEvent": {"action": "locked", "method": "keypad", "userName": None, "receivedAt": self.BEFORE}}
        old, event, newer = self.BEFORE, self.POLLED, self.REPLIED
        for cached in (None, old):
            for polled, wanted in ((None, event), (old, event), (event, event), (newer, newer)):
                for single in (True, False):
                    with self.subTest(cached=cached, polled=polled, single=single):
                        owner, gate, entered, sibling = self.lock_fixture({**base, "keypadLockoutAt": cached}, [
                            {**base, "stateObservedAt": self.POLLED, "keypadLockoutAt": polled}], None)
                        sensor = _LOCK["EufyLockKeypadLockout"](owner, "door")

                        async def lockout() -> None:
                            """Deliver the lockout while the poll is open."""
                            record = {**base, "keypadLockoutAt": event}
                            _NAMESPACE["_apply_event"](owner, {"lock": record} if single else {"locks": [record, {**sibling, "name": "Recovered"}]})
                            self.assertEqual(sensor.native_value, datetime.fromisoformat(event))

                        locks = await self.poll_around(owner, gate, entered, lockout)
                        self.assertEqual(sensor.native_value, datetime.fromisoformat(wanted))
                        self.assertEqual(locks["door"], {**base, "stateObservedAt": self.POLLED, "keypadLockoutAt": wanted})

                        # A later poll with a genuinely newer lockout replaces it.
                        owner.client.locks = lambda: asyncio.sleep(0, [{**base, "keypadLockoutAt": self.LATER}, sibling])
                        owner.async_set_updated_data(await _NAMESPACE["_async_update_data"](owner))
                        self.assertEqual(sensor.native_value, datetime.fromisoformat(self.LATER))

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
                    self.assertEqual(locks.get("door"), {**polled, "state": "unknown", "available": False} if kept else None)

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


class LockDoubtTests(unittest.IsolatedAsyncioTestCase):
    """Withhold what a cancelled or uncertain request may have changed until a strictly newer reading."""

    fixture, lock_fixture = LockPollOrderTests.fixture, LockPollOrderTests.lock_fixture
    lock, SETTINGS = LockPollOrderTests.lock, LockPollOrderTests.SETTINGS
    BEFORE, POLLED, REPLIED, LATER = (getattr(LockPollOrderTests, name) for name in ("BEFORE", "POLLED", "REPLIED", "LATER"))
    BETWEEN = (datetime.now(timezone.utc) - timedelta(seconds=25)).isoformat()
    PATHS = ("poll", "full inventory", "single update")

    def e30(self, state: str, observed: str, **changes: Any) -> dict[str, Any]:
        """Author one E30 record with settings read at the same time."""
        return {"serial": "door", "name": "Door", "model": "T85F1", "state": state, "available": True, "batteryPercent": 70,
                "stateObservedAt": observed, "settings": {**self.SETTINGS, "observedAt": observed, "notificationsObservedAt": observed}, **changes}

    async def start(self, cached: dict[str, Any], outcome: str, request: Any, during: Any = lambda _owner: None) -> Any:
        """End one request in doubt before any poll starts, and check the caller's own error."""
        owner, gate, _, sibling = self.lock_fixture(cached, [], None)
        gate.set()
        sent, answer = asyncio.Event(), asyncio.Event()
        unknown = _CLIENT["GatewayClientError"]("synthetic", code="outcome_unknown")

        async def wait(*_args: Any) -> dict[str, Any]:
            """Hold the request open, as a slow gateway does."""
            sent.set()
            await answer.wait()
            raise unknown

        owner.client.set_lock_state = owner.client.set_lock_setting = wait
        owner.sibling = sibling
        task = asyncio.create_task(request(owner))
        await asyncio.wait_for(sent.wait(), 1)
        during(owner)
        if outcome == "cancelled":
            task.cancel()
            with self.assertRaises(asyncio.CancelledError):
                await task
        else:
            answer.set()
            with self.assertRaises(RuntimeError) as raised:
                await task
            self.assertIs(raised.exception.__cause__, unknown)
        return owner

    async def deliver(self, owner: Any, path: str, record: dict[str, Any] | None) -> None:
        """Bring one record, or the lock's removal, in through one of the three ways."""
        rows = [record, owner.sibling] if record else [owner.sibling]
        if path == "poll":
            async def locks() -> list[dict[str, Any]]:
                return rows
            owner.client.locks = locks
            owner.async_set_updated_data(await _NAMESPACE["_async_update_data"](owner))
        else:
            _NAMESPACE["_apply_event"](owner, {"lock": record} if path == "single update" else {"locks": rows})
        self.assertEqual(owner.locks["sibling"], owner.sibling)

    async def test_bolt_stays_unknown_until_a_strictly_newer_reading(self) -> None:
        """The gateway may still hold the reading from before the bolt moved."""
        for outcome in ("cancelled", "uncertain"):
            for make in (self.e30, self.lock):
                for newer in self.PATHS:
                    with self.subTest(outcome=outcome, model=make.__name__, newer=newer):
                        original = make("locked", self.POLLED)
                        owner = await self.start(original, outcome, lambda owner: _LOCK["EufySmartLock"](owner, "door").async_unlock())
                        entity = _LOCK["EufySmartLock"](owner, "door")
                        self.assertEqual((entity.available, entity.is_locked), (False, None))
                        for path in (*self.PATHS, *self.PATHS):
                            for record in (original, make("locked", self.BEFORE), make("unlocked", self.BETWEEN, available=False)):
                                await self.deliver(owner, path, record)
                                self.assertEqual((owner.locks["door"]["state"], owner.locks["door"]["available"]), ("unknown", False))
                                self.assertEqual((entity.available, entity.is_locked), (False, None))
                        moved = make("unlocked", self.REPLIED)
                        await self.deliver(owner, newer, moved)
                        self.assertEqual(owner.locks["door"], moved)
                        self.assertEqual((entity.available, entity.is_locked), (True, False))

                        # The reading from before the command may still arrive, but it stays older than the new one.
                        for path in self.PATHS:
                            for old in (original, make("locked", self.BEFORE), {**original, "state": "unknown", "available": False, "batteryPercent": None}):
                                await self.deliver(owner, path, {**old, "name": "Renamed"})
                                self.assertEqual(owner.locks["door"], {**moved, "name": "Renamed"})
                                self.assertEqual((entity.available, entity.is_locked), (True, False))

                        # Later records count as usual.
                        await self.deliver(owner, "poll", make("locked", self.LATER))
                        self.assertEqual((entity.available, entity.is_locked), (True, True))

    async def test_reading_from_the_future_does_not_clear_a_doubt(self) -> None:
        """It proves nothing, and must not let the reading from before the request return while that is still current."""
        ahead = (datetime.now(timezone.utc) + timedelta(hours=1)).isoformat()
        for outcome in ("cancelled", "uncertain"):
            for make in (self.e30, self.lock):
                for path in self.PATHS:
                    with self.subTest(outcome=outcome, model=make.__name__, path=path):
                        original = make("locked", self.BEFORE)
                        owner = await self.start(original, outcome, lambda owner: _LOCK["EufySmartLock"](owner, "door").async_unlock())
                        entity = _LOCK["EufySmartLock"](owner, "door")
                        for way, record in ((path, make("unlocked", ahead)), *((replay, original) for replay in self.PATHS)):
                            await self.deliver(owner, way, record)
                            self.assertEqual((owner.locks["door"]["state"], owner.locks["door"]["available"]), ("unknown", False))
                            self.assertEqual((entity.available, entity.is_locked), (False, None))
                        await self.deliver(owner, path, make("unlocked", self.REPLIED))
                        self.assertEqual((entity.available, entity.is_locked), (True, False))

        for path in self.PATHS:
            with self.subTest("settings", path=path):
                original = self.e30("locked", self.BEFORE)
                owner = await self.start(original, "cancelled", lambda owner: _LOCK["EufyLockSettingEntity"](owner, "door", "autoLock").async_set_setting(True))
                entities = [_LOCK["EufyLockSettingEntity"](owner, "door", setting) for setting in ("autoLock", "notifications")]
                for way, record in ((path, self.e30("locked", ahead)), *((replay, original) for replay in self.PATHS)):
                    await self.deliver(owner, way, record)
                    self.assertEqual([entity.available for entity in entities], [False, False])
                await self.deliver(owner, path, self.e30("locked", self.REPLIED))
                self.assertEqual([entity.available for entity in entities], [True, True])

    async def test_reading_slightly_ahead_clears_the_doubt_once_its_time_comes(self) -> None:
        """The two clocks may differ a little, and the gateway repeats its last reading in every poll."""
        class Later(datetime):
            """Stand in for the same clock ten seconds later."""

            @classmethod
            def now(cls, tz: Any = None) -> datetime:
                """Return the later time."""
                return datetime.now(tz) + timedelta(seconds=10)

        self.addCleanup(_CLIENT.__setitem__, "datetime", datetime)
        for path in self.PATHS:
            with self.subTest(path=path):
                _CLIENT["datetime"] = datetime
                owner = await self.start(self.e30("locked", self.BEFORE), "cancelled", lambda owner: _LOCK["EufySmartLock"](owner, "door").async_unlock())
                moved = self.e30("unlocked", (datetime.now(timezone.utc) + timedelta(seconds=5)).isoformat())
                await self.deliver(owner, path, moved)
                self.assertEqual(owner.locks["door"]["state"], "unknown")
                _CLIENT["datetime"] = Later
                await self.deliver(owner, "poll", moved)
                self.assertEqual(owner.locks["door"], moved)

    async def test_poll_with_a_time_from_the_future_does_not_prolong_a_doubt(self) -> None:
        """Otherwise the bolt would stay unknown until the clock reached that time."""
        polled = self.lock("unlocked", (datetime.now(timezone.utc) + timedelta(hours=1)).isoformat())
        owner, gate, entered, sibling = self.lock_fixture(self.lock("locked", self.BEFORE), [polled],
                                                          _CLIENT["GatewayClientError"]("synthetic", code="outcome_unknown"))
        owner.sibling = sibling

        task = asyncio.create_task(_NAMESPACE["_async_update_data"](owner))
        await asyncio.wait_for(entered.wait(), 1)
        with self.assertRaises(RuntimeError):
            await _LOCK["EufySmartLock"](owner, "door").async_unlock()
        gate.set()
        owner.async_set_updated_data(await asyncio.wait_for(task, 1))
        self.assertEqual(owner.locks["door"]["state"], "unknown")
        await asyncio.sleep(0.002)
        moved = self.lock("unlocked", datetime.now(timezone.utc).isoformat())
        await self.deliver(owner, "poll", moved)
        self.assertEqual(owner.locks["door"], moved)

    async def test_reading_without_a_possible_time_withdraws_the_last_one(self) -> None:
        """The gateway has replaced its reading, so neither that one nor an older one may return."""
        newest, later = self.e30("locked", self.POLLED), self.e30("unlocked", self.REPLIED)
        ahead = (datetime.now(timezone.utc) + timedelta(hours=1)).isoformat()
        for wrong in (ahead, None, "soon"):
            for path in self.PATHS:
                with self.subTest(wrong=wrong, path=path):
                    owner, gate, _, sibling = self.lock_fixture(newest, [], None)
                    owner.sibling = sibling
                    gate.set()
                    entities = [_LOCK["EufySmartLock"](owner, "door"), *(_LOCK["EufyLockSettingEntity"](owner, "door", setting)
                                                                         for setting in ("autoLock", "notifications"))]
                    await self.deliver(owner, path, newest)
                    self.assertEqual([entity.available for entity in entities], [True, True, True])
                    await self.deliver(owner, path, self.e30("unlocked", wrong))
                    for replay in self.PATHS:
                        for record in (newest, self.e30("unlocked", self.BEFORE)):
                            self.assertEqual([entity.available for entity in entities], [False, False, False])
                            await self.deliver(owner, replay, record)
                    self.assertEqual([entity.available for entity in entities], [False, False, False])
                    await self.deliver(owner, path, later)
                    self.assertEqual(owner.locks["door"], later)

    async def test_confirmed_reply_replaces_a_reading_from_the_future(self) -> None:
        """A cached time that cannot be right does not beat the reply, also after the gateway withdrew it."""
        ahead, reply = self.e30("locked", (datetime.now(timezone.utc) + timedelta(hours=1)).isoformat()), self.e30("unlocked", self.REPLIED)
        withdrawn = {**ahead, "settings": dict.fromkeys(ahead["settings"])}
        for arrived in (ahead, withdrawn):
            with self.subTest(withdrawn=arrived is withdrawn):
                owner, _, _, sibling = self.lock_fixture(ahead, [], None)

                async def confirm(*_args: Any) -> dict[str, Any]:
                    """Publish one more record before the reply."""
                    _NAMESPACE["_apply_event"](owner, {"locks": [arrived, sibling]})
                    return reply

                owner.client.set_lock_setting = confirm
                await _LOCK["EufyLockSettingEntity"](owner, "door", "autoLock").async_set_setting(False)
                self.assertEqual(owner.locks["door"], reply)

    async def test_reply_that_was_on_its_way_does_not_settle_a_later_doubt(self) -> None:
        """The gateway may have read the lock for one request before it acted on the other."""
        original, reply = self.e30("locked", self.BEFORE), self.e30("locked", self.POLLED)
        reply["settings"] = {**reply["settings"], "autoLock": True}
        owner, gate, _, sibling = self.lock_fixture(original, [], None)
        owner.sibling, answer = sibling, asyncio.Event()
        gate.set()

        async def confirm(*_args: Any) -> dict[str, Any]:
            """Hold the settings change open."""
            await answer.wait()
            return reply

        async def fail(*_args: Any) -> None:
            """End the command in doubt."""
            raise _CLIENT["GatewayClientError"]("synthetic", code="outcome_unknown")

        owner.client.set_lock_setting, owner.client.set_lock_state = confirm, fail
        change = asyncio.create_task(_LOCK["EufyLockSettingEntity"](owner, "door", "autoLock").async_set_setting(True))
        await asyncio.sleep(0)
        with self.assertRaises(RuntimeError):
            await _LOCK["EufySmartLock"](owner, "door").async_unlock()
        answer.set()
        await change
        self.assertEqual(owner.locks["door"], {**reply, "state": "unknown", "available": False})
        await self.deliver(owner, "poll", self.e30("unlocked", self.REPLIED))
        self.assertEqual(owner.locks["door"]["state"], "unlocked")

    async def test_inventory_still_removes_the_lock_or_withdraws_control_in_doubt(self) -> None:
        """Only the bolt is in doubt, not whether the lock exists or may be controlled."""
        for path in ("poll", "full inventory"):
            for outcome in ("cancelled", "uncertain"):
                with self.subTest(path=path, outcome=outcome):
                    original = self.lock("locked", self.BEFORE)
                    owner = await self.start(original, outcome, lambda owner: _LOCK["EufySmartLock"](owner, "door").async_unlock())
                    entity = _LOCK["EufySmartLock"](owner, "door")
                    plain = {key: value for key, value in original.items() if key != "controlSupported"}
                    await self.deliver(owner, path, plain)
                    self.assertEqual(owner.locks["door"], {**plain, "state": "unknown", "available": False})
                    await self.deliver(owner, path, {**plain, "state": "unlocked", "stateObservedAt": self.LATER})
                    self.assertEqual((entity.available, entity.is_locked), (False, False), "a newer reading does not restore control")

                    owner = await self.start(original, outcome, lambda owner: _LOCK["EufySmartLock"](owner, "door").async_unlock())
                    await self.deliver(owner, path, None)
                    self.assertNotIn("door", owner.locks)
                    await self.deliver(owner, path, original)
                    self.assertEqual(owner.locks["door"]["state"], "unknown", "the old reading does not return with the lock")

    async def test_older_reading_never_replaces_a_newer_one(self) -> None:
        """This holds without any command, after a removal and for each group of settings by its own time."""
        newest, older = self.e30("unlocked", self.REPLIED), self.e30("locked", self.POLLED)
        older["settings"] = {**older["settings"], "autoLock": True, "notifications": False}
        for path in self.PATHS:
            with self.subTest(path):
                owner, gate, _, sibling = self.lock_fixture(newest, [], None)
                owner.sibling = sibling
                gate.set()
                await self.deliver(owner, path, newest)
                await self.deliver(owner, path, older)
                self.assertEqual(owner.locks["door"], newest)

                # Only the notification settings are newer here.
                mixed = {**older, "settings": {**older["settings"], "notificationsObservedAt": self.LATER}}
                await self.deliver(owner, path, mixed)
                self.assertEqual(owner.locks["door"], {**newest, "settings": {
                    **newest["settings"], "notifications": False, "notificationsObservedAt": self.LATER}})
                if path != "single update":
                    await self.deliver(owner, path, None)
                    self.assertNotIn("door", owner.locks)
                    await self.deliver(owner, path, older)
                    self.assertEqual((owner.locks["door"]["state"], owner.locks["door"]["stateObservedAt"]), ("unlocked", self.REPLIED))

    async def test_same_or_older_reading_does_not_undo_a_withdrawal(self) -> None:
        """The gateway withdraws a reading by marking the lock unavailable, and settings by clearing their time.

        The bolt and each group of settings are withdrawn on their own, so a replay
        restores none of those and leaves the others alone.
        """
        newest, older, later = (self.e30(state, moment) for state, moment in (("unlocked", self.REPLIED), ("locked", self.POLLED), ("locked", self.LATER)))
        bolt = {"state": "unknown", "available": False, "batteryPercent": None}
        lock_settings = dict.fromkeys(("volume", "autoLock", "autoLockDelaySeconds", "observedAt"))
        notifications = dict.fromkeys(("notifications", "lockedNotifications", "unlockedNotifications", "notificationsObservedAt"))
        cases = {"everything": (bolt, {**lock_settings, **notifications}), "bolt": (bolt, {}),
                 "lock settings": ({}, lock_settings), "notifications": ({}, notifications)}
        for name, (facts, settings) in cases.items():
            for path in self.PATHS:
                with self.subTest(withdrawn=name, path=path):
                    owner, gate, _, sibling = self.lock_fixture(newest, [], None)
                    owner.sibling = sibling
                    gate.set()
                    entities = [_LOCK["EufySmartLock"](owner, "door"), *(_LOCK["EufyLockSettingEntity"](owner, "door", setting)
                                                                         for setting in ("autoLock", "notifications"))]
                    await self.deliver(owner, path, newest)
                    withdrawn = {**newest, **facts, "settings": {**newest["settings"], **settings}}
                    await self.deliver(owner, path, withdrawn)
                    shown = [entity.available for entity in entities]
                    self.assertEqual(shown, [not facts, not facts and "autoLock" not in settings, not facts and "notifications" not in settings])
                    for replay in self.PATHS:
                        for record in (newest, older, newest):
                            await self.deliver(owner, replay, record)
                            self.assertEqual(owner.locks["door"], withdrawn)
                            self.assertEqual([entity.available for entity in entities], shown)
                    if path != "single update":
                        await self.deliver(owner, path, None)
                        await self.deliver(owner, path, newest)
                        self.assertEqual(owner.locks["door"], withdrawn, "a removal does not make the lock forget")
                    await self.deliver(owner, path, later)
                    self.assertEqual(owner.locks["door"], later)
                    self.assertEqual([entity.available for entity in entities], [True, True, True])

    async def test_withdrawal_does_not_block_readings_after_a_clock_correction(self) -> None:
        """Beyond six minutes the same time may be a new reading, so nothing is held back."""
        for seconds in (-3_600, 3_600):
            record = self.e30("unlocked", (datetime.now(timezone.utc) + timedelta(seconds=seconds)).isoformat())
            for path in self.PATHS:
                with self.subTest(seconds=seconds, path=path):
                    owner, gate, _, sibling = self.lock_fixture(record, [], None)
                    owner.sibling = sibling
                    gate.set()
                    await self.deliver(owner, path, {**record, "state": "unknown", "available": False, "settings": dict.fromkeys(self.SETTINGS)})
                    for reading in (record, self.e30("locked", self.BEFORE)):
                        await self.deliver(owner, path, reading)
                        self.assertEqual(owner.locks["door"], reading)

    async def test_expired_or_impossible_time_does_not_block_readings(self) -> None:
        """A corrected gateway clock must not hide good readings for as long as the correction."""
        now = datetime.now(timezone.utc)
        good = self.e30("unlocked", self.REPLIED)
        for name, seconds in (("clock was far ahead", 3_600), ("clock was slightly ahead", 5)):
            for path in self.PATHS:
                with self.subTest(name, path=path):
                    ahead = self.e30("locked", (now + timedelta(seconds=seconds)).isoformat())
                    owner, gate, _, sibling = self.lock_fixture(ahead, [], None)
                    owner.sibling = sibling
                    gate.set()
                    await self.deliver(owner, path, ahead)
                    await self.deliver(owner, path, good)
                    self.assertEqual(owner.locks["door"], good if seconds > 360 else ahead)

    async def test_lock_removed_before_the_doubt_does_not_return_with_its_old_reading(self) -> None:
        """The cache no longer shows the old reading, so the request's own copy has to."""
        original = self.e30("locked", self.BEFORE)
        owner = await self.start(original, "cancelled", lambda owner: _LOCK["EufySmartLock"](owner, "door").async_unlock(),
                                 lambda owner: _NAMESPACE["_apply_event"](owner, {"locks": [owner.sibling]}))
        self.assertNotIn("door", owner.locks)
        for path in self.PATHS:
            await self.deliver(owner, path, original)
            self.assertEqual((owner.locks["door"]["state"], owner.locks["door"]["available"]), ("unknown", False))

    async def test_reading_published_before_the_lock_was_removed_does_not_settle_the_doubt(self) -> None:
        """Neither the cache nor the request's own copy shows this reading, but it was published before the doubt."""
        first = self.e30("unlocked", self.POLLED)

        def during(owner: Any) -> None:
            """Publish one more reading and then remove the lock."""
            _NAMESPACE["_apply_event"](owner, {"lock": first})
            _NAMESPACE["_apply_event"](owner, {"locks": [owner.sibling]})

        for path in self.PATHS:
            with self.subTest(path=path):
                owner = await self.start(self.e30("locked", self.BEFORE), "cancelled", lambda owner: _LOCK["EufySmartLock"](owner, "door").async_unlock(), during)
                await self.deliver(owner, path, first)
                self.assertEqual((owner.locks["door"]["state"], owner.locks["door"]["available"]), ("unknown", False))
                await self.deliver(owner, path, self.e30("locked", self.REPLIED))
                self.assertEqual(owner.locks["door"]["state"], "locked")

    async def test_reading_published_before_the_doubt_does_not_settle_it(self) -> None:
        """The gateway reads the lock before it sends a command, so that reading is no result."""
        first = self.e30("locked", self.POLLED)
        owner = await self.start(self.e30("locked", self.BEFORE), "cancelled", lambda owner: _LOCK["EufySmartLock"](owner, "door").async_unlock(),
                                 lambda owner: _NAMESPACE["_apply_event"](owner, {"lock": first}))
        await self.deliver(owner, "poll", first)
        self.assertEqual(owner.locks["door"]["state"], "unknown")
        await self.deliver(owner, "poll", self.e30("unlocked", self.REPLIED))
        self.assertEqual(owner.locks["door"]["state"], "unlocked")

    async def test_reading_from_a_poll_that_was_running_does_not_settle_a_doubt_later(self) -> None:
        """A poll held open during the request may have read the lock before it acted, so its reading never counts."""
        polled = self.lock("unlocked", self.POLLED)
        owner, gate, entered, sibling = self.lock_fixture(self.lock("unlocked", self.BEFORE), [polled],
                                                          _CLIENT["GatewayClientError"]("synthetic", code="outcome_unknown"))
        owner.sibling = sibling
        task = asyncio.create_task(_NAMESPACE["_async_update_data"](owner))
        await asyncio.wait_for(entered.wait(), 1)
        with self.assertRaises(RuntimeError):
            await _LOCK["EufySmartLock"](owner, "door").async_lock()
        gate.set()
        owner.async_set_updated_data(await asyncio.wait_for(task, 1))
        for path in self.PATHS:
            await self.deliver(owner, path, polled)
            self.assertEqual(owner.locks["door"]["state"], "unknown")
        await self.deliver(owner, "poll", self.lock("locked", self.REPLIED))
        self.assertEqual(owner.locks["door"]["state"], "locked")

    async def test_first_reading_during_a_poll_is_not_lost(self) -> None:
        """An E30 or C33 has no reading and no time until the gateway first asks it, which a poll may still report.

        A poll whose time cannot be right proves no more than one without a time.
        """
        ahead = (datetime.now(timezone.utc) + timedelta(hours=1)).isoformat()
        nothing = {"state": "unknown", "available": False, "batteryPercent": None}
        settings = {"observedAt": None, "notificationsObservedAt": None, **dict.fromkeys(self.SETTINGS)}
        lever = {"model": "T85L0", "readOnly": True, "observationSource": "device_query", "keypadLockoutAt": None}
        for model in ("E30", "C33"):
            fresh = self.e30("unlocked", self.POLLED)
            initial = {**fresh, **nothing, "stateObservedAt": None, "settings": settings}
            if model == "C33":
                fresh, initial = ({**{key: value for key, value in record.items() if key != "settings"}, **lever} for record in (fresh, initial))
            for single in (True, False):
                for answer in ("undated", "ahead", "withdrawn"):
                    with self.subTest(model=model, single=single, answer=answer):
                        withdrawn = answer == "withdrawn"
                        polled = {**fresh, **nothing} if withdrawn else initial
                        if answer == "ahead":
                            polled = {**fresh, "state": "locked", "stateObservedAt": ahead}
                            if model == "E30":
                                polled["settings"] = {**dict.fromkeys(fresh["settings"], False), "observedAt": ahead, "notificationsObservedAt": ahead}
                        owner, gate, entered, sibling = self.lock_fixture(initial, [polled], None)
                        owner.sibling = sibling
                        entity = _LOCK["EufyLockEntity"](owner, "door")
                        self.assertFalse(entity.available)
                        task = asyncio.create_task(_NAMESPACE["_async_update_data"](owner))
                        await asyncio.wait_for(entered.wait(), 1)
                        _NAMESPACE["_apply_event"](owner, {"lock": fresh} if single else {"locks": [fresh, sibling]})
                        self.assertTrue(entity.available)
                        gate.set()
                        owner.async_set_updated_data(await asyncio.wait_for(task, 1))
                        wanted = ("unknown", False) if withdrawn else ("unlocked", True)
                        self.assertEqual((owner.locks["door"]["state"], entity.available), wanted)
                        self.assertEqual(owner.locks["door"].get("settings"), fresh.get("settings"))
                        for path in self.PATHS:
                            await self.deliver(owner, path, fresh)
                            self.assertEqual((owner.locks["door"]["state"], entity.available), wanted)
                            self.assertEqual(owner.locks["door"].get("settings"), fresh.get("settings"))

                        # The gateway withdraws the reading, which keeps its time, or starts again without one.
                        for gone in ({**fresh, **nothing}, initial):
                            await self.deliver(owner, "poll", gone)
                            self.assertEqual((owner.locks["door"]["state"], entity.available), ("unknown", False))
                            await self.deliver(owner, "poll", fresh)
                            self.assertEqual((owner.locks["door"]["state"], entity.available), ("unknown", False))
                        later = {**fresh, "state": "locked", "stateObservedAt": self.REPLIED}
                        await self.deliver(owner, "poll", later)
                        self.assertEqual((owner.locks["door"]["state"], entity.available), ("locked", True))

    async def test_repeated_reading_survives_a_poll_that_misdates_it(self) -> None:
        """A poll whose time cannot be right is no withdrawal, so the reading that was just repeated stays."""
        nothing = {"state": "unknown", "available": False, "batteryPercent": None}
        groups = _CLIENT["LOCK_SETTING_GROUPS"]
        reading = self.e30("unlocked", self.POLLED)
        lever = {**{key: value for key, value in reading.items() if key != "settings"}, "model": "T85L0", "readOnly": True,
                 "observationSource": "device_query", "keypadLockoutAt": None}
        ahead = (datetime.now(timezone.utc) + timedelta(hours=1)).isoformat()

        def misdate(record: dict[str, Any], fact: str, moment: str) -> dict[str, Any]:
            """Return other values for one group, with a wrong time."""
            if fact == "stateObservedAt":
                return {**record, "state": "locked", "batteryPercent": 5, fact: moment}
            return {**record, "settings": {**record["settings"], **dict.fromkeys(groups[fact], True), fact: moment}}

        def withdraw(record: dict[str, Any], fact: str) -> dict[str, Any]:
            """Return the record with one group withdrawn."""
            return {**record, **nothing} if fact == "stateObservedAt" else {**record, "settings": {**record["settings"], **dict.fromkeys((*groups[fact], fact))}}

        cases = [(original, facts, wrong) for original, choices in (
            (reading, (("stateObservedAt",), *((fact,) for fact in groups), ("stateObservedAt", *groups))), (lever, (("stateObservedAt",),)))
            for facts in choices for wrong in (ahead, "soon")]
        for original, facts, wrong in cases:
            for single in (True, False):
                with self.subTest(model=original["model"], facts=facts, wrong=wrong, single=single):
                    polled = original
                    for fact in facts:
                        polled = misdate(polled, fact, wrong)
                    owner, gate, entered, sibling = self.lock_fixture(original, [polled], None)
                    owner.sibling = sibling
                    entity = _LOCK["EufyLockEntity"](owner, "door")
                    switches = [_LOCK["EufyLockSettingEntity"](owner, "door", setting) for setting in ("autoLock", "notifications") if "settings" in original]
                    task = asyncio.create_task(_NAMESPACE["_async_update_data"](owner))
                    await asyncio.wait_for(entered.wait(), 1)
                    _NAMESPACE["_apply_event"](owner, {"lock": dict(original)} if single else {"locks": [dict(original), sibling]})
                    gate.set()
                    owner.async_set_updated_data(await asyncio.wait_for(task, 1))
                    self.assertEqual(owner.locks["door"], original)
                    for path in self.PATHS:
                        await self.deliver(owner, path, original)
                        self.assertEqual(owner.locks["door"], original)
                        self.assertTrue(all(item.available for item in (entity, *switches)))

        # A genuine withdrawal in the poll still counts, also for a lock whose withdrawn time was wrong.
        for original in (reading, lever):
            for fact in ("stateObservedAt", *(groups if "settings" in original else ())):
                for polled in (withdraw(original, fact), *((withdraw(misdate(original, fact, ahead), fact),) if fact == "stateObservedAt" else ())):
                    with self.subTest("withdrawn", model=original["model"], fact=fact, time=polled["stateObservedAt"]):
                        owner, gate, entered, sibling = self.lock_fixture(original, [polled], None)
                        owner.sibling = sibling
                        entity = _LOCK["EufyLockEntity"](owner, "door") if fact == "stateObservedAt" else _LOCK["EufyLockSettingEntity"](
                            owner, "door", "autoLock" if fact == "observedAt" else "notifications")
                        task = asyncio.create_task(_NAMESPACE["_async_update_data"](owner))
                        await asyncio.wait_for(entered.wait(), 1)
                        _NAMESPACE["_apply_event"](owner, {"lock": dict(original)})
                        self.assertTrue(entity.available)
                        gate.set()
                        owner.async_set_updated_data(await asyncio.wait_for(task, 1))
                        for path in self.PATHS:
                            self.assertFalse(entity.available)
                            await self.deliver(owner, path, original)
                        self.assertFalse(entity.available)
                        newer = {**original, "stateObservedAt": self.REPLIED}
                        if fact != "stateObservedAt":
                            newer["settings"] = {**original["settings"], fact: self.REPLIED}
                        await self.deliver(owner, "poll", newer)
                        self.assertTrue(entity.available)

    async def test_each_group_survives_a_poll_with_an_impossible_time_on_its_own(self) -> None:
        """Only the group that the poll misdates keeps the reading that arrived or was repeated meanwhile.

        The others accept the newer reading from the poll, and a withdrawal still counts.
        """
        ahead = (datetime.now(timezone.utc) + timedelta(hours=1)).isoformat()
        fresh, newer = self.e30("unlocked", self.POLLED), self.e30("locked", self.REPLIED)
        newer["settings"] = {**newer["settings"], "autoLock": True, "notifications": False}
        groups = {"stateObservedAt": ("state", "available", "batteryPercent"), **_CLIENT["LOCK_SETTING_GROUPS"]}

        def part(record: dict[str, Any], fact: str) -> dict[str, Any]:
            """Return one group of facts with its time."""
            source = record if fact == "stateObservedAt" else record["settings"]
            return {key: source[key] for key in (*groups[fact], fact)}

        def change(record: dict[str, Any], fact: str, facts: dict[str, Any]) -> dict[str, Any]:
            """Return the record with one group replaced."""
            return {**record, **facts} if fact == "stateObservedAt" else {**record, "settings": {**record["settings"], **facts}}

        for wrong, start in ((wrong, start) for wrong in groups for start in (self.e30("locked", self.BEFORE), fresh)):
            for single in (True, False):
                with self.subTest(wrong=wrong, single=single, repeated=start is fresh):
                    polled = change(newer, wrong, {wrong: ahead})
                    owner, gate, entered, sibling = self.lock_fixture(start, [polled], None)
                    owner.sibling = sibling
                    task = asyncio.create_task(_NAMESPACE["_async_update_data"](owner))
                    await asyncio.wait_for(entered.wait(), 1)
                    _NAMESPACE["_apply_event"](owner, {"lock": dict(fresh)} if single else {"locks": [dict(fresh), sibling]})
                    gate.set()
                    owner.async_set_updated_data(await asyncio.wait_for(task, 1))
                    expected = change(newer, wrong, part(fresh, wrong))
                    self.assertEqual(owner.locks["door"], expected)
                    for path in self.PATHS:
                        await self.deliver(owner, path, fresh)
                        self.assertEqual(owner.locks["door"], expected)

                    # Once the gateway withdraws the group, only a strictly newer reading restores it.
                    gone = {"state": "unknown", "available": False, "batteryPercent": None} if wrong == "stateObservedAt" else dict.fromkeys((*groups[wrong], wrong))
                    withdrawn = change(expected, wrong, gone)
                    for record in (withdrawn, fresh, expected):
                        await self.deliver(owner, "poll", record)
                        self.assertEqual(owner.locks["door"], withdrawn)
                    await self.deliver(owner, "poll", newer)
                    self.assertEqual(owner.locks["door"], newer)

    async def test_poll_settles_only_doubts_from_before_it_started(self) -> None:
        """A request that ends in doubt during a poll says nothing about facts that it could not change.

        News that arrives meanwhile decides whether the lock exists and may be controlled,
        but an old reading in it does not cost the poll its newer ones.
        """
        unknown = _CLIENT["GatewayClientError"]("synthetic", code="outcome_unknown")
        original, polled = self.e30("locked", self.BEFORE), self.e30("unlocked", self.REPLIED)
        polled["settings"] = {**polled["settings"], "autoLock": True, "notifications": False}
        bare = {key: value for key, value in polled.items() if key != "settings"}
        withheld = {"state": "unknown", "available": False}
        settings, bolt = (lambda owner: _LOCK["EufyLockSettingEntity"](owner, "door", "autoLock").async_set_setting(True),
                          lambda owner: _LOCK["EufySmartLock"](owner, "door").async_unlock())
        cases = (("setting, then unlock", settings, bolt, {**polled, **withheld}), ("unlock, then setting", bolt, settings, bare),
                 ("setting twice", settings, settings, bare), ("unlock twice", bolt, bolt, {**polled, **withheld}))
        readonly = {key: value for key, value in original.items() if key != "controlSupported"}
        news = {"none": lambda owner: None, "full inventory": lambda owner: {"locks": [original, owner.sibling]}, "single update": lambda owner: {"lock": original},
                "control withdrawn": lambda owner: {"locks": [readonly, owner.sibling]}, "lock removed": lambda owner: {"locks": [owner.sibling]}}
        for (name, first, second, wanted), arrived in ((case, arrived) for case in cases for arrived in news):
            for ending in ("cancelled", "uncertain"):
                with self.subTest(name, ending=ending, arrived=arrived):
                    expected = {key: value for key, value in wanted.items() if arrived != "control withdrawn" or key != "controlSupported"}
                    owner = await self.start(original, "uncertain", first)
                    entered, gate, answer = asyncio.Event(), asyncio.Event(), asyncio.Event()

                    async def locks() -> list[dict[str, Any]]:
                        """Hold the poll open."""
                        entered.set()
                        await gate.wait()
                        return [polled, owner.sibling]

                    async def wait(*_args: Any) -> None:
                        """Hold the second request open."""
                        await answer.wait()
                        raise unknown

                    owner.client.locks = locks
                    owner.client.set_lock_state = owner.client.set_lock_setting = wait
                    poll = asyncio.create_task(_NAMESPACE["_async_update_data"](owner))
                    await asyncio.wait_for(entered.wait(), 1)
                    request = asyncio.create_task(second(owner))
                    await asyncio.sleep(0)
                    if ending == "cancelled":
                        request.cancel()
                    answer.set()
                    with self.assertRaises(asyncio.CancelledError if ending == "cancelled" else RuntimeError):
                        await request
                    if event := news[arrived](owner):
                        _NAMESPACE["_apply_event"](owner, event)
                    gate.set()
                    result = await asyncio.wait_for(poll, 1)
                    owner.async_set_updated_data(result)
                    if arrived == "lock removed":
                        self.assertNotIn("door", owner.locks)
                        continue
                    self.assertEqual(owner.locks["door"], expected)

                    # What the poll could not settle still needs a newer reading.
                    await self.deliver(owner, "poll", polled)
                    self.assertEqual(owner.locks["door"], wanted)
                    later = self.e30("unlocked", self.LATER)
                    await self.deliver(owner, "poll", later)
                    self.assertEqual(owner.locks["door"], later)

    async def test_confirmed_command_settles_the_doubt(self) -> None:
        """A second attempt that succeeds is a newer reading too."""
        owner = await self.start(self.e30("locked", self.BEFORE), "cancelled", lambda owner: _LOCK["EufySmartLock"](owner, "door").async_unlock())

        async def confirm(*_args: Any) -> dict[str, Any]:
            return self.e30("unlocked", self.REPLIED)

        owner.client.set_lock_state = confirm
        entity = _LOCK["EufySmartLock"](owner, "door")
        await entity.async_unlock()
        self.assertEqual((entity.available, entity.is_locked), (True, False))

    async def test_settings_stay_withheld_until_each_group_is_read_again(self) -> None:
        """Lock settings and notification settings have separate times, and the bolt is not in doubt."""
        for outcome in ("cancelled", "uncertain"):
            for path in self.PATHS:
                with self.subTest(outcome=outcome, path=path):
                    original = self.e30("locked", self.BEFORE)
                    owner = await self.start(original, outcome, lambda owner: _LOCK["EufyLockSettingEntity"](owner, "door", "autoLock").async_set_setting(True))
                    entities = [_LOCK["EufyLockSettingEntity"](owner, "door", name) for name in ("autoLock", "notifications")]
                    bare = {key: value for key, value in original.items() if key != "settings"}
                    for record in (original, {**original, "stateObservedAt": self.LATER}):
                        await self.deliver(owner, path, record)
                        self.assertEqual(owner.locks["door"], {**bare, "stateObservedAt": record["stateObservedAt"]})
                        self.assertEqual([entity.available for entity in entities], [False, False])
                    part = {**original, "settings": {**original["settings"], "autoLock": True, "observedAt": self.POLLED}}
                    await self.deliver(owner, path, part)
                    self.assertEqual([entity.available for entity in entities], [True, False])
                    self.assertIs(entities[0].setting_value, True)
                    await self.deliver(owner, path, self.e30("locked", self.REPLIED))
                    self.assertEqual([entity.available for entity in entities], [True, True])
