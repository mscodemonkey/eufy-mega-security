/**
 * Exercises media-start repair and owned motion at the real UDP boundary.
 * Synthetic peer keys and sockets are test-owned. No account or camera is used.
 */
import { ppcsStreamLogSummary } from "../src/provider/eufy-provider.js";
import { QuickResponseListError } from "../src/provider/quick-responses.js";
import { qualifiedLiveFrameClock, qualifiedS340LiveSource } from "../src/stream/live-frame-clock.js";
import assert from "node:assert/strict";
import { createCipheriv, createDecipheriv, createECDH, createHmac, createPrivateKey, createPublicKey, privateDecrypt, publicEncrypt } from "node:crypto";
import { Socket } from "node:dgram";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import test, { type TestContext } from "node:test";
import { CameraControlAcknowledgementTimeoutError, decodePpcsControlRecord, FirstPartyPpcsSession, type PpcsCameraOptions } from "../src/stream/first-party-ppcs.js";
import { ppcsSourceDiagnostic } from "../src/diagnostics/ppcs-source-diagnostic.js";
import { RawHistory, decodeRawSegment, setRawHistory } from "../src/diagnostics/raw-history.js";
import { GatewayState } from "../src/domain/gateway-state.js";
import { LiveStreamManager } from "../src/stream/live-stream-manager.js";

/** Own an encrypted synthetic trace and retire its sink after the socket fixture. */
async function stageHistory(context: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "s340-media-stage-"));
  const history = new RawHistory({ directory, reserveBytes: 1, buildFingerprint: "a".repeat(64) });
  await history.initialize();
  setRawHistory(history);
  context.after(async () => {
    context.mock.timers.reset(); setRawHistory(undefined); await history.close();
    await rm(directory, { recursive: true, force: true });
  });
  return async () => {
    await history.flush();
    const key = await readFile(join(directory, "key"));
    const rows: { boundary: string; connection: string; direction: string; bytes: string; metadata?: Record<string, unknown> }[] = [];
    for (const file of await history.files()) {
      const decoded = decodeRawSegment(await readFile(join(directory, file.name)), key);
      assert.equal(decoded.incompleteTail, false);
      rows.push(...decoded.records as typeof rows);
    }
    return rows;
  };
}

/** Encode one synthetic encrypted gateway key using the session's public wire contract. */
function gateway(cipherId = 1): Buffer {
  const recipient = createECDH("prime256v1"); recipient.setPrivateKey(Buffer.alloc(32, 1));
  const ephemeral = createECDH("prime256v1"); ephemeral.setPrivateKey(Buffer.alloc(32, 2));
  const shared = ephemeral.computeSecret(recipient.getPublicKey());
  const label = Buffer.from("ECIES");
  const hmac = (data: Buffer): Buffer => createHmac("sha256", shared).update(data).digest();
  let previous: Buffer<ArrayBufferLike> = label;
  let derived: Buffer<ArrayBufferLike> = Buffer.alloc(0);
  while (derived.length < 48) {
    previous = hmac(previous);
    derived = Buffer.concat([derived, hmac(Buffer.concat([previous, label]))]);
  }
  const plain = Buffer.alloc(144); plain.writeUInt16LE(cipherId);
  ephemeral.getPublicKey(undefined, "compressed").copy(plain, 4);
  const iv = Buffer.alloc(16, 3); iv.copy(plain, 37);
  const wrap = createCipheriv("aes-128-cbc", derived.subarray(0, 16), iv);
  Buffer.concat([wrap.update(Buffer.alloc(32, 9)), wrap.final()]).copy(plain, 53);
  const cipher = createCipheriv("aes-128-ecb", Buffer.from("1234567-12345678"), null);
  cipher.setAutoPadding(false);
  return Buffer.concat([cipher.update(plain), cipher.final()]);
}

/** Own a synthetic CAM_ID handshake, inbound frames, packet loss and fake time. */
async function peer(context: TestContext, attached = true, model = "T8113-Z", purpose: "media" | "control" | "passive" | "default" = "media", stationModel = "T8010", startupDeadlineMilliseconds?: number, channelOverride?: number, deviceTypeOverride?: number | null, options: Partial<PpcsCameraOptions> = {}) {
  let socket!: Socket;
  const inbound = new Map<number, number>();
  const sent: Buffer[] = [];
  context.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: 1800000000000 });
  context.mock.method(Socket.prototype, "bind", function (this: Socket) {
    socket = this;
    queueMicrotask(() => this.emit("message", Buffer.from([0xf1, 0x42, 0, 0]), { address: "127.0.0.1", port: 12345 }));
    return this;
  });
  context.mock.method(Socket.prototype, "send", (packet: Buffer) => { sent.push(Buffer.from(packet)); });
  context.mock.method(Socket.prototype, "close", function (this: Socket) { return this; });
  const session = new FirstPartyPpcsSession({ stationSerial: "SYNTHETIC1234567", p2pDid: "TEST-12345678-TEST",
    appConnection: "", dskKey: "synthetic", channel: channelOverride ?? (attached ? 1 : 0), homeBaseAttached: attached, stationModel,
    ...(startupDeadlineMilliseconds === undefined ? {} : { startupDeadlineMilliseconds }),
    ...(purpose === "default" ? {} : { purpose }), cameraModel: model,
    ...(deviceTypeOverride !== undefined
      ? { cameraDeviceType: deviceTypeOverride }
      : model === "T8171" ? { cameraDeviceType: 88 } : {}),
    accountId: "synthetic-owner", maxSeconds: 120,
    resolveCipherKey: async () => Buffer.alloc(32, 1).toString("hex"), ...options });
  const receive = (packet: Buffer, port = 12345, address = "127.0.0.1") => socket.emit("message", packet, { address, port });
  const frame = (command: number, payload: Buffer, channel = 1, result = false, sign = 0, type = 0, magic = 0) => {
    const packet = Buffer.alloc(24 + payload.length);
    packet.set([0xf1, 0xd0], 0); packet.writeUInt16BE(packet.length - 4, 2);
    packet.set([0xd1, type], 4);
    const sequence = inbound.get(type) ?? 0; packet.writeUInt16BE(sequence, 6); inbound.set(type, sequence + 1);
    packet.write("XZYH", 8); packet.writeUInt16LE(command, 12); packet.writeUInt32LE(payload.length, 14);
    packet[18] = magic; packet[20] = channel; packet[21] = sign; packet[22] = result ? 1 : 0;
    payload.copy(packet, 24); receive(packet);
  };
  const ack = (sequence: number, variant = "valid") => {
    const packet = Buffer.from([0xf1, 0xd1, 0, 6, 0xd1, 0, 0, 1, 0, 0]);
    packet.writeUInt16BE(sequence, 8);
    if (variant === "channel") packet[5] = 1;
    if (variant === "length") packet[3] = 5;
    if (variant === "count") packet[7] = 0;
    receive(packet, variant === "peer" ? 12346 : 12345);
  };
  const negotiate = async (cipherId = 1) => { frame(1100, gateway(cipherId), 0, false, 1); await new Promise(resolve => setImmediate(resolve)); };
  const video = (channel = 1, format?: { width: number; height: number; timestamp: number; keyframe?: boolean },
    data = Buffer.from("000000016742001e898b600000000168ce3c8000000001658884000000010940", "hex")) => {
    const header = Buffer.alloc(22); header.writeUInt32LE(data.length); header[4] = 1; header[5] = 1;
    if (format) {
      header[4] = format.keyframe === false ? 0 : 1;
      header.writeInt16LE(format.width, 10); header.writeInt16LE(format.height, 12);
      header.writeUInt32LE(format.timestamp, 14);
    }
    frame(1300, Buffer.concat([header, data]), channel);
  };
  await session.start();
  return { session, sent, frame, ack, negotiate, video, receive };
}

test("T8210 HB3 media emits only clear valid AAC from its selected child", async context => {
  const f = await peer(context, true, "T8210", "media", "T8030", undefined, 2, 7);
  const output: Buffer[] = [];
  f.session.audioOutput.on("data", chunk => output.push(Buffer.from(chunk)));
  const adts = Buffer.from([0xff, 0xf1, 0x60, 0x40, 0x01, 0x1f, 0xfc, 0x00]);
  const header = Buffer.alloc(16); header.writeUInt32LE(adts.length);
  const audio = Buffer.concat([header, adts]);
  try {
    await f.negotiate();
    f.frame(1301, audio, 1);
    f.frame(1301, audio, 2, false, 1);
    f.frame(1301, Buffer.alloc(24), 2);
    assert.equal(output.length, 0);
    f.frame(1301, audio, 2);
    assert.deepEqual(output, [adts]);
    assert.equal(f.session.stats.foreignAudioFrames, 1);
    assert.equal(f.session.stats.audioProtectedFrames, 1);
    assert.equal(f.session.stats.audioAdtsFrames, 1);
  } finally { f.session.close(); }
});

test("T8113-Z HB3 media emits only clear valid AAC from its selected child", async context => {
  const f = await peer(context, true, "T8113-Z", "media", "T8030", undefined, 2, 8);
  const output: Buffer[] = [];
  f.session.audioOutput.on("data", chunk => output.push(Buffer.from(chunk)));
  const adts = Buffer.from([0xff, 0xf1, 0x60, 0x40, 0x01, 0x1f, 0xfc, 0x00]);
  const header = Buffer.alloc(16); header.writeUInt32LE(adts.length);
  const audio = Buffer.concat([header, adts]);
  try {
    await f.negotiate();
    f.frame(1301, audio, 1);
    f.frame(1301, audio, 2, false, 1);
    f.frame(1301, Buffer.alloc(24), 2);
    assert.equal(output.length, 0);
    f.frame(1301, audio, 2);
    assert.deepEqual(output, [adts]);
    assert.equal(f.session.stats.foreignAudioFrames, 1);
    assert.equal(f.session.stats.audioProtectedFrames, 1);
    assert.equal(f.session.stats.audioAdtsFrames, 1);
  } finally { f.session.close(); }
});

test("T8113-Z HB2 media emits only clear valid AAC from its selected child", async context => {
  const f = await peer(context, true, "T8113-Z", "media", "T8010", undefined, 2, 8);
  const output: Buffer[] = [];
  f.session.audioOutput.on("data", chunk => output.push(Buffer.from(chunk)));
  const adts = Buffer.from([0xff, 0xf1, 0x60, 0x40, 0x01, 0x1f, 0xfc, 0x00]);
  const header = Buffer.alloc(16); header.writeUInt32LE(adts.length);
  const audio = Buffer.concat([header, adts]);
  try {
    await f.negotiate();
    f.frame(1301, audio, 1);
    f.frame(1301, audio, 2, false, 1);
    f.frame(1301, Buffer.alloc(24), 2);
    assert.equal(output.length, 0);
    f.frame(1301, audio, 2);
    assert.deepEqual(output, [adts]);
    assert.equal(f.session.stats.foreignAudioFrames, 1);
    assert.equal(f.session.stats.audioProtectedFrames, 1);
    assert.equal(f.session.stats.audioAdtsFrames, 1);
  } finally { f.session.close(); }
});

test("T8210 audio remains excluded on an unverified HomeBase 2 route", async context => {
  const f = await peer(context, true, "T8210", "media", "T8010", undefined, 2, 7);
  const output: Buffer[] = [];
  f.session.audioOutput.on("data", chunk => output.push(Buffer.from(chunk)));
  const audio = Buffer.alloc(24); audio.writeUInt32LE(8);
  audio.set([0xff, 0xf1, 0x60, 0x40, 0x01, 0x1f, 0xfc, 0x00], 16);
  try {
    await f.negotiate();
    f.frame(1301, audio, 2);
    assert.equal(f.session.stats.audioAdtsFrames, 1);
    assert.equal(output.length, 0);
  } finally { f.session.close(); }
});

test("T8171 acknowledged startup leaves a slow encoder alive until its first frame", async context => {
  const f = await peer(context, true, "T8171", "media", "T8030");
  try {
    await f.negotiate();
    f.ack(f.sent.at(-1)!.readUInt16BE(6));
    const firstFrame = setTimeout(() => f.video(), 6500);
    try {
      context.mock.timers.tick(5000);
      assert.equal(f.session.stats.mediaStopAttempts, 0);
      assert.equal(f.session.stats.mediaStartAttempts, 1);
      context.mock.timers.tick(1500);
      assert.ok(f.session.stats.videoOutputFrames > 0);
      assert.equal(f.session.stats.closeReason, "open");
      context.mock.timers.tick(8500);
      assert.equal(f.session.stats.mediaStartAttempts, 1);
    } finally { clearTimeout(firstFrame); }
  } finally { f.session.close(); }
});

