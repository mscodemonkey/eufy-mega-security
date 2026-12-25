/**
 * Tests the provider's pure Mega-to-domain transformations.
 *
 * The cases cover inventory field aliases, safe diagnostics and push logs,
 * and conservative person-name rules without starting a real account or push
 * receiver.
 */
import assert from "node:assert/strict";
import test from "node:test";

import { GatewayState } from "../src/domain/gateway-state.js";

import {
  cameraDetectionKind,
  cameraEnableRawValue,
  confirmStationWrite,
  doorbellPushKind,
  dskKeyNeedsRefresh,
  inventoryDiagnostics,
  inventoryMotionOutcome,
  mergeInventoryMetadata,
  publishHomeBaseChildSensorObservation,
  resolveHomeBaseContactObservation,
  inventoryLogSummaries,
  homeBaseStorageLogSummary,
  homeBaseReadLogSummary,
  supportsCameraEnablement,
  supportsMotionDetectionControlRoute,
  supportsStandaloneMotionDetection,
  supportsAttachedT8171MotionDetection,
  supportsStandaloneNightVision,
  supportsStandaloneAudioRecording,
  supportsStandaloneStreamingQuality,
  supportsStandalonePanControl,
  supportsStandaloneC31Presets,
  supportsSoloCamPresetControl,
  supportsSoloCamStoredRecordings,
  supportsStandaloneAiTracking,
  genericSecurityDetectionKinds,
  initialHomeBaseState,
  isDiscoveredHomeBase,
  isInventoryStation,
  isDoorbellDevice,
  isPpcsStreamSupported,
  isSupportedMegaCamera,
  nightVisionModes,
  parseMegaInventory,
  personNameFromPush,
  ppcsStreamLogSummary,
  ppcsStreamRoute,
  privacyParameterLogSummary,
  refreshInventoryStationState,
  mergeHomeBaseState,
  safePushLogSummary,
  safeInventoryReads,
  stationConnectedAfterRefreshFailure,
  supportsHomeBaseGuardMode,
  supportsCameraSiren,
  supportsCameraLiveAudio,
  type MegaInventoryDevice,
  supportsPrivacyParameterProbe,
  supportsPresetPositions,
  supportsStandaloneGuardMode,
  supportsTimedCameraLight,
  cameraLightControlProtocol,
} from "../src/provider/eufy-provider.js";
import { HomeBaseCommandAcknowledgementTimeoutError, type HomeBasePpcsState } from "../src/stream/homebase-ppcs.js";

const event = (overrides: Partial<Parameters<typeof personNameFromPush>[0]>): Parameters<typeof personNameFromPush>[0] => ({
  eventType: null,
  personName: null,
  content: null,
  ...overrides,
});

test("retains only the device's own reported firmware and hardware metadata", () => {
  const devices = parseMegaInventory({ devices: [
    { device_sn: "camera", device_model: "T8142", main_sw_version: "4.1.0", main_hw_version: "P1" },
    { device_sn: "older", parent_sn: "station", main_sw_version: 42, main_hw_version: {} },
    { device_sn: "station", main_sw_version: "9.0.0", main_hw_version: "S1" },
  ] });
  assert.equal(devices[0]?.firmware, "4.1.0");
  assert.equal(devices[0]?.hardwareVersion, "P1");
  assert.equal(devices[1]?.firmware, null);
  assert.equal(devices[1]?.hardwareVersion, null);
});

test("keeps either representation of the T8420X storage association out of live routing", () => {
  for (const stationType of [18, "18"]) {
    const station = "synthetic-station-a";
    const camera = "synthetic-camera-a";
    const devices = parseMegaInventory({ devices: [
      { device_sn: camera, device_model: "T8420X", device_type: 3, parent_sn: camera,
        device_channel: 0, params: [{ param_type: 40008, param_value: station }] },
      { device_sn: station, device_model: "T8030", device_type: stationType },
    ] });
    const row = devices.find(device => device.serial === camera)!;
    assert.equal(row.parentSerial, station);
    assert.equal(row.parentFromStorageAssociation, true);
    assert.equal(row.channel, 0);
    assert.equal(ppcsStreamRoute(row, new Map(devices.map(device => [device.serial, device]))), null);
  }
});

test("an explicit station_sn wins over a self parent_sn and a conflicting param 40008", () => {
  const devices = parseMegaInventory({ devices: [
    { device_sn: "synthetic-camera-b", device_model: "T8420X", device_type: 3,
      parent_sn: "synthetic-camera-b", station_sn: "synthetic-station-b",
      params: [{ param_type: 40008, param_value: "synthetic-station-c" }] },
  ] });
  assert.equal(devices[0]?.parentSerial, "synthetic-station-b");
  assert.equal(devices[0]?.parentFromStorageAssociation, undefined);
});

test("T8420X does not open a HomeBase channel claimed by another camera", () => {
  const devices = parseMegaInventory({ devices: [
    { device_sn: "floodlight", device_model: "T8420X", device_type: 3, parent_sn: "base",
      category: "eufy_security", device_channel: 0 },
    { device_sn: "base", device_model: "T8030", device_type: 18,
      category: "eufy_security", p2p_did: "synthetic-id", p2p_conn: "synthetic-peer" },
    { device_sn: "sibling", device_model: "T8171", device_type: 88, parent_sn: "base",
      category: "eufy_security", device_channel: 0 },
  ] });
  const [floodlight, base, sibling] = devices as [MegaInventoryDevice, MegaInventoryDevice, MegaInventoryDevice];
  const keys = new Set(["base"]);
  const bySerial = new Map(devices.map(row => [row.serial, row]));
  assert.equal(floodlight.parentSerial, "base");
  assert.equal(ppcsStreamRoute(floodlight, bySerial), null);
  assert.equal(isPpcsStreamSupported(floodlight, bySerial, keys), false);
  assert.equal(ppcsStreamRoute(sibling, bySerial)?.peer, base);

  const unsupportedSibling = { ...sibling, model: "T8203", deviceType: 93 };
  assert.equal(isSupportedMegaCamera(unsupportedSibling), false);
  bySerial.set(sibling.serial, unsupportedSibling);
  assert.equal(isPpcsStreamSupported(floodlight, bySerial, keys), false);

  bySerial.set(sibling.serial, { ...unsupportedSibling, channel: 1 });
  assert.equal(isPpcsStreamSupported(floodlight, bySerial, keys), true);

  bySerial.set(sibling.serial, { ...sibling, parentSerial: "different-base" });
  assert.equal(isPpcsStreamSupported(floodlight, bySerial, keys), true);
});

test("a T8420X with a self binding and no storage association still uses its own live peer", () => {
  const [floodlight] = parseMegaInventory({ devices: [
    { device_sn: "floodlight", device_model: "T8420X", device_type: 3, parent_sn: "floodlight",
      category: "eufy_security", device_channel: 0, p2p_did: "synthetic-id", p2p_conn: "synthetic-peer" },
  ] });
  const devices = new Map([[floodlight!.serial, floodlight!]]);
  assert.equal(ppcsStreamRoute(floodlight!, devices)?.peer, floodlight);
  assert.equal(isPpcsStreamSupported(floodlight!, devices, new Set([floodlight!.serial])), true);
});

test("param 40008 never overrides an explicit non-self parent", () => {
  const devices = parseMegaInventory({ devices: [
    { device_sn: "camera", device_model: "T8420X", device_type: 3, parent_sn: "explicit-station",
      params: [{ param_type: 40008, param_value: "other-station" }] },
  ] });
  assert.equal(devices[0]?.parentSerial, "explicit-station");
});

test("param 40008 is ignored when its value is the camera's own serial", () => {
  const devices = parseMegaInventory({ devices: [
    { device_sn: "camera", device_model: "T8420X", device_type: 3, parent_sn: "camera",
      params: [{ param_type: 40008, param_value: "camera" }] },
  ] });
  assert.equal(devices[0]?.parentSerial, "camera");
});

test("param 40008 is scoped to T8420X: a standalone S340 keeps its self-parent even when the referenced HomeBase is present", () => {
  const s340 = "synthetic-s340-camera";
  const station = "synthetic-s340-station";
  const devices = parseMegaInventory({ devices: [
    { device_sn: s340, device_model: "T8170", device_type: 48, parent_sn: s340,
      device_channel: 3, params: [{ param_type: 40008, param_value: station }] },
    { device_sn: station, device_model: "T8030", device_type: 18 },
  ] });
  const row = devices.find(device => device.serial === s340)!;
  assert.equal(row.parentSerial, s340);
  assert.equal(row.channel, 3);
});

test("param 40008 is ignored when the referenced HomeBase is not in the inventory", () => {
  const camera = "synthetic-camera-missing-hb";
  const devices = parseMegaInventory({ devices: [
    { device_sn: camera, device_model: "T8420X", device_type: 3, parent_sn: camera,
      device_channel: 0, params: [{ param_type: 40008, param_value: "synthetic-station-missing" }] },
  ] });
  const row = devices.find(device => device.serial === camera)!;
  assert.equal(row.parentSerial, camera);
});

test("param 40008 is ignored when the referenced station is not a HomeBase 3", () => {
  const camera = "synthetic-camera-wrong-hb";
  const station = "synthetic-station-wrong";
  const devices = parseMegaInventory({ devices: [
    { device_sn: camera, device_model: "T8420X", device_type: 3, parent_sn: camera,
      device_channel: 0, params: [{ param_type: 40008, param_value: station }] },
    { device_sn: station, device_model: "T9030", device_type: 99 },
  ] });
  const row = devices.find(device => device.serial === camera)!;
  assert.equal(row.parentSerial, camera);
});

test("keeps an established station connected through three isolated refresh failures", () => {
  assert.equal(stationConnectedAfterRefreshFailure(true, 1), true);
  assert.equal(stationConnectedAfterRefreshFailure(true, 2), true);
  assert.equal(stationConnectedAfterRefreshFailure(true, 3), true);
  assert.equal(stationConnectedAfterRefreshFailure(true, 4), false);
});

test("does not invent a station connection during failed startup reads", () => {
  assert.equal(stationConnectedAfterRefreshFailure(false, 1), false);
  assert.equal(stationConnectedAfterRefreshFailure(false, 2), false);
});

test("secondary firmware and update flags stay camera-owned and preserve unknown status", () => {
  for (const [raw, expected] of [[true, true], [1, true], ["1", true], [false, false], [0, false], ["0", false],
    [undefined, null], [null, null], ["false", null], [2, null], [{}, null]] as const) {
    const devices = parseMegaInventory({ devices: [
      { device_sn: "camera", parent_sn: "station", sec_sw_version: "1.2.3", needUpdate: raw },
      { device_sn: "station", sec_sw_version: "9.9.9", needUpdate: true },
      { device_sn: "old", parent_sn: "station", sec_sw_version: {}, needUpdate: null },
    ] });
    assert.equal(devices[0]?.firmwareSubVersion, "1.2.3");
    assert.equal(devices[0]?.firmwareUpdateAvailable, expected);
    assert.equal(devices[2]?.firmwareSubVersion, null);
    assert.equal(devices[2]?.firmwareUpdateAvailable, null);
  }
});

test("tracking reads require exact tested model types and an enable bit", () => {
  const params = [{ param_type: 6016, param_value: "1" }];
  assert.equal(safeInventoryReads(params, 88, "T8171").aiTrackingEnabled, true);
  assert.equal(safeInventoryReads([{ param_type: 6016, param_value: "0" }], 88, "T8171").aiTrackingEnabled, false);
  assert.equal(safeInventoryReads(params, 88, "T817L").aiTrackingEnabled, undefined);
  assert.equal(safeInventoryReads(params, 87, "T8171").aiTrackingEnabled, undefined);
  assert.equal(safeInventoryReads(params, 10_031, "T817L").aiTrackingEnabled, true);
  assert.equal(safeInventoryReads([{ param_type: 6016, param_value: "0" }], 10_031, "T817L").aiTrackingEnabled, false);
  assert.equal(safeInventoryReads(params, 10_031, "T817L121").aiTrackingEnabled, undefined);
  assert.equal(safeInventoryReads(params, 10_032, "T817L").aiTrackingEnabled, undefined);
  assert.equal(safeInventoryReads([{ param_type: 6016, param_value: "2" }], 10_031, "T817L").aiTrackingEnabled, undefined);
  assert.equal(safeInventoryReads([], 10_031, "T817L").aiTrackingEnabled, undefined);
  assert.equal(safeInventoryReads([{ param_type: 6016, param_value: "2" }], 88, "T8171").aiTrackingEnabled, undefined);
});

test("inventory refresh updates firmware metadata without replacing live routing", () => {
  const existing = parseMegaInventory({ devices: [{ device_sn: "camera", parent_sn: "station",
    device_channel: 3, p2p_did: "existing-route", main_sw_version: "1.0", needUpdate: true }] })[0]!;
  const fresh = parseMegaInventory({ devices: [{ device_sn: "camera", main_sw_version: "2.0",
    sec_sw_version: "2.1", main_hw_version: "P2", needUpdate: false }] })[0]!;
  const merged = mergeInventoryMetadata(existing, fresh);
  assert.equal(merged.firmware, "2.0");
  assert.equal(merged.firmwareSubVersion, "2.1");
  assert.equal(merged.hardwareVersion, "P2");
  assert.equal(merged.firmwareUpdateAvailable, false);
  assert.equal(merged.parentSerial, "station");
  assert.equal(merged.p2pDid, "existing-route");
  assert.equal(merged.channel, 3);
  const empty = parseMegaInventory({ devices: [{ device_sn: "camera" }] })[0]!;
  assert.equal(mergeInventoryMetadata(merged, empty).firmwareUpdateAvailable, null);
});

test("HomeBase child observations publish contact and late telemetry without resetting motion", () => {
  const state = new GatewayState();
  const events = { sensor: (sensor: Parameters<GatewayState["registerSensor"]>[0]) => state.registerSensor(sensor) };
  const read = (params: unknown[], deviceType = 126) => parseMegaInventory({ devices: [{
    device_sn: "sensor", parent_sn: "station", device_channel: 3,
    device_model: deviceType === 126 ? "T90E0" : "T8910", device_type: deviceType, params,
  }] })[0]!;
  publishHomeBaseChildSensorObservation(read([{ param_type: 1550, param_value: "0" }]), events);
  assert.equal(state.listSensors()[0]?.contactOpen, false);
  publishHomeBaseChildSensorObservation(read([
    { param_type: 1550, param_value: "1" }, { param_type: 1141, param_value: "-58" },
    { param_type: 1101, param_value: "74" },
  ]), events);
  assert.equal(state.listSensors()[0]?.contactOpen, true);
  assert.equal(state.listSensors()[0]?.rssi, -58);
  assert.equal(state.listSensors()[0]?.batteryLevel, 74);
  assert.ok(state.listSensors()[0]?.capabilities.includes("rssi"));
  publishHomeBaseChildSensorObservation(read([{ param_type: 1550, param_value: "unknown" }]), events);
  assert.equal(state.listSensors()[0]?.contactOpen, null);
  publishHomeBaseChildSensorObservation(read([], 10), events);
  state.recordSensorMotion("sensor", true);
  publishHomeBaseChildSensorObservation(read([{ param_type: 1141, param_value: "-61" }], 10), events);
  assert.equal(state.listSensors()[0]?.motionDetected, true);
  assert.equal(state.listSensors()[0]?.rssi, -61);
  state.close();
});

test("HomeBase child publication never creates an unsupported sensor or infers empty contact state", () => {
  const published: unknown[] = [];
  const events = { sensor: (sensor: unknown) => published.push(sensor) };
  for (const row of [
    { device_sn: "unknown", device_type: 999, params: [{ param_type: 1550, param_value: "1" }] },
    { device_sn: "empty", device_type: 126, params: [] },
    { device_sn: "camera", device_type: 31, params: [{ param_type: 1550, param_value: "0" }] },
  ]) publishHomeBaseChildSensorObservation(parseMegaInventory({ devices: [row] })[0]!, events);
  assert.deepEqual(published, []);
});

test("passive HomeBase contact updates match station and channel without inventing a device", () => {
  const devices = parseMegaInventory({ devices: [
    { device_sn: "sensor", parent_sn: "station", device_channel: 3, device_type: 126,
      device_model: "T90E0", params: [{ param_type: 1101, param_value: "74" }] },
    { device_sn: "other", parent_sn: "other-station", device_channel: 3, device_type: 2 },
    { device_sn: "camera", parent_sn: "station", device_channel: 4, device_type: 31 },
  ] });
  const observed = resolveHomeBaseContactObservation(devices, "station", { channel: 3, open: false });
  assert.equal(observed?.serial, "sensor");
  assert.equal(observed?.reads.contactOpen, false);
  assert.equal(observed?.reads.batteryLevel, 74);
  assert.ok(observed?.paramTypes.includes(1550));
  assert.equal(devices[0]?.reads.contactOpen, undefined);
  assert.equal(resolveHomeBaseContactObservation(devices, "missing", { channel: 3, open: true }), null);
  assert.equal(resolveHomeBaseContactObservation(devices, "station", { channel: 4, open: true }), null);
  assert.equal(resolveHomeBaseContactObservation([...devices, { ...devices[0]!, serial: "duplicate" }],
    "station", { channel: 3, open: true }), null);
});

