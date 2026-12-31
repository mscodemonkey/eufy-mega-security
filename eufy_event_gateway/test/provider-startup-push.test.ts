/**
 * Tests camera startup independently of Firebase availability.
 * Each test owns offline prototype mocks and retires the provider and its timers.
 */
import assert from "node:assert/strict";
import test, { afterEach, beforeEach, type TestContext } from "node:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { GatewayState } from "../src/domain/gateway-state.js";
import { diagnosticTargets } from "../src/diagnostics/bundle-capture.js";
import { deviceDecisions } from "../src/diagnostics/device-decisions.js";
import { MegaClient } from "../src/mega/client.js";
import { MegaPushReceiver, parsePushEvent, type MegaPushEvent } from "../src/mega/push.js";
import { PushClient } from "../src/mega/android-push/push-client.js";
import { EufyProvider } from "../src/provider/eufy-provider.js";
import { VerificationCodeCooldownError, type ProviderEvents } from "../src/provider/provider.js";
import { FirstPartyPpcsSession, PpcsLookupTimeoutError, PpcsVideoFrameDecoder } from "../src/stream/first-party-ppcs.js";
import { LiveStreamManager } from "../src/stream/live-stream-manager.js";

// Keep filesystem polling independent of the synthetic retry clock.
const pollTimeout = globalThis.setTimeout;

// Capture the real read before fixtures replace the shared prototype method.
const readUnattachedInventory = MegaClient.prototype.inventory;

const unhandled: unknown[] = [];
const networkMocks: { mock: { callCount(): number } }[] = [];
const onUnhandled = (error: unknown): void => { unhandled.push(error); };
beforeEach(() => { networkMocks.length = 0; unhandled.length = 0; process.on("unhandledRejection", onUnhandled); });
afterEach(async () => {
  await new Promise<void>((resolve) => setImmediate(resolve));
  process.off("unhandledRejection", onUnhandled);
  assert.deepEqual(unhandled, []);
  for (const network of networkMocks) assert.equal(network.mock.callCount(), 0);
});

/** Own one synthetic provider with no camera peer capable of opening a socket. */
function fixture(context: TestContext, directory = "/nonexistent/fixture", experimentalModelControls = false, experimentalE50EventPictures = false) {
  const network = context.mock.method(globalThis, "fetch", async () => { throw new Error("Network forbidden"); });
  networkMocks.push(network);
  context.mock.method(MegaClient.prototype, "connect", async () => ({ state: "authenticated" }));
  context.mock.method(MegaClient.prototype, "inventory", async () => ({ devices: [{
    device_sn: "camera", device_model: "T8214", device_type: 94, category: "eufy_security",
  }] }));
  context.mock.method(MegaClient.prototype, "dskKeys", async () => ({}));
  const state = new GatewayState();
  const connections: { state: string; detail: string }[] = [];
  const events = new Proxy({
    camera: (camera: Parameters<ProviderEvents["camera"]>[0]) => state.registerCamera(camera),
    connection: (status: string, detail: string) => connections.push({ state: status, detail }),
    eventReceiverState: (status: Parameters<ProviderEvents["eventReceiverState"]>[0]) => state.recordEventReceiverState(status),
  }, { get: (target, key) => Reflect.get(target, key) ?? (() => undefined) }) as unknown as ProviderEvents;
  const provider = new EufyProvider({ username: "fixture", password: "redacted", country: "AU",
    persistentDirectory: directory, maxStreamSeconds: 120, apiAuthenticationConfigured: experimentalModelControls || experimentalE50EventPictures,
    experimentalModelControls, experimentalE50EventPictures });
  return { provider, events, state, connections, network };
}

for (const enabled of [false, true]) test(`T8203 standalone press trial, enabled=${enabled}`, async context => {
  const f = fixture(context, "/nonexistent/fixture", enabled);
  const doorbell = { device_sn: "wired", device_model: "T8203", device_type: 93,
    device_channel: 0, category: "eufy_security", member: { admin_user_id: "fixture-owner" } };
  context.mock.method(MegaClient.prototype, "isAuthenticatedUser", (id: string) => id === "fixture-owner");
  context.mock.method(MegaClient.prototype, "inventory", async () => ({ devices: [
    doorbell,
    { ...doorbell, device_sn: "attached", parent_sn: "external-station" },
    { ...doorbell, device_sn: "other", device_model: "T8203X" },
    { ...doorbell, device_sn: "guest", member: { admin_user_id: "other-owner" } },
  ] }));
  let deliver!: (event: MegaPushEvent) => void;
  context.mock.method(MegaPushReceiver.prototype, "start", async function(this: MegaPushReceiver) {
    deliver = Reflect.get(this, "onEvent") as (event: MegaPushEvent) => void;
  });
  const delivered: string[] = [];
  f.events.doorbell = (serial, pressed, name) => {
    assert.equal(pressed, true);
    assert.equal(name, null);
    delivered.push(serial);
  };
  const download = context.mock.method(MegaClient.prototype, "download", async () => {
    assert.fail("A passive doorbell must not fetch event pictures");
  });
  try {
    await f.provider.start(f.events);
    assert.equal(f.state.hasCamera("wired"), enabled);
    if (enabled) {
      const identity = f.state.getCamera("wired");
      assert.equal(identity.doorbellSupported, true);
      assert.equal(identity.streamSupported, false);
    }
    for (const serial of ["attached", "other", "guest"]) assert.equal(f.state.hasCamera(serial), false);
    await assert.rejects(f.provider.startStream("wired"), /Unknown Eufy camera/);
    const press = { device_sn: "wired", station_sn: "wired", a: 3103,
      unique_id: "press", pic_url: "https://example.invalid/image.jpg" };
    for (const envelope of [{ ...press, station_sn: "external-station" },
      { ...press, a: 3102 }, { ...press, device_sn: "guest", station_sn: "guest" }, press, press]) {
      const event = parsePushEvent(envelope);
      assert.ok(event);
      deliver(event);
    }
    assert.deepEqual(delivered, enabled ? ["wired"] : []);
    assert.equal(download.mock.callCount(), 0);
  } finally { await f.provider.close(); }
});

test("standalone T8200 associates a delayed ring picture with the most recent event", async context => {
  const f = fixture(context);
  context.mock.method(MegaClient.prototype, "inventory", async () => ({ devices: [{
    device_sn: "wired", device_model: "T8200", device_type: 5, category: "eufy_security",
    parent_sn: "wired", device_channel: 0,
  }] }));
  let deliver!: (event: MegaPushEvent) => void;
  context.mock.method(MegaPushReceiver.prototype, "start", async function(this: MegaPushReceiver) {
    deliver = Reflect.get(this, "onEvent") as (event: MegaPushEvent) => void;
  });
  const downloaded: string[] = [];
  context.mock.method(MegaClient.prototype, "download", async (url: string) => {
    downloaded.push(new URL(url).pathname);
    return Buffer.from([255, 216, 1, 2, 255, 217]);
  });
  const pictures: string[] = [];
  f.events.snapshot = serial => { pictures.push(serial); };
  let rings = 0;
  f.events.doorbell = () => { rings += 1; };
  const receive = (fields: Record<string, unknown>): void => {
    const event = parsePushEvent({ device_sn: "wired", station_sn: "wired", ...fields });
    assert.ok(event);
    deliver(event);
  };
  const flushPush = (): Promise<void> => new Promise(resolve => setImmediate(resolve));
  try {
    await f.provider.start(f.events);
    receive({ a: 3102, unique_id: "person", pic_url: "https://example.invalid/person.jpg" });
    await flushPush();
    receive({ a: 3103, unique_id: "ring" });
    receive({ a: 3103, unique_id: "ring", station_sn: "other", pic_url: "https://example.invalid/wrong.jpg" });
    receive({ a: 3103, unique_id: "ring", pic_url: "https://example.invalid/ring.jpg" });
    await flushPush();
    assert.deepEqual(downloaded, ["/person.jpg", "/ring.jpg"]);
    assert.deepEqual(pictures, ["wired", "wired"]);
    assert.equal(rings, 1);

    receive({ a: 3103, unique_id: "stale-ring" });
    receive({ a: 3102, unique_id: "later-person", pic_url: "https://example.invalid/later.jpg" });
    receive({ a: 3103, unique_id: "stale-ring", pic_url: "https://example.invalid/stale.jpg" });
    await flushPush();
    assert.deepEqual(downloaded, ["/person.jpg", "/ring.jpg", "/later.jpg"]);
    assert.equal(rings, 2);
  } finally { await f.provider.close(); }
});

const attemptLimitMessage = "Mega request failed (10019: Eufy rejected the login, which the inspected official app version classifies as too many incorrect password attempts. Stop repeated login attempts) operation=login";
const attemptLimitDetail = "Eufy rejected repeated login attempts. Stop retrying and check the saved account configuration privately.";

for (const kind of ["captcha", "verification"] as const) {
  test(`terminal ${kind} rejection retires the form without another login`, async context => {
    context.mock.timers.enable({ apis: ["setTimeout"] });
    const f = fixture(context);
    const rejection = new Error(attemptLimitMessage);
    let calls = 0;
    const connect = context.mock.method(MegaClient.prototype, "connect", async () => {
      if (++calls === 1) return kind === "captcha"
        ? { state: "captcha-required" as const, captcha: { id: "first", image: "AA==" } }
        : { state: "verification-required" as const };
      throw rejection;
    });
    context.mock.method(MegaClient.prototype, "isLoginAttemptLimitError", (error: unknown) => error === rejection);
    const inventory = context.mock.method(MegaClient.prototype, "inventory");
    const push = context.mock.method(MegaPushReceiver.prototype, "start", async () => {});
    try {
      await f.provider.start(f.events);
      const submit = (): Promise<void> => kind === "captcha" ? f.provider.submitCaptcha("ABCD") : f.provider.submitVerification("123456");
      await assert.rejects(submit(), error => error === rejection);
      assert.equal(f.provider.getCaptchaChallenge(), null);
      assert.equal(f.provider.isVerificationRequired(), false);
      assert.deepEqual(f.connections.at(-1), { state: "error", detail: attemptLimitDetail });
      assert.equal(f.connections.filter(connection => connection.state === "error").length, 1);
      await assert.rejects(submit(), /No Eufy .* waiting/);
      context.mock.timers.tick(300_000);
      await new Promise<void>(resolve => setImmediate(resolve));
      assert.equal(connect.mock.callCount(), 2);
      assert.equal(inventory.mock.callCount(), 0);
      assert.equal(push.mock.callCount(), 0);
      assert.equal(f.network.mock.callCount(), 0);
    } finally { await f.provider.close(); }
  });
}

test("matching error text alone does not retire a CAPTCHA", async context => {
  const f = fixture(context);
  const challenge = { id: "first", image: "AA==" };
  const rejection = new Error(attemptLimitMessage);
  let calls = 0;
  const connect = context.mock.method(MegaClient.prototype, "connect", async () => {
    if (++calls === 1) return { state: "captcha-required" as const, captcha: challenge };
    throw rejection;
  });
  try {
    await f.provider.start(f.events);
    await assert.rejects(f.provider.submitCaptcha("ABCD"), error => error === rejection);
    assert.equal(f.provider.getCaptchaChallenge(), challenge);
    assert.equal(connect.mock.callCount(), 2);
    assert.equal(f.connections.some(connection => connection.state === "error"), false);
  } finally { await f.provider.close(); }
});

for (const replacement of [false, true]) {
  test(`a retired generation's rejected submission preserves ${replacement ? "the replacement challenge" : "stopped state"}`, async context => {
    const f = fixture(context);
    const rejection = new Error(attemptLimitMessage);
    let rejectSubmission: (error: Error) => void = () => { assert.fail("submission must start first"); };
    const pending = new Promise<never>((_resolve, reject) => { rejectSubmission = reject; });
    const replacementChallenge = { id: "replacement", image: "AA==" };
    let calls = 0;
    const connect = context.mock.method(MegaClient.prototype, "connect", async () => {
      if (++calls === 1) return { state: "captcha-required" as const, captcha: { id: "first", image: "AA==" } };
      if (calls === 2) return pending;
      return { state: "captcha-required" as const, captcha: replacementChallenge };
    });
    context.mock.method(MegaClient.prototype, "isLoginAttemptLimitError", (error: unknown) => error === rejection);
    try {
      await f.provider.start(f.events);
      const submission = f.provider.submitCaptcha("ABCD");
      await f.provider.close();
      if (replacement) await f.provider.start(f.events);
      const before = f.provider.getCaptchaChallenge();
      rejectSubmission(rejection);
      assert.equal(await submission, undefined);
      assert.equal(f.provider.getCaptchaChallenge(), before);
      if (replacement) assert.equal(before, replacementChallenge);
      assert.equal(connect.mock.callCount(), replacement ? 3 : 2);
      assert.equal(f.connections.some(connection => connection.state === "error"), false);
    } finally { await f.provider.close(); }
  });
}

