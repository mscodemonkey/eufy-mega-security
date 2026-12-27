"""Try random orders of lock news against a few rules, without Home Assistant I/O.

News about a lock arrives as single updates, full inventories, recovery polls and
command replies. Each can overlap the others, repeat, arrive late or lack a reading. Tests
with one chosen order cannot cover that, so these run the shipped coordinator and
entities through many seeded sequences and check the rules after every step:

1. A shown reading is never older than one shown before, nor the one that was withdrawn.
   A withdrawal takes effect at once, unless it is older than the reading.
2. After a cancelled or uncertain request, what it may have changed stays withheld until
   a reading newer than any from before. An answer that was already on its way does not
   count, whether to a poll or to another request.
3. A current reading that is newer than all of that is shown at once, and older ones do
   not take a shown reading away. A failed poll changes nothing, and an answer
   without a reading, or with an impossible time, does not take away one that arrived
   while it was on its way. Only a withdrawal takes away one that was merely repeated.
4. Only inventory decides whether the lock exists, may be controlled and what it is
   called. An update that arrives during a poll is newer than the poll.
5. The bolt, the lock settings and the notifications each follow these rules alone, and
   so does each lock.
6. Entities show exactly the readings from the last six minutes, as the gateway had them
   at that time. A reading with a wrong or unreadable time is never shown, and does not
   delay the good ones after it.
7. The last event and the last keypad lockout have their own times. An update during a
   poll never loses to an older one, or to none at all, in that poll.

Three locks take part: an E30, a C33 and one of the standalone models, so that every model
that the client accepts has its turn. All records pass the client's own checks first. Time is simulated, and the gateway's
clock may be slightly ahead, an hour off or unreadable.
"""
from __future__ import annotations

import asyncio
from datetime import datetime, timedelta, timezone
from functools import partial
import random
import re
from typing import Any
import unittest

from tests import test_coordinator_poll_order as shipped

GROUPS = shipped._CLIENT["LOCK_SETTING_GROUPS"]
FACTS = ("stateObservedAt", *GROUPS)
NAMES = {"stateObservedAt": ("state", "batteryPercent"), **GROUPS}
READ = shipped._CLIENT["lock_fact_time"]
STANDALONE = ("T8520", "T8520J11", "T8520S", "T8502", "T8506")
EVENTS = {"T85F1": ("lastEvent",), "T85L0": ("lastEvent", "keypadLockoutAt"), **dict.fromkeys(STANDALONE, ())}
PROJECT = shipped._project_lock()
START = datetime(2026, 1, 1, tzinfo=timezone.utc)
FAR = 360


class Clock(datetime):
    """Give the shipped freshness rules a time that the sequence controls."""

    current = START

    @classmethod
    def now(cls, tz: Any = None) -> datetime:
        """Return the simulated time."""
        return cls.current


def age(moment: datetime) -> float:
    """Return how many seconds ago a reading was taken."""
    return (Clock.current - moment).total_seconds()


def latest(*moments: datetime | None) -> datetime | None:
    """Return the last known time."""
    return max((moment for moment in moments if moment), default=None)


def times(record: dict[str, Any] | None) -> dict[str, datetime | None]:
    """Give every usable time in a record, also of a withdrawn bolt reading, which keeps it."""
    return {fact: READ(record if fact == "stateObservedAt" else (record or {}).get("settings"), fact) for fact in FACTS}


def readings(record: dict[str, Any] | None) -> dict[str, datetime | None]:
    """Give the time of every reading that a record really has, leaving out withdrawn ones."""
    found = times(record)
    return found if record and record.get("available") is True else {**found, "stateObservedAt": None}


def current(record: dict[str, Any] | None) -> dict[str, datetime | None]:
    """Give the time of every reading that is fresh enough to show."""
    return {fact: moment if moment and 0 <= age(moment) <= FAR else None for fact, moment in readings(record).items()}


def happened(record: dict[str, Any] | None, key: str) -> datetime | None:
    """Give the time of the last event or keypad lockout in a record."""
    return READ((record or {}).get("lastEvent"), "receivedAt") if key == "lastEvent" else READ(record or {}, key)