test("an acknowledged start with early delta frames keeps waiting for its first decodable picture", async context => {
  const f = await peer(context, true, "T8171", "media", "T8030");
  try {
    await f.negotiate();
    f.ack(f.sent.at(-1)!.readUInt16BE(6));
    context.mock.timers.tick(3_000);
    f.video(1, { width: 1920, height: 1080, timestamp: 1, keyframe: false },
      Buffer.from("00000001418884000000010940", "hex"));
    assert.ok(f.session.stats.videoOutputFrames > 0);
    assert.equal(f.session.stats.videoNalTypes.includes(5), false);
    context.mock.timers.tick(16_000);
    assert.equal(f.session.stats.mediaStopAttempts, 0);
    assert.equal(f.session.stats.mediaStartAttempts, 1);
    f.video();
    assert.ok(f.session.stats.videoNalTypes.includes(5));
    context.mock.timers.tick(1_001);
    assert.equal(f.session.stats.closeReason, "open");
  } finally { f.session.close(); }
});

test("standalone T8123 delta-only video reaches the first-picture deadline", async context => {
  const f = await peer(context, false, "T8123", "media", "T8123", undefined, 0, 61);
  try {
    context.mock.timers.tick(3_000);
    const outputFrames = f.session.stats.videoOutputFrames;
    f.video(0, { width: 1920, height: 1080, timestamp: 1, keyframe: false },
      Buffer.from("00000001418884000000010940", "hex"));
    assert.ok(f.session.stats.videoOutputFrames > outputFrames);
    assert.equal(f.session.stats.videoDecoderReady, false);
    context.mock.timers.tick(16_999);
    assert.equal(f.session.stats.closeReason, "open");
    context.mock.timers.tick(2);
    assert.equal(f.session.stats.closeReason, "first_frame_timeout");
  } finally {
    f.session.close();
  }
});

test("standalone T8123 stays open when decoder startup completes before the deadline", async context => {
  const f = await peer(context, false, "T8123", "media", "T8123", undefined, 0, 61);
  try {
    context.mock.timers.tick(19_000);
    assert.equal(f.session.stats.videoDecoderReady, false);
    f.video(0);
    assert.ok(f.session.stats.videoOutputFrames > 0);
    assert.equal(f.session.stats.videoDecoderReady, true);
    context.mock.timers.tick(1_001);
    assert.equal(f.session.stats.closeReason, "open");
  } finally {
    f.session.close();
  }
});

test("T8171 without a valid start ACK retains datagram repair and startup recovery", async context => {
  const f = await peer(context, true, "T8171", "media", "T8030");
  try {
    await f.negotiate();
    f.ack(f.sent.at(-1)!.readUInt16BE(6), "peer");
    context.mock.timers.tick(150);
    assert.ok(f.session.stats.mediaStartRetransmitted > 0);
    context.mock.timers.tick(4850);
    assert.equal(f.session.stats.mediaStartAcknowledged, 0);
    assert.equal(f.session.stats.mediaStopAttempts, 1);
    context.mock.timers.tick(250);
    assert.equal(f.session.stats.mediaStartAttempts, 2);
  } finally { f.session.close(); }
});

test("an acknowledged T8171 start still fails at its original first-frame deadline", async context => {
  const f = await peer(context, true, "T8171", "media", "T8030");
  try {
    await f.negotiate();
    f.ack(f.sent.at(-1)!.readUInt16BE(6));
    context.mock.timers.tick(19999);
    assert.equal(f.session.stats.closeReason, "open");
    assert.equal(f.session.stats.mediaStopAttempts, 0);
    context.mock.timers.tick(1);
    assert.equal(f.session.stats.closeReason, "first_frame_timeout");
    assert.equal(f.session.stats.videoOutputFrames, 0);
    assert.equal(f.session.stats.mediaStartAttempts, 1);
    assert.equal(f.session.stats.mediaStopAttempts, 1);
  } finally { f.session.close(); }
});

test("an IDR continuation cannot disarm the T8171 first-picture deadline", async context => {
  const f = await peer(context, true, "T8171", "media", "T8030");
  try {
    await f.negotiate();
    f.ack(f.sent.at(-1)!.readUInt16BE(6));
    context.mock.timers.tick(3_000);
    f.video(1, undefined, Buffer.from("000000016742001e898b600000000168ce3c8000000001654084000000010940", "hex"));
    assert.ok(f.session.stats.videoNalTypes.includes(5));
    const delta = Buffer.from("00000001418884000000010940", "hex");
    context.mock.timers.tick(9_000);
    f.video(1, undefined, delta);
    context.mock.timers.tick(6_000);
    f.video(1, undefined, delta);
    context.mock.timers.tick(1_999);
    assert.equal(f.session.stats.closeReason, "open");
    context.mock.timers.tick(1);
    assert.equal(f.session.stats.closeReason, "first_frame_timeout");
  } finally { f.session.close(); }
});

test("closing an acknowledged T8171 startup stops once and retires its timers", async context => {
  const f = await peer(context, true, "T8171", "media", "T8030");
  try {
    await f.negotiate();
    f.ack(f.sent.at(-1)!.readUInt16BE(6));
    context.mock.timers.tick(7500);
    assert.equal(f.session.stats.mediaStopAttempts, 0);
    f.session.close();
    assert.equal(f.session.stats.mediaStopAttempts, 1);
    const closedCount = f.sent.length;
    context.mock.timers.tick(30000);
    assert.equal(f.sent.length, closedCount);
  } finally { f.session.close(); }
});

test("T8171 media-stall recovery remains active after the first real output", async context => {
  const f = await peer(context, true, "T8171", "media", "T8030");
  context.mock.method(performance, "now", () => Date.now());
  try {
    await f.negotiate();
    f.ack(f.sent.at(-1)!.readUInt16BE(6));
    context.mock.timers.tick(6500);
    f.video();
    assert.ok(f.session.stats.videoOutputFrames > 0);
    context.mock.timers.tick(13500);
    assert.equal(f.session.stats.closeReason, "open");
    assert.equal(f.session.stats.mediaStopAttempts, 1);
    context.mock.timers.tick(250);
    assert.equal(f.session.stats.mediaStartAttempts, 2);
    f.ack(f.sent.at(-1)!.readUInt16BE(6));
    f.video();
    assert.equal(f.session.stats.closeReason, "open");
  } finally { f.session.close(); }
});

test("T8171 media-stall recovery follows elapsed time across wall-clock changes", async context => {
  const f = await peer(context, true, "T8171", "media", "T8030");
  const timerNow = Date.now.bind(Date);
  const timerOrigin = timerNow();
  let wallClockOffset = 0;
  context.mock.method(performance, "now", () => timerNow() - timerOrigin);
  context.mock.method(Date, "now", () => timerNow() + wallClockOffset);
  try {
    await f.negotiate();
    f.ack(f.sent.at(-1)!.readUInt16BE(6));
    context.mock.timers.tick(5_000);
    f.video();
    assert.ok(f.session.stats.videoOutputFrames > 0);

    wallClockOffset = 60_000;
    context.mock.timers.tick(5_000);
    assert.equal(f.session.stats.mediaStopAttempts, 0);

    wallClockOffset = -60_000;
    context.mock.timers.tick(5_000);
    assert.equal(f.session.stats.mediaStopAttempts, 1);
    assert.equal(f.session.stats.closeReason, "open");
  } finally { f.session.close(); }
});

for (const [model, station, channel] of [
  ["T8210", "T8030", 4], ["T8113-Z", "T8030", 3], ["T8113-Z", "T8030", 2],
  ["T8113-Z", "T8010", 0], ["T8171", "T8010", 1], ["T8171", "T8030", 2],
  ["T8600", "T8030", 0], ["T8600", "T8030", 1], ["T8600", "T8030", 2],
] as const) {
  test(`acknowledged attached startup waits for the first picture on ${model}/${station}/channel${channel}`, async context => {
    const f = await peer(context, true, model, "media", station, undefined, channel);
    try {
      await f.negotiate();
      f.ack(f.sent.at(-1)!.readUInt16BE(6));
      context.mock.timers.tick(model === "T8600" ? 9600 : 7500);
      assert.equal(f.session.stats.mediaStopAttempts, 0);
      assert.equal(f.session.stats.mediaStartAttempts, 1);
      f.video(channel);
      assert.ok(f.session.stats.videoOutputFrames > 0);
      assert.equal(f.session.stats.closeReason, "open");
    } finally { f.session.close(); }
  });
}

for (const [model, channel] of [["T8210", 4], ["T8113-Z", 3], ["T8600", 0], ["T8600", 1], ["T8600", 2]] as const) {
  test(`acknowledged attached ${model} without video still reaches the existing deadline`, async context => {
    const f = await peer(context, true, model, "media", "T8030", undefined, channel);
    try {
      await f.negotiate();
      f.ack(f.sent.at(-1)!.readUInt16BE(6));
      context.mock.timers.tick(19999);
      assert.equal(f.session.stats.mediaStartAttempts, 1);
      assert.equal(f.session.stats.mediaStopAttempts, 0);
      assert.equal(f.session.stats.closeReason, "open");
      context.mock.timers.tick(1);
      assert.equal(f.session.stats.closeReason, "first_frame_timeout");
      assert.equal(f.session.stats.mediaStopAttempts, 1);
    } finally { f.session.close(); }
  });

  test(`unacknowledged attached ${model} retains repair and startup recovery`, async context => {
    const f = await peer(context, true, model, "media", "T8030", undefined, channel);
    try {
      await f.negotiate();
      f.ack(f.sent.at(-1)!.readUInt16BE(6), "peer");
      context.mock.timers.tick(150);
      assert.ok(f.session.stats.mediaStartRetransmitted > 0);
      context.mock.timers.tick(4850);
      assert.equal(f.session.stats.mediaStartAcknowledged, 0);
      assert.equal(f.session.stats.mediaStopAttempts, 1);
      context.mock.timers.tick(250);
      assert.equal(f.session.stats.mediaStartAttempts, 2);
    } finally { f.session.close(); }
  });
}

for (const [attached, model] of [[true, "T8113-Z"], [false, "T817L"], [false, "T8200"]] as const) {
  test(`repairs the exact live-start datagram for ${model} attached=${attached}`, async context => {
    const f = await peer(context, attached, model);
    try {
      if (attached) await f.negotiate();
      const original = f.sent.at(-1)!;
      const sequence = original.readUInt16BE(6);
      const attempts = f.session.stats.mediaStartAttempts;
      for (const invalid of ["peer", "channel", "length", "count"]) f.ack(sequence, invalid);
      context.mock.timers.tick(150);
      assert.deepEqual(f.sent.at(-1), original);
      assert.equal(f.session.stats.mediaStartAttempts, attempts);
      assert.equal(f.session.stats.mediaStartRetransmitted, 1);
      f.ack(sequence); f.ack(sequence);
      const count = f.sent.length;
      context.mock.timers.tick(150);
      assert.equal(f.sent.length, count);
      assert.equal(f.session.stats.mediaStartAcknowledged, 1);
      f.session.close();
      const closedCount = f.sent.length;
      context.mock.timers.tick(30000);
      assert.equal(f.sent.length, closedCount);
    } finally { f.session.close(); }
  });
}

test("late level-two upgrade preserves repair of the original level-one start", async context => {
  const f = await peer(context, false, "T817L");
  try {
    const original = f.sent.at(-1)!;
    await f.negotiate();
    const upgraded = f.sent.at(-1)!;
    assert.notDeepEqual(upgraded, original);
    context.mock.timers.tick(150);
    assert.deepEqual(f.sent.slice(-2), [original, upgraded]);
    f.ack(original.readUInt16BE(6)); f.ack(upgraded.readUInt16BE(6));
    assert.equal(f.session.stats.mediaStartAcknowledged, 2);
  } finally { f.session.close(); }
});

