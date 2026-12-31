/**
 * Evaluates all four core product-family lookups from Mega inventory.
 *
 * The provider owns inventory and PPCS readiness. Family-specific rules here
 * keep camera admission, dummy batteries, and station topology explicit.
 * These decisions contain no current parameter values. They gate which
 * normalized camera, station, and standalone-sensor paths Home Assistant may use.
 */

import type { CameraCapability, CameraCapabilityManifest, CameraEventProfileDecision, CapabilityMatrixRow, DeviceCapabilityManifest, DetectionKind } from "../domain/types.js";
import { CAMERA_CAPABILITY_CORE, catalogueIntegrationStatus, hasMainsBatterySentinel, KNOWN_CAMERA_DEVICE_TYPES, megaDeviceRole, NON_CAMERA_DEVICE_TYPES } from "./camera-capability-core.js";
import type { CoreCapabilityEntry } from "./device-capability-core.js";
import { DOORBELL_CAPABILITY_CORE } from "./doorbell-capability-core.js";
import { HOMEBASE_CAPABILITY_CORE, HOMEBASE_DEVICE_TYPES } from "./homebase-capability-core.js";
import { ENTRY_SENSOR_HEALTH_CAPABILITY_CORE, SENSOR_CAPABILITY_CORE, SENSOR_DEVICE_TYPES } from "./sensor-capability-core.js";
import { GENERATED_CAMERA_EVENT_PROFILES, type CameraEventProfileId } from "./devices/generated-catalogue.js";
import { isE50 } from "./e50-profile.js";
import { isT8442Camera } from "./t8442-profile.js";
import { CARE_MONITOR_CAPABILITY_ROWS, isCareBabyMonitor } from "./care-monitor.js";

/** Inventory shape sufficient for baseline family recognition. */
export interface CapabilityInventoryRow {
  readonly serial: string;
  readonly model: string;
  readonly category: string | null;
  readonly deviceType: number | null;
  readonly paramTypes: readonly number[];
}

/** Route and admission facts already decided by the gateway provider. */
export interface DeviceCapabilityOptions {
  readonly homeBaseSupported: boolean;
  readonly homeBaseGuardModeSupported: boolean;
  readonly homeBaseRouteReady: boolean;
  readonly doorbellSupported: boolean;
  readonly cameraStreamSupported: boolean;
}

/** Match both catalogued Wall Light Cam S4 names so neither falls through to a generic rule. */
function isT86C1Family(model: string): boolean {
  return ["T86C1", "T86C1121"].includes(model.toUpperCase());
}

/** Check the existing camera admission boundary before offering camera paths. */
export function isSupportedCameraType(device: { readonly category: string | null; readonly model: string; readonly deviceType: number | null }): boolean {
  if (device.category !== "eufy_security") return false;

  // The E50 uses its own passive profile before any generic camera path.
  if (device.model.toUpperCase() === "T8180" || device.deviceType === 315) return false;

  if (device.model.toUpperCase() === "T8215" || device.deviceType === 97) {
    return device.model.toUpperCase() === "T8215" && device.deviceType === 97;
  }
  if (device.model.toUpperCase() === "T8404" || device.deviceType === 314) {
    return device.model.toUpperCase() === "T8404" && device.deviceType === 314;
  }
  if (device.model.toUpperCase() === "T8442" || device.deviceType === 46) return isT8442Camera(device);

  // Neither the untested T86C1121 alias nor another numeric type may borrow the tested pair.
  if (isT86C1Family(device.model) || device.deviceType === 298) {
    return device.model.toUpperCase() === "T86C1" && device.deviceType === 298;
  }
  if (megaDeviceRole(device.deviceType) !== "camera") return false;

  if (device.deviceType === 37) return device.model.toUpperCase() === "T8422";
  if (device.deviceType === 111) return device.model.toUpperCase() === "T86P2";
  if (device.deviceType === 10008) return device.model.toUpperCase() === "T8W11C";

  // Type 95 is also declared for T8224 without hardware confirmation, so only
  // the reported T8223 pairing may cross the existing camera boundary.
  return device.deviceType !== 95 || catalogueIntegrationStatus(device.model, device.deviceType) === "ready_to_test";
}

