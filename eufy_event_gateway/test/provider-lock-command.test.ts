/**
 * Verifies when the provider may send a lock command and what it may claim
 * afterwards. Most cases pretend that both formats have authenticated readings,
 * because no released format does. Cloud rows and lock answers are synthetic, and the network is forbidden.
 */
import assert from "node:assert/strict";
import { createECDH } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { MegaClient } from "../src/mega/client.js";
import { MegaPushReceiver } from "../src/mega/push.js";
import { EufyProvider } from "../src/provider/eufy-provider.js";
import type { ProviderEvents } from "../src/provider/provider.js";
import { T85V0StatusError } from "../src/provider/t85v0-status.js";
import { FirstPartyPpcsSession } from "../src/stream/first-party-ppcs.js";

const key = createECDH("prime256v1"); key.generateKeys();
const member = { admin_user_id: "synthetic-member", member_user_id: "synthetic-member", member_type: 2, short_user_id: "0003", nick_name: "Someone" };
const base = { device_sn: "T8520N2000000001", device_name: "Lock", device_model: "T8520", device_type: 51, category: "eufy_security",
  device_channel: 0, p2p_did: "TEST-12345678-TEST", app_conn: "synthetic", time_zone: "AEST-10", main_sw_version: "3.5.0.0", member, params: [] };
const T8502 = { device_sn: "T8502N1000000001", device_model: "T8502", device_type: 180, main_sw_version: "2.1.1.1" };
type State = "locked" | "unlocked" | "unknown";