test("a late attached start defers heartbeat restart until its repair window ends", async context => {
  const f = await peer(context);
  try {
    context.mock.timers.tick(4000);
    await f.negotiate();
    context.mock.timers.tick(1000);
    assert.equal(f.session.stats.mediaStartAttempts, 1);
    assert.equal(f.session.stats.mediaStopAttempts, 0);
    context.mock.timers.tick(2000);
    assert.equal(f.session.stats.mediaStartExpired, 1);
    context.mock.timers.tick(3000);
    assert.equal(f.session.stats.mediaStopAttempts, 1);
    context.mock.timers.tick(250);
    assert.equal(f.session.stats.mediaStartAttempts, 2);
  } finally { f.session.close(); }
});

test("the exact T8210 HomeBase 3 route receives station heartbeats without restarting child media", async context => {
  const f = await peer(context, true, "T8210", "media", "T8030", undefined, 4, 7);
  try {
    await f.negotiate();
    f.ack(f.sent.at(-1)!.readUInt16BE(6));
    f.video(4);
    const mediaStarts = f.session.stats.mediaStartAttempts;
    context.mock.timers.tick(5000);
    const heartbeat = f.sent.find(packet => packet.length >= 24
      && packet.readUInt16LE(12) === 1139 && packet[20] === 255);
    assert.ok(heartbeat);
    assert.equal(f.session.stats.mediaStartAttempts, mediaStarts);
    assert.equal(f.session.stats.mediaStopAttempts, 0);
  } finally { f.session.close(); }
});

test("attached routes without the exact T8210 identity do not receive station command heartbeats", async context => {
  const f = await peer(context, true, "T8113-Z", "media", "T8030", undefined, 4, 7);
  try {
    await f.negotiate();
    f.ack(f.sent.at(-1)!.readUInt16BE(6));
    f.video(4);
    context.mock.timers.tick(5000);
    assert.equal(f.sent.some(packet => packet.length >= 24 && packet.readUInt16LE(12) === 1139), false);
  } finally { f.session.close(); }
});

test("only delivered requested-channel media cancels a pending attached start", async context => {
  const f = await peer(context);
  try {
    await f.negotiate();
    f.video(2);
    context.mock.timers.tick(150);
    assert.equal(f.session.stats.mediaStartRetransmitted, 1);
    f.video();
    assert.ok(f.session.stats.videoOutputFrames > 0);
    context.mock.timers.tick(150);
    assert.equal(f.session.stats.mediaStartRetransmitted, 1);
  } finally { f.session.close(); }
});

test("owned motion binds results to its channel", async context => {
  const f = await peer(context, true, "T8113-Z", "control");
  try {
    await f.negotiate(); f.video();
    const pending = f.session.writeMotionDetection(false);
    await new Promise(resolve => setImmediate(resolve));
    await assert.rejects(f.session.writeMotionDetection(true), /already has/);
    let finished = false;
    void pending.then(() => { finished = true; });
    f.frame(1011, Buffer.alloc(4), 2, true);
    context.mock.timers.tick(400);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(finished, false);
    f.frame(1011, Buffer.alloc(4), 1, true);
    context.mock.timers.tick(200);
    await pending;
    assert.equal(f.session.stats.closeReason, "open");
  } finally { f.session.close(); }
});

for (const confirmation of [undefined, "fresh-inventory"] as const) {
  test(`motion receipt wait is shorter only for independent inventory confirmation: ${confirmation}`, async context => {
    const f = await peer(context, true, "T8113-Z", "control");
    try {
      await f.negotiate();
      const pending = f.session.writeMotionDetection(false, undefined, confirmation);
      let settled = false;
      const result = assert.rejects(pending, CameraControlAcknowledgementTimeoutError).then(() => { settled = true; });
      await new Promise(resolve => setImmediate(resolve));
      for (let step = 0; step < 4; step += 1) {
        context.mock.timers.tick(200);
        await new Promise(resolve => setImmediate(resolve));
      }
      const commands = () => f.sent.filter(value => {
        const at = value.indexOf(Buffer.from("XZYH"));
        return at >= 0 && value.readUInt16LE(at + 4) === 1011;
      }).length;
      assert.equal(commands(), 3);
      context.mock.timers.tick((confirmation ? 2_000 : 10_000) - 801);
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(settled, false);
      context.mock.timers.tick(1);
      await result;
      assert.equal(commands(), 3);
    } finally { f.session.close(); }
  });
}

for (const afterDispatch of [false, true]) {
  test(`owned closure ${afterDispatch ? "after" : "before"} dispatch has a precise outcome`, async context => {
    const f = await peer(context, true, "T8113-Z", "control");
    await f.negotiate(); f.video();
    const pending = f.session.writeMotionDetection(false);
    const result = assert.rejects(pending, afterDispatch ? CameraControlAcknowledgementTimeoutError : /closed before dispatch/);
    if (afterDispatch) await new Promise(resolve => setImmediate(resolve));
    f.session.close();
    const count = f.sent.length;
    context.mock.timers.tick(500);
    await result;
    assert.equal(f.sent.length, count);
  });
}


test("motion cannot borrow a decoded media-purpose session", async context => {
  const f = await peer(context);
  try {
    await f.negotiate(); f.video();
    await assert.rejects(f.session.writeMotionDetection(false), /requires a control session/);
  } finally { f.session.close(); }
});

test("solo motion also stops its redundant transmissions after retirement", async context => {
  const f = await peer(context, false, "T8171", "control");
  await f.negotiate();
  const pending = assert.rejects(f.session.writeMotionDetection(false), CameraControlAcknowledgementTimeoutError);
  await new Promise(resolve => setImmediate(resolve));
  f.session.close();
  const count = f.sent.length;
  context.mock.timers.tick(500);
  await pending;
  assert.equal(f.sent.length, count);
});

test("logical close cancels media immediately but drains stop and END before releasing UDP", async context => {
  const f = await peer(context);
  await f.negotiate();
  const socketClose = context.mock.method(Socket.prototype, "close", function (this: Socket) { return this; });
  let complete!: (error: Error | null) => void;
  context.mock.method(Socket.prototype, "send", (packet: Buffer, _port: number, _host: string, callback?: (error: Error | null) => void) => {
    f.sent.push(Buffer.from(packet));
    if (callback) complete = callback;
  });
  f.session.close();
  f.session.close();
  assert.equal(f.session.output.writableEnded, true);
  assert.equal(socketClose.mock.callCount(), 0);
  assert.equal(f.sent.at(-2)!.readUInt16LE(12), 1004);
  assert.deepEqual(f.sent.at(-1), Buffer.from([0xf1, 0xf0, 0, 0]));
  const count = f.sent.length;
  complete(null);
  await f.session.waitUntilClosed();
  assert.equal(socketClose.mock.callCount(), 1);
  context.mock.timers.tick(30000);
  assert.equal(f.sent.length, count);
});

test("missing END completion releases the port after a finite local drain deadline", async context => {
  const f = await peer(context, true, "T8113-Z", "control");
  const socketClose = context.mock.method(Socket.prototype, "close", function (this: Socket) { return this; });
  f.session.close();
  context.mock.timers.tick(499);
  assert.equal(socketClose.mock.callCount(), 0);
  context.mock.timers.tick(1);
  await f.session.waitUntilClosed();
  assert.equal(socketClose.mock.callCount(), 1);
});

test("HB2 2C setup repairs the identical initial query until its validated ACK", async context => {
  const f = await peer(context);
  try {
    const original = f.sent.at(-1)!;
    assert.equal(original.readUInt16LE(original.indexOf(Buffer.from("XZYH")) + 4), 1100);
    const sequence = original.readUInt16BE(6);
    const count = f.sent.length;
    context.mock.timers.tick(150);
    assert.equal(f.sent.length, count + 1);
    assert.deepEqual(f.sent.at(-1), original);
    assert.equal(f.session.stats.gatewayInfoRetransmitted, 1);
    for (const invalid of ["peer", "channel", "length", "count"]) f.ack(sequence, invalid);
    context.mock.timers.tick(150);
    assert.equal(f.session.stats.gatewayInfoRetransmitted, 2);
    f.ack(sequence);
    f.ack(sequence);
    context.mock.timers.tick(1000);
    assert.equal(f.session.stats.gatewayInfoAcknowledged, 1);
    assert.equal(f.session.stats.gatewayInfoRetransmitted, 2);
    assert.equal(f.session.stats.mediaStartAttempts, 0);
  } finally { f.session.close(); }
});

test("a setup reply retires lost-ACK repair before media starts", async context => {
  const f = await peer(context);
  try {
    context.mock.timers.tick(150);
    await f.negotiate();
    context.mock.timers.tick(150);
    assert.equal(f.session.stats.gatewayInfoRetransmitted, 1);
    assert.equal(f.session.stats.gatewayInfoAcknowledged, 0);
    assert.equal(f.session.stats.mediaStartAttempts, 1);
    assert.equal(f.session.stats.mediaStartRetransmitted, 1);
  } finally { f.session.close(); }
});

for (const action of ["expiry", "close"] as const) test(`setup repair has bounded ${action} and sends nothing afterwards`, async context => {
  const f = await peer(context);
  try {
    context.mock.timers.tick(150);
    if (action === "close") f.session.close();
    else context.mock.timers.tick(2850);
    const repaired = f.session.stats.gatewayInfoRetransmitted;
    context.mock.timers.tick(5000);
    assert.equal(f.session.stats.gatewayInfoRetransmitted, repaired);
    assert.equal(f.session.stats.gatewayInfoExpired, action === "expiry" ? 1 : 0);
  } finally { f.session.close(); }
});

for (const [model, station] of [["T8210", "T8010"], ["T8113-Z", "T8030"], ["T8210", "T8030"], ["T8171", "T8030"]] as const) {
  test(`attached ${model} on ${station} repairs only the original unacknowledged setup`, async context => {
    const f = await peer(context, true, model, "media", station);
    try {
      const original = Buffer.from(f.sent.at(-1)!);
      assert.equal(original.readUInt16LE(12), 1100);
      const sequence = original.readUInt16BE(6);
      context.mock.timers.tick(150);
      assert.deepEqual(f.sent.at(-1), original);
      assert.equal(f.session.stats.gatewayInfoRetransmitted, 1);
      for (const invalid of ["peer", "channel", "length", "count"]) f.ack(sequence, invalid);
      context.mock.timers.tick(150);
      assert.equal(f.session.stats.gatewayInfoRetransmitted, 2);
      f.ack(sequence);
      context.mock.timers.tick(1000);
      assert.equal(f.session.stats.gatewayInfoAcknowledged, 1);
      assert.equal(f.session.stats.gatewayInfoRetransmitted, 2);
      assert.equal(f.session.stats.mediaStartAttempts, 0);
    } finally { f.session.close(); }
  });
}