type ResolvedCameraEventProfile = CameraEventProfileDecision & { readonly profile: CameraEventProfileId };

const CAMERA_EVENT_PROFILES: Readonly<Record<CameraEventProfileId, readonly DetectionKind[]>> = {
  "motion-person-pet-vehicle-sound": ["motion", "person", "pet", "vehicle", "sound"],
};

/**
 * Match a reviewed binding to the current route observation.
 * An absent binding leaves the legacy projection and diagnostic shape in place.
 */
export function resolveCameraEventProfile(
  device: Pick<CapabilityInventoryRow, "category" | "model" | "deviceType">,
  homeBaseAttached: boolean | null | undefined,
): ResolvedCameraEventProfile | null {
  if (device.category !== "eufy_security") return null;
  const model = device.model.toUpperCase();
  const binding = GENERATED_CAMERA_EVENT_PROFILES.find((entry) =>
    entry.model === model && entry.deviceType === device.deviceType && entry.connection === "direct");
  if (!binding || !isSupportedCameraType(device)) return null;
  const reason = homeBaseAttached === false ? "matched"
    : homeBaseAttached === true ? "route_mismatch" : "route_unresolved";
  return { profile: binding.profile, reason };
}

/**
 * Limit detection entities to the reviewed model and route profiles.
 *
 * Unknown identities and unresolved routes retain the legacy list, except for
 * the T86C1. It offers its confirmed kinds through a HomeBase 3 and none on any
 * other route. The attached S120 only removes its unsupported package sensors.
 * Other detection kinds keep their existing exposure and are not newly qualified
 * by this profile.
 * These declarations describe available event kinds, not successful detections.
 */
export function cameraDetectionKinds(
  device: Pick<CapabilityInventoryRow, "category" | "model" | "deviceType">,
  homeBaseAttached: boolean | null | undefined,
  eventProfile = resolveCameraEventProfile(device, homeBaseAttached),
  peer?: Pick<CapabilityInventoryRow, "category" | "model" | "deviceType">,
): DetectionKind[] | undefined {
  if (eventProfile?.reason === "matched") return [...CAMERA_EVENT_PROFILES[eventProfile.profile]];
  if (device.category !== "eufy_security") return undefined;
  const model = device.model.toUpperCase();
  if (isT86C1Family(model)) {
    // An empty list creates no sensors. Leaving it out would create all of them.
    // Motion stays listed because gateway state turns it on for person and pet.
    return isSupportedCameraType(device) && homeBaseAttached === true && peer?.category === "eufy_security"
      && peer.model === "T8030" && peer.deviceType === 18 ? ["motion", "person", "pet", "vehicle"] : [];
  }
  if (isT8442Camera(device)) {
    if (homeBaseAttached === true) return ["motion", "person", "pet", "vehicle", "sound"];
    return ["motion", "person", "pet", "vehicle"];
  }
  if (model === "T81A0" && device.deviceType === 10005 && homeBaseAttached === true) {
    return ["motion", "person", "stranger", "pet", "vehicle", "dog", "crying", "sound"];
  }
  if (homeBaseAttached !== false) return undefined;
  if ((model === "T8420" || model === "T8420X") && device.deviceType === 3) return ["motion"];
  if ((model === "T8410C" || model === "T8410C21") && device.deviceType === 31) {
    return ["motion", "person", "pet", "crying", "sound"];
  }
  if ((model === "T8224" && device.deviceType === 96)
    || (model === "T8422" && device.deviceType === 37)
    || (model === "T8404" && device.deviceType === 314)
    || (model === "T8W11C" && device.deviceType === 10008)) return ["motion", "person"];
  return undefined;
}