class Lock:
    """Hold one lock as the gateway has it, and what the rules expect Home Assistant to show."""

    def __init__(self, world: World, serial: str, model: str) -> None:
        """Start with a lock that has been read once."""
        facts = FACTS if model == "T85F1" else FACTS[:1]
        self.world, self.serial, self.facts, self.present, self.names, self.events = world, serial, facts, True, 0, EVENTS[model]
        self.controllable = model not in ("T85L0", "T8506")
        self.gateway: dict[str, Any] = {"serial": serial, "name": "Name 0", "model": model}
        if model != "T85L0":
            self.gateway["controlSupported"] = True  # Also for a C220, where the client has to ignore it.
        if len(facts) > 1:
            self.gateway["settings"] = dict.fromkeys(key for group in GROUPS.items() for key in (group[0], *group[1]))
        else:
            self.gateway.update(readOnly=True, observationSource="device_query" if model == "T85L0" else "cloud_inventory")
        if "keypadLockoutAt" in self.events:
            self.gateway["keypadLockoutAt"] = None
        self.truth: dict[Any, Any] = {}
        for fact in facts:
            self.read(fact)
        if self.events and world.random.random() < 0.5:
            self.restart()
        self.bolt = shipped._LOCK["EufySmartLock"](world.owner, serial)
        self.settings = {name: shipped._LOCK["EufyLockSettingEntity"](world.owner, serial, name)
                         for name in ("autoLock", "volume", "notifications") if len(facts) > 1}

        # The newest reading published and shown, what a doubt has to beat, and the last reading withdrawn.
        self.published, self.shown, self.floor, self.withdrawn = ({fact: None for fact in FACTS} for _ in range(4))
        self.doubted: set[str] = set()
        self.described: dict[str, Any] | None = None

    def read(self, fact: str) -> None:
        """Let the gateway read one group of facts again."""
        world = self.world
        world.wait(1)

        # One reading in eight has a wrong time of its own, so good and bad ones often overlap.
        skew = world.random.choice((3_600, 3_600, -3_600, 20)) if world.random.random() < world.glitches else world.skew
        moment = (Clock.current + timedelta(seconds=skew)).isoformat()
        if world.random.random() < world.broken:
            moment = world.random.choice((None, "", "soon", moment[:19]))
        value = world.random.randrange(100)
        facts = {"state": world.random.choice(("locked", "unlocked")), "batteryPercent": value} if fact == "stateObservedAt" else {
            key: value % 4 if key == "volume" else value + 1 if key == "autoLockDelaySeconds" else world.random.random() < 0.5 for key in GROUPS[fact]}

        # A clock that was set back can give two readings the same time.
        self.truth.setdefault((fact, moment), []).append(facts)
        if fact == "stateObservedAt":
            self.gateway.update(facts, available=True, stateObservedAt=moment)
        else:
            self.gateway["settings"] = {**self.gateway["settings"], **facts, fact: moment}

    def happen(self) -> None:
        """Let the gateway report the lock being used, or its keypad being locked out."""
        world = self.world
        world.wait(1)
        moment = (Clock.current + timedelta(seconds=world.skew)).isoformat()
        if world.random.choice(self.events) == "lastEvent":
            self.gateway["lastEvent"] = {"action": "locked", "method": "keypad", "userName": None, "receivedAt": moment}
        else:
            self.gateway["keypadLockoutAt"] = moment

    def restart(self) -> None:
        """Let the gateway start again. An E30 or C33 has no reading, time or event until it is asked."""
        self.gateway.update(state="unknown", available=False, batteryPercent=None, stateObservedAt=None)
        self.gateway.pop("lastEvent", None)
        if "settings" in self.gateway:
            self.gateway["settings"] = dict.fromkeys(self.gateway["settings"])
        if "keypadLockoutAt" in self.gateway:
            self.gateway["keypadLockoutAt"] = None

    def withdraw(self, fact: str) -> None:
        """Let the gateway take back one group of facts."""
        if fact == "stateObservedAt":
            self.gateway.update(state="unknown", available=False, batteryPercent=None)
        else:
            self.gateway["settings"] = {**self.gateway["settings"], **dict.fromkeys((fact, *GROUPS[fact]))}

    def snapshot(self, always: bool = False) -> dict[str, Any] | None:
        """Copy the gateway's record, which has no settings at all when none are known."""
        if not self.present and not always:
            return None
        record = dict(self.gateway)
        if "settings" in record and all(value is None for value in record["settings"].values()):
            del record["settings"]
        return PROJECT(record)

    @property
    def cached(self) -> dict[str, Any] | None:
        """Return what Home Assistant has now."""
        return self.world.owner.locks.get(self.serial)