test("a failing state callback does not replace the terminal login rejection", async context => {
  const f = fixture(context);
  const rejection = new Error(attemptLimitMessage);
  let calls = 0;
  const connect = context.mock.method(MegaClient.prototype, "connect", async () => {
    if (++calls === 1) return { state: "captcha-required" as const, captcha: { id: "first", image: "AA==" } };
    throw rejection;
  });
  context.mock.method(MegaClient.prototype, "isLoginAttemptLimitError", (error: unknown) => error === rejection);
  try {
    await f.provider.start(f.events);
    context.mock.method(f.events, "connection", () => { throw new Error("Synthetic presentation failure"); });
    await assert.rejects(f.provider.submitCaptcha("ABCD"), error => error === rejection);
    assert.equal(f.provider.getCaptchaChallenge(), null);
    assert.equal(f.provider.isVerificationRequired(), false);
    assert.equal(connect.mock.callCount(), 2);
  } finally { await f.provider.close(); }
});

/** Count owned retry handles without counting the Firebase login deadline. */
function retryTimers(context: TestContext) {
  const schedule = globalThis.setTimeout;
  const clear = globalThis.clearTimeout;
  const active = new Set<ReturnType<typeof setTimeout>>();
  const delays = new Set([15_000, 30_000, 60_000, 120_000, 300_000]);
  context.mock.method(globalThis, "setTimeout", (callback: () => void, delay?: number) => {
    const handle = schedule(() => { active.delete(handle); callback(); }, delay);
    if (delay !== undefined && delays.has(delay)) active.add(handle);
    return handle;
  });
  context.mock.method(globalThis, "clearTimeout", (handle: ReturnType<typeof setTimeout> | undefined) => {
    if (handle !== undefined) active.delete(handle);
    clear(handle);
  });
  return active;
}

for (const code of [-1]) {
  test(`camera startup survives unexpected push start rejection ${code}`, async (context) => {
    const f = fixture(context);
    context.mock.method(MegaPushReceiver.prototype, "start", async () => {
      throw new Error(`Security push activation failed (${code})`);
    });
    const intervals = context.mock.method(globalThis, "setInterval");
    try {
      await assert.doesNotReject(f.provider.start(f.events));
      await Promise.resolve();
      assert.equal(f.connections.at(-1)?.state, "connected");
      assert.equal(f.connections.at(-1)?.detail, "Cameras and snapshots are ready. Push event delivery is reported separately.");
      await assert.rejects(f.provider.startStream("camera"), /transport is unavailable/);
      const streams = new LiveStreamManager(f.state, {} as never, f.provider, 10);
      try { await assert.rejects(streams.captureSnapshot("camera", 10), /transport is unavailable/); }
      finally { await streams.close(); }
      assert.equal(f.network.mock.callCount(), 0);
      assert.equal(intervals.mock.callCount(), 2);
    } finally { await f.provider.close(); }
  });
}

test("pending push startup does not delay camera readiness", async (context) => {
  const f = fixture(context);
  const intervals = context.mock.method(globalThis, "setInterval");
  const clear = context.mock.method(globalThis, "clearInterval");
  context.mock.method(MegaPushReceiver.prototype, "start", () => new Promise<void>(() => undefined));
  try {
    const ready = await Promise.race([f.provider.start(f.events).then(() => true),
      new Promise<false>((resolve) => setTimeout(() => resolve(false), 50))]);
    assert.equal(ready, true);
    assert.equal(f.connections.at(-1)?.state, "connected");
    await assert.rejects(f.provider.startStream("camera"), /transport is unavailable/);
    assert.equal(f.network.mock.callCount(), 0);
    assert.equal(intervals.mock.callCount(), 2);
    await f.provider.close();
    for (const call of intervals.mock.calls) assert.ok(clear.mock.calls.some(({ arguments: args }) => args[0] === call.result));
  } finally { await f.provider.close(); }
});

for (const step of ["inventory", "dskKeys"] as const) {
  test(`close during ${step} retires startup before a receiver is created`, async (context) => {
    const f = fixture(context);
    let entered!: () => void;
    let finish!: (value: unknown) => void;
    const entering = new Promise<void>((resolve) => { entered = resolve; });
    const pending = new Promise((resolve) => { finish = resolve; });
    if (step === "dskKeys") context.mock.method(MegaClient.prototype, "inventory", async () => ({ devices: [{
      device_sn: "camera", device_model: "T8214", device_type: 94, category: "eufy_security", p2p_did: "synthetic",
    }] }));
    context.mock.method(MegaClient.prototype, step, () => { entered(); return pending; });
    const startPush = context.mock.method(MegaPushReceiver.prototype, "start", async () => undefined);
    try {
      const starting = f.provider.start(f.events);
      await entering;
      await f.provider.close();
      finish(step === "inventory" ? { devices: [] } : {});
      await assert.doesNotReject(starting);
      assert.equal(startPush.mock.callCount(), 0);
      assert.equal(f.connections.length, 0);
      assert.equal(f.network.mock.callCount(), 0);
    } finally { await f.provider.close(); }
  });
}

test("replacement startup ignores superseded inventory", async (context) => {
  const f = fixture(context);
  let finish!: (value: unknown) => void;
  const pending = new Promise((resolve) => { finish = resolve; });
  let reads = 0;
  context.mock.method(MegaClient.prototype, "inventory", () => ++reads === 1 ? pending : Promise.resolve({ devices: [] }));
  const startPush = context.mock.method(MegaPushReceiver.prototype, "start", async () => undefined);
  try {
    const first = f.provider.start(f.events);
    await Promise.resolve();
    await f.provider.start(f.events);
    finish({ devices: [] });
    await first;
    assert.equal(startPush.mock.callCount(), 1);
    assert.equal(f.connections.length, 1);
  } finally { await f.provider.close(); }
});

test("close during verification cannot restart a retired provider", async (context) => {
  const f = fixture(context);
  context.mock.method(MegaClient.prototype, "connect", async () => ({ state: "verification-required" }));
  const startPush = context.mock.method(MegaPushReceiver.prototype, "start", async () => undefined);
  let finish!: (value: unknown) => void;
  const pending = new Promise((resolve) => { finish = resolve; });
  try {
    await f.provider.start(f.events);
    context.mock.method(MegaClient.prototype, "connect", () => pending);
    const verifying = f.provider.submitVerification("synthetic");
    await f.provider.close();
    finish({ state: "authenticated" });
    await assert.doesNotReject(verifying);
    assert.equal(startPush.mock.callCount(), 0);
    assert.equal(f.connections.some(({ state }) => state === "connected"), false);
  } finally { await f.provider.close(); }
});

for (const replacement of ["restart", "verification"] as const) {
test(`provider ${replacement} retires the old receiver and retry before replacement`, async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const timers = retryTimers(context);
  const directory = await mkdtemp(join(tmpdir(), "eufy-provider-push-"));
  await writeFile(join(directory, "mega-push.json"), JSON.stringify({ version: 2, persistentIds: [], credentials: {
    fid: "synthetic", androidId: "123", securityToken: "456", fcmToken: "synthetic", createdAt: 1,
  } }));
  const f = fixture(context, directory);
  const live = new Set<PushClient>();
  const closed = new Map<PushClient, number>();
  context.mock.method(PushClient.prototype, "connect", function (this: PushClient) { live.add(this); this.emit("connect"); });
  context.mock.method(PushClient.prototype, "close", function (this: PushClient) {
    live.delete(this); closed.set(this, (closed.get(this) ?? 0) + 1); this.emit("disconnect");
  });
  f.events.eventReceiverState = (state) => {
    if (state === "degraded") throw new Error("PRIVATE_PROVIDER_CALLBACK_MARKER");
    f.state.recordEventReceiverState(state);
  };
  let calls = 0;
  let entered!: () => void;
  let reject!: (error: Error) => void;
  const entering = new Promise<void>((resolve) => { entered = resolve; });
  const pending = new Promise<{ registered: boolean; code: number | null }>((_resolve, failed) => { reject = failed; });
  context.mock.method(MegaClient.prototype, "registerPushToken", async () => {
    if (++calls === 3) { entered(); return pending; }
    return { registered: false, code: -1 };
  });
  const logs: string[] = [];
  context.mock.method(process.stderr, "write", (chunk: unknown) => { logs.push(String(chunk)); return true; });
  try {
    await f.provider.start(f.events);
    for (let i = 0; i < 500 && calls < 1; ++i) await new Promise<void>((resolve) => pollTimeout(resolve, 10));
    assert.equal(calls, 1);
    assert.equal(live.size, 1);
    assert.equal(timers.size, 1);
    if (replacement === "verification") {
      context.mock.method(MegaClient.prototype, "connect", async () => ({ state: "verification-required" }));
      await f.provider.start(f.events);
      assert.equal(live.size, 1);
      assert.equal(timers.size, 1);
      context.mock.method(MegaClient.prototype, "connect", async () => ({ state: "authenticated" }));
      await f.provider.submitVerification("synthetic");
    } else await f.provider.start(f.events);
    for (let i = 0; i < 500 && calls < 2; ++i) await new Promise<void>((resolve) => pollTimeout(resolve, 10));
    assert.equal(calls, 2);
    assert.equal(live.size, 1);
    assert.equal(timers.size, 1);
    assert.deepEqual([...closed.values()], [1]);
    context.mock.timers.tick(15_000);
    await entering;
    assert.equal(calls, 3);
    const failures = logs.filter((line) => line.includes("event=push_registration_degraded")).length;
    await assert.doesNotReject(f.provider.close());
    reject(new Error("Private late registration failure"));
    context.mock.timers.tick(1_000_000);
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(calls, 3);
    assert.equal(logs.filter((line) => line.includes("event=push_registration_degraded")).length, failures);
    assert.equal(f.state.eventDeliveryDiagnostic().receiverState, "stopped");
    assert.equal(f.network.mock.callCount(), 0);
    assert.equal(live.size, 0);
    assert.equal(timers.size, 0);
    assert.deepEqual([...closed.values()], [1, 1]);
    assert.equal(logs.some((line) => line.includes("PRIVATE_PROVIDER_CALLBACK_MARKER")), false);
  } finally { await f.provider.close(); await rm(directory, { recursive: true, force: true }); }
});
}

for (const step of ["connect", "inventory"] as const) {
  test(`${step} failures still reject camera startup`, async (context) => {
    const f = fixture(context);
    context.mock.method(MegaClient.prototype, step, async () => { throw new Error("Synthetic fatal failure"); });
    try {
      await assert.rejects(f.provider.start(f.events), /Synthetic fatal failure/);
      assert.equal(f.connections.some(({ state }) => state === "connected"), false);
    } finally { await f.provider.close(); }
  });
}

for (const code of [-1, 10003]) {
  test(`camera readiness survives returned unconfirmed registration ${code}`, async (context) => {
    const directory = await mkdtemp(join(tmpdir(), "eufy-provider-activation-"));
    await writeFile(join(directory, "mega-push.json"), JSON.stringify({ version: 2, persistentIds: [], credentials: {
      fid: "synthetic", androidId: "123", securityToken: "456", fcmToken: "synthetic", createdAt: 1,
    } }));
    const f = fixture(context, directory);
    const live = new Set<PushClient>();
    let closed = 0;
    context.mock.method(PushClient.prototype, "connect", function (this: PushClient) { live.add(this); this.emit("connect"); });
    context.mock.method(PushClient.prototype, "close", function (this: PushClient) { live.delete(this); ++closed; this.emit("disconnect"); });
    const register = context.mock.method(MegaClient.prototype, "registerPushToken", async () => ({ registered: false, code }));
    const logs: string[] = [];
    context.mock.method(process.stderr, "write", (chunk: unknown) => { logs.push(String(chunk)); return true; });
    const timers = retryTimers(context);
    try {
      await f.provider.start(f.events);
      for (let i = 0; i < 500 && !logs.some((line) => line.includes("push_registration_degraded")); ++i) await new Promise<void>((resolve) => pollTimeout(resolve, 10));
      assert.equal(f.connections.at(-1)?.state, "connected");
      assert.equal(f.connections.at(-1)?.detail, "Cameras and snapshots are ready. Push event delivery is reported separately.");
      assert.equal(register.mock.callCount(), 1);
      assert.equal(live.size, 1);
      assert.equal(timers.size, 1);
      const diagnostic = f.state.eventDeliveryDiagnostic();
      assert.equal(diagnostic.receiverState, "degraded");
      assert.equal(diagnostic.connectionCount, 0);
      assert.equal(diagnostic.disconnectionCount, 0);
      assert.equal(f.network.mock.callCount(), 0);
    } finally { await f.provider.close(); await rm(directory, { recursive: true, force: true }); }
    assert.equal(live.size, 0);
    assert.equal(timers.size, 0);
    assert.equal(closed, 1);
  });
}

test("camera readiness accepts notification registration without review activation", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const directory = await mkdtemp(join(tmpdir(), "eufy-provider-mega-restored-"));
  await writeFile(join(directory, "mega-push.json"), JSON.stringify({ version: 2, persistentIds: [], credentials: {
    fid: "synthetic", androidId: "123", securityToken: "456", fcmToken: "synthetic", createdAt: 1,
  } }));
  const f = fixture(context, directory);
  const live = new Set<PushClient>();
  context.mock.method(PushClient.prototype, "connect", function (this: PushClient) { live.add(this); this.emit("connect"); });
  context.mock.method(PushClient.prototype, "close", function (this: PushClient) { live.delete(this); this.emit("disconnect"); });
  const register = context.mock.method(MegaClient.prototype, "registerPushToken", async () => ({
    registered: true, code: 0,
  }));
  const timers = retryTimers(context);
  try {
    await f.provider.start(f.events);
    for (let i = 0; i < 500 && register.mock.callCount() === 0; ++i) {
      await new Promise<void>((resolve) => pollTimeout(resolve, 10));
    }
    assert.equal(f.connections.at(-1)?.state, "connected");
    assert.equal(register.mock.callCount(), 1);
    assert.equal(f.state.eventDeliveryDiagnostic().receiverState, "connected");
    assert.equal(live.size, 1);
    assert.equal(timers.size, 0);
    context.mock.timers.tick(1_000_000);
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(register.mock.callCount(), 1);
  } finally { await f.provider.close(); await rm(directory, { recursive: true, force: true }); }
  assert.equal(live.size, 0);
  assert.equal(timers.size, 0);
});

