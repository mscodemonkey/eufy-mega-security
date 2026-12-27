"""Try random orders of lock news against a few rules, without Home Assistant I/O.

News about a lock arrives as single updates, full inventories, recovery polls and
command replies. Each can overlap the others, repeat, arrive late or lack a reading. Tests
with one chosen order cannot cover that, so these run the shipped coordinator and
entities through many seeded sequences and check the rules after every step:

1. A shown reading is never older than one shown before, nor the one that was withdrawn.
2. After a cancelled or uncertain request, what it may have changed stays withheld until
   a reading newer than any from before. A poll that was already running does not count.
3. A reading that is newer than all of that is shown at once, and older ones do not
   take a shown reading away.
4. Only inventory decides whether the lock exists, may be controlled and what it is
   called. An update that arrives during a poll is newer than the poll.
5. The bolt, the lock settings and the notifications each follow these rules alone.
"""
from __future__ import annotations

import asyncio
from datetime import datetime, timedelta, timezone
import random
from typing import Any
import unittest

from tests import test_coordinator_poll_order as shipped

GROUPS = shipped._CLIENT["LOCK_SETTING_GROUPS"]
FACTS = ("stateObservedAt", *GROUPS)
READ = shipped._CLIENT["lock_fact_time"]


class World:
    """Hold one coordinator, the news still to deliver and what the rules expect."""

    def __init__(self, seed: int) -> None:
        """Start with one lock that has been read once."""
        self.random, self.log = random.Random(seed), []
        self.start, self.tick = datetime.now(timezone.utc) - timedelta(seconds=300), 0
        self.gateway: dict[str, Any] = {"serial": "door", "name": "Name 0", "model": "T85F1", "controlSupported": True, "batteryPercent": 70,
                                        "settings": dict.fromkeys(key for group in GROUPS.items() for key in (group[0], *group[1]))}
        self.present, self.names = True, 0
        for fact in FACTS:
            self.read(fact)
        self.owner = shipped.PollOrderTests().fixture()[0]
        self.owner.async_set_lock = lambda row: shipped._NAMESPACE["async_set_lock"](self.owner, row)
        self.owner.async_doubt_lock = lambda *args: shipped._NAMESPACE["async_doubt_lock"](self.owner, *args)
        self.owner.client._lock_state = lambda lock: lock
        self.owner.client.locks = self.fetch
        self.owner.client.set_lock_state = lambda *_args: self.answer("stateObservedAt")
        self.owner.client.set_lock_setting = lambda *_args: self.answer(*GROUPS)
        for family in ("cameras", "stations", "sensors"):
            setattr(self.owner.client, family, self.nothing)
        self.bolt = shipped._LOCK["EufySmartLock"](self.owner, "door")
        self.setting = shipped._LOCK["EufyLockSettingEntity"](self.owner, "door", "autoLock")
        self.history = [self.snapshot()]
        self.poll: asyncio.Task[Any] | None = None
        self.requests: list[dict[str, Any]] = []

        # What the rules know: the newest reading seen, the reading that a doubt needs to beat, and the last one withdrawn.
        self.shown: dict[str, datetime | None] = dict.fromkeys(FACTS)
        self.floor: dict[str, datetime | None] = dict.fromkeys(FACTS)
        self.withdrawn: dict[str, datetime | None] = dict.fromkeys(FACTS)
        self.tainted: set[str] = set()
        self.described: dict[str, Any] | None = None
        self.during: list[Any] = []

    @staticmethod
    async def nothing() -> list[Any]:
        """Return an empty device family."""
        return []

    def read(self, fact: str) -> None:
        """Let the gateway read one group of facts again."""
        self.tick += 1
        moment = (self.start + timedelta(seconds=self.tick)).isoformat()
        if fact == "stateObservedAt":
            self.gateway.update(state=self.random.choice(("locked", "unlocked")), available=True, batteryPercent=self.tick % 100, stateObservedAt=moment)
        else:
            self.gateway["settings"] = {**self.gateway["settings"], **{key: self.tick % 4 for key in GROUPS[fact]}, fact: moment}

    def withdraw(self, fact: str) -> None:
        """Let the gateway take back one group of facts."""
        if fact == "stateObservedAt":
            self.gateway.update(state="unknown", available=False, batteryPercent=None)
        else:
            self.gateway["settings"] = {**self.gateway["settings"], **dict.fromkeys((fact, *GROUPS[fact]))}

    def snapshot(self) -> dict[str, Any] | None:
        """Copy the gateway's record as one piece of news."""
        return {**self.gateway, "settings": dict(self.gateway["settings"])} if self.present else None

    async def fetch(self) -> list[dict[str, Any]]:
        """Answer a poll with a record from any moment while it was open."""
        self.gate = asyncio.get_running_loop().create_future()
        row = await self.gate
        return [row] if row else []

    async def answer(self, *facts: str) -> dict[str, Any]:
        """Hold one request until the sequence ends it."""
        request = {"facts": facts, "future": asyncio.get_running_loop().create_future(), "task": asyncio.current_task(),
                   "before": self.owner.locks.get("door")}
        self.requests.append(request)
        return await request["future"]


