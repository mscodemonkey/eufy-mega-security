/**
 * Verifies the Home Assistant lock path for standalone locks: who may use it,
 * what it publishes and which failures it reports. Cloud rows, clocks and lock
 * answers are synthetic, and the network is forbidden.
 */
import assert from "node:assert/strict";
import { createECDH } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { SmartLockState } from "../src/domain/types.js";
import { MegaClient } from "../src/mega/client.js";
import { MegaPushReceiver, parsePushEvent, type MegaPushEvent } from "../src/mega/push.js";
import type { MegaDevice } from "../src/mega/types.js";
import { heldLockReading, standaloneLockControllable } from "../src/provider/classic-lock-inventory.js";
import { AUTHENTICATED_LOCK_FORMATS } from "../src/provider/standalone-lock-status.js";
import { E30LockError } from "../src/provider/e30-lock-protocol.js";
import { EufyProvider } from "../src/provider/eufy-provider.js";
import type { ProviderEvents } from "../src/provider/provider.js";
import { T85V0StatusError } from "../src/provider/t85v0-status.js";
import { FirstPartyPpcsSession } from "../src/stream/first-party-ppcs.js";

const FRONT = "T8520N2000000001", BACK = "T8502N1000000001";
const member = { admin_user_id: "synthetic-member", member_user_id: "synthetic-member", member_type: 2, short_user_id: "0003", nick_name: "Someone" };
const row = (serial: string, change: Record<string, unknown> = {}): MegaDevice => ({ device_sn: serial, device_name: "Lock",
  device_model: serial.slice(0, 5), device_type: serial === FRONT ? 51 : 180, category: "eufy_security", device_channel: 0, p2p_did: "TEST-12345678-TEST",
  app_conn: "synthetic", time_zone: "AEST-10", main_sw_version: "2.1.1.1", member,
  params: [{ param_type: 6000, param_value: "3" }, { param_type: 6001, param_value: "70" }], ...change }) as unknown as MegaDevice;
const mine = (id: string): boolean => id === "synthetic-member";

const formats = new Set(["classic", "framed"] as const);

test("only the owner of a supported lock can control it, and no released format qualifies", () => {
  for (const [device, expected] of [
    [row(FRONT), true], [row(BACK), true], [row(FRONT, { member: { ...member, member_type: 1 } }), false],
    [row(FRONT, { member: { ...member, admin_user_id: "other" } }), false], [row(FRONT, { member: { ...member, admin_user_id: undefined } }), false],
    [row(FRONT, { member: { ...member, member_type: 0 } }), false], [row(FRONT, { member: { ...member, member_user_id: "other" } }), false],
    [row(FRONT, { member: undefined }), false], [row(BACK, { main_sw_version: "2.2.0.0" }), false],
    [row("T8506N1000000001", { device_type: 184 }), false], [row("T8520N8000000001", { device_type: 51 }), false],
  ] as const) {
    assert.equal(standaloneLockControllable(device, mine, formats), expected, JSON.stringify(device));
    assert.equal(standaloneLockControllable(device, mine), false, "control is off in the released app");
  }
  assert.equal(AUTHENTICATED_LOCK_FORMATS.size, 0);
});

test("a direct reading outlasts an older cloud value but never a later change", () => {
  const readAt = 1_800_000_000_500, second = 1_800_000_000;
  const cloud: SmartLockState = { serial: FRONT, name: "Lock", model: "T8520", state: "unlocked", available: true, batteryPercent: 70,
    stateObservedAt: "2026-12-26T00:00:00.000Z", readOnly: true, observationSource: "cloud_inventory" };
  const reading = { state: "locked", batteryPercent: null, readAt } as const;
  const stamped = (time?: unknown): MegaDevice => row(FRONT, { params: [{ param_type: 6000, param_value: "3", update_time: time }] });
  const held = heldLockReading(cloud, stamped(second - 60), reading, readAt + 60_000);
  assert.deepEqual(held, { ...cloud, state: "locked", stateObservedAt: new Date(readAt).toISOString() });
  assert.equal(heldLockReading(cloud, stamped(), reading, readAt + 60_000)?.state, "locked");
  assert.equal(heldLockReading(cloud, stamped(second + 40), reading, readAt + 60_000), null, "later change");
  assert.equal(heldLockReading(cloud, stamped(second), reading, readAt + 60_000), null, "same second may be later");
  assert.equal(heldLockReading(cloud, stamped(second - 60), reading, readAt + 180_000), null, "too old");
  assert.equal(heldLockReading(cloud, stamped(second - 60), reading, readAt - 1), null, "clock went back");
  assert.equal(heldLockReading({ ...cloud, state: "locked" }, stamped(second - 60), reading, readAt + 1), null, "cloud agrees");
});

