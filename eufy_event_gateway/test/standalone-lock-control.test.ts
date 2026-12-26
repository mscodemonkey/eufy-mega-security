/**
 * Verifies the T8520 lock command from the lock's side. A synthetic key pair
 * opens each request, so tests check meaning and protection instead of copies
 * of the implementation. No socket, account or real lock is involved.
 */
import assert from "node:assert/strict";
import { createDecipheriv, createECDH, createHmac } from "node:crypto";
import test from "node:test";
import {
  buildClassicLockCommand, decodeClassicLockCommandNotice, validClassicLockCommandIdentity, type ClassicLockCommandIdentity,
} from "../src/provider/standalone-lock-control.js";

const lock = createECDH("prime256v1"); lock.setPrivateKey(Buffer.alloc(32, 7));
const identity: ClassicLockCommandIdentity = { serial: "T8520N2000000001", accountId: "0".repeat(40), shortUserId: "0003",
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
    const request = buildClassicLockCommand(identity, command, 42), { outer, inner } = open(request);
    assert.deepEqual([outer.cmd, outer.account_id, outer.mChannel, outer.mValue3], [1961, identity.accountId, 0, 0]);
    assert.deepEqual(inner, { shortUserId: "0003", slOperation: operation, userId: identity.accountId, userName: "Someone", seq_num: 42 });
    assert.ok(!request.toString().includes("Someone") && !request.toString().includes("="));
    assert.ok(request.length < 1000, "one datagram");
  }
  const again = [1, 1].map(sequence => JSON.parse(buildClassicLockCommand(identity, "lock", sequence).toString()));
  assert.notEqual(again[0].key, again[1].key); assert.notEqual(again[0].payload, again[1].payload);
});

test("incomplete identities and bad keys cannot produce a command", () => {
  for (const change of [{ serial: "T8502N1000000001" }, { shortUserId: "" }, { shortUserId: "3" }, { userName: "" }, { accountId: "" },
    { publicKey: "" }, { publicKey: "00".repeat(64) }]) {
    const value = { ...identity, ...change };
    assert.equal(validClassicLockCommandIdentity(value), false); assert.throws(() => buildClassicLockCommand(value, "lock", 1));
  }
  assert.throws(() => buildClassicLockCommand(identity, "open" as "lock", 1)); assert.throws(() => buildClassicLockCommand(identity, "lock", -1));
});

test("only a report of the requested state or an explicit failure answers a command", () => {
  const report = (payload: unknown, cmd = 1955) => ({ cmd, payload });
  assert.deepEqual(decodeClassicLockCommandNotice(report({ code: 0, slState: "4" }), "lock"), { kind: "result", code: 0 });
  assert.deepEqual(decodeClassicLockCommandNotice(report({ code: 0, slState: "3" }), "unlock"), { kind: "result", code: 0 });
  assert.equal(decodeClassicLockCommandNotice(report({ code: 0, slState: "3" }), "lock"), null);
  assert.deepEqual(decodeClassicLockCommandNotice(report({ code: -108, slState: "3" }), "lock"), { kind: "result", code: -108 });
  assert.deepEqual(decodeClassicLockCommandNotice(report({ seq_num: 50 }, 1916), "lock"), { kind: "sequence", next: 51 });
  for (const value of [report(null), report("{"), report({ slState: "4" }), report({ seq_num: -1 }, 1916), report({ code: 0, slState: "4" }, 7)]) {
    assert.equal(decodeClassicLockCommandNotice(value, "lock"), null);
  }
});