/** Build one camera's shape-only manifest from reported inventory and route facts. */
export function describeCameraCapabilities(device: CapabilityInventoryRow, options: {
  readonly doorbellSupported: boolean;
  readonly streamSupported: boolean;
  readonly routeReady?: boolean;
  readonly homeBaseAttached?: boolean;
  readonly standaloneNightVisionSupported?: boolean;
  readonly e50EventPictures?: boolean;
  readonly eventProfile?: CameraEventProfileDecision | null;
}): CameraCapabilityManifest {
  if (isCareBabyMonitor(device)) {
    const matrix: CapabilityMatrixRow[] = [
      { id: "camera.retained_image", family: "image", kind: "media", reportedParamIds: [], deviceEvidence: "gateway-baseline", gatewaySupport: "implemented", offerable: true, note: "Attributed care event images use the existing retained-picture pipeline." },
      { id: "camera.live_video", family: "video", kind: "media", reportedParamIds: [], deviceEvidence: "gateway-baseline", gatewaySupport: "implemented", offerable: options.streamSupported, note: "Default-off exact E21 direct live-view trial. Hardware remains unconfirmed." },
    ];
    return { serial: device.serial, model: device.model, deviceType: device.deviceType, acceptedAsCamera: true,
      reviewCandidate: false, peerRouteReady: options.routeReady ?? options.streamSupported, reason: "exact-e21-profile",
      capabilities: [{ id: "retainedImage", kind: "image", unit: null, evidence: "gateway" },
        ...(options.streamSupported ? [{ id: "liveVideo", kind: "stream", unit: null, evidence: "ppcs-route" } as const] : [])],
      matrix, unmappedParamIds: device.paramTypes.slice(0, 128), unmappedParamCount: device.paramTypes.length };
  }
  const e50 = isE50(device);
  const acceptedAsCamera = e50 || isSupportedCameraType(device);
  const reason = e50 ? "exact-e50-profile" : acceptedAsCamera ? "supported-camera-type"
    : device.category !== "eufy_security" ? "non-security-category"
      : KNOWN_CAMERA_DEVICE_TYPES.has(device.deviceType ?? -1) ? "catalogued-camera-type"
        : "unrecognized-camera-type";
  const capabilities: CameraCapability[] = [];
  const mainsSentinel = hasMainsBatterySentinel(device.model) || isT8442Camera(device);
  if (acceptedAsCamera) {
    if (!e50) capabilities.push({ id: "motion", kind: "event", unit: null, evidence: "gateway" });
    capabilities.push({ id: "person", kind: "event", unit: null, evidence: "gateway" });
    if (!e50 || options.e50EventPictures) capabilities.push({ id: "retainedImage", kind: "image", unit: null, evidence: "gateway" });
    if (!e50 && options.doorbellSupported) capabilities.push({ id: "doorbellPress", kind: "event", unit: null, evidence: "gateway" });
    if (!e50 && options.streamSupported) capabilities.push({ id: "liveVideo", kind: "stream", unit: null, evidence: "ppcs-route" });

    // Inventory carries only the existence of this battery read. Fresh values
    // and Home Assistant reporting remain separate work.
    if (device.paramTypes.includes(1101) && !mainsSentinel) {
      capabilities.push({ id: "batteryLevel", kind: "measurement", unit: "%", evidence: "inventory-param" });
      if (device.paramTypes.includes(2111)) capabilities.push({ id: "batteryCharging", kind: "state", unit: null, evidence: "inventory-param" });
      if (device.paramTypes.includes(1198)) capabilities.push({ id: "batteryHealth", kind: "measurement", unit: "%", evidence: "inventory-param" });
      if (device.paramTypes.includes(1138)) capabilities.push({ id: "batteryTemperature", kind: "measurement", unit: "°C", evidence: "inventory-param" });
    }
  }
  const observed = new Set(device.paramTypes);
  const peerRouteReady = options.routeReady ?? options.streamSupported;
  const matrix = CAMERA_CAPABILITY_CORE.map((entry) => {
    const row = evaluateCoreEntry(entry, observed, acceptedAsCamera, peerRouteReady, mainsSentinel);
    if (e50 && entry.family !== "battery" && entry.id !== "person_detection.person_event") return { ...row, offerable: false };
    return entry.id === "camera.night_vision" && options.homeBaseAttached !== true && options.standaloneNightVisionSupported !== true
      ? { ...row, offerable: false }
      : row;
  });
  if (e50 && options.e50EventPictures) matrix.push({
    id: "camera.retained_image", family: "image", kind: "media", reportedParamIds: [],
    deviceEvidence: "gateway-baseline", gatewaySupport: "implemented", offerable: true,
    note: "Opt-in pictures from attributed standalone person alerts. Hardware remains unconfirmed.",
  });
  const mapped = new Set(CAMERA_CAPABILITY_CORE.flatMap(({ evidenceParamIds }) => evidenceParamIds));
  const unmapped = device.paramTypes.filter((id) => !mapped.has(id));
  const unmappedParamIds = unmapped.slice(0, 128);

  // Battery IDs occur on accessories too. Unknown camera review needs two
  // camera-specific media signals and a live peer route.
  const cameraReadEvidence = Number(observed.has(1004)) + Number(observed.has(1056));
  const reviewCandidate = !acceptedAsCamera && device.category === "eufy_security"
    && !NON_CAMERA_DEVICE_TYPES.has(device.deviceType ?? -1)
    && peerRouteReady && cameraReadEvidence >= 2;
  return { serial: device.serial, model: device.model, deviceType: device.deviceType, acceptedAsCamera, reviewCandidate, peerRouteReady, reason, capabilities, matrix, unmappedParamIds, unmappedParamCount: unmapped.length,
    ...(options.eventProfile ? { eventProfile: options.eventProfile } : {}) };
}

