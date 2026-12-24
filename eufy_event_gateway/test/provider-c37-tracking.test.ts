/**
 * Qualifies the C37 tracking trial through real provider admission and readback.
 * Fixtures own cloud, timers and transport effects. No camera is contacted and
 * no passing fixture establishes physical tracking on this model.
 */
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { EufyProvider, safeInventoryReads } from "../src/provider/eufy-provider.js";
import { MegaClient } from "../src/mega/client.js";
import { MegaPushReceiver } from "../src/mega/push.js";
import { CameraControlAcknowledgementTimeoutError, FirstPartyPpcsSession } from "../src/stream/first-party-ppcs.js";
import { HomeBasePpcsSession } from "../src/stream/homebase-ppcs.js";
import type { ModelControlTrial, ModelControlRoute } from "../src/provider/model-control-trials.js";
import type { ProviderEvents } from "../src/provider/provider.js";
import type { CameraIdentity } from "../src/domain/types.js";
import { CameraInfoReadError } from "../src/stream/camera-info-failure.js";

const tick = () => new Promise<void>(resolve => setImmediate(resolve));

/** Keep every external effect offline while exposing the actual published camera. */
async function fixture(context: TestContext, mode = "ready") {
  const directory = await mkdtemp(join(tmpdir(), "c37-tracking-"));
  let tracking = true, owner = "synthetic-owner", did = "TEST-12345678-TEST";
  const cameras = new Map<string, CameraIdentity>();
  const sessions: FirstPartyPpcsSession[] = [];
  const refreshes: (() => void)[] = [];
  const network = context.mock.method(globalThis, "fetch", async () => { throw Error("Network forbidden"); });
  context.mock.method(MegaClient.prototype, "connect", async () => ({ state: "authenticated" }));
  context.mock.getter(MegaClient.prototype, "isAuthenticated", () => true);
  context.mock.method(MegaClient.prototype, "isAuthenticatedUser", (value: string) => mode !== "guest" && value === "synthetic-owner");
  const inventory = context.mock.method(MegaClient.prototype, "inventory", async () => ({ devices: [
    ...(mode === "attached" ? [{ device_sn: "synthetic-base", device_model: "T8030", device_type: 18,
      category: "eufy_security", member: { admin_user_id: owner }, p2p_did: "TEST-12345678-TEST", p2p_conn: "synthetic" }] : []),
    { device_sn: "synthetic-camera", device_model: mode === "model" ? "T814XS" : "T814X",
      device_type: mode === "type" ? 10039 : 10037, category: "eufy_security",
      parent_sn: mode === "attached" ? "synthetic-base" : "synthetic-camera", device_channel: mode === "channel" ? 1 : 0,
      member: { admin_user_id: owner }, p2p_did: did, p2p_conn: "synthetic",
      params: mode === "missing-state" ? [] : [{ param_type: 6016, param_value: mode === "invalid-state" ? "2" : tracking ? "1" : "0" }] },
  ] }));
  context.mock.method(MegaClient.prototype, "dskKeys", async () => mode === "route" ? {} : ({
    "synthetic-camera": { key: "synthetic", expiresAt: null }, "synthetic-base": { key: "synthetic", expiresAt: null },
  }));
  context.mock.method(MegaPushReceiver.prototype, "start", async () => {});
  context.mock.method(HomeBasePpcsSession.prototype, "connect", async () => {});
  context.mock.method(HomeBasePpcsSession.prototype, "readState", async () => ({ childParams: [] }));
  context.mock.method(globalThis, "setInterval", (callback: () => void) => {
    refreshes.push(callback); return { unref() {} } as unknown as NodeJS.Timeout;
  });
  const start = context.mock.method(FirstPartyPpcsSession.prototype, "start", async function(this: FirstPartyPpcsSession) {
    sessions.push(this); this.stats.camId = 1; this.stats.videoOutputFrames = 1;
  });
  const close = context.mock.method(FirstPartyPpcsSession.prototype, "close", function(this: FirstPartyPpcsSession) {
    this.stats.closeReason = "client_stop"; this.output.end();
  });
  const writes: boolean[] = [];
  context.mock.method(FirstPartyPpcsSession.prototype, "writeAiTracking", async () => { assert.fail("C37 must not use the C31 serializer"); });
  context.mock.method(FirstPartyPpcsSession.prototype, "writeModelControlTrial", async (request: ModelControlTrial, _route: ModelControlRoute, current?: () => void) => {
    current?.(); assert.equal(request.action, "aiTracking");
    if (request.action === "aiTracking") { writes.push(request.enabled); tracking = request.enabled; }
    if (mode === "ack-timeout") throw new CameraControlAcknowledgementTimeoutError();
  });
  const query = context.mock.method(FirstPartyPpcsSession.prototype, "queryPresetPositions", async (current?: () => void) => {
    current?.(); return [{ index: 0, enabled: true, isDefault: true }, { index: 1, enabled: false, isDefault: false }];
  });
  const moves: number[] = [];
  const move = context.mock.method(FirstPartyPpcsSession.prototype, "selectPresetPosition", async (index: number, current?: () => void) => {
    current?.(); moves.push(index);
  });
  const events = new Proxy({ camera: (camera: CameraIdentity) => cameras.set(camera.serial, camera) },
    { get: (target, key) => Reflect.get(target, key) ?? (() => {}) }) as unknown as ProviderEvents;
  const provider = new EufyProvider({ username: "synthetic", password: "redacted", country: "AU",
    persistentDirectory: directory, maxStreamSeconds: 120, experimentalModelControls: mode !== "disabled",
    apiAuthenticationConfigured: mode !== "no-api-auth" });
  await provider.start(events);
  return { provider, cameras, inventory, start, close, writes, sessions, query, move, moves,
    rebind: async (field = "owner") => {
      if (field === "owner") owner = "other-owner"; else did = "TEST-87654321-TEST";
      refreshes.at(-1)!(); await tick(); await tick();
    },
    dispose: async () => {
      await provider.close(); assert.equal(network.mock.callCount(), 0);
      await rm(directory, { recursive: true, force: true });
    } };
}

