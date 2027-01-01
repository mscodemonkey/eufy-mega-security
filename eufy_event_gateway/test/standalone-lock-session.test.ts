/**
 * Exercises the standalone lock read through real session framing with a
 * synthetic peer. Tests own the sockets and assert every command that leaves
 * the session, so an actuator or settings write would fail them.
 */
import assert from "node:assert/strict";
import { createCipheriv, createDecipheriv, createECDH, createHmac } from "node:crypto";
import { Socket } from "node:dgram";
import test, { type TestContext } from "node:test";
import { FirstPartyPpcsSession } from "../src/stream/first-party-ppcs.js";
import type { StandaloneLockQuery } from "../src/provider/standalone-lock-status.js";
import { T85V0StatusError, t85v0StatusFailureSummary } from "../src/provider/t85v0-status.js";

const peerAddress = { address: "127.0.0.1", port: 12345 };
const accountId = "synthetic-account", keyTime = 0x65010203;
const queries: Record<"classic" | "framed", StandaloneLockQuery> = {
  classic: { format: "classic", serial: "T8520N2000000001", accountId, timezone: "AEST-10", keyTime },
  framed: { format: "framed", serial: "T8502N1000000001", accountId, timezone: null, keyTime },
};
const levelOneKey = Buffer.from(queries.classic.serial.slice(-7) + "-12345678");
const refusal = Buffer.alloc(36); refusal.writeInt32LE(-103);
const settle = async () => { for (let index = 0; index < 5; index++) await new Promise(resolve => setImmediate(resolve)); };

/** Deliver one complete command through the socket listener, optionally from a foreign peer. */
function deliver(socket: Socket, command: number, payload: Buffer, sequence: number, sign = 0, from = peerAddress): void {
  const frame = Buffer.alloc(16); frame.write("XZYH"); frame.writeUInt16LE(command, 4); frame.writeUInt32LE(payload.length, 6); frame[13] = sign;
  const header = Buffer.from([0xf1, 0xd0, 0, 0, 0xd1, 0, 0, 0]); header.writeUInt16BE(sequence, 6);
  socket.emit("message", Buffer.concat([header, frame, payload]), from);
}

/** Open one session on a synthetic peer without binding a socket or using the network. */
async function open(context: TestContext, format: "classic" | "framed", options: { standaloneLockStatus?: boolean; standaloneLockControl?: boolean; resolveCipherKey?: () => Promise<string> } = { standaloneLockStatus: true }) {
  let socket!: Socket; const sent: Buffer[] = [];
  context.mock.method(Socket.prototype, "bind", function(this: Socket) {
    socket = this; queueMicrotask(() => this.emit("message", Buffer.from([0xf1, 0x42, 0, 0]), peerAddress)); return this;
  });
  context.mock.method(Socket.prototype, "send", (data: Buffer) => { sent.push(Buffer.from(data)); });
  context.mock.method(Socket.prototype, "close", function(this: Socket) { return this; });
  context.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: Date.now() });
  const query = queries[format];
  const session = new FirstPartyPpcsSession({ stationSerial: query.serial, p2pDid: "TEST-12345678-TEST", appConnection: "", dskKey: "synthetic",
    channel: 0, homeBaseAttached: false, cameraModel: format === "classic" ? "T8520" : "T8502", accountId, purpose: "control",
    maxSeconds: 45, resolveCipherKey: async () => undefined, ...options });
  await session.start();
  const commands = () => sent.filter(value => value.subarray(8, 12).toString() === "XZYH");
  const requests = () => commands().filter(value => value.readUInt16LE(12) === 1350);
  const body = (index: number) => JSON.parse(requests()[index]!.subarray(24).toString());
  const start = async () => {
    const phases: string[] = [];
    const operation = session.readStandaloneLockStatus(query, () => undefined, phase => phases.push(phase));
    let error: unknown; const failed = operation.then(() => undefined, value => { error = value; });
    return { operation, phases, failure: async () => { await failed; assert.ok(error instanceof T85V0StatusError); return error; } };
  };
  const reach = async () => { context.mock.timers.tick(50); await settle(); context.mock.timers.tick(1_500); await settle(); };
  return { session, socket, commands, requests, body, start, reach };
}

const classicReply = Buffer.from(JSON.stringify({ cmd: 1955, payload: { code: 0, slBattery: "82", slState: "4", trigger: 2 } }));

