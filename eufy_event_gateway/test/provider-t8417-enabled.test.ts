/**
 * Exercises the exact T8417 enablement trial through provider-owned confirmation.
 * Test-owned inventory and sessions forbid network activity and physical writes.
 * Synthetic keys and sockets verify encryption, admission and unknown outcomes.
 */
import { Socket } from "node:dgram";
import { safeInventoryReads } from "../src/provider/inventory-normalization.js";
import assert from "node:assert/strict";
import { createCipheriv, createECDH, createHmac, createDecipheriv } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { beforeEach, type TestContext } from "node:test";
import { MegaClient } from "../src/mega/client.js";
import { MegaPushReceiver } from "../src/mega/push.js";
import { EufyProvider } from "../src/provider/eufy-provider.js";
import type { ProviderEvents } from "../src/provider/provider.js";
import { cameraSettingProfile, readCameraSetting, type CameraSettingChange } from "../src/provider/camera-settings.js";
import type { ModelControlRoute } from "../src/provider/model-control-trials.js";
import { buildC31CameraInfoQueryPayload, buildReviewedCameraSettingPayload, FirstPartyPpcsSession } from "../src/stream/first-party-ppcs.js";

beforeEach(context => { (context as TestContext).mock.method(globalThis, "fetch", async () => { throw Error("Network forbidden"); }); });

const route: ModelControlRoute = { model: "T8417", deviceType: 105, peerModel: "T8417", peerDeviceType: 105,
  homeBaseAttached: false, selfPeer: true, channel: 0 };

/** Own a synthetic T8417's privacy parameter and refuse external traffic. */
async function fixture(context: TestContext, options: { optIn?: boolean; owner?: boolean; apiAuth?: boolean; missing?: boolean; shared?: boolean; memberType?: number; attached?: boolean; model?: string; failure?: "local-cloud" | "stale" } = {}) {
  const directory = await mkdtemp(join(tmpdir(), "t8417-enabled-"));
  let privacy = 0, writes = 0, stops = 0, reads = 0;
  let cachedReads: Record<string, unknown> = {};
  const originalSet = Map.prototype.set;
  context.mock.method(Map.prototype, "set", function(this: Map<unknown, unknown>, key: unknown, value: unknown) {
    if (key === "synthetic-t8417" && value && typeof value === "object" && "reads" in value) cachedReads = (value as { reads: Record<string, unknown> }).reads;
    return originalSet.call(this, key, value);
  });
  /** Return only the current synthetic privacy observation. */
  const params = () => options.missing ? [] : [{ param_type: 6250, param_value: `${privacy}` }];
  const network = context.mock.method(globalThis, "fetch", async () => { throw Error("Network forbidden"); });
  context.mock.method(MegaClient.prototype, "connect", async () => ({ state: "authenticated" }));
  context.mock.method(MegaClient.prototype, "isAuthenticatedUser", (id: string) => options.owner !== false && id === (options.shared ? "shared-admin" : "synthetic-owner"));
  context.mock.method(MegaClient.prototype, "authenticatedBinding", () => () => true);
  context.mock.method(MegaClient.prototype, "inventory", async () => { if (writes && options.failure === "local-cloud") throw Error("Cloud unavailable"); return ({ devices: [
    { device_sn: "synthetic-t8417", device_model: options.model ?? "T8417", device_type: 105, category: "eufy_security",
      ...(options.attached ? { station_sn: "homebase", parent_sn: "homebase" } : {}), device_channel: options.attached ? 1 : 0, p2p_did: "TEST-12345678-TEST", p2p_conn: "synthetic", member: { admin_user_id: "synthetic-owner", ...(options.shared ? { member_user_id: "shared-admin", member_type: options.memberType ?? 1 } : {}) }, params: params() },
    ...(options.attached ? [{ device_sn: "homebase", device_model: "T8030", device_type: 18, category: "eufy_security", p2p_did: "TEST-12345678-TEST", p2p_conn: "synthetic", member: { admin_user_id: "synthetic-owner" } }] : []),
  ] }); });
  context.mock.method(MegaClient.prototype, "dskKeys", async () => ({ "synthetic-t8417": { key: "synthetic-key", expiresAt: null } }));
  context.mock.method(MegaPushReceiver.prototype, "start", async () => {});
  context.mock.method(FirstPartyPpcsSession.prototype, "start", async () => {});
  context.mock.method(FirstPartyPpcsSession.prototype, "readCameraInfo", async () => { reads++; if (writes && options.failure === "local-cloud") throw Error("Local unavailable"); return params(); });
  context.mock.method(FirstPartyPpcsSession.prototype, "waitUntilClosed", async () => {});
  context.mock.method(FirstPartyPpcsSession.prototype, "close", function(this: FirstPartyPpcsSession) { stops++; this.output.end(); });
  context.mock.method(FirstPartyPpcsSession.prototype, "writeReviewedCameraSetting", async (change: CameraSettingChange, selected: ModelControlRoute, dispatch: () => void) => {
    assert.equal(change.setting, "cameraEnabled"); assert.equal(selected.model, "T8417"); dispatch(); writes++;
    if (!options.failure) privacy = change.value ? 0 : 1;
  });
  const identities = new Map<string, Parameters<ProviderEvents["camera"]>[0]>();
  const events = new Proxy({ camera: (value: Parameters<ProviderEvents["camera"]>[0]) => identities.set(value.serial, value) },
    { get: (target, key) => Reflect.get(target, key) ?? (() => {}) }) as unknown as ProviderEvents;
  const provider = new EufyProvider({ username: "synthetic", password: "synthetic", country: "AU", persistentDirectory: directory,
    maxStreamSeconds: 120, experimentalModelControls: options.optIn !== false, apiAuthenticationConfigured: options.apiAuth !== false });
  context.after(async () => { await provider.close(); assert.equal(network.mock.callCount(), 0); await rm(directory, { recursive: true, force: true }); });
  await provider.start(events);
  return { provider, identities, writes: () => writes, stops: () => stops, reads: () => reads, cachedReads: () => cachedReads };
}

