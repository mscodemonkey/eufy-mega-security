/**
 * Exercises HomeBase S1's inventory-only guard mode through the gateway.
 * The fixture owns synthetic inventory, refresh scheduling and a loopback server.
 * Provider network and station transport entry points are stubbed.
 */
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { loadConfig } from "../src/config.js";
import { GatewayState } from "../src/domain/gateway-state.js";
import type { HomeBaseState } from "../src/domain/types.js";
import { MegaClient } from "../src/mega/client.js";
import { MegaPushReceiver } from "../src/mega/push.js";
import { EufyProvider } from "../src/provider/eufy-provider.js";
import type { ProviderEvents } from "../src/provider/provider.js";
import { GatewayServer } from "../src/server.js";
import { SnapshotStore } from "../src/storage/snapshot-store.js";
import { HomeBasePpcsSession } from "../src/stream/homebase-ppcs.js";
import type { LiveStreamManager } from "../src/stream/live-stream-manager.js";
import { NvrRtcSession } from "../src/stream/nvr-rtc-session.js";

const station = { device_sn: "synthetic-s1", device_model: "T9000", device_type: 27,
  category: "eufy_security", main_sw_version: "4.4.2.5",
  p2p_did: "hb1", p2p_conn: "hb1",
  member: { admin_user_id: "hb1" },
  params: [{ param_type: 1224, param_value: 2 }] };

for (const enabled of [true, false]) {
  test(`HomeBase S1 configured mode is inventory-only, enabled=${enabled}`, async context => {
    const directory = await mkdtemp(join(tmpdir(), "s1-mode-"));

    // Only the test client uses the original fetch, for its loopback request.
    const loopbackFetch = globalThis.fetch;
    const apiToken = randomUUID();
    const network = context.mock.method(globalThis, "fetch", async () => { throw Error("Network forbidden"); });
    const peer = context.mock.method(HomeBasePpcsSession.prototype, "connect", async () => { throw Error("Peer forbidden"); });
    context.mock.method(MegaClient.prototype, "connect", async () => ({ state: "authenticated" }));
    context.mock.method(MegaPushReceiver.prototype, "start", async () => undefined);
    context.mock.method(MegaClient.prototype, "dskKeys", async () => ({}));
    const rtcSignalling = context.mock.method(MegaClient.prototype, "nvrSignallingContext", async () => {
      throw new Error("RTC signalling forbidden");
    });
    const rtc = context.mock.method(NvrRtcSession.prototype, "prepareGuardTrial", async () => {
      throw new Error("RTC peer forbidden");
    });
    let devices = [station, { ...station, device_sn: "synthetic-invalid", device_model: "T9000X" }];
    context.mock.method(MegaClient.prototype, "inventory", async () => ({ devices }));
    const state = new GatewayState();
    const rows: HomeBaseState[] = [];
    const events = new Proxy({ station: (value: HomeBaseState) => {
      rows.push(value);
      state.registerStation(value);
    } },
      { get: (target, key) => Reflect.get(target, key) ?? (() => undefined) }) as unknown as ProviderEvents;
    const originalInterval = globalThis.setInterval;
    const refreshHandlers: Array<() => void> = [];
    context.mock.method(globalThis, "setInterval", (callback: () => void, milliseconds: number) => {
      if (milliseconds === 60_000) refreshHandlers.push(callback);
      return originalInterval(callback, milliseconds);
    });
    const provider = new EufyProvider({ username: "synthetic", password: "synthetic", country: "AU",
      maxStreamSeconds: 120, persistentDirectory: directory, experimentalModelControls: enabled,
      apiAuthenticationConfigured: true });
    const server = new GatewayServer({
      ...loadConfig({}), host: "127.0.0.1", port: 0, apiToken, experimentalModelControls: enabled,
    }, state, new SnapshotStore(directory), {} as LiveStreamManager, provider, null);
    try {
      await provider.start(events);
      assert.equal(rows.length, enabled ? 1 : 0);
      if (!enabled) return;
      const initial = rows[0]!;
      assert.equal(initial.guardMode, 2);
      assert.equal(initial.stateReadSupported, true);
      assert.equal(initial.effectiveModeReadSupported, false);
      assert.equal(initial.effectiveMode, null);
      assert.equal(initial.guardModeControlSupported, false);
      assert.equal(initial.homeBaseSirenControlSupported, false);
      assert.equal(initial.firmware, station.main_sw_version);

      await server.listen();
      const path = `/api/stations/${encodeURIComponent(initial.serial)}/guard-mode`;
      const response = await loopbackFetch(`http://127.0.0.1:${server.port}${path}`, {
        method: "POST",
        headers: { authorization: `Bearer ${apiToken}`, "content-type": "application/json" },
        body: JSON.stringify({ mode: 1 }),
      });
      assert.equal(response.status, 500);
      assert.deepEqual(await response.json(), { error: "HomeBase local command identity is unavailable" });
      assert.equal(peer.mock.callCount(), 0);
      assert.equal(rtcSignalling.mock.callCount(), 0);
      assert.equal(rtc.mock.callCount(), 0);
      assert.equal(state.getStation(initial.serial).guardMode, 2);
      assert.equal(state.getStation(initial.serial).guardModeControlSupported, false);

      devices = [{ ...station, params: [{ param_type: 1224, param_value: 63 }] }];
      const refresh = refreshHandlers.at(-1);
      assert.ok(refresh);
      refresh();
      await new Promise(done => setImmediate(done));
      const refreshed = state.getStation(initial.serial);
      assert.equal(refreshed.guardMode, 63);
      assert.equal(refreshed.guardModeControlSupported, false);

      devices = [{ ...station, params: [...station.params, ...station.params] }];
      refresh();
      await new Promise(done => setImmediate(done));
      assert.equal(rows.at(-1)?.guardMode, null);
      assert.equal(network.mock.callCount(), 0);
      assert.equal(peer.mock.callCount(), 0);
      assert.equal(rtcSignalling.mock.callCount(), 0);
      assert.equal(rtc.mock.callCount(), 0);
    } finally {
      await server.close();
      await provider.close();
      await rm(directory, { recursive: true, force: true });
    }
  });
}