test("classic lock is queried once in clear after its explicit key refusal", async context => {
  const peer = await open(context, "classic");
  try {
    const { operation, phases } = await peer.start();
    await settle(); context.mock.timers.tick(5_000); await settle();
    assert.equal(peer.requests().length, 0, "no query before protection is settled");
    deliver(peer.socket, 1100, refusal, 0);
    await peer.reach();
    assert.equal(peer.requests().length, 1);
    const wire = peer.requests()[0]!;
    assert.deepEqual([wire.readUInt16LE(18), wire[20], wire[21]], [1, 0, 0], "version 1, channel 0, no outer encryption");
    assert.equal(peer.body(0).cmd, 1955);
    let settled = false; void operation.then(() => { settled = true; });
    deliver(peer.socket, 1351, classicReply, 1, 0, { address: "127.0.0.2", port: 12345 });
    deliver(peer.socket, 1350, Buffer.alloc(132), 1);
    await settle(); assert.equal(settled, false, "acceptance and foreign peers are not answers");
    deliver(peer.socket, 1351, classicReply, 2);
    assert.deepEqual(await operation, { reportedState: "locked", batteryPercent: 82, physicalConfirmationRequired: true, protection: "clear" });
    context.mock.timers.tick(20_000);
    assert.deepEqual(phases, ["protection", "reply"]);
    assert.ok(peer.commands().every(value => value.readUInt16LE(12) === 1100 || value.readUInt16LE(12) === 1350));
    assert.equal(peer.requests().length, 1);
  } finally { peer.session.close(); context.mock.timers.reset(); }
});

test("a refusal inside the level-one envelope is recognised", async context => {
  const peer = await open(context, "classic");
  try {
    const { operation } = await peer.start(); await settle();
    const cipher = createCipheriv("aes-128-ecb", Buffer.from(queries.classic.serial.slice(-7) + "-12345678"), null); cipher.setAutoPadding(false);
    const plain = Buffer.alloc(144); plain.writeInt32LE(-103);
    deliver(peer.socket, 1100, Buffer.concat([cipher.update(plain), cipher.final()]), 0, 1);
    await peer.reach(); assert.equal(peer.requests().length, 1);
    deliver(peer.socket, 1351, classicReply, 1);
    assert.equal((await operation).protection, "clear");
  } finally { peer.session.close(); context.mock.timers.reset(); }
});

test("missing or unrelated key negotiation never falls back to clear for a framed lock", async context => {
  const peer = await open(context, "framed");
  try {
    const { failure } = await peer.start(); await settle();
    const other = Buffer.alloc(36); other.writeInt32LE(-1); deliver(peer.socket, 1100, other, 0);
    for (let index = 0; index < 210; index++) { context.mock.timers.tick(50); await settle(); }
    const error = await failure();
    assert.equal(error.stage, "timeout"); assert.equal(peer.requests().length, 0);
    assert.deepEqual(error.detail, { keyReply: "unusable" });
  } finally { peer.session.close(); context.mock.timers.reset(); }
});

for (const [name, answer, wait, keyReply] of [
  ["never answers the key request", null, 5_000, "none"],
  ["names no cipher", Buffer.alloc(64), 50, "no_cipher"],
  ["answers in an unknown shape", Buffer.from([1, 0]), 5_000, "unusable"],
] as const) test(`classic lock that ${name} is still asked, in clear and then at level one`, async context => {
  const peer = await open(context, "classic");
  try {
    const { operation } = await peer.start(); await settle();
    if (answer) deliver(peer.socket, 1100, answer, 0);
    for (let waited = 0; waited < wait; waited += 50) { assert.equal(peer.requests().length, 0); context.mock.timers.tick(50); await settle(); }
    await peer.reach();
    assert.equal(peer.requests().length, 1); assert.equal(peer.body(0).cmd, 1955); assert.equal(peer.requests()[0]![21], 0);
    context.mock.timers.tick(12_000); await settle();
    const wire = peer.requests()[1]!; assert.equal(peer.requests().length, 2); assert.equal(wire[21], 1);
    const cipher = createDecipheriv("aes-128-ecb", levelOneKey, null); cipher.setAutoPadding(false);
    const plain = Buffer.concat([cipher.update(wire.subarray(24)), cipher.final()]).toString().replace(/\0+$/, "");
    assert.equal(JSON.parse(plain).cmd, 1955);
    deliver(peer.socket, 1351, classicReply, 1);
    assert.deepEqual(await operation, { reportedState: "locked", batteryPercent: 82, physicalConfirmationRequired: true, protection: "level1", keyReply });
  } finally { peer.session.close(); context.mock.timers.reset(); }
});