test("ringtone and sound reads are strictly gated to evidenced device families", () => {
  const params = [
    { param_type: 1708, param_value: "80" },
    { param_type: 6044, param_value: "3" },
    { param_type: 6046, param_value: "2" },
  ];
  assert.equal(safeInventoryReads(params, 94, "T8214").ringtoneVolume, 80);
  assert.equal(safeInventoryReads(params, 5, "T8210").ringtoneVolume, undefined);
  assert.equal(safeInventoryReads(params, 31, "T8410").soundDetectionSensitivity, 3);
  assert.equal(safeInventoryReads(params, 31, "T8410").soundDetectionType, 2);
  assert.equal(safeInventoryReads(params, 31, "T8416").soundDetectionType, undefined);
  for (const invalid of [true, null, "", 2, 4, 6, {}, []]) {
    assert.equal(safeInventoryReads([{ param_type: 6044, param_value: invalid }], 31, "T8410").soundDetectionSensitivity, undefined);
  }
});

test("recording quality follows the selected mode instead of guessing the first entry", () => {
  const read = (value: unknown, model = "T8170") => safeInventoryReads([
    { param_type: 1020, param_value: "0" }, { param_type: 2731, param_value: value },
  ], 48, model);
  const config = { cur_mode: 1, mode_0: { quality: 1 }, mode_1: { quality: 3 } };
  assert.equal(read(JSON.stringify(config)).recordingQualityTier, 3);
  assert.equal(read(config).recordingQualityTier, 3);
  assert.equal(read(config).streamingQualityTier, undefined);
  assert.equal(read(config, "T8171").recordingQualityTier, undefined);
  for (const invalid of ["broken", "x".repeat(4097), 3, {}, { mode_0: { quality: 3 } },
    { cur_mode: false, mode_0: { quality: 3 } }, { cur_mode: 1, mode_0: { quality: 3 } },
    { cur_mode: 0, mode_0: { quality: true } }, { cur_mode: 0, mode_0: { quality: 0 } },
    { cur_mode: 0, mode_0: { quality: 4 } }]) {
    assert.equal(read(invalid).recordingQualityTier, undefined);
  }
});

test("SoloCam E30 recording quality decodes bounded canonical base64 JSON for its exact model", () => {
  const read = (value: unknown, type = 88, model = "T8171") => safeInventoryReads([
    { param_type: 2731, param_value: value },
  ], type, model).recordingQualityTier;
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64");
  for (const quality of [1, 2, 3]) {
    const encoded = encode({ cur_mode: 0, mode_0: { quality }, mode_1: { quality: 3 } });
    assert.equal(read(encoded), quality);
    assert.equal(read(encoded, 88, "T8170"), undefined);
    assert.equal(read(encoded, 48), undefined);
    assert.equal(read(`${encoded}\n`), undefined);
  }
  for (const invalid of ["!!!!", "A===", "e30", "A".repeat(4097), encode([]),
    encode({ mode_0: { quality: 3 } }), encode({ cur_mode: "0", mode_0: { quality: 3 } }),
    encode({ cur_mode: 1, mode_0: { quality: 3 } }),
    encode({ cur_mode: 0, mode_0: { quality: 0 } }),
    encode({ cur_mode: 0, mode_0: { quality: 4 } })]) {
    assert.equal(read(invalid), undefined);
  }
});

test("solar reads keep a unitless intensity and reject malformed or wrong-family values", () => {
  const read = (intensity: unknown, connected: unknown, model = "T8170") => safeInventoryReads([
    { param_type: 1309, param_value: intensity }, { param_type: 6482, param_value: connected },
  ], 48, model);
  assert.equal(read(0, 0).solarIntensity, 0);
  assert.equal(read(0, 0).solarConnected24h, false);
  assert.equal(read("125.5", "1").solarIntensity, 125.5);
  assert.equal(read("125.5", "1").solarConnected24h, true);
  assert.equal(read(1, 1, "T8410").solarIntensity, undefined);
  for (const value of [true, "", null, {}, [], -1, Infinity, NaN]) {
    assert.equal(read(value, value).solarIntensity, undefined);
    assert.equal(read(value, value).solarConnected24h, undefined);
  }
});

test("configuration reads stay model-limited and do not assert physical output", () => {
  const params = [
    { param_type: 6020, param_value: "3" }, { param_type: 1214, param_value: "0" },
    { param_type: 1015, param_value: "0" }, { param_type: 1403, param_value: "1" },
    { param_type: 1276, param_value: "7" }, { param_type: 1020, param_value: "2" },
  ];
  assert.equal(safeInventoryReads(params, 88, "T8171").notificationStyle, 3);
  assert.equal(safeInventoryReads(params, 88, "T8171").streamingQualityTier, 2);
  assert.equal(safeInventoryReads(params, 47, "T8425121").watermarkMode, 0);
  assert.equal(safeInventoryReads(params, 47, "T8425").antiTheftDetectionEnabled, false);
  assert.equal(safeInventoryReads(params, 48, "T8170").spotlightEnabled, true);
  assert.equal(safeInventoryReads(params, 48, "T8170").motionSensitivityRaw, 7);
  assert.equal(safeInventoryReads(params, 88, "T8171").watermarkMode, undefined);
  assert.equal(safeInventoryReads(params, 48, "T8170").notificationStyle, undefined);
  assert.equal(safeInventoryReads(params, 47, "T8426").antiTheftDetectionEnabled, undefined);
  for (const invalid of [true, null, "", {}, [], -1, 8]) {
    const invalidParams = params.map((param) => ({ ...param, param_value: invalid }));
    for (const [type, model] of [[88, "T8171"], [47, "T8425"], [48, "T8170"]] as const) {
      const reads = safeInventoryReads(invalidParams, type, model);
      assert.equal(reads.notificationStyle, undefined);
      assert.equal(reads.watermarkMode, undefined);
      assert.equal(reads.antiTheftDetectionEnabled, undefined);
      assert.equal(reads.spotlightEnabled, undefined);
      assert.equal(reads.motionSensitivityRaw, undefined);
    }
  }
});

const stationState = (alarmVolume: number | null): HomeBasePpcsState => ({
  firmware: null,
  guardMode: null,
  effectiveMode: null,
  alarmVolume,
  alarmVolumeObservation: alarmVolume === null ? "missing" : "valid",
  promptVolume: null,
  alarmTone: null,
  storage: null,
  storageDiagnostic: null,
  childParams: [],
});

test("formats bounded HomeBase HDD diagnostics without raw text", () => {
  assert.equal(
    homeBaseStorageLogSummary("T8030", {
      present: true,
      numericFields: ["disk_size:480000", "disk_used:90620"],
      booleanFields: ["mounted:true"],
      textFieldLengths: ["disk_path:21"],
      structuredFields: ["partitions:array"],
    }, { status: "normal", totalBytes: 447_130_000_000, freeBytes: 356_510_000_000 }),
    "HomeBase storage observed: model=T8030 hdd_present=true calculated_total_bytes=447130000000 calculated_free_bytes=356510000000 hdd_numeric=disk_size:480000,disk_used:90620 hdd_boolean=mounted:true hdd_text_lengths=disk_path:21 hdd_structured=partitions:array",
  );
});

test("formats bounded HomeBase 2 SD diagnostics with raw numeric fields only", () => {
  assert.equal(
    homeBaseStorageLogSummary("T8010", {
      present: true,
      numericFields: ["result:26", "total_mebibytes:14677", "free_mebibytes:7114"],
      booleanFields: [],
      textFieldLengths: [],
      structuredFields: [],
    }, { status: "unknown_26", totalBytes: 15_390_785_536, freeBytes: 7_459_536_896 }, "sd"),
    "HomeBase storage observed: model=T8010 sd_present=true calculated_total_bytes=15390785536 calculated_free_bytes=7459536896 sd_numeric=result:26,total_mebibytes:14677,free_mebibytes:7114 sd_boolean=none sd_text_lengths=none sd_structured=none",
  );
});

test("exposes motion writes only through the proven HomeBase-attached key exchange", () => {
  assert.equal(supportsMotionDetectionControlRoute({ homeBaseAttached: true }), true);
  assert.equal(supportsMotionDetectionControlRoute({ homeBaseAttached: false }), false);
  assert.equal(supportsMotionDetectionControlRoute(null), false);
});

test("refreshes expiring DSK material without replacing non-expiring keys", () => {
  const now = 1_700_000_000_000;
  assert.equal(dskKeyNeedsRefresh(undefined, now), true);
  assert.equal(dskKeyNeedsRefresh({ expiresAt: null }, now), false);
  assert.equal(dskKeyNeedsRefresh({ expiresAt: now + 60_000 }, now), true);
  assert.equal(dskKeyNeedsRefresh({ expiresAt: now + 60_001 }, now), false);
});

test("limits timed JSON light control to verified light profiles", () => {
  assert.equal(supportsTimedCameraLight({ deviceType: 10005 }), true);
  assert.equal(supportsTimedCameraLight({ deviceType: 151 }), true);
  assert.equal(supportsTimedCameraLight({ deviceType: 47 }), false);
  assert.equal(supportsTimedCameraLight({ deviceType: 61 }), false);
  assert.equal(supportsTimedCameraLight({ deviceType: 10031 }), false);
  assert.equal(supportsTimedCameraLight({ deviceType: null }), false);
});

test("selects the source-backed direct light protocol by camera family", () => {
  assert.equal(cameraLightControlProtocol({ deviceType: 45 }), "int-string");
  assert.equal(cameraLightControlProtocol({ deviceType: 47 }), null);
  assert.equal(cameraLightControlProtocol({ deviceType: 61 }), null);
  assert.equal(cameraLightControlProtocol({ deviceType: 151 }), "timed-json");
  assert.equal(cameraLightControlProtocol({ deviceType: 10005 }), "timed-json");
  assert.equal(cameraLightControlProtocol({ deviceType: 10031 }), null);
  assert.equal(cameraLightControlProtocol({ deviceType: 10031, model: "T817L" }), "c31-json");
  assert.equal(cameraLightControlProtocol({ deviceType: 10031, model: "T817L121" }), null);
  assert.equal(cameraLightControlProtocol({ deviceType: 88, model: "T817L" }), null);
  assert.equal(cameraLightControlProtocol({ deviceType: null }), null);
});

test("limits camera sirens by route and device evidence", () => {
  assert.equal(supportsCameraSiren({ paramTypes: [] }, { homeBaseAttached: false }), false);
  assert.equal(supportsCameraSiren({ paramTypes: [1015] }, { homeBaseAttached: true }), true);
  assert.equal(supportsCameraSiren({ paramTypes: [] }, { homeBaseAttached: true }), false);
  assert.equal(supportsCameraSiren({ paramTypes: [1015] }, { homeBaseAttached: false }), false);
  assert.equal(supportsCameraSiren({ paramTypes: [1015] }, null), false);
  const device = { serial: "fixture-camera", model: "T817L", deviceType: 10031, channel: 0, adminUserId: "fixture-admin", paramTypes: [] };
  const peer = { serial: device.serial } as MegaInventoryDevice;
  const direct = { homeBaseAttached: false, peer };
  assert.equal(supportsCameraSiren(device, direct), true);
  for (const changed of [{ model: "T817L121" }, { model: "T8171" }, { deviceType: 88 }, { channel: 1 }, { adminUserId: null }]) {
    assert.equal(supportsCameraSiren({ ...device, ...changed }, direct), false);
  }
  const t8425 = { serial: "fixture-camera", model: "T8425", deviceType: 47, channel: 0, adminUserId: "fixture-admin", paramTypes: [] };
  assert.equal(supportsCameraSiren(t8425, { homeBaseAttached: false, peer: { serial: t8425.serial } as MegaInventoryDevice }), true);
  assert.equal(supportsCameraSiren(device, { ...direct, peer: { ...peer, serial: "other-camera" } }), false);
  assert.equal(supportsCameraSiren(device, { homeBaseAttached: false }), false);
});

test("live audio retains E30 routes and isolates the exact standalone C31", () => {
  const device = { serial: "fixture-camera", model: "T817L", deviceType: 10031, channel: 0, adminUserId: "fixture-admin" };
  const peer = { serial: device.serial, model: "T817L" } as MegaInventoryDevice;
  const direct = { homeBaseAttached: false, peer };
  assert.equal(supportsCameraLiveAudio(device, direct, true), true);
  assert.equal(supportsCameraLiveAudio(device, direct, false), false);
  assert.equal(supportsCameraLiveAudio(device, null, true), false);
  for (const changed of [{ model: "T817L121" }, { deviceType: 88 }, { channel: 1 }, { channel: null }, { adminUserId: null }]) {
    assert.equal(supportsCameraLiveAudio({ ...device, ...changed }, direct, true), false);
  }
  assert.equal(supportsCameraLiveAudio(device, { ...direct, peer: { ...peer, serial: "foreign-camera" } }, true), false);
  const attached = { homeBaseAttached: true, peer: { ...peer, serial: "fixture-base", model: "T8030" } };
  assert.equal(supportsCameraLiveAudio(device, attached, true), false);
  const e30 = { ...device, model: "T8171", deviceType: 88 };
  assert.equal(supportsCameraLiveAudio(e30, direct, true), true);
  assert.equal(supportsCameraLiveAudio({ ...e30, channel: 1 }, attached, true), true);
  assert.equal(supportsCameraLiveAudio(e30, { ...attached, peer: { ...attached.peer, model: "T8010" } }, true), false);
});

test("T8210 audio requires the exact type and a ready owned HB3 child route", () => {
  const device = { serial: "fixture-doorbell", model: "T8210", deviceType: 7, channel: 2, adminUserId: "fixture-admin" };
  const peer = { serial: "fixture-station", model: "T8030" } as MegaInventoryDevice;
  const route = { homeBaseAttached: true, peer };
  assert.equal(supportsCameraLiveAudio(device, route, true), true);
  assert.equal(supportsCameraLiveAudio(device, route, false), false);
  assert.equal(supportsCameraLiveAudio(device, null, true), false);
  for (const changed of [{ model: "T8210X" }, { deviceType: 94 }, { deviceType: null }, { channel: -1 }, { channel: 1.5 }, { channel: null }, { adminUserId: null }]) {
    assert.equal(supportsCameraLiveAudio({ ...device, ...changed }, route, true), false);
  }
  assert.equal(supportsCameraLiveAudio(device, { ...route, homeBaseAttached: false }, true), false);
  assert.equal(supportsCameraLiveAudio(device, { ...route, peer: { ...peer, model: "T8010" } }, true), false);
});

test("T8113-Z retains HB2/HB3 audio and plain T8113 requires its tested HB2 route", () => {
  const device = { serial: "fixture-doorbell", model: "T8113-Z", deviceType: 8, channel: 2, adminUserId: "fixture-admin" };
  const peer = { serial: "fixture-station", model: "T8030" } as MegaInventoryDevice;
  const route = { homeBaseAttached: true, peer };
  assert.equal(supportsCameraLiveAudio(device, route, true), true);
  assert.equal(supportsCameraLiveAudio(device, { ...route, peer: { ...peer, model: "T8010" } }, true), true);
  assert.equal(supportsCameraLiveAudio(device, route, false), false);
  assert.equal(supportsCameraLiveAudio(device, null, true), false);
  assert.equal(supportsCameraLiveAudio({ ...device, model: "T8113" }, route, true), false);
  assert.equal(supportsCameraLiveAudio({ ...device, model: "T8113" }, { ...route, peer: { ...peer, model: "T8010", deviceType: 0 } }, true), true);
  for (const deviceType of [null, 18]) {
    assert.equal(supportsCameraLiveAudio({ ...device, model: "T8113" }, { ...route, peer: { ...peer, model: "T8010", deviceType } }, true), false);
  }
  for (const changed of [{ model: "T8113-ZX" }, { model: "T8113-V" }, { model: "T8113-Z", deviceType: 7 }, { model: "T8113", deviceType: 94 }, { deviceType: 7 }, { deviceType: 94 }, { deviceType: null }, { channel: -1 }, { channel: 1.5 }, { channel: null }, { adminUserId: null }]) {
    assert.equal(supportsCameraLiveAudio({ ...device, ...changed }, route, true), false);
  }
  assert.equal(supportsCameraLiveAudio(device, { ...route, homeBaseAttached: false }, true), false);
  assert.equal(supportsCameraLiveAudio(device, { ...route, peer: { ...peer, model: "T8020" } }, true), false);
});