test("an uncertain command keeps the lock unknown until the cloud is strictly newer", () => {
  const readAt = 1_800_000_000_500, second = 1_800_000_000;
  const reading = { state: "unknown", batteryPercent: null, readAt } as const;
  const stamped = (time?: unknown): MegaDevice => row(FRONT, { params: [{ param_type: 6000, param_value: "3", update_time: time }] });
  for (const state of ["locked", "unlocked", "unknown"] as const) {
    const cloud: SmartLockState = { serial: FRONT, name: "Lock", model: "T8520", state, available: true, batteryPercent: 70,
      stateObservedAt: "2026-12-26T00:00:00.000Z", readOnly: true, observationSource: "cloud_inventory" };
    for (const time of [undefined, second - 60, second]) {
      assert.deepEqual(heldLockReading(cloud, stamped(time), reading, readAt + 179_999), { ...cloud, state: "unknown", available: false }, `${state} ${time}`);
    }
    assert.equal(heldLockReading(cloud, stamped(second + 1), reading, readAt + 60_000), null, "later value");
    assert.equal(heldLockReading(cloud, stamped(second - 60), reading, readAt + 180_000), null, "too old");
  }
});

type Reading = "locked" | "unlocked" | Error;

/** Start a provider over synthetic locks, with each lock's answers supplied by the test. */
async function house(context: TestContext, answers: Record<string, Reading[]>, options: { config?: Record<string, unknown>; authenticated?: boolean[]; resultCode?: number | null; rows?: MegaDevice[] } = {}) {
  const directory = await mkdtemp(join(tmpdir(), "lock-entity-")), key = createECDH("prime256v1"); key.generateKeys();
  context.mock.method(process.stdout, "write", () => true); context.mock.method(process.stderr, "write", () => true);
  const network = context.mock.method(globalThis, "fetch", async () => { throw Error("Network forbidden"); });
  context.mock.method(MegaClient.prototype, "authenticatedBinding", () => () => true);
  context.mock.method(MegaClient.prototype, "isAuthenticatedUser", mine);
  context.mock.method(MegaClient.prototype, "connect", async () => ({ state: "authenticated" }));
  const inventory = context.mock.method(MegaClient.prototype, "inventory", async (_signal?: AbortSignal, _options?: { includeChargingDays?: boolean }) =>
    ({ devices: options.rows ?? [row(FRONT), row(BACK)], groups: [] }));
  context.mock.method(MegaClient.prototype, "dskKeys", async () => ({ [FRONT]: { key: "synthetic", expiresAt: null }, [BACK]: { key: "synthetic", expiresAt: null } }));
  const lockKeys = context.mock.method(MegaClient.prototype, "lockPublicKey", async () => key.getPublicKey("hex").slice(2));
  let deliver: ((event: MegaPushEvent) => void) | undefined;
  context.mock.method(MegaPushReceiver.prototype, "start", async function(this: MegaPushReceiver) {
    deliver = Reflect.get(this, "onEvent") as typeof deliver; });
  context.mock.method(FirstPartyPpcsSession.prototype, "start", async () => undefined);
  context.mock.method(FirstPartyPpcsSession.prototype, "waitUntilClosed", async () => undefined);
  context.mock.method(FirstPartyPpcsSession.prototype, "close", function(this: FirstPartyPpcsSession) { this.output.end(); });
  const order: string[] = [];
  context.mock.method(FirstPartyPpcsSession.prototype, "readStandaloneLockStatus", async (query: { serial: string; keyTime: number }) => {
    order.push(`read ${query.serial}`); await new Promise(resolve => setImmediate(resolve));
    const state = answers[query.serial]!.shift()!;
    if (state instanceof Error) throw state;
    return { reportedState: state, batteryPercent: 60, physicalConfirmationRequired: true as const,
      ...(options.authenticated?.shift() === false ? { protection: "clear" as const } : { protection: "level2" as const, authenticated: true as const, serial: query.serial, reportedAt: query.keyTime }) };
  });
  context.mock.method(FirstPartyPpcsSession.prototype, "commandStandaloneLock",
    async (identity: { serial: string }, command: string, _sequence: number, current: () => void, sent: () => void) => {
      current(); sent(); order.push(`${command} ${identity.serial}`); return { resultCode: options.resultCode === undefined ? 0 : options.resultCode, reported: true };
    });
  const provider = new EufyProvider({ username: "synthetic@example.invalid", password: "synthetic", country: "AU", persistentDirectory: directory,
    maxStreamSeconds: 120, experimentalModelControls: true, experimentalLockControl: true, authenticatedLockFormats: formats, ...options.config });
  const published: (readonly SmartLockState[])[] = [];
  await provider.start(new Proxy({}, { get: (_target, name) => name === "locks" ? (rows: readonly SmartLockState[]) => published.push(rows) : () => undefined }) as unknown as ProviderEvents);
  context.after(async () => { await provider.close(); await rm(directory, { recursive: true, force: true }); assert.equal(network.mock.callCount(), 0); });
  const latest = (serial: string): SmartLockState | undefined => published.at(-1)?.find(lock => lock.serial === serial);
  return { provider, inventory, lockKeys, order, latest, push: (event: MegaPushEvent) => deliver!(event) };
}
const failure = (code: string) => (error: unknown): boolean => { assert.ok(error instanceof E30LockError); assert.equal(error.code, code); return true; };