for (const mode of ["off", "on", "missing", "invalid", "no-reply", "private-error", "rebound"] as const) {
  test(`C37 spotlight state read never writes or publishes: ${mode}`, async context => {
    const f = await fixture(context);
    const read = context.mock.method(FirstPartyPpcsSession.prototype, "readCameraInfo", async (profile?: string) => {
      assert.equal(profile, undefined);
      if (mode === "no-reply") throw new CameraInfoReadError("no_reply");
      if (mode === "private-error") throw Error("private-response-content");
      if (mode === "rebound") await f.rebind("did");
      return mode === "missing" ? [] : [{ param_type: 1400, param_value: mode === "on" ? "1" : mode === "invalid" ? "2" : "0" }];
    });
    const warnings: string[] = [];
    context.mock.method(process.stderr, "write", ((value: string | Uint8Array) => {
      warnings.push(String(value)); return true;
    }) as typeof process.stderr.write);
    const write = context.mock.method(FirstPartyPpcsSession.prototype, "writeModelControlTrial", async () => {
      assert.fail("A spotlight state read cannot write");
    });
    try {
      const before = f.cameras.get("synthetic-camera");
      const result = await f.provider.performModelControlTrial("synthetic-camera", { action: "spotlightState", enabled: false });
      const reason = mode === "no-reply" ? "no_reply" : mode === "missing" || mode === "invalid" ? "setting_missing" : "unavailable";
      assert.deepEqual(result, mode === "off" || mode === "on"
        ? { outcome: "reported", readOnly: true, spotlightEnabled: mode === "on" }
        : { outcome: "unavailable", readOnly: true, reason });
      assert.equal(read.mock.callCount(), 1);
      assert.equal(write.mock.callCount(), 0);
      assert.equal(f.close.mock.callCount(), 1);
      if (mode !== "rebound") assert.equal(f.cameras.get("synthetic-camera"), before);
      assert.doesNotMatch(warnings.join(""), /private-response-content/);
    } finally { await f.dispose(); }
  });
}

for (const mode of ["disabled", "guest", "attached", "model", "type", "channel", "route", "no-api-auth"]) {
  test(`C37 spotlight state read preserves admission: ${mode}`, async context => {
    const f = await fixture(context, mode);
    try {
      await assert.rejects(f.provider.performModelControlTrial("synthetic-camera", { action: "spotlightState", enabled: false }));
      assert.equal(f.start.mock.callCount(), 0);
    } finally { await f.dispose(); }
  });
}