test("a failed key exchange never falls back, even for a classic lock", async context => {
  const peer = await open(context, "classic");
  try {
    const { failure } = await peer.start(); await settle();
    const cipher = createCipheriv("aes-128-ecb", levelOneKey, null); cipher.setAutoPadding(false);
    const plain = Buffer.alloc(144); plain.writeInt32LE(3);
    deliver(peer.socket, 1100, Buffer.concat([cipher.update(plain), cipher.final()]), 0, 1); await settle();
    await peer.reach();
    assert.equal((await failure()).stage, "session"); assert.equal(peer.requests().length, 0);
  } finally { peer.session.close(); context.mock.timers.reset(); }
});

test("ordinary control sessions ignore the refusal and cannot use the lock read", async context => {
  const peer = await open(context, "classic", {});
  try {
    deliver(peer.socket, 1100, refusal, 0);
    await assert.rejects(peer.session.readStandaloneLockStatus(queries.classic, () => undefined), /admission/);
    assert.equal(peer.requests().length, 0);
  } finally { peer.session.close(); context.mock.timers.reset(); }
});

test("a silent lock is asked twice and then times out with fixed evidence", async context => {
  const peer = await open(context, "classic");
  try {
    const { failure } = await peer.start(); await settle(); deliver(peer.socket, 1100, refusal, 0); await peer.reach();
    context.mock.timers.tick(12_000); await settle(); assert.equal(peer.requests().length, 2);
    context.mock.timers.tick(12_000); await settle();
    const error = await failure();
    assert.equal(error.stage, "timeout"); assert.equal(error.boundary, "reply");
    assert.deepEqual(error.detail, { protection: "clear" }); assert.equal(error.query?.sent, true);
    assert.equal(peer.requests().length, 2);
    assert.ok([0, 1].every(index => peer.body(index).cmd === 1955));
  } finally { peer.session.close(); context.mock.timers.reset(); }
});

for (const answered of [true, false]) test(`an unexplained positive result ${answered ? "still accepts the status that follows" : "is reported without repeating the read"}`, async context => {
  const peer = await open(context, "classic");
  try {
    const { operation, failure } = await peer.start(); await settle(); deliver(peer.socket, 1100, Buffer.alloc(64), 0); await peer.reach();
    const code = Buffer.alloc(132); code.writeInt32LE(3); code[8] = 82; deliver(peer.socket, 1350, code, 1);
    context.mock.timers.tick(2_000); await settle();
    if (answered) {
      deliver(peer.socket, 1351, classicReply, 2);
      assert.deepEqual(await operation, { reportedState: "locked", batteryPercent: 82, physicalConfirmationRequired: true, protection: "clear", keyReply: "no_cipher" });
    } else {
      context.mock.timers.tick(10_000);
      const error = await failure();
      assert.equal(error.stage, "timeout");
      assert.deepEqual(error.detail, { protection: "clear", keyReply: "no_cipher", deviceCode: 3, resultExtraBytes: 1 });
      assert.match(t85v0StatusFailureSummary(error), /device_code=3 result_extra_bytes=1 query_sent=true/);
    }
    assert.equal(peer.requests().length, 1);
  } finally { peer.session.close(); context.mock.timers.reset(); }
});

for (const [name, act, stage] of [
  ["device refusal", (peer: Awaited<ReturnType<typeof open>>) => { const code = Buffer.alloc(132); code.writeInt32LE(-110); deliver(peer.socket, 1350, code, 1); }, "rejected"],
  ["session closure", (peer: Awaited<ReturnType<typeof open>>) => peer.session.close(), "cancelled"],
] as const) test(`standalone read ends on ${name}`, async context => {
  const peer = await open(context, "classic");
  try {
    const { failure } = await peer.start(); await settle(); deliver(peer.socket, 1100, refusal, 0); await peer.reach();
    act(peer);
    const error = await failure();
    assert.equal(error.stage, stage); assert.equal(error.detail?.deviceCode, stage === "rejected" ? -110 : undefined);
    context.mock.timers.tick(30_000); assert.equal(peer.requests().length, 1);
  } finally { peer.session.close(); context.mock.timers.reset(); }
});