for (const [name, config] of [
  ["lock control is off", { experimentalLockControl: false }], ["model controls are off", { experimentalModelControls: false }],
  ["no reading can be authenticated, as in the released app", { authenticatedLockFormats: undefined }],
] as const) test(`no lock is controllable when ${name}`, async context => {
  const { provider, order, latest } = await house(context, {}, { config });
  for (const serial of [FRONT, BACK]) {
    assert.equal(latest(serial)?.state, name.startsWith("model") ? undefined : "unlocked"); assert.equal(latest(serial)?.controlSupported, undefined);
    await assert.rejects(provider.setLockState(serial, true), failure("unavailable"));
  }
  assert.deepEqual(order, []);
});

for (const [name, change] of [["an admin", { admin_user_id: "other", member_type: 1 }], ["a guest", { admin_user_id: "other", member_type: 0 }],
  ["another member", { member_user_id: "other" }]] as const) test(`${name} gets no control and sends nothing`, async context => {
  const rows = [FRONT, BACK].map(serial => row(serial, { member: { ...member, ...change } }));
  const { provider, order, latest } = await house(context, {}, { rows });
  for (const serial of [FRONT, BACK]) {
    assert.equal(latest(serial)?.state, "unlocked"); assert.equal(latest(serial)?.controlSupported, undefined);
    for (const locked of [true, false]) await assert.rejects(provider.setLockState(serial, locked), failure("unavailable"));
  }
  assert.deepEqual(order, []);
});

test("an owner reduced to admin after startup sends nothing", async context => {
  const rows = [row(FRONT)], { provider, order, latest } = await house(context, {}, { rows });
  assert.equal(latest(FRONT)?.controlSupported, true);
  rows[0] = row(FRONT, { member: { ...member, member_type: 1 } });
  await assert.rejects(provider.setLockState(FRONT, true), failure("unavailable")); assert.deepEqual(order, []);
});

test("a confirmed command publishes the lock's own reading after one short cloud check", async context => {
  const { provider, inventory, lockKeys, latest } = await house(context, { [FRONT]: ["unlocked", "locked"] });
  assert.equal(latest(FRONT)?.controlSupported, true); assert.equal(latest(FRONT)?.readOnly, true);
  const before = inventory.mock.callCount(); let dispatched = 0;
  const state = await provider.setLockState(FRONT, true, undefined, () => { dispatched++; });
  assert.equal(state.state, "locked"); assert.equal(state.batteryPercent, 60); assert.equal(state.controlSupported, true); assert.equal(dispatched, 1);
  const { confirmation, ...published } = state;
  assert.deepEqual(latest(FRONT), published, "the proof belongs to this action, not to the cached state");
  assert.equal(confirmation?.serial, FRONT); assert.equal(confirmation?.state, "locked"); assert.ok(confirmation!.reportedAt > confirmation!.requestedAt);
  assert.equal(latest(BACK)?.state, "unlocked", "the other lock stays listed");
  assert.equal(inventory.mock.callCount(), before + 1); assert.equal(inventory.mock.calls.at(-1)?.arguments[1]?.includeChargingDays, false);
  assert.equal(lockKeys.mock.callCount(), 1);
});