for (const loss of ["gateway-info reply", "media-start ACK"] as const) {
  test(`T8210/T8010 startup diagnostics with no ${loss}`, async context => {
    const negotiated = loss === "media-start ACK";
    const origin = 1_800_000_000_000;
    context.mock.method(performance, "now", () => Date.now());

    // End the fixture before the first heartbeat can trigger recovery.
    const f = await peer(context, true, "T8210", "media", "T8010", origin + 4_000, 1, 7, { stationDeviceType: 0 });
    const serial = "dev1";
    const state = new GatewayState();
    state.registerCamera({ serial, name: "Fixture", model: "T8210", stationSerial: "base1", streamSupported: true, doorbellSupported: true });
    let starts = 0;
    let stops = 0;
    const manager: LiveStreamManager = new LiveStreamManager(state, {} as never, {
      async startStream() {
        starts++;
        manager.attachSource(serial, f.session.output, () => f.session.videoCodec, f.session.audioOutput);
      },
      async stopStream() {
        stops++;
        f.session.close();
      },
    }, 1);
    const viewer = Object.assign(new PassThrough(), {
      headersSent: false,
      writeHead: () => assert.fail("No video should be delivered to the viewer"),
    });
    const abort = new AbortController();
    const nextTurn = () => new Promise<void>(resolve => setImmediate(resolve));

    try {
      await manager.addClient(serial, viewer, "native");
      const recording = manager.recordClip(serial, 1, 3_500, false, abort.signal);
      let recordingSettled = false;
      const markRecordingSettled = () => { recordingSettled = true; };
      void recording.then(markRecordingSettled, markRecordingSettled);

      const setup = f.sent.at(-1)!;
      assert.equal(setup.readUInt16LE(12), 1100);
      const setupPacketCount = f.sent.length;
      f.ack(setup.readUInt16BE(6));

      // Keep setup and media-start on different clocks so an expiry anchored to setup fails.
      context.mock.timers.tick(250);
      assert.equal(f.sent.length, setupPacketCount);
      assert.equal(f.session.stats.mediaStartAttempts, 0);

      let start: Buffer | undefined;
      if (negotiated) {
        await f.negotiate();
        const [replyAck, startPacket] = f.sent.slice(setupPacketCount);
        assert.equal(f.sent.length, setupPacketCount + 2);
        assert.deepEqual(replyAck, Buffer.from([0xf1, 0xd1, 0, 6, 0xd1, 0, 0, 1, 0, 0]));
        assert.ok(startPacket);
        assert.equal(startPacket.readUInt16BE(0), 0xf1d0);
        assert.equal(startPacket.readUInt16LE(12), 1350);
        start = startPacket;
      }

      const checkProjection = async (expired: number, recordingActive: boolean) => {
        const packetCount = f.sent.length;
        const diagnostic = ppcsSourceDiagnostic(f.session.stats, 1);
        await nextTurn();
        assert.equal(f.sent.length, packetCount, "Collecting diagnostics sent a packet");
        assert.equal(diagnostic.stage, "first-frame");
        assert.equal(diagnostic.startupBoundary, negotiated ? "start-unacknowledged" : "start-not-sent");
        const counters = diagnostic.counters;
        assert.equal(counters.gatewayInfoAcknowledged, 1);
        assert.equal(counters.gatewayInfoRetransmitted, 0);
        assert.equal(counters.gatewayInfoExpired, 0);
        assert.equal(counters.gatewayInfo, negotiated ? 1 : 0);
        assert.equal(counters.level2, negotiated ? 1 : 0);
        assert.equal(counters.mediaStartAttempts, negotiated ? 1 : 0);
        assert.equal(counters.mediaStartAcknowledged, 0);
        assert.equal(counters.mediaStartExpired, expired);
        assert.equal(counters.videoFrames, 0);
        assert.equal(counters.videoOutputFrames, 0);
        assert.equal(counters.audioFrames, 0);
        assert.equal(starts, 1);
        assert.equal(stops, 0);
        assert.equal(manager.hasActiveSession(serial), true);
        assert.equal(manager.hasActiveViewer(serial), true);
        assert.equal(manager.hasActiveRecording(serial), recordingActive);
        assert.equal(recordingSettled, !recordingActive);
        assert.equal(viewer.writableEnded, false);
        assert.equal(f.session.stats.closeReason, "open");
      };

      await checkProjection(0, true);
      const firstRetryIndex = f.sent.length;
      for (let retry = 0; retry < 19; retry++) context.mock.timers.tick(150);
      context.mock.timers.tick(149);
      assert.equal(Date.now() - origin, 3_249);
      assert.deepEqual(f.sent.slice(firstRetryIndex), start ? Array.from({ length: 19 }, () => start) : []);
      const packetCount = f.sent.length;
      await checkProjection(0, true);
      context.mock.timers.tick(1);
      assert.equal(Date.now() - origin, 3_250);
      const expectedExpiry = negotiated ? 1 : 0;
      await checkProjection(expectedExpiry, true);
      assert.equal(f.sent.length, packetCount, "Delivery repair sent a packet at expiry");

      context.mock.timers.tick(249);
      await checkProjection(expectedExpiry, true);
      context.mock.timers.tick(1);
      assert.equal(Date.now() - origin, 3_500);
      await nextTurn();
      assert.equal(recordingSettled, true);
      await assert.rejects(recording, { message: "Timed out waiting for camera video" });
      await checkProjection(expectedExpiry, false);

      context.mock.timers.tick(499);
      await checkProjection(expectedExpiry, false);
      assert.equal(f.sent.length, packetCount);
      context.mock.timers.tick(1);
      assert.equal(Date.now() - origin, 4_000);
      await nextTurn();
      assert.equal(f.session.stats.closeReason, "first_frame_timeout");
      assert.equal(viewer.writableFinished, true);
      assert.equal(manager.hasActiveViewer(serial), false);
      assert.equal(manager.hasActiveRecording(serial), false);
      assert.equal(manager.hasActiveSession(serial), false);
      assert.equal(stops, 0);
    } finally {
      abort.abort();
      viewer.destroy();
      try {
        await manager.close();
      } finally {
        f.session.close();

        // The fake socket leaves END completion to the session's fallback timer.
        context.mock.timers.tick(500);
        await f.session.waitUntilClosed();
      }
    }
  });
}

for (const purpose of ["control", "passive"] as const) test(`HB3 ${purpose} setup retains its existing single send`, async context => {
  const f = await peer(context, true, "T8210", purpose, "T8030");
  try {
    context.mock.timers.tick(150);
    assert.equal(f.session.stats.gatewayInfoRetransmitted, 0);
  } finally { f.session.close(); }
});

for (const finish of ["response", "expiry", "close"] as const) {
  test(`HB3 setup repair retires on ${finish} without extending startup`, async context => {
    const f = await peer(context, true, "T8210", "media", "T8030");
    try {
      context.mock.timers.tick(150);
      assert.equal(f.session.stats.gatewayInfoRetransmitted, 1);
      if (finish === "response") await f.negotiate();
      else if (finish === "close") f.session.close();
      else context.mock.timers.tick(2850);
      const repaired = f.session.stats.gatewayInfoRetransmitted;
      context.mock.timers.tick(5000);
      assert.equal(f.session.stats.gatewayInfoRetransmitted, repaired);
      assert.equal(f.session.stats.gatewayInfoExpired, finish === "expiry" ? 1 : 0);
      if (finish === "expiry") {
        context.mock.timers.tick(12000);
        assert.equal(f.session.stats.closeReason, "first_frame_timeout");
        assert.equal(f.session.stats.mediaStartAttempts, 0);
      }
    } finally { f.session.close(); }
  });
}

for (const remaining of [1000, 60000]) test(`absolute startup deadline cannot extend first-frame budget: ${remaining}`, async context => {
  context.mock.method(performance, "now", () => Date.now());
  const f = await peer(context, true, "T8113-Z", "media", "T8010", 1800000000000 + remaining);
  try {
    const expected = Math.min(remaining, 20000);
    context.mock.timers.tick(expected - 1);
    assert.equal(f.session.stats.closeReason, "open");
    context.mock.timers.tick(1);
    assert.equal(f.session.stats.closeReason, "first_frame_timeout");
  } finally { f.session.close(); }
});

test("remaining owned startup budget also bounds replacement lookup", async context => {
  context.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: 1800000000000 });
  context.mock.method(performance, "now", () => Date.now());
  context.mock.method(Socket.prototype, "bind", function (this: Socket) { return this; });
  context.mock.method(Socket.prototype, "close", function (this: Socket) { return this; });
  const session = new FirstPartyPpcsSession({ stationSerial: "SYNTHETIC1234567", p2pDid: "TEST-12345678-TEST",
    appConnection: "", dskKey: "synthetic", channel: 0, cameraModel: "T8113-Z", stationModel: "T8010",
    homeBaseAttached: true, accountId: "synthetic-owner", startupDeadlineMilliseconds: Date.now() + 1000 });
  const result = assert.rejects(session.start(), /lookup timed out/);
  context.mock.timers.tick(1000);
  await result;
  assert.equal(session.stats.closeReason, "start_failed");
  await session.waitUntilClosed();
});


test("selected HomeBase heartbeats receive a pong while video remains active", async context => {
  const f = await peer(context, true, "T8113-Z", "media", "T8030", undefined, 3);
  try {
    await f.negotiate();
    f.ack(f.sent.at(-1)!.readUInt16BE(6));
    f.video(3);
    for (let index = 0; index < 9; index++) {
      context.mock.timers.tick(5000);
      f.receive(Buffer.from([0xf1, 0xe0, 0, 0]));
      f.video(3);
    }
    const pongs = f.sent.filter(packet => packet[0] === 0xf1 && packet[1] === 0xe1);
    assert.equal(pongs.length, 9);
    assert.ok(pongs.every(packet => packet.equals(Buffer.from([0xf1, 0xe1, 0, 0]))));
    assert.equal(f.session.stats.closeReason, "open");
    assert.equal(f.session.stats.mediaStartAttempts, 1);
    assert.equal(f.session.stats.mediaStopAttempts, 0);
  } finally { f.session.close(); }
});

test("heartbeats from another peer or a malformed packet receive no reply", async context => {
  const f = await peer(context);
  try {
    const before = f.sent.length;
    f.receive(Buffer.from([0xf1, 0xe0, 0, 0]), 12346);
    f.receive(Buffer.from([0xf1, 0xe0, 0, 0]), 12345, "127.0.0.2");
    f.receive(Buffer.from([0xf1, 0xe0, 0]));
    f.receive(Buffer.from([0xf1, 0xe0, 0, 1]));
    f.receive(Buffer.from([0xf1, 0xe0, 0, 0, 1]));
    assert.equal(f.sent.length, before);
    f.receive(Buffer.from([0xf1, 0xe0, 0, 0]));
    assert.equal(f.sent.length, before + 1);
    f.session.close();
    const closed = f.sent.length;
    f.receive(Buffer.from([0xf1, 0xe0, 0, 0]));
    assert.equal(f.sent.length, closed);
  } finally { f.session.close(); }
});

test("peer heartbeats do not extend an acknowledged start's first-frame deadline", async context => {
  const f = await peer(context, true, "T8171", "media", "T8030");
  try {
    await f.negotiate();
    f.ack(f.sent.at(-1)!.readUInt16BE(6));
    for (let index = 0; index < 19; index++) {
      context.mock.timers.tick(1000);
      f.receive(Buffer.from([0xf1, 0xe0, 0, 0]));
    }
    assert.equal(f.session.stats.closeReason, "open");
    assert.equal(f.sent.filter(packet => packet[1] === 0xe1).length, 19);
    context.mock.timers.tick(1000);
    assert.equal(f.session.stats.closeReason, "first_frame_timeout");
    assert.equal(f.session.stats.videoOutputFrames, 0);
    assert.equal(f.session.stats.mediaStartAttempts, 1);
  } finally { f.session.close(); }
});


for (const [model, station, channel] of [["T8171", "T8030", 1], ["T8210", "T8030", 4], ["T8113-Z", "T8010", 0]] as const) {
  test(`attached ${model} requests the app live selector on its encrypted channel`, async context => {
    const f = await peer(context, true, model, "media", station, undefined, channel);
    try {
      await f.negotiate();
      const packet = f.sent.at(-1)!;
      assert.equal(packet.readUInt16LE(12), 1350);
      assert.equal(packet[20], channel);
      assert.equal(packet[21], 8);
      const value = decodePpcsControlRecord(packet.subarray(24), 8, Buffer.alloc(16), Buffer.alloc(32, 9));
      assert.equal(value?.cmd, 1003);
      assert.equal(value?.mChannel, channel);
      assert.equal(value?.mValue3, 1003);
      const payload = value?.payload as Record<string, unknown> | undefined;
      assert.equal(payload?.streamtype, model === "T8171" ? 0 : 2);
      assert.equal(payload?.camera_type, 0);
      assert.equal(payload?.entrytype, 0);
      assert.equal(typeof payload?.key, "string");
      assert.equal(f.session.stats.mediaStartAttempts, 1);
    } finally { f.session.close(); }
  });
}

