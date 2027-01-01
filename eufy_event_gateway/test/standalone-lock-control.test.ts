/**
 * Verifies each lock command from the lock's side. A synthetic key pair
 * opens each request, so tests check meaning and protection instead of copies
 * of the implementation. No socket, account or real lock is involved.
 */
import assert from "node:assert/strict";
import { createCipheriv, createDecipheriv, createECDH, createHmac } from "node:crypto";
import test from "node:test";
import {
  buildLockCommand, confirmLockState, decodeLockCommandNotice, lockCommandOutcome, lockReadingEvidence, validLockCommandIdentity,
  type LockCommandIdentity, type LockStateEvidence,
} from "../src/provider/standalone-lock-control.js";

const lock = createECDH("prime256v1"); lock.setPrivateKey(Buffer.alloc(32, 7));
const identity: LockCommandIdentity = { format: "classic", keyTime: 0, serial: "T8520N2000000001", accountId: "0".repeat(40), shortUserId: "0003",
  userName: "Someone", publicKey: lock.getPublicKey("hex").slice(2) };

/** Independently derive the envelope key as the lock does, then open both layers. */
function open(request: Buffer): { outer: Record<string, unknown>; inner: Record<string, unknown> } {
  const outer = JSON.parse(request.toString()) as Record<string, unknown>;
  const blob = Buffer.from(outer.key as string, "hex"); assert.equal(blob.length, 129);
  const shared = lock.computeSecret(blob.subarray(0, 33)), hmac = (data: Buffer) => createHmac("sha256", shared).update(data).digest();
  const label = Buffer.from("ECIES"), a = hmac(label), b = hmac(a);
  const derived = Buffer.concat([hmac(Buffer.concat([a, label])), hmac(Buffer.concat([b, label]))]);
  assert.deepEqual(createHmac("sha256", derived.subarray(16, 48)).update(blob.subarray(33, 97)).digest(), blob.subarray(97));
  const keyCipher = createDecipheriv("aes-128-cbc", derived.subarray(0, 16), blob.subarray(33, 49));
  const spelling = Buffer.concat([keyCipher.update(blob.subarray(49, 97)), keyCipher.final()]).toString();
  assert.match(spelling, /^[0-9A-F]{32}$/);
  const cipher = createDecipheriv("aes-128-cbc", Buffer.from(spelling, "hex"), Buffer.from(identity.serial));
  return { outer, inner: JSON.parse(Buffer.concat([cipher.update(Buffer.from(outer.payload as string, "base64")), cipher.final()]).toString()) };
}

test("lock is operation 1 and unlock is operation 0, sealed for this lock only", () => {
  for (const [command, operation] of [["lock", 1], ["unlock", 0]] as const) {
    const request = buildLockCommand(identity, command, 42), { outer, inner } = open(request);
    assert.deepEqual([outer.cmd, outer.account_id, outer.mChannel, outer.mValue3], [1961, identity.accountId, 0, 0]);
    assert.deepEqual(inner, { shortUserId: "0003", slOperation: operation, userId: identity.accountId, userName: "Someone", seq_num: 42 });
    assert.ok(!request.toString().includes("Someone") && !request.toString().includes("="));
    assert.ok(request.length < 1000, "one datagram");
  }
  const again = [1, 1].map(sequence => JSON.parse(buildLockCommand(identity, "lock", sequence).toString()));
  assert.notEqual(again[0].key, again[1].key); assert.notEqual(again[0].payload, again[1].payload);
});

test("incomplete identities and bad keys cannot produce a command", () => {
  for (const change of [{ serial: "T8502N1000000001" }, { shortUserId: "" }, { shortUserId: "3" }, { userName: "" }, { accountId: "" },
    { publicKey: "" }, { publicKey: "00".repeat(64) }]) {
    const value = { ...identity, ...change };
    assert.equal(validLockCommandIdentity(value), false); assert.throws(() => buildLockCommand(value, "lock", 1));
  }
  assert.throws(() => buildLockCommand(identity, "open" as "lock", 1)); assert.throws(() => buildLockCommand(identity, "lock", -1));
});