test("S220 audio requires exact type 63 on its own ready direct channel", () => {
  const device = { serial: "fixture-s220", model: "T8134", deviceType: 63, channel: 0, adminUserId: "fixture-admin" };
  const peer = { serial: device.serial, model: "T8134" } as MegaInventoryDevice;
  const route = { homeBaseAttached: false, peer };
  assert.equal(supportsCameraLiveAudio(device, route, true), true);
  assert.equal(supportsCameraLiveAudio(device, route, false), false);
  assert.equal(supportsCameraLiveAudio(device, null, true), false);
  for (const changed of [{ model: "T8134X" }, { deviceType: 14 }, { deviceType: null }, { channel: 1 }, { channel: null }, { adminUserId: null }]) {
    assert.equal(supportsCameraLiveAudio({ ...device, ...changed }, route, true), false);
  }
  assert.equal(supportsCameraLiveAudio(device, { ...route, homeBaseAttached: true }, true), false);
  assert.equal(supportsCameraLiveAudio(device, { ...route, peer: { ...peer, serial: "foreign-peer" } }, true), false);
});

test("T8417 audio requires exact type 105 on its own ready direct channel", () => {
  const device = { serial: "fixture-t8417", model: "T8417", deviceType: 105, channel: 0, adminUserId: "fixture-admin" };
  const peer = { serial: device.serial, model: "T8417" } as MegaInventoryDevice;
  const route = { homeBaseAttached: false, peer };
  assert.equal(supportsCameraLiveAudio(device, route, true), true);
  assert.equal(supportsCameraLiveAudio(device, route, false), false);
  assert.equal(supportsCameraLiveAudio(device, null, true), false);
  for (const changed of [{ model: "T8417121" }, { deviceType: 104 }, { deviceType: null }, { channel: 1 }, { channel: null }, { adminUserId: null }]) {
    assert.equal(supportsCameraLiveAudio({ ...device, ...changed }, route, true), false);
  }
  assert.equal(supportsCameraLiveAudio(device, { ...route, homeBaseAttached: true }, true), false);
  assert.equal(supportsCameraLiveAudio(device, { ...route, peer: { ...peer, serial: "foreign-peer" } }, true), false);
  assert.equal(supportsCameraLiveAudio(device, { ...route, peer: { ...peer, model: "T8416" } }, true), false);
});

test("limits privacy parameter diagnostics to T8416 and T8417", () => {
  assert.equal(supportsPrivacyParameterProbe({ deviceType: 104 }), true);
  assert.equal(supportsPrivacyParameterProbe({ deviceType: 105 }), true);
  assert.equal(supportsPrivacyParameterProbe({ deviceType: 10031 }), false);
  assert.equal(supportsPrivacyParameterProbe({ deviceType: null }), false);
});

test("reports raw privacy evidence without assigning physical polarity", () => {
  const base = {
    model: "T8417",
    deviceType: 105,
    channel: 0,
    paramTypes: [6250],
  } as const;
  assert.equal(
    privacyParameterLogSummary({ ...base, reads: { privacy6250Value: 1 } }, 0),
    'model="T8417" channel=0 parameter=6250 value=1 previous=0',
  );
  assert.equal(
    privacyParameterLogSummary({ ...base, reads: {} }),
    'model="T8417" channel=0 parameter=6250 value=invalid previous=missing',
  );
  assert.equal(
    privacyParameterLogSummary({ ...base, paramTypes: [], reads: {} }),
    'model="T8417" channel=0 parameter=6250 value=missing previous=missing',
  );
  assert.equal(
    privacyParameterLogSummary({ ...base, deviceType: 10031, reads: { privacy6250Value: 1 } }),
    null,
  );
});

test("limits stored-position queries to the hardware-proven T817L family", () => {
  assert.equal(supportsPresetPositions({ model: "T817L" }), true);
  assert.equal(supportsPresetPositions({ model: "T817L121" }), true);
  assert.equal(supportsPresetPositions({ model: "T8171" }), false);
  assert.equal(supportsPresetPositions({ model: "T8171", deviceType: 88 }), true);
  assert.equal(supportsPresetPositions({ model: "T8171", deviceType: 10031 }), false);
  assert.equal(supportsPresetPositions({ model: "T8417" }), false);
});

test("accepts matching T8030 readback after an acknowledgement timeout", async () => {
  let writes = 0;
  const result = await confirmStationWrite(
    "alarmVolume",
    18,
    async () => {
      writes += 1;
      throw new HomeBaseCommandAcknowledgementTimeoutError();
    },
    async () => stationState(18),
  );

  assert.equal(writes, 1);
  assert.equal(result.acknowledgementTimedOut, true);
  assert.equal(result.observed.alarmVolume, 18);
});

test("does not hide a rejected command or mismatched timeout readback", async () => {
  await assert.rejects(
    confirmStationWrite(
      "alarmVolume",
      18,
      async () => { throw new Error("HomeBase rejected command (-1)"); },
      async () => stationState(18),
    ),
    /HomeBase rejected command/,
  );
  await assert.rejects(
    confirmStationWrite(
      "alarmVolume",
      18,
      async () => { throw new HomeBaseCommandAcknowledgementTimeoutError(); },
      async () => stationState(17),
    ),
    /acknowledgement timed out and readback did not confirm alarmVolume/,
  );
});

test("uses a structured person name when Eufy supplies one", () => {
  assert.equal(personNameFromPush(event({ eventType: 3111, personName: "Alex" })), "Alex");
});

test("extracts a name from explicit HB3 identity notification text", () => {
  assert.equal(personNameFromPush(event({ eventType: 3111, content: "Alex has been detected." })), "Alex");
  assert.equal(personNameFromPush(event({ eventType: 3111, content: "Test camera: Alex was spotted in the garden" })), "Alex");
});

test("never infers an identity from generic or non-identity notifications", () => {
  assert.equal(personNameFromPush(event({ eventType: 3111, content: "Someone has been spotted" })), null);
  assert.equal(personNameFromPush(event({ eventType: 3111, content: "Stranger was spotted" })), null);
  assert.equal(personNameFromPush(event({ eventType: 3101, content: "Alex has been detected" })), null);
});

test("parses only whitelisted Mega inventory fields and de-duplicates serials", () => {
  const result = parseMegaInventory({ devices: [{
    device_sn: "T8113ABC", device_name: "Test camera", device_model: "T8113-Z", parent_sn: "T8030ABC",
    device_type: 8, device_channel: 3, category: "eufy_security", p2p_did: "ABC-123456-XYZ",
    device_key: "must-not-escape",
    charging_days: "44",
  }, { device_sn: "T8113ABC", device_name: "duplicate" }, { device_name: "missing serial" }] });

  assert.deepEqual(result, [{
    serial: "T8113ABC", name: "Test camera", model: "T8113-Z", parentSerial: "T8030ABC",
    deviceType: 8, category: "eufy_security", channel: 3, p2pDid: "ABC-123456-XYZ",
    adminUserId: null, userName: null, firmware: null, hardwareVersion: null,
    firmwareSubVersion: null, firmwareUpdateAvailable: null, p2pConnection: null, localAddress: null, cipherId: null,
    paramTypes: [], reads: { lastChargingDays: 44 },
  }]);
  assert.equal(JSON.stringify(result).includes("must-not-escape"), false);
});

test("retains only the freshest private HomeBase LAN address", () => {
  const [station] = parseMegaInventory({ devices: [{
    device_sn: "homebase",
    device_model: "T8010",
    local_ip: "203.0.113.5",
    ip_addr: "192.168.1.30",
    params: [
      { param_type: 1176, param_value: "192.168.1.40", update_time: 100 },
      { param_type: 1176, param_value: "192.168.1.50", update_time: 200 },
      { param_type: 1176, param_value: "198.51.100.8", update_time: 300 },
    ],
  }] });
  assert.equal(station?.localAddress, "192.168.1.50");

  const [fallback] = parseMegaInventory({ devices: [{
    device_sn: "fallback",
    device_model: "T8010",
    local_ip: "198.51.100.9",
    ip_addr: "10.0.0.20",
  }] });
  assert.equal(fallback?.localAddress, "10.0.0.20");
});

test("decodes only validated capability-backed inventory values", () => {
  assert.deepEqual(safeInventoryReads([
    { param_type: 1013, param_value: "0" },
    { param_type: 1101, param_value: "82" },
    { param_type: 2111, param_value: "4" },
    { param_type: 1198, param_value: "96" },
    { param_type: 1138, param_value: "24.5" },
    { param_type: 1141, param_value: "-63" },
    { param_type: 1550, param_value: "1" },
    { param_type: 1551, param_value: "1789500000" },
    { param_type: 9999, param_value: "private" },
  ]), {
    autoNightVisionEnabled: false,
    batteryLevel: 82,
    batteryCharging: true,
    batteryHealth: 96,
    batteryTemperature: 24.5,
    contactOpen: true,
    lastSeen: "2026-09-15T19:20:00.000Z",
    rssi: -63,
  });
  assert.deepEqual(safeInventoryReads([
    { param_type: 1101, param_value: "101" },
    { param_type: 1550, param_value: "unknown" },
    { param_type: 1141, param_value: "12" },
  ]), {});
  assert.equal(safeInventoryReads([
    { param_type: 1101, param_value: "50" },
    { param_type: 1101, param_value: "49" },
  ]).batteryLevel, 49);
});

test("accepts only plausible finite RSSI measurements", () => {
  const read = (value: unknown) => safeInventoryReads([{ param_type: 1141, param_value: value }]).rssi;
  assert.equal(read(-150), -150);
  assert.equal(read(-151), undefined);
  assert.equal(read(-1), -1);
  assert.equal(read(0), undefined);
  assert.equal(read(1), undefined);
  assert.equal(read(-0.5), undefined);
  assert.equal(read(Number.NaN), undefined);
  assert.equal(read(Number.POSITIVE_INFINITY), undefined);
  assert.equal(read("-58"), -58);
});

test("reads Wi-Fi and Sub-1G signal as separate values", () => {
  const read = (wifi: unknown) => safeInventoryReads([
    { param_type: 1141, param_value: "-58" }, { param_type: 1142, param_value: wifi },
  ]);
  assert.deepEqual(safeInventoryReads([{ param_type: 1141, param_value: "-58" }]), { rssi: -58 });
  for (const value of ["-150", "-67", "-1"]) assert.deepEqual(read(value), { rssi: -58, wifiRssi: Number(value) });
  for (const value of ["", "unknown", "-67 dBm", null, undefined, {}, Number.NaN, "-151", "0", "1", "67", "-0.5"]) {
    assert.deepEqual(read(value), { rssi: -58 }, `unusable 1142: ${String(value)}`);
  }
});

test("reports camera configuration without treating a missing or invalid setting as false", () => {
  const params = [
    { param_type: 1207, param_value: "0" },
    { param_type: 1045, param_value: "0" },
    { param_type: 1716, param_value: "1" },
    { param_type: 6043, param_value: "1" },
  ];
  assert.deepEqual(safeInventoryReads(params, 9), {
    imageFlipped: false, statusLedEnabled: false, soundDetectionEnabled: true,
  });
  assert.deepEqual(safeInventoryReads(params, 5), {
    imageFlipped: false, statusLedEnabled: true, soundDetectionEnabled: true,
  });
  assert.deepEqual(safeInventoryReads([{ param_type: 1045, param_value: "1" }], 5), {});
  assert.deepEqual(safeInventoryReads([
    { param_type: 1207, param_value: "2" },
    { param_type: 1045, param_value: "unknown" },
    { param_type: 6043, param_value: "-1" },
  ]), {});
});

test("limits doorbell configuration reads to evidenced families and valid composite values", () => {
  const params = [
    { param_type: 1702, param_value: "0" },
    { param_type: 1703, param_value: "1" },
    { param_type: 1704, param_value: "0" },
    { param_type: 1717, param_value: "25" },
    { param_type: 1705, param_value: "8" },
  ];
  const common = { homebaseChimeEnabled: false, mechanicalChimeEnabled: true,
    wideDynamicRangeEnabled: false, chimeVolume: 25 };
  assert.deepEqual(safeInventoryReads(params, 5), {
    ...common, doorbellVideoQuality: 3, highCompressionEncoding: true,
  });
  assert.deepEqual(safeInventoryReads(params, 94), common);
  for (const type of [null, 9, 7, 91, 96, 203]) assert.deepEqual(safeInventoryReads(params, type), {});
  for (const raw of ["", "4", "9", "-1", "1.5", "unknown", null, true]) {
    assert.deepEqual(safeInventoryReads([{ param_type: 1705, param_value: raw }], 5), {});
  }
  for (const raw of [0, 1, 2, 3, 5, 6, 7, 8]) {
    assert.deepEqual(safeInventoryReads([{ param_type: 1705, param_value: raw }], 5), {
      doorbellVideoQuality: raw % 5, highCompressionEncoding: raw >= 5,
    });
  }
  assert.deepEqual(safeInventoryReads([
    { param_type: 1702, param_value: "2" }, { param_type: 1703, param_value: "unknown" },
    { param_type: 1704, param_value: "-1" }, { param_type: 1717, param_value: "101" },
  ], 5), {});
  assert.deepEqual(safeInventoryReads([{ param_type: 1717, param_value: "2.5" }], 5), {});
});

test("reports T8170 recording policy without guessing another family's mode or sending commands", () => {
  const params = [
    { param_type: 1246, param_value: "2" }, { param_type: 1249, param_value: "60" },
    { param_type: 1250, param_value: "5" }, { param_type: 1251, param_value: "0" },
  ];
  assert.deepEqual(safeInventoryReads(params, 48, "T8170"), {
    workingMode: "Customize Recording", recordingDurationSeconds: 60,
    recordingIntervalSeconds: 5, recordingAutoStop: true,
  });
  for (const [type, model] of [[48, "T8171"], [94, "T8214"], [null, "T8170"], [48, undefined]] as const) {
    assert.deepEqual(safeInventoryReads(params, type, model), {});
  }
  assert.deepEqual(safeInventoryReads([
    { param_type: 1246, param_value: "0" }, { param_type: 1249, param_value: "0" },
    { param_type: 1250, param_value: "0" }, { param_type: 1251, param_value: "1" },
  ], 48, "T8170R"), { workingMode: "Optimal Battery Life", recordingDurationSeconds: 0,
    recordingIntervalSeconds: 0, recordingAutoStop: false });
  for (const raw of ["", true, "-1", "1.5", "4294967296", "unknown"]) {
    assert.deepEqual(safeInventoryReads([{ param_type: 1249, param_value: raw }], 48, "T8170"), {});
  }
  assert.deepEqual(safeInventoryReads([
    { param_type: 1246, param_value: "3" }, { param_type: 1251, param_value: "2" },
  ], 48, "T8170"), {});
});

test("normalizes reported audio configuration and rejects non-domain values", () => {
  assert.deepEqual(safeInventoryReads([
    { param_type: 1240, param_value: "1" },
    { param_type: 1241, param_value: "0" },
    { param_type: 1288, param_value: "1" },
    { param_type: 1230, param_value: "60" },
  ]), { microphoneEnabled: true, speakerEnabled: false, audioRecordingEnabled: false, speakerVolume: 60 });
  assert.deepEqual(safeInventoryReads([
    { param_type: 1240, param_value: "2" },
    { param_type: 1241, param_value: "unknown" },
    { param_type: 1288, param_value: "-1" },
    { param_type: 1230, param_value: "101" },
  ]), {});
  assert.equal(safeInventoryReads([{ param_type: 1288, param_value: "0" }]).audioRecordingEnabled, true);
});

test("decodes a motion sensor cloud event timestamp without applying it to cameras", () => {
  assert.deepEqual(safeInventoryReads([
    { param_type: 1605, param_value: "1789500000" },
  ], 10), {
    lastSeen: "2026-09-15T19:20:00.000Z",
    motionEventSeconds: 1_789_500_000,
  });
  assert.deepEqual(safeInventoryReads([
    { param_type: 1605, param_value: "1789500000" },
  ], 8), {});
});

test("uses advancing cloud motion only when push did not already emit it", () => {
  assert.equal(inventoryMotionOutcome(undefined, 1_789_500_000, false, 1_789_500_002_000), "none");
  assert.equal(inventoryMotionOutcome(1_789_500_000, 1_789_500_000, false, 1_789_500_002_000), "none");
  assert.equal(inventoryMotionOutcome(1_789_500_001, 1_789_500_000, false, 1_789_500_002_000), "none");
  assert.equal(inventoryMotionOutcome(1_789_500_000, 1_789_500_001, false, 1_789_500_002_000), "cloud-motion");
  assert.equal(inventoryMotionOutcome(1_789_500_000, 1_789_500_001, true, 1_789_500_002_000), "push-confirmed");
  assert.equal(inventoryMotionOutcome(undefined, 1_789_500_001, true, 1_789_500_002_000), "push-confirmed");
});

