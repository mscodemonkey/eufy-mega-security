/**
 * Exercise retained-picture fallback through the actual authenticated HTTP API.
 * Tests own temporary storage and an ephemeral listener. No provider or live
 * stream operation is permitted while requesting a missing or retained image.
 */
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { decode } from "jpeg-js";

import { loadConfig } from "../src/config.js";
import { GatewayState, visibleSnapshot } from "../src/domain/gateway-state.js";
import { waitingImage } from "../src/mega/waiting-image.js";
import type { CameraProvider } from "../src/provider/provider.js";
import { GatewayServer } from "../src/server.js";
import { SnapshotStore } from "../src/storage/snapshot-store.js";
import type { LiveStreamManager } from "../src/stream/live-stream-manager.js";

test("never returns an empty image for a known camera and never wakes it on reads", async () => {
  const directory = await mkdtemp(join(tmpdir(), "eufy-image-http-"));
  const snapshots = new SnapshotStore(directory);
  await snapshots.initialize();
  const state = new GatewayState();
  state.registerCamera({ serial: "synthetic", name: "Synthetic", model: "T8142", stationSerial: "", streamSupported: false, doorbellSupported: false });
  const forbidden = new Proxy({}, { get: () => assert.fail("An image read must not open a camera") });
  const server = new GatewayServer({ ...loadConfig({}), port: 0 }, state, snapshots, forbidden as LiveStreamManager, forbidden as CameraProvider, null);
  try {
    await server.listen();
    const read = async (kind: string): Promise<Buffer> => {
      const response = await fetch(`http://127.0.0.1:${server.port}/api/cameras/synthetic/${kind}`);
      assert.equal(response.status, 200);
      assert.equal(response.headers.get("content-type"), "image/jpeg");
      return Buffer.from(await response.arrayBuffer());
    };
    const placeholder = await read("snapshot");
    assert.deepEqual(placeholder, waitingImage());
    assert.equal(decode(placeholder).width, 320);
    assert.deepEqual(await read("event-image"), placeholder);
    const retained = Buffer.concat([placeholder.subarray(0, 2), Buffer.from([0xff, 0xfe, 0, 6]), Buffer.from("test"), placeholder.subarray(2)]);
    await snapshots.write("synthetic", retained, "image/jpeg", "live");
    assert.deepEqual(await read("snapshot"), retained);
    assert.deepEqual(await read("event-image"), retained);
    assert.equal((await fetch(`http://127.0.0.1:${server.port}/api/cameras/missing/snapshot`)).status, 404);
  } finally {
    await server.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("an attached T8420X never serves a live snapshot from before camera-route validation", async () => {
  const directory = await mkdtemp(join(tmpdir(), "eufy-image-origin-"));
  const snapshots = new SnapshotStore(directory);
  await snapshots.initialize();
  const state = new GatewayState();
  const identity = { serial: "floodlight", name: "Floodlight", model: "T8420X", deviceType: 3,
    stationSerial: "station-a", streamSupported: true, doorbellSupported: false };
  state.registerCamera(identity);
  const forbidden = new Proxy({}, { get: () => assert.fail("A retained image read must not open a camera") });
  const server = new GatewayServer({ ...loadConfig({}), port: 0 }, state, snapshots, forbidden as LiveStreamManager, forbidden as CameraProvider, null);
  try {
    await server.listen();
    const read = async (kind: string): Promise<Buffer> => {
      const response = await fetch(`http://127.0.0.1:${server.port}/api/cameras/floodlight/${kind}`);
      assert.equal(response.status, 200);
      return Buffer.from(await response.arrayBuffer());
    };
    const placeholder = waitingImage();
    const photo = (tag: string): Buffer => Buffer.concat([
      placeholder.subarray(0, 2), Buffer.from([0xff, 0xfe, 0, 6]), Buffer.from(tag), placeholder.subarray(2),
    ]);
    const oldMetadata = { source: "live" as const, contentType: "image/jpeg", capturedAt: new Date().toISOString(),
      revision: 1, liveStationSerial: "station-a" };
    assert.equal(visibleSnapshot(identity, oldMetadata), false);
    assert.equal(visibleSnapshot({ ...identity, stationSerial: identity.serial }, oldMetadata), false);

    const old = photo("old!");
    state.restoreSnapshot(identity.serial, await snapshots.write(identity.serial, old, "image/jpeg", "live"));
    assert.equal(state.getCamera(identity.serial).snapshot, null);
    assert.deepEqual(await read("snapshot"), placeholder);
    assert.deepEqual(await read("event-image"), placeholder);

    const event = photo("push");
    await snapshots.writeEvent(identity.serial, event, "image/jpeg");
    assert.deepEqual(await read("snapshot"), event);
    assert.deepEqual(await read("event-image"), event);

    const current = photo("live");
    const info = await snapshots.write(identity.serial, current, "image/jpeg", "live", new Date(), "station-a");
    state.updateSnapshot(identity.serial, info);
    assert.equal(state.getCamera(identity.serial).snapshot?.revision, info.revision);
    assert.deepEqual(await read("snapshot"), current);
    assert.deepEqual(await read("event-image"), event);
    assert.deepEqual(await read(`snapshot?live_revision=${info.revision}`), current);
    const readRevision = `http://127.0.0.1:${server.port}/api/cameras/floodlight/snapshot?live_revision=`;
    assert.equal((await fetch(readRevision + (info.revision - 1))).status, 409);

    state.registerCamera({ ...identity, streamSupported: false });
    assert.equal(state.getCamera(identity.serial).snapshot, null);
    assert.deepEqual(await read("snapshot"), event);
    assert.equal((await fetch(readRevision + info.revision)).status, 409);

    state.registerCamera({ ...identity, stationSerial: "station-b" });
    assert.equal(state.getCamera(identity.serial).snapshot, null);
    assert.deepEqual(await read("snapshot"), event);
    assert.equal((await fetch(readRevision + info.revision)).status, 409);
  } finally {
    state.close();
    await server.close();
    await rm(directory, { recursive: true, force: true });
  }
});