test("only a report of the requested state or an explicit failure answers a command", () => {
  const report = (payload: unknown, cmd = 1955) => ({ cmd, payload });
  assert.deepEqual(decodeLockCommandNotice(report({ code: 0, slState: "4" }), "lock", identity), { kind: "result", code: 0 });
  assert.deepEqual(decodeLockCommandNotice(report({ code: 0, slState: "3" }), "unlock", identity), { kind: "result", code: 0 });
  assert.equal(decodeLockCommandNotice(report({ code: 0, slState: "3" }), "lock", identity), null);
  assert.deepEqual(decodeLockCommandNotice(report({ code: -108, slState: "3" }), "lock", identity), { kind: "result", code: -108 });
  assert.deepEqual(decodeLockCommandNotice(report({ seq_num: 50 }, 1916), "lock", identity), { kind: "sequence", next: 51 });
  for (const value of [report(null), report("{"), report({ slState: "4" }), report({ seq_num: -1 }, 1916), report({ code: 0, slState: "4" }, 7)]) {
    assert.equal(decodeLockCommandNotice(value, "lock", identity), null);
  }
});

const framed: LockCommandIdentity = { format: "framed", serial: "T8502N1000000001", accountId: "0".repeat(28) + "abcdefabcdef", shortUserId: "0003",
  userName: "Someone", publicKey: "", keyTime: 0x65010203 };
const framedKey = Buffer.concat([Buffer.from("abcdefabcdef"), Buffer.from("65010203", "hex")]), framedIv = Buffer.from(framed.serial);

/** Build a lock answer without using the module under test. */
function framedAnswer(code: number, options: { opcode?: number; time?: string; serial?: string } = {}): Record<string, unknown> {
  const cipher = createCipheriv("aes-128-cbc", framedKey, framedIv), sealed = Buffer.concat([cipher.update(Buffer.from([code & 255])), cipher.final()]);
  const frame = Buffer.concat([Buffer.from([0xff, 9, sealed.length + 10, 0, 3, 0, 2, 0x48, options.opcode ?? 35]), sealed]);
  return { cmd: 1940, payload: { dev_sn: options.serial ?? framed.serial, time: options.time ?? "65010203",
    lock_payload: Buffer.concat([frame, Buffer.from([frame.reduce((sum, byte) => sum ^ byte, 0)])]).toString("hex") } };
}

test("a T8502 locks with 0 and unlocks with 1, the opposite of a T8520", () => {
  for (const [command, value] of [["lock", 0], ["unlock", 1]] as const) {
    const outer = JSON.parse(buildLockCommand(framed, command, 77).toString());
    assert.deepEqual([outer.cmd, outer.account_id, outer.mChannel, outer.mValue3], [1940, framed.accountId, 0, 0]);
    assert.deepEqual([outer.payload.apiCommand, outer.payload.seq_num, outer.payload.time], [6018, 77, framed.keyTime]);
    const frame = Buffer.from(outer.payload.lock_payload, "hex");
    assert.deepEqual([...frame.subarray(0, 9)], [0xff, 9, frame.length, 0, 3, 0, 2, 0x40, 35]);
    assert.equal(frame.reduce((sum, byte) => sum ^ byte, 0), 0);
    const cipher = createDecipheriv("aes-128-cbc", framedKey, framedIv);
    const plain = Buffer.concat([cipher.update(frame.subarray(9, -1)), cipher.final()]); assert.equal(plain.length % 16, 0);
    assert.deepEqual([plain[0], plain[1]], [0xa1, 4]);
    const rest = Buffer.concat([Buffer.from([0xa2, 40]), Buffer.from(framed.accountId), Buffer.from([0xa3, 1, value, 0xa4, 7]), Buffer.from("Someone"), Buffer.from([0xa5, 2, 0, 3])]);
    assert.deepEqual(plain.subarray(6, 6 + rest.length), rest); assert.ok(plain.subarray(6 + rest.length).every(byte => byte === 0));
  }
});

