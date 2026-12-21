/**
 * Qualifies HomeBase startup recovery and speaker ownership with synthetic peers.
 * Fixtures own cloud responses, clocks and transport teardown. No real camera,
 * account or audio setting is read or changed by these ownership regressions.
 */
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { MegaClient } from "../src/mega/client.js";
import { MegaPushReceiver } from "../src/mega/push.js";
import { EufyProvider, supportsExperimentalHb2StartupRecovery, supportsExperimentalT8171StartupRecovery, supportsExperimentalT8210Hb3StartupRecovery } from "../src/provider/eufy-provider.js";
import type { CameraIdentity } from "../src/domain/types.js";
import type { ProviderEvents } from "../src/provider/provider.js";
import { FirstPartyPpcsSession } from "../src/stream/first-party-ppcs.js";
import { HomeBasePpcsSession } from "../src/stream/homebase-ppcs.js";

/** Let ownership promises settle without advancing fake camera time. */
async function flush(): Promise<void> {
  await new Promise<void>(resolve => setImmediate(resolve));
  await new Promise<void>(resolve => setImmediate(resolve));
}

/** Own one provider, two child routes and independently controllable teardown. */
async function fixture(context: TestContext, enabled = true, model = "T8140-Z", talkback = false, useHb3 = false) {
  const directory = await mkdtemp(join(tmpdir(), "hb2-startup-"));
  context.mock.method(globalThis, "fetch", async () => { throw Error("Network forbidden"); });
  context.mock.method(MegaClient.prototype, "connect", async () => ({ state: "authenticated" }));
  context.mock.getter(MegaClient.prototype, "isAuthenticated", () => true);
  context.mock.method(MegaClient.prototype, "isAuthenticatedUser", (owner: string) => owner === "owner");
  const t8210Hb3 = model === "T8210" && useHb3;
  const hb3 = model === "T8171" || t8210Hb3;
  const rows = [{ device_sn: "base", device_model: hb3 ? "T8030" : "T8010", device_type: hb3 ? 18 : 0, category: "eufy_security",
    member: { admin_user_id: "owner" }, p2p_did: "TEST-12345678-TEST", p2p_conn: "synthetic" },
  ...["camera", "sibling"].map((serial, channel) => ({ device_sn: serial, device_model: model,
    device_type: model === "T8171" ? 88 : model === "T8210" ? 7 : 14, category: "eufy_security", parent_sn: "base",
    device_channel: channel + (t8210Hb3 ? 4 : 1), member: { admin_user_id: "owner" },
    ...(talkback ? { params: [{ param_type: 1241, param_value: "1" }] } : {}) }))];
  context.mock.method(MegaClient.prototype, "inventory", async () => ({ devices: rows }));
  context.mock.method(MegaClient.prototype, "dskKeys", async () => ({ base: { key: "synthetic", expiresAt: null } }));
  context.mock.method(MegaPushReceiver.prototype, "start", async () => {});
  context.mock.method(HomeBasePpcsSession.prototype, "connect", async () => {});
  context.mock.method(HomeBasePpcsSession.prototype, "readState", async () => ({ childParams: [] }));
  context.mock.method(FirstPartyPpcsSession.prototype, "readCameraInfo", async () => []);
  const sessions: FirstPartyPpcsSession[] = [], order: string[] = [], published: unknown[][] = [];
  const control = { result: null as number | null, video: false, bootstrap: true, audio: false, reply: false, teardown: Promise.resolve(), release: () => {} };
  context.mock.method(FirstPartyPpcsSession.prototype, "start", async function(this: FirstPartyPpcsSession) {
    sessions.push(this); order.push("start");
    Object.defineProperty(this, "stats", { value: { ...this.stats, camId: 1, mediaStartAcknowledged: 1, mediaStartResult: control.result, mediaStartAttempts: 1, gatewayInfoAcknowledged: 1,
      videoFrames: control.video ? 12 : 0, videoOutputFrames: control.video ? 12 : 0,
      videoDecoderReady: control.video && control.bootstrap,
      audioFrames: control.audio ? 1 : 0, videoCodec: "h264" } });
    this.stats.commands.push(1100, ...(control.reply || control.result !== null ? [1032, 1350, 1351, 1139] : []));
    this.stats.videoNalTypes.push(...(control.bootstrap ? [7, 8, 5] : [1, 6]));
  });
  context.mock.method(FirstPartyPpcsSession.prototype, "close", function(this: FirstPartyPpcsSession) {
    order.push("close"); this.stats.closeReason = "replaced"; this.output.end();
  });
  context.mock.method(FirstPartyPpcsSession.prototype, "waitUntilClosed", async () => { order.push("wait"); await control.teardown; });
  const cameras = new Map<string, CameraIdentity>();
  const events = new Proxy({ camera: (identity: CameraIdentity) => { cameras.set(identity.serial, identity); } },
    { get: (target, key) => key === "streamStarted"
      ? (...args: unknown[]) => { published.push(args); } : Reflect.get(target, key) ?? (() => {}) }) as unknown as ProviderEvents;
  const provider = new EufyProvider({ username: "synthetic", password: "synthetic", country: "AU", persistentDirectory: directory,
    maxStreamSeconds: 120, experimentalHb2StartupRecovery: enabled && !hb3,
    experimentalT8171StartupRecovery: enabled && model === "T8171",
    experimentalT8210Hb3StartupRecovery: enabled && t8210Hb3, experimentalHb2LiveTalkback: talkback,
    apiAuthenticationConfigured: true });
  await provider.start(events); await flush(); sessions.length = 0; order.length = 0;
  context.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: 1800000000000 });
  context.mock.method(performance, "now", () => Date.now());
  context.after(async () => { control.release(); await provider.close(); await rm(directory, { recursive: true, force: true }); });
  return { provider, sessions, order, published, control, rows, cameras };
}

