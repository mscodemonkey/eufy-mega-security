/**
 * Exercise the guided browser report against the existing gateway API shape.
 *
 * A synthetic browser keeps the test independent of devices, accounts and
 * vendor services. The assertions inspect the same JSON shown before download.
 */
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { loadConfig } from "../src/config.js";
import { GatewayState } from "../src/domain/gateway-state.js";
import type { CameraProvider } from "../src/provider/provider.js";
import { GatewayServer, isSupervisorIngress } from "../src/server.js";
import { Server, type IncomingMessage } from "node:http";
import { SnapshotStore } from "../src/storage/snapshot-store.js";
import type { LiveStreamManager } from "../src/stream/live-stream-manager.js";
import { guidedDiagnosticsPanel, guidedDiagnosticsScript } from "../src/diagnostics/guided-page.js";
import { diagnosticTargets } from "../src/diagnostics/bundle-capture.js";
import { deviceDecisions } from "../src/diagnostics/device-decisions.js";
import { createLogger } from "../src/logging.js";
import { inventoryDiagnostics } from "../src/provider/eufy-provider.js";
import { parseMegaInventory } from "../src/provider/inventory-normalization.js";

test("inventory-only devices expose details without running a check or offering a report", async () => {
  const elements = new Map<string, { value: string; textContent: string; hidden: boolean; disabled: boolean; addEventListener: () => void; scrollIntoView: () => void }>();
  const element = (id: string) => {
    if (!elements.has(id)) elements.set(id, { value: "", textContent: "", hidden: true, disabled: false, addEventListener() {}, scrollIntoView() {} });
    return elements.get(id)!;
  };
  const target = { name: "fixture-name", serial: "dev1", model: "T85D0" };
  let calls = 0;
  const api = async () => { calls++; };
  const run = new Function("el", "action", "api", "targets", "window",
    guidedDiagnosticsScript() + "\nreturn { guidedSelect, guidedRun };")(
    element, () => undefined, api, [target], { addEventListener() {} },
  ) as {
    guidedSelect: (selected: typeof target) => void;
    guidedRun: (skip: boolean) => Promise<void>;
  };
  for (const model of ["T85D0", "T8030", "T8900", "T85F1"]) {
    run.guidedSelect({ ...target, model });
    assert.equal(element("guided-test").hidden, true);
    assert.equal(element("guided-export").hidden, true);
    if (model === "T85D0") assert.match(element("guided-instructions").textContent, /unverified/);
    await run.guidedRun(false);
    await run.guidedRun(true);
    assert.equal(element("guided-export").hidden, true);
  }
  assert.equal(calls, 0);
});

test("an E50 guide reads the reported motion setting and only exports allowlisted evidence", async () => {
  const elements = new Map<string, { value: string; textContent: string; hidden: boolean; addEventListener: () => void; scrollIntoView: () => void }>();
  const element = (id: string) => {
    if (!elements.has(id)) elements.set(id, { value: "", textContent: "", hidden: true, addEventListener() {}, scrollIntoView() {} });
    return elements.get(id)!;
  };
  const target = { name: "private-camera-label", serial: "private-camera-serial", model: "T8180", streamSupported: false, recommendedIssue: 839 };
  let parentModel = "T8023";
  const calls: string[] = [];
  const api = async (path: string) => {
    calls.push(path);
    return { json: async () => ({ model: "T8180", deviceType: 315, topology: "attached", parentModel, motionDetectionEnabled: false, privateField: "fixture-payload" }) };
  };
  const run = new Function("el", "action", "api", "targets", "window",
    guidedDiagnosticsScript() + "\nreturn { guidedSelect, guidedRun };")(
    element, () => undefined, api, [target], { addEventListener() {} },
  ) as { guidedSelect: (selected: typeof target) => void; guidedRun: (skip: boolean) => Promise<void> };

  run.guidedSelect({ ...target, recommendedIssue: 0 });
  assert.equal(element("guided-test").hidden, true);
  run.guidedSelect(target);
  assert.equal(element("guided-test").hidden, false);
  assert.equal(element("guided-e50").hidden, false);
  await run.guidedRun(false);
  assert.equal(calls.length, 1);
  assert.equal(element("guided-export").hidden, true);
  element("guided-e50-recording").value = "visible_no_playback";
  element("guided-e50-motion").value = "changed_and_restored";
  await run.guidedRun(false);
  assert.equal(element("guided-export").hidden, true);
  parentModel = "T8030";
  await run.guidedRun(false);
  assert.equal(element("guided-export").hidden, false);
  const text = element("guided-report").textContent;
  const report = JSON.parse(text);
  assert.equal(report.issue_number, 839);
  assert.equal(report.device.homebase_model, "T8030");
  assert.deepEqual(report.checks.slice(1), [
    { check: "e50_motion_setting", evidence: "local_inventory", observation: "disabled", outcome: "passed" },
    { check: "e50_recording_access", evidence: "eufy_app_observation", observation: "visible_no_playback", outcome: "failed" },
    { check: "e50_motion_access", evidence: "eufy_app_observation", observation: "changed_and_restored", outcome: "passed" },
  ]);
  assert.doesNotMatch(text, /private-camera-|fixture-payload|live_picture/);
  assert.deepEqual(calls, Array(3).fill("bundle/device-decisions"));
});

