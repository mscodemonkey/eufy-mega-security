/**
 * Exercises which NVR views may move a call through real provider and media
 * manager boundaries. The session is synthetic, and Eufy is never contacted.
 */
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { GatewayState } from "../src/domain/gateway-state.js";
import { MegaClient } from "../src/mega/client.js";
import { MegaPushReceiver } from "../src/mega/push.js";
import { EufyProvider } from "../src/provider/eufy-provider.js";
import type { ProviderEvents } from "../src/provider/provider.js";
import { LiveStreamManager } from "../src/stream/live-stream-manager.js";
import { NvrTrialError } from "../src/stream/nvr-protocol.js";
import { NvrRtcSession, type NvrRtcOptions, type NvrSwitchTarget } from "../src/stream/nvr-rtc-session.js";

const a = "synthetic-camera-a", b = "synthetic-camera-b", view = (name: string) => `synthetic-view-${name}-0000`;
const tick = () => new Promise<void>(resolve => setImmediate(resolve));
const settled = async () => { for (let index = 0; index < 20; index++) await tick(); };

/** A viewer response the manager can write to and end. */
function viewer() {
  const response = new PassThrough() as PassThrough & { writeHead: (status: number, headers?: unknown) => void; ended: boolean };
  response.writeHead = () => {}; response.ended = false; response.resume();
  response.once("end", () => { response.ended = true; });
  return response;
}

async function fixture(context: TestContext, parent: "T8N00" | "T9000" = "T8N00", stopGrace = 5,
  cameraModels?: readonly { device_model: string; device_type: number }[]) {
  const directory = await mkdtemp(join(tmpdir(), "nvr-switch-"));
  context.mock.method(globalThis, "fetch", async () => { throw Error("Network forbidden"); });
  context.mock.method(MegaClient.prototype, "connect", async () => ({ state: "authenticated" }));
  context.mock.getter(MegaClient.prototype, "isAuthenticated", () => true);
  const model = parent === "T8N00" ? { device_model: "T8E00", device_type: 301 } : { device_model: "T8140-Z", device_type: 14 };
  context.mock.method(MegaClient.prototype, "inventory", async () => ({ devices: [
    { device_sn: "synthetic-station", device_model: parent, device_type: parent === "T8N00" ? 300 : 27, category: "eufy_security", member: { admin_user_id: "synthetic-owner" } },
    ...[a, b].map((device_sn, device_channel) => ({ device_sn, ...(cameraModels?.[device_channel] ?? model), category: "eufy_security", parent_sn: "synthetic-station", device_channel, member: { admin_user_id: "synthetic-owner" } })),
  ] }));
  context.mock.method(MegaPushReceiver.prototype, "start", async () => {});
  context.mock.method(process.stderr, "write", (() => true) as typeof process.stderr.write);
  let joins = 0, failSwitch = false, switchable = true, clock = 0;
  const sessions: NvrRtcSession[] = [], switches: NvrSwitchTarget[] = [];
  context.mock.method(MegaClient.prototype, "nvrSignallingContext", async () => {
    joins++;
    return { host: "security-smart-ie.eufylife.com", region: "IE", authToken: "synthetic", gtoken: "synthetic", sign: "synthetic" };
  });
  context.mock.method(NvrRtcSession.prototype, "start", async function(this: NvrRtcSession) {
    sessions.push(this);
    (Reflect.get(this, "options") as NvrRtcOptions).ready(this.output, () => "h264");
    this.output.write(Buffer.from([0, 0, 0, 1, 0x67, 0x42, 0, 0x1e, 0x80]));
  });
  context.mock.getter(NvrRtcSession.prototype, "switchable", () => switchable);
  context.mock.method(NvrRtcSession.prototype, "switchCamera", async function(this: NvrRtcSession, target: NvrSwitchTarget) {
    switches.push(target);
    const next = new PassThrough();

    // Retiring the synthetic call ends its output and detaches the old owner's abort, as a move does.
    void this.close();
    Reflect.set(this, "options", { ...Reflect.get(this, "options") as NvrRtcOptions, ...target });
    context.mock.getter(this, "output", () => next);
    await tick();
    if (failSwitch) throw new NvrTrialError("video", "switch_no_picture");
    target.ready(next, () => "h264");
    next.write(Buffer.from([0, 0, 0, 1, 0x67, 0x42, 0, 0x1e, 0x80]));
    return 140;
  });
  const state = new GatewayState();
  let manager!: LiveStreamManager;
  const events = new Proxy({
    camera: (value: Parameters<ProviderEvents["camera"]>[0]) => state.registerCamera(value),
    streamStarted: (id: string, output: PassThrough, codec: () => "h264") => manager.attachSource(id, output, codec),
    streamStopped: (id: string) => manager.markStopped(id),
  }, { get: (target, key) => Reflect.get(target, key) ?? (() => {}) }) as unknown as ProviderEvents;
  const provider = new EufyProvider({ username: "fixture", password: "redacted", country: "AU", persistentDirectory: directory,
    maxStreamSeconds: 120, experimentalNvrLive: true, normalNvrLive: true });
  const fakeProcess = () => Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill: () => true }) as unknown as ChildProcessWithoutNullStreams;
  manager = new LiveStreamManager(state, {} as never, provider, stopGrace, undefined, fakeProcess, fakeProcess, 30_000, () => clock);
  manager.on("warning", () => {});
  provider.setNvrLiveMediaChecks({ viewer: serial => manager.hasActiveViewer(serial), active: serial => manager.hasActiveSession(serial),
    recording: serial => manager.hasActiveRecording(serial), yieldable: serial => manager.canYieldSource(serial), settling: serial => manager.isSourceSettling(serial), retiring: serial => manager.isSourceRetiring(serial), retireYieldable: (serial, onlyIfUnused) => manager.retireYieldableSource(serial, onlyIfUnused) });
  await provider.start(events);
  return { state, manager, provider, sessions, switches, joins: () => joins, failSwitch: () => { failSwitch = true; }, setSwitchable: (value: boolean) => { switchable = value; }, advance: (milliseconds: number) => { clock += milliseconds; },
    close: async () => { await manager.close(); await provider.close(); await tick(); await rm(directory, { recursive: true, force: true }); } };
}