async def settle() -> None:
    """Let every ready task run."""
    for _ in range(8):
        await asyncio.sleep(0)


def readings(record: dict[str, Any] | None) -> dict[str, datetime | None]:
    """Give the time of every group that a record really has, leaving out withdrawn ones."""
    if not record:
        return dict.fromkeys(FACTS)
    return {fact: (READ(record, fact) if record.get("available") is True else None) if fact == "stateObservedAt"
            else READ(record.get("settings"), fact) for fact in FACTS}


def times(record: dict[str, Any] | None) -> dict[str, datetime | None]:
    """Give the time of every group, also of a withdrawn bolt reading, which keeps it."""
    return {**readings(record), "stateObservedAt": READ(record or {}, "stateObservedAt")}


def latest(*moments: datetime | None) -> datetime | None:
    """Return the last known time."""
    return max((moment for moment in moments if moment), default=None)


class LockNewsOrderTests(unittest.IsolatedAsyncioTestCase):
    """Check the rules after every step of many random sequences."""

    SEQUENCES, STEPS = 600, 30

    async def test_random_orders_of_news_follow_the_rules(self) -> None:
        """A failure names its seed and steps, so the same sequence can be run again."""
        for seed in range(self.SEQUENCES):
            world = World(seed)
            try:
                await self.play(world)
            except AssertionError as error:
                raise AssertionError(f"seed {seed}: {error}\n" + "\n".join(world.log)) from None
            finally:
                for task in (world.poll, *(request["task"] for request in world.requests)):
                    if task and not task.done():
                        task.cancel()
                await settle()

    async def play(self, world: World) -> None:
        """Run one sequence and finish with a poll that must show the gateway's own record."""
        self.arrive(world, "full inventory", world.snapshot())
        for _ in range(self.STEPS):
            await world.random.choice((self.change, self.change, self.update, self.update, self.start_poll, self.end_poll, self.request, self.end_request))(world)
        while world.requests:
            await self.end_request(world)
        await self.end_poll(world)
        world.present = True
        for fact in FACTS:
            world.read(fact)
        world.history.append(world.snapshot())
        await self.start_poll(world)
        await self.end_poll(world, newest=True)
        self.assertEqual(world.owner.locks["door"], world.gateway, "the last poll restores everything")

    async def change(self, world: World) -> None:
        """Change the gateway's own record, which becomes news for later."""
        fact = world.random.choice(FACTS)
        action = world.random.choice(("read", "read", "read", "withdraw", "rename", "control", "remove"))
        if action == "read":
            world.read(fact)
        elif action == "withdraw":
            world.withdraw(fact)
        elif action == "rename":
            world.names += 1
            world.gateway["name"] = f"Name {world.names}"
        elif action == "control" and "controlSupported" in world.gateway:
            del world.gateway["controlSupported"]
        elif action == "control":
            world.gateway["controlSupported"] = True
        else:
            world.present = not world.present
        world.history.append(world.snapshot())
        world.log.append(f"gateway: {action} {fact if action in ('read', 'withdraw') else ''} -> {self.brief(world.history[-1])}")

    async def update(self, world: World) -> None:
        """Deliver recent or older news as a live update."""
        record = world.random.choice(world.history[-4:])
        self.arrive(world, "single update" if record and world.random.random() < 0.5 else "full inventory", record)

    def arrive(self, world: World, path: str, record: dict[str, Any] | None) -> None:
        """Apply one live update and check the result."""
        expected = self.expect(world, record)
        shipped._NAMESPACE["_apply_event"](world.owner, {"lock": record} if path == "single update" else {"locks": [record] if record else []})
        world.described = record
        if world.poll:
            world.during.append(record)
        world.log.append(f"{path}: {self.brief(record)}")
        self.check(world, expected, record)

    async def start_poll(self, world: World) -> None:
        """Start a poll unless one is running, as Home Assistant does."""
        if world.poll:
            return
        world.poll, world.during, world.tainted = asyncio.create_task(shipped._NAMESPACE["_async_update_data"](world.owner)), [], set()
        world.opened = len(world.history) - 1
        world.log.append("poll starts")
        await settle()

    async def end_poll(self, world: World, newest: bool = False) -> None:
        """Answer the poll with any record that the gateway had while it was open."""
        if not world.poll:
            return
        record = world.history[-1] if newest else world.random.choice(world.history[world.opened:])
        for fact in world.tainted:
            world.floor[fact] = latest(world.floor[fact], times(record)[fact])
        world.gate.set_result(record)

        # An update during the poll decides presence and description. Its readings are judged by time like any others.
        shown = world.during[-1] if world.during else record
        expected = self.expect(world, record if shown else None)
        result = await world.poll
        world.owner.async_set_updated_data(result)
        world.poll, world.described = None, shown
        world.log.append(f"poll ends: {self.brief(record)}")
        self.check(world, expected, record)

    async def request(self, world: World) -> None:
        """Send one lock command or settings change, one at a time as the gateway allows."""
        if world.requests or not world.owner.locks.get("door"):
            return
        setting = world.random.random() < 0.5
        asyncio.create_task(self.quietly(world.setting.async_set_setting(True) if setting else world.bolt.async_unlock()))
        await settle()
        world.log.append(f"request: {'setting' if setting else 'unlock'}")

    @staticmethod
    async def quietly(action: Any) -> None:
        """Take the caller's own error, which other tests check."""
        try:
            await action
        except (RuntimeError, asyncio.CancelledError):
            pass

    async def end_request(self, world: World) -> None:
        """Confirm, refuse, doubt or cancel the request."""
        if not world.requests:
            return
        request = world.requests.pop()
        outcome = world.random.choice(("confirmed", "refused", "uncertain", "cancelled"))
        facts, cached = request["facts"], world.owner.locks.get("door")
        world.log.append(f"request ends: {outcome} {facts}")
        record = None
        if outcome == "confirmed":
            for fact in ("stateObservedAt", *facts):
                world.read(fact)
            present, world.present = world.present, True
            record = world.snapshot()
            world.present = present
            world.history.append(world.snapshot())
            expected = self.expect(world, record if cached else None)
            request["future"].set_result(record)
        else:
            if outcome in ("uncertain", "cancelled"):
                for fact in facts:
                    world.floor[fact] = latest(world.floor[fact], times(request["before"])[fact], times(cached)[fact], world.shown[fact])
                    if world.poll:
                        world.tainted.add(fact)
            expected = dict.fromkeys(FACTS) if outcome != "refused" else readings(cached)
            if outcome == "cancelled":
                request["task"].cancel()
            else:
                request["future"].set_exception(shipped._CLIENT["GatewayClientError"]("synthetic", code="refused" if outcome == "refused" else "outcome_unknown"))
        await settle()
        self.check(world, expected, record)

    def expect(self, world: World, record: dict[str, Any] | None) -> dict[str, datetime | None]:
        """Find the readings that rule 3 requires once this record has arrived."""
        kept = readings(world.owner.locks.get("door"))
        return {fact: (moment if all(known is None or moment > known for known in (world.shown[fact], world.floor[fact], world.withdrawn[fact])) else kept[fact])
                if moment else None for fact, moment in readings(record).items()}

    def check(self, world: World, expected: dict[str, datetime | None], record: dict[str, Any] | None) -> None:
        """Compare what Home Assistant now has with every rule."""
        lock = world.owner.locks.get("door")
        world.log.append(f"    shows {self.brief(lock)}")
        described = {key: value for key, value in (world.described or {}).items() if key in ("name", "controlSupported")}
        self.assertEqual({key: value for key, value in (lock or {}).items() if key in ("name", "controlSupported")}, described, "rule 4")
        self.assertEqual(lock is None, world.described is None, "rule 4")
        if not lock:
            return
        for fact, moment in readings(lock).items():
            if moment:
                self.assertFalse(world.shown[fact] and moment < world.shown[fact], f"rule 1: {fact} went back")
                self.assertFalse(world.withdrawn[fact] and moment <= world.withdrawn[fact], f"rule 1: {fact} was withdrawn")
                self.assertFalse(world.floor[fact] and moment <= world.floor[fact], f"rule 2: {fact} is in doubt")
                world.shown[fact] = moment
                world.tainted.discard(fact)
            elif world.shown[fact]:
                world.withdrawn[fact] = latest(world.withdrawn[fact], times(lock)[fact], world.shown[fact])
            if expected[fact]:
                self.assertEqual(moment, expected[fact], f"rule 3: {fact} is missing")
        if lock.get("available") is not True:
            self.assertEqual(lock["state"], "unknown", "an unavailable lock shows no state")

    @staticmethod
    def brief(record: dict[str, Any] | None) -> str:
        """Describe one record in the log."""
        if not record:
            return "absent"
        return " ".join((record["name"], "control" if record.get("controlSupported") else "read-only", record["state"],
                         *(f"{fact[:5]}={moment.strftime('%M:%S') if moment else None}" for fact, moment in readings(record).items())))


if __name__ == "__main__":
    unittest.main()
