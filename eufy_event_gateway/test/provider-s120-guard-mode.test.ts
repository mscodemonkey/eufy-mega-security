/**
 * Verify passive standalone S120 guard-mode publication through the provider.
 * The tests own synthetic account inventory and push mocks, with no networking
 * or device permissions. Home Assistant consumes the gateway state contract.
 */
import assert from "node:assert/strict";
import test from "node:test";

import { GatewayState } from "../src/domain/gateway-state.js";
import { MegaClient } from "../src/mega/client.js";
import { MegaPushReceiver } from "../src/mega/push.js";
import { EufyProvider } from "../src/provider/eufy-provider.js";
import type { ProviderEvents } from "../src/provider/provider.js";
import { FirstPartyPpcsSession } from "../src/stream/first-party-ppcs.js";

for (const enabled of [false, true]) test(`standalone S120 guard mode inventory sensor, enabled=${enabled}`, async context => {
  const network = context.mock.method(globalThis, "fetch", async () => assert.fail("Unexpected network operation"));
  const local = context.mock.method(FirstPartyPpcsSession.prototype, "start", async () => assert.fail("Unexpected camera session"));
  context.mock.method(MegaClient.prototype, "connect", async () => ({ state: "authenticated" }));
  context.mock.method(MegaClient.prototype, "dskKeys", async () => ({}));
  context.mock.method(MegaPushReceiver.prototype, "start", async () => {});
  const s120 = { device_model: "T81A0", device_type: 10005, category: "eufy_security",
    member: { admin_user_id: "other-owner" }, params: [{ param_type: 1224, param_value: "1" }] };
  context.mock.method(MegaClient.prototype, "inventory", async () => ({ devices: [
    { ...s120, device_sn: "camera" },
    { ...s120, device_sn: "unknown", params: [] },
    { ...s120, device_sn: "conflict", params: [...s120.params, { param_type: 1224, param_value: "0" }] },
    { ...s120, device_sn: "attached", parent_sn: "station", device_channel: 1 },
    { device_model: "T8030", device_type: 18, category: "eufy_security", device_sn: "station" },
  ] }));
  const state = new GatewayState();
  const events = new Proxy({
    camera: (identity: Parameters<ProviderEvents["camera"]>[0]) => state.registerCamera(identity),
  }, { get: (target, key) => Reflect.get(target, key) ?? (() => undefined) }) as unknown as ProviderEvents;
  const provider = new EufyProvider({ username: "fixture", password: "fixture", country: "AU",
    persistentDirectory: "/nonexistent/fixture", maxStreamSeconds: 120, experimentalModelControls: enabled });
  try {
    await provider.start(events);
    for (const [serial, value] of [["camera", 1], ["unknown", null], ["conflict", null]] as const) {
      const row = state.getCamera(serial);
      assert.equal(row.guardModeReadOnlySupported, enabled ? true : undefined);
      assert.equal(row.guardMode, value);
      assert.equal(row.guardModeControlSupported, false);
      assert.equal(row.guardModeRefreshSupported, false);
    }
    assert.equal(state.getCamera("attached").guardModeReadOnlySupported, undefined);
    await assert.rejects(provider.setCameraGuardMode("camera", 0), /not supported/);
    assert.equal(network.mock.callCount(), 0);
    assert.equal(local.mock.callCount(), 0);
  } finally {
    await provider.close();
  }
});