for (const outcome of ["success", "second401", "login401", "transport", "captcha-required", "verification-required", "cancel-before-login", "close-after-login"] as const) {
  test(`inventory HTTP401 recovery ${outcome}`, async (context) => {
    const directory = await mkdtemp(join(tmpdir(), "eufy-provider-session-"));
    const sentinel = "untouched saved session";
    const path = join(directory, "mega-session.json");
    await writeFile(path, sentinel);
    const f = fixture(context, directory);
    let connects = 0;
    const connect = context.mock.method(MegaClient.prototype, "connect", async () => {
      if (++connects === 1) return { state: "authenticated" };
      if (outcome === "login401") throw new Error("Mega request failed (HTTP 401)");
      if (outcome === "transport") throw new Error("Mega request failed (transport)");
      if (outcome === "close-after-login") queueMicrotask(() => { void f.provider.close(); });
      if (outcome === "captcha-required" || outcome === "verification-required") return { state: outcome, captcha: { captchaId: "synthetic", image: "" } };
      return { state: "authenticated" };
    });
    let reads = 0;
    const inventory = context.mock.method(MegaClient.prototype, "inventory", async () => {
      if (++reads === 1) {
        if (outcome === "cancel-before-login") void f.provider.close();
        throw new Error("Mega request failed (HTTP 401)");
      }
      if (outcome === "second401") throw new Error("Mega request failed (HTTP 401)");
      return { devices: [{ device_sn: "camera", device_model: "T8214", device_type: 94, category: "eufy_security" }] };
    });
    const push = context.mock.method(MegaPushReceiver.prototype, "start", async () => undefined);
    const intervals = context.mock.method(globalThis, "setInterval");
    try {
      if (["second401", "login401", "transport"].includes(outcome)) await assert.rejects(f.provider.start(f.events));
      else await assert.doesNotReject(f.provider.start(f.events));
      assert.equal(connect.mock.callCount(), outcome === "cancel-before-login" ? 1 : 2);
      if (outcome !== "cancel-before-login") assert.deepEqual(connect.mock.calls[1]!.arguments, [undefined, undefined, true]);
      assert.equal(inventory.mock.callCount(), ["success", "second401"].includes(outcome) ? 2 : 1);
      assert.equal(push.mock.callCount(), outcome === "success" ? 1 : 0);
      assert.equal(intervals.mock.callCount(), outcome === "success" ? 2 : 0);
      if (outcome === "success") assert.equal(f.connections.at(-1)?.state, "connected");
      if (outcome.endsWith("required")) assert.equal(f.connections.at(-1)?.state, "authentication-required");
      assert.equal(await readFile(path, "utf8"), sentinel);
      assert.equal(f.network.mock.callCount(), 0);
    } finally { await f.provider.close(); await rm(directory, { recursive: true, force: true }); }
  });
}

for (const challenge of ["captcha", "verification"] as const) {
  test(`concurrent ${challenge} replies create only one replacement startup`, async (context) => {
    const f = fixture(context);
    context.mock.method(MegaClient.prototype, "connect", async () => ({ state: `${challenge}-required`, captcha: { captchaId: "synthetic", image: "" } }));
    const push = context.mock.method(MegaPushReceiver.prototype, "start", async () => undefined);
    const inventory = context.mock.method(MegaClient.prototype, "inventory", async () => ({ devices: [] }));
    let finish!: (value: unknown) => void;
    const pending = new Promise((resolve) => { finish = resolve; });
    try {
      await f.provider.start(f.events);
      context.mock.method(MegaClient.prototype, "connect", () => pending);
      const first = challenge === "captcha" ? f.provider.submitCaptcha("synthetic") : f.provider.submitVerification("synthetic");
      const second = challenge === "captcha" ? f.provider.submitCaptcha("synthetic") : f.provider.submitVerification("synthetic");
      finish({ state: "authenticated" });
      await Promise.all([first, second]);
      assert.equal(inventory.mock.callCount(), 1);
      assert.equal(push.mock.callCount(), 1);
      assert.equal(f.connections.filter(({ state }) => state === "connected").length, 1);
      assert.equal(f.network.mock.callCount(), 0);
    } finally { await f.provider.close(); }
  });
}

test("close during CAPTCHA cannot restart a retired provider", async (context) => {
  const f = fixture(context);
  context.mock.method(MegaClient.prototype, "connect", async () => ({ state: "captcha-required", captcha: { captchaId: "synthetic", image: "" } }));
  const push = context.mock.method(MegaPushReceiver.prototype, "start", async () => undefined);
  let finish!: (value: unknown) => void;
  const pending = new Promise((resolve) => { finish = resolve; });
  try {
    await f.provider.start(f.events);
    context.mock.method(MegaClient.prototype, "connect", () => pending);
    const submitting = f.provider.submitCaptcha("synthetic");
    await f.provider.close();
    finish({ state: "authenticated" });
    await assert.doesNotReject(submitting);
    assert.equal(push.mock.callCount(), 0);
    assert.equal(f.connections.some(({ state }) => state === "connected"), false);
    assert.equal(f.network.mock.callCount(), 0);
  } finally { await f.provider.close(); }
});

for (const rejected of [false, true]) {
  test(`close retires forced login ${rejected ? "rejection" : "success"}`, async (context) => {
    const f = fixture(context);
    context.mock.method(MegaClient.prototype, "inventory", async () => { throw new Error("Mega request failed (HTTP 401)"); });
    let finish!: (value: unknown) => void;
    let fail!: (error: Error) => void;
    let entered!: () => void;
    const entering = new Promise<void>((resolve) => { entered = resolve; });
    const pending = new Promise((resolve, reject) => { finish = resolve; fail = reject; });
    let calls = 0;
    context.mock.method(MegaClient.prototype, "connect", () => ++calls === 1 ? Promise.resolve({ state: "authenticated" }) : (entered(), pending));
    const push = context.mock.method(MegaPushReceiver.prototype, "start", async () => undefined);
    try {
      const starting = f.provider.start(f.events);
      await entering;
      await f.provider.close();
      if (rejected) fail(new Error("Private superseded login"));
      else finish({ state: "authenticated" });
      await assert.doesNotReject(starting);
      assert.equal(push.mock.callCount(), 0);
      assert.equal(f.connections.some(({ state }) => state === "connected"), false);
      assert.equal(f.network.mock.callCount(), 0);
    } finally { await f.provider.close(); }
  });
}

test("throwing stopped callback cannot interrupt provider timer cleanup", async (context) => {
  const f = fixture(context);
  const intervals = context.mock.method(globalThis, "setInterval");
  const clear = context.mock.method(globalThis, "clearInterval");
  context.mock.method(MegaPushReceiver.prototype, "start", async () => undefined);
  f.events.eventReceiverState = (state) => { f.state.recordEventReceiverState(state); throw new Error("PRIVATE_STOP_MARKER"); };
  try {
    await f.provider.start(f.events);
    await assert.doesNotReject(f.provider.close());
    assert.equal(f.state.eventDeliveryDiagnostic().receiverState, "stopped");
    assert.equal(intervals.mock.callCount(), 2);
    for (const call of intervals.mock.calls) assert.ok(clear.mock.calls.some(({ arguments: args }) => args[0] === call.result));
    assert.equal(f.network.mock.callCount(), 0);
  } finally { await f.provider.close(); }
});

/** Collect refresh publications while keeping all station transports offline. */
function discoveryFixture(context: TestContext, experimentalModelControls = false) {
  const f = fixture(context, "/nonexistent/fixture", experimentalModelControls);
  const intervals = context.mock.method(globalThis, "setInterval");
  const push = context.mock.method(MegaPushReceiver.prototype, "start", async () => undefined);
  context.mock.method(EufyProvider.prototype, "refreshStation", async () => { throw new Error("Offline station"); });
  const observations = { publications: 0, motion: [] as string[], care: [] as string[] };
  const events = new Proxy({
    camera: (row: Parameters<ProviderEvents["camera"]>[0]) => { ++observations.publications; f.state.registerCamera(row); },
    sensor: (row: Parameters<ProviderEvents["sensor"]>[0]) => f.state.registerSensor(row),
    station: (row: Parameters<ProviderEvents["station"]>[0]) => f.state.registerStation(row),
    inventory: (rows: Parameters<ProviderEvents["inventory"]>[0]) => f.state.updateInventoryDiagnostics(rows),
    cameraCapabilities: (rows: Parameters<ProviderEvents["cameraCapabilities"]>[0]) => f.state.updateCameraCapabilities(rows),
    deviceCapabilities: (rows: Parameters<ProviderEvents["deviceCapabilities"]>[0]) => f.state.updateDeviceCapabilities(rows),
    sensorMotion: (serial: string) => observations.motion.push(serial),
    sensorDetection: (serial: string, kind: "crying" | "sound", detected: boolean) => {
      observations.care.push(`${serial}:${kind}:${detected}`);
      f.state.recordSensorDetection(serial, kind, detected);
    },
  }, { get: (target, key) => Reflect.get(target, key) ?? Reflect.get(f.events, key) }) as unknown as ProviderEvents;
  return { ...f, events, observations, intervals, push };
}

test("T8203 guest presses require the current membership and exact station", async context => {
  const f = discoveryFixture(context, true);
  const guest = { device_sn: "guest", device_model: "T8203", device_type: 93, device_channel: 0,
    category: "eufy_security", member: { admin_user_id: "fixture-owner", member_user_id: "fixture-guest", member_type: 0 } };
  let devices = [
    guest,
    { ...guest, device_sn: "unbound", member: { ...guest.member, member_user_id: "other-user" } },
    { ...guest, device_sn: "wrong-role", member: { ...guest.member, member_type: 99 } },
    { ...guest, device_sn: "attached", parent_sn: "different-station" },
    { ...guest, device_sn: "duplicate" }, { ...guest, device_sn: "duplicate" },
  ];
  context.mock.method(MegaClient.prototype, "isAuthenticatedUser", (id: string) => id === "fixture-guest");
  context.mock.method(MegaClient.prototype, "inventory", async () => ({ devices }));
  let deliver!: (event: MegaPushEvent) => void;
  f.push.mock.mockImplementation(async function(this: MegaPushReceiver) {
    deliver = Reflect.get(this, "onEvent") as (event: MegaPushEvent) => void;
  });
  const presses: string[] = [];
  f.events.doorbell = (serial, pressed, name) => {
    assert.equal(name, null);
    if (pressed) presses.push(serial);
  };
  const download = context.mock.method(MegaClient.prototype, "download", async () => {
    assert.fail("A guest press must not fetch event pictures");
  });
  const push = (station: string, stamp: string, kind = 3103): void => {
    const event = parsePushEvent({ device_sn: "guest", station_sn: station, a: kind,
      unique_id: stamp, pic_url: "https://example.invalid/event.jpg" });
    assert.ok(event);
    deliver(event);
  };
  try {
    await f.provider.start(f.events);
    const state = f.state.getCamera("guest");
    assert.equal(state.doorbellSupported, true);
    assert.equal(state.streamSupported, false);
    assert.deepEqual(state.supportedDetections, []);
    for (const serial of ["unbound", "wrong-role", "attached", "duplicate"]) {
      assert.equal(f.state.hasCamera(serial), false);
    }
    await assert.rejects(f.provider.startStream("guest"), /Unknown Eufy camera/);
    push("different-station", "wrong-station");
    push("guest", "person", 3102);
    push("guest", "ring");
    push("guest", "ring");
    assert.deepEqual(presses, ["guest"]);
    devices = [];
    pollDiscovery(f);
    await settleDiscovery();
    assert.equal(f.state.getCamera("guest").doorbellSupported, false);
    push("guest", "after-revocation");
    assert.deepEqual(presses, ["guest"]);
    assert.equal(download.mock.callCount(), 0);
  } finally { await f.provider.close(); f.state.close(); }
});