/** Return one manifest for each recognized non-camera or doorbell family. */
export function describeDeviceCapabilities(device: CapabilityInventoryRow, options: DeviceCapabilityOptions): DeviceCapabilityManifest[] {
  if (isCareBabyMonitor(device)) {
    return [{
      serial: device.serial,
      model: device.model,
      deviceType: device.deviceType,
      family: "sensor",
      recognized: true,
      supported: true,
      matrix: CARE_MONITOR_CAPABILITY_ROWS,
      unmappedParamCount: device.paramTypes.length,
    }];
  }
  if (device.category !== "eufy_security") return [];
  const manifests: DeviceCapabilityManifest[] = [];
  if (SENSOR_DEVICE_TYPES.has(device.deviceType ?? -1)) {
    manifests.push(describeSensorFamily(device));
  }
  if (HOMEBASE_DEVICE_TYPES.has(device.deviceType ?? -1)) {
    manifests.push(describeHomeBaseFamily(device, options));
  }
  if (options.doorbellSupported) {
    const camera = describeCameraCapabilities(device, {
      doorbellSupported: true,
      streamSupported: options.cameraStreamSupported,
    });
    const press = DOORBELL_CAPABILITY_CORE.map((entry) => evaluateCoreEntry(entry, new Set(device.paramTypes), camera.acceptedAsCamera, false));
    manifests.push({
      serial: device.serial,
      model: device.model,
      deviceType: device.deviceType,
      family: "doorbell",
      recognized: true,
      supported: camera.acceptedAsCamera,
      matrix: [...camera.matrix, ...press],
      unmappedParamCount: camera.unmappedParamCount,
    });
  }
  return manifests;
}

function describeHomeBaseFamily(
  device: CapabilityInventoryRow,
  options: DeviceCapabilityOptions,
): DeviceCapabilityManifest {
  const discovered = device.deviceType === 0 && device.model.startsWith("T8010");
  const supported = options.homeBaseSupported || discovered;
  const manifest = describeCoreFamily(
    "homebase",
    device,
    HOMEBASE_CAPABILITY_CORE,
    supported,
    options.homeBaseRouteReady,
  );
  if (options.homeBaseSupported) return manifest;
  const homeBase2Capabilities = new Set([
    "homebase.available",
    "homebase.camera_route",
    "homebase.guard_mode",
    "homebase.guard_mode_write",
    "homebase.effective_mode",
    "homebase.sd_storage",
  ]);
  return {
    ...manifest,
    matrix: manifest.matrix.map((row) => ({
      ...row,
      offerable: discovered
        && (options.homeBaseGuardModeSupported
          ? homeBase2Capabilities.has(row.id)
          : ["homebase.available", "homebase.camera_route"].includes(row.id))
        && row.offerable,
    })),
  };
}