test("C37 spotlight state read cannot displace an existing viewer", async context => {
  const f = await fixture(context);
  try {
    await f.provider.startStream("synthetic-camera");
    await assert.rejects(f.provider.performModelControlTrial("synthetic-camera", { action: "spotlightState", enabled: false }), /live view/);
    assert.equal(f.start.mock.callCount(), 1);
    assert.equal(f.close.mock.callCount(), 0);
  } finally { await f.dispose(); }
});

test("C37 cancelled spotlight read retires its session and cannot overlap another trial", async context => {
  const f = await fixture(context);
  let enter!: () => void, cancel!: (error: Error) => void;
  const entered = new Promise<void>(resolve => { enter = resolve; });
  const abort = new AbortController();
  context.mock.method(FirstPartyPpcsSession.prototype, "readCameraInfo", async () => {
    enter(); return new Promise<never>((_resolve, reject) => { cancel = reject; });
  });
  context.mock.method(FirstPartyPpcsSession.prototype, "close", function(this: FirstPartyPpcsSession) {
    cancel?.(new CameraInfoReadError("unavailable"));
    this.stats.closeReason = "client_stop"; this.output.end();
  });
  try {
    const pending = f.provider.performModelControlTrial("synthetic-camera", { action: "spotlightState", enabled: false }, abort.signal);
    await entered;
    await assert.rejects(f.provider.performModelControlTrial("synthetic-camera", { action: "spotlightState", enabled: false }), /wait/i);
    abort.abort();
    assert.deepEqual(await pending, { outcome: "unavailable", readOnly: true, reason: "unavailable" });
    assert.equal(f.start.mock.callCount(), 1);
    assert.deepEqual(f.writes, []);
  } finally { await f.dispose(); }
});

test("queued C37 actions cannot follow a replacement connection binding", async context => {
  const f = await fixture(context);
  let enter!: () => void, finish!: () => void;
  const entered = new Promise<void>(resolve => { enter = resolve; });
  const held = new Promise<void>(resolve => { finish = resolve; });
  let attempts = 0;
  const write = context.mock.method(FirstPartyPpcsSession.prototype, "writeModelControlTrial", async (
    _request: ModelControlTrial, _route: ModelControlRoute, current?: () => void,
  ) => {
    attempts++;
    if (attempts > 1) throw Error("Queued write reached a replacement connection");
    enter(); await held; current?.();
  });
  try {
    const first = assert.rejects(f.provider.setCameraAiTracking("synthetic-camera", false), /changed|retired/);
    await entered;
    const queued = assert.rejects(f.provider.setCameraAiTracking("synthetic-camera", false), /changed|retired/);
    await f.rebind("did");
    finish();
    await Promise.all([first, queued]);
    assert.equal(write.mock.callCount(), 1);
  } finally { finish(); await f.dispose(); }
});

for (const direction of ["left", "right", "up", "down"] as const) test(`C37 HA movement sends one ${direction} click`, async context => {
  const f = await fixture(context, "missing-state");
  const write = context.mock.method(FirstPartyPpcsSession.prototype, "writeModelControlTrial", async (
    request: ModelControlTrial, route: ModelControlRoute, current?: () => void,
  ) => {
    current?.();
    assert.deepEqual(request, { action: "ptz", direction });
    assert.equal(route.model, "T814X");
    assert.equal(route.deviceType, 10037);
  });
  try {
    assert.equal(f.cameras.get("synthetic-camera")?.directionalPanControlSupported, true);
    await f.provider.panCamera("synthetic-camera", direction);
    assert.equal(write.mock.callCount(), 1);
    assert.equal(f.close.mock.callCount(), 1);
  } finally { await f.dispose(); }
});

for (const mode of ["disabled", "no-api-auth", "guest", "type", "model", "attached", "channel", "route"]) {
  test(`C37 HA movement and spotlight reject before transport: ${mode}`, async context => {
    const f = await fixture(context, mode);
    try {
      assert.notEqual(f.cameras.get("synthetic-camera")?.directionalPanControlSupported, true);
      assert.notEqual(f.cameras.get("synthetic-camera")?.cameraLightControlSupported, true);
      await assert.rejects(f.provider.panCamera("synthetic-camera", "left"));
      await assert.rejects(f.provider.setCameraLight("synthetic-camera", true));
      assert.equal(f.start.mock.callCount(), 0);
    } finally { await f.dispose(); }
  });
}