test("a second command to the same lock waits for the rest period and reuses the lock key", async context => {
  const { provider, lockKeys, order } = await house(context, { [FRONT]: ["unlocked", "locked", "locked", "unlocked"] });
  await provider.setLockState(FRONT, true);
  context.mock.timers.enable({ apis: ["Date"], now: Date.now() + 9_900 });
  const abandoned = new AbortController(), dropped = provider.setLockState(FRONT, false, abandoned.signal);
  abandoned.abort(); await assert.rejects(dropped, failure("unavailable")); assert.equal(order.length, 3, "an abandoned request sends nothing");
  const second = provider.setLockState(FRONT, false); await new Promise(resolve => setImmediate(resolve)); assert.equal(order.length, 3);
  context.mock.timers.tick(200);

  // Each request then waits for the clock to reach its own time, so the clock has to run.
  const clock = setInterval(() => context.mock.timers.tick(50), 50); context.after(() => clearInterval(clock));
  assert.equal((await second).state, "unlocked"); assert.equal(lockKeys.mock.callCount(), 1);
});

test("a lock already in the requested state succeeds without a command", async context => {
  const { provider, order } = await house(context, { [BACK]: ["locked"] });
  assert.equal((await provider.setLockState(BACK, true)).state, "locked"); assert.deepEqual(order, [`read ${BACK}`]);
});

test("two doors asked together are handled one after the other", async context => {
  const { provider, order } = await house(context, { [FRONT]: ["unlocked", "locked"], [BACK]: ["unlocked", "locked"] });
  const states = await Promise.all([provider.setLockState(FRONT, true), provider.setLockState(BACK, true)]);
  assert.deepEqual(states.map(state => state.state), ["locked", "locked"]);
  assert.deepEqual(order, [FRONT, BACK].flatMap(serial => [`read ${serial}`, `lock ${serial}`, `read ${serial}`]));
});

for (const item of [
  { name: "refused without moving", readings: ["unlocked", "unlocked"], resultCode: -110, code: "refused", state: "unlocked", available: true },
  { name: "refused, then auto-locked", readings: ["unlocked", "locked"], resultCode: -110, code: "outcome_unknown", state: "locked", available: true },
  { name: "matching but unauthenticated afterwards", readings: ["unlocked", "locked"], authenticated: [true, false], resultCode: 0, code: "outcome_unknown", state: "unknown", available: false },
  { name: "unauthenticated beforehand", readings: ["locked"], authenticated: [false], resultCode: 0, code: "unavailable", state: "unlocked", available: true },
  { name: "accepted without moving", readings: ["unlocked", "unlocked"], resultCode: 0, code: "outcome_unknown", state: "unlocked", available: true },
  { name: "unreadable after the command", readings: ["unlocked", new T85V0StatusError("timeout")], resultCode: null, code: "outcome_unknown", state: "unknown", available: false },
  { name: "unreadable before the command", readings: [new T85V0StatusError("timeout")], resultCode: 0, code: "unavailable", state: "unlocked", available: true },
] as const) test(`lock entity: ${item.name}`, async context => {
  const { provider, latest } = await house(context, { [FRONT]: [...item.readings] },
    { resultCode: item.resultCode, ...("authenticated" in item ? { authenticated: [...item.authenticated] } : {}) });
  await assert.rejects(provider.setLockState(FRONT, true), failure(item.code));
  assert.equal(latest(FRONT)?.state, item.state); assert.equal(latest(FRONT)?.available, item.available);
});

test("a lock notification reads the cloud again without contacting the lock", async context => {
  const { inventory, order, push } = await house(context, {});
  const before = inventory.mock.callCount();
  const event = parsePushEvent({ device_sn: FRONT, station_sn: FRONT, type: "51",
    payload: Buffer.from(JSON.stringify({ event_type: 257, device_sn: FRONT })).toString("base64") });
  assert.ok(event); push({ ...event, transportSentAtMilliseconds: Date.now() });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(inventory.mock.callCount(), before + 1); assert.deepEqual(order, []);
});

/** Build the front door's cloud row with one reported state and the time Eufy stamped on it. */
const reported = (value: "3" | "4", stampedAt: number): MegaDevice =>
  row(FRONT, { params: [{ param_type: 6000, param_value: value, update_time: Math.floor(stampedAt / 1_000) }, { param_type: 6001, param_value: "70" }] });

/** Let a lock notification fetch the cloud inventory again, and wait until it is published. */
async function readCloudAgain(push: (event: MegaPushEvent) => void, inventory: { mock: { callCount(): number } }): Promise<void> {
  const before = inventory.mock.callCount();
  const event = parsePushEvent({ device_sn: FRONT, station_sn: FRONT, type: "51",
    payload: Buffer.from(JSON.stringify({ event_type: 257, device_sn: FRONT })).toString("base64") });
  push({ ...event!, transportSentAtMilliseconds: Date.now() });
  for (let turn = 0; turn < 20; turn++) await new Promise(resolve => setImmediate(resolve));
  assert.equal(inventory.mock.callCount(), before + 1);
}