test("T8171 native start and stop retain their distinct encrypted wire slots", async context => {
  const f = await peer(context, true, "T8171", "media", "T8030");
  try {
    await f.negotiate();
    const start = f.sent.at(-1)!;
    assert.equal(start[22], 10);
    const value = decodePpcsControlRecord(start.subarray(24), 8, Buffer.alloc(16), Buffer.alloc(32, 9));
    const payload = value?.payload as Record<string, unknown>;
    assert.deepEqual(payload.chn_list, [{ cameraType: 0, chn: 1, index: 0, sensor: 0 }]);
    assert.equal(payload.ClientOS, "ANDROID");
    f.session.close();
    const stop = f.sent.filter(packet => packet.length > 24 && packet[0] === 0xf1 && packet[1] === 0xd0
      && packet.readUInt16LE(12) === 1350).at(-1)!;
    assert.equal(stop[20], 1);
    assert.equal(stop[21], 8);
    assert.equal(stop[22], 0);
    const stopped = decodePpcsControlRecord(stop.subarray(24), 8, Buffer.alloc(16), Buffer.alloc(32, 9));
    assert.equal(stopped?.cmd, 1004);
    assert.equal(stopped?.mValue3, 0);
    assert.deepEqual(stopped?.payload, { channel: 1, transaction: "1800000000000" });
  } finally { f.session.close(); }
});

test("the qualified T8210 close sends one authenticated direct integer stop", async context => {
  const f = await peer(context, true, "T8210", "media", "T8030", undefined, 4, 7);
  try {
    await f.negotiate();
    f.session.close();
    const stops = f.sent.filter(packet => packet.length >= 24 && packet[1] === 0xd0
      && packet.readUInt16LE(12) === 1004);
    assert.equal(stops.length, 1);
    const stop = stops[0]!;
    assert.equal(stop[20], 4);
    assert.equal(stop[21], 8);
    assert.equal(stop[22], 0);
    const body = stop.subarray(24);
    assert.equal(body.length, 36);
    const decipher = createDecipheriv("aes-256-gcm", Buffer.alloc(32, 9), body.subarray(16, 28));
    decipher.setAAD(Buffer.from("eufy security"));
    decipher.setAuthTag(body.subarray(0, 16));
    assert.deepEqual(Buffer.concat([decipher.update(body.subarray(32)), decipher.final()]), Buffer.from([4, 0, 0, 0]));
    assert.equal(f.session.stats.mediaStopProtocol, "level2-direct");
    assert.equal(f.session.stats.mediaStopAttempts, 1);
    const sent = f.sent.length;
    f.session.close();
    context.mock.timers.tick(30_000);
    assert.equal(f.sent.length, sent);
  } finally { f.session.close(); }
});

test("T8210 startup recovery sends its direct stop before the next start", async context => {
  const f = await peer(context, true, "T8210", "media", "T8030", undefined, 4, 7);
  try {
    await f.negotiate();
    context.mock.timers.tick(5000);
    assert.equal(f.session.stats.mediaStopAttempts, 1);
    assert.equal(f.session.stats.mediaStopProtocol, "level2-direct");
    assert.equal(f.sent.at(-1)!.readUInt16LE(12), 1004);
    assert.equal(f.session.stats.mediaStartAttempts, 1);
    context.mock.timers.tick(250);
    assert.equal(f.session.stats.mediaStartAttempts, 2);
    assert.equal(f.sent.at(-1)!.readUInt16LE(12), 1350);
    assert.equal(f.session.stats.closeReason, "open");
  } finally { f.session.close(); }
});

for (const [model, channel, deviceType] of [
  ["T8210", 4, null], ["T8210", 4, 88], ["T8210", 3, 7], ["T8211", 4, 7],
] as const) test(`an unqualified ${model}/${channel}/${deviceType} retains its JSON stop`, async context => {
  const f = await peer(context, true, model, "media", "T8030", undefined, channel, deviceType);
  try {
    await f.negotiate();
    f.session.close();
    assert.equal(f.sent.some(packet => packet.length >= 24 && packet[1] === 0xd0 && packet.readUInt16LE(12) === 1004), false);
    const stop = f.sent.filter(packet => packet.length >= 24 && packet[1] === 0xd0 && packet.readUInt16LE(12) === 1350).at(-1)!;
    assert.equal(decodePpcsControlRecord(stop.subarray(24), 8, Buffer.alloc(16), Buffer.alloc(32, 9))?.cmd, 1004);
    assert.equal(f.session.stats.mediaStopProtocol, "level2-payload");
  } finally { f.session.close(); }
});

for (const [model, station, channel, purpose, deviceType, qualified] of [
  ["T8171", "T8030", 1, "media", 88, true],
  ["T8171", "T8030", 1, "media", 87, false],
  ["T8171", "T8030", 1, "media", null, false],
  ["T8171", "T8010", 1, "media", 88, false],
  ["T8171", "T8030", 2, "media", 88, false],
  ["T8210", "T8030", 4, "media", 88, false],
  ["T8171", "T8030", 1, "control", 88, false],
  ["T8171", "T8030", 1, "passive", 88, false],
] as const) test(`late video repair admission ${model}/${station}/${channel}/${purpose}/${deviceType}`, async context => {
  const f = await peer(context, true, model, purpose, station, undefined, channel, deviceType);
  const fragment = (sequence: number, text: string): void => {
    const body = Buffer.from(text), packet = Buffer.alloc(8 + body.length);
    packet.set([0xf1, 0xd0], 0); packet.writeUInt16BE(packet.length - 4, 2);
    packet.set([0xd1, 1], 4); packet.writeUInt16BE(sequence, 6); body.copy(packet, 8);
    f.receive(packet);
  };
  try {
    fragment(0, "first"); fragment(2, "third");
    context.mock.timers.tick(300);
    assert.equal(f.session.stats.sequenceGaps, qualified ? 0 : 1);
    context.mock.timers.tick(1200); fragment(1, "second");
    assert.equal(f.session.stats.sequenceGaps, qualified ? 0 : 1);
    assert.equal(f.session.stats.closeReason, "open");
  } finally { f.session.close(); }
});

for (const [model, station, channel, purpose, deviceType, qualified] of [
  ["T8171", "T8030", 1, "media", 88, true],
  ["T8171", "T8030", 1, "media", 87, false],
  ["T8171", "T8030", 1, "media", null, false],
  ["T8171", "T8010", 1, "media", 88, false],
  ["T8171", "T8030", 2, "media", 88, false],
  ["T8210", "T8030", 1, "media", 88, false],
  ["T8171", "T8030", 1, "control", 88, false],
  ["T8171", "T8030", 1, "passive", 88, false],
] as const) test(`live clock admission ${model}/${station}/${channel}/${purpose}/${deviceType}`, async context => {
  const f = await peer(context, true, model, purpose, station, undefined, channel, deviceType);
  const chunks: Buffer[] = [];
  f.session.output.on("data", (data: Buffer) => chunks.push(data));
  try {
    assert.equal(qualifiedS340LiveSource(f.session.output), false);
    f.video(channel);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(qualifiedS340LiveSource(f.session.output), qualified);
    assert.equal(chunks.some(chunk => qualifiedLiveFrameClock(chunk)?.timestampMilliseconds === 0), qualified);
  } finally { f.session.close(); }
});

for (const [width, height, keyframe, changed] of [
  [2560, 1440, true, true],
  [2560, 1440, false, false],
  [1280, 720, true, false],
  [0, 0, true, false],
] as const) test(`qualified format transition ${width}/${height}/${keyframe}`, async context => {
  const f = await peer(context, true, "T8171", "media", "T8030");
  const chunks: Buffer[] = [];
  f.session.output.on("data", (data: Buffer) => chunks.push(data));
  try {
    f.video(1, { width: 1280, height: 720, timestamp: 1_000 });
    assert.equal(qualifiedLiveFrameClock(chunks.at(-1)!)?.encoderFormatChanged, undefined);
    f.video(1, { width, height, timestamp: 8_422, keyframe });
    assert.equal(qualifiedLiveFrameClock(chunks.at(-1)!)?.encoderFormatChanged === true, changed);
  } finally { f.session.close(); }
});


test("the exact T8210 first-start low-power reply survives transport acknowledgement", async context => {
  const f = await peer(context, true, "T8210", "media", "T8030", undefined, 4, 7);
  try {
    await f.negotiate();
    const start = f.sent.at(-1)!;
    f.ack(start.readUInt16BE(6));
    const reply = Buffer.alloc(132); reply.writeInt32LE(-117);
    f.frame(1350, reply, 4, true);
    assert.equal(f.session.stats.mediaStartAcknowledged, 1);
    assert.equal(f.session.stats.mediaStartLowPower, 1);
    context.mock.timers.tick(10_000);
    assert.equal(f.session.stats.mediaStartAttempts, 1);
    assert.equal(f.session.stats.mediaStopAttempts, 0);
    assert.equal(f.session.stats.closeReason, "open");
  } finally { f.session.close(); }
});

for (const variant of ["model", "type", "station", "channel", "purpose", "result", "sign", "command", "short", "padding", "success", "video", "not-result"] as const) {
  test(`low-power startup evidence rejects the unqualified ${variant} reply`, async context => {
    const f = await peer(context, true, variant === "model" ? "T8211" : "T8210",
      variant === "purpose" ? "control" : "media", variant === "station" ? "T8010" : "T8030",
      undefined, 4, variant === "type" ? 88 : 7);
    try {
      await f.negotiate();
      const reply = Buffer.alloc(variant === "short" ? 4 : 132);
      reply.writeInt32LE(variant === "success" ? 0 : variant === "result" ? -118 : -117);
      if (variant === "padding") reply[131] = 1;
      if (variant === "video") f.video(4);
      f.frame(variant === "command" ? 1003 : 1350, reply, variant === "channel" ? 3 : 4,
        variant !== "not-result", variant === "sign" ? 8 : 0);
      assert.equal(f.session.stats.mediaStartLowPower, 0);
    } finally { f.session.close(); }
  });
}

test("qualified S340 stages link accepted video and normalized output to the selected socket", async context => {
  const records = await stageHistory(context);
  const f = await peer(context, true, "T8171", "media", "T8030", undefined, 1, 88);
  try {
    await f.negotiate();
    f.video(1, { width: 640, height: 360, timestamp: 1 });
    f.session.close();
    const rows = await records();
    const stages = rows.filter(row => row.boundary === "ppcs_media_stage");
    assert.deepEqual(stages.map(row => row.metadata?.event), ["peer_selected", "video_command", "video_output", "closed"]);
    const connections = new Set(stages.map(row => row.connection));
    assert.equal(connections.size, 1);
    assert.ok(rows.some(row => row.boundary === "ppcs" && row.connection === stages[0]!.connection && row.direction === "receive"));
    assert.ok(stages.every(row => row.bytes === ""));
    assert.equal(stages.at(-1)!.metadata?.normalizedVideoUnits, f.session.stats.videoOutputFrames);
    assert.ok(f.session.stats.videoOutputFrames > 0);
    assert.equal(stages.at(-1)!.metadata?.closeReason, "client_stop");
  } finally { f.session.close(); }
});

test("S340 stage probe does not admit an unknown device type", async context => {
  const records = await stageHistory(context);
  const f = await peer(context, true, "T8171", "media", "T8030", undefined, 1, null);
  try {
    await f.negotiate(); f.video(); f.session.close();
    assert.equal((await records()).filter(row => row.boundary === "ppcs_media_stage").length, 0);
  } finally { f.session.close(); }
});

for (const purpose of ["default", "media"] as const) test(`C31 replay key binds unprocessed encrypted media for ${purpose}`, async context => {
  const records = await stageHistory(context);
  const f = await peer(context, false, "T817L", purpose, "T817L", undefined, 0, 10031);
  try {
    await f.negotiate();
    const start = f.sent.find(packet => packet.length >= 24 && packet.readUInt16LE(12) === 1700 && packet[21] === 8)!;
    const value = decodePpcsControlRecord(start.subarray(24), 8, Buffer.alloc(16), Buffer.alloc(32, 9));
    const rows = await records();
    const keys = rows.filter(row => row.boundary === "ppcs_media_replay_key");
    assert.equal(keys.length, 1);
    const retained = keys[0]!;
    const key = createPrivateKey({ key: Buffer.from(retained.bytes, "base64"), type: "pkcs8", format: "der" });
    const publicKey = createPublicKey(key);
    const jwk = publicKey.export({ format: "jwk" });
    const modulus = Buffer.from(jwk.n!, "base64url").toString("hex").replace(/^00/, "");
    assert.equal(retained.metadata?.publicModulus, modulus);
    assert.equal((value?.data as Record<string, unknown> | undefined)?.encryptkey, modulus);
    assert.ok(rows.some(row => row.boundary === "ppcs" && row.connection === retained.connection && row.direction === "receive"));
    const mediaKey = Buffer.alloc(16, 7);
    const wrapped = publicEncrypt({ key: publicKey, padding: 1 }, mediaKey);
    assert.deepEqual(privateDecrypt({ key, padding: 1 }, wrapped), mediaKey);
    assert.equal(f.session.stats.videoFrames, 0);
    f.receive(Buffer.from([0xf1, 0x42, 0, 0]));
    assert.equal((await records()).filter(row => row.boundary === "ppcs_media_replay_key").length, 1);
  } finally { f.session.close(); }
});