test("decodes reported camera enablement with family-specific polarity", () => {
  assert.equal(safeInventoryReads([{ param_type: 1035, param_value: "0" }], 88).enabled, true);
  assert.equal(safeInventoryReads([{ param_type: 1035, param_value: "1" }], 88).enabled, false);
  assert.equal(safeInventoryReads([{ param_type: 1035, param_value: "1" }], 31).enabled, true);
  assert.equal(safeInventoryReads([{ param_type: 2001, param_value: "0" }], 31).enabled, false);
  assert.equal(safeInventoryReads([{ param_type: 1035, param_value: "2" }], 88).enabled, undefined);
  assert.equal(safeInventoryReads([{ param_type: 1035, param_value: "0" }], 88).cameraSwitch1035, "zero");
  assert.equal(safeInventoryReads([{ param_type: 1035, param_value: 1 }], 88).cameraSwitch1035, "one");
  assert.equal(safeInventoryReads([{ param_type: 1035, param_value: "2" }], 88).cameraSwitch1035, "other_number");
  assert.equal(safeInventoryReads([{ param_type: 1035, param_value: false }], 88).cameraSwitch1035, "boolean");
  assert.equal(safeInventoryReads([{ param_type: 1035, param_value: "unknown" }], 88).cameraSwitch1035, "text");
  assert.equal(safeInventoryReads([{ param_type: 1035, param_value: { value: 1 } }], 88).cameraSwitch1035, "structured");
});

test("decodes the reported motion-detection switch without inventing it", () => {
  assert.equal(safeInventoryReads([{ param_type: 1011, param_value: "1" }]).motionDetectionEnabled, true);
  assert.equal(safeInventoryReads([{ param_type: 1011, param_value: "0" }]).motionDetectionEnabled, false);
  assert.equal(safeInventoryReads([{ param_type: 1011, param_value: "2" }]).motionDetectionEnabled, undefined);
  assert.equal(safeInventoryReads([{ param_type: 1013, param_value: "1" }]).autoNightVisionEnabled, true);
  assert.equal(safeInventoryReads([{ param_type: 1013, param_value: "0" }]).autoNightVisionEnabled, false);
  assert.equal(safeInventoryReads([{ param_type: 1013, param_value: "2" }]).autoNightVisionEnabled, undefined);
  assert.equal(safeInventoryReads([{ param_type: 1277, param_value: "2" }]).nightVisionMode, 2);
  assert.equal(safeInventoryReads([{ param_type: 1277, param_value: "3" }]).nightVisionMode, undefined);
});

test("decodes only supported standalone guard-mode values", () => {
  assert.equal(safeInventoryReads([{ param_type: 1224, param_value: "0" }]).guardMode, 0);
  assert.equal(safeInventoryReads([{ param_type: 1224, param_value: 1 }]).guardMode, 1);
  assert.equal(safeInventoryReads([{ param_type: 1224, param_value: "63" }]).guardMode, 63);
  assert.equal(safeInventoryReads([{ param_type: 1224, param_value: "99" }]).guardMode, undefined);
});

test("limits standalone guard mode to SDK-backed camera models", () => {
  for (const model of ["T8170", "T8171", "T8400", "T8410", "T8442"]) {
    assert.equal(supportsStandaloneGuardMode({ model }), true);
  }
  assert.equal(supportsStandaloneGuardMode({ model: "T81A0" }), false);
  assert.equal(supportsStandaloneGuardMode({ model: "T817L" }), false);
});

test("retains only boolean-shaped raw privacy parameter evidence", () => {
  assert.equal(safeInventoryReads([{ param_type: 6250, param_value: "0" }]).privacy6250Value, 0);
  assert.equal(safeInventoryReads([{ param_type: 6250, param_value: "1" }]).privacy6250Value, 1);
  assert.equal(safeInventoryReads([{ param_type: 6250, param_value: "2" }]).privacy6250Value, undefined);
});

test("keeps confirmed motion-detection reads stable across tested camera families", () => {
  const testedCameras = [
    { model: "T8210", deviceType: 7 },
    { model: "T817L", deviceType: 10_031 },
    { model: "T8113-Z", deviceType: 8 },
  ] as const;

  for (const camera of testedCameras) {
    const [device] = parseMegaInventory({ devices: [{
      device_sn: camera.model,
      device_model: camera.model,
      device_type: camera.deviceType,
      category: "eufy_security",
      params: [{ param_type: 1011, param_value: "1" }],
    }] });

    assert.equal(device?.reads.motionDetectionEnabled, true, camera.model);
  }
});

test("uses camera-specific labels for the three night modes", () => {
  assert.deepEqual(nightVisionModes({
    model: "T8113-Z",
    deviceType: 8,
    category: "eufy_security",
    reads: { nightVisionMode: 1 },
  }), [
    { value: 0, name: "Off" },
    { value: 1, name: "Infrared" },
    { value: 2, name: "Spotlight" },
  ]);
  assert.deepEqual(nightVisionModes({
    model: "T817L",
    deviceType: 10031,
    category: "eufy_security",
    reads: { nightVisionMode: 0 },
  }), [
    { value: 0, name: "Colour" },
    { value: 1, name: "Infrared" },
    { value: 2, name: "Spotlight" },
  ]);
  assert.deepEqual(nightVisionModes({
    model: "T8162",
    deviceType: 19,
    category: "eufy_security",
    reads: { nightVisionMode: 0 },
  }), [
    { value: 0, name: "Colour" },
    { value: 1, name: "Infrared" },
    { value: 2, name: "Spotlight" },
  ]);
  assert.deepEqual(nightVisionModes({
    model: "T8160",
    deviceType: 19,
    category: "eufy_security",
    reads: { nightVisionMode: 0 },
  })[0], { value: 0, name: "Colour" });
  assert.deepEqual(nightVisionModes({
    model: "T8210",
    deviceType: 7,
    category: "eufy_security",
    reads: { nightVisionMode: 1 },
  }), []);
  assert.deepEqual(nightVisionModes({
    model: "T8214",
    deviceType: 94,
    category: "eufy_security",
    reads: { nightVisionMode: 1 },
  }), []);
});

test("reads exact light-camera motion from the native standalone parameter without stale fallback", () => {
  for (const [model, type] of [["T84A1", 151], ["T8417", 105], ["T8423", 38]] as const) {
    for (const enabled of [false, true]) {
      const params = [
        { param_type: 6040, param_value: enabled ? "1" : "0" },
        { param_type: 1011, param_value: enabled ? "0" : "1" },
      ];
      assert.equal(safeInventoryReads(params, type, model, true).motionDetectionEnabled, enabled);
      assert.equal(safeInventoryReads(params, type, model, false).motionDetectionEnabled, !enabled);
      assert.equal(safeInventoryReads(params, type + 1, model, true).motionDetectionEnabled, !enabled);
      assert.equal(safeInventoryReads(params, type, `${model}X`, true).motionDetectionEnabled, !enabled);
    }
    for (const invalid of [undefined, null, "", "true", "2", "-1", "0.5", {}, false]) {
      assert.equal(safeInventoryReads([
        { param_type: 6040, param_value: invalid },
        { param_type: 1011, param_value: "1" },
      ], type, model, true).motionDetectionEnabled, undefined);
    }
    assert.equal(safeInventoryReads([{ param_type: 1011, param_value: "1" }], type, model, true)
      .motionDetectionEnabled, undefined);
  }
});

test("surfaces exact light-camera master spotlight state without inferring the manual light", () => {
  for (const [model, type] of [["T84A1", 151], ["T8417", 105], ["T8423", 38]] as const) {
    for (const direct of [false, true]) {
      for (const enabled of [false, true]) {
        const params = [
          { param_type: 1403, param_value: enabled ? "1" : "0" },
          { param_type: 1400, param_value: enabled ? "0" : "1" },
        ];
        assert.equal(safeInventoryReads(params, type, model, direct).spotlightEnabled, enabled);
        assert.equal(safeInventoryReads(params, type + 1, model, direct).spotlightEnabled, undefined);
        assert.equal(safeInventoryReads(params, type, `${model}X`, direct).spotlightEnabled, undefined);
      }
    }
    for (const invalid of [undefined, null, "", "true", "2", "-1", "0.5", {}, false]) {
      assert.equal(safeInventoryReads([{ param_type: 1403, param_value: invalid }], type, model)
        .spotlightEnabled, undefined);
    }
    assert.equal(safeInventoryReads([{ param_type: 1400, param_value: "1" }], type, model)
      .spotlightEnabled, undefined);
  }
});

test("detects standalone light-camera inventory routes before selecting motion state", () => {
  for (const [model, type] of [["T84A1", 151], ["T8417", 105], ["T8423", 38]] as const) {
    for (const parent of [undefined, "camera", "station"]) {
      const [camera] = parseMegaInventory({ devices: [{
        device_sn: "camera", parent_sn: parent, device_model: model,
        device_type: type, device_channel: 0,
        params: [{ param_type: 6040, param_value: "0" }, { param_type: 1011, param_value: "1" }],
      }] });
      assert.equal(camera?.reads.motionDetectionEnabled, parent === "station");
    }
  }
});

test("writes battery and indoor camera enablement with the matching polarity", () => {
  assert.equal(cameraEnableRawValue(88, true), 0);
  assert.equal(cameraEnableRawValue(88, false), 1);
  assert.equal(cameraEnableRawValue(31, true), 1);
  assert.equal(cameraEnableRawValue(31, false), 0);
});

test("offers confirmed enablement on attached channels while retaining the standalone boundary", () => {
  const device = {
    channel: 3,
    adminUserId: "owner",
    reads: { enabled: true },
  } as const;
  assert.equal(supportsCameraEnablement(device, { homeBaseAttached: true }, true), true);
  assert.equal(supportsCameraEnablement(device, { homeBaseAttached: false }, true), false);
  assert.equal(supportsCameraEnablement({ ...device, channel: 0 }, { homeBaseAttached: false }, true), true);
  assert.equal(supportsCameraEnablement({ ...device, reads: {} }, { homeBaseAttached: true }, true), false);
  assert.equal(supportsCameraEnablement({ ...device, adminUserId: null }, { homeBaseAttached: true }, true), false);
  assert.equal(supportsCameraEnablement(device, { homeBaseAttached: true }, false), false);
  assert.equal(supportsCameraEnablement(device, null, true), false);
});

test("accepts only bounded whole days from the cloud inventory field", () => {
  assert.equal(parseMegaInventory({ devices: [{ device_sn: "valid", charging_days: 44 }] })[0]?.reads.lastChargingDays, 44);
  assert.equal(parseMegaInventory({ devices: [{ device_sn: "negative", charging_days: -1 }] })[0]?.reads.lastChargingDays, undefined);
  assert.equal(parseMegaInventory({ devices: [{ device_sn: "fraction", charging_days: 2.5 }] })[0]?.reads.lastChargingDays, undefined);
});

test("inherits the HomeBase live-view account identity for child cameras", () => {
  const devices = parseMegaInventory({ devices: [
    { device_sn: "camera", parent_sn: "homebase", device_type: 8, category: "eufy_security" },
    { device_sn: "homebase", device_type: 18, category: "eufy_security", member: { admin_user_id: "owner" } },
  ] });
  assert.equal(devices.find(({ serial }) => serial === "camera")?.adminUserId, "owner");
});

test("enables only the proven T8010 guard-mode control on current firmware", () => {
  const [station] = parseMegaInventory({ devices: [{
    device_sn: "homebase", device_name: "HomeBase 2", device_model: "T8010",
    device_type: 0, category: "eufy_security", p2p_did: "did", p2p_conn: "connection",
    main_sw_version: "3.4.2.6h",
  }] });
  assert.ok(station);
  assert.equal(isDiscoveredHomeBase(station), true);
  assert.deepEqual(initialHomeBaseState(station, true), {
    serial: "homebase",
    name: "HomeBase 2",
    model: "T8010",
    firmware: "3.4.2.6h",
    available: true,
    cameraRouteReady: true,
    controlsSupported: false,
    guardModeControlSupported: true,
    stateReadSupported: false,
    homeBaseSirenControlSupported: true,
    connected: false,
    guardMode: null,
    guardModeNames: {},
    effectiveMode: null,
    alarmActive: null,
    alarmVolume: null,
    promptVolume: null,
    alarmTone: null,
    storageSupported: ["sd"],
    storage: { sd: null, emmc: null, hdd: null },
  });
});

test("keeps old and missing T8010 firmware on read-only guard mode", () => {
  const base = {
    category: "eufy_security",
    deviceType: 0,
    model: "T8010",
  } as const;

  assert.equal(supportsHomeBaseGuardMode({ ...base, firmware: "2.0.7.8" }), false);
  assert.equal(supportsHomeBaseGuardMode({ ...base, firmware: "2.0.7.9" }), true);
  assert.equal(supportsHomeBaseGuardMode({ ...base, firmware: "3.4.2.6h" }), true);
  assert.equal(supportsHomeBaseGuardMode({ ...base, firmware: null }), false);
});

test("exposes NVR inventory guard mode without enabling HomeBase writes or refresh", () => {
  const [station] = parseMegaInventory({ devices: [{
    device_sn: "nvr", device_name: "NVR S4", device_model: "T8N00",
    device_type: 300, category: "eufy_security",
    params: [
      { param_type: 1224, param_value: "1" },
      { param_type: 1256, param_value: '{"modes":[{"mode":3,"title":"Original"}]}' },
    ],
  }] });

  assert.ok(station);
  assert.equal(isInventoryStation(station), true);
  assert.equal(isDiscoveredHomeBase(station), false);
  assert.deepEqual(initialHomeBaseState(station, false), {
    serial: "nvr",
    name: "NVR S4",
    model: "T8N00",
    firmware: null,
    available: true,
    cameraRouteReady: false,
    controlsSupported: false,
    guardModeControlSupported: false,
    stateReadSupported: true,
    homeBaseSirenControlSupported: false,
    connected: false,
    guardMode: 1,
    guardModeNames: { 3: "Original" },
    effectiveMode: null,
    alarmActive: null,
    alarmVolume: null,
    promptVolume: null,
    alarmTone: null,
    storageSupported: [],
    storage: { sd: null, emmc: null, hdd: null },
  });
});

test("refreshes NVR guard mode from inventory without claiming a live station connection", () => {
  const [initial] = parseMegaInventory({ devices: [{
    device_sn: "nvr", device_name: "NVR S4", device_model: "T8N00",
    device_type: 300, category: "eufy_security", main_sw_version: "1.0.0",
    params: [
      { param_type: 1224, param_value: "1" },
      { param_type: 1256, param_value: '{"modes":[{"mode":3,"title":"Original"}]}' },
    ],
  }] });
  const [refreshed] = parseMegaInventory({ devices: [{
    device_sn: "nvr", device_name: "NVR S4", device_model: "T8N00",
    device_type: 300, category: "eufy_security", main_sw_version: "1.1.0",
    params: [
      { param_type: 1224, param_value: "3" },
      { param_type: 1256, param_value: '{"modes":[{"mode":3,"title":"Renamed"}]}' },
    ],
  }] });

  assert.ok(initial);
  assert.ok(refreshed);
  const state = refreshInventoryStationState(initialHomeBaseState(initial, false), refreshed);
  assert.equal(state.guardMode, 3);
  assert.deepEqual(state.guardModeNames, { 3: "Renamed" });
  assert.equal(state.firmware, "1.1.0");
  assert.equal(state.connected, false);
  assert.equal(state.guardModeControlSupported, false);
  assert.equal(state.effectiveMode, null);
});

test("keeps a known guard mode when a local station read omits it", () => {
  const [station] = parseMegaInventory({ devices: [{
    device_sn: "homebase", device_name: "HomeBase 3", device_model: "T8030",
    device_type: 0, category: "eufy_security", main_sw_version: "3.8.5.2",
    params: [{ param_type: 1224, param_value: "1" }],
  }] });
  assert.ok(station);
  const pushed = { ...initialHomeBaseState(station, true), effectiveMode: 1, alarmVolume: 20 };

  const state = mergeHomeBaseState(pushed, {
    firmware: null,
    guardMode: null,
    effectiveMode: null,
    alarmVolume: null,
    alarmVolumeObservation: "missing",
    promptVolume: 5,
    alarmTone: null,
    storage: null,
    storageDiagnostic: null,
    childParams: [],
  });

  assert.equal(state.guardMode, 1);
  assert.equal(state.effectiveMode, 1);
  assert.equal(state.alarmVolume, 20);
  assert.equal(state.promptVolume, 5);
  assert.equal(state.connected, true);
});