test("neither format accepts the other lock", () => {
  for (const value of [{ ...framed, format: "classic" as const }, { ...framed, serial: identity.serial }, { ...identity, format: "framed" as const },
    { ...framed, keyTime: -1 }, { ...framed, shortUserId: "3" }]) {
    assert.equal(validLockCommandIdentity(value), false); assert.throws(() => buildLockCommand(value, "lock", 1));
  }
});

test("a T8502 result must match this command's opcode, time and lock", () => {
  assert.deepEqual(decodeLockCommandNotice(framedAnswer(0), "lock", framed), { kind: "result", code: 0 });
  assert.deepEqual(decodeLockCommandNotice(framedAnswer(-3), "lock", framed), { kind: "result", code: -3 });
  assert.deepEqual(decodeLockCommandNotice({ cmd: 1916, payload: { lock_cmd: 35, seq_num: 9 } }, "lock", framed), { kind: "sequence", next: 10 });
  const damaged = framedAnswer(0); (damaged.payload as { lock_payload: string }).lock_payload += "00";
  for (const value of [framedAnswer(0, { opcode: 34 }), framedAnswer(0, { opcode: 0x4a }), framedAnswer(0, { time: "65010204" }),
    framedAnswer(0, { serial: "T8502N1000000002" }), damaged, { cmd: 1955, payload: { code: 0, slState: "4" } },
    { cmd: 1916, payload: { lock_cmd: 34, seq_num: 9 } }]) assert.equal(decodeLockCommandNotice(value, "lock", framed), null);
});

test("only an authenticated reading of this lock and state, dated between the command and its receipt, is proof", () => {
  const sent = 1_800_000_000, received = sent + 5, serial = identity.serial;
  const good: LockStateEvidence = { serial, state: "locked", available: true, authenticated: true, reportedAt: sent + 1 };
  const proof = { serial, state: "locked", authenticated: true, reportedAt: sent + 1, requestedAt: sent } as const;
  assert.deepEqual(confirmLockState(good, serial, "locked", sent, received), proof);
  assert.deepEqual(confirmLockState({ ...good, reportedAt: received }, serial, "locked", sent, received), { ...proof, reportedAt: received }, "received in the same second");
  const accepted = { resultCode: 0, reported: true }, silent = { resultCode: null, reported: false }, refused = { resultCode: -110, reported: false };
  assert.equal(lockCommandOutcome(accepted, proof), "confirmed"); assert.equal(lockCommandOutcome(silent, proof), "confirmed");
  assert.equal(lockCommandOutcome(refused, proof), "refused", "a refusal stands although the state matches afterwards");
  for (const [name, change] of [
    ["stale", { reportedAt: sent - 60 }], ["same second", { reportedAt: sent }], ["next second", { reportedAt: received + 1 }], ["far future", { reportedAt: 0xffffffff }], ["missing time", { reportedAt: null }], ["unusable time", { reportedAt: Number.NaN }],
    ["wrong lock", { serial: "T8520N2000000002" }], ["unnamed lock", { serial: null }], ["wrong state", { state: "unlocked" }], ["unknown", { state: "unknown" }],
    ["unavailable", { available: false }], ["unauthenticated", { authenticated: false }],
  ] as const) {
    const confirmation = confirmLockState({ ...good, ...change } as LockStateEvidence, serial, "locked", sent, received);
    assert.equal(confirmation, null, name); assert.equal(lockCommandOutcome(accepted, confirmation), "unconfirmed", name);
  }
  assert.equal(confirmLockState(lockReadingEvidence(null), serial, "locked", sent, received), null, "missing reading");
  assert.equal(confirmLockState(good, serial, "locked", Number.NaN, received), null, "unknown command time");
  assert.equal(confirmLockState(good, serial, "locked", sent, Number.NaN), null, "unknown receipt time");
});