class World:
    """Hold one coordinator, all locks and the news still to deliver."""

    def __init__(self, seed: int) -> None:
        """Start with an empty Home Assistant."""
        self.random, self.log, self.skew, self.broken, self.glitches = random.Random(seed), [], 0, 0.0, 0.125
        Clock.current = Clock(2026, 1, 1, tzinfo=timezone.utc)
        self.owner = shipped.PollOrderTests().fixture()[0]
        for name in ("async_set_lock", "async_doubt_lock", "lock_doubt_counts", "async_confirm_lock"):
            setattr(self.owner, name, partial(shipped._NAMESPACE[name], self.owner))
        self.owner.client._lock_state = lambda lock: lock
        self.owner.client.locks = self.fetch
        self.owner.client.set_lock_state = lambda serial, *_args: self.answer(serial, "stateObservedAt")
        self.owner.client.set_lock_setting = lambda serial, *_args: self.answer(serial, *GROUPS)
        for family in ("cameras", "stations", "sensors"):
            setattr(self.owner.client, family, self.nothing)
        self.locks = {serial: Lock(self, serial, model) for serial, model in (("door", "T85F1"), ("other", STANDALONE[seed % len(STANDALONE)]), ("lever", "T85L0"))}
        self.history = [self.snapshot()]
        self.poll: asyncio.Task[Any] | None = None

        # Every open question, with the doubts that arose since it was asked.
        self.requests: list[dict[str, Any]] = []
        self.poll_since: set[tuple[str, str]] = set()
        self.during: dict[str, Any] = {}

    @staticmethod
    async def nothing() -> list[Any]:
        """Return an empty device family."""
        return []

    @staticmethod
    def wait(seconds: float) -> None:
        """Let time pass."""
        Clock.current += timedelta(seconds=seconds)

    def snapshot(self) -> dict[str, Any]:
        """Copy the whole inventory as one piece of news."""
        return {serial: lock.snapshot() for serial, lock in self.locks.items()}

    async def fetch(self) -> list[dict[str, Any]]:
        """Answer a poll when the sequence says so."""
        self.gate = asyncio.get_running_loop().create_future()
        return [row for row in (await self.gate).values() if row]

    async def answer(self, serial: str, *facts: str) -> dict[str, Any]:
        """Hold one request until the sequence ends it."""
        request = {"lock": self.locks[serial], "facts": facts, "future": asyncio.get_running_loop().create_future(), "task": asyncio.current_task(),
                   "before": self.owner.locks.get(serial), "since": set(), "reply": None}
        self.requests.append(request)
        return await request["future"]


async def settle() -> None:
    """Let every ready task run."""
    for _ in range(8):
        await asyncio.sleep(0)