/** Deliver a synthetic XZYH frame through the real session's socket listener. */
function deliver(socket: Socket, command: number, payload: Buffer, sign = 0, sequence = 0, channel = 0, ack = false, reserved = 0): void {
  const frame = Buffer.alloc(16);
  frame.write("XZYH");
  frame.writeUInt16LE(command, 4);
  frame.writeUInt32LE(payload.length, 6);
  frame[12] = channel;
  frame[13] = sign;
  frame[14] = ack ? 1 : 0;
  frame[15] = reserved;
  const header = Buffer.from([0xf1, 0xd0, 0, 0, 0xd1, 0, 0, 0]);
  header.writeUInt16BE(sequence, 6);
  socket.emit("message", Buffer.concat([header, frame, payload]), { address: "127.0.0.1", port: 12345 });
}

/** Negotiate a real synthetic level-two key on a standalone T8417 session without network access. */
async function peer(context: TestContext, purpose: "media" | "control" | "passive" | undefined, options: Partial<{
  channel: number;
  homeBaseAttached: boolean;
  cameraModel: string;
  cameraDeviceType: number;
  stationModel: string;
  stationDeviceType: number;
}> = {}) {
  let socket!: Socket;
  const sent: Buffer[] = [];
  context.mock.method(Socket.prototype, "bind", function(this: Socket) {
    socket = this;
    queueMicrotask(() => this.emit("message", Buffer.from([0xf1, 0x42, 0, 0]), { address: "127.0.0.1", port: 12345 }));
    return this;
  });
  context.mock.method(Socket.prototype, "send", function(data: Buffer) { sent.push(Buffer.from(data)); });
  context.mock.method(Socket.prototype, "close", function(this: Socket) { return this; });
  const recipient = createECDH("prime256v1"); recipient.setPrivateKey(Buffer.alloc(32, 1));
  const ephemeral = createECDH("prime256v1"); ephemeral.setPrivateKey(Buffer.alloc(32, 2));
  const shared = ephemeral.computeSecret(recipient.getPublicKey()), label = Buffer.from("ECIES");
  /** Derive synthetic ECIES key material with the production labels. */
  const hmac = (key: Buffer, data: Buffer): Buffer => createHmac("sha256", key).update(data).digest();
  let previous: Buffer<ArrayBufferLike> = label, derived: Buffer<ArrayBufferLike> = Buffer.alloc(0);
  while (derived.length < 48) { previous = hmac(shared, previous); derived = Buffer.concat([derived, hmac(shared, Buffer.concat([previous, label]))]); }
  const key = Buffer.alloc(32, 9), envelope = Buffer.alloc(129), iv = Buffer.alloc(16, 3);
  ephemeral.getPublicKey(undefined, "compressed").copy(envelope); iv.copy(envelope, 33);
  const wrap = createCipheriv("aes-128-cbc", derived.subarray(0, 16), iv); Buffer.concat([wrap.update(key), wrap.final()]).copy(envelope, 49);
  const plain = Buffer.alloc(144); plain.writeUInt16LE(1); envelope.copy(plain, 4);
  const legacy = createCipheriv("aes-128-ecb", Buffer.from("1234567-12345678"), null); legacy.setAutoPadding(false);
  const session = new FirstPartyPpcsSession({
    stationSerial: "SYNTHETIC1234567",
    p2pDid: "TEST-12345678-TEST",
    appConnection: "",
    dskKey: "synthetic",
    channel: options.channel ?? 0,
    homeBaseAttached: options.homeBaseAttached ?? false,
    cameraModel: options.cameraModel ?? "T8417",
    cameraDeviceType: options.cameraDeviceType ?? 105,
    stationModel: options.stationModel ?? "T8417",
    stationDeviceType: options.stationDeviceType ?? 105,
    accountId: "synthetic-account",
    ...(purpose ? { purpose } : {}),
    resolveCipherKey: async () => recipient.getPrivateKey().toString("hex"),
  });
  await session.start();
  /** Release the synthetic key after verifying dispatch waits. */
  const negotiate = async () => {
    deliver(socket, 1100, Buffer.concat([legacy.update(plain), legacy.final()]), 1);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(session.stats.level2, 1);
  };
  return { session, socket, sent, negotiate };
}


