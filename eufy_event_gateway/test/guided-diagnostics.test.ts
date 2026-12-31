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
  const api = async () => ({ json: async () => ({ model: "T8171", firmware: "1.2.3", topology: "attached",
    parentModel: "T8030", parentFirmware: "3.4.5", views, extra: "unknown content" }) });
  const readPreview = async (selection: string, signal: AbortSignal, guided: boolean) => {
    assert.equal(selection, "dev2");
    assert.equal(signal.aborted, false);
    assert.equal(guided, true);
    calls++;
    return new Blob(["fixture-content"], { type: "video/mp4" });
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
  assert.deepEqual(finding, { check: "live_picture", evidence: "live_preview", observation: "unknown", outcome: "inconclusive" });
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
    assert.deepEqual(captures[0]?.[5], { maximumRecordingBytes: 8_000_000 });
    client.abort();
    await assert.rejects(pending);
    await closed;
  } finally {
    client.abort();
    await server.close();
    await rm(directory, { recursive: true, force: true });
  }
});