function describeSensorFamily(device: CapabilityInventoryRow): DeviceCapabilityManifest {
  const observed = new Set(device.paramTypes);
  const motionType = device.deviceType === 10 || device.deviceType === 127;
  const entrySensor = device.model === "T8900" && device.deviceType === 2;
  const catalogue = [...SENSOR_CAPABILITY_CORE, ...(entrySensor ? ENTRY_SENSOR_HEALTH_CAPABILITY_CORE : [])];
  const supported = motionType || [1101, 1550, 1551, ...(entrySensor ? [1131, 1552] : [])].some((id) => observed.has(id));
  const mapped = new Set(catalogue.flatMap(({ evidenceParamIds }) => evidenceParamIds));
  const matrix = catalogue.map((entry) => {
    if (entry.id === "sensor.motion_event" && !motionType) {
      return { ...evaluateCoreEntry(entry, observed, false, false), deviceEvidence: "requires-live-proof" as const };
    }
    return evaluateCoreEntry(entry, observed, supported, false);
  });
  return {
    serial: device.serial,
    model: device.model,
    deviceType: device.deviceType,
    family: "sensor",
    recognized: true,
    supported,
    matrix,
    unmappedParamCount: device.paramTypes.filter((id) => !mapped.has(id)).length,
  };
}

function describeCoreFamily(
  family: "sensor" | "homebase",
  device: CapabilityInventoryRow,
  catalogue: readonly CoreCapabilityEntry[],
  supported: boolean,
  routeReady: boolean,
): DeviceCapabilityManifest {
  const observed = new Set(device.paramTypes);
  const mapped = new Set(catalogue.flatMap(({ evidenceParamIds }) => evidenceParamIds));
  return {
    serial: device.serial,
    model: device.model,
    deviceType: device.deviceType,
    family,
    recognized: true,
    supported,
    matrix: catalogue.map((entry) => evaluateCoreEntry(entry, observed, supported, routeReady)),
    unmappedParamCount: device.paramTypes.filter((id) => !mapped.has(id)).length,
  };
}

function evaluateCoreEntry(
  entry: CoreCapabilityEntry,
  observed: ReadonlySet<number>,
  supported: boolean,
  routeReady: boolean,
  suppressBattery = false,
): CapabilityMatrixRow {
  const reportedParamIds = entry.evidenceParamIds.filter((id) => observed.has(id));
  let deviceEvidence: CapabilityMatrixRow["deviceEvidence"];
  if (suppressBattery && entry.family === "battery") deviceEvidence = "suppressed-sentinel";
  else if (reportedParamIds.length > 0) deviceEvidence = "reported-param";
  else if (entry.requiresRoute && routeReady) deviceEvidence = "ready-route";
  else if (entry.requiresRoute) deviceEvidence = entry.evidenceParamIds.length > 0 ? "not-reported" : "requires-live-proof";
  else if (supported && (entry.evidenceParamIds.length === 0 || entry.baselineWithoutParam)) deviceEvidence = "gateway-baseline";
  else deviceEvidence = entry.evidenceParamIds.length > 0 ? "not-reported" : "requires-live-proof";
  return {
    id: entry.id,
    family: entry.family,
    kind: entry.kind,
    reportedParamIds,
    deviceEvidence,
    gatewaySupport: entry.gatewaySupport,
    offerable: supported && entry.gatewaySupport === "implemented"
      && (!entry.requiresRoute || routeReady)
      && ["reported-param", "gateway-baseline", "ready-route"].includes(deviceEvidence),
    note: entry.note ?? null,
  };
}

function safeModel(value: string): string {
  return /^T[0-9A-Z-]{3,12}$/.test(value) ? value : "unknown";
}