const open = async (value: Awaited<ReturnType<typeof fixture>>, serial: string, mark?: string) => {
  const response = viewer();
  await value.manager.addClient(serial, response as never, "native", mark);
  await settled();
  return response;
};

test("a new marked view moves the call and ends the old view cleanly", async context => {
  const value = await fixture(context);
  try {
    const first = await open(value, a, view("a"));
    assert.equal(value.manager.canYieldSource(a), true);
    const second = await open(value, b, view("b"));
    assert.equal(value.joins(), 1);
    assert.deepEqual(value.switches.map(row => row.camera), [b]);
    assert.equal(first.ended, true); assert.equal(first.destroyed && !first.ended, false);
    assert.equal(second.destroyed, false);
    assert.equal(value.manager.hasActiveSession(a), false);
    assert.equal(value.manager.hasActiveViewer(b), true);
  } finally { await value.close(); }
});

test("a view waits for a call that is part-way through moving instead of being refused", async context => {
  const value = await fixture(context);
  try {
    await open(value, a, view("a"));
    value.setSwitchable(false);
    const response = viewer();
    const opening = value.manager.addClient(b, response as never, "native", view("b"));
    await new Promise(resolve => setTimeout(resolve, 250));
    assert.equal(value.switches.length, 0);
    value.setSwitchable(true);
    await opening; await settled();
    assert.deepEqual(value.switches.map(row => row.camera), [b]);
    assert.equal(response.destroyed, false);
  } finally { await value.close(); }
});

test("a mark that is no longer new cannot take the call", async context => {
  const value = await fixture(context);
  try {
    await open(value, a, view("a"));
    const blocking = await open(value, a);
    const refused = await open(value, b, view("late"));
    assert.equal(refused.destroyed, true);
    blocking.destroy(); await settled();

    // Home Assistant's later retry of a view its viewer has long left.
    value.advance(9_000);
    const retry = await open(value, b, view("late"));
    assert.equal(retry.destroyed, true);
    assert.equal(value.switches.length, 0);

    const fresh = await open(value, b, view("fresh"));
    assert.equal(fresh.destroyed, false);
    assert.deepEqual(value.switches.map(row => row.camera), [b]);
  } finally { await value.close(); }
});