test("a live preview needs an explicit observation and never enters the report", async () => {
  const elements = new Map<string, {
    value: string; textContent: string; hidden: boolean; disabled: boolean; src?: string; checked?: boolean; readOnly?: boolean;
    addEventListener: () => void; scrollIntoView: () => void; removeAttribute: () => void; load: () => void; setAttribute: () => void; replaceChildren: () => void; append: () => void;
  }>();
  const element = (id: string) => {
    if (!elements.has(id)) {
      elements.set(id, { value: "", textContent: "", hidden: true, disabled: false,
        addEventListener() {}, scrollIntoView() {}, removeAttribute() {}, load() {}, setAttribute() {}, replaceChildren() {}, append() {} });
    }
    return elements.get(id)!;
  };
  const target = { name: "Camera label", serial: "dev2", model: "T8171", streamSupported: true, recommendedIssue: 1039 };
  let views = ["default"], calls = 0;
  let startupFailure: string | null = null;
  const api = async () => ({ json: async () => ({ model: "T8171", firmware: "1.2.3", topology: "attached",
    parentModel: "T8030", parentFirmware: "3.4.5", views, extra: "unknown content" }) });
  const readPreview = async (selection: string, signal: AbortSignal, guided: boolean) => {
    assert.equal(selection, "dev2");
    assert.equal(signal.aborted, false);
    assert.equal(guided, true);
    calls++;
    if (startupFailure) throw Object.assign(Error("preview failed"), { startup: startupFailure });
    return { clip: new Blob(["fixture-content"], { type: "video/mp4" }), startup: "output" };
  };
  const run = new Function("el", "action", "api", "targets", "window", "readDiagnosticPreview", "document",
    guidedDiagnosticsScript() + "\nreturn { guidedSelect, guidedRun, guidedPictureObservation, guidedInvalidate, guidedSwitchMode };")(
    element, () => undefined, api, [target], { addEventListener() {} }, readPreview, { createElement: () => element("synthetic-row") },
  ) as {
    guidedSelect: (selected: typeof target) => void; guidedRun: (skip: boolean) => Promise<void>;
    guidedPictureObservation: (observation: string) => void; guidedInvalidate: () => void; guidedSwitchMode: (mode: string) => void;
  };
  run.guidedSelect(target);
  assert.equal(calls, 0);
  assert.equal(element("guided-test").hidden, false);
  assert.equal(element("guided-issue").value, "#1039");
  assert.match(element("guided-instructions").textContent, /screen stays blank/);
  const otherCamera = { ...target, recommendedIssue: 0 };
  run.guidedSelect(otherCamera);
  assert.equal(element("guided-test").hidden, true);
  await run.guidedRun(false);
  assert.equal(calls, 0);
  run.guidedSwitchMode("all");
  run.guidedSelect(target);
  await run.guidedRun(false);
  assert.equal(calls, 0);
  run.guidedSwitchMode("requested");
  run.guidedSelect(otherCamera);
  await run.guidedRun(false);
  assert.equal(calls, 0);
  element("guided-request-confirmed").checked = true;
  run.guidedSelect(otherCamera);
  assert.equal(element("guided-test").hidden, false);
  element("guided-issue").value = "https://github.com/other-owner/eufy-mega-security/issues/78";
  await run.guidedRun(false);
  assert.equal(calls, 0);
  assert.match(element("guided-error").textContent, /EMS GitHub issue/);
  element("guided-issue").value = "https://github.com/mscodemonkey/eufy-mega-security/issues/878";
  element("guided-integration").value = "v0.1.328";
  await run.guidedRun(false);
  assert.equal(calls, 1);
  assert.equal(element("guided-observation").hidden, false);
  assert.equal(element("guided-export").hidden, true);
  run.guidedPictureObservation("unknown");
  assert.equal(element("guided-export").hidden, false);
  const preview = element("guided-report").textContent;
  const report = JSON.parse(preview);
  assert.equal(report.integration_version, "0.1.328");
  assert.equal(report.issue_number, 878);
  assert.equal(element("guided-subject").textContent, "EMS diagnostics for #878");
  assert.equal(report.device.homebase_model, "T8030");
  const { preview_wait_ms: wait, ...finding } = report.checks[1];
  assert.ok(Number.isInteger(wait) && wait >= 0);
  assert.deepEqual(finding, { check: "live_picture", evidence: "live_preview", observation: "unknown",
    outcome: "inconclusive", gateway_startup_boundary: "output" });
  assert.doesNotMatch(preview, /dev2|Camera label|fixture-content|blob:|unknown content/);
  run.guidedInvalidate();
  assert.equal(element("guided-video").hidden, true);

  views = [];
  await run.guidedRun(false);
  assert.equal(calls, 1);
  assert.equal(JSON.parse(element("guided-report").textContent).checks[1].outcome, "unavailable");
  await run.guidedRun(true);
  assert.equal(calls, 1);
  assert.equal(JSON.parse(element("guided-report").textContent).checks[1].outcome, "skipped");
  views = ["default"];
  startupFailure = "station-wait-timeout";
  await run.guidedRun(false);
  assert.equal(JSON.parse(element("guided-report").textContent).checks[1].gateway_startup_boundary, startupFailure);
  startupFailure = "fixture-private-value";
  await run.guidedRun(false);
  assert.doesNotMatch(element("guided-report").textContent, /fixture-private-value|gateway_startup_boundary/);
});

