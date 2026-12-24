/**
 * Checks the aggregate comparison of empty House and existing Security reads.
 * Each test owns synthetic account state, HTTP replies and captured log writes.
 * The provider still consumes only House discovery rows and charging metadata.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MegaClient } from "../src/mega/client.js";
import { credentialVerifier, decryptEnvelope, encryptEnvelope, sharedAesKey } from "../src/mega/crypto.js";

for (const mode of ["present", "empty", "wrapped", "other-model", "missing-model", "malformed", "malformed-row", "oversize", "full-page", "refused", "skipped", "cancelled", "shutdown", "expired", "nonempty", "direct", "success-null", "successive"] as const) {
  test(`empty inventory comparison: ${mode}`, async context => {
    const directory = await mkdtemp(join(tmpdir(), "empty-inventory-"));
    const key = "00112233445566778899aabbccddeeffffeeddccbbaa99887766554433221100";
    const lines: string[] = [], paths: string[] = [];
    const controller = new AbortController();
    let now = 1_700_000_000_000, securityReads = 0;
    const row = { device_sn: "PRIVATE_DEVICE", device_model: "T8180", charging_days: 37, device_name: "PRIVATE_NAME" };
    context.mock.method(process.stdout, "write", (chunk: unknown) => { lines.push(String(chunk)); return true; });
    context.mock.method(process.stderr, "write", (chunk: unknown) => { lines.push(String(chunk)); return true; });
    context.mock.method(globalThis, "fetch", async () => { throw Error("Unowned network forbidden"); });
    let client: MegaClient;
    try {
      await writeFile(join(directory, "mega-session.json"), JSON.stringify({ version: 2, country: "au", openUdid: "fixture",
        credentialVerifier: credentialVerifier("fixture", "user@example.invalid", "synthetic"), authToken: "retained", tokenExpiresAt: 2_000_000_000,
        userId: "owner", megaDomain: "mega-us-pr.eufy.com", domains: {},
        identities: { "app-openapi-us-pr.eufy.com": { keyIdent: "cached", sharedKey: key, clientPublicKey: "public" } } }));
      client = new MegaClient({ email: "user@example.invalid", password: "synthetic", country: "AU", persistentDirectory: directory,
        now: () => now, minimumRequestIntervalMs: 0, fetch: async (input, init) => {
          const url = new URL(String(input));
          paths.push(url.pathname);
          const body = JSON.parse(decryptEnvelope(String(init?.body), sharedAesKey(key)));
          let code = 0, data: unknown;
          if (url.pathname === "/v2/house/device_list") {
            assert.equal(url.host, "app-security-us-pr.eufy.com");
            assert.equal(body.num, 1_000);
            assert.equal(body.page, 0);
            securityReads++;
            if (mode === "cancelled") controller.abort();
            if (mode === "shutdown") client.cancelPendingRequests();
            if (mode === "expired") now = 2_000_000_000_000;
            code = mode === "refused" ? 20004 : 0;
            data = mode === "empty" || (mode === "successive" && securityReads === 2) ? []
              : mode === "malformed" ? { devices: null }
              : mode === "malformed-row" ? [null, row]
              : mode === "missing-model" ? [{ device_sn: "PRIVATE_DEVICE" }]
              : mode === "other-model" ? [{ ...row, device_model: "T8171" }]
              : mode === "wrapped" ? { devices: [row] }
              : mode === "full-page" || mode === "oversize" ? Array.from({ length: mode === "full-page" ? 1_000 : 1_001 }, () => row)
              : [row];
          } else {
            assert.equal(url.host, "app-house-us-pr.eufy.com");
            if (url.pathname === "/app/house/get_house_list") data = { house_infos: [{ house_id: "PRIVATE_HOUSE" }] };
            else {
              assert.equal(url.pathname, "/app/house/get_devs_list", "no login, new endpoint or device command");
              code = Object.hasOwn(body, "device_sns") && mode !== "direct" && mode !== "success-null" ? -1 : 0;
              data = mode === "nonempty" || mode === "direct" ? { devices: [row] }
                : mode === "success-null" ? { devices: null, groups: null } : { devices: [] };
            }
          }
          return new Response(JSON.stringify({ code, msg: "PRIVATE_REPLY", data: encryptEnvelope(JSON.stringify(data), sharedAesKey(key)) }));
        } });
      await client.connect();
      const inventory = client.inventory(controller.signal, { includeChargingDays: mode !== "skipped" });
      if (mode === "cancelled" || mode === "shutdown") await assert.rejects(inventory);
      else {
        const value = await inventory;
        assert.equal(value.devices.length, mode === "nonempty" || mode === "direct" ? 1 : 0, "Security rows never become discovery rows");
        if (value.devices.length) assert.equal(value.devices[0]?.charging_days, 37);
      }
      if (mode === "successive") await client.inventory(controller.signal);
      const comparisons = lines.filter(line => line.includes("event=inventory_empty_comparison "));
      if (["cancelled", "shutdown", "expired", "nonempty", "direct"].includes(mode)) assert.equal(comparisons.length, 0);
      else {
        assert.equal(comparisons.length, mode === "successive" ? 2 : 1);
        const line = comparisons[0]!;
        assert.ok(line.includes("house_devices=0"));
        if (mode === "skipped" || mode === "refused" || ["malformed", "malformed-row", "oversize"].includes(mode)) {
          assert.ok(line.includes(`security_status=${mode === "skipped" ? "skipped" : mode === "refused" ? "unavailable" : "invalid"}`));
          assert.ok(line.includes("security_devices=unknown security_page_full=unknown e50=unknown"));
        } else {
          assert.ok(line.includes("security_status=ok"));
          assert.ok(line.includes(`security_devices=${mode === "empty" ? 0 : mode === "full-page" ? 1_000 : 1}`));
          assert.ok(line.includes(`security_page_full=${mode === "full-page"}`));
          assert.ok(line.includes(`e50=${mode === "empty" || mode === "other-model" ? "absent" : mode === "missing-model" ? "unknown" : "present"}`));
        }
        if (mode === "successive") assert.ok(comparisons[1]!.includes("security_devices=0 security_page_full=false e50=absent"));
      }
      assert.equal(securityReads, mode === "skipped" ? 0 : mode === "successive" ? 2 : 1, "reuse exactly the existing charging read");
      assert.equal(paths.length, mode === "direct" ? 2 : mode === "skipped" ? 4 : mode === "successive" ? 10 : 5);
      assert.ok(!lines.join("").includes("PRIVATE_"), "log only counts and fixed tokens");
    } finally { await rm(directory, { recursive: true, force: true }); }
  });
}
