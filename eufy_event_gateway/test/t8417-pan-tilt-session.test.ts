/**
 * Tests standalone T8417 pan writes on isolated and borrowed direct media connections.
 * Synthetic sockets and keys exercise the real session without network access.
 */
import assert from "node:assert/strict";
import { createCipheriv, createDecipheriv, createECDH, createHmac } from "node:crypto";
import { Socket } from "node:dgram";
import test, { type TestContext } from "node:test";
import { T8417 } from "../src/stream/t8417-pan-tilt.js";
import { FirstPartyPpcsSession } from "../src/stream/first-party-ppcs.js";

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

function decryptEcbJson(body: Buffer): Record<string, unknown> {
  const decipher = createDecipheriv("aes-128-ecb", Buffer.from("1234567-12345678"), null);
  decipher.setAutoPadding(false);
  const plain = Buffer.concat([decipher.update(body), decipher.final()]).toString("utf8").replace(/\0+$/, "");
  return JSON.parse(plain) as Record<string, unknown>;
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
  deliver(socket, 1100, Buffer.concat([legacy.update(plain), legacy.final()]), 1);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(session.stats.level2, 1);
  return { session, socket, sent };
}

test("standalone T8417 uses level-one ECB JSON on its isolated control session and accepts 36-byte zero-tail receipt", async context => {
  const { session, socket, sent } = await peer(context, "control");
  const before = sent.length, mediaStarts = session.stats.mediaStartAttempts;
  let settled = false;
  const operation = session.movePanTilt("left", () => {}, transport => new T8417(transport, 0), 0).then(() => { settled = true; });
  void operation.catch(() => {});
  try {
    await new Promise(resolve => setImmediate(resolve));
    const commands = sent.slice(before).filter(packet => packet.indexOf("XZYH") >= 0);
    assert.equal(commands.length, 1);
    const packet = commands[0]!, offset = packet.indexOf("XZYH");
    assert.equal(packet.readUInt16LE(offset + 4), 1700);
    assert.equal(packet[offset + 12], 0);
    assert.equal(packet[offset + 13], 1);
    const value = decryptEcbJson(packet.subarray(offset + 16));
    assert.equal(value.commandType, 6030);
    const data = value.data as Record<string, unknown>;
    assert.equal(data.cmd_type, 1);
    assert.equal(data.rotate_type, 1);
    assert.equal(data.zoom, 1);
    assert.equal(data.ivalue, -1);
    await assert.rejects(session.movePanTilt("right", () => {}, transport => new T8417(transport, 0), 0), /unavailable/);
    const badTail = Buffer.alloc(36, 0); badTail[4] = 1;
    deliver(socket, 1700, badTail, 1, 1, 0, true);
    const okReceipt = Buffer.alloc(36, 0); okReceipt.writeInt32LE(0);
    deliver(socket, 1700, okReceipt, 1, 2, 1, true);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(settled, false);
    deliver(socket, 1700, okReceipt, 1, 3, 0, true);
    await operation;
    assert.equal(session.stats.closeReason, "open");
    assert.equal(session.stats.mediaStartAttempts, mediaStarts);
  } finally {
    session.close();
    await operation.catch(() => {});
  }
});

for (const purpose of ["media", undefined] as const) {
  test(`standalone T8417 borrowed pan uses ${purpose ?? "default media"} direct viewer without restarting video`, async context => {
    const { session, socket, sent } = await peer(context, purpose);
    session.stats.videoOutputFrames = 1;
    const before = sent.length, starts = session.stats.mediaStartAttempts;
    let settled = false;
    const operation = session.movePanTilt("right", () => {}, transport => new T8417(transport, 0), 0).then(() => { settled = true; });
    void operation.catch(() => {});
    try {
      await new Promise(resolve => setImmediate(resolve));
      const commands = sent.slice(before).filter(packet => packet.indexOf("XZYH") >= 0);
      assert.equal(commands.length, 1);
      const packet = commands[0]!, offset = packet.indexOf("XZYH");
      assert.equal(packet.readUInt16LE(offset + 4), 1700);
      assert.equal(packet[offset + 12], 0);
      assert.equal(packet[offset + 13], 1);
      const value = decryptEcbJson(packet.subarray(offset + 16));
      assert.equal(value.commandType, 6030);
      assert.equal((value.data as Record<string, unknown>).rotate_type, 2);
      const result = Buffer.alloc(36, 0); result.writeInt32LE(0);
      deliver(socket, 1700, result, 1, 1, 1, true);
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(settled, false);
      deliver(socket, 1700, result, 1, 2, 0, true);
      await operation;
      assert.equal(session.stats.closeReason, "open");
      assert.equal(session.stats.mediaStartAttempts, starts);
      await assert.rejects(session.movePanTilt("left", () => {}, transport => new T8417(transport, 1), 1), /unavailable/);
    } finally {
      session.close();
      await operation.catch(() => {});
    }
  });
}