test("shared SoloCam E50 publishes inventory and only station-attributed person alerts", async context => {
  const f = discoveryFixture(context);
  let level = 54;
  let motionRows: { param_type: number; param_value: string }[] = [{ param_type: 6040, param_value: "1" }];
  const camera = { device_sn: "e50", device_model: "T8180", device_type: 315, parent_sn: "peer",
    category: "eufy_security", channel: 5, admin_user_id: "fixture-owner" };
  context.mock.method(MegaClient.prototype, "inventory", async () => ({ devices: [
    { device_sn: "peer", device_model: "T8030", device_type: 18, category: "eufy_security" },
    { ...camera, params: [{ param_type: 1101, param_value: String(level) },
      { param_type: 1011, param_value: "0" }, ...motionRows] },
    { ...camera, device_sn: "wrong-model", device_model: "T8181" },
    { ...camera, device_sn: "wrong-type", device_type: 48 },
  ] }));
  let deliver!: (event: MegaPushEvent) => void;
  context.mock.method(MegaPushReceiver.prototype, "start", async function(this: MegaPushReceiver) {
    deliver = Reflect.get(this, "onEvent") as (event: MegaPushEvent) => void;
  });
  const delivered: (string | null)[] = [];
  f.events.person = (serial, detected, name) => {
    assert.equal(serial, "e50");
    assert.equal(detected, true);
    delivered.push(name);
  };
  const download = context.mock.method(MegaClient.prototype, "download", async () => {
    assert.fail("E50 notifications must not fetch event pictures");
  });
  try {
    await f.provider.start(f.events);
    const identity = f.state.getCamera("e50");
    assert.equal(identity.battery?.level, 54);
    assert.equal(identity.streamSupported, false);
    assert.equal(identity.motionDetectionEnabled, true);
    assert.equal(deviceDecisions(f.state, "e50")?.motionDetectionEnabled, true);
    assert.equal(diagnosticTargets(f.state).find(row => row.serial === "e50")?.recommendedIssue, 839);
    assert.equal(diagnosticTargets(f.state).find(row => row.serial === "wrong-type")?.recommendedIssue, undefined);
    assert.equal(identity.motionDetectionControlSupported, false);
    assert.deepEqual(identity.supportedDetections, ["person"]);
    assert.equal(f.state.hasCamera("wrong-model"), false);
    assert.equal(f.state.hasCamera("wrong-type"), false);
    const manifest = f.state.listCameraCapabilities().find(row => row.serial === "e50");
    assert.equal(manifest?.reason, "exact-e50-profile");
    assert.deepEqual(manifest.capabilities.map(({ id }) => id), ["person", "batteryLevel"]);
    assert.ok(manifest.matrix.filter(({ offerable }) => offerable).every(({ kind }) => kind === "read" || kind === "event"));
    const base = { device_sn: "e50", station_sn: "peer", msg_type: 18, a: 3102, unique_id: "visit",
      pic_url: "https://example.invalid/image.jpg", person_name: "Fixture name" };
    for (const payload of [{ ...base, station_sn: "different-peer" }, { ...base, msg_type: 17 },
      { ...base, a: 3101 }, base, base]) {
      const event = parsePushEvent(payload);
      assert.ok(event);
      deliver(event);
    }
    assert.deepEqual(delivered, [null]);
    assert.equal(download.mock.callCount(), 0);
    level = 27;
    motionRows = [{ param_type: 6040, param_value: "0" }];
    pollDiscovery(f);
    await settleDiscovery();
    assert.equal(f.state.getCamera("e50").battery?.level, 27);
    assert.equal(f.state.getCamera("e50").motionDetectionEnabled, false);
    motionRows = [{ param_type: 6040, param_value: "1" }, { param_type: 6040, param_value: "0" }];
    pollDiscovery(f);
    await settleDiscovery();
    assert.equal(f.state.getCamera("e50").motionDetectionEnabled, null);
    assert.equal(deviceDecisions(f.state, "e50")?.motionDetectionEnabled, null);
    assert.equal(f.state.getCamera("e50").motionDetectionControlSupported, false);
  } finally { await f.provider.close(); f.state.close(); }
});

test("opt-in E50 pictures follow only identified standalone owner or administrator visits", async context => {
  const f = fixture(context, undefined, false, true);
  const camera = { device_sn: "e50", device_model: "T8180", device_type: 315, category: "eufy_security",
    parent_sn: "e50", member: { admin_user_id: "owner", member_user_id: "viewer", member_type: 1 } };
  context.mock.method(MegaClient.prototype, "isAuthenticatedUser", (id: string) => id === "viewer");
  context.mock.method(MegaClient.prototype, "inventory", async () => ({ devices: [
    camera,
    { ...camera, device_sn: "guest", parent_sn: "guest", member: { ...camera.member, member_type: 0 } },
    { ...camera, device_sn: "attached", parent_sn: "base" },
    { device_sn: "base", device_model: "T8030", device_type: 18, category: "eufy_security" },
  ] }));
  let deliver!: (event: MegaPushEvent) => void;
  context.mock.method(MegaPushReceiver.prototype, "start", async function(this: MegaPushReceiver) {
    deliver = Reflect.get(this, "onEvent") as (event: MegaPushEvent) => void;
  });
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
  let resolvePicture!: (data: Buffer) => void;
  const download = context.mock.method(MegaClient.prototype, "download",
    async () => new Promise<Buffer>(resolve => { resolvePicture = resolve; }));
  const persons: string[] = [];
  const images: string[] = [];
  f.events.person = serial => { persons.push(serial); };
  f.events.snapshot = (serial, data, type) => {
    assert.deepEqual(data, jpeg);
    assert.equal(type, "image/jpeg");
    images.push(serial);
  };

  const person = { device_sn: "e50", station_sn: "e50", msg_type: 18, a: 3102, unique_id: "first" };
  const picture = { pic_url: "https://example.invalid/picture.jpg" };
  const push = (row: Record<string, unknown>) => {
    const event = parsePushEvent(row);
    assert.ok(event);
    deliver(event);
  };
  try {
    await f.provider.start(f.events);
    for (const payload of [
      { ...person, ...picture, device_sn: "guest", station_sn: "guest" },
      { ...person, ...picture, device_sn: "attached", station_sn: "base" },
      { ...person, ...picture, station_sn: "base" },
      { ...person, ...picture, unique_id: undefined },
      person,
    ]) push(payload);
    await settleDiscovery();
    assert.deepEqual(persons, ["guest", "attached", "e50", "e50"]);
    assert.equal(download.mock.callCount(), 0);

    push({ ...person, ...picture });
    push({ ...person, ...picture });
    await settleDiscovery();
    assert.equal(download.mock.callCount(), 1);
    push({ ...person, unique_id: "replacement" });
    resolvePicture(Buffer.from(jpeg));
    await settleDiscovery();
    assert.deepEqual(images, []);

    push({ ...person, ...picture, unique_id: "replacement" });
    await settleDiscovery();
    assert.equal(download.mock.callCount(), 2);
    resolvePicture(Buffer.from(jpeg));
    await settleDiscovery();
    assert.deepEqual(images, ["e50"]);
    assert.deepEqual(persons, ["guest", "attached", "e50", "e50", "e50"]);
    assert.equal(f.state.getCamera("e50").streamSupported, false);
  } finally { await f.provider.close(); f.state.close(); }
});

test("exact E21 pushes publish care flags and passive pictures without opening live media", async (context) => {
  const f = discoveryFixture(context);
  context.mock.method(MegaClient.prototype, "inventory", async () => ({ devices: [{
    device_sn: "e21", device_name: "Nursery", device_model: "T8354",
    device_type: 86, category: "eufy_care",
  }] }));
  let deliver!: (event: MegaPushEvent) => void;
  context.mock.method(MegaPushReceiver.prototype, "start", async function(this: MegaPushReceiver) {
    deliver = Reflect.get(this, "onEvent") as (event: MegaPushEvent) => void;
  });
  context.mock.method(MegaClient.prototype, "download", async () => Buffer.from([255,216,1,2,255,217]));
  try {
    await f.provider.start(f.events);
    assert.equal(f.state.hasCamera("e21"), true);
    assert.equal(f.state.getCamera("e21").streamSupported, false);
    assert.deepEqual(f.state.getCamera("e21").supportedDetections, []);
    assert.deepEqual(f.state.listSensors()[0]?.capabilities, ["motion", "crying", "sound", "pet", "babyLeft", "babyEntered", "temperatureHigh", "temperatureLow", "careAreaLeft", "careAreaEntered", "babyActivity", "roomTemperature", "careDiagnostics"]);
    const crying = parsePushEvent({ device_sn: "e21", payload: Buffer.from(JSON.stringify({
      device_sn: "e21", msg_type: 18, a: 3104, unique_id: "cry-1", pic_url: "https://example.invalid/private.jpg",
      file_path: "private/path", fetch_id: 42,
    })).toString("base64") });
    assert.ok(crying);
    deliver(crying);
    assert.deepEqual(f.observations.care, ["e21:crying:true"]);
    assert.equal(f.state.listSensors()[0]?.cryingDetected, true);
    assert.equal(f.network.mock.callCount(), 0);
    const sound = parsePushEvent({ device_sn: "e21", payload: JSON.stringify({ msg_type: 18, a: 3105 }) });
    assert.ok(sound);
    deliver(sound);
    deliver(sound);
    assert.deepEqual(f.observations.care, ["e21:crying:true", "e21:sound:true", "e21:sound:true"]);
    const wrongMessage = parsePushEvent({ device_sn: "e21", msg_type: 17, a: 3104 });
    const wrongIdentity = parsePushEvent({ device_sn: "other", station_sn: "e21", msg_type: 18, a: 3104 });
    const precedence = parsePushEvent({ device_sn: "e21", msg_type: 18, a: 3106, event_type: 3104 });
    assert.ok(wrongMessage && wrongIdentity && precedence);
    deliver(wrongMessage); deliver(wrongIdentity); deliver(precedence);
    assert.equal(f.observations.care.length, 4);
    assert.equal(f.observations.care.at(-1), "e21:pet:true");
    assert.equal(f.network.mock.callCount(), 0);
  } finally { await f.provider.close(); f.state.close(); }
});

/** Drain asynchronous callbacks without advancing station transport timers. */
async function settleDiscovery(): Promise<void> {
  for (let index = 0; index < 20; ++index) await new Promise<void>((resolve) => setImmediate(resolve));
}

/** Exercise the second timer, which owns account inventory rather than PPCS reads. */
function pollDiscovery(f: ReturnType<typeof discoveryFixture>): void {
  assert.equal(f.intervals.mock.calls.length, 2);
  const call = f.intervals.mock.calls[1]!;
  assert.equal(call.arguments[1], 60_000);
  (call.arguments[0] as () => void)();
}

for (const outcome of ["success", "start-failure", "write-failure", "readback-failure", "mismatch"] as const) {
  test(`standalone night vision owns closure and fresh state on ${outcome}`, async (context) => {
    const f = discoveryFixture(context);
    let mode = 1;
    let reads = 0;
    let written = false;
    const rows = () => ({ devices: [{ device_sn: "camera", device_model: "T8171", device_type: 88,
      category: "eufy_security", device_channel: 0, p2p_did: "fixture-peer", p2p_conn: "fixture-route",
      member: { admin_user_id: "fixture-account" }, params: [{ param_type: 1277, param_value: String(mode) }] }] });
    context.mock.method(MegaClient.prototype, "inventory", async () => {
      ++reads;
      if (written && outcome === "readback-failure") throw new Error("Offline readback failed");
      return rows();
    });
    context.mock.method(MegaClient.prototype, "dskKeys", async () => ({ camera: { key: "fixture-key", expiresAt: null } }));
    const stop = context.mock.method(f.provider, "stopStream", async () => undefined);
    context.mock.method(FirstPartyPpcsSession.prototype, "start", async () => {
      assert.equal(stop.mock.callCount(), 1);
      if (outcome === "start-failure") throw new Error("Offline start failed");
    });
    context.mock.method(FirstPartyPpcsSession.prototype, "writeNightVision", async (value: number) => {
      written = true;
      assert.equal(f.state.getCamera("camera").nightVisionMode, 1);
      if (outcome === "write-failure") throw new Error("Offline write failed");
      if (outcome !== "mismatch") mode = value;
    });
    const close = context.mock.method(FirstPartyPpcsSession.prototype, "close", () => undefined);
    const schedule = globalThis.setTimeout;
    context.mock.method(globalThis, "setTimeout", (callback: () => void, milliseconds?: number) =>
      schedule(callback, milliseconds === 2_000 ? 0 : milliseconds));
    try {
      await f.provider.start(f.events);
      assert.equal(f.state.getCamera("camera").nightVisionControlSupported, true);
      if (outcome === "success") assert.equal((await f.provider.setCameraNightVision("camera", 3)).nightVisionMode, 3);
      else await assert.rejects(f.provider.setCameraNightVision("camera", 3), /Offline|not confirmed/);
      assert.equal(close.mock.callCount(), 1);
      if (outcome === "mismatch") assert.equal(reads, 13);
      await assert.rejects(f.provider.setCameraNightVision("camera", 2), /not supported/);
      await assert.rejects(f.provider.setCameraNightVision("camera", 4), /integer from 0 through 3/);
    } finally { await f.provider.close(); }
  });
}

test("standalone night vision serializes writes and confirms all supported modes", async (context) => {
  const f = discoveryFixture(context);
  let mode = 1;
  const writes: number[] = [];
  context.mock.method(MegaClient.prototype, "inventory", async () => ({ devices: [{
    device_sn: "camera", device_model: "T8171", device_type: 88, category: "eufy_security",
    device_channel: 0, p2p_did: "fixture-peer", p2p_conn: "fixture-route",
    member: { admin_user_id: "fixture-account" }, params: [{ param_type: 1277, param_value: String(mode) }],
  }] }));
  context.mock.method(MegaClient.prototype, "dskKeys", async () => ({ camera: { key: "fixture-key", expiresAt: null } }));
  context.mock.method(FirstPartyPpcsSession.prototype, "start", async () => undefined);
  let finish!: () => void;
  const pending = new Promise<void>((resolve) => { finish = resolve; });
  context.mock.method(FirstPartyPpcsSession.prototype, "writeNightVision", async (value: number) => {
    writes.push(value);
    if (writes.length === 1) await pending;
    mode = value;
  });
  try {
    await f.provider.start(f.events);
    const first = f.provider.setCameraNightVision("camera", 0);
    const second = f.provider.setCameraNightVision("camera", 3);
    await settleDiscovery();
    assert.deepEqual(writes, [0]);
    finish();
    assert.equal((await first).nightVisionMode, 0);
    assert.equal((await second).nightVisionMode, 3);
    assert.equal((await f.provider.setCameraNightVision("camera", 1)).nightVisionMode, 1);
    assert.deepEqual(writes, [0, 3, 1]);
  } finally { finish(); await f.provider.close(); }
});