test("a camera that lost the call cannot take it back with its old URL", async context => {
  const value = await fixture(context);
  try {
    await open(value, a, view("a"));
    const second = await open(value, b, view("b"));
    const retry = await open(value, a, view("a"));
    assert.equal(retry.destroyed, true);
    assert.equal(value.switches.length, 1);
    assert.equal(second.destroyed, false);

    // A person opening that camera again carries a new mark and does take it.
    const reopened = await open(value, a, view("a-again"));
    assert.equal(reopened.destroyed, false);
    assert.deepEqual(value.switches.map(row => row.camera), [b, a]);
  } finally { await value.close(); }
});

test("a refused view keeps its mark for Home Assistant's retry", async context => {
  const value = await fixture(context);
  try {
    await open(value, a, view("a"));
    let release!: () => void;
    const held = value.manager.withActiveViewer(a, () => new Promise<void>(resolve => { release = resolve; }));
    await settled();
    const refused = await open(value, b, view("b"));
    assert.equal(refused.destroyed, true);
    release(); await held; await settled();
    const retried = await open(value, b, view("b"));
    assert.equal(retried.destroyed, false);
    assert.deepEqual(value.switches.map(row => row.camera), [b]);
  } finally { await value.close(); }
});

test("an unmarked viewer keeps the call and an unmarked open never takes it", async context => {
  const value = await fixture(context);
  try {
    const unmarked = await open(value, a);
    assert.equal(value.manager.canYieldSource(a), false);
    const marked = await open(value, b, view("b"));
    assert.equal(marked.destroyed, true);
    assert.equal(unmarked.destroyed, false);
    assert.equal(value.switches.length, 0);
    unmarked.destroy(); await settled();
  } finally { await value.close(); }
  const other = await fixture(context);
  try {
    const watched = await open(other, a, view("a"));
    const plain = await open(other, b);
    assert.equal(plain.destroyed, true);
    assert.equal(watched.destroyed, false);
    assert.equal(other.switches.length, 0);
  } finally { await other.close(); }
});

for (const parent of ["T8N00", "T9000"] as const) {
test(`a lease or a recording keeps the call (${parent})`, async context => {
  const value = await fixture(context, parent);
  try {
    const first = await open(value, a, view("a"));
    let release!: () => void;
    const held = value.manager.withActiveViewer(a, () => new Promise<void>(resolve => { release = resolve; }));
    await settled();
    assert.equal(value.manager.canYieldSource(a), false);
    const refused = await open(value, b, view("b"));
    assert.equal(refused.destroyed, true);
    assert.equal(first.destroyed, false);
    release(); await held; await settled();
    assert.equal(value.manager.canYieldSource(a), true);

    const clip = value.manager.recordClip(a, 5).catch(() => undefined);
    await settled();
    assert.equal(value.manager.canYieldSource(a), false);
    const blocked = await open(value, b, view("b-again"));
    assert.equal(blocked.destroyed, true);
    assert.equal(value.switches.length, 0);
    first.destroy(); await value.close(); await clip;
  } finally { await value.close(); }
});
}

for (const parent of ["T8N00", "T9000"] as const) {
test(`a Home Assistant recording added to a running marked view keeps the call (${parent})`, async context => {
  const value = await fixture(context, parent);
  try {
    const recording = await open(value, a, view("a"));
    assert.equal(value.manager.canYieldSource(a), true);

    // HA records over the connection the view already has; only the hold tells the gateway.
    assert.equal(value.manager.holdView(a, view("a")), true);
    assert.equal(value.manager.holdView(a, view("a")), true, "a lost hold response can be retried");
    for (let index = 0; index < 1_025; index++) value.manager.holdView(a, view(`absent-${index}`));
    assert.equal(value.manager.holdView(a, view("a")), true, "live protection survives bounded mark-cache eviction");
    assert.equal(value.manager.canYieldSource(a), false);
    const refused = await open(value, b, view("b"));
    assert.equal(refused.destroyed, true);
    assert.equal(recording.destroyed, false);
    assert.equal(value.manager.hasActiveViewer(a), true);
    assert.equal(value.switches.length, 0);

    // A reconnect that still carries the held mark keeps the call as well.
    recording.destroy(); await settled();
    const reconnected = await open(value, a, view("a"));
    assert.equal(value.manager.canYieldSource(a), false);
    const again = await open(value, b, view("b-again"));
    assert.equal(again.destroyed, true);
    assert.equal(reconnected.destroyed, false);
    assert.equal(value.switches.length, 0);
  } finally { await value.close(); }
});
}