test("classifies recognized Mega camera types without admitting stations or unknown devices", () => {
  const devices = parseMegaInventory({ devices: [
    { device_sn: "doorbell", device_name: "Door", device_model: "T8210", parent_sn: "homebase", device_type: 7, category: "eufy_security" },
    { device_sn: "battery", device_name: "Test camera", device_model: "T8113-Z", parent_sn: "homebase", device_type: 8, category: "eufy_security" },
    { device_sn: "c2-pro", device_name: "Driveway", device_model: "T8142-Z", parent_sn: "homebase", device_type: 15, category: "eufy_security" },
    { device_sn: "s330", device_name: "Garden", device_model: "T8160", parent_sn: "homebase", device_type: 19, category: "eufy_security" },
    { device_sn: "s300", device_name: "Side", device_model: "T8161", parent_sn: "homebase", device_type: 23, category: "eufy_security" },
    { device_sn: "wall-light", device_name: "Side", device_model: "T84A1", device_type: 151, device_channel: 0, category: "eufy_security" },
    { device_sn: "indoor", device_name: "Indoor", device_model: "T8410", parent_sn: "homebase", device_type: 31, category: "eufy_security" },
    { device_sn: "solocam", device_name: "SoloCam", device_model: "T8134", parent_sn: "homebase", device_type: 63, category: "eufy_security" },
    { device_sn: "new-doorbell", device_name: "Front", device_model: "T8213", parent_sn: "homebase", device_type: 91, category: "eufy_security" },
    { device_sn: "wired", device_name: "Front", device_model: "T817L", parent_sn: "homebase", device_type: 10031, category: "eufy_security" },
    { device_sn: "homebase", device_name: "HomeBase", device_model: "T8030", device_type: 18, category: "eufy_security" },
    { device_sn: "unknown", device_name: "Unknown", device_model: "T9999", device_type: 999, category: "eufy_security" },
    { device_sn: "wrong-category", device_name: "Wrong category", device_model: "T8134", device_type: 63, category: "other" },
  ] });
  assert.deepEqual(inventoryDiagnostics(devices).map(({ serial, acceptedAsCamera }) => [serial, acceptedAsCamera]), [
    ["doorbell", true], ["battery", true], ["c2-pro", true], ["s330", true], ["s300", true], ["wall-light", true], ["indoor", true],
    ["solocam", true], ["new-doorbell", true], ["wired", true], ["homebase", false],
    ["unknown", false], ["wrong-category", false],
  ]);
});

test("admits T8142-Z inventory through a ready HomeBase 2", () => {
  const devices = parseMegaInventory({ devices: [
    {
      device_sn: "camera", device_model: "T8142-Z", parent_sn: "station", device_type: 15,
      device_channel: 2, category: "eufy_security",
    },
    {
      device_sn: "station", device_model: "T8010", device_type: 0,
      category: "eufy_security", p2p_did: "did", p2p_conn: "connection",
    },
  ] });
  const summaries = inventoryLogSummaries(devices, new Set(["station"]));
  assert.equal(summaries[0]?.acceptedAsCamera, true);
  assert.equal(summaries[0]?.streamRoute, "homebase");
  assert.equal(summaries[0]?.streamSupported, true);
});

test("reports only the RTC field presence of each unbound S4 inventory group", () => {
  const s4 = { device_model: "T8172", device_type: 89, category: "eufy_security", device_channel: 0 };
  const devices = parseMegaInventory({ devices: [
    { ...s4, device_sn: "first", parent_sn: "first", webrtc_sdk_version: "private-value",
      signaling_servers: ["private-endpoint"] },
    { ...s4, device_sn: "second", parent_sn: "second", signaling_servers: null },
    { ...s4, device_sn: "third", parent_sn: "third", signaling_servers: [] },
    { ...s4, device_sn: "attached", parent_sn: "station", webrtc_sdk_version: "private-value" },
    { ...s4, device_sn: "other", parent_sn: "other", device_type: 88, signaling_servers: [] },
  ] });
  assert.equal(devices[3]?.unboundS4RtcMetadata, undefined);
  assert.equal(devices[4]?.unboundS4RtcMetadata, undefined);
  const groups = inventoryLogSummaries(devices, new Set())
    .filter(group => group.unboundS4RtcMetadata !== undefined);
  assert.deepEqual(groups.map(group => [group.count, group.streamRoute, group.streamSupported, group.unboundS4RtcMetadata]), [
    [1, "direct", false, { sdkVersionPresent: true, signalingServersPresent: true }],
    [2, "direct", false, { sdkVersionPresent: false, signalingServersPresent: true }],
  ]);
  assert.doesNotMatch(JSON.stringify(devices), /private-value|private-endpoint/);
});

test("admits T8220 inventory through a ready HomeBase 2", () => {
  const devices = parseMegaInventory({ devices: [
    {
      device_sn: "doorbell", device_model: "T8220", parent_sn: "station", device_type: 16,
      device_channel: 1, category: "eufy_security",
    },
    {
      device_sn: "station", device_model: "T8010", device_type: 0,
      category: "eufy_security", p2p_did: "did", p2p_conn: "connection",
    },
  ] });
  const summaries = inventoryLogSummaries(devices, new Set(["station"]));
  assert.equal(summaries[0]?.acceptedAsCamera, true);
  assert.equal(summaries[0]?.streamRoute, "homebase");
  assert.equal(summaries[0]?.streamSupported, true);
});

test("admits a reported T8110 C35 through its ready HomeBase 3", () => {
  const devices = parseMegaInventory({ devices: [
    {
      device_sn: "camera", device_model: "T8110", parent_sn: "station", device_type: 10035,
      device_channel: 1, category: "eufy_security",
    },
    {
      device_sn: "station", device_model: "T8030", device_type: 18,
      category: "eufy_security", p2p_did: "did", p2p_conn: "connection",
    },
  ] });
  const summaries = inventoryLogSummaries(devices, new Set(["station"]));
  assert.equal(summaries[0]?.acceptedAsCamera, true);
  assert.equal(summaries[0]?.streamRoute, "homebase");
  assert.equal(summaries[0]?.streamSupported, true);
});

test("admits a reported T8140-R eufyCam 2 Pro through HomeBase 2", () => {
  const [camera, station] = parseMegaInventory({ devices: [
    {
      device_sn: "camera", device_model: "T8140-R", parent_sn: "station", device_type: 14,
      device_channel: 1, category: "eufy_security",
    },
    {
      device_sn: "station", device_model: "T8010", device_type: 0, device_channel: 255,
      category: "eufy_security", p2p_did: "station-did", p2p_conn: "station-connection",
    },
  ] });
  assert.ok(camera && station);
  assert.equal(isSupportedMegaCamera(camera), true);
  assert.equal(isPpcsStreamSupported(camera, new Map([
    [camera.serial, camera],
    [station.serial, station],
  ]), new Set([station.serial])), true);
});

test("admits the reported T8173 SoloCam E42 through a ready HomeBase 3", () => {
  const [camera, station] = parseMegaInventory({ devices: [
    {
      device_sn: "camera", device_model: "T8173", parent_sn: "station", device_type: 98,
      device_channel: 2, category: "eufy_security",
    },
    {
      device_sn: "station", device_model: "T8030", device_type: 18,
      category: "eufy_security", p2p_did: "did", p2p_conn: "connection",
    },
  ] });
  assert.ok(camera && station);
  assert.equal(isSupportedMegaCamera(camera), true);
  assert.equal(isPpcsStreamSupported(camera, new Map([
    [camera.serial, camera],
    [station.serial, station],
  ]), new Set([station.serial])), true);
});

test("accepts T8161 inventory through a ready HomeBase 3", () => {
  const devices = parseMegaInventory({ devices: [
    {
      device_sn: "camera", device_model: "T8161", parent_sn: "station", device_type: 23,
      device_channel: 2, category: "eufy_security",
    },
    {
      device_sn: "station", device_model: "T8030", device_type: 18,
      category: "eufy_security", p2p_did: "did", p2p_conn: "connection",
    },
  ] });
  const summaries = inventoryLogSummaries(devices, new Set(["station"]));
  assert.equal(summaries[0]?.acceptedAsCamera, true);
  assert.equal(summaries[0]?.streamRoute, "homebase");
  assert.equal(summaries[0]?.streamSupported, true);
});

test("admits issue 22 cameras through their inventoried parent peers", () => {
  const devices = parseMegaInventory({ devices: [
    { device_sn: "doorbell", device_model: "T8214", parent_sn: "station-one", device_type: 94,
      device_channel: 1, category: "eufy_security" },
    { device_sn: "camera", device_model: "T8416", parent_sn: "station-two", device_type: 104,
      device_channel: 2, category: "eufy_security" },
    { device_sn: "station-one", device_model: "T8023", device_type: 25,
      category: "eufy_security", p2p_did: "did-one", p2p_conn: "connection-one" },
    { device_sn: "station-two", device_model: "T8030", device_type: 18,
      category: "eufy_security", p2p_did: "did-two", p2p_conn: "connection-two" },
  ] });
  const summaries = inventoryLogSummaries(devices, new Set(["station-one", "station-two"]));
  assert.deepEqual(summaries.map(({ acceptedAsCamera, streamRoute, streamSupported }) => ({
    acceptedAsCamera, streamRoute, streamSupported,
  })), [
    { acceptedAsCamera: true, streamRoute: "homebase", streamSupported: true },
    { acceptedAsCamera: true, streamRoute: "homebase", streamSupported: true },
    { acceptedAsCamera: false, streamRoute: "unavailable", streamSupported: false },
    { acceptedAsCamera: false, streamRoute: "unavailable", streamSupported: false },
  ]);
});

test("admits issue 27 cameras without advertising a PPCS stream through the RTC-only T9000", () => {
  const issue27Cameras = [
    { serial: "t8162", model: "T8162", deviceType: 26, channel: 1 },
    { serial: "t8170", model: "T8170", deviceType: 48, channel: 2 },
    { serial: "t81a0", model: "T81A0", deviceType: 10005, channel: 3 },
    { serial: "t8425", model: "T8425", deviceType: 47, channel: 4 },
  ];
  const devices = parseMegaInventory({ devices: [
    ...issue27Cameras.map(({ serial, model, deviceType, channel }) => ({
      device_sn: serial, device_model: model, parent_sn: "t9000", device_type: deviceType,
      device_channel: channel, category: "eufy_security",
    })),
    {
      device_sn: "t9000", device_model: "T9000", device_type: 27,
      category: "eufy_security", p2p_did: "did", p2p_conn: "connection",
    },
    {
      device_sn: "wrong-category", device_model: "T8162", device_type: 26,
      parent_sn: "t9000", device_channel: 5, category: "other",
    },
  ] });
  const summaries = inventoryLogSummaries(devices, new Set(["t9000"]));

  assert.deepEqual(inventoryDiagnostics(devices).map(({ serial, acceptedAsCamera }) => [serial, acceptedAsCamera]), [
    ["t8162", true], ["t8170", true], ["t81a0", true], ["t8425", true],
    ["t9000", false], ["wrong-category", false],
  ]);
  assert.deepEqual(summaries.slice(0, 4).map(({ deviceType, acceptedAsCamera, streamSupported }) => ({
    deviceType, acceptedAsCamera, streamSupported,
  })), [
    { deviceType: 26, acceptedAsCamera: true, streamSupported: false },
    { deviceType: 48, acceptedAsCamera: true, streamSupported: false },
    { deviceType: 10005, acceptedAsCamera: true, streamSupported: false },
    { deviceType: 47, acceptedAsCamera: true, streamSupported: false },
  ]);
  assert.equal(summaries.find(({ deviceType, category }) => deviceType === 27 && category === "eufy_security")?.acceptedAsCamera, false);
  assert.equal(summaries.find(({ category }) => category === "other")?.acceptedAsCamera, false);
});

test("does not offer NVR PPCS media even if its inventory contains legacy-looking credentials", () => {
  const devices = parseMegaInventory({ devices: [
    { device_sn: "nvr", device_model: "T8N00141", device_type: 300, category: "eufy_security",
      p2p_did: "synthetic-did", p2p_conn: "synthetic-connection" },
    { device_sn: "camera", device_model: "T8416", device_type: 104, category: "eufy_security",
      parent_sn: "nvr", device_channel: 1 },
  ] });
  const summary = inventoryLogSummaries(devices, new Set(["nvr"])).find(({ model }) => model === "T8416")!;
  assert.equal(summary.acceptedAsCamera, true);
  assert.equal(summary.streamSupported, false);
});

test("identifies the T8214 doorbell without classifying the T8416 indoor camera as one", () => {
  assert.equal(isDoorbellDevice({ category: "eufy_security", deviceType: 5 }), true);
  assert.equal(isDoorbellDevice({ category: "eufy_security", deviceType: 16 }), true);
  assert.equal(isDoorbellDevice({ category: "eufy_security", deviceType: 94 }), true);
  assert.equal(isDoorbellDevice({ category: "eufy_security", deviceType: 96 }), true);
  assert.equal(isDoorbellDevice({ category: "eufy_security", deviceType: 97 }), true);
  assert.equal(isDoorbellDevice({ category: "eufy_security", deviceType: 203 }), true);
  assert.equal(isDoorbellDevice({ category: "eufy_security", deviceType: 104 }), false);
});

test("routes the reported T8215 style-3 press without widening other type-97 categories", () => {
  const press = safePushLogSummary({
    eventType: 3103, messageType: 18, notificationStyle: 3,
    pictureUrl: null, alarmType: null, detectionEvidence: [],
  }, { model: "T8215", category: "eufy_security", deviceType: 97 }, true, false);
  assert.match(press, /event_type=3103 message_type=18 notification_style=3 handling=doorbell_press/);
  assert.equal(isDoorbellDevice({ category: "other", deviceType: 97 }), false);
});

test("admits T8224 type 96 as a camera with confirmed press support", () => {
  const [doorbell] = parseMegaInventory({ devices: [{
    device_sn: "t8224", device_model: "T8224", device_type: 96,
    device_channel: 0, category: "eufy_security",
  }] });
  assert.ok(doorbell);
  assert.equal(inventoryDiagnostics([doorbell])[0]?.acceptedAsCamera, true);
  assert.equal(isDoorbellDevice(doorbell), true);
});

test("admits the T8400 and T8419 camera types without inventing doorbell support", () => {
  const devices = parseMegaInventory({ devices: [
    { device_sn: "t8400", device_model: "T8400", device_type: 30, category: "eufy_security" },
    { device_sn: "t8419", device_model: "T8419", device_type: 10009, category: "eufy_security" },
  ] });
  assert.deepEqual(devices.map((device) => inventoryDiagnostics([device])[0]?.acceptedAsCamera), [true, true]);
  assert.deepEqual(devices.map((device) => isDoorbellDevice(device)), [false, false]);
});

test("admits newly reported camera families through a ready HomeBase 3", () => {
  const devices = parseMegaInventory({ devices: [
    {
      device_sn: "floodlight", device_model: "T8423", parent_sn: "station", device_type: 38,
      device_channel: 1, category: "eufy_security",
    },
    {
      device_sn: "indoor", device_model: "T8417", parent_sn: "station", device_type: 105,
      device_channel: 2, category: "eufy_security",
    },
    {
      device_sn: "video-lock", device_model: "T85V0", parent_sn: "station", device_type: 203,
      device_channel: 3, category: "eufy_security",
    },
    {
      device_sn: "solar", device_model: "T8124", parent_sn: "station", device_type: 62,
      device_channel: 4, category: "eufy_security",
    },
    {
      device_sn: "station", device_model: "T8030", device_type: 18,
      category: "eufy_security", p2p_did: "did", p2p_conn: "connection",
    },
  ] });
  const summaries = inventoryLogSummaries(devices, new Set(["station"]));

  assert.deepEqual(summaries.slice(0, 4).map(({ deviceType, acceptedAsCamera, streamSupported }) => ({
    deviceType, acceptedAsCamera, streamSupported,
  })), [
    { deviceType: 38, acceptedAsCamera: true, streamSupported: true },
    { deviceType: 105, acceptedAsCamera: true, streamSupported: true },
    { deviceType: 203, acceptedAsCamera: true, streamSupported: true },
    { deviceType: 62, acceptedAsCamera: true, streamSupported: true },
  ]);
  assert.equal(isDoorbellDevice(devices[2]!), true);
});

test("admits a self-parented T8200 through its own PPCS route", () => {
  const [doorbell] = parseMegaInventory({ devices: [{
    device_sn: "t8200", parent_sn: "t8200", device_model: "T8200", device_type: 5,
    device_channel: 0, category: "eufy_security", p2p_did: "direct-did", p2p_conn: "direct-connection",
  }] });
  assert.ok(doorbell);
  const devices = new Map([[doorbell.serial, doorbell]]);
  assert.deepEqual(ppcsStreamRoute(doorbell, devices), { peer: doorbell, homeBaseAttached: false });
  assert.equal(isPpcsStreamSupported(doorbell, devices, new Set([doorbell.serial])), true);
  assert.equal(isDoorbellDevice(doorbell), true);
});

