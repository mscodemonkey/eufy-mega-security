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
import { FirstPartyPpcsSession } from "../src/stream/first-party-ppcs.js";
import { HomeBasePpcsSession, type HomeBaseChildParam } from "../src/stream/homebase-ppcs.js";
import { GatewayState } from "../src/domain/gateway-state.js";

type Signals = Readonly<Record<number, string>>;

/** One refresh from either source, and the signal the camera should publish after it. */
interface Refresh {
  readonly from: "inventory" | "homeBase" | "camera" | "guardModeWrite";
  readonly signals: Signals;
  readonly expected: number | null;

  /** Overrides the camera's HomeBase or channel in this and later inventory refreshes. */
  readonly binding?: { readonly parent_sn?: string; readonly device_channel?: number };

  /** Leaves the camera, or only its model, out of this inventory refresh. */
  readonly omit?: "camera" | "model";

  /** Starts the provider again instead of waiting for its next inventory refresh. */
  readonly restart?: true;

  /** Signals in an inventory refresh that finishes while this direct camera read is still open. */
  readonly inventoryDuringRead?: Signals;
}

const wifi = (value: number): Signals => ({ 1142: `${value}` });
const legacy = (value: number): Signals => ({ 1141: `${value}` });

/** The first inventory refresh of each case is the one made at startup. */
const cases: readonly { readonly name: string; readonly standalone?: true; readonly model?: string; readonly refreshes: readonly Refresh[] }[] = [
  { name: "inventory Wi-Fi stays ahead of a legacy HomeBase refresh", refreshes: [
    { from: "inventory", signals: wifi(-67), expected: -67 },
    { from: "homeBase", signals: legacy(-58), expected: -67 },
    { from: "inventory", signals: wifi(-67), expected: -67 },
  ] },
  { name: "HomeBase Wi-Fi stays ahead of later legacy refreshes from both sources", refreshes: [
    { from: "inventory", signals: legacy(-58), expected: -58 },
    { from: "homeBase", signals: wifi(-67), expected: -67 },
    { from: "homeBase", signals: legacy(-59), expected: -67 },
    { from: "inventory", signals: legacy(-58), expected: -67 },
    { from: "inventory", signals: legacy(-58), expected: -67 },
  ] },
  { name: "HomeBase Wi-Fi survives a HomeBase refresh without this camera", refreshes: [
    { from: "inventory", signals: legacy(-58), expected: -58 },
    { from: "homeBase", signals: wifi(-67), expected: -67 },
    { from: "homeBase", signals: {}, expected: -67 },
    { from: "inventory", signals: legacy(-58), expected: -67 },
  ] },
  { name: "newer Wi-Fi replaces a kept value from either source", refreshes: [
    { from: "inventory", signals: wifi(-67), expected: -67 },
    { from: "homeBase", signals: wifi(-70), expected: -70 },
    { from: "homeBase", signals: legacy(-59), expected: -70 },
    { from: "inventory", signals: wifi(-72), expected: -72 },
  ] },
  { name: "an unusable Wi-Fi value keeps the last valid one", refreshes: [
    { from: "inventory", signals: wifi(-67), expected: -67 },
    { from: "homeBase", signals: { ...legacy(-58), ...wifi(0) }, expected: -67 },
    { from: "inventory", signals: { ...legacy(-58), ...wifi(0) }, expected: -67 },
  ] },
  { name: "a camera that only sends the legacy signal keeps using it", refreshes: [
    { from: "inventory", signals: legacy(-61), expected: -61 },
    { from: "homeBase", signals: legacy(-58), expected: -58 },
  ] },
  { name: "no usable signal stays unknown", refreshes: [
    { from: "inventory", signals: { ...legacy(0), ...wifi(0) }, expected: null },
    { from: "homeBase", signals: legacy(0), expected: null },
  ] },
  { name: "an incomplete inventory row keeps the last Wi-Fi value", refreshes: [
    { from: "inventory", signals: wifi(-67), expected: -67 },
    { from: "inventory", signals: legacy(-58), expected: -67, omit: "model" },
    { from: "inventory", signals: legacy(-58), expected: -67 },
  ] },
  { name: "a camera missing from one inventory keeps its last Wi-Fi value", refreshes: [
    { from: "inventory", signals: wifi(-67), expected: -67 },
    { from: "inventory", signals: {}, expected: -67, omit: "camera" },
    { from: "inventory", signals: legacy(-58), expected: -67 },
  ] },
  { name: "a camera that moves away and back does not regain its old Wi-Fi value", refreshes: [
    { from: "inventory", signals: wifi(-67), expected: -67 },
    { from: "inventory", signals: legacy(-59), expected: -59, binding: { parent_sn: "other-station" } },
    { from: "inventory", signals: legacy(-58), expected: -58, binding: { parent_sn: "station" } },
  ] },
  { name: "a restart begins with fresh readings", refreshes: [
    { from: "inventory", signals: legacy(-58), expected: -58 },
    { from: "homeBase", signals: wifi(-67), expected: -67 },
    { from: "homeBase", signals: legacy(-59), expected: -67 },
    { from: "inventory", signals: legacy(-58), expected: -59, restart: true },
  ] },
  { name: "a standalone camera's Wi-Fi stays ahead of later legacy refreshes", standalone: true, refreshes: [
    { from: "inventory", signals: legacy(-58), expected: -58 },
    { from: "camera", signals: wifi(-67), expected: -67 },
    { from: "camera", signals: legacy(-59), expected: -67 },
    { from: "inventory", signals: legacy(-58), expected: -67 },
  ] },
  { name: "Wi-Fi that arrives during a standalone camera read is kept", standalone: true, refreshes: [
    { from: "inventory", signals: legacy(-58), expected: -58 },
    { from: "camera", signals: legacy(-59), inventoryDuringRead: wifi(-67), expected: -67 },
    { from: "inventory", signals: legacy(-58), expected: -67 },
  ] },
  { name: "a camera that moves during its standalone read discards that read", standalone: true, refreshes: [
    { from: "inventory", signals: legacy(-58), expected: -58 },
    { from: "camera", signals: wifi(-67), inventoryDuringRead: legacy(-59), binding: { parent_sn: "station", device_channel: 2 }, expected: -59 },
    { from: "inventory", signals: legacy(-59), expected: -59 },
  ] },
  { name: "a camera that moves during its standalone read is on its new HomeBase and channel at once", standalone: true, refreshes: [
    { from: "inventory", signals: legacy(-58), expected: -58 },
    { from: "camera", signals: wifi(-67), inventoryDuringRead: legacy(-59), binding: { parent_sn: "station", device_channel: 2 }, expected: -59 },

    // The synthetic HomeBase reports this camera on channel 2 only.
    { from: "homeBase", signals: legacy(-60), expected: -60 },
  ] },
  { name: "a guard mode write is not confirmed by a camera that moved meanwhile", standalone: true, model: "T8170", refreshes: [
    { from: "inventory", signals: { ...legacy(-58), 1224: "0" }, expected: -58 },
    { from: "guardModeWrite", signals: { ...wifi(-67), 1224: "1" }, inventoryDuringRead: { ...legacy(-59), 1224: "1" },
      binding: { parent_sn: "station", device_channel: 2 }, expected: -59 },
    { from: "inventory", signals: legacy(-59), expected: -59 },
  ] },
  ...([["channel", { device_channel: 3 }], ["HomeBase", { parent_sn: "other-station" }]] as const).map(([what, binding]) => ({
    name: `a changed ${what} drops the kept Wi-Fi value`, refreshes: [
      { from: "inventory", signals: legacy(-58), expected: -58 },
      { from: "homeBase", signals: wifi(-67), expected: -67 },
      { from: "inventory", signals: legacy(-59), expected: -59, binding },
    ] satisfies Refresh[],
  })),
];