for (const childFirst of [false, true]) {
  test(`runtime discovery adds devices with complete routing, child first=${childFirst}`, async (context) => {
    const f = discoveryFixture(context);
    try {
      await f.provider.start(f.events);
      f.state.updateStream("camera", "streaming", 1);
      const child = { device_sn: "child", device_model: "T8171", device_type: 88,
        category: "eufy_security", parent_sn: "peer", device_channel: 1 };
      const peer = { device_sn: "peer", device_model: "T8030", device_type: 18,
        category: "eufy_security", p2p_did: "fixture-peer", p2p_conn: "fixture-route" };
      context.mock.method(MegaClient.prototype, "inventory", async () => ({ devices: [
        ...(childFirst ? [child, peer] : [peer, child]),
        { device_sn: "pir", device_model: "T8910", device_type: 10, category: "eufy_security",
          params: [{ param_type: 1605, param_value: "1789500000" }] },
        { device_sn: "unknown", device_model: "T9999", device_type: 999, category: "eufy_security" },
      ] }));
      const keys = context.mock.method(MegaClient.prototype, "dskKeys", async () => ({ peer: { key: "fixture-key", expiresAt: null } }));
      pollDiscovery(f);
      await settleDiscovery();
      assert.equal(f.state.getCamera("child").streamSupported, true);
      assert.equal(f.state.listSensors().length, 1);
      assert.equal(f.state.listStations().length, 1);
      assert.equal(f.state.listInventoryDiagnostics().length, 5);
      assert.equal(f.state.listCameraCapabilities().length, 5);
      assert.ok(f.state.listCameraCapabilities().some(({ serial }) => serial === "unknown"));
      assert.equal(f.state.hasCamera("unknown"), false);
      assert.equal(f.state.getCamera("camera").stream.state, "streaming");
      assert.deepEqual(f.observations.motion, []);
      assert.equal(f.push.mock.callCount(), 1);
      pollDiscovery(f);
      await settleDiscovery();
      assert.equal(f.state.listCameras().length, 2);
      assert.equal(keys.mock.callCount(), 1);
      assert.equal(f.state.listStations().length, 1);
    } finally { await f.provider.close(); }
  });
}

test("runtime discovery batches missing keys, throttles failures and restores readiness", async (context) => {
  const f = discoveryFixture(context);
  try {
    await f.provider.start(f.events);
    context.mock.method(MegaClient.prototype, "inventory", async () => ({ devices: [
      { device_sn: "peer", device_model: "T8030", device_type: 18, category: "eufy_security", p2p_did: "fixture-peer", p2p_conn: "fixture-route" },
      { device_sn: "child", device_model: "T8171", device_type: 88, category: "eufy_security", parent_sn: "peer", device_channel: 1 },
      { device_sn: "rtc", device_model: "T8N00", device_type: 300, category: "eufy_security", p2p_did: "fixture-rtc", p2p_conn: "fixture-route" },
    ] }));
    let recover = false;
    const keys = context.mock.method(MegaClient.prototype, "dskKeys", async (targets: readonly (string | {
      readonly serial: string;
      readonly category: "eufy_security" | "eufy_care";
    })[]) => {
      assert.deepEqual(targets, [{ serial: "peer", category: "eufy_security" }]);
      if (!recover) throw new Error("Fixture key failure");
      return { peer: { key: "fixture-key", expiresAt: null } };
    });
    const logs: string[] = [];
    context.mock.method(process.stderr, "write", (chunk: unknown) => { logs.push(String(chunk)); return true; });
    for (let index = 0; index < 16; ++index) { pollDiscovery(f); await settleDiscovery(); }
    assert.equal(keys.mock.callCount(), 16);
    assert.equal(logs.filter((line) => line.includes("inventory_dsk_unavailable")).length, 2);
    assert.equal(f.state.getCamera("child").streamSupported, false);
    assert.equal(f.state.listStations().find(({ serial }) => serial === "peer")?.cameraRouteReady, false);
    recover = true;
    pollDiscovery(f);
    await settleDiscovery();
    assert.equal(f.state.getCamera("child").streamSupported, true);
    assert.equal(f.state.listStations().find(({ serial }) => serial === "peer")?.cameraRouteReady, true);
    pollDiscovery(f);
    await settleDiscovery();
    assert.equal(keys.mock.callCount(), 17);
  } finally { await f.provider.close(); }
});

test("runtime discovery preserves state on failed, malformed and empty inventory", async (context) => {
  const f = discoveryFixture(context);
  try {
    await f.provider.start(f.events);
    const diagnostics = f.state.listInventoryDiagnostics();
    const manifests = f.state.listCameraCapabilities();
    const deviceManifests = f.state.listDeviceCapabilities();
    for (const response of [null, {}, { devices: [] }]) {
      context.mock.method(MegaClient.prototype, "inventory", async () => response as never);
      pollDiscovery(f);
      await settleDiscovery();
      assert.deepEqual(f.state.listInventoryDiagnostics(), diagnostics);
      assert.deepEqual(f.state.listCameraCapabilities(), manifests);
      assert.deepEqual(f.state.listDeviceCapabilities(), deviceManifests);
    }
    context.mock.method(MegaClient.prototype, "inventory", async () => { throw new Error("Fixture failure"); });
    pollDiscovery(f);
    await settleDiscovery();
    assert.equal(f.observations.publications, 1);
    context.mock.method(MegaClient.prototype, "inventory", async () => ({ devices: [
      { device_sn: "new", device_model: "T8171", device_type: 88, category: "eufy_security" },
    ] }));
    pollDiscovery(f);
    await settleDiscovery();
    assert.equal(f.state.listCameras().length, 2);
  } finally { await f.provider.close(); }
});

for (const stage of ["inventory", "keys"] as const) {
  for (const replacement of [false, true]) {
    test(`retired discovery ignores late ${stage}, replacement=${replacement}`, async (context) => {
      const f = discoveryFixture(context);
      try {
        await f.provider.start(f.events);
        let finish!: (value: never) => void;
        const pending = new Promise<never>((resolve) => { finish = resolve; });
        const rows = { devices: [{ device_sn: "late", device_model: "T8171", device_type: 88,
          category: "eufy_security", device_channel: 0, p2p_did: "fixture-peer", p2p_conn: "fixture-route" }] };
        context.mock.method(MegaClient.prototype, "inventory", async () => stage === "inventory" ? pending : rows);
        context.mock.method(MegaClient.prototype, "dskKeys", async () => pending);
        pollDiscovery(f);
        await settleDiscovery();
        const published = f.observations.publications;
        if (replacement) {
          context.mock.method(MegaClient.prototype, "inventory", async () => ({ devices: [] }));
          context.mock.method(MegaClient.prototype, "dskKeys", async () => ({}));
          await f.provider.start(f.events);
        } else await f.provider.close();
        finish((stage === "inventory" ? rows : { late: { key: "fixture-key", expiresAt: null } }) as never);
        await settleDiscovery();
        assert.equal(f.observations.publications, published);
        assert.equal(f.state.hasCamera("late"), false);
      } finally { await f.provider.close(); }
    });
  }
}

test("runtime timer polls coalesce and subsequent polls retry", async (context) => {
  const f = discoveryFixture(context);
  try {
    await f.provider.start(f.events);
    let finish!: (value: { devices: [] }) => void;
    const pending = new Promise<{ devices: [] }>((resolve) => { finish = resolve; });
    const inventory = context.mock.method(MegaClient.prototype, "inventory", async (_signal?: AbortSignal, _options?: { includeChargingDays?: boolean }) => pending);
    pollDiscovery(f);
    pollDiscovery(f);
    await settleDiscovery();
    assert.equal(inventory.mock.callCount(), 1);
    finish({ devices: [] });
    await settleDiscovery();
    pollDiscovery(f);
    await settleDiscovery();
    assert.equal(inventory.mock.callCount(), 2);
    assert.ok(inventory.mock.calls.every(call => call.arguments[1]?.includeChargingDays === true));
  } finally { await f.provider.close(); }
});

test("control readbacks share one fresh trailing refresh after a pending timer read", async (context) => {
  const f = discoveryFixture(context);
  const rows = (enabled: boolean) => ({ devices: ["camera", "second"].map((serial) => ({
    device_sn: serial, device_model: "T8171", device_type: 88, category: "eufy_security",
    device_channel: 0, p2p_did: "fixture-peer", p2p_conn: "fixture-route",
    member: { admin_user_id: "fixture-account" }, params: [{ param_type: 1035, param_value: enabled ? "0" : "1" }],
  })) });
  try {
    context.mock.method(MegaClient.prototype, "inventory", async () => rows(false));
    context.mock.method(MegaClient.prototype, "dskKeys", async () => ({
      camera: { key: "fixture-key", expiresAt: null }, second: { key: "fixture-key", expiresAt: null },
    }));
    context.mock.method(FirstPartyPpcsSession.prototype, "start", async () => undefined);
    const writes = context.mock.method(FirstPartyPpcsSession.prototype, "writeCameraEnabled", async () => undefined);
    await f.provider.start(f.events);
    let finish!: (value: ReturnType<typeof rows>) => void;
    const pending = new Promise<ReturnType<typeof rows>>((resolve) => { finish = resolve; });
    let reads = 0;
    const inventory = context.mock.method(MegaClient.prototype, "inventory", async (_signal?: AbortSignal, _options?: { includeChargingDays?: boolean }) =>
      ++reads === 1 ? pending : rows(true));
    pollDiscovery(f);
    const first = f.provider.setCameraEnabled("camera", true);
    const second = f.provider.setCameraEnabled("second", true);
    await settleDiscovery();
    assert.equal(writes.mock.callCount(), 2);
    assert.equal(inventory.mock.callCount(), 1);
    finish(rows(false));
    assert.equal((await first).enabled, true);
    assert.equal((await second).enabled, true);
    assert.equal(inventory.mock.callCount(), 2);
    assert.equal(inventory.mock.calls[0]?.arguments[1]?.includeChargingDays, true);
    assert.equal(inventory.mock.calls[1]?.arguments[1]?.includeChargingDays, false);
  } finally { await f.provider.close(); }
});

test("replacement startup gates old timer refresh until initial publication finishes", async (context) => {
  const f = discoveryFixture(context);
  try {
    await f.provider.start(f.events);
    let finish!: (value: { devices: [] }) => void;
    const pending = new Promise<{ devices: [] }>((resolve) => { finish = resolve; });
    const inventory = context.mock.method(MegaClient.prototype, "inventory", async () => pending);
    const start = f.provider.start(f.events);
    await settleDiscovery();
    pollDiscovery(f);
    await settleDiscovery();
    assert.equal(inventory.mock.callCount(), 1);
    assert.equal(f.observations.publications, 1);
    finish({ devices: [] });
    await start;
  } finally { await f.provider.close(); }
});

test("new PIR inventory establishes a motion baseline then publishes newer motion", async (context) => {
  const f = discoveryFixture(context);
  try {
    await f.provider.start(f.events);
    let timestamp = Math.floor(Date.now() / 1_000) - 2;
    context.mock.method(MegaClient.prototype, "inventory", async () => ({ devices: [{
      device_sn: "pir", device_model: "T8910", device_type: 10, category: "eufy_security",
      params: [{ param_type: 1605, param_value: String(timestamp) }],
    }] }));
    pollDiscovery(f);
    await settleDiscovery();
    assert.deepEqual(f.observations.motion, []);
    timestamp += 1;
    pollDiscovery(f);
    await settleDiscovery();
    assert.deepEqual(f.observations.motion, ["pir"]);
    pollDiscovery(f);
    await settleDiscovery();
    assert.deepEqual(f.observations.motion, ["pir"]);
  } finally { await f.provider.close(); }
});

test("runtime standalone discovery preserves camera-owned live reads", async (context) => {
  const f = discoveryFixture(context);
  try {
    await f.provider.start(f.events);
    const row = { device_sn: "direct", device_model: "T8171", device_type: 88, category: "eufy_security",
      device_channel: 0, p2p_did: "fixture-peer", p2p_conn: "fixture-route",
      member: { admin_user_id: "fixture-account" }, params: [{ param_type: 1101, param_value: "40" }] };
    context.mock.method(MegaClient.prototype, "inventory", async () => ({ devices: [row] }));
    context.mock.method(MegaClient.prototype, "dskKeys", async () => ({ direct: { key: "fixture-key", expiresAt: null } }));
    context.mock.method(FirstPartyPpcsSession.prototype, "start", async () => undefined);
    context.mock.method(FirstPartyPpcsSession.prototype, "readCameraInfo", async () => [{ param_type: 1101, param_value: "85" }]);
    pollDiscovery(f);
    await settleDiscovery();
    assert.equal(f.state.getCamera("direct").streamSupported, true);
    await f.provider.refreshCameraCapabilities("direct");
    const live = f.state.getCamera("direct").battery;
    pollDiscovery(f);
    await settleDiscovery();
    assert.deepEqual(f.state.getCamera("direct").battery, live);
    assert.equal(f.state.getCamera("direct").battery?.level, 85);
  } finally { await f.provider.close(); }
});