test("admits T8600 cameras through their ready HomeBase 3 route", () => {
  const devices = parseMegaInventory({ devices: [
    {
      device_sn: "camera", device_model: "T8600", parent_sn: "station", device_type: 24,
      device_channel: 2, category: "eufy_security",
    },
    {
      device_sn: "station", device_model: "T8030", device_type: 18,
      category: "eufy_security", p2p_did: "did", p2p_conn: "connection",
    },
  ] });

  const summaries = inventoryLogSummaries(devices, new Set(["station"]));

  assert.equal(summaries[0]?.acceptedAsCamera, true);
  assert.equal(summaries[0]?.streamSupported, true);
});

test("accepts SoloCam C20 inventory through a ready HomeBase 3", () => {
  const devices = parseMegaInventory({ devices: [
    {
      device_sn: "camera", device_model: "T8134", parent_sn: "station", device_type: 63,
      device_channel: 4, category: "eufy_security",
    },
    {
      device_sn: "station", device_model: "T8030", device_type: 18,
      category: "eufy_security", p2p_did: "did", p2p_conn: "connection",
    },
  ] });
  const summaries = inventoryLogSummaries(devices, new Set(["station"]));
  assert.equal(summaries[0]?.acceptedAsCamera, true);
  assert.equal(summaries[0]?.streamSupported, true);
  assert.equal(summaries[1]?.acceptedAsCamera, false);
});

test("admits a T814X C37 without misclassifying T85D0 lock inventory", () => {
  const devices = parseMegaInventory({ devices: [
    {
      device_sn: "camera", device_model: "T814X", parent_sn: "station", device_type: 10037,
      device_channel: 4, category: "eufy_security",
    },
    {
      device_sn: "lock", device_model: "T85D0", parent_sn: "station", device_type: 202,
      device_channel: 5, category: "eufy_security",
    },
    {
      device_sn: "station", device_model: "T8030", device_type: 18,
      category: "eufy_security", p2p_did: "did", p2p_conn: "connection",
    },
  ] });
  const summaries = inventoryLogSummaries(devices, new Set(["station"]));

  assert.deepEqual(summaries.slice(0, 2).map(({ deviceType, acceptedAsCamera, streamSupported }) => ({
    deviceType, acceptedAsCamera, streamSupported,
  })), [
    { deviceType: 10037, acceptedAsCamera: true, streamSupported: true },
    { deviceType: 202, acceptedAsCamera: false, streamSupported: false },
  ]);
});

test("admits the reported standalone T814XS solar type through its direct route", () => {
  assert.equal(isSupportedMegaCamera({
    deviceType: 10039, category: "eufy_security",
  }), true);
});

test("admits a self-parented T8426 E30 through its reported standalone route", () => {
  const devices = parseMegaInventory({ devices: [{
    device_sn: "camera", device_model: "T8426", parent_sn: "camera", device_type: 87,
    device_channel: 0, category: "eufy_security", p2p_did: "did", p2p_conn: "connection",
  }] });

  const [summary] = inventoryLogSummaries(devices, new Set(["camera"]));

  assert.equal(summary?.acceptedAsCamera, true);
  assert.equal(summary?.streamRoute, "direct");
  assert.equal(summary?.streamSupported, true);
});

test("logs safe motion routing for a T8210 without private push fields", () => {
  const event = {
    eventType: 3101, messageType: 1, notificationStyle: 2, alarmType: null,
    pictureUrl: "https://example.invalid/private?access_token=secret",
    cameraSerial: "PRIVATE-SERIAL", cameraName: "Front Porch", personName: "Alex",
    content: "Alex rang the bell",
  };
  const summary = safePushLogSummary(event, {
    model: "T8210", category: "eufy_security", deviceType: 7,
  }, true, true);
  assert.match(summary, /model=T8210 .*event_type=3101 message_type=1 notification_style=2 handling=motion picture_present=true/);
  for (const privateValue of ["PRIVATE-SERIAL", "Front Porch", "Alex", "secret", "example.invalid"]) {
    assert.equal(summary.includes(privateValue), false);
  }
});

test("resolves T8W11C type 10010 push routing to an admitted camera", () => {
  const summary = safePushLogSummary({
    eventType: 3101, messageType: 1, notificationStyle: 1,
    pictureUrl: null, alarmType: null,
  }, { model: "T8W11C", category: "eufy_security", deviceType: 10010 }, true, true);
  assert.match(summary, /device_known=true camera_accepted=true/);
  assert.match(summary, /handling=motion/);
});

test("logs an unhandled T8210 notification without assuming it was a doorbell press", () => {
  const summary = safePushLogSummary({
    eventType: 3001, messageType: 9, notificationStyle: null,
    pictureUrl: null, alarmType: null,
  }, { model: "T8210", category: "eufy_security", deviceType: 7 }, true, false);
  assert.match(summary, /model=T8210 device_known=true camera_accepted=true station_present=true station_managed=false/);
  assert.match(summary, /event_type=3001 message_type=9 notification_style=missing handling=unhandled picture_present=false/);
});

test("routes a confirmed T8210 press code as a doorbell event", () => {
  const press = safePushLogSummary({
    eventType: 3103, messageType: 18, notificationStyle: 1,
    pictureUrl: null, alarmType: null,
  }, { model: "T8210", category: "eufy_security", deviceType: 7 }, true, false);
  assert.match(press, /event_type=3103 message_type=18 notification_style=1 handling=doorbell_press/);

  const nonDoorbell = safePushLogSummary({
    eventType: 3103, messageType: 18, notificationStyle: 1,
    pictureUrl: null, alarmType: null,
  }, { model: "T8113-Z", category: "eufy_security", deviceType: 8 }, true, false);
  assert.match(nonDoorbell, /handling=unhandled/);
});

test("keeps the legacy detection split unless the exact T8214 ring contract applies", () => {
  assert.equal(doorbellPushKind({ eventType: 3103, notificationStyle: 3, detectionEvidence: ["person"] }), "detection");
  assert.equal(doorbellPushKind({ eventType: 3103, notificationStyle: 3, personName: "Known person" }), "detection");
  assert.equal(doorbellPushKind({ eventType: 3103, notificationStyle: 3, detectionEvidence: [] }), "press");
  assert.equal(doorbellPushKind({ eventType: 3103, notificationStyle: 1 }), "press");
  assert.equal(doorbellPushKind({ eventType: 3102, notificationStyle: 3 }), null);

  const summary = safePushLogSummary({
    eventType: 3103, messageType: 18, notificationStyle: 3,
    pictureUrl: null, alarmType: null, detectionEvidence: ["person"],
  }, { model: "T8214", category: "eufy_security", deviceType: 94 }, true, true);
  assert.match(summary, /event_type=3103 message_type=18 notification_style=3 handling=doorbell_press/);

  const pressSummary = safePushLogSummary({
    eventType: 3103, messageType: 18, notificationStyle: 3,
    pictureUrl: null, alarmType: null, detectionEvidence: [],
  }, { model: "T8214", category: "eufy_security", deviceType: 94 }, true, true);
  assert.match(pressSummary, /event_type=3103 message_type=18 notification_style=3 handling=doorbell_press/);
});

test("shows the known T817L model in safe person-event logs", () => {
  const summary = safePushLogSummary({
    eventType: 3102, messageType: 18, notificationStyle: 2,
    pictureUrl: null, alarmType: null,
  }, { model: "T817L", category: "eufy_security", deviceType: 10031 }, true, false);
  assert.match(summary, /model=T817L .*handling=person/);
});

test("maps expanded Eufy AI event ids without collapsing their meanings", () => {
  assert.deepEqual(
    [1, 3101, 3102, 3104, 3105, 3106, 3107, 3108, 3109, 3110, 3111, 3112, 3301, 3302, 3304, 9999].map(cameraDetectionKind),
    ["motion", "motion", "person", "crying", "sound", "pet", "vehicle", "dog", "dog", "dog", "person", "stranger", "packageDelivered", "packageTaken", "packageStranded", null],
  );
});

test("logs structured AI evidence on a generic HomeBase security event", () => {
  const summary = safePushLogSummary({
    eventType: 1, messageType: null, notificationStyle: 3,
    pictureUrl: null, alarmType: null, detectionEvidence: ["person", "vehicle"],
  }, { model: "T8140-R", category: "eufy_security", deviceType: 14 }, true, true);

  assert.match(summary, /event_type=1 message_type=missing notification_style=3 handling=motion picture_present=false ai_evidence=person,vehicle/);
});

test("always routes generic HomeBase security as motion plus only proven AI meanings", () => {
  assert.deepEqual(genericSecurityDetectionKinds({
    eventType: 1,
    fetchId: null,
    detectionEvidence: ["person", "vehicle", "dog"],
  }), ["motion", "person", "vehicle", "dog"]);
  assert.deepEqual(genericSecurityDetectionKinds({
    eventType: 1,
    fetchId: 42,
    detectionEvidence: [],
  }), ["motion", "person"]);
  assert.deepEqual(genericSecurityDetectionKinds({
    eventType: 1,
    fetchId: null,
    detectionEvidence: [],
  }), ["motion"]);
  assert.deepEqual(genericSecurityDetectionKinds({
    eventType: 3101,
    fetchId: 42,
    detectionEvidence: ["vehicle"],
  }), []);
});

test("does not report unsupported HomeBase inventory as a handled camera event", () => {
  const summary = safePushLogSummary({
    eventType: 3101, messageType: 1, notificationStyle: null,
    pictureUrl: null, alarmType: null,
  }, { model: "T8010", category: "eufy_security", deviceType: 0 }, true, false);
  assert.match(summary, /model=T8010 device_known=true camera_accepted=false station_present=true station_managed=false/);
  assert.match(summary, /handling=unhandled/);
});

test("reports routed motion-sensor pushes as handled", () => {
  const summary = safePushLogSummary({
    eventType: 14, messageType: null, notificationStyle: null,
    pictureUrl: null, alarmType: null,
  }, { model: "T8910", category: "eufy_security", deviceType: 10 }, true, true);

  assert.match(summary, /model=T8910 .*handling=sensor_motion/);
});

test("reports routed contact-sensor pushes as handled", () => {
  const summary = safePushLogSummary({
    eventType: 3, messageType: null, notificationStyle: null,
    pictureUrl: null, alarmType: null,
  }, { model: "T8900", category: "eufy_security", deviceType: 2 }, true, true);

  assert.match(summary, /model=T8900 .*handling=sensor_contact/);
});

test("logs only the effective-mode field source for station guard pushes", () => {
  const summary = safePushLogSummary({
    eventType: 9, messageType: null, notificationStyle: null,
    pictureUrl: null, alarmType: null, effectiveModeField: "station_current_mode",
  }, { model: "T8N00", category: "eufy_security", deviceType: 128 }, true, true);

  assert.match(summary, /handling=station_guard picture_present=false effective_mode_field=station_current_mode/);
  assert.equal(summary.includes("mode=3"), false);
});

test("rejects arbitrary inventory labels and invalid push codes from copyable logs", () => {
  const summary = safePushLogSummary({
    eventType: -1, messageType: 999_999, notificationStyle: null,
    pictureUrl: null, alarmType: null,
  }, { model: "Front Porch private@example.invalid", category: "eufy_security", deviceType: 7 }, false, false);
  assert.match(summary, /model=unknown/);
  assert.match(summary, /event_type=missing message_type=missing notification_style=missing handling=unhandled/);
  assert.equal(summary.includes("Front Porch"), false);
  assert.equal(summary.includes("private@example.invalid"), false);
});

test("groups safe inventory evidence without names or serial numbers", () => {
  const devices = parseMegaInventory({ devices: [
    {
      device_sn: "private-camera-one", device_name: "Private place", device_model: "S330",
      parent_sn: "private-homebase", device_type: 8, device_channel: 1, category: "eufy_security",
    },
    {
      device_sn: "private-camera-two", device_name: "Another private place", device_model: "S330",
      parent_sn: "private-homebase", device_type: 8, device_channel: 2, category: "eufy_security",
    },
    {
      device_sn: "private-homebase", device_name: "Private HomeBase", device_model: "S380",
      device_type: 18, category: "eufy_security", p2p_did: "private-did", p2p_conn: "private-connection",
    },
    {
      device_sn: "private-wall-light", device_name: "Private wall", device_model: "T84A1",
      device_type: 151, device_channel: 0, category: "eufy_security", p2p_did: "direct-did", p2p_conn: "direct-connection",
    },
  ] });

  const summaries = inventoryLogSummaries(devices, new Set(["private-homebase", "private-wall-light"]));

  assert.deepEqual(summaries, [
    {
      count: 2, model: "S330", deviceType: 8, category: "eufy_security", hasParent: true,
      hasChannel: true, acceptedAsCamera: true, stationPresent: true, stationPpcsReady: true,
      stationDskReady: true, streamRoute: "homebase", peerPpcsReady: true, peerDskReady: true, streamSupported: true,
    },
    {
      count: 1, model: "S380", deviceType: 18, category: "eufy_security", hasParent: false,
      hasChannel: false, acceptedAsCamera: false, stationPresent: false, stationPpcsReady: false,
      stationDskReady: false, streamRoute: "unavailable", peerPpcsReady: false, peerDskReady: false, streamSupported: false,
    },
    {
      count: 1, model: "T84A1", deviceType: 151, category: "eufy_security", hasParent: false,
      hasChannel: true, acceptedAsCamera: true, stationPresent: false, stationPpcsReady: false,
      stationDskReady: false, streamRoute: "direct", peerPpcsReady: true, peerDskReady: true, streamSupported: true,
    },
  ]);
  assert.equal(JSON.stringify(summaries).includes("private-camera"), false);
  assert.equal(JSON.stringify(summaries).includes("Private place"), false);
});

test("routes a standalone camera through its own PPCS peer", () => {
  const [wallLight] = parseMegaInventory({ devices: [{
    device_sn: "wall-light", device_model: "T84A1", device_type: 151, device_channel: 0,
    category: "eufy_security", p2p_did: "direct-did", p2p_conn: "direct-connection",
  }] });
  assert.ok(wallLight);
  const devices = new Map([[wallLight.serial, wallLight]]);
  assert.deepEqual(ppcsStreamRoute(wallLight, devices), { peer: wallLight, homeBaseAttached: false });
  assert.equal(isPpcsStreamSupported(wallLight, devices, new Set([wallLight.serial])), true);
});

test("summarizes PPCS failure stages without private transport data", () => {
  const device = parseMegaInventory({ devices: [{
    device_sn: "PRIVATE-SERIAL", device_model: "T81A0", parent_sn: "PRIVATE-SERIAL",
    device_type: 10005, device_channel: 0, category: "eufy_security",
    p2p_did: "PRIVATE-DID", p2p_conn: "PRIVATE-CONNECTION",
  }] })[0]!;
  const route = ppcsStreamRoute(device, new Map([[device.serial, device]]));
  const summary = ppcsStreamLogSummary(device.model, route, {
    camId: 1,
    dataDatagrams: 3,
    frameHeaders: 2,
    videoFrames: 0,
    videoOutputFrames: 0,
    types: [0, 2],
    commands: [1700, 1103],
    frameShapes: ["1700:1:64:0", "1103:0:32:2"],
    sequenceGaps: 1,
    parserBlocked: true,
    pendingBytes: 17,
    videoResults: [],
    videoCodec: "h264",
    videoNalTypes: [7, 8, 5],
    videoDecoderReady: true,
    mediaStartAttempts: 2,
    mediaStartProtocols: ["level1", "level2"],
    mediaStopAttempts: 1,
    mediaStopProtocol: "level1-direct",
    closeReason: "first_frame_timeout",
    videoTiming: { maximumCommandGapMs: 6800,
      outputGap: { milliseconds: 6800, startMs: 1200, endMs: 8000, commands: 1 } },
    audioFrames: 4,
    audioClearFrames: 2,
    audioAdtsFrames: 1,
    audioProtectedFrames: 1,
    foreignAudioFrames: 1,
  }, new Error("Timed out waiting for a fresh camera frame"));
  assert.match(summary, /model=T81A0 route=direct stage=first_frame cam_id=1 local_lookup_candidates=0 direct_lookup_candidates=0 alternate_lookup_candidates=0 data_datagrams=3 frame_headers=2 video_frames=0/);
  assert.match(summary, /video_output_frames=0 incomplete_access_units=0 incomplete_access_unit_bytes=0 foreign_video_frames=0 data_types=0,2 commands=1700,1103 frame_shapes=1700:1:64:0,1103:0:32:2 sequence_gaps=1 sequence_restarts=0 duplicate_datagrams=0 stale_datagrams=0 parser_resyncs=0 parser_blocked=true pending_bytes=17 video_results=none video_codec=h264 video_nal_types=7,8,5 codec_bootstrap=ready/);
  assert.match(summary, /battery_history=not-reported/);
  assert.match(summary, /video_command_gap_ms=6800 video_output_gap_ms=6800 video_output_gap_start_ms=1200 video_output_gap_end_ms=8000 video_output_gap_commands=1/);
  assert.match(summary, /audio_frames=4 audio_clear_frames=2 audio_adts_frames=1 audio_protected_frames=1 foreign_audio_frames=1/);
  assert.match(summary, /media_start_attempts=2 media_start_protocols=level1,level2 media_stop_attempts=1 media_stop_protocol=level1-direct/);
  assert.match(summary, /close_reason=first_frame_timeout/);
  assert.equal(summary.includes("PRIVATE"), false);
});