const cases: { name: string; row?: Record<string, unknown>; later?: Record<string, unknown>; keyFails?: boolean; states?: (State | Error)[];
  options?: Record<string, unknown>; authenticated?: boolean[]; proof?: Record<string, unknown>[]; answer?: number | null; outcome?: string; after?: State; reason?: string; userName?: string; target?: "locked" | "unlocked"; sent: boolean }[] = [
  { name: "confirmed by a new reading", states: ["unlocked", "locked"], answer: 0, outcome: "confirmed", after: "locked", sent: true },
  { name: "already there", states: ["locked"], outcome: "already", after: "locked", sent: false },
  { name: "refused", states: ["unlocked", "unlocked"], answer: -110, outcome: "refused", after: "unlocked", sent: true },
  { name: "accepted without moving", states: ["unlocked", "unlocked"], answer: 0, outcome: "unconfirmed", after: "unlocked", sent: true },
  { name: "silent and then unreadable", states: ["unlocked", new T85V0StatusError("timeout")], answer: null, outcome: "unconfirmed", after: "unknown", sent: true },
  { name: "state unknown", states: ["unknown"], reason: "current_state_unknown", sent: false },
  { name: "refused, then in the requested state", states: ["unlocked", "locked"], answer: -110, outcome: "refused", after: "locked", sent: true },
  { name: "T8502 refused, then in the requested state", row: T8502, states: ["unlocked", "locked"], answer: -110, outcome: "refused", after: "locked", sent: true },
  { name: "unexplained result, then in the requested state", states: ["unlocked", "locked"], answer: 3, outcome: "unconfirmed", after: "locked", sent: true },
  { name: "matching but unauthenticated confirmation", states: ["unlocked", "locked"], authenticated: [true, false], answer: 0, outcome: "unconfirmed", after: "unknown", sent: true },
  { name: "T8502 matching but unauthenticated confirmation", row: T8502, states: ["unlocked", "locked"], authenticated: [true, false], answer: 0, outcome: "unconfirmed", after: "unknown", sent: true },
  { name: "matching reading from another lock", states: ["unlocked", "locked"], proof: [{}, { serial: "T8520N2000000002" }], answer: 0, outcome: "unconfirmed", after: "unknown", sent: true },
  { name: "matching reading without a time", states: ["unlocked", "locked"], proof: [{}, { reportedAt: undefined }], answer: 0, outcome: "unconfirmed", after: "unknown", sent: true },
  { name: "matching reading from long before the command", states: ["unlocked", "locked"], proof: [{}, { reportedAt: 1_700_000_000 }], answer: 0, outcome: "unconfirmed", after: "unknown", sent: true },
  { name: "T8502 matching reading without a time", row: T8502, states: ["unlocked", "locked"], proof: [{}, { reportedAt: undefined }], answer: 0, outcome: "unconfirmed", after: "unknown", sent: true },
  ...[{}, T8502].flatMap(row => (["locked", "unlocked"] as const).map(target => (
    { name: `${row === T8502 ? "T8502" : "T8520"} matching ${target} reading from the future`, row, target, states: [target === "locked" ? "unlocked" as const : "locked" as const, target],
      proof: [{}, { reportedAt: 0xffffffff }], answer: 0, outcome: "unconfirmed", after: "unknown" as const, sent: true }))),
  { name: "first reading from the future", states: ["unlocked"], proof: [{ reportedAt: 0xffffffff }], reason: "authenticated_reading_unavailable", sent: false },
  { name: "already there according to a future reading", states: ["locked"], proof: [{ reportedAt: 0xffffffff }], reason: "authenticated_reading_unavailable", sent: false },
  { name: "first reading without a time", states: ["unlocked"], proof: [{ reportedAt: undefined }], reason: "authenticated_reading_unavailable", sent: false },
  { name: "already there according to another lock", states: ["locked"], proof: [{ serial: "T8520N2000000002" }], reason: "authenticated_reading_unavailable", sent: false },
  { name: "unauthenticated first reading", states: ["unlocked"], authenticated: [false], reason: "authenticated_reading_unavailable", sent: false },
  { name: "unauthenticated reading already there", states: ["locked"], authenticated: [false], reason: "authenticated_reading_unavailable", sent: false },
  { name: "T8520 in the app as released", options: { authenticatedLockFormats: undefined }, reason: "authenticated_reading_unavailable", sent: false },
  { name: "T8502 in the app as released", row: T8502, options: { authenticatedLockFormats: undefined }, reason: "authenticated_reading_unavailable", sent: false },
  { name: "lock control off", options: { experimentalLockControl: false }, reason: "feature_disabled", sent: false },
  { name: "model controls off", options: { experimentalModelControls: false }, reason: "feature_disabled", sent: false },
  { name: "admin", row: { member: { ...member, admin_user_id: "synthetic-owner", member_type: 1 } }, reason: "owner_account_required", sent: false },
  { name: "guest", row: { member: { ...member, admin_user_id: "synthetic-owner", member_type: 0 } }, reason: "owner_account_required", sent: false },
  { name: "owner type without the owner identity", row: { member: { ...member, admin_user_id: "synthetic-owner" } }, reason: "owner_account_required", sent: false },
  { name: "another member", row: { member: { ...member, member_user_id: "other" } }, reason: "owner_account_required", sent: false },
  { name: "reduced to admin since startup", later: { member: { ...member, member_type: 1 } }, reason: "owner_account_required", sent: false },
  { name: "no member number", row: { member: { ...member, short_user_id: undefined } }, reason: "member_number_missing", sent: false },
  { name: "unusable member number", row: { member: { ...member, short_user_id: "3" } }, reason: "member_number_unusable", sent: false },
  { name: "no member name", row: { member: { ...member, nick_name: undefined } }, states: ["unlocked", "locked"], answer: 0, outcome: "confirmed", after: "locked", userName: "synthetic", sent: true },
  { name: "blank member name", row: { member: { ...member, nick_name: " " } }, states: ["unlocked", "locked"], answer: 0, outcome: "confirmed", after: "locked", userName: "synthetic", sent: true },
  { name: "no lock key", keyFails: true, reason: "lock_key_unavailable", sent: false },
  { name: "T8502 bolt still moving", row: T8502, keyFails: true, states: ["unlocked", "unlocked", "unknown", "locked"], answer: 0, outcome: "confirmed", after: "locked", sent: true },
  { name: "T8502 never moves", row: T8502, states: Array<State>(6).fill("unlocked"), answer: 0, outcome: "unconfirmed", after: "unlocked", sent: true },
  { name: "T8502 silent", row: T8502, states: ["unlocked", "unlocked"], answer: null, outcome: "unconfirmed", after: "unlocked", sent: true },
  { name: "T8502 with later firmware", row: { device_sn: "T8502N1000000001", device_model: "T8502", device_type: 180, main_sw_version: "2.2.0.0" }, reason: "firmware_unsupported", sent: false },
  { name: "T8520P", row: { device_sn: "T8520N8000000001" }, reason: "unsupported_model", sent: false },
];