/** Always present on the same HomeBase, and never affected by the camera under test. */
const neighbour = { serial: "neighbour", channel: 4, inventory: wifi(-80), homeBase: legacy(-62), expected: -80 };
const accessory = { serial: "accessory", channel: 5, inventory: { ...legacy(-50), ...wifi(-40) }, homeBase: { ...legacy(-51), ...wifi(-41) } };

const inventoryParams = (signals: Signals) => Object.entries(signals).map(([type, value]) => ({ param_type: Number(type), param_value: value }));
const childParams = (channel: number, signals: Signals) => Object.entries(signals)
  .map(([type, value]): HomeBaseChildParam => ({ channel, type: Number(type), value }));

for (const { name, standalone, model = "T8142-Z", refreshes } of cases) {
  test(`camera signal: ${name}`, async context => {
    const directory = await mkdtemp(join(tmpdir(), "camera-signal-"));
    let refreshInventory: (() => void) | undefined;
    let inventory: Signals = {}, homeBase: Signals = {};
    let binding: NonNullable<Refresh["binding"]> = {};
    let omit: Refresh["omit"];
    const network = context.mock.method(globalThis, "fetch", async () => { throw Error("Network forbidden"); });
    context.mock.method(globalThis, "setInterval", ((callback: () => void, delay: number) => {
      if (delay === 60_000) refreshInventory = callback;
      return { unref() {} };
    }) as unknown as typeof setInterval);
    context.mock.method(globalThis, "clearInterval", (() => {}) as typeof clearInterval);
    context.mock.method(MegaClient.prototype, "connect", async () => ({ state: "authenticated" }));
    let inventoryReads = 0;
    context.mock.method(MegaClient.prototype, "inventory", async () => {
      inventoryReads++;
      const station = { device_model: "T8030", device_type: 18, category: "eufy_security",
        p2p_did: "TEST-12345678-TEST", p2p_conn: "synthetic", member: { admin_user_id: "owner" } };
      const camera =
        { device_sn: "camera", device_model: model, device_type: 15, category: "eufy_security", parent_sn: "station", device_channel: 2,
          member: { admin_user_id: "owner", nick_name: "synthetic" }, ...(omit === "model" ? { device_model: undefined } : {}),
          ...(standalone ? { parent_sn: "camera", device_channel: 0, p2p_did: "TEST-87654321-TEST", p2p_conn: "synthetic" } : {}),
          ...binding,
          params: inventoryParams(inventory) };
      return { devices: [
        ...(omit === "camera" ? [] : [camera]),
        { device_sn: neighbour.serial, device_model: "T8142-Z", device_type: 15, category: "eufy_security", parent_sn: "station",
          device_channel: neighbour.channel, member: { admin_user_id: "owner" }, params: inventoryParams(neighbour.inventory) },
        { device_sn: accessory.serial, device_model: "T8900", device_type: 2, category: "eufy_security", parent_sn: "station",
          device_channel: accessory.channel, member: { admin_user_id: "owner" }, params: inventoryParams(accessory.inventory) },
        { ...station, device_sn: "station" }, { ...station, device_sn: "other-station" },
      ] };
    });
    context.mock.method(MegaClient.prototype, "dskKeys", async () => ({
      station: { key: "synthetic", expiresAt: null }, "other-station": { key: "synthetic", expiresAt: null },
      camera: { key: "synthetic", expiresAt: null },
    }));
    context.mock.method(MegaPushReceiver.prototype, "start", async () => {});
    context.mock.method(HomeBasePpcsSession.prototype, "connect", async () => {});
    context.mock.method(HomeBasePpcsSession.prototype, "readState", async () => ({
      firmware: null, guardMode: null, effectiveMode: null, alarmVolume: null, alarmVolumeObservation: "missing", promptVolume: null,
      alarmTone: null, storage: null, storageDiagnostic: null,
      childParams: [...childParams(2, homeBase), ...childParams(neighbour.channel, neighbour.homeBase), ...childParams(accessory.channel, accessory.homeBase)],
    }));
    let readCamera = async (): Promise<ReturnType<typeof inventoryParams>> => [];
    context.mock.method(FirstPartyPpcsSession.prototype, "start", async () => {});
    context.mock.method(FirstPartyPpcsSession.prototype, "writeStandaloneGuardMode", async () => {});
    context.mock.method(FirstPartyPpcsSession.prototype, "readCameraInfo", () => readCamera());
    const state = new GatewayState();
    const events = new Proxy({ camera: (identity: Parameters<ProviderEvents["camera"]>[0]) => state.registerCamera(identity),
      sensor: (sensor: Parameters<ProviderEvents["sensor"]>[0]) => state.registerSensor(sensor) },
      { get: (target, key) => Reflect.get(target, key) ?? (() => {}) }) as unknown as ProviderEvents;
    const provider = new EufyProvider({ username: "synthetic", password: "redacted", country: "AU", persistentDirectory: directory,
      maxStreamSeconds: 120 });
    const nextInventory = async (signals: Signals): Promise<void> => {
      inventory = signals;
      const before = inventoryReads;
      assert.ok(refreshInventory);
      refreshInventory();
      await new Promise(resolve => setTimeout(resolve, 50));
      assert.ok(inventoryReads > before);
    };
    try {
      for (const [index, refresh] of refreshes.entries()) {
        binding = { ...binding, ...refresh.binding };
        if (refresh.from === "homeBase") {
          homeBase = refresh.signals;
          await provider.refreshStation("station");
        } else if (refresh.from === "camera" || refresh.from === "guardModeWrite") {
          readCamera = async () => {
            if (refresh.inventoryDuringRead) await nextInventory(refresh.inventoryDuringRead);
            return inventoryParams(refresh.signals);
          };
          if (refresh.from === "camera") await provider.refreshCameraCapabilities("camera");
          else await assert.rejects(provider.setCameraGuardMode("camera", 1), /not confirmed by local readback/);
        } else {
          omit = refresh.omit;
          if (index === 0 || refresh.restart) {
            inventory = refresh.signals;
            await provider.start(events);
          } else await nextInventory(refresh.signals);
        }
        assert.equal(state.getCamera("camera").rssi, refresh.expected, `after refresh ${index + 1} from ${refresh.from}`);
        assert.equal(state.getCamera("camera").stationSerial, binding.parent_sn ?? (standalone ? "camera" : "station"), `HomeBase after refresh ${index + 1}`);
        assert.equal(state.getCamera(neighbour.serial).rssi, neighbour.expected, "neighbouring camera");
        const accessorySignal = state.listSensors().find(({ serial }) => serial === accessory.serial)?.rssi;
        assert.ok(accessorySignal === -50 || accessorySignal === -51, `accessory keeps 1141, not ${accessorySignal}`);
      }
    } finally {
      await provider.close(); await rm(directory, { recursive: true, force: true });
      assert.equal(network.mock.callCount(), 0);
    }
  });
}
