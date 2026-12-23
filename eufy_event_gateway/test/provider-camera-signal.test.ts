/**
 * Checks which signal a camera publishes across inventory and HomeBase refreshes.
 * Synthetic inventory and HomeBase readings own every input. No account, device
 * or network is used.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MegaClient } from "../src/mega/client.js";
import { MegaPushReceiver } from "../src/mega/push.js";
import { EufyProvider } from "../src/provider/eufy-provider.js";
import type { ProviderEvents } from "../src/provider/provider.js";
import { HomeBasePpcsSession, type HomeBaseChildParam } from "../src/stream/homebase-ppcs.js";
import { GatewayState } from "../src/domain/gateway-state.js";

type Signals = Readonly<Record<number, string>>;

const steps: readonly { readonly name: string; readonly inventory: Signals; readonly homeBase: Signals; readonly expected: number | null }[] = [
  { name: "inventory Wi-Fi stays ahead of a HomeBase refresh with only 1141", inventory: { 1142: "-67" }, homeBase: { 1141: "-58" }, expected: -67 },
  { name: "HomeBase Wi-Fi stays ahead of an inventory refresh with only 1141", inventory: { 1141: "-58" }, homeBase: { 1142: "-67" }, expected: -67 },
  { name: "a fresher HomeBase Wi-Fi value replaces the inventory one", inventory: { 1142: "-67" }, homeBase: { 1142: "-70" }, expected: -70 },
  { name: "an unusable HomeBase Wi-Fi value keeps the inventory one", inventory: { 1142: "-67" }, homeBase: { 1141: "-58", 1142: "0" }, expected: -67 },
  { name: "a camera that only sends 1141 keeps using it", inventory: { 1141: "-61" }, homeBase: { 1141: "-58" }, expected: -58 },
  { name: "no usable signal stays unknown", inventory: { 1141: "0", 1142: "0" }, homeBase: { 1141: "0" }, expected: null },
];

for (const { name, inventory, homeBase, expected } of steps) {
  test(`camera signal: ${name}`, async context => {
    const directory = await mkdtemp(join(tmpdir(), "camera-signal-"));
    let refreshInventory: (() => void) | undefined;
    let inventoryReads = 0;
    const network = context.mock.method(globalThis, "fetch", async () => { throw Error("Network forbidden"); });
    context.mock.method(globalThis, "setInterval", ((callback: () => void, delay: number) => {
      if (delay === 60_000) refreshInventory = callback;
      return { unref() {} };
    }) as unknown as typeof setInterval);
    context.mock.method(globalThis, "clearInterval", (() => {}) as typeof clearInterval);
    context.mock.method(MegaClient.prototype, "connect", async () => ({ state: "authenticated" }));
    context.mock.method(MegaClient.prototype, "inventory", async () => {
      inventoryReads++;
      return { devices: [
        { device_sn: "camera", device_model: "T8142-Z", device_type: 15, category: "eufy_security", parent_sn: "station", device_channel: 2,
          member: { admin_user_id: "owner" }, params: Object.entries(inventory).map(([type, value]) => ({ param_type: Number(type), param_value: value })) },
        { device_sn: "station", device_model: "T8030", device_type: 18, category: "eufy_security",
          p2p_did: "TEST-12345678-TEST", p2p_conn: "synthetic", member: { admin_user_id: "owner" } },
      ] };
    });
    context.mock.method(MegaClient.prototype, "dskKeys", async () => ({ station: { key: "synthetic", expiresAt: null } }));
    context.mock.method(MegaPushReceiver.prototype, "start", async () => {});
    context.mock.method(HomeBasePpcsSession.prototype, "connect", async () => {});
    const childParams: HomeBaseChildParam[] = Object.entries(homeBase).map(([type, value]) => ({ channel: 2, type: Number(type), value }));
    context.mock.method(HomeBasePpcsSession.prototype, "readState", async () => ({
      firmware: null, guardMode: null, effectiveMode: null, alarmVolume: null, alarmVolumeObservation: "missing", promptVolume: null,
      alarmTone: null, storage: null, storageDiagnostic: null, childParams,
    }));
    const state = new GatewayState();
    const events = new Proxy({ camera: (identity: Parameters<ProviderEvents["camera"]>[0]) => state.registerCamera(identity) },
      { get: (target, key) => Reflect.get(target, key) ?? (() => {}) }) as unknown as ProviderEvents;
    const provider = new EufyProvider({ username: "synthetic", password: "redacted", country: "AU", persistentDirectory: directory,
      maxStreamSeconds: 120 });
    try {
      await provider.start(events);
      await provider.refreshStation("station");
      assert.equal(state.getCamera("camera").rssi, expected, "after the HomeBase refresh");
      assert.ok(refreshInventory);
      const before = inventoryReads;
      refreshInventory();
      await new Promise(resolve => setTimeout(resolve, 50));
      assert.ok(inventoryReads > before);
      assert.equal(state.getCamera("camera").rssi, expected, "after the next inventory refresh");
    } finally {
      await provider.close(); await rm(directory, { recursive: true, force: true });
      assert.equal(network.mock.callCount(), 0);
    }
  });
}