for (const value of [false, true]) test(`T8417 encrypted absolute enablement: ${value}`, () => {
  const key = Buffer.alloc(32, 5);
  const frame = buildReviewedCameraSettingPayload({ setting: "cameraEnabled", value }, route, "synthetic-owner", key, 1, 1791464400000);
  const encrypted = frame.payload.subarray(10), decipher = createDecipheriv("aes-256-gcm", key, encrypted.subarray(16, 28));
  decipher.setAAD(Buffer.from("eufy security")); decipher.setAuthTag(encrypted.subarray(0, 16));
  assert.equal(frame.command, 1350);
  assert.deepEqual(JSON.parse(Buffer.concat([decipher.update(encrypted.subarray(32)), decipher.final()]).toString()),
    { account_id: "synthetic-owner", cmd: 6250, mChannel: 0, mValue3: 0, payload: { switch: value ? 0 : 1 } });
});

test("T8417 rejects every unqualified route", () => {
  assert.ok(cameraSettingProfile(route, "cameraEnabled"));
  for (const patch of [{ model: "T8417121" }, { deviceType: 104 }, { deviceType: 10035 }, { homeBaseAttached: true },
    { channel: 1 }, { selfPeer: false }, { peerModel: "T8030" }, { peerDeviceType: 18 }]) {
    assert.equal(cameraSettingProfile({ ...route, ...patch }, "cameraEnabled"), null, JSON.stringify(patch));
  }
});

test("T8417 strictly parses privacy and preserves attached legacy precedence", () => {
  for (const [raw, expected] of [["0", true], ["1", false], [true, undefined], [false, undefined], ["2", undefined],
    ["01", undefined], [" 0", undefined], [-1, undefined], [null, undefined]] as const) {
    const rows = [{ param_type: 6250, param_value: raw }];
    assert.equal(readCameraSetting(rows, "T8417", 105, true, "cameraEnabled"), expected);
    assert.equal(safeInventoryReads(rows, 105, "T8417", true).enabled, expected);
  }
  for (const rows of [[], [{ param_type: 1035, param_value: "0" }],
    [{ param_type: 6250, param_value: "0" }, { param_type: 6250, param_value: "1" }]]) {
    assert.equal(readCameraSetting(rows, "T8417", 105, true, "cameraEnabled"), undefined);
    assert.equal(safeInventoryReads(rows, 105, "T8417", true).enabled, undefined);
  }
  for (const [open, enabled] of [["1", true], ["0", false]] as const) {
    assert.equal(safeInventoryReads([{ param_type: 2001, param_value: open }, { param_type: 1035, param_value: open }], 105, "T8417", false).enabled, enabled);
  }
  assert.equal(safeInventoryReads([{ param_type: 1035, param_value: "0" }], 105, "T8417", false).enabled, true);
  assert.equal(safeInventoryReads([{ param_type: 1035, param_value: "1" }], 105, "T8417", false).enabled, false);
});