for (const parent of ["T8N00", "T9000"] as const) {
test(`while a recording's hold is pending or rejected, the unmarked view HA gives camera B is refused (${parent})`, async context => {
  const value = await fixture(context, parent);
  try {

    // Camera A's view is recording but the gateway has no hold: it would still yield to a marked view.
    const recording = await open(value, a, view("a"));
    assert.equal(value.manager.canYieldSource(a), true);
    const pending = await open(value, b);
    assert.equal(pending.destroyed, true);
    assert.equal(recording.destroyed, false);
    assert.equal(value.manager.hasActiveViewer(a), true);

    // A rejected hold leaves the view yieldable, and HA keeps camera B unmarked for the recording.
    assert.equal(value.manager.holdView(a, view("not-this-one")), false);
    const rejected = await open(value, b);
    assert.equal(rejected.destroyed, true);
    assert.equal(recording.destroyed, false);
    assert.equal(value.manager.hasActiveViewer(a), true);
    assert.equal(value.switches.length, 0);
  } finally { await value.close(); }
});
}

test("holding one camera's view leaves another camera's view free to yield", async context => {
  const value = await fixture(context);
  try {
    await open(value, a, view("a"));
    assert.equal(value.manager.holdView(b, view("a")), false);
    assert.equal(value.manager.holdView(a, view("other")), false);
    assert.equal(value.manager.canYieldSource(a), true);
    const second = await open(value, b, view("b"));
    assert.equal(second.destroyed, false);
    assert.deepEqual(value.switches.map(row => row.camera), [b]);
  } finally { await value.close(); }
});

test("an S1 view closes the old call before opening a fresh call for the next camera", async context => {
  const value = await fixture(context, "T9000");
  try {
    const first = await open(value, a, view("a"));
    const next = await open(value, b, view("b"));
    assert.equal(first.ended, true);
    assert.equal(next.destroyed, false);
    assert.equal(value.joins(), 2);
    assert.equal(value.switches.length, 0);
    assert.equal(value.manager.hasActiveViewer(a), false);
    assert.equal(value.manager.hasActiveViewer(b), true);

    // HA may retry the old URL, which must not reclaim the new camera's call.
    const stale = await open(value, a, view("a"));
    assert.equal(stale.destroyed, true);
    assert.equal(value.joins(), 2);
    assert.equal(value.manager.hasActiveViewer(b), true);
  } finally { await value.close(); }
});

test("an S1 close in progress cannot acknowledge a newly requested recording hold", async context => {
  const value = await fixture(context, "T9000");
  let finish!: () => void;
  const gate = new Promise<void>(resolve => { finish = resolve; });
  const stop = value.provider.stopStream.bind(value.provider);
  context.mock.method(value.provider, "stopStream", async (serial: string) => { if (serial === a) await gate; await stop(serial); });
  try {
    await open(value, a, view("a"));
    const moving = open(value, b, view("b"));
    await settled();
    assert.equal(value.manager.isSourceSettling(a), true);
    assert.equal(value.manager.holdView(a, view("a")), false);
    assert.equal(value.joins(), 1);
    finish();
    const next = await moving;
    assert.equal(next.destroyed, false);
    assert.equal(value.joins(), 2);
  } finally { finish(); await value.close(); }
});

test("a failed move closes the call and opens a fresh one for the new viewer", async context => {
  const value = await fixture(context);
  try {
    const first = await open(value, a, view("a"));
    value.failSwitch();
    const second = await open(value, b, view("b"));
    await settled();
    assert.equal(first.ended, true);
    assert.equal(second.destroyed, false);
    assert.equal(value.joins(), 2);
    assert.equal(value.sessions.length, 2);
    assert.equal(value.manager.hasActiveViewer(b), true);
  } finally { await value.close(); }
});