test("recovery admission requires exact owned child, parent, type, channel and opt-in", () => {
  const peer = { model: "T8010", deviceType: 0, adminUserId: "owner" };
  const route = { homeBaseAttached: true, peer } as Parameters<typeof supportsExperimentalHb2StartupRecovery>[1];
  for (const identity of [{ model: "T8140-Z", deviceType: 14 }, { model: "T8210", deviceType: 7 }]) {
    const child = { ...identity, channel: 4, adminUserId: "owner" };
    assert.equal(supportsExperimentalHb2StartupRecovery(child, route, true, true), true);
    for (const changed of [{ model: "T8140" }, { model: "T8210X" }, { deviceType: 8 }, { deviceType: null },
      { channel: -1 }, { channel: 32 }, { channel: 1.5 }, { channel: null }, { adminUserId: "other" }, { adminUserId: null }]) {
      assert.equal(supportsExperimentalHb2StartupRecovery({ ...child, ...changed }, route, true, true), false);
    }
    assert.equal(supportsExperimentalHb2StartupRecovery(child, route, false, true), false);
    assert.equal(supportsExperimentalHb2StartupRecovery(child, route, true, false), false);
    for (const changed of [{ homeBaseAttached: false }, { peer: { ...peer, model: "T8030" } },
      { peer: { ...peer, deviceType: 18 } }, { peer: { ...peer, adminUserId: "other" } }]) {
      assert.equal(supportsExperimentalHb2StartupRecovery(child, { ...route!, ...changed } as typeof route, true, true), false);
    }
  }
});

for (const model of ["T8140-Z", "T8210"]) test(`${model} silent startup waits for old teardown before one replacement`, async context => {
  const f = await fixture(context, true, model); let release!: () => void;
  f.control.teardown = new Promise<void>(resolve => { release = resolve; f.control.release = resolve; });
  const start = f.provider.startStream("camera"); await flush();
  context.mock.timers.tick(5999); await flush(); assert.equal(f.sessions.length, 1);
  context.mock.timers.tick(1); await flush(); assert.deepEqual(f.order, ["start", "close", "wait"]);
  f.control.video = true; release(); await flush(); context.mock.timers.tick(50); await start;
  assert.equal(f.sessions.length, 2);
  assert.equal(f.published[0]?.[1], f.sessions[1]!.output);
  assert.equal(f.published[0]?.[3], f.sessions[1]!.audioOutput);
});