test("C37 HA light keeps fresh manual-setting readback and never retries a failed write", async context => {
  const f = await fixture(context);
  let light = false, rejectWrite = false;
  context.mock.method(FirstPartyPpcsSession.prototype, "readCameraInfo", async () => [{ param_type: 1400, param_value: light ? "1" : "0" }]);
  const write = context.mock.method(FirstPartyPpcsSession.prototype, "writeModelControlTrial", async (
    request: ModelControlTrial, _route: ModelControlRoute, current?: () => void,
  ) => {
    current?.();
    assert.equal(request.action, "spotlight");
    if (rejectWrite) throw Error("rejected");
    if (request.action === "spotlight") light = request.enabled;
  });
  try {
    assert.equal(f.cameras.get("synthetic-camera")?.cameraLightControlSupported, true);
    await f.provider.setCameraLight("synthetic-camera", true);
    assert.equal(light, true);
    assert.equal(write.mock.callCount(), 1);
    rejectWrite = true;
    await assert.rejects(f.provider.setCameraLight("synthetic-camera", false), /rejected/);
    assert.equal(write.mock.callCount(), 2);
    assert.equal(light, true);
    assert.equal(f.close.mock.callCount(), 2);
  } finally { await f.dispose(); }
});

for (const action of ["pan", "light"] as const) test(`C37 HA ${action} leaves an existing viewer untouched`, async context => {
  const f = await fixture(context);
  try {
    await f.provider.startStream("synthetic-camera");
    await assert.rejects(action === "pan"
      ? f.provider.panCamera("synthetic-camera", "up") : f.provider.setCameraLight("synthetic-camera", true), /live view/);
    assert.equal(f.start.mock.callCount(), 1);
    assert.equal(f.close.mock.callCount(), 0);
  } finally { await f.dispose(); }
});

test("C37 HA movement refuses a changed connection after session startup", async context => {
  const f = await fixture(context);
  context.mock.method(FirstPartyPpcsSession.prototype, "start", async () => { await f.rebind("did"); });
  const write = context.mock.method(FirstPartyPpcsSession.prototype, "writeModelControlTrial", async () => { assert.fail("Retired movement cannot write"); });
  try {
    await assert.rejects(f.provider.panCamera("synthetic-camera", "left"), /changed|retired/);
    assert.equal(write.mock.callCount(), 0);
    assert.equal(f.close.mock.callCount(), 1);
  } finally { await f.dispose(); }
});

test("C37 HA light cannot write without its independent manual-setting read", async context => {
  const f = await fixture(context);
  context.mock.method(FirstPartyPpcsSession.prototype, "readCameraInfo", async () => [{ param_type: 1403, param_value: "1" }]);
  const write = context.mock.method(FirstPartyPpcsSession.prototype, "writeModelControlTrial", async () => { assert.fail("Unknown manual setting cannot write"); });
  try {
    await assert.rejects(f.provider.setCameraLight("synthetic-camera", false), /fresh reported original/);
    assert.equal(write.mock.callCount(), 0);
    assert.equal(f.close.mock.callCount(), 1);
  } finally { await f.dispose(); }
});

test("C37 tracking is opt-in and confirms a write through fresh inventory", async context => {
  const f = await fixture(context);
  try {
    assert.equal(f.cameras.get("synthetic-camera")?.aiTrackingControlSupported, true);
    assert.equal(f.cameras.get("synthetic-camera")?.aiTrackingEnabled, true);
    const reads = f.inventory.mock.callCount();
    await f.provider.setCameraAiTracking("synthetic-camera", false);
    assert.deepEqual(f.writes, [false]);
    assert.ok(f.inventory.mock.callCount() > reads);
    assert.equal(f.cameras.get("synthetic-camera")?.aiTrackingEnabled, false);
    assert.equal(f.start.mock.callCount(), 1);
    assert.equal(f.close.mock.callCount(), 1);
    await assert.rejects(f.provider.setCameraAutoCruise("synthetic-camera", true));
    assert.equal(f.start.mock.callCount(), 1);
  } finally { await f.dispose(); }
});