class LockNewsOrderTests(unittest.IsolatedAsyncioTestCase):
    """Check the rules after every step of many random sequences."""

    SEQUENCES, STEPS = 600, 50

    def setUp(self) -> None:
        """Put the simulated clock into the shipped rules."""
        shipped._CLIENT["datetime"] = Clock
        self.addCleanup(shipped._CLIENT.__setitem__, "datetime", datetime)

    async def test_random_orders_of_news_follow_the_rules(self) -> None:
        """A failure names its seed and steps, so the same sequence can be run again."""
        for seed in range(self.SEQUENCES):
            await self.run_seed(seed)

    def test_every_accepted_model_takes_part(self) -> None:
        """A model that is added to the client has to be added here as well."""
        source = (shipped._SOURCE.parent / "client.py").read_text()
        accepted = re.search(r'value\.get\("model"\) not in \(([^)]*)\)', source)
        self.assertEqual(set(re.findall(r'"(\w+)"', accepted[1])), set(EVENTS))

    async def run_seed(self, seed: int) -> None:
        """Run one sequence and clean up after it."""
        world = World(seed)
        try:
            await self.play(world)
        except Exception as error:
            raise AssertionError(f"seed {seed}: {error!r}\n" + "\n".join(world.log)) from error
        finally:
            for task in (world.poll, *(request["task"] for request in world.requests)):
                if task and not task.done():
                    task.cancel()
            await settle()

    async def play(self, world: World) -> None:
        """Run one sequence and finish with a poll that must show the gateway's own records."""
        self.arrive(world, world.snapshot(), None)
        steps = (self.change, self.change, self.change, self.update, self.update, self.update, self.start_poll, self.end_poll,
                 self.request, self.request, self.end_request, self.end_request, self.time)
        for _ in range(self.STEPS):
            await world.random.choice(steps)(world)
        while world.requests:
            await self.end_request(world)
        await self.end_poll(world)
        world.skew, world.broken, world.glitches = 0, 0.0, 0.0
        world.wait(60)
        for lock in world.locks.values():
            lock.present = True
            if lock.controllable:
                lock.gateway["controlSupported"] = True
            for fact in lock.facts:
                lock.read(fact)
        world.history.append(world.snapshot())
        await self.start_poll(world)
        await self.end_poll(world, newest=True)
        for lock in world.locks.values():
            self.assertEqual(lock.cached, lock.snapshot(), "the last poll restores everything")
            self.assertEqual({entity.available for entity in (lock.bolt, *lock.settings.values())}, {lock.controllable}, "and shows it")

    async def time(self, world: World) -> None:
        """Let time pass, or change the gateway's clock."""
        if world.random.random() < 0.6:
            seconds = world.random.choice((5, 30, 30, 100, 400))
            world.wait(seconds)
            world.log.append(f"{seconds} seconds pass")
        else:
            world.skew, world.broken = world.random.choice(((0, 0), (0, 0), (0.4, 0), (20, 0), (-20, 0), (3_600, 0), (-3_600, 0), (0, 0.5)))
            world.log.append(f"gateway clock: {world.skew} seconds off, {world.broken} unreadable")
        self.check(world, {}, {})

    async def change(self, world: World) -> None:
        """Change the gateway's own record, which becomes news for later."""
        lock = world.random.choice(list(world.locks.values()))
        fact = world.random.choice(lock.facts)
        action = world.random.choice(("read", "read", "read", "read", "withdraw", "rename", "remove",
                                     *(("control",) if lock.controllable else ()), *(("happen", "happen", "restart") if lock.events else ())))
        if action == "read":
            lock.read(fact)
        elif action == "withdraw":
            lock.withdraw(fact)
        elif action == "rename":
            lock.names += 1
            lock.gateway["name"] = f"Name {lock.names}"
        elif action == "happen":
            lock.happen()
        elif action == "restart":
            lock.restart()
        elif action == "control" and "controlSupported" in lock.gateway:
            del lock.gateway["controlSupported"]
        elif action == "control":
            lock.gateway["controlSupported"] = True
        else:
            lock.present = not lock.present
        world.history.append(world.snapshot())
        world.log.append(f"gateway: {action} {fact if action in ('read', 'withdraw') else ''} -> {self.brief(lock, world.history[-1][lock.serial])}")

    async def update(self, world: World) -> None:
        """Deliver recent or older news as a live update."""
        news = world.random.choice(world.history[-4:])
        single = world.random.choice((None, *(serial for serial, record in news.items() if record)))
        self.arrive(world, news, single)

    def arrive(self, world: World, news: dict[str, Any], single: str | None) -> None:
        """Apply one live update and check the result."""
        records = {single: news[single]} if single else news
        expected = {serial: {**self.expect(world.locks[serial], record), **self.gone(world.locks[serial].cached, world.locks[serial].cached, record)}
                    for serial, record in records.items()}
        shipped._NAMESPACE["_apply_event"](world.owner, {"lock": news[single]} if single else {"locks": [record for record in news.values() if record]})
        world.log.append("single update" if single else "full inventory")
        for serial, record in records.items():
            world.locks[serial].described = record
            if world.poll:
                world.during[serial] = record
        self.check(world, expected, records)

    async def start_poll(self, world: World) -> None:
        """Start a poll unless one is running, as Home Assistant does."""
        if world.poll:
            return
        world.poll, world.during, world.poll_since = asyncio.create_task(shipped._NAMESPACE["_async_update_data"](world.owner)), {}, set()
        world.opened, world.before = len(world.history) - 1, dict(world.owner.locks)
        world.log.append("poll starts")
        await settle()

    async def end_poll(self, world: World, newest: bool = False) -> None:
        """Fail the poll, or answer it with any records that the gateway had while it was open."""
        if not world.poll:
            return
        if not newest and world.random.random() < 0.2:
            world.gate.set_exception(RuntimeError("synthetic"))
            before = dict(world.owner.locks)
            with self.assertRaises(RuntimeError):
                await world.poll
            world.poll = None
            world.log.append("poll fails")
            self.assertEqual(world.owner.locks, before)
            self.check(world, {}, {})
            return
        news = world.history[-1] if newest else world.random.choice(world.history[world.opened:])
        for serial, record in news.items():
            self.outdate_lock(world.poll_since, world.locks[serial], record)

        # An update during the poll decides presence and description. Its readings are judged by time like any others.
        described = {serial: world.during.get(serial, record) for serial, record in news.items()}
        expected = {serial: self.expect(world.locks[serial], record if described[serial] else None) for serial, record in news.items()}
        for serial, lock in world.locks.items():
            if described[serial] and news[serial]:
                expected[serial].update(self.gone(world.before.get(serial), lock.cached, news[serial]))
                expected[serial].update(self.meanwhile(world.before.get(serial), lock.cached, news[serial], repeated=bool(world.during.get(serial))))
        events = [(lock, key, self.newest(world, lock, key, news[serial])) for serial, lock in world.locks.items() if described[serial] for key in lock.events]
        world.gate.set_result(news)
        world.owner.async_set_updated_data(await world.poll)
        world.poll = None
        world.log.append("poll ends")
        for serial, record in described.items():
            world.locks[serial].described = record
        self.check(world, expected, news)
        for lock, key, allowed in events:
            self.assertIn(happened(lock.cached, key), allowed, f"rule 7: {lock.serial} {key}")

    @staticmethod
    def newest(world: World, lock: Lock, key: str, polled: dict[str, Any] | None) -> tuple[datetime | None, ...]:
        """Find the times of an event that rule 7 allows after a poll."""
        before, cached, answer = (happened(record, key) for record in (world.before.get(lock.serial), lock.cached, polled))
        if cached and lock.serial in world.during and (before is None or cached > before):
            return (latest(cached, answer),)
        return cached, answer

    @staticmethod
    def gone(before: dict[str, Any] | None, cached: dict[str, Any] | None, answer: dict[str, Any] | None) -> dict[str, bool]:
        """Find the shown readings that this news withdraws, marked False. It must not be older than what it withdraws."""
        if not answer:
            return {}
        old, new = ({fact: moment if moment and age(moment) >= -FAR else None for fact, moment in times(record).items()} for record in (before, answer))
        settings, result = answer.get("settings") or {}, {}
        for fact, moment in current(cached).items():
            withdrawn = answer["available"] is not True if fact == "stateObservedAt" else settings.get(fact) is None
            if moment and withdrawn and (new[fact] >= moment if new[fact] else old[fact] is not None and moment <= old[fact]):
                result[fact] = False
        return result

    @staticmethod
    def meanwhile(before: dict[str, Any] | None, cached: dict[str, Any] | None, answer: dict[str, Any], repeated: bool) -> dict[str, datetime]:
        """Find the shown readings that arrived while an answer was on its way that has no possible time for them.

        The same reading may also be repeated meanwhile. That one gives way to a withdrawal,
        but not to an answer that claims a reading and only has its time wrong.
        """
        settings = answer.get("settings") or {}
        claimed = {fact: answer["available"] is True if fact == "stateObservedAt" else settings.get(fact) is not None for fact in FACTS}
        old, new = ({fact: moment if moment and age(moment) >= -FAR else None for fact, moment in times(record).items()} for record in (before, answer))
        return {fact: moment for fact, moment in current(cached).items() if moment and not new[fact]
                and (old[fact] is None or moment > old[fact] or moment == old[fact] and repeated and claimed[fact])}

    async def request(self, world: World) -> None:
        """Send one lock command or settings change, one of each kind at a time."""
        lock = world.random.choice(list(world.locks.values()))
        if not lock.controllable:
            return
        kind = world.random.choice(("bolt", *(("autoLock", "volume") if lock.settings else ())))
        if not lock.cached or any(request["lock"] is lock and request["kind"] == kind for request in world.requests):
            return
        asyncio.create_task(self.quietly(lock.bolt.async_unlock() if kind == "bolt" else lock.settings[kind].async_set_setting(1)))
        await settle()
        world.requests[-1]["kind"] = kind
        world.log.append(f"request: {lock.serial} {kind}")

    @staticmethod
    async def quietly(action: Any) -> None:
        """Take the caller's own error, which other tests check."""
        try:
            await action
        except (RuntimeError, asyncio.CancelledError):
            pass

    async def end_request(self, world: World) -> None:
        """Confirm, refuse, doubt or cancel any open request."""
        if not world.requests:
            return
        request = world.random.choice(world.requests)
        lock, facts, serial = request["lock"], request["facts"], request["lock"].serial

        # The gateway may confirm now while its reply still takes a while.
        if not request["reply"] and world.random.random() < 0.5:
            for fact in dict.fromkeys(("stateObservedAt", *facts)):
                lock.read(fact)
            request["reply"] = lock.snapshot(always=True)
            world.history.append(world.snapshot())
            world.log.append(f"gateway confirms: {serial} {request['kind']} -> {self.brief(lock, request['reply'])}")
            if world.random.random() < 0.5:
                return
        world.requests.remove(request)
        outcome = "confirmed" if request["reply"] else world.random.choice(("refused", "uncertain"))
        if world.random.random() < 0.3:
            outcome = "cancelled"
        elif outcome == "confirmed" and not all(current(request["reply"])[fact] for fact in ("stateObservedAt", *facts[:1])):
            outcome = "uncertain"  # The client refuses a reply without current readings.
        world.log.append(f"request ends: {serial} {request['kind']} {outcome}")
        cached, records, expected = lock.cached, {}, {}
        if outcome == "confirmed":
            self.outdate_lock(request["since"], lock, request["reply"])
            if cached:
                records = {serial: request["reply"]}
                expected = {serial: {**self.expect(lock, request["reply"]), **self.gone(request["before"], cached, request["reply"]), **self.meanwhile(request["before"], cached, request["reply"], repeated=True)}}
            request["future"].set_result(request["reply"])
        elif outcome == "refused":
            expected = {serial: current(cached)}
            request["future"].set_exception(shipped._CLIENT["GatewayClientError"]("synthetic", code="refused"))
        else:
            for fact in facts:
                self.bar(lock, fact, times(request["before"])[fact], times(cached)[fact], lock.published[fact], lock.withdrawn[fact])
                lock.doubted.add(fact)
                for since in (world.poll_since, *(other["since"] for other in world.requests)):
                    since.add((serial, fact))
            if outcome == "cancelled":
                request["task"].cancel()
            else:
                request["future"].set_exception(shipped._CLIENT["GatewayClientError"]("synthetic", code="outcome_unknown"))
        await settle()
        self.check(world, expected, records)

    @staticmethod
    def bar(lock: Lock, fact: str, *moments: datetime | None) -> None:
        """Raise what a doubt has to beat. A time that is far ahead counts as now."""
        lock.floor[fact] = latest(lock.floor[fact], *(Clock.current if moment and age(moment) < -FAR else moment for moment in moments))

    def outdate_lock(self, since: set[tuple[str, str]], lock: Lock, record: dict[str, Any] | None) -> None:
        """Raise the bar for doubts that arose while this answer was on its way."""
        for serial, fact in since:
            if serial == lock.serial:
                self.bar(lock, fact, times(record)[fact])

    def expect(self, lock: Lock, record: dict[str, Any] | None) -> dict[str, datetime | None]:
        """Find the readings that rule 3 requires once this record has arrived."""
        kept, found, result = current(lock.cached), readings(record), {}
        for fact, moment in current(record).items():
            known = (lock.shown[fact], lock.floor[fact], *(time for time in (lock.published[fact], lock.withdrawn[fact]) if time and abs(age(time)) <= FAR))
            if moment and all(time is None or moment > time for time in known):
                result[fact] = moment
            elif found[fact] and age(found[fact]) >= 0:
                result[fact] = kept[fact]
        return result

    def check(self, world: World, expected: dict[str, Any], records: dict[str, Any]) -> None:
        """Compare what Home Assistant now has with every rule, for every lock."""
        for serial, lock in world.locks.items():
            self.check_lock(world, lock, expected.get(serial, {}), records.get(serial))

    def check_lock(self, world: World, lock: Lock, expected: dict[str, datetime | None], arrived: dict[str, Any] | None) -> None:
        """Check one lock after any step, also one that was about another lock."""
        cached = lock.cached
        world.log.append(f"    {Clock.current:%H:%M:%S} {lock.serial}: {self.brief(lock, arrived) if arrived else '-'} shows {self.brief(lock, cached)}")
        described = ("name", "controlSupported")
        self.assertEqual({key: cached[key] for key in described if key in cached} if cached else None,
                         {key: lock.described[key] for key in described if key in lock.described} if lock.described else None, "rule 4")
        entities = {"stateObservedAt": lock.bolt, **({"observedAt": lock.settings["autoLock"], "notificationsObservedAt": lock.settings["notifications"]} if lock.settings else {})}
        self.assertFalse(cached and "controlSupported" in cached and not lock.controllable, "rule 4: this model has no control")
        if not cached:
            self.assertFalse(any(entity.available for entity in entities.values()), "rule 6: a removed lock shows nothing")
            return
        visible, present, known = current(cached), readings(cached), times(arrived)
        for fact in lock.facts:
            moment = visible[fact]
            record = cached if fact == "stateObservedAt" else cached.get("settings") or {}
            shown = bool(moment) and (fact == "stateObservedAt" or bool(visible["stateObservedAt"])) and (len(lock.facts) > 1 or "controlSupported" in cached)
            self.assertEqual(entities[fact].available, shown, f"rule 6: {fact} entity")
            if moment:
                self.assertIn({key: record[key] for key in NAMES[fact]}, lock.truth[fact, record[fact]], f"rule 6: {fact} value")
                self.assertFalse(lock.shown[fact] and moment < lock.shown[fact], f"rule 1: {fact} went back")
                self.assertFalse(lock.withdrawn[fact] and moment <= lock.withdrawn[fact], f"rule 1: {fact} was withdrawn")
                self.assertFalse(fact in lock.doubted and lock.floor[fact] and moment <= lock.floor[fact], f"rule 2: {fact} is in doubt")
                lock.shown[fact] = moment
            if expected.get(fact):
                self.assertEqual(moment, expected[fact], f"rule 3: {fact} is missing")
            elif expected.get(fact) is False:
                self.assertIsNone(moment, f"rule 1: {fact} was withdrawn just now")
            usable = present[fact] if present[fact] and age(present[fact]) >= -FAR else None
            if usable:
                lock.published[fact] = usable
                lock.doubted.discard(fact)
                for since in (world.poll_since, *(request["since"] for request in world.requests)):
                    since.discard((lock.serial, fact))
            else:
                said = known[fact] if known[fact] and age(known[fact]) >= -FAR and not readings(arrived)[fact] else None
                lock.withdrawn[fact] = latest(lock.withdrawn[fact], lock.published[fact], said)
        if cached["available"] is not True:
            self.assertEqual((cached["state"], lock.bolt.is_locked), ("unknown", None), "an unavailable lock shows no state")

    @staticmethod
    def brief(lock: Lock, record: dict[str, Any] | None) -> str:
        """Describe one record in the log."""
        if not record:
            return "absent"
        raw = {fact: record.get(fact) if fact == "stateObservedAt" else (record.get("settings") or {}).get(fact) for fact in lock.facts}
        return " ".join((record["name"], "control" if record.get("controlSupported") else "read-only", record["state"],
                         *(f"{fact[:5]}={str(value)[11:]}" for fact, value in raw.items())))


if __name__ == "__main__":
    unittest.main()