test("T8417 info waits for L2 then queries station channel 255", async context => {
  const f = await peer(context, "control");
  /** Select only camera-info commands from the synthetic socket. */
  const commands = () => f.sent.filter(packet => { const offset = packet.indexOf("XZYH"); return offset >= 0 && packet.readUInt16LE(offset + 4) === 1103; });
  const pending = f.session.readCameraInfo(); void pending.catch(() => {});
  try {
    await new Promise(resolve => setImmediate(resolve)); assert.equal(commands().length, 0);
    await f.negotiate();
    for (let attempt = 0; attempt < 10 && commands().length === 0; attempt += 1) {
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    assert.equal(commands().length, 1);
    const packet = commands()[0]!, offset = packet.indexOf("XZYH");
    assert.equal(packet[offset + 12], 255);
    assert.deepEqual(packet.subarray(offset + 6), buildC31CameraInfoQueryPayload());
  } finally { f.session.close(); await assert.rejects(pending); }
});

for (const patch of [{ cameraModel: "T8417121" }, { cameraDeviceType: 104 }, { stationModel: "T8030" }, { homeBaseAttached: true }, { channel: 1 }]) {
  test(`T8417 privacy refuses mismatched session ${JSON.stringify(patch)}`, async context => {
    const f = await peer(context, "control", patch); let writes = 0;
    try { await assert.rejects(f.session.writeReviewedCameraSetting({ setting: "cameraEnabled", value: false }, route, () => { writes++; })); assert.equal(writes, 0); }
    finally { f.session.close(); }
  });
}

for (const shared of [false, true]) test(`T8417 confirmed owner/shared admin flow: ${shared}`, async context => {
  const f = await fixture(context, { shared });
  assert.equal(f.identities.get("synthetic-t8417")?.enableControlSupported, true);
  assert.equal((await f.provider.setCameraEnabled("synthetic-t8417", false)).enabled, false);
  assert.equal(f.writes(), 1); assert.equal(f.reads(), 2); assert.ok(f.stops() > 0);
  assert.equal((await f.provider.setCameraEnabled("synthetic-t8417", true)).enabled, true);
  assert.equal(f.writes(), 2); assert.equal(f.reads(), 4);
});

for (const options of [{ optIn: false }, { apiAuth: false }, { owner: false }, { shared: true, memberType: 3 }, { missing: true }, { attached: true }, { model: "T8417121" }]) {
  test(`T8417 gate refuses ${JSON.stringify(options)}`, async context => {
    const f = await fixture(context, options);
    assert.equal(f.identities.get("synthetic-t8417")?.enableControlSupported, false);
    await assert.rejects(f.provider.setCameraEnabled("synthetic-t8417", false)); assert.equal(f.writes(), 0);
  });
}

test("T8417 active stream survives refused enablement", async context => {
  const f = await fixture(context); await f.provider.startStream("synthetic-t8417"); const stopped = f.stops();
  await assert.rejects(f.provider.setCameraEnabled("synthetic-t8417", false));
  assert.equal(f.writes(), 0); assert.equal(f.stops(), stopped);
});

for (const failure of ["local-cloud", "stale"] as const) test(`T8417 unknown outcome clears both cached fields: ${failure}`, async context => {
  const f = await fixture(context, { failure });
  assert.equal(f.cachedReads().privacy6250Value, 0);
  // Advance only confirmation sleeps; preserve deadline timers and provider cleanup.
  const timeout = globalThis.setTimeout;
  context.mock.method(globalThis, "setTimeout", ((callback: (...args: unknown[]) => void, milliseconds?: number, ...args: unknown[]) =>
    timeout(callback, milliseconds === 2000 ? 0 : milliseconds, ...args)) as typeof setTimeout);
  await assert.rejects(f.provider.setCameraEnabled("synthetic-t8417", false), { code: "outcome_unknown" });
  assert.equal(f.writes(), 1); assert.equal(f.identities.get("synthetic-t8417")?.enabled, null);
  assert.equal(Object.hasOwn(f.cachedReads(), "enabled"), false);
  assert.equal(Object.hasOwn(f.cachedReads(), "privacy6250Value"), false);
});