test("framed lock may correct the sequence once and only opcode 34 is sent", async context => {
  const peer = await open(context, "framed");
  try {
    const { failure } = await peer.start(); await settle(); deliver(peer.socket, 1100, refusal, 0); await peer.reach();
    assert.equal(peer.body(0).payload.seq_num, keyTime);
    const refused = Buffer.alloc(132); refused.writeInt32LE(-151); deliver(peer.socket, 1350, refused, 1);
    const mark = Buffer.from(JSON.stringify({ cmd: 1916, payload: { lock_cmd: 34, seq_num: keyTime + 50 } }));
    deliver(peer.socket, 1351, mark, 2); deliver(peer.socket, 1351, mark, 3);
    assert.equal(peer.requests().length, 2);
    assert.equal(peer.body(1).payload.seq_num, keyTime + 51);
    for (const index of [0, 1]) {
      assert.equal(peer.body(index).payload.apiCommand, 6012);
      assert.equal(Buffer.from(peer.body(index).payload.lock_payload, "hex").readUInt16BE(7), 0x4022);
    }
    context.mock.timers.tick(12_000);
    assert.equal((await failure()).stage, "timeout");
  } finally { peer.session.close(); context.mock.timers.reset(); }
});

const lockKey = createECDH("prime256v1"); lockKey.generateKeys();
const member = { format: "classic" as const, keyTime: 0, serial: queries.classic.serial, accountId, shortUserId: "0003", userName: "Someone", publicKey: lockKey.getPublicKey("hex").slice(2) };
const result = (code: number): Buffer => { const body = Buffer.alloc(132); body.writeInt32LE(code); return body; };
const notice = (cmd: number, payload: unknown): Buffer => Buffer.from(JSON.stringify({ cmd, payload }));

/** Issue one command on an admitted synthetic lock and record how often it was dispatched. */
async function commanding(context: TestContext, options: { standaloneLockStatus?: boolean; standaloneLockControl?: boolean } = { standaloneLockStatus: true, standaloneLockControl: true }) {
  const peer = await open(context, "classic", options); let sent = 0;
  const issue = () => peer.session.commandStandaloneLock(member, "lock", 7, () => undefined, () => { sent++; });
  return { ...peer, issue, sent: () => sent };
}

for (const [name, act, expected, dispatches] of [
  ["its own report", (socket: Socket) => { deliver(socket, 1350, result(0), 0); deliver(socket, 1351, notice(1955, { code: 0, slState: "3" }), 1);
    deliver(socket, 1351, notice(1955, { code: 0, slState: "4" }), 2); }, { resultCode: 0, reported: true }, 1],
  ["a refusal", (socket: Socket) => { deliver(socket, 1350, result(-110), 0); }, { resultCode: -110, reported: false }, 1],
  ["one corrected sequence", (socket: Socket) => { deliver(socket, 1350, result(-151), 0); deliver(socket, 1351, notice(1916, { seq_num: 90 }), 1);
    deliver(socket, 1350, result(-151), 2); }, { resultCode: -151, reported: false }, 2],
] as const) test(`a lock command settles on ${name}`, async context => {
  const peer = await commanding(context);
  try {
    const operation = peer.issue(); act(peer.socket);
    assert.deepEqual(await operation, expected);
    assert.equal(peer.requests().length, dispatches); assert.equal(peer.sent(), dispatches);
    assert.ok([...Array(dispatches).keys()].every(index => peer.body(index).cmd === 1961));
    await assert.rejects(peer.issue(), /admission/, "one command per connection");
  } finally { peer.session.close(); context.mock.timers.reset(); }
});

test("a silent or merely accepting lock never receives the command twice", async context => {
  for (const accepted of [false, true]) {
    const peer = await commanding(context);
    try {
      const operation = peer.issue(); if (accepted) deliver(peer.socket, 1350, result(0), 0);

      // A sequence notice without a refusal is ordinary information, not permission to repeat.
      deliver(peer.socket, 1351, notice(1916, { seq_num: 90 }), 1);
      deliver(peer.socket, 1350, result(-110), 2, 0, { address: "127.0.0.2", port: 12345 });
      context.mock.timers.tick(20_000);
      assert.deepEqual(await operation, { resultCode: accepted ? 0 : null, reported: false }); assert.equal(peer.requests().length, 1);
    } finally { peer.session.close(); context.mock.timers.reset(); context.mock.restoreAll(); }
  }
});