test("uses a self-parented camera as its own PPCS peer and blocks a missing parent", () => {
  const [selfParented, missingParent] = parseMegaInventory({ devices: [
    {
      device_sn: "self-parented", parent_sn: "self-parented", device_model: "T84A1", device_type: 151,
      device_channel: 0, category: "eufy_security", p2p_did: "direct-did", p2p_conn: "direct-connection",
    },
    {
      device_sn: "missing-parent", parent_sn: "absent-homebase", device_model: "T84A1", device_type: 151,
      device_channel: 0, category: "eufy_security", p2p_did: "direct-did", p2p_conn: "direct-connection",
    },
  ] });
  assert.ok(selfParented && missingParent);
  const devices = new Map([[selfParented.serial, selfParented], [missingParent.serial, missingParent]]);
  assert.deepEqual(ppcsStreamRoute(selfParented, devices), { peer: selfParented, homeBaseAttached: false });
  assert.equal(isPpcsStreamSupported(missingParent, devices, new Set([missingParent.serial])), false);
});


test("invalidates omitted effective mode only when the guard mode changes and preserves zeros", async () => {
  const [station] = parseMegaInventory({ devices: [{ device_sn: "synthetic", device_model: "T8030", device_type: 18, category: "eufy_security" }] });
  assert.ok(station);
  const known = { ...initialHomeBaseState(station, true), guardMode: 63, effectiveMode: 63, promptVolume: 5 };
  const observed = { ...stationState(18), guardMode: 0, effectiveMode: null, promptVolume: 0 };
  const changed = mergeHomeBaseState(known, observed);
  assert.equal(changed.guardMode, 0);
  assert.equal(changed.effectiveMode, null);
  assert.equal(changed.promptVolume, 0);
  assert.equal(mergeHomeBaseState(known, { ...observed, guardMode: 63 }).effectiveMode, 63);
  assert.equal(mergeHomeBaseState(changed, { ...observed, promptVolume: null }).promptVolume, 0);
  assert.equal(
    homeBaseReadLogSummary("T8030", { ...observed, guardMode: null }),
    "HomeBase state read ready: model=T8030 guard_mode=missing effective_mode=missing alarm_volume=valid",
  );
  await assert.rejects(confirmStationWrite("guardMode", 0, async () => undefined, async () => ({ ...observed, guardMode: null })), /did not confirm guardMode/);
});


test("SoloCam motion eligibility rejects neighbouring models and unowned or unready routes", () => {
  const device = { serial: "camera", model: "T8171", deviceType: 88, channel: 0,
    adminUserId: "fixture-admin", reads: { motionDetectionEnabled: true } };
  const route = { homeBaseAttached: false, peer: parseMegaInventory({ devices: [{ device_sn: "camera", device_model: "T8171", device_type: 88 }] })[0]! };
  assert.equal(supportsStandaloneMotionDetection(device, route, true), true);
  assert.equal(supportsStandaloneMotionDetection(device, route, false), false);
  assert.equal(supportsStandaloneMotionDetection(device, null, true), false);
  for (const change of [{ model: "T8170" }, { deviceType: 48 }, { channel: 1 }, { adminUserId: null }, { reads: {} }]) {
    assert.equal(supportsStandaloneMotionDetection({ ...device, ...change }, route, true), false);
  }
  assert.equal(supportsStandaloneMotionDetection(device, { ...route, homeBaseAttached: true }, true), false);
  assert.equal(supportsStandaloneMotionDetection(device, { ...route, peer: { ...route.peer, serial: "foreign" } }, true), false);
});

test("SoloCam tracking eligibility requires exact hardware, known state and a ready owned route", () => {
  const device = { serial: "camera", model: "T8171", deviceType: 88, channel: 0,
    adminUserId: "fixture-admin", reads: { aiTrackingEnabled: true } };
  const route = { homeBaseAttached: false, peer: parseMegaInventory({ devices: [{ device_sn: "camera", device_model: "T8171", device_type: 88 }] })[0]! };
  assert.equal(supportsStandaloneAiTracking(device, route, true), true);
  assert.equal(supportsStandaloneAiTracking({ ...device, reads: { aiTrackingEnabled: false } }, route, true), true);
  assert.equal(supportsStandaloneAiTracking(device, route, false), false);
  assert.equal(supportsStandaloneAiTracking(device, null, true), false);
  for (const change of [{ model: "T8170" }, { deviceType: 48 }, { channel: 1 }, { adminUserId: null }, { reads: {} }]) {
    assert.equal(supportsStandaloneAiTracking({ ...device, ...change }, route, true), false);
  }
  assert.equal(supportsStandaloneAiTracking(device, { ...route, homeBaseAttached: true }, true), false);
  assert.equal(supportsStandaloneAiTracking(device, { ...route, peer: { ...route.peer, serial: "foreign" } }, true), false);
});

test("SoloCam audio-recording eligibility rejects neighbouring models and unowned or unready routes", () => {
  const device = { serial: "camera", model: "T8171", deviceType: 88, channel: 0,
    adminUserId: "fixture-admin", reads: { audioRecordingEnabled: true } };
  const route = { homeBaseAttached: false, peer: parseMegaInventory({ devices: [{ device_sn: "camera", device_model: "T8171", device_type: 88 }] })[0]! };
  assert.equal(supportsStandaloneAudioRecording(device, route, true), true);
  assert.equal(supportsStandaloneAudioRecording(device, route, false), false);
  assert.equal(supportsStandaloneAudioRecording(device, null, true), false);
  for (const change of [{ model: "T8170" }, { deviceType: 48 }, { channel: 1 }, { adminUserId: null }, { reads: {} }]) {
    assert.equal(supportsStandaloneAudioRecording({ ...device, ...change }, route, true), false);
  }
  assert.equal(supportsStandaloneAudioRecording(device, { ...route, homeBaseAttached: true }, true), false);
  assert.equal(supportsStandaloneAudioRecording(device, { ...route, peer: { ...route.peer, serial: "foreign" } }, true), false);
});

test("SoloCam streaming-quality eligibility rejects neighbouring models and unowned or unready routes", () => {
  const device = { serial: "camera", model: "T8171", deviceType: 88, channel: 0,
    adminUserId: "fixture-admin", reads: { streamingQualityTier: 0 } };
  const route = { homeBaseAttached: false, peer: parseMegaInventory({ devices: [{ device_sn: "camera", device_model: "T8171", device_type: 88 }] })[0]! };
  assert.equal(supportsStandaloneStreamingQuality(device, route, true), true);
  assert.equal(supportsStandaloneStreamingQuality(device, route, false), false);
  assert.equal(supportsStandaloneStreamingQuality(device, null, true), false);
  for (const change of [{ model: "T8170" }, { deviceType: 48 }, { channel: 1 }, { adminUserId: null }, { reads: {} }, { reads: { streamingQualityTier: 4 } }, { reads: { streamingQualityTier: 1.5 } }]) {
    assert.equal(supportsStandaloneStreamingQuality({ ...device, ...change }, route, true), false);
  }
  assert.equal(supportsStandaloneStreamingQuality(device, { ...route, homeBaseAttached: true }, true), false);
  assert.equal(supportsStandaloneStreamingQuality(device, { ...route, peer: { ...route.peer, serial: "foreign" } }, true), false);
});

test("SoloCam pan eligibility admits only the tested model, type and owned standalone channel", () => {
  const device = { serial: "camera", model: "T8171", deviceType: 88, channel: 0, adminUserId: "fixture-admin" };
  const route = { homeBaseAttached: false, peer: parseMegaInventory({ devices: [{ device_sn: "camera", device_model: "T8171", device_type: 88 }] })[0]! };
  assert.equal(supportsStandalonePanControl(device, route, true), true);
  assert.equal(supportsStandalonePanControl(device, route, false), false);
  assert.equal(supportsStandalonePanControl(device, null, true), false);
  for (const change of [{ model: "T817L" }, { model: "T8171X" }, { deviceType: 10031 }, { channel: 1 }, { adminUserId: null }]) {
    assert.equal(supportsStandalonePanControl({ ...device, ...change }, route, true), false);
  }
  assert.equal(supportsStandalonePanControl(device, { ...route, homeBaseAttached: true }, true), false);
  assert.equal(supportsStandalonePanControl(device, { ...route, peer: { ...route.peer, serial: "foreign" } }, true), false);
});

test("complete inventory rows replace renamed cameras and station/channel bindings", () => {
  const initial = parseMegaInventory({ devices: [{ device_sn: "camera", device_model: "T8171", device_type: 88,
    category: "eufy_security", parent_sn: "camera", device_channel: 0, device_name: "Before",
    p2p_did: "direct-peer", p2p_conn: "direct-route", member: { admin_user_id: "old-owner" } }] })[0]!;
  const attached = parseMegaInventory({ devices: [{ device_sn: "camera", device_model: "T8171", device_type: 88,
    category: "eufy_security", parent_sn: "station", device_channel: 2, device_name: "After",
    member: { admin_user_id: "new-owner" } }] })[0]!;
  const merged = mergeInventoryMetadata(initial, attached);
  assert.equal(merged.parentSerial, "station"); assert.equal(merged.channel, 2);
  assert.equal(merged.name, "After"); assert.equal(merged.adminUserId, "new-owner");
  assert.equal(merged.p2pDid, null); assert.equal(merged.p2pConnection, null);
  assert.deepEqual(mergeInventoryMetadata(merged, initial), initial);
  assert.throws(() => mergeInventoryMetadata(initial, { ...attached, serial: "other" }), /ownership/);
});


test("stored SoloCam media admits only tested direct and HomeBase3 child1 routes", () => {
  const device = { serial: "camera", model: "T8171", deviceType: 88, channel: 1, adminUserId: "fixture-admin" };
  const peer = parseMegaInventory({ devices: [{ device_sn: "station", device_model: "T8030", device_type: 18 }] })[0]!;
  const route = { homeBaseAttached: true, peer };
  assert.equal(supportsSoloCamStoredRecordings(device, route, true), true);
  assert.equal(supportsSoloCamStoredRecordings(device, route, false), false);
  assert.equal(supportsSoloCamStoredRecordings(device, null, true), false);
  for (const change of [{ model: "T8170" }, { deviceType: 48 }, { channel: 0 }, { channel: 2 }, { adminUserId: null }]) {
    assert.equal(supportsSoloCamStoredRecordings({ ...device, ...change }, route, true), false);
  }
  assert.equal(supportsSoloCamStoredRecordings(device, { ...route, peer: { ...peer, model: "T8010" } }, true), false);
  assert.equal(supportsSoloCamStoredRecordings(device, { ...route, peer: { ...peer, serial: device.serial } }, true), false);
  assert.equal(supportsSoloCamStoredRecordings({ ...device, channel: 0 }, { homeBaseAttached: false, peer: { ...peer, serial: device.serial } }, true), true);
});


test("SoloCam HomeBase preset eligibility does not grant tracking or neighbouring topology support", () => {
  const device = { serial: "camera", model: "T8171", deviceType: 88, channel: 1,
    adminUserId: "fixture-admin", reads: { aiTrackingEnabled: true } };
  const route = { homeBaseAttached: true, peer: parseMegaInventory({ devices: [
    { device_sn: "station", device_model: "T8030", device_type: 18 },
  ] })[0]! };
  assert.equal(supportsSoloCamPresetControl(device, route, true), true);
  assert.equal(supportsStandaloneAiTracking(device, route, true), false);
  assert.equal(supportsSoloCamPresetControl(device, route, false), false);
  assert.equal(supportsSoloCamPresetControl(device, null, true), false);
  for (const change of [{ model: "T8172" }, { deviceType: 10031 }, { channel: 0 }, { channel: 2 }, { adminUserId: null }]) {
    assert.equal(supportsSoloCamPresetControl({ ...device, ...change }, route, true), false);
  }
  assert.equal(supportsSoloCamPresetControl(device, { ...route, peer: { ...route.peer, model: "T8010" } }, true), false);
  assert.equal(supportsSoloCamPresetControl(device, { ...route, peer: { ...route.peer, serial: "camera" } }, true), false);
});


test("C31 standalone presets require the exact type, owned channel and ready route", () => {
  const device = { serial: "camera", model: "T817L", deviceType: 10_031, channel: 0, adminUserId: "fixture-admin" };
  const route = { homeBaseAttached: false, peer: parseMegaInventory({ devices: [{ device_sn: "camera", device_model: "T817L", device_type: 10_031 }] })[0]! };
  assert.equal(supportsStandaloneC31Presets(device, route, true), true);
  assert.equal(supportsStandaloneC31Presets(device, route, false), false);
  assert.equal(supportsStandaloneC31Presets(device, null, true), false);
  for (const change of [{ model: "T8171" }, { model: "T817L121" }, { deviceType: 88 }, { channel: 1 }, { adminUserId: null }]) {
    assert.equal(supportsStandaloneC31Presets({ ...device, ...change }, route, true), false);
  }
  assert.equal(supportsStandaloneC31Presets(device, { ...route, homeBaseAttached: true }, true), false);
  assert.equal(supportsStandaloneC31Presets(device, { ...route, peer: { ...route.peer, serial: "foreign" } }, true), false);
  assert.equal(supportsSoloCamStoredRecordings(device, route, true), true);
  assert.equal(supportsStandaloneAiTracking({ ...device, reads: { aiTrackingEnabled: true } }, route, true), true);
});


test("C31 stored media requires the exact owned standalone ready route", () => {
  const device = { serial: "camera", model: "T817L", deviceType: 10_031, channel: 0, adminUserId: "fixture-admin" };
  const route = { homeBaseAttached: false, peer: parseMegaInventory({ devices: [
    { device_sn: "camera", device_model: "T817L", device_type: 10_031 },
  ] })[0]! };
  assert.equal(supportsSoloCamStoredRecordings(device, route, true), true);
  assert.equal(supportsSoloCamStoredRecordings(device, route, false), false);
  assert.equal(supportsSoloCamStoredRecordings(device, null, true), false);
  for (const change of [{ model: "T817L1" }, { deviceType: 88 }, { channel: 1 }, { adminUserId: null }]) {
    assert.equal(supportsSoloCamStoredRecordings({ ...device, ...change }, route, true), false);
  }
  assert.equal(supportsSoloCamStoredRecordings(device, { ...route, homeBaseAttached: true }, true), false);
  assert.equal(supportsSoloCamStoredRecordings(device, { ...route, peer: { ...route.peer, serial: "foreign" } }, true), false);
});


test("standalone C31 tracking requires known state and its exact owned ready route", () => {
  const device = { serial: "camera", model: "T817L", deviceType: 10_031, channel: 0,
    adminUserId: "fixture-admin", reads: { aiTrackingEnabled: true } };
  const route = { homeBaseAttached: false, peer: parseMegaInventory({ devices: [
    { device_sn: "camera", device_model: "T817L", device_type: 10_031 },
  ] })[0]! };
  assert.equal(supportsStandaloneAiTracking(device, route, true), true);
  assert.equal(supportsStandaloneAiTracking({ ...device, reads: { aiTrackingEnabled: false } }, route, true), true);
  assert.equal(supportsStandaloneAiTracking(device, route, false), false);
  assert.equal(supportsStandaloneAiTracking(device, null, true), false);
  for (const change of [{ model: "T817L121" }, { deviceType: 88 }, { channel: 1 }, { adminUserId: null }, { reads: {} }]) {
    assert.equal(supportsStandaloneAiTracking({ ...device, ...change }, route, true), false);
  }
  assert.equal(supportsStandaloneAiTracking(device, { ...route, homeBaseAttached: true }, true), false);
  assert.equal(supportsStandaloneAiTracking(device, { ...route, peer: { ...route.peer, serial: "foreign" } }, true), false);
});


test("C31 quality reads select its active composite mode without reusing numeric SoloCam reads", () => {
  const config = (quality: unknown) => Buffer.from(JSON.stringify({ cur_mode: 0, mode_0: { quality }, mode_1: { quality: 3 } })).toString("base64");
  const read = (value: unknown, type = 10_031, model = "T817L") => safeInventoryReads([
    { param_type: 2730, param_value: value }, { param_type: 1020, param_value: "3" },
  ], type, model, true).streamingQualityTier;
  for (const quality of [0, 2, 3]) assert.equal(read(config(quality)), quality);
  for (const value of [0, "0", "invalid", config(4), config(true), Buffer.from(JSON.stringify({ mode_0: { quality: 3 } })).toString("base64")]) {
    assert.equal(read(value), undefined);
  }
  assert.equal(read(config(2), 121), undefined);
  assert.equal(read(config(2), 10_031, "T817L-neighbor"), undefined);
});