test("default-off keeps the original silent session", async context => {
  const f = await fixture(context, false); await f.provider.startStream("camera");
  context.mock.timers.tick(12000); await flush(); assert.equal(f.sessions.length, 1); assert.equal(f.order.includes("close"), false);
});

test("T8210 HomeBase 2 talkback borrows only the selected owner's current media source", async context => {
  const f = await fixture(context, false, "T8210", true);
  const owner = context.mock.method(MegaClient.prototype, "isAuthenticatedUser", (id: string) => id === "owner");
  context.mock.method(MegaClient.prototype, "authenticatedBinding", () => () => true);
  const currentBinding = context.mock.method(FirstPartyPpcsSession.prototype, "hasHb2TalkbackViewerBinding",
    (binding: Parameters<FirstPartyPpcsSession["hasHb2TalkbackViewerBinding"]>[0]) =>
      binding.stationSerial === "base" && binding.channel === 1 && binding.accountId === "owner");
  const consumed: Buffer[] = [];
  const play = context.mock.method(FirstPartyPpcsSession.prototype, "playHb2DoorbellAudioStream",
    async (frames: AsyncIterable<Buffer>) => { for await (const frame of frames) consumed.push(frame); });
  const signal = new AbortController().signal;

  async function* input(): AsyncGenerator<Buffer> { yield Buffer.from("synthetic audio"); }

  assert.equal(f.cameras.get("camera")?.liveTalkbackSupported, true);
  await assert.rejects(f.provider.streamCameraAudio("camera", input(), signal), /unavailable/);
  f.control.video = true;
  await f.provider.startStream("camera");
  await f.provider.streamCameraAudio("camera", input(), signal);
  assert.equal(play.mock.callCount(), 1);
  assert.deepEqual(consumed, [Buffer.from("synthetic audio")]);
  assert.equal(currentBinding.mock.callCount(), 2);
  owner.mock.mockImplementation(() => false);
  await assert.rejects(f.provider.streamCameraAudio("camera", input(), signal), /unavailable/);
  assert.equal(f.sessions.length, 1);
  assert.equal(f.order.includes("close"), false);
});

for (const progress of ["video", "audio", "reply"] as const) test(`${progress} progress preserves the existing peer`, async context => {
  const f = await fixture(context); f.control[progress] = true;
  const start = f.provider.startStream("camera"); await flush(); context.mock.timers.tick(6000); await start;
  assert.equal(f.sessions.length, 1); assert.equal(f.order.includes("close"), false);
});

test("a second silent attempt cannot create a third peer", async context => {
  const f = await fixture(context); const start = f.provider.startStream("camera"); await flush();
  context.mock.timers.tick(6000); await flush(); assert.equal(f.sessions.length, 2);
  context.mock.timers.tick(6000); await start;
  assert.equal(f.sessions.length, 2); assert.equal(f.order.filter(x => x === "close").length, 1);
});

test("another local view prevents early recovery", async context => {
  const f = await fixture(context); f.control.video = true;
  const sibling = f.provider.startStream("sibling"); await flush(); context.mock.timers.tick(50); await sibling;
  f.control.video = false; await f.provider.startStream("camera");
  context.mock.timers.tick(6000); await flush(); assert.equal(f.sessions.length, 2); assert.equal(f.order.includes("close"), false);
});

test("cancellation during teardown cannot open another peer", async context => {
  const f = await fixture(context); let release!: () => void;
  f.control.teardown = new Promise<void>(resolve => { release = resolve; f.control.release = resolve; });
  const start = f.provider.startStream("camera"); const rejected = assert.rejects(start, /cancelled/); await flush();
  context.mock.timers.tick(6000); await flush(); const stopped = f.provider.stopStream("camera"); release();
  await stopped; await rejected; assert.equal(f.sessions.length, 1);
});

test("the original deadline still expires while teardown is pending", async context => {
  const f = await fixture(context); let release!: () => void;
  f.control.teardown = new Promise<void>(resolve => { release = resolve; f.control.release = resolve; });
  const start = f.provider.startStream("camera"); const rejected = assert.rejects(start, /deadline expired/); await flush();
  context.mock.timers.tick(6000); await flush(); context.mock.timers.tick(14001); release(); await rejected;
  assert.equal(f.sessions.length, 1);
});

