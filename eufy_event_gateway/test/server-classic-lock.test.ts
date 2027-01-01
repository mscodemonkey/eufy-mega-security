/**
 * Exercises lock visibility and command refusal through real local HTTP/SSE.
 * The fixture owns synthetic cached facts and a provider with no motor. It
 * proves that enabling observations cannot inherit E30 command authority.
 */
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { loadConfig } from "../src/config.js";
import { GatewayState } from "../src/domain/gateway-state.js";
import type { CameraProvider } from "../src/provider/provider.js";
import { GatewayServer } from "../src/server.js";
import { SnapshotStore } from "../src/storage/snapshot-store.js";
import type { LiveStreamManager } from "../src/stream/live-stream-manager.js";
import { E30LockError } from "../src/provider/e30-lock-protocol.js";
import { classicLockInventory } from "../src/provider/classic-lock-inventory.js";
import type { SmartLockState } from "../src/domain/types.js";

for (const [model, deviceType] of [["T8520", 51], ["T8502", 180], ["T8506", 184]] as const)
for (const read of [false, true]) for (const motor of [false, true]) {
  test(`${model} HTTP and SSE visibility read=${read}, motor=${motor}`, async () => {
    const directory = await mkdtemp(join(tmpdir(), "classic-http-"));
    const state = new GatewayState();
    const classic = classicLockInventory([{ device_sn: "classic", device_model: model, device_type: deviceType, category: "eufy_security",
      params: [{ param_type: 6000, param_value: "4" }] }], true, Date.now())[0]!;
    const e30: SmartLockState = { serial: "e30", name: "Fixture", model: "T85F1", state: "locked", available: true, batteryPercent: 70, stateObservedAt: new Date().toISOString() };
    const c33: SmartLockState = { ...e30, serial: "c33", model: "T85L0", readOnly: true, observationSource: "device_query" };
    state.replaceLocks([classic, e30, c33]);
    let calls = 0;
    const provider = { setLockState: async () => { calls++; return classic; }, refreshLock: async () => { calls++; return classic; }, setLockSetting: async () => { calls++; return classic; } } as unknown as CameraProvider;
    const server = new GatewayServer({ ...loadConfig({}), port: 0, apiToken: "fixture", experimentalModelControls: read, experimentalE30Locks: motor },
      state, new SnapshotStore(directory), {} as LiveStreamManager, provider, null);
    const controller = new AbortController();
    try {
      await server.listen(); const root = `http://127.0.0.1:${server.port}`;
      const headers = { authorization: "Bearer fixture", "content-type": "application/json" };
      assert.equal((await fetch(root + "/api/locks")).status, 401);
      const expected = [...(read ? ["classic"] : []), ...(motor ? ["e30", "c33"] : [])].sort();
      const body = await (await fetch(root + "/api/locks", { headers })).json() as { locks: SmartLockState[] };
      assert.deepEqual(body.locks.map(lock => lock.serial).sort(), expected);
      for (const [endpoint, value] of [["state", { locked: true }], ["settings", { setting: "autoLock", value: true }], ["refresh", {}]] as const) {
        const response = await fetch(root + `/api/locks/classic/${endpoint}`, { method: "POST", headers, body: JSON.stringify(value) });
        assert.equal(response.status, 409);
        const failure = await response.json() as { code: string };
        assert.equal(failure.code, motor ? "read_only" : "disabled");
      }
      assert.equal(calls, 0);
      const events = await fetch(root + "/api/events", { headers, signal: controller.signal });
      const reader = events.body!.getReader(), decoder = new TextDecoder();
      const first = decoder.decode((await reader.read()).value);
      const ready = JSON.parse(first.split("data: ")[1]!.split("\n")[0]!) as { locks: SmartLockState[] };
      assert.deepEqual(ready.locks.map(lock => lock.serial).sort(), expected);
      state.replaceLocks([classic, e30, c33]);
      const next = decoder.decode((await reader.read()).value);
      const replacement = JSON.parse(next.split("data: ")[1]!.split("\n")[0]!) as { locks: SmartLockState[] };
      assert.deepEqual(replacement.locks.map(lock => lock.serial).sort(), expected);
      controller.abort(); await reader.cancel().catch(() => undefined);
    } finally { controller.abort(); await server.close(); await rm(directory, { recursive: true, force: true }); }
  });
}

test("a controllable reported lock accepts only state commands, and only with its own option", async () => {
  const lock: SmartLockState = { serial: "ours", name: "Fixture", model: "T8520", state: "unlocked", available: true, batteryPercent: 70,
    stateObservedAt: new Date().toISOString(), readOnly: true, observationSource: "cloud_inventory", controlSupported: true };
  const confirmation = { serial: "ours", state: "locked", authenticated: true, reportedAt: 1_800_000_001, requestedAt: 1_800_000_000 };
  for (const [models, option] of [[true, true], [true, false], [false, true], [false, false]] as const) {
    const control = models && option;
    const directory = await mkdtemp(join(tmpdir(), "classic-http-")), state = new GatewayState(), calls: unknown[] = [];
    state.replaceLocks([lock]);
    const provider = { setLockState: async (serial: string, locked: boolean) => {
      calls.push([serial, locked]); if (!locked) throw new E30LockError("refused"); return { ...lock, state: "locked", confirmation };
    } } as unknown as CameraProvider;
    const server = new GatewayServer({ ...loadConfig({}), port: 0, apiToken: "fixture", experimentalModelControls: models, experimentalLockControl: option },
      state, new SnapshotStore(directory), {} as LiveStreamManager, provider, null);
    try {
      await server.listen();
      const post = async (endpoint: string, body: unknown): Promise<[number, Record<string, unknown>]> => {
        const response = await fetch(`http://127.0.0.1:${server.port}/api/locks/ours/${endpoint}`, { method: "POST",
          headers: { authorization: "Bearer fixture", "content-type": "application/json" }, body: JSON.stringify(body) });
        return [response.status, await response.json() as Record<string, unknown>];
      };
      const [status, body] = await post("state", { locked: true });
      assert.equal(status, control ? 200 : 409);
      assert.deepEqual(control ? (body.lock as SmartLockState).controlSupported : body.code, control ? true : "disabled");
      if (control) assert.deepEqual((body.lock as Record<string, unknown>).confirmation, confirmation, "Home Assistant receives the proof to check it again");
      const refused = await post("state", { locked: false });
      assert.deepEqual([refused[0], refused[1].code], [409, control ? "refused" : "disabled"]);
      assert.equal((await post("settings", { setting: "autoLock", value: true }))[0], 409);
      assert.equal((await post("refresh", {}))[0], 409);
      assert.deepEqual(calls, control ? [["ours", true], ["ours", false]] : []);
    } finally { await server.close(); await rm(directory, { recursive: true, force: true }); }
  }
});