test("SoloCam motion reads do not enable a route without ready session keys", async (context) => {
  const f = discoveryFixture(context);
  context.mock.method(MegaClient.prototype, "inventory", async () => ({ devices: [{
    device_sn: "camera", device_model: "T8171", device_type: 88, category: "eufy_security",
    device_channel: 0, p2p_did: "fixture-peer", p2p_conn: "fixture-route",
    member: { admin_user_id: "fixture-account" }, params: [{ param_type: 6040, param_value: "1" }],
  }] }));
  const write = context.mock.method(FirstPartyPpcsSession.prototype, "writeMotionDetection", async () => undefined);
  try {
    await f.provider.start(f.events);
    assert.equal(f.state.getCamera("camera").motionDetectionEnabled, true);
    assert.equal(f.state.getCamera("camera").motionDetectionControlSupported, false);
    await assert.rejects(f.provider.setCameraMotionDetection("camera", false), /unavailable/);
    assert.equal(write.mock.callCount(), 0);
  } finally { await f.provider.close(); }
});

for (const childFirst of [false, true]) {
  test(`existing camera moves to HomeBase and back without restarting, child first=${childFirst}`, async (context) => {
    const f = discoveryFixture(context);
    const direct = { device_sn: "camera", device_name: "Direct camera", device_model: "T8171", device_type: 88,
      category: "eufy_security", parent_sn: "camera", device_channel: 0, p2p_did: "direct-peer", p2p_conn: "direct-route",
      member: { admin_user_id: "fixture-account" }, params: [{ param_type: 1277, param_value: "1" }] };
    context.mock.method(MegaClient.prototype, "inventory", async () => ({ devices: [direct] }));
    context.mock.method(MegaClient.prototype, "dskKeys", async () => ({ camera: { key: "direct-key", expiresAt: null }, peer: { key: "station-key", expiresAt: null } }));
    const starts = context.mock.method(FirstPartyPpcsSession.prototype, "start", async () => undefined);
    const closes = context.mock.method(FirstPartyPpcsSession.prototype, "close");
    context.mock.method(FirstPartyPpcsSession.prototype, "readCameraInfo", async () => [{ param_type: 1277, param_value: "3" }]);
    f.events.streamStopped = (serial) => f.state.updateStream(serial, "idle", 0);
    try {
      await f.provider.start(f.events);
      await f.provider.refreshCameraCapabilities("camera");
      assert.equal(f.state.getCamera("camera").nightVisionMode, 3);
      assert.equal(f.state.getCamera("camera").storedRecordingsSupported, true);
      assert.equal(f.state.getCamera("camera").liveAudioSupported, true);
      await f.provider.startStream("camera");
      f.state.updateStream("camera", "streaming", 1);
      const closeCount = closes.mock.callCount();
      context.mock.method(MegaClient.prototype, "inventory", async () => ({ devices: [{ ...direct, device_name: "Renamed direct" }] }));
      pollDiscovery(f); await settleDiscovery();
      assert.equal(f.state.getCamera("camera").name, "Renamed direct");
      assert.equal(f.state.getCamera("camera").stream.viewers, 1);
      assert.equal(f.state.getCamera("camera").nightVisionMode, 3);
      assert.equal(closes.mock.callCount(), closeCount);
      const peer = { device_sn: "peer", device_model: "T8030", device_type: 18, category: "eufy_security",
        p2p_did: "station-peer", p2p_conn: "station-route", member: { admin_user_id: "fixture-account" } };
      const child = { ...direct, device_name: "Attached camera", parent_sn: "peer", device_channel: 2,
        p2p_did: "", p2p_conn: "", params: [{ param_type: 1277, param_value: "0" }] };
      context.mock.method(MegaClient.prototype, "inventory", async () => ({ devices: childFirst ? [child, peer] : [peer, child] }));
      pollDiscovery(f); await settleDiscovery();
      const attached = f.state.getCamera("camera");
      assert.equal(attached.name, "Attached camera"); assert.equal(attached.stationSerial, "peer");
      assert.equal(attached.streamSupported, true); assert.equal(attached.storedRecordingsSupported, false);
      assert.equal(attached.liveAudioSupported, true);
      assert.equal(attached.audioRecordingControlSupported, false); assert.equal(attached.streamingQualityControlSupported, false);
      assert.equal(attached.nightVisionMode, 0);
      assert.equal(attached.stream.viewers, 0); assert.equal(attached.stream.state, "idle");
      assert.equal(closes.mock.callCount(), closeCount + 1);
      const startCount = starts.mock.callCount();
      context.mock.method(MegaClient.prototype, "inventory", async () => ({ devices: [{ ...direct, device_name: "Renamed direct" }, peer] }));
      pollDiscovery(f); await settleDiscovery();
      const restored = f.state.getCamera("camera");
      assert.equal(restored.name, "Renamed direct"); assert.equal(restored.stationSerial, "camera");
      assert.equal(restored.streamSupported, true); assert.equal(restored.storedRecordingsSupported, true);
      assert.equal(restored.liveAudioSupported, true);
      assert.equal(restored.nightVisionMode, 1);
      assert.equal(starts.mock.callCount(), startCount);
      assert.equal(f.push.mock.callCount(), 1); assert.equal(f.connections.filter(({ state }) => state === "connected").length, 1);
    } finally { await f.provider.close(); }
  });
}

test("binding changes retire owned recording sessions and reject late old-route results", async (context) => {
  const f = discoveryFixture(context);
  const direct = { device_sn: "camera", device_model: "T8171", device_type: 88, category: "eufy_security",
    parent_sn: "camera", device_channel: 0, p2p_did: "direct-peer", p2p_conn: "direct-route",
    member: { admin_user_id: "fixture-account" } };
  context.mock.method(MegaClient.prototype, "inventory", async () => ({ devices: [direct] }));
  context.mock.method(MegaClient.prototype, "dskKeys", async () => ({ camera: { key: "direct-key", expiresAt: null }, peer: { key: "station-key", expiresAt: null } }));
  context.mock.method(FirstPartyPpcsSession.prototype, "start", async () => undefined);
  const closes = context.mock.method(FirstPartyPpcsSession.prototype, "close");
  let finish!: (records: readonly never[]) => void;
  const pending = new Promise<readonly never[]>((resolve) => { finish = resolve; });
  context.mock.method(FirstPartyPpcsSession.prototype, "listStoredRecordings", () => pending);
  try {
    await f.provider.start(f.events);
    const listing = f.provider.listStoredRecordings("camera", "2026-10-09");
    const rejected = assert.rejects(listing, /connection changed/);
    await settleDiscovery();
    const closeCount = closes.mock.callCount();
    const peer = { device_sn: "peer", device_model: "T8030", device_type: 18, category: "eufy_security",
      p2p_did: "station-peer", p2p_conn: "station-route", member: { admin_user_id: "fixture-account" } };
    context.mock.method(MegaClient.prototype, "inventory", async () => ({ devices: [{ ...direct, parent_sn: "peer", device_channel: 1 }, peer] }));
    pollDiscovery(f); await settleDiscovery();
    assert.equal(closes.mock.callCount(), closeCount + 1);
    finish([]); await rejected;
    assert.equal(f.state.getCamera("camera").storedRecordingsSupported, true);
  } finally { finish([]); await f.provider.close(); }
});


test("HomeBase recording ownership prevents sibling live and pan sessions until retrieval releases", async (context) => {
  const f = discoveryFixture(context);
  const peer = { device_sn: "peer", device_model: "T8030", device_type: 18, category: "eufy_security",
    p2p_did: "station-peer", p2p_conn: "station-route", member: { admin_user_id: "fixture-account" } };
  const child = { device_sn: "camera", device_model: "T8171", device_type: 88, category: "eufy_security",
    parent_sn: "peer", device_channel: 1, member: { admin_user_id: "fixture-account" } };
  context.mock.method(MegaClient.prototype, "inventory", async () => ({ devices: [peer, child,
    { ...child, device_sn: "sibling", device_model: "T8214", device_type: 94, device_channel: 2 },
    { ...child, device_sn: "pan-sibling", device_model: "T817L", device_type: 10031, device_channel: 3 }] }));
  context.mock.method(MegaClient.prototype, "dskKeys", async () => ({ peer: { key: "station-key", expiresAt: null } }));
  const starts = context.mock.method(FirstPartyPpcsSession.prototype, "start", async () => undefined);
  let finish!: (records: readonly never[]) => void;
  const pending = new Promise<readonly never[]>((resolve) => { finish = resolve; });
  context.mock.method(FirstPartyPpcsSession.prototype, "listStoredRecordings", () => pending);
  try {
    await f.provider.start(f.events);
    const listing = f.provider.listStoredRecordings("camera", "2026-10-09");
    await settleDiscovery();
    assert.equal(starts.mock.callCount(), 1);
    await assert.rejects(f.provider.startStream("sibling"), /recording retrieval/);
    await assert.rejects(f.provider.getCameraPresetPositions("pan-sibling"), /recording retrieval/);
    assert.equal(starts.mock.callCount(), 1);
    finish([]); await listing;
    await assert.doesNotReject(f.provider.startStream("sibling"));
    assert.equal(starts.mock.callCount(), 2);
  } finally { finish([]); await f.provider.close(); }
});


for (const scenario of ["shared", "retry", "exhausted", "cancel", "other-error", "other-model"] as const) {
  test(`media startup ${scenario} preserves one owner and bounded lookup attempts`, async context => {
    const f = fixture(context);
    context.mock.method(MegaClient.prototype, "inventory", async () => ({ devices: [{
      device_sn: "camera", device_model: scenario === "other-model" ? "T8171" : "T8170",
      device_type: scenario === "other-model" ? 88 : 48, category: "eufy_security", device_channel: 0,
      p2p_did: "synthetic-peer", p2p_conn: "synthetic-route", member: { admin_user_id: "synthetic-owner" },
    }] }));
    context.mock.method(MegaClient.prototype, "dskKeys", async () => ({ camera: { key: "synthetic-key", expiresAt: null } }));
    context.mock.method(MegaPushReceiver.prototype, "start", async () => { throw new Error("Offline push fixture"); });
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    let attempts = 0, publications = 0;
    f.events.streamStarted = () => { publications++; };
    context.mock.method(FirstPartyPpcsSession.prototype, "start", async () => {
      attempts++;
      if (scenario === "shared" || scenario === "cancel") await pending;
      if (scenario === "other-error") throw new Error("Unrelated media failure");
      if (scenario === "exhausted" || scenario === "other-model" || scenario === "retry" && attempts === 1) {
        throw new PpcsLookupTimeoutError();
      }
    });
    context.mock.method(FirstPartyPpcsSession.prototype, "close", () => undefined);
    try {
      await f.provider.start(f.events);
      if (scenario === "shared") {
        const first = f.provider.startStream("camera"), second = f.provider.startStream("camera");
        await settleDiscovery();
        assert.equal(attempts, 1);
        release();
        await Promise.all([first, second]);
        assert.equal(publications, 1);
      } else if (scenario === "cancel") {
        const failed = assert.rejects(f.provider.startStream("camera"), /cancelled/);
        await settleDiscovery();
        await f.provider.stopStream("camera");
        release();
        await failed;
        assert.equal(attempts, 1);
        assert.equal(publications, 0);
      } else if (scenario === "retry") {
        await f.provider.startStream("camera");
        assert.equal(attempts, 2);
        assert.equal(publications, 1);
      } else {
        await assert.rejects(f.provider.startStream("camera"));
        assert.equal(attempts, scenario === "exhausted" ? 4 : 1);
        assert.equal(publications, 0);
      }
    } finally {
      release();
      await f.provider.close();
    }
  });
}


for (const scenario of ["separate-owners", "wrong-id", "duplicate-id"] as const) {
  test(`cipher cache ${scenario} keeps keys bound to the requested peer`, async context => {
    const f = fixture(context);
    context.mock.method(MegaClient.prototype, "inventory", async () => ({ devices: ["first", "second"].map(serial => ({
      device_sn: serial, device_model: "T8170", device_type: 48, category: "eufy_security", device_channel: 0,
      cipher_id: 197, p2p_did: "synthetic-peer", p2p_conn: "synthetic-route", member: { admin_user_id: serial + "-owner" },
    })) }));
    context.mock.method(MegaClient.prototype, "dskKeys", async () => ({ first: { key: "synthetic", expiresAt: null }, second: { key: "synthetic", expiresAt: null } }));
    context.mock.method(MegaPushReceiver.prototype, "start", async () => { throw new Error("Offline push fixture"); });
    const requests: string[] = [], installed: string[] = [];
    context.mock.method(MegaClient.prototype, "getCiphers", async (ids: readonly number[], owner: string, station: string) => {
      assert.deepEqual(ids, [197]);
      assert.equal(owner, station + "-owner");
      requests.push(station);
      const row = { cipher_id: scenario === "wrong-id" ? 198 : 197, ecc_private_key: station + "-key" };
      return scenario === "duplicate-id" ? [row, row] : [row];
    });
    context.mock.method(PpcsVideoFrameDecoder.prototype, "setEccPrivateKey", (key: string) => { installed.push(key); });
    context.mock.method(FirstPartyPpcsSession.prototype, "start", async () => undefined);
    context.mock.method(FirstPartyPpcsSession.prototype, "close", () => undefined);
    try {
      await f.provider.start(f.events);
      await f.provider.startStream("first");
      await f.provider.startStream("second");
      await f.provider.startStream("first");
      assert.deepEqual(requests, scenario === "separate-owners" ? ["first", "second"] : ["first", "second", "first"]);
      assert.deepEqual(installed, scenario === "separate-owners" ? ["first-key", "second-key", "first-key"] : []);
    } finally { await f.provider.close(); }
  });
}