test("the S340 guide classifies cached metadata only for the exact HomeBase 3 pairing", async () => {
  const directory = await mkdtemp(join(tmpdir(), "ems-s340-guide-"));
  const state = new GatewayState();
  const camera = { device_sn: "cam1", device_name: "Fixture camera label",
    device_model: "T8170", device_type: 48, parent_sn: "hb1" };
  const base = { device_sn: "hb1", device_model: "T8030", device_type: 18 };
  const setInventory = (devices: object[]) => state.updateInventoryDiagnostics(inventoryDiagnostics(parseMegaInventory({ devices })));
  const recommended = () => diagnosticTargets(state).filter(row => row.recommendedIssue === 719);
  const elements = new Map<string, {
    value: string; textContent: string; hidden: boolean; addEventListener: () => void; scrollIntoView: () => void;
  }>();
  const el = (id: string) => {
    if (!elements.has(id)) elements.set(id, { value: "", textContent: "", hidden: true, addEventListener() {}, scrollIntoView() {} });
    return elements.get(id)!;
  };
  const view = (param_value: unknown) => ({ param_type: 6243, param_value });
  const sensors = (param_value: unknown) => ({ param_type: "9240", param_value });
  const provider = {
    mainLensViewAdmitted() { assert.fail("Inventory check queried lens admission"); },
    nvrSharedLensViewsAdmitted() { assert.fail("Inventory check queried lens admission"); },
  } as unknown as CameraProvider;
  const server = new GatewayServer({ ...loadConfig({}), port: 0, apiToken: "fixture" },
    state, new SnapshotStore(directory), {} as LiveStreamManager, provider, null);
  try {
    await server.listen();
    const url = `http://127.0.0.1:${server.port}/api/diagnostics/`;
    const body = { target: camera.device_sn, check: "s340-inventory" };
    const request = { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) };
    const authorized = { ...request, headers: { ...request.headers, authorization: "Bearer fixture" } };
    setInventory([camera, base]);
    assert.equal((await fetch(url + "bundle/device-decisions", request)).status, 401);
    const [target] = recommended();
    assert.ok(target);
    assert.equal(target.serial, camera.device_sn);
    assert.equal(target.streamSupported, false);
    const responses: unknown[] = [];
    const api = async (path: string, method: string, selection: unknown, signal: AbortSignal, guided: boolean) => {
      assert.equal(path, "bundle/device-decisions");
      assert.equal(method, "POST");
      assert.deepEqual(selection, body);
      assert.equal(guided, true);
      const response = await fetch(url + path, { ...authorized, signal });
      if (!response.ok) throw Error(`Unexpected HTTP ${response.status}`);
      const data: unknown = await response.json();
      responses.push(data);
      return { json: async () => data };
    };
    let previews = 0;
    const preview = () => { previews++; throw Error("Unexpected preview"); };
    const actions = new Map<string, () => void>();
    const downloads: Blob[] = [];
    const ui = new Function("el", "action", "api", "window", "readDiagnosticPreview", "URL", "document",
      guidedDiagnosticsScript() + "\nreturn { guidedSelect, guidedRun };")(
      el, (id: string, handler: () => void) => actions.set(id, handler), api, { addEventListener() {} }, preview,
      { createObjectURL(blob: Blob) { downloads.push(blob); return "blob:fixture"; }, revokeObjectURL() {} },
      { createElement: () => ({ click() {} }) },
    ) as { guidedSelect: (selected: typeof target) => void; guidedRun: (skip: boolean) => Promise<void> };
    ui.guidedSelect(target);
    assert.equal(el("guided-test").hidden, false);
    assert.equal(el("guided-skip").hidden, true);
    assert.equal(el("guided-issue").value, "#719");
    await ui.guidedRun(true);
    assert.equal(responses.length, 0);
    assert.equal(el("guided-export").hidden, true);

    const cases = [
      [[], "absent", "absent", "unavailable", "unavailable"],
      [[view(0), sensors("[]")], "valid", "unusable", "passed", "failed"],
      [[view(0), sensors([{}])], "valid", "unusable", "passed", "failed"],
      [[view("fixture raw mode"), sensors([{ id: 201, type: 202 }])], "unusable", "valid", "failed", "passed"],
      [[view("12"), view(12), sensors("fixture raw descriptors")], "unusable", "unusable", "failed", "failed"],
      [[view("12")], "valid", "absent", "passed", "unavailable"],
    ] as const;
    for (const [params, viewModeStatus, sensorStatus, viewOutcome, sensorOutcome] of cases) {
      setInventory([{ ...camera, params }, base]);
      await ui.guidedRun(false);
      assert.deepEqual(responses.at(-1), { model: "T8170", deviceType: 48, topology: "attached",
        parentModel: "T8030", parentDeviceType: 18, viewModeStatus, sensorStatus });
      assert.equal(el("guided-export").hidden, false);
      assert.equal(el("guided-video").hidden, true);
      actions.get("guided-download")!();
      const download = downloads.pop();
      assert.ok(download);
      const text = await download.text();
      assert.equal(text, el("guided-report").textContent);
      const report = JSON.parse(text);
      assert.equal(report.issue_number, 719);
      assert.deepEqual(report.device, { model: "T8170", firmware: null, topology: "attached",
        homebase_model: "T8030", homebase_firmware: null });
      assert.deepEqual(report.checks, [
        { check: "gateway_inventory", outcome: "passed", evidence: "local_inventory" },
        { check: "s340_view_mode", evidence: "local_inventory", observation: viewModeStatus, outcome: viewOutcome },
        { check: "s340_sensor_metadata", evidence: "local_inventory", observation: sensorStatus, outcome: sensorOutcome },
      ]);
      assert.ok(!text.includes(camera.device_sn) && !text.includes(base.device_sn));
      assert.doesNotMatch(text, /Fixture camera label|fixture raw/);
    }
    assert.equal(responses.length, cases.length);
    for (const devices of [
      [camera, { ...base, device_sn: "hb2" }],
      [camera, { ...base, device_model: "T9000" }],
      [camera, { ...base, device_type: 27 }],
      [{ ...camera, device_model: "T8170E" }, base],
      [{ ...camera, device_type: 49 }, base],
      [{ ...camera, parent_sn: camera.device_sn }, base],
    ]) {
      setInventory(devices);
      assert.deepEqual(recommended(), []);
      assert.equal((await fetch(url + "bundle/device-decisions", authorized)).status, 409);
    }
    await ui.guidedRun(false);
    assert.equal(el("guided-export").hidden, true);
    assert.equal(previews, 0);
  } finally {
    await server.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("the S1 guide requires the exact inventory pairing, even without a live route", () => {
  const state = new GatewayState();
  const cam = { device_sn: "cam1", device_model: "T8E00",
    device_type: 301, parent_sn: "hb1" };
  const base = { device_sn: "hb1", device_model: "T9000", device_type: 27 };
  const setInventory = (devices: object[]) => state.updateInventoryDiagnostics(inventoryDiagnostics(parseMegaInventory({ devices })));
  const recommended = () => diagnosticTargets(state).filter(row => row.recommendedIssue === 635).map(row => row.serial);

  setInventory([cam, base]);
  assert.deepEqual(recommended(), ["cam1"]);
  assert.equal(deviceDecisions(state, "cam1")?.parentDeviceType, 27);
  assert.equal(deviceDecisions(state, "cam1")?.streamAvailable, false);
  state.registerCamera({ serial: "cam1", name: "Fixture camera", model: "T8E00",
    deviceType: 301, stationSerial: "hb1", streamSupported: true, doorbellSupported: false });
  assert.deepEqual(recommended(), ["cam1"]);

  for (const devices of [
    [cam], [cam, { ...base, device_type: 300 }],
    [cam, { ...base, device_model: "T8N00" }],
    [{ ...cam, device_type: 300 }, base],
    [{ ...cam, parent_sn: "cam1" }, base],
  ]) {
    setInventory(devices);
    assert.deepEqual(recommended(), []);
  }
});

test("the T8160-C guide records ordinary HLS observations without requesting playback", async () => {
  const panel = guidedDiagnosticsPanel();
  const hlsPanel = /<fieldset id="guided-hls" hidden>([\s\S]*?)<\/fieldset>/.exec(panel);
  assert.ok(hlsPanel, "The HLS observation fieldset must start hidden");
  const selects = new Map(Array.from(hlsPanel[1]!.matchAll(/<select id="([^"]+)">([\s\S]*?)<\/select>/g),
    ([, id, options]) => [id!, Array.from(options!.matchAll(/<option value="([^"]*)">/g), option => option[1]!)] as const));
  assert.deepEqual([...selects], [
    ["guided-hls-picture", ["", "visible", "not_visible", "unknown"]],
    ["guided-hls-gap", ["", "observed", "not_observed", "unknown"]],
    ["guided-hls-audio", ["", "continued", "interrupted", "unknown"]],
  ]);

  const elements = new Map<string, {
    value: string; textContent: string; hidden: boolean; disabled: boolean;
    onInput?: () => void; addEventListener: (event: string, listener: () => void) => void; scrollIntoView: () => void;
  }>();
  const tags = Array.from(panel.matchAll(/<[a-z][\w-]*\b[^<>]*\bid="([^"]+)"[^<>]*>/g));
  for (const [tag, id] of [...tags, ['<input id="token">', "token"], ['<button id="load">', "load"]]) {
    elements.set(id!, {
      value: selects.get(id!)?.[0] ?? "", textContent: "", hidden: /\shidden\b/.test(tag!), disabled: false,
      addEventListener(event, listener) { if (event === "input") this.onInput = listener; }, scrollIntoView() {},
    });
  }
  const element = (id: string) => {
    const control = elements.get(id);
    assert.ok(control, "Missing rendered control " + id);
    return control;
  };
  const choose = (id: string, value: string) => {
    assert.ok(selects.get(id)?.includes(value), "Missing rendered option " + value + " for " + id);
    const control = element(id);
    control.value = value;
    assert.ok(control.onInput, "Missing input listener for " + id);
    control.onInput();
  };

  const target = { name: "Cam A", serial: "dev1", model: "T8160-C", streamSupported: true, recommendedIssue: 1181 };
  const inventory = { model: target.model, topology: "attached", parentModel: "T8030",
    firmware: "1.2.3", parentFirmware: "4.5.6", streamAvailable: true, views: ["default"], extra: "fixture field" };
  const calls: unknown[] = [];
  const api = async (path: string, method: string, body: unknown, signal: AbortSignal, guided: boolean) => {
    calls.push({ path, method, body, aborted: signal.aborted, guided });
    return { json: async () => inventory };
  };
  let previewCalls = 0;
  const noPreview = () => { previewCalls++; throw Error("Unexpected preview"); };
  const run = new Function("el", "action", "api", "window", "readDiagnosticPreview",
    guidedDiagnosticsScript() + "\nreturn { guidedSelect, guidedRun };")(
    element, () => undefined, api, { addEventListener() {} }, noPreview,
  ) as { guidedSelect: (selected: typeof target) => void; guidedRun: (skip: boolean) => Promise<void> };

  run.guidedSelect({ ...target, recommendedIssue: 0 });
  assert.equal(element("guided-hls").hidden, true);
  await run.guidedRun(false);
  run.guidedSelect(target);
  assert.equal(element("guided-hls").hidden, false);
  assert.equal(element("guided-issue").value, "#1181");
  assert.equal(element("guided-skip").hidden, true);
  assert.match(element("guided-instructions").textContent, /usual HLS live view/);
  await run.guidedRun(true);
  await run.guidedRun(false);
  assert.equal(calls.length, 0);
  assert.equal(element("guided-export").hidden, true);

  choose("guided-hls-picture", "visible");
  choose("guided-hls-gap", "observed");
  await run.guidedRun(false);
  assert.equal(calls.length, 0);
  assert.equal(element("guided-export").hidden, true);

  choose("guided-hls-audio", "continued");
  await run.guidedRun(false);
  assert.deepEqual(calls, [{ path: "bundle/device-decisions", method: "POST", body: { target: "dev1" }, aborted: false, guided: true }]);
  assert.equal(element("guided-export").hidden, false);
  assert.equal(element("guided-video").hidden, true);
  const preview = element("guided-report").textContent;
  const report = JSON.parse(preview);
  assert.equal(report.issue_number, 1181);
  assert.equal(report.device.homebase_model, "T8030");
  assert.deepEqual(report.checks.slice(1), [
    { check: "hls_first_picture", evidence: "home_assistant_hls_observation", observation: "visible", outcome: "passed" },
    { check: "hls_video_gap", evidence: "home_assistant_hls_observation", observation: "observed", outcome: "failed" },
    { check: "hls_audio_during_gap", evidence: "home_assistant_hls_observation", observation: "continued", outcome: "passed" },
  ]);
  assert.doesNotMatch(preview, /dev1|Cam A|fixture field|preview_wait_ms/);

  choose("guided-hls-audio", "unknown");
  assert.equal(element("guided-export").hidden, true);
  await run.guidedRun(false);
  assert.equal(JSON.parse(element("guided-report").textContent).checks[3].outcome, "inconclusive");

  choose("guided-hls-gap", "not_observed");
  await run.guidedRun(false);
  assert.deepEqual(JSON.parse(element("guided-report").textContent).checks.slice(2).map(
    ({ observation }: { observation: string }) => observation,
  ), ["not_observed", "not_applicable"]);

  choose("guided-hls-picture", "not_visible");
  await run.guidedRun(false);
  assert.deepEqual(JSON.parse(element("guided-report").textContent).checks.slice(1).map(
    ({ observation }: { observation: string }) => observation,
  ), ["not_visible", "not_applicable", "not_applicable"]);

  for (const mismatch of [{ parentModel: "T8023" }, { topology: "direct" }, { streamAvailable: false }, { model: "T8160" }]) {
    const original = { ...inventory };
    Object.assign(inventory, mismatch);
    await run.guidedRun(false);
    assert.equal(element("guided-export").hidden, true);
    assert.match(element("guided-result").textContent, /could not confirm/);
    Object.assign(inventory, original);
  }
  assert.equal(previewCalls, 0);
  run.guidedSelect(target);
  for (const id of selects.keys()) assert.equal(element(id).value, "");
});

test("the S1 guide records pan and tilt in Recommended and keeps Requested live picture editable", async () => {
  type Handler = () => void | Promise<void>;

  /** Models the list rows and report controls owned by this test without a browser. */
  class Control {
    children: Control[] = [];
    listeners = new Map<string, Handler>();
    textContent = "";
    value = "";
    hidden = true;
    checked = false;
    readOnly = false;
    download = "";
    onclick?: Handler;

    append(...nodes: Control[]) { this.children.push(...nodes); }
    replaceChildren() { this.children.length = 0; }
    addEventListener(event: string, handler: Handler) { this.listeners.set(event, handler); }
    setAttribute() {}
    scrollIntoView() {}
    removeAttribute() {}
    load() {}
    click() { downloads.push(this.download); }
  }
  const downloads: string[] = [];
  const elements = new Map<string, Control>();
  const panel = guidedDiagnosticsPanel();
  const el = (id: string) => {
    if (!elements.has(id)) elements.set(id, new Control());
    return elements.get(id)!;
  };
  const choose = (field: string, value: string) => {
    const id = "guided-pan-" + field;
    const options = panel.split('<select id="' + id + '">')[1]?.split("</select>")[0];
    assert.ok(options?.includes('<option value="' + value + '">'));
    el(id).value = value;
    el(id).listeners.get("input")!();
  };

  const cam = { name: "Fixture camera", serial: "cam1", model: "T8E00",
    streamSupported: false, recommendedIssue: 635 };
  const inventory = { model: cam.model, deviceType: 301, topology: "attached",
    parentModel: "T9000", parentDeviceType: 27, views: [] as string[], extra: "fixture payload" };
  let reads = 0;
  let previews = 0;
  const api = async (path: string, method: string, body: unknown, signal: AbortSignal, guided: boolean) => {
    assert.equal(path, "bundle/device-decisions");
    assert.equal(method, "POST");
    assert.deepEqual(body, { target: "cam1" });
    assert.equal(signal.aborted, false);
    assert.equal(guided, true);
    reads++;
    return { json: async () => inventory };
  };
  const preview = async (selection: string, signal: AbortSignal, guided: boolean) => {
    assert.equal(selection, "cam1");
    assert.equal(signal.aborted, false);
    assert.equal(guided, true);
    previews++;
    return { clip: new Blob(["fixture preview"], { type: "video/mp4" }), startup: "output" };
  };
  const bind = (id: string, handler: Handler) => { el(id).onclick = handler; };
  new Function("el", "action", "api", "targets", "window", "readDiagnosticPreview", "document",
    guidedDiagnosticsScript())(el, bind, api, [cam], { addEventListener() {} }, preview, { createElement: () => new Control() });
  const selectRow = () => {
    assert.equal(el("guided-list").children.length, 1);
    const [detail, button] = el("guided-list").children[0]!.children;
    assert.equal(button!.textContent, "Test this device");
    button!.onclick!();
    return detail!.children[1]!.textContent;
  };
  const run = () => el("guided-run").onclick!();
  const report = () => {
    assert.equal(el("guided-export").hidden, false);
    const json = el("guided-report").textContent;
    assert.ok(!json.includes(cam.serial));
    assert.doesNotMatch(json, /Fixture camera|fixture payload|fixture preview/);
    return JSON.parse(json);
  };
  const outcomes = () => {
    const data = report();
    assert.equal(data.issue_number, 635);
    assert.equal(data.device.homebase_model, "T9000");
    return data.checks.slice(1).map(({ outcome }: { outcome: string }) => outcome);
  };

  el("guided-evidence").onclick!();
  assert.match(selectRow(), /#635/);
  assert.equal(el("guided-pan").hidden, false);
  assert.equal(el("guided-issue").readOnly, true);
  assert.equal(el("guided-issue").value, "#635");
  await run();
  assert.equal(reads, 0);

  choose("account", "shared");
  choose("picture", "visible");
  assert.equal(el("guided-pan-owner").hidden, true);
  el("guided-pan-direction").value = "pressed";
  await run();
  assert.deepEqual(outcomes(), ["unavailable", "passed", "skipped", "skipped", "skipped"]);

  choose("account", "owner");
  choose("picture", "not_visible");
  assert.equal(el("guided-pan-owner").hidden, true);
  await run();
  assert.deepEqual(outcomes(), ["passed", "failed", "skipped", "skipped", "skipped"]);

  choose("picture", "visible");
  assert.equal(el("guided-pan-owner").hidden, false);
  choose("direction", "error");
  choose("movement", "did_not_move");
  assert.equal(el("guided-pan-restore").hidden, true);
  await run();
  assert.deepEqual(outcomes(), ["passed", "passed", "failed", "failed", "skipped"]);

  choose("direction", "pressed");
  choose("movement", "moved");
  assert.equal(el("guided-pan-restore").hidden, false);
  const restoration = el("guided-pan-restoration");
  restoration.value = "cam1";
  restoration.listeners.get("input")!();
  await run();
  assert.equal(reads, 3);
  assert.equal(el("guided-export").hidden, true);
  assert.match(el("guided-error").textContent, /Choose a result/);
  choose("restoration", "restored");
  await run();
  assert.deepEqual(outcomes(), ["passed", "passed", "passed", "passed", "passed"]);
  const checks = report().checks;
  assert.equal(checks[4].observation, "moved");
  assert.equal(checks[5].observation, "restored");

  inventory.parentDeviceType = 300;
  await run();
  assert.equal(el("guided-export").hidden, true);
  assert.equal(previews, 0);

  cam.streamSupported = true;
  inventory.parentDeviceType = 27;
  inventory.views = ["default"];
  el("guided-evidence").onclick!();
  assert.match(selectRow(), /#635/);
  el("guided-requested").onclick!();
  assert.equal(el("guided-list").children.length, 0);
  el("guided-request-confirmed").checked = true;
  el("guided-request-confirmed").listeners.get("change")!();
  assert.equal(selectRow(), "Live picture");
  assert.equal(el("guided-pan").hidden, true);
  assert.equal(el("guided-issue").readOnly, false);
  el("guided-issue").value = "#308";
  await run();
  assert.equal(previews, 1);
  await el("guided-picture").onclick!();
  const live = report();
  assert.equal(live.issue_number, 308);
  assert.equal(live.checks.length, 2);
  assert.equal(live.checks[1].check, "live_picture");
  assert.equal(live.checks[1].observation, "visible");
  assert.equal(live.checks[1].gateway_startup_boundary, "output");
  await el("guided-download").onclick!();
  assert.deepEqual(downloads, ["ems-device-diagnostics-issue-308.json"]);
  el("guided-evidence").onclick!();
});

test("Supervisor ingress requires the actual proxy peer and routing marker", () => {
  const request = (address: string, headers: IncomingMessage["headers"]) => ({
    socket: { remoteAddress: address } as IncomingMessage["socket"], headers,
  });
  const headers = { "x-ingress-path": "/api/hassio_ingress/fixture", "x-forwarded-for": "172.30.32.2" };
  assert.equal(isSupervisorIngress(request("127.0.0.1", headers)), false);
  assert.equal(isSupervisorIngress(request("172.30.32.2", {})), false);
  assert.equal(isSupervisorIngress(request("172.30.32.2", { "x-ingress-path": "/other" })), false);
  assert.equal(isSupervisorIngress(request("::ffff:172.30.32.2", headers)), true);
});

test("the Supervisor guide can list devices and check discovery without opening other diagnostics", async context => {
  const directory = await mkdtemp(join(tmpdir(), "ems-guided-ingress-"));
  const state = new GatewayState();
  state.registerCamera({ serial: "dev4", name: "Camera", model: "T8171", stationSerial: "base",
    streamSupported: true, doorbellSupported: false });
  const server = new GatewayServer({ ...loadConfig({}), port: 0, apiToken: "fixture", supervisorIngress: true },
    state, new SnapshotStore(directory), {} as LiveStreamManager, {} as CameraProvider, null);
  const emit = Server.prototype.emit;
  const peer = context.mock.method(Server.prototype, "emit", function (
    this: Server, event: string | symbol, ...args: unknown[]
  ) {
    if (event === "request") {
      const request = args[0] as IncomingMessage;
      Object.defineProperty(request.socket, "remoteAddress", { configurable: true, value: "172.30.32.2" });
    }
    return Reflect.apply(emit, this, [event, ...args]);
  });
  try {
    await server.listen();
    const url = `http://127.0.0.1:${server.port}`;
    const headers = { "x-ingress-path": "/api/hassio_ingress/fixture", "x-ems-guided-diagnostics": "1",
      "content-type": "application/json" };
    const page = await fetch(url + "/diagnostics", { headers });
    assert.match(await page.text(), /const guidedIngress = true/);
    const response = await fetch(url + "/api/diagnostics/bundle/targets", { headers });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).devices[0]?.model, "T8171");
    const decision = await fetch(url + "/api/diagnostics/bundle/device-decisions",
      { method: "POST", headers, body: JSON.stringify({ target: "dev4" }) });
    assert.equal(decision.status, 200);
    assert.equal((await decision.json()).model, "T8171");
    assert.equal((await fetch(url + "/api/diagnostics/bundle", { headers })).status, 401);
    assert.equal((await fetch(url + "/api/cameras/dev4/record.mp4",
      { method: "POST", headers, body: JSON.stringify({ duration: 3 }) })).status, 401);
  } finally {
    peer.mock.restore();
    await server.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("the guided endpoint requires auth and aborts a private three-second recording on disconnect", async () => {
  const directory = await mkdtemp(join(tmpdir(), "ems-guided-http-"));
  const state = new GatewayState();
  state.registerCamera({ serial: "dev3", name: "Camera", model: "T8171", stationSerial: "base",
    streamSupported: true, doorbellSupported: false });
  let entered!: () => void, cancelled!: () => void;
  const opened = new Promise<void>(resolve => { entered = resolve; });
  const closed = new Promise<void>(resolve => { cancelled = resolve; });
  const captures: Parameters<LiveStreamManager["recordClip"]>[] = [];
  const streams = {
    async recordClip(...arguments_: Parameters<LiveStreamManager["recordClip"]>) {
      captures.push(arguments_);
      const signal = arguments_[4]!;
      await new Promise<void>(resolve => {
        signal.addEventListener("abort", () => { cancelled(); resolve(); }, { once: true });
        entered();
      });
      throw Error("fixture disconnect");
    },
  } as unknown as LiveStreamManager;
  const server = new GatewayServer({ ...loadConfig({}), port: 0, apiToken: "fixture", supervisorIngress: true },
    state, new SnapshotStore(directory), streams, {} as CameraProvider, null);
  const client = new AbortController();
  try {
    await server.listen();
    const url = `http://127.0.0.1:${server.port}/api/cameras/dev3/record.mp4`;
    const options = { method: "POST", headers: { authorization: "Bearer fixture", "content-type": "application/json" } };
    assert.equal((await fetch(url, { ...options, headers: {}, body: JSON.stringify({ duration: 3, diagnostic: true }) })).status, 401);
    const forged = { "x-ingress-path": "/api/hassio_ingress/fixture", "x-ems-guided-diagnostics": "1",
      "x-forwarded-for": "172.30.32.2", "content-type": "application/json" };
    const targets = `http://127.0.0.1:${server.port}/api/diagnostics/bundle/targets`;
    assert.equal((await fetch(targets, { headers: forged })).status, 401);
    assert.equal((await fetch(url, { ...options, headers: forged, body: JSON.stringify({ duration: 3, diagnostic: true }) })).status, 401);
    assert.equal((await fetch(url, { ...options, body: JSON.stringify({ duration: 30, diagnostic: true }) })).status, 400);
    assert.equal(captures.length, 0);
    const pending = fetch(url, { ...options, body: JSON.stringify({ duration: 3, diagnostic: true }), signal: client.signal });
    void pending.catch(() => undefined);
    await opened;
    assert.deepEqual(captures[0]?.slice(0, 4), ["dev3", 3, 20_000, true]);
    assert.equal(captures[0]?.[5]?.maximumRecordingBytes, 8_000_000);
    client.abort();
    await assert.rejects(pending);
    await closed;
  } finally {
    client.abort();
    await server.close();
    await rm(directory, { recursive: true, force: true });
  }
});


test("a failed guided preview exports only the local startup boundary of its exclusive attempt", async () => {
  const directory = await mkdtemp(join(tmpdir(), "ems-guided-boundary-"));
  const state = new GatewayState();
  state.registerCamera({ serial: "dev5", name: "Fixture", model: "T8210", stationSerial: "base",
    streamSupported: true, doorbellSupported: false });
  let active = false;
  let accepted = true;
  const streams = {
    async recordClip(...parameters: Parameters<LiveStreamManager["recordClip"]>) {
      const observe = parameters[5]?.onPrivateTrial;
      if (accepted) {
        observe?.(true);
        active = true;
        createLogger("provider").warn("camera_stream_start_failed", "Synthetic failure");
        active = false;
        observe?.(false);
      }
      throw Error("Synthetic failure");
    },
  } as unknown as LiveStreamManager;
  const provider = {
    streamDiagnostic(serial: string) {
      assert.equal(serial, "dev5");
      return active ? { startupBoundary: "start-acknowledged-no-video", stationWaitTimedOut: true,
        privateField: "private-fixture-value" } : null;
    },
  } as unknown as CameraProvider;
  const server = new GatewayServer({ ...loadConfig({}), port: 0, apiToken: "fixture" },
    state, new SnapshotStore(directory), streams, provider, null);
  try {
    await server.listen();
    const url = `http://127.0.0.1:${server.port}/api/cameras/dev5/record.mp4`;
    const request = { method: "POST", headers: { authorization: "Bearer fixture", "content-type": "application/json" },
      body: JSON.stringify({ duration: 3, diagnostic: true }) };
    const observed = await fetch(url, request);
    assert.equal(observed.status, 409);
    assert.equal(observed.headers.get("X-EMS-Startup-Boundary"), "station-wait-timeout");
    assert.deepEqual(await observed.json(), { stage: "preview_unavailable" });
    accepted = false;
    const refused = await fetch(url, request);
    assert.equal(refused.status, 409);
    assert.equal(refused.headers.has("X-EMS-Startup-Boundary"), false);
  } finally {
    await server.close();
    await rm(directory, { recursive: true, force: true });
  }
});