test("C37 tracking confirms fresh inventory after a lost receipt without repeating the write", async context => {
  const f = await fixture(context, "ack-timeout");
  try {
    const reads = f.inventory.mock.callCount();
    await f.provider.setCameraAiTracking("synthetic-camera", false);
    assert.deepEqual(f.writes, [false]);
    assert.ok(f.inventory.mock.callCount() >= reads + 2);
    assert.equal(f.cameras.get("synthetic-camera")?.aiTrackingEnabled, false);
    assert.equal(f.close.mock.callCount(), 1);
  } finally { await f.dispose(); }
});

test("C37 lost-receipt recovery still rejects a changed owner before confirmation", async context => {
  const f = await fixture(context);
  const write = context.mock.method(FirstPartyPpcsSession.prototype, "writeModelControlTrial", async () => {
    await f.rebind();
    throw new CameraControlAcknowledgementTimeoutError();
  });
  try {
    await assert.rejects(f.provider.setCameraAiTracking("synthetic-camera", false), /changed|retired/);
    assert.equal(write.mock.callCount(), 1);
    assert.equal(f.close.mock.callCount(), 1);
  } finally { await f.dispose(); }
});

test("C37 lost-receipt recovery cannot claim success when the fresh read fails", async context => {
  const f = await fixture(context);
  const write = context.mock.method(FirstPartyPpcsSession.prototype, "writeModelControlTrial", async () => {
    context.mock.method(MegaClient.prototype, "inventory", async () => { throw Error("read unavailable"); });
    throw new CameraControlAcknowledgementTimeoutError();
  });
  try {
    await assert.rejects(f.provider.setCameraAiTracking("synthetic-camera", false));
    assert.equal(write.mock.callCount(), 1);
    assert.equal(f.cameras.get("synthetic-camera")?.aiTrackingEnabled, true);
    assert.equal(f.close.mock.callCount(), 1);
  } finally { await f.dispose(); }
});

test("C37 lost receipt with unchanged inventory remains a failure and never resends", async context => {
  const f = await fixture(context);
  context.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  const write = context.mock.method(FirstPartyPpcsSession.prototype, "writeModelControlTrial", async () => {
    throw new CameraControlAcknowledgementTimeoutError();
  });
  try {
    const result = assert.rejects(f.provider.setCameraAiTracking("synthetic-camera", false), /not confirmed by readback/);
    for (let step = 0; step < 20; step += 1) {
      await tick();
      context.mock.timers.tick(5_000);
    }
    await result;
    assert.equal(write.mock.callCount(), 1);
    assert.equal(f.cameras.get("synthetic-camera")?.aiTrackingEnabled, true);
    assert.equal(f.close.mock.callCount(), 1);
  } finally { await f.dispose(); }
});

for (const mode of ["disabled", "no-api-auth", "guest", "type", "model", "attached", "channel", "route", "missing-state", "invalid-state"]) {
  test(`C37 tracking rejects before transport: ${mode}`, async context => {
    const f = await fixture(context, mode);
    try {
      assert.notEqual(f.cameras.get("synthetic-camera")?.aiTrackingControlSupported, true);
      if (mode !== "missing-state" && mode !== "invalid-state") assert.deepEqual(f.provider.modelControlTrials("synthetic-camera"), []);
      await assert.rejects(f.provider.setCameraAiTracking("synthetic-camera", false));
      if (mode !== "missing-state" && mode !== "invalid-state") {
        await assert.rejects(f.provider.getCameraPresetPositions("synthetic-camera"));
        await assert.rejects(f.provider.selectCameraPresetPosition("synthetic-camera", 0));
        assert.deepEqual(f.moves, []);
      }
      assert.deepEqual(f.writes, []);
      assert.equal(f.start.mock.callCount(), 0);
    } finally { await f.dispose(); }
  });
}

