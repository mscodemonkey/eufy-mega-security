/**
 * Exercises the reported T8213 motion envelope from parsing through provider delivery.
 * The fixture owns a synthetic inventory and push receiver. No device operations
 * are performed, and only the motion event should reach the Home Assistant sink.
 */
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { MegaClient } from "../src/mega/client.js";
import { MegaPushReceiver, parsePushEvent, type MegaPushEvent } from "../src/mega/push.js";
import { EufyProvider } from "../src/provider/eufy-provider.js";
import type { ProviderEvents } from "../src/provider/provider.js";

test("the bound T8213 radar notification delivers motion once and no other event", async context => {
  const directory = await mkdtemp(join(tmpdir(), "t8213-radar-"));
  const network = context.mock.method(globalThis, "fetch", async () => { throw Error("Network forbidden"); });
  context.mock.method(MegaClient.prototype, "connect", async () => ({ state: "authenticated" }));
  const camera = { device_sn: "doorbell", device_model: "T8213", device_type: 91,
    category: "eufy_security", parent_sn: "hb3", device_channel: 1 };
  const station = { device_sn: "hb3", device_model: "T8030", device_type: 18, category: "eufy_security" };
  context.mock.method(MegaClient.prototype, "inventory", async () => ({ devices: [
    camera, station,
    { ...camera, device_sn: "other-model", device_model: "T8214", device_type: 94 },
    { ...camera, device_sn: "other-type", device_type: 94 },
    { ...camera, device_sn: "other-parent", parent_sn: "hb2" },
    { ...station, device_sn: "foreign-hb3" },
    { ...station, device_sn: "hb2", device_model: "T8010", device_type: 0 },
  ] }));
  context.mock.method(MegaClient.prototype, "dskKeys", async () => ({}));
  let receive!: (event: MegaPushEvent) => void;
  context.mock.method(MegaPushReceiver.prototype, "start", async function (this: MegaPushReceiver) {
    receive = (this as unknown as { onEvent: (event: MegaPushEvent) => void }).onEvent;
  });
  const motions: [string, boolean][] = [];
  const unexpected: string[] = [];
  const events = new Proxy({
    motion: (serial: string, active: boolean) => motions.push([serial, active]),
    person: () => unexpected.push("person"),
    detection: () => unexpected.push("detection"),
    doorbell: () => unexpected.push("press"),
  }, { get: (target, key) => Reflect.get(target, key) ?? (() => undefined) }) as unknown as ProviderEvents;
  const provider = new EufyProvider({
    username: "synthetic", password: "synthetic", country: "AU",
    persistentDirectory: directory, maxStreamSeconds: 120,
  });
  const deliver = (id: string, device = "doorbell", parent = "hb3", extra = {}): void => {
    const event = parsePushEvent({ device_sn: device, station_sn: parent,
      payload: JSON.stringify({ event_type: 3308, notification_style: 1, unique_id: id, ...extra }) });
    assert.ok(event);
    receive(event);
  };

  try {
    await provider.start(events);
    deliver("motion");
    deliver("motion");
    deliver("wrong-station", "doorbell", "foreign-hb3");
    deliver("wrong-parent-model", "other-parent", "hb2");
    deliver("wrong-device-model", "other-model");
    deliver("wrong-device-type", "other-type");
    deliver("wrong-style", "doorbell", "hb3", { notification_style: 3 });
    deliver("wrong-message-type", "doorbell", "hb3", { msg_type: 18 });
    deliver("person-evidence", "doorbell", "hb3", { person_count: 1 });
    assert.deepEqual(motions, [["doorbell", true]]);
    assert.deepEqual(unexpected, []);
    assert.equal(network.mock.callCount(), 0);
  } finally {
    await provider.close();
    await rm(directory, { recursive: true, force: true });
  }
});
