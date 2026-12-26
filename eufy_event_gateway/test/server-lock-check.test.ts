/**
 * Checks that the token-free lock page works only through Home Assistant's
 * proxy and can request nothing beyond the consented read. The proxy address,
 * locks and provider are synthetic.
 */
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { Server } from "node:http";
import type { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { loadConfig } from "../src/config.js";
import { isSupervisorIngress, lockCheckPage } from "../src/diagnostics/lock-check-page.js";
import { GatewayState } from "../src/domain/gateway-state.js";
import type { SmartLockState } from "../src/domain/types.js";
import type { CameraProvider } from "../src/provider/provider.js";
import { T85V0StatusError } from "../src/provider/t85v0-status.js";
import { GatewayServer } from "../src/server.js";
import { SnapshotStore } from "../src/storage/snapshot-store.js";
import type { LiveStreamManager } from "../src/stream/live-stream-manager.js";

const token = "synthetic-token-".repeat(3);
const lock = (serial: string, model: SmartLockState["model"], readOnly = true): SmartLockState => ({ serial, name: `<${model}>`, model, state: "locked",
  available: true, batteryPercent: 80, stateObservedAt: new Date().toISOString(), readOnly, observationSource: "cloud_inventory" } as SmartLockState);
const consent = { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ consent: true }) };

/** Run one gateway while presenting the chosen peer address to its real access check. */
async function serve(context: TestContext, address: string, run: (url: string, calls: string[], failNext: () => void) => Promise<void>, control = false): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), "lock-check-")), calls: string[] = [], state = new GatewayState();
  let fail: false | "detail" | "unknown" = false;
  context.mock.method(process.stderr, "write", () => true);
  const emit = Server.prototype.emit;
  context.mock.method(Server.prototype, "emit", function (this: Server, event: string, ...values: unknown[]) {
    if (event === "connection") Object.defineProperty(values[0] as Socket, "remoteAddress", { value: address });
    return Reflect.apply(emit, this, [event, ...values]) as boolean;
  });
  state.updateConnection("connected");
  state.replaceLocks([lock("front", "T8520"), lock("back", "T8502"), lock("other", "T8506"), lock("e30", "T8520", false)]);
  const provider = { readT85V0StatusTrial: async (serial: string) => {
    calls.push(serial);
    if (fail) throw new T85V0StatusError("rejected", undefined, "reply", undefined, { accountRole: "guest", deviceCode: -110 });
    return { reportedState: "locked", batteryPercent: 80, physicalConfirmationRequired: true, accountRole: "admin", protection: "clear" };
  }, runLockCommandTrial: async (serial: string, command: string) => {
    calls.push(`${command}:${serial}`);
    if (fail) throw fail === "detail" ? new T85V0StatusError("cancelled", undefined, "command", undefined, { commandSent: true }) : Error("private");
    return { command, outcome: "confirmed", before: "unlocked", after: "locked", resultCode: 0, accountRole: "admin" };
  } } as unknown as CameraProvider;
  const server = new GatewayServer({ ...loadConfig({}), port: 0, apiToken: token, experimentalModelControls: true, experimentalLockControl: control }, state,
    new SnapshotStore(directory), { hasActiveSession: () => false } as unknown as LiveStreamManager, provider, null);
  try { await server.listen(); await run(`http://127.0.0.1:${server.port}`, calls, () => { fail = fail ? "unknown" : "detail"; }); }
  finally { await server.close(); await rm(directory, { recursive: true, force: true }); }
}

test("only the Supervisor address is treated as Home Assistant", () => {
  for (const value of ["172.30.32.2", "::ffff:172.30.32.2"]) assert.equal(isSupervisorIngress(value), true);
  for (const value of [undefined, "", "127.0.0.1", "172.30.32.1", "172.30.32.20", "172.30.33.2", "192.168.1.2"]) assert.equal(isSupervisorIngress(value), false);
});