test("a view that arrives during observation prevents early replacement", async context => {
  const f = await fixture(context); const start = f.provider.startStream("camera"); await flush();
  await f.provider.startStream("sibling"); context.mock.timers.tick(6000); await start;
  assert.equal(f.sessions.length, 2); assert.equal(f.order.includes("close"), false);
});


test("a shared account can recover its ordinary admitted live route once", async context => {
  const f = await fixture(context);
  context.mock.method(MegaClient.prototype, "isAuthenticatedUser", () => false);
  const start = f.provider.startStream("camera"); await flush();
  f.control.video = true;
  context.mock.timers.tick(6000); await flush(); context.mock.timers.tick(50); await start;
  assert.equal(f.sessions.length, 2);
  assert.equal(f.published[0]?.[1], f.sessions[1]!.output);
  assert.equal(f.published[0]?.[3], f.sessions[1]!.audioOutput);
});

test("authentication loss during observation prevents shared-account replacement", async context => {
  const f = await fixture(context);
  context.mock.method(MegaClient.prototype, "isAuthenticatedUser", () => false);
  const start = f.provider.startStream("camera");
  const rejected = assert.rejects(start, /authentication ended/);
  await flush();
  context.mock.getter(MegaClient.prototype, "isAuthenticated", () => false);
  context.mock.timers.tick(6000); await rejected;
  assert.equal(f.sessions.length, 1);
});

test("an unauthenticated session cannot opt into early replacement", async context => {
  const f = await fixture(context);
  context.mock.getter(MegaClient.prototype, "isAuthenticated", () => false);
  await f.provider.startStream("camera"); context.mock.timers.tick(6000); await flush();
  assert.equal(f.sessions.length, 1); assert.equal(f.order.includes("close"), false);
});

test("audio arriving during observation prevents replacement", async context => {
  const f = await fixture(context); const start = f.provider.startStream("camera"); await flush();
  context.mock.timers.tick(5999); f.sessions[0]!.stats.audioFrames = 1;
  context.mock.timers.tick(1); await start;
  assert.equal(f.sessions.length, 1); assert.equal(f.order.includes("close"), false);
});

test("T8171 bootstrap recovery admits only an opted-in owned T8171 on HomeBase 3", () => {
  const peer = { model: "T8030", deviceType: 18, adminUserId: "owner" };
  const route = { homeBaseAttached: true, peer } as Parameters<typeof supportsExperimentalT8171StartupRecovery>[1];
  const child = { model: "T8171", deviceType: 88, channel: 4, adminUserId: "owner" };
  assert.equal(supportsExperimentalT8171StartupRecovery(child, route, true, true), true);
  for (const change of [{ model: "T8172" }, { deviceType: 89 }, { channel: null }, { adminUserId: "guest" }]) {
    assert.equal(supportsExperimentalT8171StartupRecovery({ ...child, ...change }, route, true, true), false);
  }
  assert.equal(supportsExperimentalT8171StartupRecovery(child, { homeBaseAttached: false, peer } as typeof route, true, true), false);
  assert.equal(supportsExperimentalT8171StartupRecovery(child, { ...route!, peer: { ...route!.peer, deviceType: 27 } }, true, true), false);
  assert.equal(supportsExperimentalT8171StartupRecovery(child, route, true, false), false);
  assert.equal(supportsExperimentalT8171StartupRecovery(child, route, false, true), false);
});

test("T8171 replaces one stalled undecodable source only after it has closed", async context => {
  const f = await fixture(context, true, "T8171");
  f.control.bootstrap = false;
  let release!: () => void;
  f.control.teardown = new Promise<void>(resolve => { release = resolve; f.control.release = resolve; });
  const start = f.provider.startStream("camera"); await flush();
  const facts = f.sessions[0]!.stats;
  for (const [delay, normalizedFrames] of [[4500, 1], [1250, 16], [2800, 17]] as const) {
    context.mock.timers.tick(delay);
    facts.videoFrames = facts.videoOutputFrames = normalizedFrames;
    context.mock.timers.tick(50);
  }
  context.mock.timers.tick(3299); await flush();
  assert.deepEqual(f.order, ["start"]);
  context.mock.timers.tick(1); await flush();
  assert.deepEqual(f.order, ["start", "close", "wait"]);
  assert.equal(f.published.length, 0);
  f.control.video = true; f.control.bootstrap = true; release(); await start;
  assert.equal(f.sessions.length, 2);
  assert.equal(f.published[0]?.[1], f.sessions[1]!.output);
});

