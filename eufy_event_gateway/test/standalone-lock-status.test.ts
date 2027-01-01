/**
 * Checks the standalone lock read format, admission facts and closed error output.
 * All identities and replies are synthetic. No socket, account or lock is used.
 */
import assert from "node:assert/strict";
import { createCipheriv, createDecipheriv } from "node:crypto";
import { readFile } from "node:fs/promises";
import test from "node:test";
import {
  buildStandaloneLockStatusQuery, decodeStandaloneLockReply, framedLockFirmwareSupported, lockAccountRole, lockTimezone,
  standaloneLockFormat, type StandaloneLockQuery,
} from "../src/provider/standalone-lock-status.js";
import { T85V0StatusError, t85v0StatusFailureSummary } from "../src/provider/t85v0-status.js";

const accountId = "synthetic-account";
const keyTime = 0x65010203;
const classic: StandaloneLockQuery = { format: "classic", serial: "T8520N2000000001", accountId, timezone: "AEST-10", keyTime };
const framed: StandaloneLockQuery = { format: "framed", serial: "T8502N1000000001", accountId, timezone: null, keyTime };

/** Mirror the vendor key so the test can read a request and author a lock answer. */
function key(): Buffer {
  const suffix = Buffer.alloc(4); suffix.writeUInt32BE(keyTime);
  return Buffer.concat([Buffer.from(accountId.slice(-12)), suffix]);
}

/** Author one framed answer. The opcode includes the encrypted and reply flags. */
function framedReply(plain: Buffer, opcode = 0x4822): string {
  const cipher = createCipheriv("aes-128-cbc", key(), Buffer.from(framed.serial));
  const encrypted = Buffer.concat([cipher.update(plain), cipher.final()]);
  const frame = Buffer.alloc(encrypted.length + 10);
  frame.set([0xff, 9]); frame.writeUInt16LE(frame.length, 2); frame.set([3, 0, 2], 4); frame.writeUInt16BE(opcode, 7);
  encrypted.copy(frame, 9); frame[frame.length - 1] = frame.subarray(0, -1).reduce((value, byte) => value ^ byte, 0);
  return frame.toString("hex");
}

const answer = (lock_payload: string, changes: Record<string, unknown> = {}) =>
  ({ cmd: 1940, payload: { dev_sn: framed.serial, time: keyTime.toString(16), lock_payload, ...changes } });
const locked = Buffer.from([0, 0xa1, 1, 91, 0xa2, 1, 4]);

test("only exact standalone lock variants select a format", () => {
  const device = (serial: string, model: string, deviceType: number | null) => standaloneLockFormat({ serial, model, deviceType });
  assert.equal(device("T8520N2000000001", "T8520", 51), "classic");
  assert.equal(device("T8520N2000000001", "T8520J11", 51), "classic");
  assert.equal(device("T8502N1000000001", "T8502", 180), "framed");
  for (const variant of ["8", "9"]) assert.equal(device(`T8520N${variant}000000001`, "T8520", 51), null);
  for (const [model, type] of [["T8520", 52], ["T8520", null], ["T8502", 51], ["T8506", 184], ["T85V0", 203], ["T8530", 55]] as const) {
    assert.equal(device("T8520N2000000001", model, type), null);
  }
});

test("framed firmware is refused from the reported key change onwards", () => {
  for (const value of ["2.1.1.1", "2.1.9.9", "1.9.0.0", null, "unknown"]) assert.equal(framedLockFirmwareSupported(value), true);
  for (const value of ["2.2.0.0", "2.10.0.0", "3.0.0.0"]) assert.equal(framedLockFirmwareSupported(value), false);
});

test("account role belongs only to the signed-in member", () => {
  const role = (memberType: number | null, memberUserId: string | null = "me") =>
    lockAccountRole({ memberType, memberUserId }, id => id === "me");
  assert.deepEqual([0, 1, 2, 7, null].map(value => role(value)), ["guest", "admin", "owner", "unknown", "unknown"]);
  assert.equal(role(2, "somebody-else"), "unknown");
  assert.equal(role(2, null), "unknown");
});

test("classic query contains only the status command and Eufy's stored zone", () => {
  assert.deepEqual(JSON.parse(buildStandaloneLockStatusQuery(classic, 1, 2).toString()),
    { account_id: accountId, cmd: 1955, mChannel: 0, mValue3: 0, payload: { timezone: "AEST-10" } });
  assert.throws(() => buildStandaloneLockStatusQuery({ ...classic, timezone: null }, 1, 2),
    error => error instanceof T85V0StatusError && error.reason === "timezone_unavailable");
  for (const value of [undefined, 10, "", " ", "bad\nzone", "x".repeat(129)]) assert.equal(lockTimezone(value), null);
});