for (const [locked, first, old, moved] of [[true, "unlocked", "3", "4"], [false, "locked", "4", "3"]] as const) {
  const command = locked ? "lock" : "unlock";
  for (const cause of ["no reading afterwards", "a lost connection"] as const) {
    test(`an uncertain ${command} after ${cause} is not hidden by the old cloud value`, async context => {
      const rows = [reported(old, Date.now() - 600_000)];
      const { provider, inventory, latest, push } = await house(context, { [FRONT]: [first, new T85V0StatusError("timeout")] }, { resultCode: null, rows });
      if (cause === "a lost connection") context.mock.method(FirstPartyPpcsSession.prototype, "commandStandaloneLock",
        async (_identity: unknown, _command: string, _sequence: number, _current: () => void, sent: () => void) => { sent(); throw new T85V0StatusError("session"); });
      await assert.rejects(provider.setLockState(FRONT, locked), failure("outcome_unknown"));
      for (let check = 0; check < 2; check++) {
        await readCloudAgain(push, inventory);
        assert.equal(latest(FRONT)?.state, "unknown"); assert.equal(latest(FRONT)?.available, false);
      }
      rows[0] = reported(moved, Date.now() + 2_000);
      await readCloudAgain(push, inventory);
      assert.equal(latest(FRONT)?.state, locked ? "locked" : "unlocked"); assert.equal(latest(FRONT)?.available, true);
    });
  }

  test(`a change while the connection closes after a confirmed ${command} counts as later`, async context => {
    const rows = [reported(old, Date.now() - 600_000)], closing = Promise.withResolvers<void>(), reached = Promise.withResolvers<void>();
    const { provider, inventory, latest, push } = await house(context, { [FRONT]: [first, locked ? "locked" : "unlocked"] }, { rows });
    context.mock.method(FirstPartyPpcsSession.prototype, "waitUntilClosed", async () => { reached.resolve(); await closing.promise; });
    const pending = provider.setLockState(FRONT, locked); await reached.promise;
    const read = latest(FRONT)!;
    assert.equal(read.state, locked ? "locked" : "unlocked", "the reading is published before the connection closes");
    await readCloudAgain(push, inventory);
    assert.equal(latest(FRONT)?.state, read.state, "an older cloud value does not replace it");

    // Someone turns the lock back before the connection has closed.
    await new Promise(resolve => setTimeout(resolve, 1_100));
    rows[0] = reported(old, Date.now());
    await readCloudAgain(push, inventory);
    assert.equal(latest(FRONT)?.state, first);
    await new Promise(resolve => setTimeout(resolve, 1_100));
    closing.resolve();
    const state = await pending;
    assert.equal(state.state, read.state); assert.equal(state.stateObservedAt, read.stateObservedAt, "the reply keeps the time of the reading");
    assert.equal(latest(FRONT)?.state, first, "the finished command does not undo the later change");
    await readCloudAgain(push, inventory);
    assert.equal(latest(FRONT)?.state, first);
  });
}

test("a cloud value that arrives while a command runs does not show the old state as current", async context => {
  const rows = [reported("4", Date.now() - 600_000)], answer = Promise.withResolvers<void>(), sending = Promise.withResolvers<void>();
  const { provider, inventory, latest, push } = await house(context, { [FRONT]: ["locked", "unlocked"] }, { rows });
  context.mock.method(FirstPartyPpcsSession.prototype, "commandStandaloneLock",
    async (_identity: unknown, _command: string, _sequence: number, _current: () => void, sent: () => void) => {
      sent(); sending.resolve(); await answer.promise; return { resultCode: 0, reported: true };
    });
  const pending = provider.setLockState(FRONT, false); await sending.promise;
  assert.equal(latest(FRONT)?.state, "locked", "sending a command alone publishes nothing");
  await readCloudAgain(push, inventory);
  assert.equal(latest(FRONT)?.state, "unknown"); assert.equal(latest(FRONT)?.available, false); assert.equal(latest(FRONT)?.controlSupported, true);
  answer.resolve();
  assert.equal((await pending).state, "unlocked"); assert.equal(latest(FRONT)?.state, "unlocked"); assert.equal(latest(FRONT)?.available, true);
});