for (const parent of ["T9000", "T8N00"] as const) {
  test(`a watched HA upstream cannot yield before HA actually closes it (${parent})`, async context => {
    const value = await fixture(context, parent);
    try {
      const first = await open(value, a, "hls1_synthetic-watched-view");
      assert.equal(value.state.getCamera(a).hlsIdleHandoverSupported, true);
      assert.equal(value.manager.canYieldSource(a), false);
      const second = viewer();
      const opening = value.manager.addClient(b, second as never, "native", "hls1_synthetic-blocked-view");
      await settled(); value.advance(6_001); await opening; await settled();
      assert.equal(second.destroyed, true);
      assert.equal(first.ended, false);
      assert.equal(value.manager.hasActiveViewer(a), true);

      // Observe the closed response before the synthetic 5 ms idle grace can retire its source.
      context.mock.timers.enable({ apis: ["setTimeout"] });
      first.destroy(); await settled();
      assert.equal(value.manager.canYieldSource(a), true);
      const third = await open(value, b, "hls1_synthetic-next-view");
      assert.equal(third.destroyed, false);
      assert.equal(value.manager.canYieldSource(b), false);
    } finally { await value.close(); }
  });
}

test("another HA response or recorder keeps its call when one worker becomes quiet", async context => {

  // Inspect viewer ownership before idle cleanup can retire the synthetic source.
  // The separate cleanup cases cover the stop-grace deadline.
  const value = await fixture(context, "T8N00", 10_000);
  try {
    const first = await open(value, a, "hls1_synthetic-first-instance");
    const second = await open(value, a, "hls1_synthetic-second-instance");
    first.destroy(); await settled();
    assert.equal(value.manager.canYieldSource(a), false);
    assert.equal(value.manager.holdView(a, "hls1_synthetic-second-instance"), true);
    assert.equal(value.manager.canYieldSource(a), false);
    second.destroy(); await settled();
    assert.equal(value.manager.canYieldSource(a), true);
  } finally { await value.close(); }
});

test("reconnecting a tracked view starts protected again without an activity-message race", async context => {

  // Keep the source alive while checking reconnect protection. Idle-stop timing
  // belongs to the separate cleanup tests, not the speed of these event-loop turns.
  const value = await fixture(context, "T8N00", 10_000);
  try {
    const mark = "hls1_synthetic-reconnected-view";
    const first = await open(value, a, mark);
    first.destroy(); await settled();
    assert.equal(value.manager.canYieldSource(a), true);
    await open(value, a, mark);
    assert.equal(value.manager.canYieldSource(a), false);
  } finally { await value.close(); }
});


for (const parent of ["T9000", "T8N00"] as const) {
  test(`an aged HA retry waits for an unused ${parent} call to finish closing`, async context => {
    const value = await fixture(context, parent, 10_000);
    let finish!: () => void;
    const closing = new Promise<void>(resolve => { finish = resolve; });
    const close = NvrRtcSession.prototype.close;
    context.mock.method(NvrRtcSession.prototype, "close", async function(this: NvrRtcSession) {
      const retired = close.call(this);
      if (this === value.sessions[0]) await closing;
      await retired;
    });
    try {
      const first = await open(value, a, "hls1_synthetic-first");
      let release!: () => void;
      const hold = value.manager.withActiveViewer(a, () => new Promise<void>(resolve => { release = resolve; }));
      await settled();
      const refused = await open(value, b, "hls1_synthetic-retry");
      assert.equal(refused.destroyed, true);
      release(); await hold;
      value.advance(9_000);
      const stillProtected = await open(value, b, "hls1_synthetic-retry");
      assert.equal(stillProtected.destroyed, true);
      assert.equal(first.destroyed, false);
      first.destroy(); await settled();
      const retry = viewer();
      let completed = false;
      const opening = value.manager.addClient(b, retry as never, "native", "hls1_synthetic-retry").then(() => { completed = true; });
      await settled();
      assert.equal(completed, false, "the immediate retry must remain queued during idle cleanup");
      assert.equal(retry.destroyed, false);
      assert.equal(value.joins(), 1);
      await new Promise(resolve => setTimeout(resolve, 250));
      assert.equal(completed, false, "provider disconnect must finish before another call joins");
      assert.equal(value.joins(), 1);
      finish(); await opening; await settled();
      assert.equal(retry.destroyed, false);
      assert.equal(value.joins(), 2);
      assert.equal(value.switches.length, 0, "an aged retry never receives takeover permission");
    } finally { finish(); await value.close(); }
  });
}