test("T8171 does not retry a second stalled startup", async context => {
  const f = await fixture(context, true, "T8171");
  f.control.video = true; f.control.bootstrap = false;
  const start = f.provider.startStream("camera"); await flush();
  context.mock.timers.tick(12000); await flush();
  context.mock.timers.tick(8000); await start;
  assert.equal(f.sessions.length, 2);
});

for (const reason of ["disabled", "guest", "silent", "decoder-ready", "sibling"] as const) {
  test(`T8171 keeps its original source when ${reason}`, async context => {
    const f = await fixture(context, reason !== "disabled", "T8171");
    if (reason === "guest") context.mock.method(MegaClient.prototype, "isAuthenticatedUser", () => false);
    if (reason === "sibling") {
      f.control.video = true;
      await f.provider.startStream("sibling");
    }
    f.control.video = reason !== "silent";
    f.control.bootstrap = reason === "decoder-ready";
    const start = f.provider.startStream("camera"); await flush();
    context.mock.timers.tick(12000); await start;
    assert.equal(f.sessions.length, reason === "sibling" ? 2 : 1);
    assert.equal(f.order.includes("close"), false);
  });
}


test("T8210 HomeBase 3 recovery requires the exact timeout-result and stop route", () => {
  const peer = { model: "T8030", deviceType: 18, adminUserId: "owner" };
  const route = { homeBaseAttached: true, peer } as Parameters<typeof supportsExperimentalT8210Hb3StartupRecovery>[1];
  const child = { model: "T8210", deviceType: 7, channel: 4, adminUserId: "owner" };
  assert.equal(supportsExperimentalT8210Hb3StartupRecovery(child, route, true, true), true);
  for (const change of [{ channel: 3 }, { model: "T8210X" }, { deviceType: 8 }, { adminUserId: "guest" }]) {
    assert.equal(supportsExperimentalT8210Hb3StartupRecovery({ ...child, ...change }, route, true, true), false);
  }
  assert.equal(supportsExperimentalT8210Hb3StartupRecovery(child, route, false, true), false);
  assert.equal(supportsExperimentalT8210Hb3StartupRecovery(child, route, true, false), false);
});

test("T8210 retries a reported wait timeout once after the old connection closes", async context => {
  const f = await fixture(context, true, "T8210", false, true);
  f.control.result = -108;
  let release!: () => void;
  f.control.teardown = new Promise<void>(resolve => { release = resolve; f.control.release = resolve; });
  const start = f.provider.startStream("camera");
  await flush();
  context.mock.timers.tick(6000);
  await flush();
  assert.deepEqual(f.order, ["start", "close", "wait"]);
  assert.equal(f.published.length, 0);
  release();
  await flush();
  context.mock.timers.tick(6000);
  await start;
  assert.equal(f.sessions.length, 2);
  assert.equal(f.published[0]?.[1], f.sessions[1]!.output);
});

for (const reason of ["unknown reply", "declined", "audio", "video", "guest", "sibling"] as const) {
  test(`T8210 does not replace a connection with ${reason}`, async context => {
    const f = await fixture(context, true, "T8210", false, true);
    if (reason === "guest") context.mock.method(MegaClient.prototype, "isAuthenticatedUser", () => false);
    f.control.result = reason === "unknown reply" ? -204 : reason === "declined" ? -117 : -108;
    f.control.video = reason === "video";
    f.control.audio = reason === "audio";
    const start = f.provider.startStream("camera");
    await flush();
    if (reason === "sibling") await f.provider.startStream("sibling");
    context.mock.timers.tick(6000);
    await start;
    assert.equal(f.sessions.length, reason === "sibling" ? 2 : 1);
    assert.equal(f.order.includes("close"), false);
  });
}
