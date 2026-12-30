/**
 * Pins the T86C1 / type 298 identity and alerts reported behind a HomeBase 3.
 * Rows and pushes are fixtures. No vendor connection or stream is opened.
 */
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { CameraIdentity } from "../src/domain/types.js";
import { MegaClient } from "../src/mega/client.js";
import { MegaPushReceiver, parsePushEvent, type MegaPushEvent } from "../src/mega/push.js";
import { cameraDetectionKinds, isSupportedCameraType } from "../src/provider/device-capabilities-core.js";
import { EufyProvider } from "../src/provider/eufy-provider.js";
import type { ProviderEvents } from "../src/provider/provider.js";

const device = { model: "T86C1", deviceType: 298, category: "eufy_security" };

const homeBase3 = { model: "T8030", deviceType: 18, category: "eufy_security" };
const cameraRow = { device_sn: "synthetic-camera", device_model: "T86C1", device_type: 298, category: "eufy_security",
  device_channel: 2, parent_sn: "synthetic-station" };
const stationRow = { device_sn: "synthetic-station", device_model: "T8030", device_type: 18, category: "eufy_security",
  p2p_did: "did", p2p_conn: "connection" };

/** Start the real provider on fixture rows, then run checks before it closes. */
async function withProvider(context: TestContext, devices: readonly object[], check: (run: {
  readonly cameras: ReadonlyMap<string, CameraIdentity>;
  readonly detected: readonly string[];
  readonly deliver: (event: MegaPushEvent) => void;
}) => void): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), "t86c1-"));
  const network = context.mock.method(globalThis, "fetch", async () => { throw new Error("Network forbidden"); });
  context.mock.method(MegaClient.prototype, "connect", async () => ({ state: "authenticated" }));
  context.mock.method(MegaClient.prototype, "inventory", async () => ({ devices }));
  context.mock.method(MegaClient.prototype, "dskKeys", async () => ({}));
  let deliver!: (event: MegaPushEvent) => void;
  context.mock.method(MegaPushReceiver.prototype, "start", async function(this: MegaPushReceiver) {
    deliver = Reflect.get(this, "onEvent") as (event: MegaPushEvent) => void;
  });
  const cameras = new Map<string, CameraIdentity>();
  const detected: string[] = [];
  const events = new Proxy({
    camera: (identity: CameraIdentity) => cameras.set(identity.serial, identity),
    motion: (serial: string, on: boolean) => detected.push(`${serial} motion ${on}`),
    person: (serial: string, on: boolean) => detected.push(`${serial} person ${on}`),
    detection: (serial: string, kind: string, on: boolean) => detected.push(`${serial} ${kind} ${on}`),
  }, { get: (target, key) => Reflect.get(target, key) ?? (() => {}) }) as unknown as ProviderEvents;
  const provider = new EufyProvider({ username: "fixture", password: "synthetic", country: "AU",
    persistentDirectory: directory, maxStreamSeconds: 120 });
  try {
    await provider.start(events);
    check({ cameras, detected, deliver });
    assert.equal(network.mock.callCount(), 0);
  } finally { await provider.close(); await rm(directory, { recursive: true, force: true }); }
}

test("T86C1 is admitted only as the exact model and type", () => {
  assert.equal(isSupportedCameraType(device), true);
  for (const patch of [{ model: "T86C2" }, { deviceType: 1 }, { deviceType: 299 }, { deviceType: null }, { category: "other" },
    { model: "T86C1121" }, { model: "T86C1121", deviceType: 1 }]) {
    assert.equal(isSupportedCameraType({ ...device, ...patch }), false, JSON.stringify(patch));
  }
});

test("T86C1 offers motion, person and pet only through a HomeBase 3 and never the full default set", () => {
  assert.deepEqual(cameraDetectionKinds(device, true, undefined, homeBase3), ["motion", "person", "pet"]);
  for (const attached of [false, null, undefined]) assert.deepEqual(cameraDetectionKinds(device, attached, undefined, homeBase3), []);
  for (const peer of [undefined, { ...homeBase3, model: "T8010", deviceType: 0 }, { ...homeBase3, deviceType: 0 },
    { ...homeBase3, category: "other" }]) {
    assert.deepEqual(cameraDetectionKinds(device, true, undefined, peer), [], JSON.stringify(peer));
  }
  for (const patch of [{ deviceType: 1 }, { model: "T86C1121" }]) {
    assert.deepEqual(cameraDetectionKinds({ ...device, ...patch }, true, undefined, homeBase3), [], JSON.stringify(patch));
  }
});

test("T86C1 person and pet pushes reach the provider's detection callbacks", async context => {
  await withProvider(context, [cameraRow, stationRow], ({ cameras, detected, deliver }) => {
    assert.deepEqual(cameras.get("synthetic-camera")?.supportedDetections, ["motion", "person", "pet"]);
    for (const [eventType, id] of [[3102, "visit-one"], [3106, "visit-two"]] as const) {
      const event = parsePushEvent({ device_sn: "synthetic-camera", station_sn: "synthetic-station",
        a: eventType, msg_type: 18, notification_style: 3, unique_id: id });
      assert.ok(event);
      deliver(event);
    }
    assert.deepEqual(detected, ["synthetic-camera person true", "synthetic-camera pet true"]);
  });
});

for (const [name, devices] of [
  ["a missing station", [cameraRow]],
  ["a HomeBase 2", [cameraRow, { ...stationRow, device_model: "T8010", device_type: 0 }]],
  ["a T8030 with another type", [cameraRow, { ...stationRow, device_type: 0 }]],
  ["no station", [{ ...cameraRow, parent_sn: "synthetic-camera", device_channel: 0, p2p_did: "did", p2p_conn: "connection" }]],
] as const) {
  test(`T86C1 with ${name} creates no detection sensors`, async context => {
    await withProvider(context, devices, ({ cameras }) => {
      const camera = cameras.get("synthetic-camera");
      assert.ok(camera);
      assert.deepEqual(camera.supportedDetections, []);
    });
  });
}

for (const [name, patch] of [
  ["T86C1 with type 1", { device_type: 1 }],
  ["the T86C1121 alias", { device_model: "T86C1121" }],
  ["the T86C1121 alias with type 1", { device_model: "T86C1121", device_type: 1 }],
] as const) {
  test(`${name} does not become a camera`, async context => {
    await withProvider(context, [{ ...cameraRow, ...patch }, stationRow], ({ cameras }) => {
      assert.equal(cameras.has("synthetic-camera"), false);
    });
  });
}