for (const item of cases) test(`lock command: ${item.name}`, async context => {
  const directory = await mkdtemp(join(tmpdir(), "lock-command-")), row = { ...base, ...item.row }, serial = row.device_sn;
  context.mock.method(process.stdout, "write", () => true); context.mock.method(process.stderr, "write", () => true);
  const network = context.mock.method(globalThis, "fetch", async () => { throw Error("Network forbidden"); });
  let reads = 0, inventories = 0, commandTime = 0; const keyTimes: number[] = [];
  context.mock.method(MegaClient.prototype, "authenticatedBinding", () => () => true);
  context.mock.method(MegaClient.prototype, "isAuthenticatedUser", (id: string) => id === "synthetic-member");
  context.mock.method(MegaClient.prototype, "connect", async () => ({ state: "authenticated" }));
  context.mock.method(MegaClient.prototype, "inventory", async () => ({ devices: [{ ...row, ...(inventories++ ? item.later : {}) }], groups: [] }));
  context.mock.method(MegaClient.prototype, "dskKeys", async () => ({ [serial]: { key: "synthetic", expiresAt: null } }));
  context.mock.method(MegaClient.prototype, "lockPublicKey", async () => { if (item.keyFails) throw Error("private"); return key.getPublicKey("hex").slice(2); });
  context.mock.method(MegaPushReceiver.prototype, "start", async () => undefined);
  context.mock.method(FirstPartyPpcsSession.prototype, "start", async () => undefined);
  context.mock.method(FirstPartyPpcsSession.prototype, "waitUntilClosed", async () => undefined);
  context.mock.method(FirstPartyPpcsSession.prototype, "close", function(this: FirstPartyPpcsSession) { this.output.end(); });
  context.mock.method(FirstPartyPpcsSession.prototype, "readStandaloneLockStatus", async (query: { keyTime: number; serial: string }) => {
    keyTimes.push(query.keyTime); assert.ok(query.keyTime <= Date.now() / 1_000, "no request is dated in the future");
    const authenticated = item.authenticated?.[reads] ?? true, proof = item.proof?.[reads] ?? {}, state = item.states![reads++]!;
    if (state instanceof Error) throw state;
    return { reportedState: state, batteryPercent: 60, physicalConfirmationRequired: true as const, protection: authenticated ? "level2" as const : "clear" as const, ...(authenticated ? { authenticated: true as const, serial: query.serial, reportedAt: query.keyTime, ...proof } : {}) };
  });
  const command = context.mock.method(FirstPartyPpcsSession.prototype, "commandStandaloneLock",
    async (identity: { userName: string; format: string; keyTime: number; publicKey: string }, _command: unknown, _sequence: number, current: () => void, sent: () => void) => {
      keyTimes.push(identity.keyTime); commandTime = identity.keyTime; assert.ok(commandTime <= Date.now() / 1_000, "the command is not dated in the future"); const framed = serial.startsWith("T8502");
      assert.equal(identity.format, framed ? "framed" : "classic"); assert.equal(identity.publicKey === "", framed);
      assert.equal(identity.userName, item.userName ?? "Someone"); current(); sent(); return { resultCode: item.answer!, reported: false };
    });
  const provider = new EufyProvider({ username: "synthetic@example.invalid", password: "synthetic", country: "AU", persistentDirectory: directory,
    maxStreamSeconds: 120, experimentalModelControls: true, experimentalLockControl: true,
    authenticatedLockFormats: new Set(["classic", "framed"] as const), ...item.options });
  try {
    await provider.start(new Proxy({}, { get: () => () => undefined }) as unknown as ProviderEvents);
    const requested = item.target === "unlocked" ? "unlock" : "lock", asked = Date.now();
    const operation = provider.runLockCommandTrial(serial, requested, new AbortController().signal);
    if (item.outcome) {
      const { confirmation, ...result } = await operation;
      if (item.outcome === "confirmed" || item.outcome === "already") {
        assert.ok(confirmation); assert.equal(confirmation.serial, serial); assert.equal(confirmation.state, "locked"); assert.equal(confirmation.authenticated, true);
        assert.ok(confirmation.reportedAt > confirmation.requestedAt && confirmation.requestedAt >= commandTime, "dated strictly after the command");
        assert.ok(confirmation.requestedAt >= Math.floor(asked / 1_000) && confirmation.reportedAt <= Date.now() / 1_000, "dated between the request and the reply");
      } else assert.equal(confirmation, undefined);
      assert.deepEqual(result, { command: requested, outcome: item.outcome, before: item.states![0], after: item.after, batteryPercent: 60,
        resultCode: item.answer ?? null, accountRole: "owner" });
    } else await assert.rejects(operation, error => {
      assert.ok(error instanceof T85V0StatusError); if (item.reason) assert.equal(error.reason, item.reason);
      assert.notEqual(error.detail?.commandSent, true); return true;
    });
    assert.equal(command.mock.callCount(), item.sent ? 1 : 0);
    assert.equal(new Set(keyTimes).size, keyTimes.length, "every request has its own key time");
    if (!(item.states?.some(state => state instanceof Error))) assert.equal(reads, item.states?.length ?? 0);
    assert.equal(network.mock.callCount(), 0);
  } finally { await provider.close(); await rm(directory, { recursive: true, force: true }); }
});