test("a read-only session cannot send a command", async context => {
  const peer = await commanding(context, { standaloneLockStatus: true });
  try { await assert.rejects(peer.issue(), /admission/); assert.equal(peer.requests().length, 0); }
  finally { peer.session.close(); context.mock.timers.reset(); }
});

test("a framed command needs the explicit key refusal and treats zero as accepted only", async context => {
  const identity = { ...member, format: "framed" as const, serial: queries.framed.serial, publicKey: "", keyTime };
  const peer = await open(context, "framed", { standaloneLockStatus: true, standaloneLockControl: true });
  const issue = () => peer.session.commandStandaloneLock(identity, "unlock", keyTime, () => undefined, () => undefined);
  try {
    await assert.rejects(issue(), /admission/); assert.equal(peer.requests().length, 0);
    deliver(peer.socket, 1100, refusal, 0);
    const operation = issue();
    deliver(peer.socket, 1350, result(-151), 1); deliver(peer.socket, 1351, notice(1916, { lock_cmd: 35, seq_num: keyTime + 5 }), 2);
    assert.deepEqual([0, 1].map(index => [peer.body(index).payload.apiCommand, peer.body(index).payload.seq_num]), [[6018, keyTime], [6018, keyTime + 6]]);
    const key = Buffer.concat([Buffer.from(accountId.slice(-12)), Buffer.from("65010203", "hex")]);
    const cipher = createCipheriv("aes-128-cbc", key, Buffer.from(identity.serial)), sealed = Buffer.concat([cipher.update(Buffer.from([0])), cipher.final()]);
    const frame = Buffer.concat([Buffer.from([0xff, 9, 26, 0, 3, 0, 2, 0x48, 35]), sealed]);
    const answer = Buffer.concat([frame, Buffer.from([frame.reduce((sum, byte) => sum ^ byte, 0)])]).toString("hex");
    deliver(peer.socket, 1351, notice(1940, { dev_sn: identity.serial, time: "65010203", lock_payload: answer }), 3);
    assert.deepEqual(await operation, { resultCode: 0, reported: false }); assert.equal(peer.requests().length, 2);
  } finally { peer.session.close(); context.mock.timers.reset(); }
});

test("a rejected sequence that is never corrected counts as a refusal", async context => {
  const peer = await commanding(context);
  try {
    const operation = peer.issue(); deliver(peer.socket, 1350, result(-151), 0); context.mock.timers.tick(20_000);
    assert.deepEqual(await operation, { resultCode: -151, reported: false }); assert.equal(peer.requests().length, 1);
  } finally { peer.session.close(); context.mock.timers.reset(); }
});

/** Seal or open one synthetic level-two envelope under the key that the peer negotiated. */
const sessionKey = Buffer.alloc(32, 9), extra = Buffer.from("eufy security");
function seal(clear: Buffer): Buffer {
  const nonce = Buffer.alloc(12, 7), cipher = createCipheriv("aes-256-gcm", sessionKey, nonce); cipher.setAAD(extra);
  const sealed = Buffer.concat([cipher.update(clear), cipher.final()]);
  return Buffer.concat([cipher.getAuthTag(), nonce, Buffer.alloc(4), sealed]);
}
function unseal(wire: Buffer): Record<string, unknown> {
  const body = wire.subarray(24), decipher = createDecipheriv("aes-256-gcm", sessionKey, body.subarray(16, 28));
  decipher.setAAD(extra); decipher.setAuthTag(body.subarray(0, 16));
  return JSON.parse(Buffer.concat([decipher.update(body.subarray(32)), decipher.final()]).toString()) as Record<string, unknown>;
}

