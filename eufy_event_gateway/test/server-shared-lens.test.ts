/**
 * Qualifies the derived pane HTTP boundary with synthetic provider admission.
 * The loopback server owns tokens and retained images. No camera starts, account
 * changes, recording or vendor request is permitted by these fixtures.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { decode } from "jpeg-js";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { loadConfig } from "../src/config.js";
import { GatewayState } from "../src/domain/gateway-state.js";
import type { CameraProvider } from "../src/provider/provider.js";
import { createNativeStreamToken, createStreamToken, GatewayServer } from "../src/server.js";
import { SnapshotStore } from "../src/storage/snapshot-store.js";
import type { LiveStreamManager } from "../src/stream/live-stream-manager.js";
import { nvrLayoutPlan, type NvrLayoutRequest } from "../src/stream/nvr-protocol.js";

test("pane tokens require explicit admission, stay on one camera, and never fall back to whole-camera video", async () => {
  const directory = await mkdtemp(join(tmpdir(), "shared-lens-http-")), state = new GatewayState();
  state.registerCamera({ serial: "test", name: "Synthetic", model: "T8E00", stationSerial: "station", streamSupported: true, doorbellSupported: false });
  state.registerCamera({ serial: "other", name: "Synthetic", model: "T8416", stationSerial: "station", streamSupported: true, doorbellSupported: false });
  let admitted = true, calls = 0;
  const streams = { addLensClient: async (serial: string, lens: string, response: import("node:http").ServerResponse) => {
    calls++; assert.equal(serial, "test"); assert.ok(["fixed", "movable"].includes(lens)); response.writeHead(200); response.end(lens);
  } } as unknown as LiveStreamManager;
  const provider = { nvrSharedLensViewsAdmitted: (serial: string) => admitted && serial === "test" } as unknown as CameraProvider;
  const snapshots = new SnapshotStore(directory);
  await snapshots.initialize();
  const server = new GatewayServer({ ...loadConfig({}), port: 0, apiToken: "fixture" }, state, snapshots, streams, provider, null);
  try {
    await server.listen(); const base = `http://127.0.0.1:${server.port}/api/cameras`;
    const headers = { authorization: "Bearer fixture", "content-type": "application/json" };
    const token = async (body: string, serial = "test") => await fetch(`${base}/${serial}/stream-token`, { method: "POST", headers, body });
    for (const body of ['{"lens":"other"}', '{"lens":"movable","audio":"on"}', '{"lens":"fixed","profile":"native","audio":"on"}',
      '{"lens":"fixed","lens":"movable"}', '{"lens":"fixed","command":"write"}']) assert.equal((await token(body)).status, 400);
    assert.equal((await token('{"lens":"fixed"}', "other")).status, 409); assert.equal(calls, 0);
    for (const lens of ["fixed", "movable"]) {
      const response = await token(JSON.stringify({ lens, profile: "compatible", audio: "off" }));
      assert.equal(response.headers.get("cache-control"), "no-store");
      const result = await response.json(); assert.equal(result.lens, lens);
      const url = new URL(result.path, base);
      assert.equal(url.pathname, `/api/cameras/test/live-${lens}.h264`);
      assert.equal((await fetch(`${base}/test/live-${lens}.h264`)).status, 401);
      assert.equal(await (await fetch(url)).text(), lens);
      url.pathname = `/api/cameras/other/live-${lens}.h264`;
      assert.equal((await fetch(url)).status, 401);
    }
    assert.equal(calls, 2);
    const jpeg = (height: number) => execFileSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i",
      `color=red:size=1280x${height},drawbox=x=0:y=${height / 2}:w=iw:h=${height / 2}:color=blue:t=fill`,
      "-frames:v", "1", "-c:v", "mjpeg", "-f", "image2pipe", "pipe:1"]);
    const capture = await snapshots.write("test", jpeg(1440), "image/jpeg", "live", new Date(), "station");
    for (const lens of ["fixed", "movable"]) {
      const path = `${base}/test/snapshot-${lens}`;
      const imageResponse = await fetch(`${path}?live_revision=${capture.revision}`, { headers });
      assert.equal(imageResponse.status, 200);
      assert.equal(imageResponse.headers.get("etag"), `"${capture.revision}"`);
      const image = decode(Buffer.from(await imageResponse.arrayBuffer()));
      assert.deepEqual([image.width, image.height], [1280, 720]);
      const pixel = (360 * 1280 + 640) * 4;
      assert.ok(image.data[pixel + (lens === "fixed" ? 0 : 2)]! > 200);
    }
    const wrongShape = await snapshots.write("test", jpeg(720), "image/jpeg", "live", new Date(), "station");
    for (const revision of [capture.revision, wrongShape.revision]) {
      assert.equal((await fetch(`${base}/test/snapshot-fixed?live_revision=${revision}`, { headers })).status, 409);
    }
    const wrongImage = await fetch(`${base}/test/snapshot-fixed`, { headers });
    assert.equal(wrongImage.headers.get("x-eufy-image-source"), "waiting");
    assert.equal(calls, 2, "retained pane reads never open a camera");
    admitted = false;
    assert.equal((await token('{"lens":"fixed"}')).status, 409);
    const signed = createStreamToken("test", Math.floor(Date.now() / 1000) + 60, "fixture");
    assert.equal((await fetch(`${base}/test/live-fixed.h264?access_token=${signed}`)).status, 409);
    assert.equal((await fetch(`${base}/test/snapshot-fixed`, { headers })).status, 409);
    assert.equal(calls, 2);
  } finally { await server.close(); await rm(directory, { recursive: true, force: true }); }
});

test("native pane tokens name the lens's own unconverted route and need the native signature", async () => {
  const directory = await mkdtemp(join(tmpdir(), "native-lens-http-")), state = new GatewayState();
  state.registerCamera({ serial: "test", name: "Synthetic", model: "T8E00", stationSerial: "station", streamSupported: true, doorbellSupported: false });
  let admitted = true;
  const native: string[] = [], compatible: string[] = [];
  const streams = {
    addNativeLensClient: async (serial: string, lens: string, response: import("node:http").ServerResponse) => {
      native.push(`${serial}:${lens}`); response.writeHead(200); response.end(lens);
    },
    addLensClient: async (serial: string, lens: string, response: import("node:http").ServerResponse) => {
      compatible.push(`${serial}:${lens}`); response.writeHead(200); response.end(lens);
    },
  } as unknown as LiveStreamManager;
  const provider = { nvrSharedLensViewsAdmitted: (serial: string) => admitted && serial === "test" } as unknown as CameraProvider;
  const snapshots = new SnapshotStore(directory);
  await snapshots.initialize();
  const server = new GatewayServer({ ...loadConfig({}), port: 0, apiToken: "fixture" }, state, snapshots, streams, provider, null);
  try {
    await server.listen(); const base = `http://127.0.0.1:${server.port}/api/cameras`;
    const headers = { authorization: "Bearer fixture", "content-type": "application/json" };
    for (const lens of ["fixed", "movable"]) {
      const response = await fetch(`${base}/test/stream-token`, { method: "POST", headers, body: JSON.stringify({ profile: "native", audio: "off", lens }) });
      assert.equal(response.status, 200); assert.equal(response.headers.get("cache-control"), "no-store");
      const result = await response.json();
      assert.equal(result.lens, lens); assert.equal(result.profile, "native");
      const url = new URL(result.path, base);
      assert.equal(url.pathname, `/api/cameras/test/live-${lens}-native.annexb`);
      assert.match(url.searchParams.get("access_token") ?? "", /^native\./);
      assert.equal(await (await fetch(url)).text(), lens);
      const compatibleToken = createStreamToken("test", Math.floor(Date.now() / 1000) + 60, "fixture");
      assert.equal((await fetch(`${base}/test/live-${lens}-native.annexb?access_token=${compatibleToken}`)).status, 401);
      const nativeToken = createNativeStreamToken("test", Math.floor(Date.now() / 1000) + 60, "fixture");
      assert.equal((await fetch(`${base}/test/live-${lens}.h264?access_token=${nativeToken}`)).status, 401);
    }
    assert.deepEqual(native, ["test:fixed", "test:movable"]); assert.deepEqual(compatible, []);
    admitted = false;
    const signed = createNativeStreamToken("test", Math.floor(Date.now() / 1000) + 60, "fixture");
    assert.equal((await fetch(`${base}/test/live-fixed-native.annexb?access_token=${signed}`)).status, 409);
    assert.equal(native.length, 2);
  } finally { await server.close(); await rm(directory, { recursive: true, force: true }); }
});

test("the multi-view token names the NVR's own unconverted route, needs the native signature and admission, and is native only", async () => {
  const directory = await mkdtemp(join(tmpdir(), "multiview-http-")), state = new GatewayState();
  const nvr = { serial: "station", name: "Synthetic NVR", model: "T8N00", firmware: null, available: true, cameraRouteReady: false,
    controlsSupported: false, guardModeControlSupported: false, stateReadSupported: false, homeBaseSirenControlSupported: false, connected: false,
    guardMode: null, guardModeNames: {}, effectiveMode: null, alarmActive: null, alarmVolume: null, promptVolume: null, alarmTone: null,
    storageSupported: [], storage: { sd: null, emmc: null, hdd: null }, nvrMultiViewSupported: true };
  state.registerStation(nvr);
  state.registerCamera({ serial: "test", name: "Synthetic", model: "T8E00", stationSerial: "station", streamSupported: true, doorbellSupported: false });
  let admitted = true;
  const opened: string[] = [];
  const streams = {
    addNativeMultiViewClient: async (serial: string, response: import("node:http").ServerResponse) => {
      opened.push(serial); response.writeHead(200); response.end("grid");
    },
  } as unknown as LiveStreamManager;
  const provider = { nvrMultiViewAdmitted: (serial: string) => admitted && serial === "station" } as unknown as CameraProvider;
  const snapshots = new SnapshotStore(directory);
  await snapshots.initialize();
  const server = new GatewayServer({ ...loadConfig({}), port: 0, apiToken: "fixture" }, state, snapshots, streams, provider, null);
  try {
    await server.listen(); const base = `http://127.0.0.1:${server.port}/api/stations`;
    const headers = { authorization: "Bearer fixture", "content-type": "application/json" };
    const token = async (body: string, serial = "station") => await fetch(`${base}/${serial}/stream-token`, { method: "POST", headers, body });
    for (const body of ['{"profile":"compatible"}', '{}', '{"profile":"native","audio":"on"}', '{"profile":"native","lens":"fixed"}']) {
      assert.equal((await token(body)).status, 400, body);
    }
    assert.equal((await token('{"profile":"native"}', "test")).status, 404, "a camera has no multi-view");
    const response = await token('{"profile":"native","audio":"off"}');
    assert.equal(response.status, 200); assert.equal(response.headers.get("cache-control"), "no-store");
    const result = await response.json();
    assert.deepEqual([result.profile, result.view], ["native", "multiview"]);
    const url = new URL(result.path, base);
    assert.equal(url.pathname, "/api/stations/station/live-multiview-native.annexb");
    assert.match(url.searchParams.get("access_token") ?? "", /^native\./);
    assert.equal(await (await fetch(url)).text(), "grid");
    const compatibleToken = createStreamToken("station", Math.floor(Date.now() / 1000) + 60, "fixture");
    assert.equal((await fetch(`${base}/station/live-multiview-native.annexb?access_token=${compatibleToken}`)).status, 401);
    const otherToken = createNativeStreamToken("test", Math.floor(Date.now() / 1000) + 60, "fixture");
    assert.equal((await fetch(`${base}/station/live-multiview-native.annexb?access_token=${otherToken}`)).status, 401, "a camera's token is not the NVR's");
    assert.equal((await fetch(`${base}/station/live-multiview-native.annexb`)).status, 401);
    admitted = false;
    const signed = createNativeStreamToken("station", Math.floor(Date.now() / 1000) + 60, "fixture");
    assert.equal((await fetch(`${base}/station/live-multiview-native.annexb?access_token=${signed}`)).status, 409);
    assert.equal((await token('{"profile":"native"}')).status, 409);
    admitted = true; state.registerStation({ ...nvr, nvrMultiViewSupported: false });
    assert.equal((await fetch(`${base}/station/live-multiview-native.annexb?access_token=${signed}`)).status, 409);
    assert.deepEqual(opened, ["station"]);
  } finally { await server.close(); await rm(directory, { recursive: true, force: true }); }
});

test("the multi-view's doorbell choice signs its own route, only where the NVR has a doorbell to show, and never for a camera", async () => {
  const directory = await mkdtemp(join(tmpdir(), "multiview-doorbell-http-")), state = new GatewayState();
  const nvr = { serial: "station", name: "Synthetic NVR", model: "T8N00", firmware: null, available: true, cameraRouteReady: false,
    controlsSupported: false, guardModeControlSupported: false, stateReadSupported: false, homeBaseSirenControlSupported: false, connected: false,
    guardMode: null, guardModeNames: {}, effectiveMode: null, alarmActive: null, alarmVolume: null, promptVolume: null, alarmTone: null,
    storageSupported: [], storage: { sd: null, emmc: null, hdd: null }, nvrMultiViewSupported: true, nvrMultiViewDoorbellSupported: true };
  state.registerStation(nvr);
  state.registerCamera({ serial: "test", name: "Synthetic", model: "T8E00", stationSerial: "station", streamSupported: true, doorbellSupported: false });
  const opened: unknown[] = [];
  const streams = {
    addNativeMultiViewClient: async (serial: string, response: import("node:http").ServerResponse, options?: { doorbell?: boolean }) => {
      opened.push([serial, options]); response.writeHead(200); response.end("grid");
    },
    addClient: async () => assert.fail("No camera stream"),
  } as unknown as LiveStreamManager;
  const provider = { nvrMultiViewAdmitted: (serial: string) => serial === "station" } as unknown as CameraProvider;
  const snapshots = new SnapshotStore(directory);
  await snapshots.initialize();
  const server = new GatewayServer({ ...loadConfig({}), port: 0, apiToken: "fixture" }, state, snapshots, streams, provider, null);
  try {
    await server.listen(); const base = `http://127.0.0.1:${server.port}/api`;
    const headers = { authorization: "Bearer fixture", "content-type": "application/json" };
    const token = async (body: string, path = "stations/station") => await fetch(`${base}/${path}/stream-token`, { method: "POST", headers, body });
    assert.equal((await token('{"profile":"native","doorbell":"yes"}')).status, 400);
    assert.equal((await token('{"profile":"native","doorbell":"on"}', "cameras/test")).status, 400, "a camera takes no doorbell choice");
    const plain = await (await token('{"profile":"native","audio":"off","doorbell":"off"}')).json();
    assert.equal(new URL(plain.path, base).pathname, "/api/stations/station/live-multiview-native.annexb");
    assert.equal(plain.doorbell, undefined);
    const response = await token('{"profile":"native","audio":"off","doorbell":"on"}');
    assert.equal(response.status, 200); assert.equal(response.headers.get("cache-control"), "no-store");
    const result = await response.json();
    assert.deepEqual([result.profile, result.view, result.doorbell], ["native", "multiview", "on"]);
    const url = new URL(result.path, base);
    assert.equal(url.pathname, "/api/stations/station/live-multiview-doorbell-native.annexb");
    assert.equal(await (await fetch(url)).text(), "grid");
    assert.equal(await (await fetch(new URL(plain.path, base))).text(), "grid");
    assert.deepEqual(opened, [["station", { doorbell: true }], ["station", { doorbell: false }]]);
    const compatibleToken = createStreamToken("station", Math.floor(Date.now() / 1000) + 60, "fixture");
    assert.equal((await fetch(`${base}/stations/station/live-multiview-doorbell-native.annexb?access_token=${compatibleToken}`)).status, 401);
    assert.equal((await fetch(`${base}/stations/station/live-multiview-doorbell-native.annexb`)).status, 401);
    state.registerStation({ ...nvr, nvrMultiViewDoorbellSupported: false });
    assert.equal((await token('{"profile":"native","doorbell":"on"}')).status, 409, "no doorbell to show");
    assert.equal((await fetch(url)).status, 409);
    assert.equal(opened.length, 2);
  } finally { await server.close(); await rm(directory, { recursive: true, force: true }); }
});

test("the multi-view lens choice is a closed body, needs the bearer token, and returns the camera's new state", async () => {
  const directory = await mkdtemp(join(tmpdir(), "multiview-lens-http-")), state = new GatewayState();
  state.registerCamera({ serial: "test", name: "Synthetic", model: "T8E00", stationSerial: "station", streamSupported: true, doorbellSupported: false });
  const chosen: string[] = [];
  const provider = { setNvrMultiViewLens: async (serial: string, lens: number) => {
    chosen.push(`${serial}:${lens}`);
    return { serial, name: "Synthetic", model: "T8E00", stationSerial: "station", streamSupported: true, doorbellSupported: false,
      nvrMultiViewLensOptions: ["Fixed", "Movable"], nvrMultiViewLens: lens };
  } } as unknown as CameraProvider;
  const snapshots = new SnapshotStore(directory);
  await snapshots.initialize();
  const server = new GatewayServer({ ...loadConfig({}), port: 0, apiToken: "fixture" }, state, snapshots, {} as LiveStreamManager, provider, null);
  try {
    await server.listen(); const base = `http://127.0.0.1:${server.port}/api/cameras`;
    const post = async (body: string, serial = "test", authorization = "Bearer fixture") =>
      await fetch(`${base}/${serial}/nvr-multiview-lens`, { method: "POST", headers: { authorization, "content-type": "application/json" }, body });
    for (const body of ['{"lens":2}', '{"lens":"1"}', '{"lens":1,"view":2}', '{}']) assert.equal((await post(body)).status, 400, body);
    assert.equal((await post('{"lens":1}', "test", "Bearer wrong")).status, 401);
    assert.equal((await post('{"lens":1}', "missing")).status, 404);
    const response = await post('{"lens":1}');
    assert.equal(response.status, 200);
    const camera = await response.json();
    assert.deepEqual([camera.nvrMultiViewLensOptions, camera.nvrMultiViewLens], [["Fixed", "Movable"], 1]);
    assert.deepEqual(chosen, ["test:1"]);
  } finally { await server.close(); await rm(directory, { recursive: true, force: true }); }
});

test("a layout token places the cameras, returns the cell map and a route signed for that picture, and opens nothing", async () => {
  const directory = await mkdtemp(join(tmpdir(), "layout-http-")), state = new GatewayState();
  state.registerStation({ serial: "station", name: "Synthetic NVR", model: "T8N00", firmware: null, available: true, cameraRouteReady: false,
    controlsSupported: false, guardModeControlSupported: false, stateReadSupported: false, homeBaseSirenControlSupported: false, connected: false,
    guardMode: null, guardModeNames: {}, effectiveMode: null, alarmActive: null, alarmVolume: null, promptVolume: null, alarmTone: null,
    storageSupported: [], storage: { sd: null, emmc: null, hdd: null }, nvrMultiViewSupported: true });
  state.registerCamera({ serial: "s4", name: "Synthetic", model: "T8E00", stationSerial: "station", streamSupported: true, doorbellSupported: false, nvrLayoutLenses: 2 });
  state.registerCamera({ serial: "cam0", name: "Synthetic", model: "T8416", stationSerial: "station", streamSupported: true, doorbellSupported: false, nvrLayoutLenses: 1 });
  const channels: Record<string, number> = { cam0: 0, s4: 9 };
  let refusal: string | null = null;
  const asked: NvrLayoutRequest[] = [], opened: [string, NvrLayoutRequest, string][] = [];
  const provider = { nvrLayout: (serial: string, request: NvrLayoutRequest) => {
    asked.push(request);
    if (refusal || serial !== "station") return { refusal: refusal ?? "unavailable" };
    const plan = nvrLayoutPlan(request.layout, request.cells.map(cell => ({ channel: channels[cell.camera]!, sensor: cell.lens ?? 0 })));
    if ("refusal" in plan) return plan;
    return { plan, cameras: plan.cells.map(cell => cell.channel === 9 ? "s4" : "cam0"), key: "synthetic" };
  } } as unknown as CameraProvider;
  const streams = { addNativeLayoutClient: async (serial: string, request: NvrLayoutRequest, key: string, response: import("node:http").ServerResponse) => {
    opened.push([serial, request, key]); response.writeHead(200); response.end("layout");
  } } as unknown as LiveStreamManager;
  const snapshots = new SnapshotStore(directory);
  await snapshots.initialize();
  const server = new GatewayServer({ ...loadConfig({}), port: 0, apiToken: "fixture" }, state, snapshots, streams, provider, null);
  try {
    await server.listen(); const base = `http://127.0.0.1:${server.port}/api/stations`;
    const headers = { authorization: "Bearer fixture", "content-type": "application/json" };
    const token = async (body: unknown, serial = "station") => await fetch(`${base}/${serial}/layout-stream-token`, { method: "POST", headers, body: JSON.stringify(body) });
    for (const body of [{}, { layout: "grid_4x4", cells: [] }, { layout: "auto" }, { layout: "auto", cells: [{ camera: 1 }] },
      { layout: "auto", cells: [{ camera: "s4", lens: "both" }] }, { layout: "auto", cells: [{ camera: "s4", sensor: 1 }] },
      { layout: "auto", cells: [], command: "write" }, ["auto"]]) {
      assert.equal((await token(body)).status, 400, JSON.stringify(body));
    }
    assert.equal((await fetch(`${base}/station/layout-stream-token`, { method: "POST", body: "{}" })).status, 401, "the bearer token is needed");
    assert.equal((await token({ layout: "auto", cells: [{ camera: "cam0" }] }, "nowhere")).status, 404);

    const response = await token({ layout: "auto", cells: [{ camera: "s4", lens: "movable" }, { camera: "cam0" }] });
    assert.equal(response.status, 200); assert.equal(response.headers.get("cache-control"), "no-store");
    const result = await response.json();
    assert.deepEqual([result.profile, result.view, result.layout, result.width, result.height, result.rows, result.columns],
      ["native", "layout", "stacked_2", 1920, 2160, 2, 1]);
    assert.deepEqual(result.cells, [
      { camera: "cam0", lens: null, row: 0, column: 0, x: 0, y: 0, width: 1920, height: 1080 },
      { camera: "s4", lens: "movable", row: 1, column: 0, x: 0, y: 1080, width: 1920, height: 1080 },
    ], "cells in channel order, a two-lens camera naming its lens");
    assert.deepEqual(asked.at(-1), { layout: "auto", cells: [{ camera: "s4", lens: 1 }, { camera: "cam0", lens: null }] });
    assert.equal(opened.length, 0, "a token opens nothing");

    const url = new URL(result.path, base);
    assert.equal(url.pathname, "/api/stations/station/live-layout-native.annexb");
    assert.deepEqual([url.searchParams.get("layout"), url.searchParams.get("cells")], ["stacked_2", "cam0.0,s4.1"], "the route carries the resolved picture");
    assert.match(url.searchParams.get("access_token") ?? "", /^native\./);
    assert.equal(await (await fetch(url)).text(), "layout");
    assert.deepEqual(opened, [["station", { layout: "stacked_2", cells: [{ camera: "cam0", lens: 0 }, { camera: "s4", lens: 1 }] }, "layout=stacked_2&cells=cam0.0%2Cs4.1"]]);

    const tampered = new URL(url); tampered.searchParams.set("cells", "cam0.0,s4.0");
    assert.equal((await fetch(tampered)).status, 401, "the signature covers the cells");
    const relaid = new URL(url); relaid.searchParams.set("layout", "grid_2x2");
    assert.equal((await fetch(relaid)).status, 401, "and the layout");
    const multiView = createNativeStreamToken("station", Math.floor(Date.now() / 1000) + 60, "fixture");
    assert.equal((await fetch(`${base}/station/live-layout-native.annexb?layout=stacked_2&cells=cam0.0,s4.1&access_token=${multiView}`)).status, 401,
      "the multi-view's token is not a layout's");
    const bare = new URL(url); bare.searchParams.delete("access_token");
    assert.equal((await fetch(bare)).status, 401);

    const single = await (await token({ layout: "auto", cells: [{ camera: "s4" }] })).json();
    assert.deepEqual([single.layout, single.width, single.height, single.cells], ["single", null, null,
      [{ camera: "s4", lens: "fixed", row: 0, column: 0, x: 0, y: 0, width: null, height: null }]], "one camera's own picture has no fixed size");

    for (const reason of ["call_budget", "not_stitchable", "layout_too_small", "busy"]) {
      refusal = reason;
      const refused = await token({ layout: "auto", cells: [{ camera: "cam0" }] });
      assert.equal(refused.status, 409);
      const body = await refused.json();
      assert.equal(body.reason, reason); assert.equal(typeof body.error, "string");
      assert.equal(JSON.stringify(body).includes("cam0"), false, "a refusal names no camera");
    }
    refusal = "call_budget";
    assert.equal((await fetch(url)).status, 409, "a route that can't be admitted now is refused before any call");
    assert.equal(opened.length, 1);
  } finally { await server.close(); await rm(directory, { recursive: true, force: true }); }
});
