/**
 * Verifies standalone lock admission, role reporting and cleanup through the
 * provider with synthetic cloud rows. Sessions are replaced and the network is forbidden.
 */
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { MegaClient } from "../src/mega/client.js";
import { MegaPushReceiver } from "../src/mega/push.js";
import { EufyProvider } from "../src/provider/eufy-provider.js";
import type { ProviderEvents } from "../src/provider/provider.js";
import type { StandaloneLockQuery } from "../src/provider/standalone-lock-status.js";
import { T85V0StatusError } from "../src/provider/t85v0-status.js";
import { FirstPartyPpcsSession } from "../src/stream/first-party-ppcs.js";

const T8520 = { device_sn: "T8520N2000000001", device_name: "Lock", device_model: "T8520", device_type: 51, category: "eufy_security",
  device_channel: 0, p2p_did: "TEST-12345678-TEST", app_conn: "synthetic", time_zone: "AEST-10", main_sw_version: "3.5.0.0",
  member: { admin_user_id: "synthetic-owner", member_user_id: "synthetic-member", member_type: 1 }, params: [] };
const T8502 = { ...T8520, device_sn: "T8502N1000000001", device_model: "T8502", device_type: 180, main_sw_version: "2.1.1.1", time_zone: undefined };

/** Each case changes only the facts named here. */
const cases: { name: string; row?: Record<string, unknown>; extra?: Record<string, unknown>[]; enabled?: boolean;
  later?: Record<string, unknown>; replyError?: T85V0StatusError; role?: string; reason?: string; started?: boolean }[] = [
  { name: "T8520 administrator", role: "admin" },
  { name: "T8520 owner", row: { member: { ...T8520.member, member_type: 2 } }, role: "owner" },
  { name: "T8520 guest", row: { member: { ...T8520.member, member_type: 0 } }, role: "guest" },
  { name: "T8520 other member", row: { member: { ...T8520.member, member_user_id: "other" } }, role: "unknown" },
  { name: "T8502 administrator", row: T8502, role: "admin" },
  { name: "refused by the lock", role: "admin", started: true,
    replyError: new T85V0StatusError("rejected", undefined, "reply", undefined, { protection: "clear", deviceCode: -110 }) },
  { name: "disabled", enabled: false, reason: "feature_disabled" },
  { name: "T8520P variant", row: { device_sn: "T8520N9000000001" }, reason: "unsupported_model" },
  { name: "wrong type", row: { device_type: 52 }, reason: "unsupported_model" },
  { name: "attached", row: { parent_sn: "station" }, reason: "station_route_unavailable" },
  { name: "no route", row: { p2p_did: "" }, reason: "station_route_unavailable" },
  { name: "no owner binding", row: { member: {} }, reason: "owner_binding_unavailable" },
  { name: "newer T8502 firmware", row: { ...T8502, main_sw_version: "2.2.0.0" }, reason: "firmware_unsupported" },
  { name: "no time zone", row: { time_zone: "" }, reason: "timezone_unavailable" },
  { name: "changed after connecting", later: { device_type: 52 }, reason: "inventory_changed", started: true },
];

for (const item of cases) test(`standalone lock status: ${item.name}`, async context => {
  const directory = await mkdtemp(join(tmpdir(), "standalone-lock-"));
  const network = context.mock.method(globalThis, "fetch", async () => { throw Error("Network forbidden"); });
  const row = { ...T8520, ...item.row }, serial = row.device_sn;
  context.mock.method(MegaClient.prototype, "authenticatedBinding", () => () => true);
  context.mock.method(MegaClient.prototype, "isAuthenticatedUser", (id: string) => id === "synthetic-member");
  context.mock.method(MegaClient.prototype, "connect", async () => ({ state: "authenticated" }));
  let started = false;
  context.mock.method(MegaClient.prototype, "inventory", async () =>
    ({ devices: [{ ...row, ...(started ? item.later : {}) }, ...(item.extra ?? [])], groups: [] }));
  context.mock.method(MegaClient.prototype, "dskKeys", async () => ({ [serial]: { key: "synthetic", expiresAt: null } }));
  context.mock.method(MegaPushReceiver.prototype, "start", async () => undefined);
  context.mock.method(FirstPartyPpcsSession.prototype, "start", async () => { started = true; });
  context.mock.method(FirstPartyPpcsSession.prototype, "waitUntilClosed", async () => undefined);
  const close = context.mock.method(FirstPartyPpcsSession.prototype, "close", function(this: FirstPartyPpcsSession) { this.output.end(); });
  const attached = context.mock.method(FirstPartyPpcsSession.prototype, "readT85V0Status", async () => { throw Error("Wrong route"); });
  const read = context.mock.method(FirstPartyPpcsSession.prototype, "readStandaloneLockStatus",
    async (_query: StandaloneLockQuery, current: () => void) => {
      current();
      if (item.replyError) throw item.replyError;
      return { reportedState: "locked" as const, batteryPercent: 82, physicalConfirmationRequired: true as const, protection: "clear" as const };
    });
  const provider = new EufyProvider({ username: "synthetic", password: "synthetic", country: "AU", persistentDirectory: directory,
    maxStreamSeconds: 120, experimentalModelControls: item.enabled !== false });
  try {
    await provider.start(new Proxy({}, { get: () => () => undefined }) as unknown as ProviderEvents);
    const operation = provider.readT85V0StatusTrial(serial, new AbortController().signal);
    if (!item.reason && !item.replyError) {
      assert.deepEqual(await operation, { reportedState: "locked", batteryPercent: 82, physicalConfirmationRequired: true,
        protection: "clear", accountRole: item.role });
      const query = read.mock.calls[0]!.arguments[0];
      assert.deepEqual([query.format, query.serial, query.accountId, query.timezone],
        [row.device_model === "T8502" ? "framed" : "classic", serial, "synthetic-owner", row.device_model === "T8502" ? null : "AEST-10"]);
      await assert.rejects(provider.readT85V0StatusTrial(serial, new AbortController().signal), /busy/);
    } else {
      await assert.rejects(operation, error => {
        assert.ok(error instanceof T85V0StatusError);
        assert.equal(error.reason, item.reason);
        if (item.role) assert.equal(error.detail?.accountRole, item.role);
        if (item.replyError) assert.equal(error.detail?.deviceCode, -110);
        return true;
      });
    }
    assert.equal(started, item.started ?? !item.reason);
    assert.equal(attached.mock.callCount(), 0);
    if (started) assert.ok(close.mock.callCount() >= 1);
    else assert.equal(read.mock.callCount(), 0);
    assert.equal(network.mock.callCount(), 0);
  } finally { await provider.close(); await rm(directory, { recursive: true, force: true }); }
});
