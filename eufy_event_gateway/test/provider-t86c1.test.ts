/**
 * Pins the T86C1 / type 298 identity and alerts reported behind a HomeBase 3.
 * Rows and pushes are fixtures. No vendor connection or stream is opened.
 */
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { CameraIdentity } from "../src/domain/types.js";
import { MegaClient } from "../src/mega/client.js";
import { MegaPushReceiver, parsePushEvent, type MegaPushEvent } from "../src/mega/push.js";
import { isSupportedCameraType } from "../src/provider/device-capabilities-core.js";
import { EufyProvider } from "../src/provider/eufy-provider.js";
import type { ProviderEvents } from "../src/provider/provider.js";

const device = { model: "T86C1", deviceType: 298, category: "eufy_security" };

test("T86C1 is admitted only as the exact model and type", () => {
  assert.equal(isSupportedCameraType(device), true);
  for (const patch of [{ model: "T86C2" }, { deviceType: 299 }, { deviceType: null }, { category: "other" }]) {
    assert.equal(isSupportedCameraType({ ...device, ...patch }), false);
  }
});

test("T86C1 person and pet pushes reach the provider's detection callbacks", async context => {
  const directory = await mkdtemp(join(tmpdir(), "t86c1-"));
  const network = context.mock.method(globalThis, "fetch", async () => { throw new Error("Network forbidden"); });
  context.mock.method(MegaClient.prototype, "connect", async () => ({ state: "authenticated" }));
  context.mock.method(MegaClient.prototype, "inventory", async () => ({ devices: [
    { device_sn: "synthetic-camera", device_model: "T86C1", device_type: 298, category: "eufy_security",
      device_channel: 2, parent_sn: "synthetic-station" },
    { device_sn: "synthetic-station", device_model: "T8030", device_type: 18, category: "eufy_security",
      p2p_did: "did", p2p_conn: "connection" },
  ] }));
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
    const camera = cameras.get("synthetic-camera");
    assert.ok(camera);
    // No list means Home Assistant creates every detection sensor.
    assert.equal(camera.supportedDetections, undefined);
    for (const [eventType, id] of [[3102, "visit-one"], [3106, "visit-two"]] as const) {
      const event = parsePushEvent({ device_sn: "synthetic-camera", station_sn: "synthetic-station",
        a: eventType, msg_type: 18, notification_style: 3, unique_id: id });
      assert.ok(event);
      deliver(event);
    }
    assert.deepEqual(detected, ["synthetic-camera person true", "synthetic-camera pet true"]);
    assert.equal(network.mock.callCount(), 0);
  } finally { await provider.close(); await rm(directory, { recursive: true, force: true }); }
});