for (const milliseconds of [false, true]) test(`motion cloud clock consumes stale, rollback and future values, milliseconds=${milliseconds}`, async context => {
  let now = 1_800_000_000_000;
  context.mock.method(Date, "now", () => now);
  const f = discoveryFixture(context);
  let timestamp = now - 1_000, channel = 3, missing = false, duplicate = false;
  context.mock.method(MegaClient.prototype, "inventory", async () => ({ devices: [{
    device_sn: "pir", device_model: "T8910", device_type: 10, device_channel: channel, parent_sn: "peer", category: "eufy_security",
    params: missing ? [] : [{ param_type: 1605, param_value: String(milliseconds ? timestamp : timestamp / 1_000) },
      ...(duplicate ? [{ param_type: "1605", param_value: String(milliseconds ? timestamp + 500 : timestamp / 1_000 + 0.5) }] : [])],
  }] }));
  const poll = async (): Promise<void> => {
    const timer = f.intervals.mock.calls.at(-1)!;
    assert.equal(timer.arguments[1], 60_000);
    (timer.arguments[0] as () => void)();
    await settleDiscovery();
  };
  try {
    await f.provider.start(f.events);
    await poll(); assert.deepEqual(f.observations.motion, []);
    const initialSeen = f.state.listSensors()[0]!.lastSeen;
    timestamp = now; duplicate = true; await poll(); assert.deepEqual(f.observations.motion, []);
    assert.equal(f.state.listSensors()[0]!.lastSeen, initialSeen);
    duplicate = false; await poll(); assert.deepEqual(f.observations.motion, ["pir"]);
    now += 180_000; timestamp = now - 90_000; await poll(); assert.equal(f.observations.motion.length, 1);
    timestamp = now + 10_000; await poll(); const seen = f.state.listSensors()[0]!.lastSeen;
    now += 10_000; await poll(); assert.equal(f.observations.motion.length, 1);
    assert.equal(f.state.listSensors()[0]!.lastSeen, seen);
    timestamp = now + 1_000; await poll(); assert.equal(f.observations.motion.length, 2);
    const latest = timestamp; timestamp = now - 1_000; await poll(); timestamp = latest; await poll();
    assert.equal(f.observations.motion.length, 2);
    missing = true; await poll(); missing = false; await poll(); assert.equal(f.observations.motion.length, 2);
    channel = 4; timestamp += 1_000; await poll(); assert.equal(f.observations.motion.length, 2);
    timestamp += 1_000; now += 1_000; await poll(); assert.equal(f.observations.motion.length, 3);
    await f.provider.start(f.events); await poll(); assert.equal(f.observations.motion.length, 3);
  } finally { await f.provider.close(); }
});

for (const expired of [false, true]) test(`a ${expired ? "stale" : "recent"} normalized push cannot incorrectly replay or suppress cloud motion`, async context => {
  let now = 1_800_000_000_000;
  context.mock.method(Date, "now", () => now);
  const f = discoveryFixture(context);
  let timestamp = now - 1_000;
  context.mock.method(MegaClient.prototype, "inventory", async () => ({ devices: [{
    device_sn: "pir", device_model: "T8910", device_type: 10, parent_sn: "peer", category: "eufy_security",
    params: [{ param_type: 1605, param_value: String(timestamp) }],
  }] }));
  let deliver!: (event: MegaPushEvent) => void;
  context.mock.method(MegaPushReceiver.prototype, "start", async function(this: MegaPushReceiver) {
    deliver = Reflect.get(this, "onEvent") as (event: MegaPushEvent) => void;
  });
  try {
    await f.provider.start(f.events);
    const event = parsePushEvent({ device_sn: "pir", station_sn: "peer", a: 14 }); assert.ok(event);
    deliver(event); assert.equal(f.observations.motion.length, 1);
    if (expired) now += 61_000;
    timestamp = now; pollDiscovery(f); await settleDiscovery();
    assert.equal(f.observations.motion.length, expired ? 2 : 1);
    pollDiscovery(f); await settleDiscovery(); assert.equal(f.observations.motion.length, expired ? 2 : 1);
  } finally { await f.provider.close(); }
});


test("a push arriving during peer discovery remains pending for its later cloud confirmation", async context => {
  const now = 1_800_000_000_000;
  context.mock.method(Date, "now", () => now);
  const f = discoveryFixture(context);
  let timestamp = now - 1_000, peerPresent = false;
  context.mock.method(MegaClient.prototype, "inventory", async () => ({ devices: [
    { device_sn: "pir", device_model: "T8910", device_type: 10, parent_sn: "peer", category: "eufy_security",
      params: [{ param_type: 1605, param_value: String(timestamp) }] },
    ...(peerPresent ? [{ device_sn: "peer", device_model: "T8030", device_type: 18,
      category: "eufy_security", p2p_did: "fixture-peer", p2p_conn: "fixture-route" }] : []),
  ] }));
  let deliver!: (event: MegaPushEvent) => void;
  context.mock.method(MegaPushReceiver.prototype, "start", async function(this: MegaPushReceiver) {
    deliver = Reflect.get(this, "onEvent") as (event: MegaPushEvent) => void;
  });
  context.mock.method(MegaClient.prototype, "dskKeys", async () => {
    const event = parsePushEvent({ device_sn: "pir", station_sn: "peer", a: 14 }); assert.ok(event);
    deliver(event);
    return { peer: { key: "fixture-key", expiresAt: null } };
  });
  try {
    await f.provider.start(f.events);
    timestamp = now; peerPresent = true; pollDiscovery(f); await settleDiscovery();
    assert.equal(f.observations.motion.length, 1);
    timestamp = now + 1_000; pollDiscovery(f); await settleDiscovery();
    assert.equal(f.observations.motion.length, 1);
  } finally { await f.provider.close(); }
});


for (const validContact of [false, true]) test(`future motion cannot become lastSeen, independent contact valid=${validContact}`, async context => {
  const now = 1_800_000_000_000;
  context.mock.method(Date, "now", () => now);
  const f = discoveryFixture(context);
  context.mock.method(MegaClient.prototype, "inventory", async () => ({ devices: [{
    device_sn: "pir", device_model: "T8910", device_type: 10, category: "eufy_security",
    params: [{ param_type: 1605, param_value: String(now + 10_000) },
      { param_type: 1551, param_value: validContact ? String(now / 1_000 - 5) : "invalid" }],
  }] }));
  try {
    await f.provider.start(f.events);
    assert.equal(f.state.listSensors()[0]!.lastSeen, validContact ? new Date(now - 5_000).toISOString() : null);
    pollDiscovery(f); await settleDiscovery();
    assert.deepEqual(f.observations.motion, []);
    assert.equal(f.state.listSensors()[0]!.lastSeen, validContact ? new Date(now - 5_000).toISOString() : null);
  } finally { await f.provider.close(); }
});


/** Read the most recently installed inventory poll without advancing transport timers. */
function latestInventoryPoll(f: ReturnType<typeof discoveryFixture>): () => void {
  const timer = f.intervals.mock.calls.at(-1)!;
  assert.equal(timer.arguments[1], 60_000);
  return timer.arguments[0] as () => void;
}

test("a partial standalone T8224 row refreshes the published battery without changing identity", async context => {
  const f = discoveryFixture(context);
  let reads = 0;
  context.mock.method(MegaClient.prototype, "inventory", async () => ({
    devices: [++reads === 1
      ? { device_sn: "bell", device_model: "T8224", device_type: 96, category: "eufy_security",
        parent_sn: "bell", device_channel: 0, params: [{ param_type: 1101, param_value: 55 }] }
      : { device_sn: "bell", params: [{ param_type: 1101, param_value: 46 }] }],
  }));
  try {
    await f.provider.start(f.events);
    assert.equal(f.state.getCamera("bell").battery?.level, 55);
    latestInventoryPoll(f)(); await settleDiscovery();
    assert.equal(f.state.getCamera("bell").battery?.level, 46);
    assert.equal(f.state.getCamera("bell").model, "T8224");
  } finally { await f.provider.close(); f.state.close(); }
});

test("matching partial standalone T8224 guest rows retain previously reported battery fields", async context => {
  const f = discoveryFixture(context);
  const member = { admin_user_id: "fixture-owner", member_user_id: "fixture-guest", member_type: 2 };
  const full = { device_sn: "bell", device_model: "T8224", device_type: 96, category: "eufy_security",
    parent_sn: "bell", device_channel: 0, member,
    params: [{ param_type: 1101, param_value: 55 }, { param_type: 1198, param_value: 99 }] };
  const matching = { device_sn: "bell", member,
    params: [{ param_type: 1138, param_value: 24 }] };
  const mismatched = { device_sn: "bell", member: { ...member, member_type: 1 },
    params: [{ param_type: 1101, param_value: 12 }, { param_type: 2111, param_value: 1 }] };
  let polls = 0;
  context.mock.method(MegaClient.prototype, "inventory", async () => ({
    devices: [[full, matching, mismatched][polls++]!],
  }));
  try {
    await f.provider.start(f.events);
    latestInventoryPoll(f)(); await settleDiscovery();
    const battery = f.state.getCamera("bell").battery;
    assert.deepEqual(battery?.supported, ["level", "health", "temperature"]);
    assert.equal(battery?.level, 55);
    assert.equal(battery?.health, 99);
    assert.equal(battery?.temperature, 24);
    latestInventoryPoll(f)(); await settleDiscovery();
    assert.deepEqual(f.state.getCamera("bell").battery, battery);
  } finally { await f.provider.close(); f.state.close(); }
});


test("periodic session rejection uses one-shot recovery and retires old poll callbacks", async context => {
  const f = discoveryFixture(context);
  const modes: (boolean | undefined)[] = [];
  context.mock.method(MegaClient.prototype, "connect", async (_code?: string, _answer?: string, force?: boolean) => {
    modes.push(force); return { state: "authenticated" as const };
  });
  let reads = 0;
  const inventory = context.mock.method(MegaClient.prototype, "inventory", async () => {
    if ([2, 3].includes(++reads)) throw new Error("Mega request failed (HTTP 401)");
    return { devices: [] };
  });
  try {
    await f.provider.start(f.events);
    const oldPoll = latestInventoryPoll(f);
    oldPoll(); await settleDiscovery();
    assert.deepEqual(modes, [undefined, true]);
    assert.equal(inventory.mock.callCount(), 4);
    assert.equal(f.connections.at(-1)?.state, "connected");
    oldPoll(); await settleDiscovery();
    assert.equal(inventory.mock.callCount(), 4);
    latestInventoryPoll(f)(); await settleDiscovery();
    assert.equal(inventory.mock.callCount(), 5);
    assert.deepEqual(modes, [undefined, true]);
  } finally { await f.provider.close(); f.state.close(); }
});

for (const challenge of ["verification", "captcha"] as const) {
  test(`periodic recovery exposes ${challenge} once and resumes after user submission`, async context => {
    const f = discoveryFixture(context);
    let logins = 0, reads = 0;
    const connect = context.mock.method(MegaClient.prototype, "connect", async () => {
      if (++logins !== 2) return { state: "authenticated" as const };
      return challenge === "verification" ? { state: "verification-required" as const }
        : { state: "captcha-required" as const, captcha: { id: "fixture", image: "AA==" } };
    });
    const inventory = context.mock.method(MegaClient.prototype, "inventory", async () => {
      if ([2, 3].includes(++reads)) throw new Error("Mega request failed (HTTP 401)");
      return { devices: [] };
    });
    try {
      await f.provider.start(f.events);
      const oldPoll = latestInventoryPoll(f);
      oldPoll(); await settleDiscovery();
      assert.equal(f.connections.at(-1)?.state, "authentication-required");
      assert.equal(f.provider.isVerificationRequired(), challenge === "verification");
      assert.equal(!!f.provider.getCaptchaChallenge(), challenge === "captcha");
      for (let i = 0; i < 3; ++i) oldPoll();
      await settleDiscovery();
      assert.equal(connect.mock.callCount(), 2);
      assert.equal(inventory.mock.callCount(), 3);
      if (challenge === "verification") await f.provider.submitVerification("123456");
      else await f.provider.submitCaptcha("fixture-answer");
      assert.equal(f.connections.at(-1)?.state, "connected");
      latestInventoryPoll(f)(); await settleDiscovery();
      assert.equal(inventory.mock.callCount(), 5);
      assert.equal(connect.mock.callCount(), 3);
    } finally { await f.provider.close(); f.state.close(); }
  });
}