for (const variant of ["model", "type", "attached", "channel", "control", "passive", "disabled"] as const) {
  test(`C31 replay key excludes ${variant}`, async context => {
    const records = await stageHistory(context);
    if (variant === "disabled") setRawHistory(undefined);
    const f = await peer(context, variant === "attached", variant === "model" ? "T8171" : "T817L",
      variant === "control" || variant === "passive" ? variant : "media", "T817L", undefined,
      variant === "channel" ? 1 : 0, variant === "type" ? null : 10031);
    try {
      assert.equal((await records()).filter(row => row.boundary === "ppcs_media_replay_key").length, 0);
    } finally { f.session.close(); }
  });
}


test("the opted-in T8420 uses one freshly qualified clear start and drains its stop before END", async context => {
  const f = await peer(context, false, "T8420", "media", "T8420", undefined, 0, 3,
    { experimentalT8420Live: true, resolveCipherKeyOutcome: async () => ({ kind: "missing_key", confirmedAbsent: true }) });
  try {
    assert.equal(f.sent.some(packet => packet.length >= 24 && packet.readUInt16LE(12) === 1350), false);
    await f.negotiate(65433);
    const starts = () => f.sent.filter(packet => packet.length >= 24 && packet.readUInt16LE(12) === 1350);
    assert.equal(starts().length, 1);
    const start = starts()[0]!;
    assert.deepEqual([...start.subarray(18, 24)], [1, 0, 0, 0, 11, 0]);
    const body = JSON.parse(start.subarray(24).toString());
    assert.equal(body.cmd, 1003); assert.equal(body.payload.streamtype, 2);
    assert.equal(body.payload.key.length, 256); assert.equal(body.account_id, "synthetic-owner");
    context.mock.timers.tick(150);
    assert.ok(starts().length >= 2);
    assert.equal(new Set(starts().map(packet => packet.toString("hex"))).size, 1);
    f.ack(start.readUInt16BE(6));
    const count = starts().length;
    await f.negotiate(65433);
    assert.equal(starts().length, count);
    f.video(0);
    assert.ok(f.session.stats.videoOutputFrames > 0);
    assert.ok(f.session.stats.mediaStartProtocols.includes("t8420-clear"));
  } finally { f.session.close(); }
  const stop = f.sent.findIndex(packet => packet.length >= 24 && packet.readUInt16LE(12) === 1004);
  const end = f.sent.findIndex(packet => packet.subarray(0, 2).equals(Buffer.from([0xf1, 0xf0])));
  assert.ok(stop >= 0 && end > stop);
  assert.deepEqual([...f.sent[stop]!.subarray(18)], [1, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
});

for (const variant of ["disabled", "cached-only", "wrong-cipher", "lookup-error", "ambiguous-key", "key-present", "attached", "wrong-model", "wrong-type"] as const) {
  test(`the T8420 clear start is refused for ${variant}`, async context => {
    const f = await peer(context, variant === "attached", variant === "wrong-model" ? "T8420X" : "T8420", "media", "T8420", undefined, 0,
      variant === "wrong-type" ? 37 : 3, { experimentalT8420Live: variant !== "disabled", cipherId: 65433,
        resolveCipherKeyOutcome: async () => {
          if (variant === "lookup-error") return { kind: "lookup_failed" };
          return variant === "key-present" ? { kind: "key", value: Buffer.alloc(32, 1).toString("hex") } : { kind: "missing_key", confirmedAbsent: variant !== "ambiguous-key" };
        } });
    try {
      if (variant !== "cached-only") await f.negotiate(variant === "wrong-cipher" ? 1 : 65433);
      assert.equal(f.session.stats.mediaStartProtocols.includes("t8420-clear"), false);
    } finally { f.session.close(); }
  });
}

test("retiring a T8420 during cipher resolution cannot dispatch the alternative", async context => {
  let finish!: (key: import("../src/stream/first-party-ppcs.js").PpcsCipherKeyOutcome) => void;
  const f = await peer(context, false, "T8420", "media", "T8420", undefined, 0, 3,
    { experimentalT8420Live: true, resolveCipherKeyOutcome: () => new Promise(resolve => { finish = resolve; }) });
  const pending = f.negotiate(65433);
  await new Promise(resolve => setImmediate(resolve));
  f.session.close(); const sent = f.sent.length;
  finish({ kind: "missing_key", confirmedAbsent: true }); await pending;
  assert.equal(f.sent.length, sent);
  assert.equal(f.session.stats.mediaStartProtocols.includes("t8420-clear"), false);
});

for (const model of ["T8210", "T8214"]) {
  test(`${model} saved replies use the child query and dispatch playback once`, async context => {
    const f = await peer(context, true, model, "control", "T8030", undefined, 4);
    context.mock.method(performance, "now", () => Date.now());
    const flush = async () => { await new Promise(resolve => setImmediate(resolve)); };
    const seal = (plain: Buffer) => {
      const cipher = createCipheriv("aes-256-gcm", Buffer.alloc(32, 9), Buffer.alloc(12, 7));
      cipher.setAAD(Buffer.from("eufy security"));
      const encrypted = Buffer.concat([cipher.update(plain), cipher.final()]);
      return Buffer.concat([cipher.getAuthTag(), Buffer.alloc(12, 7), Buffer.alloc(4), encrypted]);
    };
    const commands = (command: number) => f.sent.filter(packet => packet.length >= 24
      && packet.toString("ascii", 8, 12) === "XZYH" && packet.readUInt16LE(12) === command);
    try {
      await f.negotiate();
      const listing = f.session.queryQuickResponses(); await flush();
      const request = commands(1350).at(-1)!;
      assert.deepEqual(decodePpcsControlRecord(request.subarray(24), request[21]!, Buffer.alloc(16), Buffer.alloc(32, 9)),
        { account_id: "synthetic-owner", cmd: 6237, mChannel: 4, mValue3: 0 });
      const list = seal(Buffer.from(JSON.stringify({ cmd: 6237, payload: { voice_list: [{ voice_id: 100, voice_name: "Synthetic reply" }] } })));
      let listed = false; void listing.then(() => { listed = true; });
      f.frame(1351, list, 3, false, 8); await flush(); assert.equal(listed, false);
      f.frame(1351, list, 4, false, 8); assert.equal((await listing).at(-1)!.id, 100);
      await assert.rejects(f.session.playQuickResponse(4, () => {}));
      const playing = f.session.playQuickResponse(100, () => {}); await flush();
      assert.equal(commands(1706).length, 0);
      f.video(4); context.mock.timers.tick(50); await flush();
      assert.equal(commands(1706).length, 1);
      const packet = commands(1706)[0]!;
      assert.equal(packet[20], 4); assert.equal(packet[21], 8);
      const payload = packet.subarray(24);
      const decoder = createDecipheriv("aes-256-gcm", Buffer.alloc(32, 9), payload.subarray(16, 28));
      decoder.setAAD(Buffer.from("eufy security")); decoder.setAuthTag(payload.subarray(0, 16));
      const plain = Buffer.concat([decoder.update(payload.subarray(32)), decoder.final()]);
      assert.equal(plain.length, 136); assert.equal(plain.readUInt32LE(0), 4); assert.equal(plain.readUInt32LE(4), 100);
      assert.equal(plain.subarray(8).toString().replace(/\0+$/, ""), "synthetic-owner");
      let finished = false; void playing.then(() => { finished = true; });
      f.frame(1706, Buffer.alloc(132), 3, true); await flush(); assert.equal(finished, false);
      f.frame(1706, Buffer.alloc(4), 4, true); await flush(); assert.equal(finished, false);
      f.frame(1706, Buffer.alloc(132), 4, true); await flush();
      context.mock.timers.tick(8_000);
      f.video(4);
      context.mock.timers.tick(7_000); await playing;
      assert.equal(commands(1706).length, 1);
      assert.equal(f.session.stats.mediaStopAttempts, 0);
      f.session.close(); assert.equal(f.session.stats.mediaStopAttempts, 1);
    } finally { f.session.close(); }
  });
}

for (const reason of ["response_timeout", "session_closed", "protection_unavailable", "invalid_list"] as const) {
  test(`T8214 reply discovery identifies ${reason} without requesting playback`, async context => {
    const f = await peer(context, true, "T8214", "control", "T8030", undefined, 2);
    try {
      if (reason !== "protection_unavailable") await f.negotiate();
      const pending = f.session.queryQuickResponses();
      const rejected = assert.rejects(pending, error => error instanceof QuickResponseListError && error.reason === reason);
      await new Promise(resolve => setImmediate(resolve));
      if (reason === "session_closed") f.session.close();
      else if (reason === "invalid_list") {
        const cipher = createCipheriv("aes-256-gcm", Buffer.alloc(32, 9), Buffer.alloc(12, 7));
        cipher.setAAD(Buffer.from("eufy security"));
        const encrypted = Buffer.concat([cipher.update(Buffer.from(JSON.stringify({ cmd: 6237, payload: { voice_list: null } }))), cipher.final()]);
        f.frame(1351, Buffer.concat([cipher.getAuthTag(), Buffer.alloc(12, 7), Buffer.alloc(4), encrypted]), 2, false, 8);
      } else context.mock.timers.tick(10_001);
      await rejected;
      assert.equal(f.sent.some(packet => packet.length >= 24 && packet.toString("ascii", 8, 12) === "XZYH"
        && packet.readUInt16LE(12) === 1706), false);
    } finally { f.session.close(); }
  });
}


test("a T8420X behind HomeBase 3 opens with the 1700 single_no_ext body", async context => {
  const f = await peer(context, true, "T8420X", "media", "T8030", undefined, 3, 3, { stationDeviceType: 18 });
  try {
    await f.negotiate();
    const start = f.sent.find(packet => packet.length >= 24 && packet.readUInt16LE(12) === 1700);
    assert.ok(start, "T8420X attached route must send a 1700 media start");

    // Level-two frame type 8, child channel 3, non-zero stream id.
    assert.deepEqual([...start!.subarray(18, 23)], [8, 0, 3, 8, 11]);
    assert.ok(f.session.stats.mediaStartProtocols.includes("level2-1700-single-no-ext"));
    assert.equal(f.session.stats.mediaStartAttempts, 1);

    // No 1350 start (the default attached path) must be sent.
    assert.ok(!f.sent.some(packet => packet.length >= 24 && packet.readUInt16LE(12) === 1350));
  } finally { f.session.close(); }
});

test("a T8420X behind HomeBase 3 closes with one bare channel stop and nothing after", async context => {
  const f = await peer(context, true, "T8420X", "media", "T8030", undefined, 3, 3, { stationDeviceType: 18 });
  try {
    await f.negotiate();
    f.session.close();
    const stops = f.sent.filter(packet => packet.length >= 24 && packet[1] === 0xd0
      && packet.readUInt16LE(12) === 1004);
    assert.equal(stops.length, 1);
    const stop = stops[0]!;

    // Level-two frame type 8, the camera's channel, no result flag.
    assert.equal(stop[20], 3);
    assert.equal(stop[21], 8);
    assert.equal(stop[22], 0);

    // Decrypt the bare body: exactly the selected channel as u32le.
    const body = stop.subarray(24);
    assert.equal(body.length, 36);
    const decipher = createDecipheriv("aes-256-gcm", Buffer.alloc(32, 9), body.subarray(16, 28));
    decipher.setAAD(Buffer.from("eufy security"));
    decipher.setAuthTag(body.subarray(0, 16));
    assert.deepEqual(Buffer.concat([decipher.update(body.subarray(32)), decipher.final()]), Buffer.from([3, 0, 0, 0]));
    assert.equal(f.session.stats.mediaStopProtocol, "level2-bare-channel");
    assert.equal(f.session.stats.mediaStopAttempts, 1);
    const sent = f.sent.length;
    f.session.close();
    context.mock.timers.tick(30_000);
    assert.equal(f.sent.length, sent);
  } finally { f.session.close(); }
});

for (const { outcome, result, deltaOnly } of [
  { outcome: "ACK without a start result", result: null, deltaOnly: false },
  { outcome: "accepted start without video", result: 0, deltaOnly: false },
  { outcome: "accepted start with delta-only video", result: 0, deltaOnly: true },
]) {
  test(`T8442 first-frame timeout summary after ${outcome}`, async context => {
    const f = await peer(context, true, "T8442", "media", "T8030", undefined, 3, 46);
    try {
      await f.negotiate();
      const start = f.sent.find(packet => packet.length >= 24 && packet[1] === 0xd0
        && packet.readUInt16LE(12) === 1350 && packet[20] === 3);
      assert.ok(start, "T8442 must send a media start on the selected child channel");
      f.ack(start.readUInt16BE(6));
      if (result !== null) {
        const reply = Buffer.alloc(132);
        reply.writeInt32LE(result);
        f.frame(1350, reply, 3, true);
      }
      context.mock.timers.tick(3_000);
      if (deltaOnly) {
        f.video(3, { width: 1920, height: 1080, timestamp: 1, keyframe: false },
          Buffer.from("00000001418884000000010940", "hex"));
      }
      context.mock.timers.tick(16_999);
      assert.equal(f.session.stats.closeReason, "open");
      context.mock.timers.tick(1);
      assert.equal(f.session.stats.closeReason, "first_frame_timeout");

      const summary = ppcsStreamLogSummary("T8442", null, f.session.stats);
      assert.match(summary, /\bmedia_start_attempts=1\b/);
      assert.match(summary, /\bmedia_start_acked=1\b/);
      assert.match(summary, result === null ? /\bmedia_start_result=unknown\b/ : /\bmedia_start_result=0\b/);
      assert.match(summary, deltaOnly
        ? /\bvideo_frames=[1-9]\d* video_output_frames=[1-9]\d*\b/
        : /\bvideo_frames=0 video_output_frames=0\b/);
      assert.match(summary, /\bdecoder_ready=false\b/);
      assert.match(summary, /\bclose_reason=first_frame_timeout\b/);
    } finally { f.session.close(); }
  });
}

for (const result of [0, -117, -118]) test(`T8442 first-start padded result ${result} survives acknowledgement without changing startup`, async context => {
  const f = await peer(context, true, "T8442", "media", "T8030", undefined, 3, 46);
  try {
    await f.negotiate();
    f.ack(f.sent.at(-1)!.readUInt16BE(6));
    const reply = Buffer.alloc(132); reply.writeInt32LE(result);
    f.frame(1350, reply, 3, true);
    assert.equal(f.session.stats.mediaStartResult, result);
    assert.equal(f.session.stats.mediaStartLowPower, result === -117 ? 1 : 0);
    assert.deepEqual(f.session.stats.mediaStartProtocols, ["level2"]);
    context.mock.timers.tick(10_000);
    assert.equal(f.session.stats.mediaStartAttempts, 1);
    assert.equal(f.session.stats.mediaStopAttempts, 0);
    assert.equal(f.session.stats.closeReason, "open");
    reply.writeInt32LE(-119); f.frame(1350, reply, 3, true);
    assert.equal(f.session.stats.mediaStartResult, result, "later duplicate-shaped replies cannot rewrite first-result evidence");
  } finally { f.session.close(); }
});

for (const variant of ["model", "type", "station", "channel", "purpose", "sign", "command", "short", "padding", "video", "not-result", "stopped"] as const) {
  test(`T8442 first-start result rejects the unqualified ${variant} reply`, async context => {
    const f = await peer(context, true, variant === "model" ? "T8441" : "T8442",
      variant === "purpose" ? "control" : "media", variant === "station" ? "T8010" : "T8030",
      undefined, 3, variant === "type" ? 45 : 46);
    try {
      await f.negotiate();
      const reply = Buffer.alloc(variant === "short" ? 4 : 132); reply.writeInt32LE(-117);
      if (variant === "padding") reply[131] = 1;
      if (variant === "video") f.video(3);
      if (variant === "stopped") f.session.close();
      f.frame(variant === "command" ? 1003 : 1350, reply, variant === "channel" ? 1 : 3,
        variant !== "not-result", variant === "sign" ? 8 : 0);
      assert.equal(f.session.stats.mediaStartResult, null);
    } finally { f.session.close(); }
  });
}


test("T8214 list timeout retains receipt and rejected-notification evidence without replay", async context => {
  const f = await peer(context, true, "T8214", "control", "T8030", undefined, 2);
  try {
    await f.negotiate();
    const operation = f.session.queryQuickResponses();
    const failed = assert.rejects(operation, error => {
      assert.ok(error instanceof QuickResponseListError);
      assert.equal(error.reason, "response_timeout");
      assert.deepEqual(error.query, { sent: true, acknowledged: true, notifications: 7,
        selectedNotifications: 6, authenticatedNotifications: 1, matchingNotifications: 1,
        decodeOutcomes: { authentication_failed: 1, authenticated_json: 1,
          authenticated_unreadable: 1, clear: 1, legacy: 1, unsupported: 1 } });
      return true;
    });
    await new Promise(resolve => setImmediate(resolve));
    const requests = f.sent.filter(packet => packet.length >= 24 && packet.toString("ascii", 8, 12) === "XZYH" && packet.readUInt16LE(12) === 1350);
    assert.equal(requests.length, 1); f.ack(requests[0]!.readUInt16BE(6));
    const cipher = createCipheriv("aes-256-gcm", Buffer.alloc(32, 9), Buffer.alloc(12, 7));
    cipher.setAAD(Buffer.from("eufy security"));
    const body = Buffer.concat([cipher.update(Buffer.from(JSON.stringify({ cmd: 6237 }))), cipher.final()]);
    const envelope = Buffer.concat([cipher.getAuthTag(), Buffer.alloc(12, 7), Buffer.alloc(4), body]);
    f.frame(1351, envelope, 3, false, 8);
    const forged = Buffer.from(envelope); forged[0]! ^= 1;
    f.frame(1351, forged, 2, false, 8); f.frame(1351, envelope, 2, false, 8);
    const unreadableCipher = createCipheriv("aes-256-gcm", Buffer.alloc(32, 9), Buffer.alloc(12, 8));
    unreadableCipher.setAAD(Buffer.from("eufy security"));
    const unreadable = Buffer.concat([unreadableCipher.update(Buffer.from("not-json")), unreadableCipher.final()]);
    f.frame(1351, Buffer.concat([unreadableCipher.getAuthTag(), Buffer.alloc(12, 8), Buffer.alloc(4), unreadable]), 2, false, 8);
    for (const sign of [0, 1, 3]) f.frame(1351, Buffer.from("not-json"), 2, false, sign);
    context.mock.timers.tick(10_001); await failed;
    assert.equal(f.sent.filter(packet => packet.length >= 24 && packet.toString("ascii", 8, 12) === "XZYH" && packet.readUInt16LE(12) === 1350).length, 1);
    assert.equal(f.session.stats.mediaStartAttempts, 0);
  } finally { f.session.close(); }
});


test("HomeBase 2 sensitivity sends once on the exact child channel", async context => {
  const f = await peer(context, true, "T8113-Z", "control", "T8010", undefined, 0, 8);
  const route = { model: "T8113-Z", deviceType: 8, homeBaseAttached: true, peerModel: "T8010", selfPeer: false, channel: 0 };
  let dispatches = 0;
  try {
    await f.negotiate();
    const pending = f.session.writeReviewedCameraSetting({ setting: "motionSensitivity", value: 3 }, route, () => { dispatches++; });
    await new Promise(resolve => setImmediate(resolve));
    const writes = f.sent.filter(packet => packet.length >= 24 && packet.subarray(8, 12).toString() === "XZYH" && packet.readUInt16LE(12) === 1210);
    assert.equal(writes.length, 1);
    assert.equal(dispatches, 1);
    assert.equal(writes[0]![20], 0);
    f.frame(1210, Buffer.alloc(4), 0, true);
    await pending;
  } finally { f.session.close(); }
});

for (const [stationModel, deviceType] of [["T8030", 8], ["T8010", 9], ["T8010", null]] as const) {
  test(`HomeBase 2 sensitivity rejects a mismatched session before dispatch: ${stationModel}/${deviceType}`, async context => {
    const f = await peer(context, true, "T8113-Z", "control", stationModel, undefined, 0, deviceType);
    let dispatches = 0;
    try {
      await assert.rejects(f.session.writeReviewedCameraSetting({ setting: "motionSensitivity", value: 3 },
        { model: "T8113-Z", deviceType: 8, homeBaseAttached: true, peerModel: "T8010", selfPeer: false, channel: 0 }, () => { dispatches++; }));
      assert.equal(dispatches, 0);
      assert.equal(f.sent.filter(packet => packet.length >= 24 && packet.subarray(8, 12).toString() === "XZYH" && packet.readUInt16LE(12) === 1210).length, 0);
    } finally { f.session.close(); }
  });
}



/** Build the independently observed GCM scalar notification, with no command ACK flag. */
function lightNotification(value: number, key = Buffer.alloc(32, 9)): Buffer {
  const nonce = Buffer.alloc(12, 5), clear = Buffer.alloc(4); clear.writeUInt32LE(value);
  const cipher = createCipheriv("aes-256-gcm", key, nonce); cipher.setAAD(Buffer.from("eufy security"));
  const encrypted = Buffer.concat([cipher.update(clear), cipher.final()]);
  return Buffer.concat([cipher.getAuthTag(), nonce, encrypted]);
}

for (const enabled of [true, false]) {
  test(`2C spotlight needs its authenticated state on transport two after one write: ${enabled}`, async context => {
    const f = await peer(context, true, "T8113-Z", "control", "T8030", undefined, 2, 8);
    const route = { model: "T8113-Z", deviceType: 8, homeBaseAttached: true, peerModel: "T8030", selfPeer: false, channel: 2 };
    let dispatches = 0, settled = false;
    try {
      await f.negotiate();
      f.frame(1400, lightNotification(Number(enabled)), 2, false, 2, 2);
      const pending = f.session.writeReviewedCameraSetting({ setting: "manualFloodlight", value: enabled }, route, () => { dispatches++; });
      void pending.then(() => { settled = true; });
      await new Promise(resolve => setImmediate(resolve));
      const writes = f.sent.filter(packet => packet.length >= 24 && packet.subarray(8, 12).toString() === "XZYH" && packet.readUInt16LE(12) === 1400);
      assert.equal(writes.length, 1); assert.equal(dispatches, 1);
      assert.equal(writes[0]![20], 2); assert.equal(writes[0]![21], 8);
      f.frame(1400, Buffer.alloc(132), 2, true);
      f.frame(1400, lightNotification(Number(enabled)), 3, false, 2, 2);
      f.frame(1400, lightNotification(Number(enabled)), 2, false, 2, 0);
      f.frame(1400, lightNotification(Number(enabled), Buffer.alloc(32, 8)), 2, false, 2, 2);
      f.frame(1400, lightNotification(Number(!enabled)), 2, false, 2, 2);
      f.frame(1400, lightNotification(2), 2, false, 2, 2);
      f.frame(1400, lightNotification(Number(enabled)), 2, true, 2, 2);
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(settled, false);
      f.frame(1400, lightNotification(Number(enabled)), 2, false, 2, 2);
      assert.equal(await pending, enabled);
      assert.equal(f.session.stats.mediaStartAttempts, 0);
      await assert.rejects(f.session.writeReviewedCameraSetting({ setting: "manualFloodlight", value: enabled }, route, () => { dispatches++; }));
      assert.equal(dispatches, 1);
    } finally { f.session.close(); }
  });
}

test("2C light ACK alone times out without resending or starting media", async context => {
  const f = await peer(context, true, "T8113-Z", "control", "T8030", undefined, 2, 8);
  try {
    await f.negotiate();
    const pending = f.session.writeReviewedCameraSetting({ setting: "manualFloodlight", value: true },
      { model: "T8113-Z", deviceType: 8, homeBaseAttached: true, peerModel: "T8030", selfPeer: false, channel: 2 }, () => {});
    const rejected = assert.rejects(pending, /light state notification timed out/);
    await new Promise(resolve => setImmediate(resolve));
    f.frame(1400, Buffer.alloc(132), 2, true);
    context.mock.timers.tick(20_001); await rejected;
    assert.equal(f.sent.filter(packet => packet.length >= 24 && packet.subarray(8, 12).toString() === "XZYH" && packet.readUInt16LE(12) === 1400).length, 1);
    assert.equal(f.session.stats.mediaStartAttempts, 0);
  } finally { f.session.close(); }
});


test("closing a 2C light peer retires its pending state wait without a second write", async context => {
  const f = await peer(context, true, "T8113-Z", "control", "T8030", undefined, 2, 8);
  try {
    await f.negotiate();
    const pending = f.session.writeReviewedCameraSetting({ setting: "manualFloodlight", value: true },
      { model: "T8113-Z", deviceType: 8, homeBaseAttached: true, peerModel: "T8030", selfPeer: false, channel: 2 }, () => {});
    const rejected = assert.rejects(pending, /closed before its state notification/);
    await new Promise(resolve => setImmediate(resolve));
    f.session.close(); await rejected;
    context.mock.timers.tick(20_001);
    assert.equal(f.sent.filter(packet => packet.length >= 24 && packet.subarray(8, 12).toString() === "XZYH" && packet.readUInt16LE(12) === 1400).length, 1);
  } finally { f.session.close(); }
});


/** Build the observed legacy scalar with deliberately opaque trailing bytes. */
function legacyLightNotification(value: number, key = Buffer.from("1234567-12345678")): Buffer {
  const clear = Buffer.alloc(16, 0xa5); clear.writeUInt32LE(value);
  const cipher = createCipheriv("aes-128-ecb", key, null); cipher.setAutoPadding(false);
  return Buffer.concat([cipher.update(clear), cipher.final()]);
}

for (const enabled of [true, false]) {
  test(`2C legacy light state confirms only its dispatched value on the selected child: ${enabled}`, async context => {
    const f = await peer(context, true, "T8113-Z", "control", "T8030", undefined, 2, 8);
    const route = { model: "T8113-Z", deviceType: 8, homeBaseAttached: true, peerModel: "T8030", selfPeer: false, channel: 2 };
    let settled = false;
    try {
      await f.negotiate();
      f.frame(1400, legacyLightNotification(Number(enabled)), 2, false, 1, 2);
      const pending = f.session.writeReviewedCameraSetting({ setting: "manualFloodlight", value: enabled }, route, () => {});
      void pending.then(() => { settled = true; });
      await new Promise(resolve => setImmediate(resolve));
      f.frame(1400, Buffer.alloc(132), 2, true);
      f.frame(1400, legacyLightNotification(Number(enabled)), 3, false, 1, 2);
      f.frame(1400, legacyLightNotification(Number(enabled)), 2, false, 1, 0);
      f.frame(1400, legacyLightNotification(Number(enabled), Buffer.alloc(16, 8)), 2, false, 1, 2);
      f.frame(1400, legacyLightNotification(Number(!enabled)), 2, false, 1, 2);
      f.frame(1400, legacyLightNotification(2), 2, false, 1, 2);
      f.frame(1400, legacyLightNotification(Number(enabled)), 2, true, 1, 2);
      f.frame(1400, Buffer.concat([legacyLightNotification(Number(enabled)), Buffer.alloc(16)]), 2, false, 1, 2);
      f.frame(1400, legacyLightNotification(Number(enabled)), 2, false, 0, 2);
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(settled, false);
      f.frame(1400, legacyLightNotification(Number(enabled)), 2, false, 1, 2);
      assert.equal(await pending, enabled);
      assert.equal(f.session.stats.mediaStartAttempts, 0);
      assert.equal(f.sent.filter(packet => packet.length >= 24 && packet.subarray(8, 12).toString() === "XZYH" && packet.readUInt16LE(12) === 1400).length, 1);
    } finally { f.session.close(); }
  });
}


for (const result of [-108, -117, 0]) test(`exact T8210 HB3 startup result ${result} is retained without retry`, async context => {
  const f = await peer(context, true, "T8210", "media", "T8030", undefined, 4, 7, { stationDeviceType: 18 });
  try {
    await f.negotiate();
    f.ack(f.sent.at(-1)!.readUInt16BE(6));
    const reply = Buffer.alloc(132); reply.writeInt32LE(result);
    f.frame(1350, reply, 4, true);
    assert.equal(f.session.stats.mediaStartResult, result);
    assert.equal(f.session.stats.mediaStartLowPower, result === -117 ? 1 : 0);
    reply.writeInt32LE(-119); f.frame(1350, reply, 4, true);
    assert.equal(f.session.stats.mediaStartResult, result);
    context.mock.timers.tick(10_000);
    assert.equal(f.session.stats.mediaStartAttempts, 1);
    assert.equal(f.session.stats.mediaStopAttempts, 0);
    assert.equal(f.session.stats.closeReason, "open");
  } finally { f.session.close(); }
});

for (const variant of ["model", "type", "parent-type", "station", "channel", "purpose", "sign", "command", "short", "padding", "video", "not-result", "stopped"] as const) {
  test(`T8210 startup scalar rejects the unqualified ${variant} response`, async context => {
    const f = await peer(context, true, variant === "model" ? "T8210X" : "T8210",
      variant === "purpose" ? "control" : "media", variant === "station" ? "T8010" : "T8030",
      undefined, 4, variant === "type" ? 8 : 7, { stationDeviceType: variant === "parent-type" ? 0 : 18 });
    try {
      await f.negotiate();
      const reply = Buffer.alloc(variant === "short" ? 4 : 132); reply.writeInt32LE(-108);
      if (variant === "padding") reply[131] = 1;
      if (variant === "video") f.video(4);
      if (variant === "stopped") f.session.close();
      f.frame(variant === "command" ? 1003 : 1350, reply, variant === "channel" ? 1 : 4,
        variant !== "not-result", variant === "sign" ? 8 : 0);
      assert.equal(f.session.stats.mediaStartResult, null);
    } finally { f.session.close(); }
  });
}

test("opted-in T8420 answers only the exact channel-zero device ping before media", async context => {
  const f = await peer(context, false, "T8420", "media", "T8420", undefined, 0, 3,
    { experimentalT8420Live: true });
  const startsBeforePing = f.session.stats.mediaStartAttempts;
  const replies = () => f.sent.filter(packet => packet.length >= 24 && packet.readUInt16LE(12) === 1152);
  try {
    assert.equal(replies().length, 0);
    const incoming = Buffer.alloc(32);
    incoming.set([0xf1, 0xd0, 0, 28, 0xd1, 2, 0, 0]);
    incoming.write("XZYH", 8); incoming.writeUInt16LE(1152, 12);
    incoming.writeUInt32LE(8, 14); incoming[18] = 1;
    f.receive(incoming, 12346);
    f.receive(incoming, 12345, "127.0.0.2");
    assert.equal(replies().length, 0);
    f.frame(1152, Buffer.alloc(8), 0, false, 0, 2, 1);
    assert.equal(replies().length, 1);
    const reply = replies()[0]!;
    f.receive(incoming);
    assert.equal(replies().length, 1);
    assert.equal(reply.length, 160);
    assert.deepEqual([...reply.subarray(18, 24)], [1, 0, 0, 0, 0, 0]);
    assert.deepEqual(reply.subarray(24, 32), Buffer.alloc(8));
    assert.equal(reply.subarray(32, 47).toString(), "synthetic-owner");
    assert.ok(reply.subarray(47).every(value => value === 0));
    for (const [data, channel, result, sign, type] of [
      [Buffer.alloc(8), 1, false, 0, 2], [Buffer.alloc(8), 0, true, 0, 2],
      [Buffer.alloc(8), 0, false, 1, 2], [Buffer.alloc(8), 0, false, 0, 0],
      [Buffer.alloc(9), 0, false, 0, 2], [Buffer.alloc(8, 1), 0, false, 0, 2],
    ] as const) f.frame(1152, data, channel, result, sign, type, 1);
    assert.equal(replies().length, 1);
    f.frame(1152, Buffer.alloc(8), 0, false, 0, 2, 1);
    assert.equal(replies().length, 2);
    assert.equal(f.session.stats.mediaStartAttempts, startsBeforePing);
  } finally { f.session.close(); }
  const count = replies().length;
  f.frame(1152, Buffer.alloc(8), 0, false, 0, 2, 1);
  assert.equal(replies().length, count);
});

for (const variant of ["disabled", "wrong-model", "wrong-type", "attached", "control", "account"]) {
  test(`T8420 device-ping response refuses ${variant}`, async context => {
    const f = await peer(context, variant === "attached", variant === "wrong-model" ? "T8420X" : "T8420",
      variant === "control" ? "control" : "media", "T8420", undefined, 0, variant === "wrong-type" ? 37 : 3,
      { experimentalT8420Live: variant !== "disabled", ...(variant === "account" ? { accountId: "invalid\0account" } : {}) });
    try {
      f.frame(1152, Buffer.alloc(8), 0, false, 0, 2, 1);
      assert.ok(!f.sent.some(packet => packet.length >= 24 && packet.readUInt16LE(12) === 1152));
    } finally { f.session.close(); }
  });
}

/** Build a synthetic legacy parameter table without carrying any device data. */
function s100LegacyParameterTable(): Buffer {
  const text = Buffer.from(JSON.stringify({ params: [{ param_type: 1224, param_value: "1" }] }));
  const padded = Buffer.alloc(Math.ceil((text.length + 1) / 16) * 16);
  text.copy(padded);
  const encryption = createCipheriv("aes-128-ecb", Buffer.from("1234567-12345678"), null);
  encryption.setAutoPadding(false);
  return Buffer.concat([encryption.update(padded), encryption.final()]);
}

for (const order of ["reply-first", "ack-first", "wrong-ack", "clear-reply"] as const) {
  test(`S100 legacy diagnostic sends only one read and handles ${order}`, async context => {
    const f = await peer(context, false, "T84A1", "control", "T84A1", undefined, 0, 151,
      { modelControlTrial: true });
    try {
      const table = s100LegacyParameterTable();
      const reading = f.session.readCameraInfo("s100-legacy");
      const result = order === "wrong-ack" || order === "clear-reply"
        ? assert.rejects(reading, order === "wrong-ack" ? /request_unacknowledged/ : /protection_mismatch/)
        : reading.then(values => assert.deepEqual(values, []));
      const commands = f.sent.filter(packet => packet.length >= 24 && packet.toString("ascii", 8, 12) === "XZYH");
      const queries = commands.filter(packet => packet.readUInt16LE(12) === 1103);
      assert.equal(queries.length, 1);
      assert.equal(queries[0]![20], 0);
      assert.ok(commands.every(packet => ![1201, 1202].includes(packet.readUInt16LE(12))));
      const sequence = queries[0]!.readUInt16BE(6);
      if (order === "ack-first" || order === "clear-reply") f.ack(sequence);
      if (order === "clear-reply") f.frame(1103, Buffer.from('{"params":[{"param_type":1224,"param_value":"1"}]}'), 0);
      else f.frame(1103, table, 0, false, 1);
      if (order === "reply-first") f.ack(sequence);
      if (order === "wrong-ack") f.ack((sequence + 1) & 0xffff);
      if (order === "wrong-ack" || order === "clear-reply") context.mock.timers.tick(40_000);
      await result;
    } finally { f.session.close(); }
  });
}


test("accepted video commands and output populate detached session timing", async context => {
  const f = await peer(context, true, "T817L", "media", "T8030", undefined, 1, 10031);
  try {
    await f.negotiate();
    f.video();
    const first = f.session.stats.videoTiming!;
    assert.equal(first.maximumCommandGapMs, null);
    assert.equal(first.outputGap, null);
    f.video();
    assert.ok(f.session.stats.videoTiming!.maximumCommandGapMs !== null);
    assert.equal(f.session.stats.videoTiming!.outputGap?.commands, 1);
    assert.equal(first.outputGap, null);
    const final = f.session.stats.videoTiming;
    f.session.close();
    assert.deepEqual(f.session.stats.videoTiming, final);
  } finally { f.session.close(); }
});