test("framed query contains only opcode 34 with the time and account fields", () => {
  const query = JSON.parse(buildStandaloneLockStatusQuery(framed, 9, 0x01020304).toString());
  assert.equal(query.cmd, 1940); assert.equal(query.mChannel, 0);
  assert.deepEqual([query.payload.apiCommand, query.payload.seq_num, query.payload.time], [6012, 9, keyTime]);
  const frame = Buffer.from(query.payload.lock_payload, "hex");
  assert.equal(frame.readUInt16BE(7), 0x4022);
  const decipher = createDecipheriv("aes-128-cbc", key(), Buffer.from(framed.serial));
  const plain = Buffer.concat([decipher.update(frame.subarray(9, -1)), decipher.final()]);
  const fields = Buffer.concat([Buffer.from([0xa1, 4, 4, 3, 2, 1, 0xa2, accountId.length]), Buffer.from(accountId)]);
  assert.deepEqual(plain.subarray(0, fields.length), fields);
  assert.ok(plain.subarray(fields.length).every(value => value === 0), "no direction or setting field follows the account");
});

test("the standalone module cannot name an actuator or settings command", async () => {
  const source = await readFile(new URL("../src/provider/standalone-lock-status.ts", import.meta.url), "utf8");
  for (const value of [/\b1961\b/, /\b6018\b/, /\b6015\b/, /0x4023/i, /\b0x23\b/i, /slOperation/]) assert.doesNotMatch(source, value);
});

test("classic replies keep state, battery and refusal separate", () => {
  const reply = (payload: unknown, cmd = 1955) => decodeStandaloneLockReply({ cmd, payload }, classic);
  const status = (state: "locked" | "unlocked" | "unknown", batteryPercent: number | null) =>
    ({ kind: "status", summary: { reportedState: state, batteryPercent, physicalConfirmationRequired: true } });
  assert.deepEqual(reply({ code: 0, slBattery: "82", slState: "4", trigger: 2 }), status("locked", 82));
  assert.deepEqual(reply(JSON.stringify({ code: 0, slBattery: 62, slState: 3 })), status("unlocked", 62));
  assert.deepEqual(reply({ code: 0, slBattery: "255", slState: "5" }), status("unknown", null));
  assert.equal(reply({ code: 0, slState: "4" }, 1961), null);
  assert.equal(reply("text"), null);
  assert.throws(() => reply({ slState: "4" }), /malformed/);
  assert.throws(() => reply({ code: -110 }), error => error instanceof T85V0StatusError && error.stage === "rejected"
    && error.detail?.deviceCode === -110);
});

test("framed replies need this query's key time and opcode", () => {
  assert.deepEqual(decodeStandaloneLockReply(answer(framedReply(locked)), framed),
    { kind: "status", summary: { reportedState: "locked", batteryPercent: 91, physicalConfirmationRequired: true } });
  assert.equal(decodeStandaloneLockReply(answer(framedReply(locked), { time: (keyTime + 1).toString(16) }), framed), null);
  assert.equal(decodeStandaloneLockReply(answer(framedReply(locked, 0x484a)), framed), null, "an unsolicited push is not an answer");
  assert.throws(() => decodeStandaloneLockReply(answer(framedReply(locked), { dev_sn: "T8502N1000000002" }), framed), /malformed/);
  const damaged = framedReply(locked).replace(/..$/, value => value === "00" ? "01" : "00");
  assert.throws(() => decodeStandaloneLockReply(answer(damaged), framed), /malformed/);
  assert.throws(() => decodeStandaloneLockReply(answer(framedReply(Buffer.from([0x99]))), framed),
    error => error instanceof T85V0StatusError && error.detail?.deviceCode === -103);
  assert.deepEqual(decodeStandaloneLockReply({ cmd: 1916, payload: { lock_cmd: 34, seq_num: 40 } }, framed), { kind: "sequence", next: 41 });
  assert.equal(decodeStandaloneLockReply({ cmd: 1916, payload: { lock_cmd: 0, seq_num: 40 } }, framed), null);
});

test("failure detail logs closed values only", () => {
  assert.equal(t85v0StatusFailureSummary(new T85V0StatusError("rejected", undefined, "reply", undefined,
    { accountRole: "admin", protection: "clear", deviceCode: -110 })),
  "stage=rejected boundary=reply account_role=admin protection=clear device_code=-110");
  assert.equal(t85v0StatusFailureSummary(new T85V0StatusError("rejected", undefined, "reply", undefined,
    { accountRole: "PRIVATE", protection: "PRIVATE", deviceCode: "PRIVATE" } as never)), "stage=rejected boundary=reply");
});