/** Complete a synthetic key exchange, which neither tested lock has offered. */
async function negotiated(context: TestContext, format: "classic" | "framed" = "classic") {
  const recipient = createECDH("prime256v1"); recipient.setPrivateKey(Buffer.alloc(32, 1));
  const ephemeral = createECDH("prime256v1"); ephemeral.setPrivateKey(Buffer.alloc(32, 2));
  const shared = ephemeral.computeSecret(recipient.getPublicKey()), label = Buffer.from("ECIES");
  const hmac = (data: Buffer): Buffer => createHmac("sha256", shared).update(data).digest();
  const wrap = createCipheriv("aes-128-cbc", hmac(Buffer.concat([hmac(label), label])).subarray(0, 16), Buffer.alloc(16, 3));
  const plain = Buffer.alloc(144); plain.writeUInt16LE(1);
  Buffer.concat([ephemeral.getPublicKey(undefined, "compressed"), Buffer.alloc(16, 3), wrap.update(sessionKey), wrap.final()]).copy(plain, 4);
  const peer = await open(context, format, { standaloneLockStatus: true, standaloneLockControl: true,
    resolveCipherKey: async () => recipient.getPrivateKey().toString("hex") });
  const cipher = createCipheriv("aes-128-ecb", Buffer.from(queries[format].serial.slice(-7) + "-12345678"), null); cipher.setAutoPadding(false);
  deliver(peer.socket, 1100, Buffer.concat([cipher.update(plain), cipher.final()]), 0, 1); await settle();
  return peer;
}

test("only an answer under the session key is marked authenticated", async context => {
  for (const sign of [8, 1]) {
    const peer = await negotiated(context);
    try {
      const { operation } = await peer.start(); await peer.reach();
      assert.equal(unseal(peer.requests()[0]!).cmd, 1955);
      let settled = false; void operation.then(() => { settled = true; });
      deliver(peer.socket, 1351, classicReply, 1); await settle(); assert.equal(settled, false, "a clear answer is ignored");
      const weak = createCipheriv("aes-128-ecb", levelOneKey, null); weak.setAutoPadding(false);
      const padded = Buffer.alloc(Math.ceil(classicReply.length / 16) * 16); classicReply.copy(padded);
      deliver(peer.socket, 1351, sign === 8 ? seal(classicReply) : Buffer.concat([weak.update(padded), weak.final()]), 2, sign);
      const summary = await operation;
      assert.equal(summary.reportedState, "locked"); assert.equal(summary.authenticated, sign === 8 ? true : undefined);
      assert.equal(summary.serial === undefined, sign === 1); assert.equal(summary.reportedAt, undefined, "a classic answer has no time to offer");
    } finally { peer.session.close(); context.mock.timers.reset(); context.mock.restoreAll(); }
  }
});

test("a framed answer under the session key is dated by the query time it repeats", async context => {
  const peer = await negotiated(context, "framed");
  try {
    const { operation } = await peer.start(); await peer.reach();
    const inner = createCipheriv("aes-128-cbc", Buffer.concat([Buffer.from(accountId.slice(-12)), Buffer.from("65010203", "hex")]), Buffer.from(queries.framed.serial));
    const sealed = Buffer.concat([inner.update(Buffer.from([0, 0xa1, 1, 91, 0xa2, 1, 4])), inner.final()]);
    const frame = Buffer.concat([Buffer.from([0xff, 9, 26, 0, 3, 0, 2, 0x48, 34]), sealed]);
    const answer = Buffer.concat([frame, Buffer.from([frame.reduce((sum, byte) => sum ^ byte, 0)])]).toString("hex");
    const report = (time: string) => seal(notice(1940, { dev_sn: queries.framed.serial, time, lock_payload: answer }));
    let settled = false; void operation.then(() => { settled = true; });
    deliver(peer.socket, 1351, report("65010202"), 1, 8); await settle(); assert.equal(settled, false, "an answer to an earlier query is ignored");
    deliver(peer.socket, 1351, report("65010203"), 2, 8);
    const summary = await operation;
    assert.deepEqual([summary.reportedState, summary.authenticated, summary.serial, summary.reportedAt], ["locked", true, queries.framed.serial, keyTime]);
  } finally { peer.session.close(); context.mock.timers.reset(); }
});

test("a command under the session key ignores answers outside it", async context => {
  const peer = await negotiated(context);
  try {
    const operation = peer.session.commandStandaloneLock(member, "lock", 7, () => undefined, () => undefined);
    assert.equal(unseal(peer.requests()[0]!).cmd, 1961);
    const report = notice(1955, { code: 0, slState: "4" }); let settled = false; void operation.then(() => { settled = true; });
    const damaged = seal(report); damaged[40]! ^= 1;
    deliver(peer.socket, 1351, report, 1); deliver(peer.socket, 1351, damaged, 2, 8); await settle(); assert.equal(settled, false);
    deliver(peer.socket, 1351, seal(report), 3, 8);
    assert.deepEqual(await operation, { resultCode: 0, reported: true });
  } finally { peer.session.close(); context.mock.timers.reset(); }
});