/** Group camera evidence and HA admission decisions without private fields. */
export function cameraCapabilityLogSummaries(manifests: readonly CameraCapabilityManifest[]): { count: number; message: string }[] {
  const groups = new Map<string, { count: number; message: string }>();
  for (const manifest of manifests) {
    const reportedReads = manifest.matrix.filter(({ deviceEvidence, kind }) => kind === "read" && deviceEvidence === "reported-param");
    const unimplementedReads = reportedReads.filter(({ gatewaySupport }) => gatewaySupport === "reference-only");
    const supported = manifest.matrix.filter(({ offerable }) => offerable);
    const battery = manifest.matrix.find(({ id }) => id === "battery.level")?.deviceEvidence;
    const admission = manifest.acceptedAsCamera ? "known-camera-type"
      : manifest.reviewCandidate ? "review-camera-like"
        : manifest.reason === "non-security-category" ? "excluded-category"
          : manifest.reason === "catalogued-camera-type" ? "catalogued-camera"
            : "unrecognized-type";
    const message = [
      `model=${safeModel(manifest.model)}`,
      `device_type=${manifest.deviceType ?? "missing"}`,
      `admission=${admission}`,
      `ha_adapter=${manifest.acceptedAsCamera ? "camera" : "none"}`,
      `accepted=${manifest.acceptedAsCamera}`,
      `review_candidate=${manifest.reviewCandidate}`,
      `peer_route_ready=${manifest.peerRouteReady}`,
      `media_supported=${manifest.matrix.find(({ id }) => id === "camera.live_stream")?.offerable === true}`,
      `battery_read=${battery === "reported-param" ? "reported" : battery === "suppressed-sentinel" ? "suppressed" : "missing"}`,
      `reported_reads=${reportedReads.length}`,
      `reported_core=${reportedReads.map(({ id }) => id).join(",") || "none"}`,
      `not_yet_implemented=${unimplementedReads.map(({ id }) => id).join(",") || "none"}`,
      `gateway_offerable=${supported.map(({ id }) => id).join(",") || "none"}`,
      `unmapped_params=${manifest.unmappedParamCount}`,
    ].join(" ");
    const prior = groups.get(message);
    groups.set(message, { count: (prior?.count ?? 0) + 1, message });
  }
  return [...groups.values()];
}

/** Group product-family decisions without names, serials, or raw values. */
export function deviceCapabilityLogSummaries(manifests: readonly DeviceCapabilityManifest[]): { count: number; message: string }[] {
  const groups = new Map<string, { count: number; message: string }>();
  for (const manifest of manifests) {
    const reported = manifest.matrix.filter(({ deviceEvidence }) => deviceEvidence === "reported-param");
    const unimplemented = reported.filter(({ gatewaySupport }) => gatewaySupport === "reference-only");
    const offerable = manifest.matrix.filter(({ offerable: allowed }) => allowed).map(({ id }) => id);
    const haAdapter = manifest.supported
      ? manifest.family === "homebase" ? "homebase" : manifest.family === "sensor" ? "sensor" : "camera-doorbell"
      : "none";
    const admission = manifest.supported ? "known-supported-type"
      : manifest.family === "sensor" ? "needs-sensor-adapter" : "unverified-station-protocol";
    const message = [
      `family=${manifest.family}`,
      `model=${safeModel(manifest.model)}`,
      `device_type=${manifest.deviceType ?? "missing"}`,
      `admission=${admission}`,
      `ha_adapter=${haAdapter}`,
      `recognized=${manifest.recognized}`,
      `supported=${manifest.supported}`,
      `route_ready=${manifest.matrix.some(({ deviceEvidence }) => deviceEvidence === "ready-route")}`,
      `reported_core=${reported.map(({ id }) => id).join(",") || "none"}`,
      `not_yet_implemented=${unimplemented.map(({ id }) => id).join(",") || "none"}`,
      `gateway_offerable=${offerable.join(",") || "none"}`,
      `unmapped_params=${manifest.unmappedParamCount}`,
    ].join(" ");
    const prior = groups.get(message);
    groups.set(message, { count: (prior?.count ?? 0) + 1, message });
  }
  return [...groups.values()];
}