test("Home Assistant can list eligible locks and run the consented read without a token", async context => {
  await serve(context, "172.30.32.2", async (url, calls, failNext) => {
    assert.match(await (await fetch(url)).text(), /href="lock-check"/);
    const page = await fetch(`${url}/lock-check`), text = await page.text();
    assert.equal(page.status, 200); assert.equal(page.headers.get("cache-control"), "no-store");
    assert.match(text, /value="front"/); assert.match(text, /value="back"/);
    assert.doesNotMatch(text, /value="other"|value="e30"|<T8520>/); assert.ok(!text.includes(token));
    assert.doesNotMatch(text, /id="consent"[^>]*checked/);
    for (const [path, init, status] of [["front", { ...consent, body: "{}" }, 400], ["other", consent, 404], ["e30", consent, 404], ["front", {}, 404]] as const) {
      assert.equal((await fetch(`${url}/lock-check/run/${path}`, init)).status, status);
    }
    assert.deepEqual(calls, []);
    assert.deepEqual(await (await fetch(`${url}/lock-check/run/front`, consent)).json(),
      { reportedState: "locked", batteryPercent: 80, physicalConfirmationRequired: true, accountRole: "admin", protection: "clear" });
    failNext();
    assert.deepEqual(await (await fetch(`${url}/lock-check/run/back`, consent)).json(),
      { stage: "rejected", accountRole: "guest", summary: "stage=rejected boundary=reply account_role=guest device_code=-110" });
    assert.deepEqual(calls, ["front", "back"]);
    assert.equal((await fetch(`${url}/api/locks`)).status, 401, "other endpoints still need the token");
    assert.equal((await fetch(`${url}/api/locks/front/status-trial`, consent)).status, 401);
  });
});

test("the local network cannot use the page, even with proxy headers", async context => {
  await serve(context, "192.168.1.20", async (url, calls) => {
    const headers = { ...consent.headers, "x-ingress-path": "/synthetic", "x-forwarded-for": "172.30.32.2" };
    assert.equal((await fetch(`${url}/lock-check`, { headers })).status, 403);
    assert.equal((await fetch(`${url}/lock-check/run/front`, { ...consent, headers })).status, 403);
    assert.deepEqual(calls, []);
  });
});

test("an empty inventory explains what to do and offers no button", () => {
  const page = lockCheckPage([]);
  assert.match(page, /experimental_model_controls/); assert.doesNotMatch(page, /<script>|id="run"/);
});

const command = (value: unknown) => ({ ...consent, body: JSON.stringify(value) });

test("commands need their own option, a supported lock, the open door confirmation and Home Assistant", async context => {
  const lockNow = command({ command: "lock", atOpenDoorWithKey: true });
  await serve(context, "172.30.32.2", async (url, calls) => {
    assert.doesNotMatch(await (await fetch(`${url}/lock-check`)).text(), /data-command/);
    assert.equal((await fetch(`${url}/lock-check/command/front`, lockNow)).status, 404); assert.deepEqual(calls, []);
  });
  context.mock.restoreAll();
  await serve(context, "192.168.1.20", async (url, calls) => {
    assert.equal((await fetch(`${url}/lock-check/command/front`, lockNow)).status, 403); assert.deepEqual(calls, []);
  }, true);
  context.mock.restoreAll();
  await serve(context, "172.30.32.2", async (url, calls, failNext) => {
    const page = await (await fetch(`${url}/lock-check`)).text();
    assert.match(page, /data-command="unlock"/); assert.doesNotMatch(page, /id="ready"[^>]*checked/);
    for (const [path, init, status] of [["e30", lockNow, 404], ["other", lockNow, 404], ["front", {}, 404], ["front", command({ command: "lock" }), 400],
      ["front", command({ command: "open", atOpenDoorWithKey: true }), 400], ["front", command({ command: "lock", atOpenDoorWithKey: true, extra: 1 }), 400]] as const) {
      assert.equal((await fetch(`${url}/lock-check/command/${path}`, init)).status, status);
    }
    assert.deepEqual(calls, []);
    assert.deepEqual(await (await fetch(`${url}/lock-check/command/front`, lockNow)).json(),
      { command: "lock", outcome: "confirmed", before: "unlocked", after: "locked", resultCode: 0 });
    for (const summary of ["stage=cancelled boundary=command command_sent=true", "stage=session"]) {
      failNext();
      const failed = await (await fetch(`${url}/lock-check/command/front`, lockNow)).json() as Record<string, unknown>;
      assert.deepEqual([failed.summary, failed.commandSent], [summary, true]);
    }
    assert.equal((await fetch(`${url}/lock-check/command/back`, command({ command: "unlock", atOpenDoorWithKey: true }))).status, 409);
    assert.deepEqual(calls, ["lock:front", "lock:front", "lock:front", "unlock:back"]);
  }, true);
});

test("lock control is off by default and requires gateway authentication", () => {
  assert.equal(loadConfig({}).experimentalLockControl, false);
  assert.throws(() => loadConfig({ EUFY_GATEWAY_EXPERIMENTAL_LOCK_CONTROL: "true" }), /require/);
});