test("C31 streaming quality admits only exact owned standalone known native choices", () => {
  const device = { serial: "fixture-c31", model: "T817L", deviceType: 10_031, channel: 0,
    adminUserId: "fixture-admin", reads: { streamingQualityTier: 0 } };
  const route = { homeBaseAttached: false, peer: parseMegaInventory({ devices: [{ device_sn: device.serial, device_model: "T817L", device_type: 10_031 }] })[0]! };
  for (const quality of [0, 2, 3]) assert.equal(supportsStandaloneStreamingQuality({ ...device, reads: { streamingQualityTier: quality } }, route, true), true);
  for (const change of [{ model: "T817L-neighbor" }, { deviceType: 121 }, { channel: 1 }, { adminUserId: null }, { reads: {} }, { reads: { streamingQualityTier: 1 } }]) {
    assert.equal(supportsStandaloneStreamingQuality({ ...device, ...change }, route, true), false);
  }
  assert.equal(supportsStandaloneStreamingQuality(device, route, false), false);
  assert.equal(supportsStandaloneStreamingQuality(device, null, true), false);
  assert.equal(supportsStandaloneStreamingQuality(device, { ...route, homeBaseAttached: true }, true), false);
  assert.equal(supportsStandaloneStreamingQuality(device, { ...route, peer: { ...route.peer, serial: "foreign" } }, true), false);
});


test("C31 motion reads and direct control eligibility preserve exact model and topology boundaries", () => {
  const params = [{ param_type: 6040, param_value: "0" }, { param_type: 1011, param_value: "1" }];
  assert.equal(safeInventoryReads(params, 10_031, "T817L", true).motionDetectionEnabled, false);
  assert.equal(safeInventoryReads(params, 10_031, "T817L-neighbor").motionDetectionEnabled, true);
  const device = { serial: "fixture-c31", model: "T817L", deviceType: 10_031, category: "eufy_security", channel: 0,
    adminUserId: "fixture-admin", reads: { motionDetectionEnabled: true, nightVisionMode: 0 } };
  const route = { homeBaseAttached: false, peer: parseMegaInventory({ devices: [{ device_sn: device.serial, device_model: "T817L", device_type: 10_031 }] })[0]! };
  for (const supports of [supportsStandaloneMotionDetection, supportsStandaloneNightVision]) {
    assert.equal(supports(device, route, true), true);
    assert.equal(supports(device, route, false), false);
    for (const change of [{ model: "T817L-neighbor" }, { deviceType: 121 }, { channel: 1 }, { adminUserId: null }, { reads: {} }]) {
      assert.equal(supports({ ...device, ...change }, route, true), false);
    }
    assert.equal(supports(device, { ...route, homeBaseAttached: true }, true), false);
    assert.equal(supports(device, { ...route, peer: { ...route.peer, serial: "foreign" } }, true), false);
  }
});


test("C31 standalone privacy switch cannot replace attached enablement or admit neighboring devices", () => {
  const params = [{ param_type: 6250, param_value: "1" }, { param_type: 2001, param_value: "1" }];
  assert.equal(safeInventoryReads(params, 10_031, "T817L", true).enabled, false);
  assert.equal(safeInventoryReads(params, 10_031, "T817L").enabled, true);
  assert.equal(safeInventoryReads(params, 121, "T817L", true).enabled, true);
  assert.equal(safeInventoryReads(params, 10_031, "T817L121", true).enabled, true);
  const device = (parent: string) => parseMegaInventory({ devices: [{ device_sn: "fixture-c31", device_model: "T817L", device_type: 10_031, device_channel: 0, station_sn: parent, params }] })[0]!;
  assert.equal(device("fixture-c31").reads.enabled, false);
  assert.equal(device("fixture-homebase").reads.enabled, true);
});


test("C31 recording audio prefers its native switch only for the verified standalone profile", () => {
  const params = [{ param_type: 6012, param_value: "0" }, { param_type: 1288, param_value: "0" }];
  assert.equal(safeInventoryReads(params, 10_031, "T817L", true).audioRecordingEnabled, false);
  assert.equal(safeInventoryReads(params, 10_031, "T817L").audioRecordingEnabled, true);
  const device = { serial: "fixture-c31", model: "T817L", deviceType: 10_031, channel: 0,
    adminUserId: "fixture-admin", reads: { audioRecordingEnabled: true } };
  const route = { homeBaseAttached: false, peer: parseMegaInventory({ devices: [{ device_sn: device.serial, device_model: "T817L", device_type: 10_031 }] })[0]! };
  assert.equal(supportsStandaloneAudioRecording(device, route, true), true);
  assert.equal(supportsStandaloneAudioRecording(device, { ...route, homeBaseAttached: true }, true), false);
  for (const change of [{ model: "T817L121" }, { deviceType: 121 }, { channel: 1 }, { adminUserId: null }, { reads: {} }]) {
    assert.equal(supportsStandaloneAudioRecording({ ...device, ...change }, route, true), false);
  }
});


test("inventory separates private custom names from pseudonymized guard-mode diagnostics", () => {
  const [station, camera] = parseMegaInventory({ devices: [
    { device_sn: "fixture-station", device_model: "T8030", device_type: 18, params: [
      { param_type: 1256, param_value: '{"modes":[{"mode":3,"title":"Private mode","detail":"DO-NOT-RETAIN"}]}' },
      { param_type: 1256, param_value: '{"id":5}' },
    ] },
    { device_sn: "fixture-camera", device_model: "T8144", device_type: 1 },
  ] });
  assert.equal(station?.guardModeMetadataStructure, "{modes:[{mode:num:3,field1:text1,field2:text2}]}");
  assert.deepEqual(station?.guardModeNames, { 3: "Private mode" });
  assert.equal(camera?.guardModeMetadataStructure, undefined);
  assert.doesNotMatch(JSON.stringify(station), /DO-NOT-RETAIN/);
});

test("stream failure summaries preserve optional sequence evidence before the error", () => {
  const sequenceChannels = "t2:rx=500-102/4,ac=500-500/1,st=100-102/3,behind=398-400,run=3/3";
  const summary = ppcsStreamLogSummary("T8144", null, {
    camId: 0, dataDatagrams: 4, frameHeaders: 0, videoFrames: 0, sequenceChannels,
  }, new Error("fixture failure"));
  assert.ok(summary.includes(`battery_history=not-reported sequence_channels=${sequenceChannels} error=`));
});


test("T8425 timed light requires its exact owned direct route without changing legacy families", () => {
  const device = parseMegaInventory({ devices: [{ device_sn: "cam", device_model: "T8425", device_type: 47,
    category: "eufy_security", device_channel: 0, member: { admin_user_id: "admin" }, params: [] }] })[0]!;
  const direct = { homeBaseAttached: false, peer: device as MegaInventoryDevice };
  assert.equal(supportsTimedCameraLight(device, direct), true);
  assert.equal(cameraLightControlProtocol(device, direct), "timed-json");
  for (const changed of [{ model: "T8425121" }, { deviceType: 48 }, { channel: 1 },
    { serial: "" }, { serial: " " }, { adminUserId: null }, { adminUserId: " " }]) {
    assert.equal(supportsTimedCameraLight({ ...device, ...changed }, direct), false);
    assert.equal(cameraLightControlProtocol({ ...device, ...changed }, direct), null);
  }
  const { model: _model, ...missingModel } = device;
  assert.equal(supportsTimedCameraLight(missingModel, direct), false);
  assert.equal(cameraLightControlProtocol(missingModel, direct), null);
  for (const route of [null, undefined, { ...direct, homeBaseAttached: true },
    { ...direct, peer: { ...device, serial: "other" } as MegaInventoryDevice }]) {
    assert.equal(supportsTimedCameraLight(device, route), false);
    assert.equal(cameraLightControlProtocol(device, route), null);
  }
  for (const deviceType of [151, 10005]) {
    assert.equal(supportsTimedCameraLight({ deviceType }), true);
    assert.equal(supportsTimedCameraLight({ deviceType }, direct), true);
    assert.equal(cameraLightControlProtocol({ deviceType }), "timed-json");
  }
});

test("T8425 siren eligibility refuses unverified model and ownership combinations", () => {
  const device = parseMegaInventory({ devices: [{ device_sn: "cam", device_model: "T8425", device_type: 47,
    category: "eufy_security", device_channel: 0, member: { admin_user_id: "admin" }, params: [] }] })[0]!;
  const direct = { homeBaseAttached: false, peer: device as MegaInventoryDevice };
  assert.equal(supportsCameraSiren(device, direct), true);
  for (const changed of [{ model: "T8425121" }, { deviceType: 48 }, { channel: 1 }, { adminUserId: null }]) {
    assert.equal(supportsCameraSiren({ ...device, ...changed }, direct), false);
  }
  const { model: _model, ...missingModel } = device;
  assert.equal(supportsCameraSiren(missingModel, direct), false);
  assert.equal(supportsCameraSiren(device, null), false);
  assert.equal(supportsCameraSiren(device, { ...direct, homeBaseAttached: true }), false);
  assert.equal(supportsCameraSiren(device, { ...direct, peer: { ...device, serial: "other" } as MegaInventoryDevice }), false);
});


test("primary-only inventory retains charging days only within the same device binding", () => {
  const raw = { device_sn: "camera", device_model: "T8113-Z", device_type: 8, category: "eufy_security",
    parent_sn: "base", device_channel: 1, member: { admin_user_id: "owner" } };
  const existing = parseMegaInventory({ devices: [{ ...raw, charging_days: 44,
    params: [{ param_type: 1011, param_value: "1" }] }] })[0]!;
  const fresh = parseMegaInventory({ devices: [{ ...raw,
    params: [{ param_type: 1011, param_value: "0" }] }] })[0]!;
  assert.equal(mergeInventoryMetadata(existing, fresh, true).reads.lastChargingDays, 44);
  assert.equal(mergeInventoryMetadata(existing, fresh, true).reads.motionDetectionEnabled, false);
  assert.equal(mergeInventoryMetadata(existing, fresh).reads.lastChargingDays, undefined);
  const reset = parseMegaInventory({ devices: [{ ...raw, charging_days: 0 }] })[0]!;
  assert.equal(mergeInventoryMetadata(existing, reset).reads.lastChargingDays, 0);
  for (const changed of [{ parent_sn: "other" }, { device_channel: 2 },
    { device_model: "T8113-V" }, { device_type: 14 }, { member: { admin_user_id: "other" } }]) {
    const rebound = parseMegaInventory({ devices: [{ ...raw, ...changed }] })[0]!;
    assert.equal(mergeInventoryMetadata(existing, rebound, true).reads.lastChargingDays, undefined);
  }
});


test("T8442 startup outcome distinguishes a result scalar from an unobserved reply", () => {
  const base = { camId: 1, dataDatagrams: 3, frameHeaders: 4, videoFrames: 0, mediaStartAcknowledged: 1 };
  const absent = ppcsStreamLogSummary("T8442", null, base);
  assert.match(absent, /media_start_acked=1 media_start_low_power=0 media_start_result=unknown/);
  const rejected = ppcsStreamLogSummary("T8442", null, { ...base, mediaStartResult: -117, mediaStartLowPower: 1 });
  assert.match(rejected, /media_start_acked=1 media_start_low_power=1 media_start_result=-117/);
  assert.match(ppcsStreamLogSummary("T8442", null, { ...base, mediaStartResult: 0 }), /media_start_result=0/);
});


test("membership authority keeps numeric roles strict and never infers the signed-in member from the primary owner", () => {
  for (const role of [undefined, null, true, "1", "2", {}, [], 1.5]) {
    const [row] = parseMegaInventory({ devices: [{ device_sn: "synthetic", device_model: "T8113-Z",
      member: { admin_user_id: "owner", member_type: role } }] });
    assert.equal(row!.memberUserId, undefined);
    assert.equal(row!.memberType, undefined);
  }
  const [row] = parseMegaInventory({ devices: [{ device_sn: "synthetic", device_model: "T8113-Z",
    member: { admin_user_id: "owner", member_user_id: "delegated", member_type: 1 } }] });
  assert.equal(row!.adminUserId, "owner");
  assert.equal(row!.memberUserId, "delegated");
  assert.equal(row!.memberType, 1);
});


test("attached E30 motion uses its HomeBase bit and the outdoor override", () => {
  for (const enabled of [false, true]) {
    const params = [{ param_type: 1011, param_value: Number(enabled) }, { param_type: 6040, param_value: Number(!enabled) }];
    assert.equal(safeInventoryReads(params, 88, "T8171", false).motionDetectionEnabled, enabled);
    assert.equal(safeInventoryReads(params, 88, "T8171", false).t8171OutdoorMode, false);
    assert.equal(safeInventoryReads(params, 88, "T8171", true).motionDetectionEnabled, !enabled);
    assert.equal(safeInventoryReads([...params, { param_type: 6271, param_value: 1 }], 88, "T8171", false).motionDetectionEnabled, !enabled);
    assert.equal(safeInventoryReads([...params, { param_type: 6271, param_value: 2 }], 88, "T8171", false).motionDetectionEnabled, undefined);
  }
});


test("attached E30 motion rejects unknown, unowned and neighbouring routes", () => {
  const device = { serial: "camera", parentSerial: "base", model: "T8171", deviceType: 88, channel: 1,
    adminUserId: "fixture-admin", reads: { motionDetectionEnabled: false, t8171OutdoorMode: false } };
  const peer = parseMegaInventory({ devices: [{ device_sn: "base", device_model: "T8030", device_type: 18 }] })[0]!;
  const route = { homeBaseAttached: true, peer };
  assert.equal(supportsAttachedT8171MotionDetection(device, route, true), true);
  for (const change of [{ model: "T8171X" }, { deviceType: 87 }, { channel: -1 }, { channel: 32 }, { channel: 1.5 },
    { parentSerial: "other" }, { serial: "base" }, { adminUserId: null }, { reads: {} },
    { reads: { motionDetectionEnabled: true, t8171OutdoorMode: true } }, { reads: { motionDetectionEnabled: true } }]) {
    assert.equal(supportsAttachedT8171MotionDetection({ ...device, ...change }, route, true), false);
  }
  for (const candidate of [null, { ...route, homeBaseAttached: false }, { ...route, peer: { ...peer, model: "T8010" } },
    { ...route, peer: { ...peer, deviceType: 0 } }]) assert.equal(supportsAttachedT8171MotionDetection(device, candidate, true), false);
  assert.equal(supportsAttachedT8171MotionDetection(device, route, false), false);
});


test("attached E30 motion does not accept ambiguous native branch or state rows", () => {
  for (const duplicate of [1011, 6271]) {
    const params = [{ param_type: 1011, param_value: 1 }, { param_type: 6271, param_value: 0 },
      { param_type: duplicate, param_value: 0 }];
    assert.equal(safeInventoryReads(params, 88, "T8171", false).motionDetectionEnabled, undefined);
  }
});


test("plain T8113 audio requires a valid selected HB2 child and ready transport", () => {
  const device = { serial: "fixture-camera", model: "T8113", deviceType: 8, channel: 2, adminUserId: "fixture-admin" };
  const peer = { serial: "fixture-station", model: "T8010", deviceType: 0 } as MegaInventoryDevice;
  const route = { homeBaseAttached: true, peer };
  assert.equal(supportsCameraLiveAudio(device, route, true), true);
  assert.equal(supportsCameraLiveAudio(device, route, false), false);
  for (const change of [{ channel: 32 }, { channel: -1 }, { channel: 1.5 }, { channel: null }, { adminUserId: null }, { deviceType: 7 }]) {
    assert.equal(supportsCameraLiveAudio({ ...device, ...change }, route, true), false);
  }
});


test("prefers each record's app connection servers and bounds the legacy fallback", () => {
  const [station, child] = parseMegaInventory({ devices: [
    { device_sn: "station", app_conn: " app-servers ", p2p_conn: "legacy-servers" },
    { device_sn: "child", parent_sn: "station", app_conn: "child-app-servers", p2p_conn: "child-legacy-servers" },
  ] });
  assert.equal(station?.p2pConnection, "app-servers");
  assert.equal(child?.p2pConnection, "child-app-servers");

  for (const app of [undefined, null, "", "   ", 42, {}, "a".repeat(513)]) {
    const [device] = parseMegaInventory({ devices: [{ device_sn: "station", app_conn: app, p2p_conn: " legacy-servers " }] });
    assert.equal(device?.p2pConnection, "legacy-servers");
  }
  for (const legacy of [undefined, null, "", "  ", 42, {}, "p".repeat(513)]) {
    const [device] = parseMegaInventory({ devices: [{ device_sn: "station", app_conn: "", p2p_conn: legacy }] });
    assert.equal(device?.p2pConnection, null);
  }
  const [bounded] = parseMegaInventory({ devices: [{ device_sn: "station", app_conn: "a".repeat(512), p2p_conn: "legacy" }] });
  assert.equal(bounded?.p2pConnection, "a".repeat(512));
});