for (const outcome of ["first-closes", "retry-cancelled"] as const) {
test(`the last S1 retry waits without takeover when ${outcome}`, async context => {
  const value = await fixture(context, "T9000", 10_000,
    [{ device_model: "T8172", device_type: 89 }, { device_model: "T8140", device_type: 14 }]);
  try {
    const first = await open(value, a, "hls1_synthetic-active-first");
    let release!: () => void;
    const hold = value.manager.withActiveViewer(a, () => new Promise<void>(resolve => { release = resolve; }));
    await settled();
    const mark = "hls1_synthetic-final-retry";
    assert.equal((await open(value, b, mark)).destroyed, true);
    release(); await hold;
    value.advance(9_000);
    const retry = viewer();
    let completed = false;
    const opening = value.manager.addClient(b, retry as never, "native", mark).then(() => { completed = true; });
    await settled();
    assert.equal(completed, false, "a request just before closure must remain pending");
    assert.equal(first.destroyed, false, "waiting cannot stop the active HA response");
    assert.equal(value.joins(), 1);
    await new Promise(resolve => setTimeout(resolve, 300));
    assert.equal(completed, false);
    if (outcome === "retry-cancelled") {
      retry.destroy(); await opening;
      assert.equal(first.destroyed, false);
      first.destroy();
      await new Promise(resolve => setTimeout(resolve, 150));
      assert.equal(value.joins(), 1, "a cancelled pending view must not open a late call");
      assert.equal(value.switches.length, 0);
      return;
    }
    first.destroy();
    await opening; await settled();
    assert.equal(retry.destroyed, false, "the same final request must start without another HA retry");
    assert.equal(value.joins(), 2);
    assert.equal(value.switches.length, 0, "the aged request never gains takeover permission");
  } finally { await value.close(); }
});
}

test("cancelling an aged retry during idle cleanup cannot open a late call", async context => {
  const value = await fixture(context, "T9000", 10_000);
  let finish!: () => void;
  const closing = new Promise<void>(resolve => { finish = resolve; });
  const close = NvrRtcSession.prototype.close;
  context.mock.method(NvrRtcSession.prototype, "close", async function(this: NvrRtcSession) {
    const retired = close.call(this);
    if (this === value.sessions[0]) await closing;
    await retired;
  });
  try {
    const first = await open(value, a);
    assert.equal((await open(value, b, view("cancelled-retry"))).destroyed, true);
    value.advance(9_000);
    first.destroy(); await settled();
    const retry = viewer();
    const opening = value.manager.addClient(b, retry as never, "native", view("cancelled-retry"));
    await settled();
    assert.equal(retry.destroyed, false);
    retry.destroy();
    await settled();
    finish();
    await opening;
    assert.equal(retry.destroyed, true);
    await new Promise(resolve => setTimeout(resolve, 250));
    assert.equal(value.joins(), 1);
    assert.equal(value.switches.length, 0);
  } finally { finish(); await value.close(); }
});

test("a returning consumer keeps its call while an aged retry waits for idle cleanup", async context => {
  const value = await fixture(context, "T9000", 10_000);
  let releaseRetire!: () => void;
  const retirement = new Promise<void>(resolve => { releaseRetire = resolve; });
  const retire = value.manager.retireYieldableSource.bind(value.manager);
  context.mock.method(value.manager, "retireYieldableSource", async (serial: string, onlyIfUnused = false) => {
    if (onlyIfUnused) await retirement;
    return retire(serial, onlyIfUnused);
  });
  try {
    const first = await open(value, a);
    assert.equal((await open(value, b, view("returning-consumer"))).destroyed, true);
    value.advance(9_000);
    first.destroy(); await settled();
    const retry = viewer();
    const opening = value.manager.addClient(b, retry as never, "native", view("returning-consumer"));
    await settled();
    assert.equal(retry.destroyed, false);
    const returning = await open(value, a);
    releaseRetire();
    await opening;
    assert.equal(retry.destroyed, true);
    assert.equal(returning.destroyed, false);
    assert.equal(value.joins(), 1);
    assert.equal(value.switches.length, 0);
  } finally { releaseRetire(); await value.close(); }
});