for (const field of ["owner", "peer"]) test(`C37 tracking rejects changed ${field} after connecting, before writing`, async context => {
  const f = await fixture(context);
  context.mock.method(FirstPartyPpcsSession.prototype, "start", async () => { await f.rebind(field); });
  try {
    await assert.rejects(f.provider.setCameraAiTracking("synthetic-camera", false), /changed|retired/);
    assert.deepEqual(f.writes, []);
    assert.equal(f.close.mock.callCount(), 1);
  } finally { await f.dispose(); }
});

test("C37 tracking does not interrupt an existing camera viewer", async context => {
  const f = await fixture(context);
  try {
    await f.provider.startStream("synthetic-camera");
    await assert.rejects(f.provider.setCameraAiTracking("synthetic-camera", false), /live view/);
    assert.deepEqual(f.writes, []);
    assert.equal(f.close.mock.callCount(), 0);
  } finally { await f.dispose(); }
});

test("C37 tracking rejects an owner change in fresh readback", async context => {
  const f = await fixture(context);
  context.mock.method(FirstPartyPpcsSession.prototype, "writeModelControlTrial", async () => { await f.rebind(); });
  try {
    await assert.rejects(f.provider.setCameraAiTracking("synthetic-camera", false), /changed|retired/);
    assert.equal(f.close.mock.callCount(), 1);
  } finally { await f.dispose(); }
});

for (const afterWrite of [false, true]) test(`C37 read failure is safe and visible, afterWrite=${afterWrite}`, async context => {
  const f = await fixture(context);
  const logs: string[] = [];
  context.mock.method(process.stderr, "write", (value: unknown) => { logs.push(String(value)); return true; });
  const failRead = () => context.mock.method(MegaClient.prototype, "inventory", async () => {
    throw Error("synthetic-private-error-should-not-appear");
  });
  if (afterWrite) context.mock.method(FirstPartyPpcsSession.prototype, "writeModelControlTrial", async () => { failRead(); });
  else failRead();
  try {
    await assert.rejects(f.provider.setCameraAiTracking("synthetic-camera", false));
    assert.equal(f.cameras.get("synthetic-camera")?.aiTrackingEnabled, true);
    assert.equal(f.start.mock.callCount(), afterWrite ? 1 : 0);
    assert.ok(logs.some(line => line.includes("event=camera_c37_control_failed")
      && line.includes(`stage=${afterWrite ? "confirmation_read" : "initial_read"}`)));
    assert.ok(logs.every(line => !line.includes("synthetic-private-error-should-not-appear")));
  } finally { await f.dispose(); }
});

test("C37 rejected writes are not retried or published as successful", async context => {
  const f = await fixture(context);
  const write = context.mock.method(FirstPartyPpcsSession.prototype, "writeModelControlTrial", async () => { throw Error("rejected"); });
  try {
    await assert.rejects(f.provider.setCameraAiTracking("synthetic-camera", false), /rejected/);
    assert.equal(write.mock.callCount(), 1);
    assert.equal(f.close.mock.callCount(), 1);
    assert.equal(f.cameras.get("synthetic-camera")?.aiTrackingEnabled, true);
  } finally { await f.dispose(); }
});

test("C37 movement is an explicitly armed one-click trial without guessed position state", async context => {
  const f = await fixture(context, "missing-state");
  const requests: unknown[] = [];
  const read = context.mock.method(FirstPartyPpcsSession.prototype, "readCameraInfo", async () => []);
  context.mock.method(FirstPartyPpcsSession.prototype, "writeModelControlTrial", async (request: ModelControlTrial, _route: ModelControlRoute, current?: () => void) => {
    current?.(); requests.push(request);
  });
  try {
    assert.deepEqual(f.provider.modelControlTrials("synthetic-camera"), ["ptz", "spotlight", "aiTracking", "spotlightState"]);
    const result = await f.provider.performModelControlTrial("synthetic-camera", { action: "ptz", direction: "left" });
    assert.equal(result.outcome, "acknowledged");
    assert.equal(result.physicalConfirmationRequired, true);
    assert.deepEqual(requests, [{ action: "ptz", direction: "left" }]);
    assert.equal(read.mock.callCount(), 0);
    assert.equal(f.close.mock.callCount(), 1);
  } finally { await f.dispose(); }
});