test("standalone T8417 cannot borrow a direct viewer before video is ready or when passive", async context => {
  const { session, sent } = await peer(context, "media");
  const before = sent.length;
  try {
    await assert.rejects(session.movePanTilt("left", () => {}, transport => new T8417(transport, 0), 0), /unavailable/);
    assert.equal(sent.length, before);
    assert.equal(session.stats.closeReason, "open");
  } finally { session.close(); }

  const passive = await peer(context, "passive");
  passive.session.stats.videoOutputFrames = 1;
  try {
    await assert.rejects(passive.session.movePanTilt("left", () => {}, transport => new T8417(transport, 0), 0), /unavailable/);
  } finally { passive.session.close(); }
});

test("direct viewer binding rejects changed identity, wrong model/type, and closed sessions", async context => {
  const { session } = await peer(context, "media");
  const binding = { stationSerial: "SYNTHETIC1234567", p2pDid: "TEST-12345678-TEST", appConnection: "", channel: 0, accountId: "synthetic-account" };
  assert.equal(session.hasDirectViewerBinding(binding), false);
  session.stats.videoOutputFrames = 1;
  assert.equal(session.hasDirectViewerBinding(binding), true);
  for (const change of [{ stationSerial: "other" }, { p2pDid: "other" }, { appConnection: "other" }, { channel: 1 }, { accountId: "other" }]) {
    assert.equal(session.hasDirectViewerBinding({ ...binding, ...change }), false);
  }
  session.close();
  assert.equal(session.hasDirectViewerBinding(binding), false);

  const otherModel = await peer(context, "media", { cameraModel: "T8423", stationModel: "T8423", cameraDeviceType: 38, stationDeviceType: 38 });
  otherModel.session.stats.videoOutputFrames = 1;
  assert.equal(otherModel.session.hasDirectViewerBinding(binding), false);
  otherModel.session.close();
});

test("standalone T8417 writeModelControlTrial decodes 36-byte signCode-1 zero-tail receipts and rejects nonzero", async context => {
  const { session, socket } = await peer(context, "control");
  const route = { model: "T8417", deviceType: 105, peerModel: "T8417", channel: 0, homeBaseAttached: false, selfPeer: true };
  try {
    const ok = session.writeModelControlTrial({ action: "ptz", direction: "left" }, route);
    await new Promise(resolve => setImmediate(resolve));
    const badTail = Buffer.alloc(36, 0); badTail[35] = 1;
    deliver(socket, 1700, badTail, 1, 1, 0, true);
    const badReserved = Buffer.alloc(36, 0);
    deliver(socket, 1700, badReserved, 1, 2, 0, true, 1);
    const okPayload = Buffer.alloc(36, 0); okPayload.writeInt32LE(0);
    deliver(socket, 1700, okPayload, 1, 3, 0, true);
    await ok;

    const fail = session.writeModelControlTrial({ action: "ptz", direction: "right" }, route);
    await new Promise(resolve => setImmediate(resolve));
    const errPayload = Buffer.alloc(36, 0); errPayload.writeInt32LE(-2);
    deliver(socket, 1700, errPayload, 1, 4, 0, true);
    await assert.rejects(fail, /rejected model control trial \(-2\)/);
  } finally {
    session.close();
  }
});

test("a late T8417 movement receipt cannot acknowledge a second move on the same direct viewer", async context => {
  const { session, socket, sent } = await peer(context, "media");
  session.stats.videoOutputFrames = 1;
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const move = (direction: "left" | "right") =>
    session.movePanTilt(direction, () => {}, transport => new T8417(transport, 0), 0);
  try {
    const first = assert.rejects(move("left"), /timed out/);
    await new Promise(resolve => setImmediate(resolve));
    context.mock.timers.tick(10_000);
    await first;
    const before = sent.length;
    const second = move("right");
    const rejected = assert.rejects(second, /unavailable/);
    void rejected.catch(() => undefined);
    await new Promise(resolve => setImmediate(resolve));
    deliver(socket, 1700, Buffer.alloc(36, 0), 1, 1, 0, true);
    await rejected;
    const newMoves = sent.slice(before).filter(packet => {
      const at = packet.indexOf("XZYH");
      return at >= 0 && packet.readUInt16LE(at + 4) === 1700;
    });
    assert.equal(newMoves.length, 0);
    assert.equal(session.stats.closeReason, "open");
  } finally {
    context.mock.timers.reset();
    session.close();
    await session.waitUntilClosed();
  }
});
