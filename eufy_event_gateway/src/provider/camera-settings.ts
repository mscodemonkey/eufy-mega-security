/**
 * Defines reviewed sensitivity, live quality, chime and opt-in camera settings for exact routes.
 * The provider owns leases, network reads and state publication. This module
 * owns native mappings and the single-write confirmation lifecycle consumed
 * by HTTP, PPCS and the Home Assistant settings boundary.
 */
import type { ModelControlRoute } from "./model-control-trials.js";
import { isS340LiveQualityRoute, readS340LiveQuality } from "./s340-live-quality.js";

/** Closed absolute requests never carry arbitrary native command identifiers. */
export type CameraSettingChange =
  | { readonly setting: "cameraEnabled"; readonly value: boolean }
  | { readonly setting: "audioRecording"; readonly value: boolean }
  | { readonly setting: "aiTracking"; readonly value: boolean }
  | { readonly setting: "streamingQuality"; readonly value: number }
  | { readonly setting: "motionSensitivity"; readonly value: number }
  | { readonly setting: "motionDetection"; readonly value: boolean }
  | { readonly setting: "lightBrightness"; readonly value: number }
  | { readonly setting: "manualFloodlight"; readonly value: boolean }
  | { readonly setting: "homebaseChime"; readonly value: boolean };

/** Native parameter and encoding selected only for a reviewed model and topology. */
export interface CameraSettingProfile {
  readonly readParam: number;
  readonly command: number;
  readonly form: "binary" | "payload" | "control" | "manual-light" | "attached-light" | "motion-control" | "solo-sensitivity" | "solo-quality" | "attached-quality" | "privacy" | "attached-privacy" | "attached-audio" | "attached-tracking";

  /** Require authenticated opt-in while the exact transport awaits hardware confirmation. */
  readonly experimental?: true;

  /** Least-sensitive first; absent for boolean controls. */
  readonly ladder?: readonly number[];
}

const INVERTED_2C = [192, 118, 72, 46, 30, 20, 14] as const;

/**
 * Carries a privacy-safe failure category for one settings operation.
 * The provider owns dispatch state; HTTP and HA consume this request-lifetime
 * error without retaining vendor exceptions, payloads or credential material.
 */
export class CameraSettingError extends Error {
  constructor(readonly code: "unavailable" | "busy" | "outcome_unknown") {
    super(code === "busy" ? "Wait for other camera operations to finish"
      : code === "outcome_unknown" ? "Setting outcome is unknown; check the Eufy app before retrying"
      : "Camera setting unavailable");
  }
}

/** Reject malformed bodies before provider authority or network work is used; JSON duplicate keys are last-wins. */
export function parseCameraSettingChange(value: unknown): CameraSettingChange {
  if (!value || typeof value !== "object" || Object.getPrototypeOf(value) !== Object.prototype) throw new SyntaxError("Invalid camera setting");
  const row = value as Record<string, unknown>;
  if (Object.keys(row).length !== 2 || !Object.hasOwn(row, "setting") || !Object.hasOwn(row, "value")) throw new SyntaxError("Invalid camera setting");
  if (row.setting === "streamingQuality" && typeof row.value === "number" && Number.isInteger(row.value) && row.value >= 0 && row.value <= 3) return { setting: row.setting, value: row.value };
  if (row.setting === "lightBrightness" && typeof row.value === "number" && Number.isInteger(row.value) && row.value >= 1 && row.value <= 100) return { setting: row.setting, value: row.value };
  if ((row.setting === "cameraEnabled" || row.setting === "audioRecording" || row.setting === "aiTracking" || row.setting === "homebaseChime" || row.setting === "manualFloodlight" || row.setting === "motionDetection") && typeof row.value === "boolean") return { setting: row.setting, value: row.value };
  if (row.setting === "motionSensitivity" && typeof row.value === "number" && Number.isInteger(row.value) && row.value >= 1 && row.value <= 7) {
    return { setting: row.setting, value: row.value };
  }
  throw new SyntaxError("Invalid camera setting");
}

