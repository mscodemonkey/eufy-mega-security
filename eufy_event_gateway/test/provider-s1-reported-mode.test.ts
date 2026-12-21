/**
 * Exercises HomeBase S1's inventory-only guard-mode sensor boundary.
 * The fixture owns inventory, refresh scheduling and published station states.
 * No remote connection or security command is available to the provider.
 */
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { HomeBaseState } from "../src/domain/types.js";
import { MegaClient } from "../src/mega/client.js";
import { MegaPushReceiver } from "../src/mega/push.js";
import { EufyProvider } from "../src/provider/eufy-provider.js";
import type { ProviderEvents } from "../src/provider/provider.js";
import { HomeBasePpcsSession } from "../src/stream/homebase-ppcs.js";

const station = { device_sn: "synthetic-s1", device_model: "T9000", device_type: 27,
  category: "eufy_security", params: [{ param_type: 1224, param_value: 2 }] };

for (const enabled of [true, false]) {
  test(`HomeBase S1 configured mode is inventory-only, enabled=${enabled}`, async context => {
    const directory = await mkdtemp(join(tmpdir(), "s1-mode-"));
    const network = context.mock.method(globalThis, "fetch", async () => { throw Error("Network forbidden"); });
    const peer = context.mock.method(HomeBasePpcsSession.prototype, "connect", async () => { throw Error("Peer forbidden"); });
    context.mock.method(MegaClient.prototype, "connect", async () => ({ state: "authenticated" }));
    context.mock.method(MegaPushReceiver.prototype, "start", async () => undefined);
    let devices = [station, { ...station, device_sn: "synthetic-invalid", device_model: "T9000X" }];
    context.mock.method(MegaClient.prototype, "inventory", async () => ({ devices }));
    const rows: HomeBaseState[] = [];
    const events = new Proxy({ station: (value: HomeBaseState) => { rows.push(value); } },
      { get: (target, key) => Reflect.get(target, key) ?? (() => undefined) }) as unknown as ProviderEvents;
    const originalInterval = globalThis.setInterval;
    const refreshHandlers: Array<() => void> = [];
    context.mock.method(globalThis, "setInterval", (callback: () => void, milliseconds: number) => {
      if (milliseconds === 60_000) refreshHandlers.push(callback);
      return originalInterval(callback, milliseconds);
    });
    const provider = new EufyProvider({ username: "synthetic", password: "synthetic", country: "AU",
      maxStreamSeconds: 120, persistentDirectory: directory, experimentalModelControls: enabled });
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
      await assert.rejects(provider.setGuardMode(initial.serial, 63));

      devices = [{ ...station, params: [{ param_type: 1224, param_value: 63 }] }];
      const refresh = refreshHandlers.at(-1);
      assert.ok(refresh);
      refresh();
      await new Promise(done => setImmediate(done));
      assert.equal(rows.at(-1)?.guardMode, 63);

      devices = [{ ...station, params: [...station.params, ...station.params] }];
      refresh();
      await new Promise(done => setImmediate(done));
      assert.equal(rows.at(-1)?.guardMode, null);
      assert.equal(network.mock.callCount(), 0);
      assert.equal(peer.mock.callCount(), 0);
    } finally {
      await provider.close();
      await rm(directory, { recursive: true, force: true });
    }
  });
}