test("concurrent rejected inventory polls cannot create multiple login recoveries", async context => {
  const f = discoveryFixture(context);
  let rejectRead!: (error: Error) => void;
  const pending = new Promise<{ devices: [] }>((_resolve, reject) => { rejectRead = reject; });
  let reads = 0;
  const inventory = context.mock.method(MegaClient.prototype, "inventory", async () => {
    if (++reads === 2) return pending;
    if (reads === 3) throw new Error("Mega request failed (HTTP 401)");
    return { devices: [] };
  });
  const connect = context.mock.method(MegaClient.prototype, "connect", async () => ({ state: "authenticated" as const }));
  try {
    await f.provider.start(f.events);
    const poll = latestInventoryPoll(f);
    poll(); poll(); await settleDiscovery();
    assert.equal(inventory.mock.callCount(), 2);
    rejectRead(new Error("Mega request failed (HTTP 401)")); await settleDiscovery();
    assert.equal(connect.mock.callCount(), 2);
    assert.equal(inventory.mock.callCount(), 4);
  } finally { await f.provider.close(); f.state.close(); }
});

for (const failure of ["HTTP 403", "HTTP 503", "transport"]) {
  test(`periodic ${failure} failure retains the session without a password attempt`, async context => {
    const f = discoveryFixture(context);
    let reads = 0;
    context.mock.method(MegaClient.prototype, "inventory", async () => {
      if (++reads === 2) throw new Error(`Mega request failed (${failure})`);
      return { devices: [] };
    });
    const connect = context.mock.method(MegaClient.prototype, "connect", async () => ({ state: "authenticated" as const }));
    try {
      await f.provider.start(f.events);
      const poll = latestInventoryPoll(f);
      poll(); await settleDiscovery(); poll(); await settleDiscovery();
      assert.equal(connect.mock.callCount(), 1);
      assert.equal(reads, 3);
    } finally { await f.provider.close(); f.state.close(); }
  });
}

test("an old generation's rejected read cannot replace a newer successful startup", async context => {
  const f = discoveryFixture(context);
  let rejectRead!: (error: Error) => void;
  const pending = new Promise<{ devices: [] }>((_resolve, reject) => { rejectRead = reject; });
  let reads = 0;
  context.mock.method(MegaClient.prototype, "inventory", async () => ++reads === 2 ? pending : { devices: [] });
  const modes: (boolean | undefined)[] = [];
  context.mock.method(MegaClient.prototype, "connect", async (_code?: string, _answer?: string, force?: boolean) => {
    modes.push(force); return { state: "authenticated" as const };
  });
  try {
    await f.provider.start(f.events);
    latestInventoryPoll(f)(); await settleDiscovery();
    await f.provider.close();
    await f.provider.start(f.events);
    rejectRead(new Error("Mega request failed (HTTP 401)")); await settleDiscovery();
    assert.deepEqual(modes, [undefined, undefined]);
    assert.equal(reads, 3);
    assert.equal(f.connections.at(-1)?.state, "connected");
  } finally { await f.provider.close(); f.state.close(); }
});

test("a refused automatic sign-in recovery is visible and does not loop", async context => {
  const f = discoveryFixture(context);
  let reads = 0, logins = 0;
  context.mock.method(MegaClient.prototype, "inventory", async () => {
    if (++reads > 1) throw new Error("Mega request failed (HTTP 401)");
    return { devices: [] };
  });
  context.mock.method(MegaClient.prototype, "connect", async () => {
    if (++logins > 1) throw new Error("Mega request failed (10019: attempt limit) operation=login");
    return { state: "authenticated" as const };
  });
  try {
    await f.provider.start(f.events);
    const poll = latestInventoryPoll(f);
    poll(); await settleDiscovery();
    assert.equal(f.connections.at(-1)?.state, "error");
    poll(); poll(); await settleDiscovery();
    assert.equal(logins, 2);
    assert.equal(reads, 3);
  } finally { await f.provider.close(); f.state.close(); }
});

test("a restored verification asks for a new code with one forced sign-in and spaces repeats", async context => {
  const f = discoveryFixture(context);
  const nativeNow = performance.now.bind(performance);
  let offset = 0;
  context.mock.method(performance, "now", () => nativeNow() + offset);
  const calls: unknown[][] = [];
  context.mock.method(MegaClient.prototype, "connect", async (...args: unknown[]) => {
    calls.push(args);
    return { state: "verification-required" as const };
  });
  const inventory = context.mock.method(MegaClient.prototype, "inventory");
  const cooldown = (seconds: number) => (error: unknown) => error instanceof VerificationCodeCooldownError && error.retryAfterSeconds === seconds;
  try {
    await f.provider.start(f.events);
    assert.equal(f.provider.isVerificationRequired(), true);
    assert.equal(f.provider.verificationCodeRequestDelaySeconds(), 0, "a restored verification's email time is unknown, so it may be replaced at once");
    await f.provider.requestVerificationCode();
    assert.deepEqual(calls, [[undefined], [undefined, undefined, true]]);
    assert.equal(f.provider.isVerificationRequired(), true);
    assert.equal(f.provider.getCaptchaChallenge(), null);
    assert.equal(f.connections.at(-1)?.state, "authentication-required");
    assert.equal(f.provider.verificationCodeRequestDelaySeconds(), 60);
    await assert.rejects(f.provider.requestVerificationCode(), cooldown(60));
    offset = 59_000;
    assert.equal(f.provider.verificationCodeRequestDelaySeconds(), 1);
    await assert.rejects(f.provider.requestVerificationCode(), cooldown(1));
    assert.equal(calls.length, 2);
    offset = 60_001;
    assert.equal(f.provider.verificationCodeRequestDelaySeconds(), 0);
    await f.provider.requestVerificationCode();
    assert.deepEqual(calls.at(-1), [undefined, undefined, true]);
    assert.equal(inventory.mock.callCount(), 0);
  } finally { await f.provider.close(); f.state.close(); }
});

test("the new code countdown runs from the last code email, which the spacing also enforces", async context => {
  const f = discoveryFixture(context);
  let age: number | null = 20_000;
  context.mock.method(MegaClient.prototype, "verificationEmailAgeMilliseconds", () => age);
  const calls: unknown[][] = [];
  context.mock.method(MegaClient.prototype, "connect", async (...args: unknown[]) => {
    calls.push(args);
    if (args[2] === true) age = 0;
    return { state: "verification-required" as const };
  });
  try {
    await f.provider.start(f.events);
    assert.equal(f.provider.verificationCodeRequestDelaySeconds(), 40, "the email sent by the start-up sign-in counts");
    await assert.rejects(f.provider.requestVerificationCode(),
      (error: unknown) => error instanceof VerificationCodeCooldownError && error.retryAfterSeconds === 40);
    assert.equal(calls.length, 1, "the spacing refuses before signing in");
    age = 59_500;
    assert.equal(f.provider.verificationCodeRequestDelaySeconds(), 1);
    age = 60_000;
    assert.equal(f.provider.verificationCodeRequestDelaySeconds(), 0);
    await f.provider.requestVerificationCode();
    assert.deepEqual(calls.at(-1), [undefined, undefined, true]);
    assert.equal(f.provider.verificationCodeRequestDelaySeconds(), 60, "and so does the replacement email");
  } finally { await f.provider.close(); f.state.close(); }
});

for (const refusal of ["error", "challenge"] as const) {
  test(`a refused code (${refusal}) keeps the prompt and a new code completes sign-in`, async context => {
    const f = discoveryFixture(context);
    const calls: unknown[][] = [];
    context.mock.method(MegaClient.prototype, "connect", async (...args: unknown[]) => {
      calls.push(args);
      if (args[0] === "111111" && refusal === "error") throw new Error("Mega request failed (26006: Failed to login.) operation=login");
      return args[0] === "222222" ? { state: "authenticated" as const } : { state: "verification-required" as const };
    });
    try {
      await f.provider.start(f.events);
      await assert.rejects(f.provider.submitVerification("111111"), refusal === "error" ? /26006/ : /did not accept/);
      assert.equal(f.provider.isVerificationRequired(), true);
      await f.provider.requestVerificationCode();
      await f.provider.submitVerification("222222");
      assert.deepEqual(calls, [[undefined], ["111111"], [undefined, undefined, true], ["222222"]]);
      assert.equal(f.provider.isVerificationRequired(), false);
      assert.equal(f.connections.at(-1)?.state, "connected");
    } finally { await f.provider.close(); f.state.close(); }
  });
}

test("a code Eufy reports as invalid or expired reads as a plain refusal and keeps the prompt", async context => {
  const f = discoveryFixture(context);
  const invalid = new Error("Mega request failed (26051: fixture) operation=login");
  context.mock.method(MegaClient.prototype, "connect", async (...args: unknown[]) => {
    if (args[0] === "111111") throw invalid;
    return { state: "verification-required" as const };
  });
  context.mock.method(MegaClient.prototype, "isVerificationCodeRefusedError", (error: unknown) => error === invalid);
  try {
    await f.provider.start(f.events);
    await assert.rejects(f.provider.submitVerification("111111"),
      (error: unknown) => error instanceof Error && error.message === "Eufy did not accept the verification code");
    assert.equal(f.provider.isVerificationRequired(), true);
    assert.equal(f.connections.at(-1)?.state, "authentication-required");
  } finally { await f.provider.close(); f.state.close(); }
});

for (const state of ["authenticated", "captcha-required"] as const) {
  test(`a new code is refused without sign-in when ${state === "authenticated" ? "already signed in" : "a CAPTCHA is waiting"}`, async context => {
    const f = discoveryFixture(context);
    const connect = context.mock.method(MegaClient.prototype, "connect", async () => state === "authenticated"
      ? { state } : { state, captcha: { id: "fixture", image: "AA==" } });
    try {
      await assert.rejects(f.provider.requestVerificationCode(), /No Eufy verification is waiting/);
      await f.provider.start(f.events);
      await assert.rejects(f.provider.requestVerificationCode(), /No Eufy verification is waiting/);
      assert.equal(connect.mock.callCount(), 1);
    } finally { await f.provider.close(); f.state.close(); }
  });
}

test("a login attempt limit on a new code request retires the prompt without another sign-in", async context => {
  const f = discoveryFixture(context);
  const rejection = new Error(attemptLimitMessage);
  let calls = 0;
  const connect = context.mock.method(MegaClient.prototype, "connect", async () => {
    if (++calls === 1) return { state: "verification-required" as const };
    throw rejection;
  });
  context.mock.method(MegaClient.prototype, "isLoginAttemptLimitError", (error: unknown) => error === rejection);
  try {
    await f.provider.start(f.events);
    await assert.rejects(f.provider.requestVerificationCode(), error => error === rejection);
    assert.equal(f.provider.isVerificationRequired(), false);
    assert.deepEqual(f.connections.at(-1), { state: "error", detail: attemptLimitDetail });
    await assert.rejects(f.provider.requestVerificationCode(), /No Eufy verification is waiting/);
    assert.equal(connect.mock.callCount(), 2);
  } finally { await f.provider.close(); f.state.close(); }
});

test("close during a new code request cannot restart a retired provider", async context => {
  const f = discoveryFixture(context);
  context.mock.method(MegaClient.prototype, "connect", async () => ({ state: "verification-required" as const }));
  const pending = Promise.withResolvers<unknown>();
  try {
    await f.provider.start(f.events);
    context.mock.method(MegaClient.prototype, "connect", () => pending.promise);
    const requesting = f.provider.requestVerificationCode();
    await f.provider.close();
    pending.resolve({ state: "authenticated" });
    await assert.doesNotReject(requesting);
    assert.equal(f.push.mock.callCount(), 0);
    assert.equal(f.connections.some(({ state }) => state === "connected"), false);
  } finally { await f.provider.close(); f.state.close(); }
});


test("local authentication loss degrades health during one coalesced recovery", async context => {
  const unattached = new MegaClient({ email: "fixture@example.invalid", password: "redacted", country: "AU", persistentDirectory: "/nonexistent/fixture" });
  let localError: unknown;
  await assert.rejects(readUnattachedInventory.call(unattached), error => { localError = error; return true; });
  const f = discoveryFixture(context);
  const modes: (boolean | undefined)[] = [];
  let finish!: (result: { state: "authenticated" }) => void;
  const recovery = new Promise<{ state: "authenticated" }>(resolve => { finish = resolve; });
  context.mock.method(MegaClient.prototype, "connect", async (_code?: string, _answer?: string, force?: boolean) => {
    modes.push(force);
    return modes.length === 2 ? recovery : { state: "authenticated" as const };
  });
  let reads = 0;
  const inventory = context.mock.method(MegaClient.prototype, "inventory", async () => {
    if ([2, 3].includes(++reads)) throw localError;
    return { devices: [] };
  });
  try {
    await f.provider.start(f.events);
    const oldPoll = latestInventoryPoll(f);
    oldPoll(); await settleDiscovery();
    assert.deepEqual(modes, [undefined, true]);
    assert.equal(f.connections.at(-1)?.state, "disconnected");
    oldPoll(); await settleDiscovery();
    assert.equal(inventory.mock.callCount(), 3);
    finish({ state: "authenticated" });
    await settleDiscovery();
    assert.equal(f.connections.at(-1)?.state, "connected");
    oldPoll(); await settleDiscovery();
    assert.equal(inventory.mock.callCount(), 4);
    assert.deepEqual(modes, [undefined, true]);
  } finally {
    finish({ state: "authenticated" });
    await f.provider.close();
    f.state.close();
  }
});