function nativeProfile(model: string, type: number | null, standalone: boolean, setting: CameraSettingChange["setting"]): CameraSettingProfile | null {
  if (model === "T8171" && type === 88 && !standalone) {
    if (setting === "cameraEnabled") return { readParam: 6250, command: 1350, form: "attached-privacy", experimental: true };
    if (setting === "audioRecording") return { readParam: 1288, command: 1350, form: "attached-audio", experimental: true };
    if (setting === "aiTracking") return { readParam: 6016, command: 1700, form: "attached-tracking", experimental: true };
  }
  if (setting === "audioRecording" || setting === "aiTracking") return null;
  if (setting === "cameraEnabled" && model === "T8417" && type === 105 && standalone) return { readParam: 6250, command: 1350, form: "privacy" };
  if (setting === "cameraEnabled") return model === "T8110" && type === 10035
    ? standalone ? { readParam: 6250, command: 1350, form: "privacy" }
      : { readParam: 1035, command: 1035, form: "binary", experimental: true } : null;
  if (setting === "streamingQuality" && model === "T8170" && type === 48 && !standalone) {
    return { readParam: 2730, command: 1350, form: "attached-quality" };
  }
  if (setting === "streamingQuality") return standalone && model === "T8134" && type === 63
    ? { readParam: 1020, command: 1700, form: "solo-quality" } : null;
  if (setting === "motionSensitivity" && standalone && model === "T8134" && type === 63) {
    return { readParam: 6070, command: 1700, form: "solo-sensitivity", ladder: [1, 2, 3, 4, 5, 6, 7] };
  }
  const floodlight = standalone && ((model === "T8425" && type === 47) || (model === "T8426" && type === 87));
  if (setting === "motionDetection") return floodlight ? { readParam: 6040, command: 1700, form: "motion-control" } : null;
  if (setting === "motionSensitivity" && floodlight) return { readParam: 6041, command: 1700, form: "motion-control", ladder: [1, 2, 3, 4, 5] };
  if (setting === "manualFloodlight" && !standalone && model === "T8113-Z" && type === 8) {
    return { readParam: 1400, command: 1400, form: "attached-light", experimental: true };
  }
  if (setting === "manualFloodlight") return standalone && model === "T8426" && type === 87 ? { readParam: 1400, command: 1700, form: "manual-light" } : null;
  if (setting === "lightBrightness") return standalone && ((model === "T8425" && type === 47) || (model === "T8426" && type === 87))
    ? { readParam: 1401, command: 1401, form: "binary" } : null;
  if (setting === "homebaseChime") return !standalone && model === "T8210" && type === 7 ? { readParam: 1702, command: 1702, form: "binary" } : null;
  if (standalone) return model === "T817L" && type === 10031 ? { readParam: 6041, command: 1700, form: "control", ladder: [1, 2, 3] } : null;
  if (model === "T8113-Z" && type === 8) return { readParam: 1210, command: 1210, form: "binary", ladder: INVERTED_2C };
  if (model === "T8160-C" && type === 19) return { readParam: 1210, command: 1210, form: "binary", ladder: [1, 2, 3, 4, 5, 6, 7] };
  if (model === "T8210" && type === 7) return { readParam: 1276, command: 1350, form: "payload", ladder: [1, 2, 3, 4, 5] };
  if (model === "T8171" && type === 88) return { readParam: 1276, command: 1350, form: "payload", ladder: [1, 2, 3, 4, 5, 6, 7] };
  return null;
}