for (const available of ["manual", "master-only", "invalid"]) test(`C37 spotlight requires its own fresh manual setting: ${available}`, async context => {
  const f = await fixture(context);
  let light = false;
  const write = context.mock.method(FirstPartyPpcsSession.prototype, "writeModelControlTrial", async (request: ModelControlTrial, _route: ModelControlRoute, current?: () => void) => {
    current?.(); assert.equal(request.action, "spotlight");
    if (request.action === "spotlight") light = request.enabled;
  });
  const read = context.mock.method(FirstPartyPpcsSession.prototype, "readCameraInfo", async () => [
    { param_type: available === "master-only" ? 1403 : 1400, param_value: available === "invalid" ? "2" : light ? "1" : "0" },
  ]);
  try {
    const trial = f.provider.performModelControlTrial("synthetic-camera", { action: "spotlight", enabled: true });
    if (available === "manual") {
      const result = await trial;
      assert.equal(result.outcome, "confirmed");
      assert.equal(result.physicalConfirmationRequired, true);
      assert.equal(write.mock.callCount(), 1);
      assert.equal(read.mock.callCount(), 2);
    } else {
      await assert.rejects(trial, /fresh reported original/);
      assert.equal(write.mock.callCount(), 0);
    }
    assert.equal(f.close.mock.callCount(), 1);
  } finally { await f.dispose(); }
});

test("a cancelled C37 movement trial cannot dispatch", async context => {
  const f = await fixture(context);
  const write = context.mock.method(FirstPartyPpcsSession.prototype, "writeModelControlTrial", async () => { assert.fail("No write"); });
  try {
    await assert.rejects(f.provider.performModelControlTrial("synthetic-camera", { action: "ptz", direction: "up" }, AbortSignal.abort()));
    assert.equal(write.mock.callCount(), 0);
    assert.equal(f.start.mock.callCount(), 0);
  } finally { await f.dispose(); }
});

test("C37 reported settings use the exact direct model and manual light field", () => {
  const params = [{ param_type: 1400, param_value: "1" }, { param_type: 1403, param_value: "0" },
    { param_type: 6016, param_value: "1" }];
  const reads = safeInventoryReads(params, 10037, "T814X", true);
  assert.equal(reads.spotlightEnabled, true);
  assert.equal(reads.aiTrackingEnabled, true);
  for (const [model, type, direct] of [["T814X", 10039, true], ["T814XS", 10037, true], ["T814X", 10037, false]] as const) {
    const other = safeInventoryReads(params, type, model, direct);
    assert.equal(other.aiTrackingEnabled, undefined);
    assert.equal(other.spotlightEnabled, undefined);
  }
});

test("C37 saved positions are freshly queried and an empty slot cannot be selected", async context => {
  const f = await fixture(context, "missing-state");
  try {
    assert.equal(f.cameras.get("synthetic-camera")?.presetPositionControlSupported, true);
    assert.equal((await f.provider.getCameraPresetPositions("synthetic-camera")).length, 2);
    const reads = f.query.mock.callCount();
    await f.provider.selectCameraPresetPosition("synthetic-camera", 0);
    assert.equal(f.query.mock.callCount(), reads + 1);
    assert.deepEqual(f.moves, [0]);
    await assert.rejects(f.provider.selectCameraPresetPosition("synthetic-camera", 1), /not enabled/);
    assert.deepEqual(f.moves, [0]);
  } finally { await f.dispose(); }
});

test("C37 rejects an unrecognised preset reply without presenting an empty list", async context => {
  const f = await fixture(context);
  context.mock.method(FirstPartyPpcsSession.prototype, "queryPresetPositions", async () => { throw Error("unrecognised response"); });
  try {
    await assert.rejects(f.provider.getCameraPresetPositions("synthetic-camera"), /unrecognised/);
    assert.deepEqual(f.moves, []);
  } finally { await f.dispose(); }
});

test("C37 rejects preset movement when its owner changed during the query", async context => {
  const f = await fixture(context);
  context.mock.method(FirstPartyPpcsSession.prototype, "queryPresetPositions", async () => {
    await f.rebind(); return [{ index: 0, enabled: true, isDefault: true }];
  });
  try {
    await assert.rejects(f.provider.selectCameraPresetPosition("synthetic-camera", 0), /changed|retired/);
    assert.deepEqual(f.moves, []);
  } finally { await f.dispose(); }
});