/** Admit exact reviewed transport families, excluding nearby model variants; the provider owns opt-in and account gates. */
export function cameraSettingProfile(route: ModelControlRoute, setting: CameraSettingChange["setting"]): CameraSettingProfile | null {
  if (route.model === "T8110" && setting === "cameraEnabled" && route.homeBaseAttached) {
    return route.deviceType === 10035 && !route.selfPeer && route.peerModel === "T8030"
      && Number.isInteger(route.channel) && route.channel! >= 1 && route.channel! <= 255
      ? nativeProfile(route.model, route.deviceType, false, setting) : null;
  }
  if (route.model === "T8171" && ["cameraEnabled", "audioRecording", "aiTracking"].includes(setting)) {
    return route.deviceType === 88 && route.homeBaseAttached && !route.selfPeer && route.peerModel === "T8030"
      && route.channel === 1 ? nativeProfile(route.model, route.deviceType, false, setting) : null;
  }
  if ((route.model === "T8170" || route.deviceType === 48) && setting === "streamingQuality"
    && !isS340LiveQualityRoute(route)) return null;
  if (route.model === "T8417" && (route.homeBaseAttached || !route.selfPeer || route.channel !== 0
    || route.peerModel !== "T8417" || (route.peerDeviceType !== undefined && route.peerDeviceType !== 105))) return null;
  if (route.model === "T8134" && route.peerModel !== "T8134") return null;
  if (!Number.isInteger(route.channel) || route.channel! < 0 || route.channel! > 255) return null;
  if (route.homeBaseAttached && !route.selfPeer && route.peerModel === "T8010"
    && route.model === "T8113-Z" && route.deviceType === 8 && setting === "motionSensitivity") {
    const profile = nativeProfile(route.model, route.deviceType, false, setting);
    return profile ? { ...profile, experimental: true } : null;
  }
  if (route.homeBaseAttached ? route.selfPeer || route.peerModel !== "T8030" : !route.selfPeer || route.channel !== 0) return null;
  return nativeProfile(route.model, route.deviceType, !route.homeBaseAttached, setting);
}

/** Read only a parameter present exactly once in this observation, never a mirrored value or default. */
export function readCameraSetting(
  params: readonly { readonly param_type: number; readonly param_value: unknown }[],
  model: string, type: number | null, standalone: boolean, setting: CameraSettingChange["setting"],
): number | boolean | undefined {
  const profile = nativeProfile(model, type, standalone, setting);
  if (profile?.form === "attached-quality") return readS340LiveQuality(params)?.quality;

  // The T8426 parser reads the same override in inventory when attached.
  // It uses a different write path, which has no attached control profile.
  const readParam = profile?.readParam ?? (setting === "manualFloodlight" && model === "T8426" && type === 87 ? 1400 : undefined);
  if (readParam === undefined) return undefined;
  const rows = params.filter(row => row.param_type === readParam);
  if (rows.length !== 1) return undefined;
  const raw = rows[0]!.param_value;
  const value = typeof raw === "string" && /^(0|[1-9][0-9]*)$/.test(raw) ? Number(raw) : raw;
  if (typeof value !== "number" || !Number.isSafeInteger(value)) return undefined;
  if (setting === "cameraEnabled") return value === 0 || value === 1 ? value === 0 : undefined;
  if (setting === "audioRecording") return value === 0 || value === 1 ? value === 0 : undefined;
  if (setting === "aiTracking") return value === 0 || value === 1 ? value === 1 : undefined;
  if (setting === "streamingQuality") return value >= 0 && value <= 3 ? value : undefined;
  if (setting === "homebaseChime" || setting === "manualFloodlight" || setting === "motionDetection") return value === 0 || value === 1 ? value === 1 : undefined;
  if (setting === "lightBrightness") return value >= 1 && value <= 100 ? value : undefined;
  const index = profile?.ladder?.indexOf(value) ?? -1;
  return index >= 0 ? index + 1 : undefined;
}

/** Convert one validated HA step to native bytes, rejecting profile-specific excess values. */
export function cameraSettingWireValue(profile: CameraSettingProfile, change: CameraSettingChange): number {
  parseCameraSettingChange(change);
  if (change.setting === "cameraEnabled") {
    if (profile.readParam === 1035 && profile.command === 1035 && profile.form === "binary"
      && profile.experimental === true && !profile.ladder) return change.value ? 0 : 1;
    if (profile.readParam !== 6250 || profile.command !== 1350 || !["privacy", "attached-privacy"].includes(profile.form) || profile.ladder) throw new CameraSettingError("unavailable");
    return change.value ? 0 : 1;
  }
  if (change.setting === "audioRecording") {
    if (profile.readParam !== 1288 || profile.command !== 1350 || profile.form !== "attached-audio" || profile.ladder) throw new CameraSettingError("unavailable");
    return change.value ? 0 : 1;
  }
  if (change.setting === "aiTracking") {
    if (profile.readParam !== 6016 || profile.command !== 1700 || profile.form !== "attached-tracking" || profile.ladder) throw new CameraSettingError("unavailable");
    return change.value ? 1 : 0;
  }
  if (change.setting === "streamingQuality") {
    if (profile.form === "attached-quality" && profile.readParam === 2730 && profile.command === 1350 && !profile.ladder) return change.value;
    if (profile.readParam !== 1020 || profile.command !== 1700 || profile.form !== "solo-quality" || profile.ladder) throw new CameraSettingError("unavailable");
    return change.value;
  }
  if (change.setting === "motionDetection") {
    if (profile.readParam !== 6040 || profile.command !== 1700 || profile.form !== "motion-control" || profile.ladder) throw new CameraSettingError("unavailable");
    return change.value ? 1 : 0;
  }
  if (change.setting === "manualFloodlight") {
    const standalone = profile.command === 1700 && profile.form === "manual-light";
    const attached = profile.command === 1400 && profile.form === "attached-light" && profile.experimental === true;
    if (profile.readParam !== 1400 || (!standalone && !attached) || profile.ladder) throw new CameraSettingError("unavailable");
    return change.value ? 1 : 0;
  }
  if (change.setting === "homebaseChime") {
    if (profile.readParam !== 1702 || profile.ladder) throw new CameraSettingError("unavailable");
    return change.value ? 1 : 0;
  }
  if (change.setting === "lightBrightness") {
    if (profile.readParam !== 1401 || profile.command !== 1401 || profile.form !== "binary" || profile.ladder) throw new CameraSettingError("unavailable");
    return change.value;
  }
  const value = profile.ladder?.[change.value - 1];
  if (value === undefined) throw new SyntaxError("Unsupported sensitivity step for this model");
  return value;
}

/** Injected operation boundaries keep readback/no-replay tests independent of real devices. */
export interface ConfirmedCameraSettingOperation {

  /** Require presence in this specific fresh observation, returning undefined for omission. */
  readonly read: () => Promise<number | boolean | undefined>;

  /** Call onDispatch immediately before the single native send, after final ownership checks. */
  readonly write: (onDispatch: () => void) => Promise<void>;
  readonly check: () => void;
  readonly invalidate: () => void;
  readonly signal?: AbortSignal;

  /** Absolute epoch-millisecond deadline; HA allows a longer HTTP timeout. */
  readonly deadline: number;
  readonly wait?: () => Promise<void>;

  /** Absolute light writes require a new device notification even when the cloud mirror already matches. */
  readonly alwaysWrite?: true;
}

/** Submit once from a fresh baseline, retaining confirmed state on every clean rejection. */
export async function runConfirmedCameraSetting(operation: ConfirmedCameraSettingOperation, expected: number | boolean): Promise<void> {
  let dispatched = false;
  const check = (): void => {
    operation.check();
    if (Date.now() >= operation.deadline || (!dispatched && operation.signal?.aborted)) throw new CameraSettingError("unavailable");
  };
  const bounded = async <T>(work: Promise<T>): Promise<T> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([work, new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new CameraSettingError("unavailable")), Math.max(1, operation.deadline - Date.now()));
      })]);
    } finally { if (timer) clearTimeout(timer); }
  };
  try {
    check(); const baseline = await bounded(operation.read()); check();
    if (baseline === undefined) throw new CameraSettingError("unavailable");
    if (baseline === expected && operation.alwaysWrite !== true) return;
    await bounded(operation.write(() => { check(); if (operation.deadline - Date.now() < 20_000) throw new CameraSettingError("unavailable"); dispatched = true; }));
    check();
    if (!dispatched) throw new CameraSettingError("unavailable");
    for (let attempt = 0; attempt < 12; attempt++) {
      if (attempt) await bounded(operation.wait?.() ?? new Promise(resolve => setTimeout(resolve, 2_000)));
      check(); const value = await bounded(operation.read()); check();
      if (value === expected) return;
    }
    throw new CameraSettingError("outcome_unknown");
  } catch (error) {
    if (dispatched) { operation.invalidate(); throw new CameraSettingError("outcome_unknown"); }
    throw error instanceof SyntaxError || error instanceof CameraSettingError ? error : new CameraSettingError("unavailable");
  }
}
