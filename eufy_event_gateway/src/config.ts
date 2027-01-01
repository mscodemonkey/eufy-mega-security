/**
 * Defines the process configuration boundary for the standalone gateway.
 *
 * Docker, the Home Assistant app supervisor, and local shells all provide
 * strings. This module is the one place that parses those strings into typed
 * ports, paths, provider selections, credentials, and media limits. Every
 * downstream component receives the result of this validation rather than
 * re-reading `process.env`, which keeps configuration policy testable and
 * prevents the HTTP and Eufy layers from drifting apart.
 */
import { resolve } from "node:path";
import { parseHomeBaseAddresses, type HomeBaseAddress } from "./provider/homebase-address.js";

/** Fully validated settings used by the running gateway process. */
export interface GatewayConfig {
  readonly host: string;
  readonly port: number;
  readonly dataDirectory: string;
  readonly provider: "eufy" | "simulated";
  readonly streamGraceMilliseconds: number;
  readonly maxStreamSeconds: number;
  readonly apiToken: string | null;

  /** Enable the Home Assistant Supervisor ingress boundary only inside its app runtime. */
  readonly supervisorIngress?: boolean;

  /** Optional per-station LAN destinations, with existing peer authentication retained. */
  readonly homeBaseLocalAddresses?: readonly HomeBaseAddress[];

  /** Opt-in private evidence session; requires bearer authentication even on loopback. */
  readonly captureFailedEventImages: boolean;

  /** Retained for saved configuration. This retired option never changes picture authentication. */
  readonly experimentalEventImageRequest: boolean;

  /** Default-off exact-record thumbnail recovery on the observed HomeBase 3 route. */
  readonly experimentalHomeBaseEventImages: boolean;

  /** Default-off use of picture links in attributed standalone E50 person alerts. */
  readonly experimentalE50EventPictures: boolean;

  /** Default-off exact-visit familiar-name recovery on the observed doorbell history route. */
  readonly experimentalHomeBaseEventNames: boolean;

  /** Default-off official-model control trials, requiring bearer authentication. */
  readonly experimentalModelControls: boolean;

  /** Default-off single recovery of an acknowledged silent HB2 child start. */
  readonly experimentalHb2StartupRecovery: boolean;

  /** Default-off single recovery of a stalled T8171 start without a decodable frame. */
  readonly experimentalT8171StartupRecovery: boolean;

  /** Default-off single recovery for the reported T8210 on HomeBase 3 wait timeout. */
  readonly experimentalT8210Hb3StartupRecovery: boolean;

  /** Default-off E30 MQTT state and controls, requiring bearer authentication. */
  readonly experimentalE30Locks: boolean;
  readonly experimentalLockControl: boolean;

  /** Default-off, consented NVR video trials. Normal capabilities remain unchanged. */
  readonly experimentalNvrLive: boolean;

  /** Default-off exact T8420 keyless live-start trial, requiring bearer authentication. */
  readonly experimentalT8420Live: boolean;

  /** Explicit opt-in for one background read-only NVR mode connection. */
  readonly experimentalNvrModeObserver: boolean;

  /** Separate default-off physical NVR control trials, each requiring explicit observation consent. */
  readonly experimentalNvrControls: boolean;

  /** Default-off native standalone doorbell video test, requiring private-media consent. */
  readonly experimentalDoorbellRtc: boolean;

  /** Default-off owner-account portal RTC clip, isolated from normal media routes. */
  readonly experimentalGeneralRtc: boolean;

  /** Default-off browser microphone path on the exact standalone C31. */
  readonly experimentalC31LiveTalkback?: boolean;

  /** Default-off browser microphone path for the T8210 paired to a HomeBase 2. */
  readonly experimentalHb2LiveTalkback?: boolean;

  /** Default-off download of existing cloud recordings with explicit private-media consent. */
  readonly experimentalCloudRecordings: boolean;

  /** Default-off fixed 1080p output for diagnosing H.265 viewer reconfiguration drops. */
  readonly experimentalFixedH265Resolution: boolean;

  /** Default-off half-rate H.265 conversion of at most 720 lines for hosts that cannot keep up. */
  readonly experimentalLowCpuH265Conversion: boolean;

  /** Default-off six-second live-view jitter buffer for the qualified S340/HomeBase 3 route. */
  readonly experimentalS340SmoothLive: boolean;

  /** Fixed regional service selection, never an arbitrary credential target. */
  readonly experimentalNvrRegion: "auto" | "us" | "eu" | "ie";
  readonly eufy: {
    readonly username: string | null;
    readonly password: string | null;
    readonly country: string;
    readonly verifyCode?: string;
  };
}

/**
 * Reads gateway settings from an environment-like object.
 *
 * @param environment Values to read. Tests pass a plain object here so they
 * can exercise validation without modifying the process environment.
 * @returns Normalized paths, numbers, provider selection, and credentials.
 * @throws Error when a public listener has no API token or a numeric setting
 * is not a positive integer.
 */
export function loadConfig(environment: NodeJS.ProcessEnv = process.env): GatewayConfig {
  const provider = environment.EUFY_GATEWAY_PROVIDER === "simulated" ? "simulated" : "eufy";
  const verifyCode = nonEmpty(environment.EUFY_VERIFY_CODE);
  const host = environment.EUFY_GATEWAY_HOST ?? "127.0.0.1";
  const apiToken = nonEmpty(environment.EUFY_GATEWAY_API_TOKEN);
  const experimentalEventImageRequest = captureBoolean(environment.EUFY_GATEWAY_EXPERIMENTAL_EVENT_IMAGE_REQUEST, "EUFY_GATEWAY_EXPERIMENTAL_EVENT_IMAGE_REQUEST");
  const experimentalHomeBaseEventNames = captureBoolean(environment.EUFY_GATEWAY_EXPERIMENTAL_HOMEBASE_EVENT_NAMES, "EUFY_GATEWAY_EXPERIMENTAL_HOMEBASE_EVENT_NAMES");
  if (experimentalHomeBaseEventNames && !apiToken) throw new Error("Experimental HomeBase name recovery requires EUFY_GATEWAY_API_TOKEN");
  const experimentalHomeBaseEventImages = captureBoolean(environment.EUFY_GATEWAY_EXPERIMENTAL_HOMEBASE_EVENT_IMAGES, "EUFY_GATEWAY_EXPERIMENTAL_HOMEBASE_EVENT_IMAGES");
  if (experimentalHomeBaseEventImages && !apiToken) throw new Error("Experimental HomeBase picture recovery requires EUFY_GATEWAY_API_TOKEN");
  const e50PicturesVariable = "EUFY_GATEWAY_EXPERIMENTAL_E50_EVENT_PICTURES";
  const experimentalE50EventPictures = captureBoolean(environment[e50PicturesVariable], e50PicturesVariable);
  if (experimentalE50EventPictures && !apiToken) throw new Error("Experimental E50 event pictures require EUFY_GATEWAY_API_TOKEN");
  const captureFailedEventImages = captureBoolean(environment.EUFY_GATEWAY_CAPTURE_FAILED_EVENT_IMAGES);
  const experimentalModelControls = captureBoolean(environment.EUFY_GATEWAY_EXPERIMENTAL_MODEL_CONTROLS, "EUFY_GATEWAY_EXPERIMENTAL_MODEL_CONTROLS");
  const experimentalHb2StartupRecovery = captureBoolean(environment.EUFY_GATEWAY_EXPERIMENTAL_HB2_STARTUP_RECOVERY, "EUFY_GATEWAY_EXPERIMENTAL_HB2_STARTUP_RECOVERY");
  if (experimentalHb2StartupRecovery && !apiToken) throw new Error("Experimental HB2 startup recovery requires EUFY_GATEWAY_API_TOKEN");
  const experimentalT8171StartupRecovery = captureBoolean(environment.EUFY_GATEWAY_EXPERIMENTAL_T8171_STARTUP_RECOVERY, "EUFY_GATEWAY_EXPERIMENTAL_T8171_STARTUP_RECOVERY");
  if (experimentalT8171StartupRecovery && !apiToken) throw new Error("Experimental T8171 startup recovery requires EUFY_GATEWAY_API_TOKEN");
  const t8210RecoveryVariable = "EUFY_GATEWAY_EXPERIMENTAL_T8210_HB3_STARTUP_RECOVERY";
  const experimentalT8210Hb3StartupRecovery = captureBoolean(environment[t8210RecoveryVariable], t8210RecoveryVariable);
  if (experimentalT8210Hb3StartupRecovery && !apiToken) throw new Error("Experimental T8210 HomeBase 3 startup recovery requires EUFY_GATEWAY_API_TOKEN");
  const experimentalE30Locks = captureBoolean(environment.EUFY_GATEWAY_EXPERIMENTAL_E30_LOCKS, "EUFY_GATEWAY_EXPERIMENTAL_E30_LOCKS");
  if (experimentalE30Locks && !apiToken) throw new Error("Experimental E30 locks require EUFY_GATEWAY_API_TOKEN");
  const experimentalLockControl = captureBoolean(environment.EUFY_GATEWAY_EXPERIMENTAL_LOCK_CONTROL, "EUFY_GATEWAY_EXPERIMENTAL_LOCK_CONTROL");
  if (experimentalLockControl && !apiToken) throw new Error("Experimental lock control requires EUFY_GATEWAY_API_TOKEN");
  const experimentalDoorbellRtc = captureBoolean(environment.EUFY_GATEWAY_EXPERIMENTAL_DOORBELL_RTC, "EUFY_GATEWAY_EXPERIMENTAL_DOORBELL_RTC");
  if (experimentalDoorbellRtc && !apiToken) throw new Error("Experimental doorbell video requires EUFY_GATEWAY_API_TOKEN");
  const experimentalGeneralRtc = captureBoolean(environment.EUFY_GATEWAY_EXPERIMENTAL_GENERAL_RTC, "EUFY_GATEWAY_EXPERIMENTAL_GENERAL_RTC");
  if (experimentalGeneralRtc && !apiToken) throw new Error("Experimental general video requires EUFY_GATEWAY_API_TOKEN");
  const experimentalC31LiveTalkback = captureBoolean(environment.EUFY_GATEWAY_EXPERIMENTAL_C31_LIVE_TALKBACK, "EUFY_GATEWAY_EXPERIMENTAL_C31_LIVE_TALKBACK");
  const experimentalHb2LiveTalkback = captureBoolean(environment.EUFY_GATEWAY_EXPERIMENTAL_HB2_LIVE_TALKBACK, "EUFY_GATEWAY_EXPERIMENTAL_HB2_LIVE_TALKBACK");
  if ((experimentalC31LiveTalkback || experimentalHb2LiveTalkback) && !apiToken) throw new Error("Live talkback requires EUFY_GATEWAY_API_TOKEN");
  const experimentalCloudRecordings = captureBoolean(environment.EUFY_GATEWAY_EXPERIMENTAL_CLOUD_RECORDINGS, "EUFY_GATEWAY_EXPERIMENTAL_CLOUD_RECORDINGS");
  if (experimentalCloudRecordings && !apiToken) throw new Error("Experimental cloud recordings require EUFY_GATEWAY_API_TOKEN");
  const experimentalNvrControls = captureBoolean(environment.EUFY_GATEWAY_EXPERIMENTAL_NVR_CONTROLS, "EUFY_GATEWAY_EXPERIMENTAL_NVR_CONTROLS");
  if (experimentalNvrControls && !apiToken) throw new Error("Experimental NVR controls require EUFY_GATEWAY_API_TOKEN");
  const experimentalT8420Live = captureBoolean(environment.EUFY_GATEWAY_EXPERIMENTAL_T8420_LIVE, "EUFY_GATEWAY_EXPERIMENTAL_T8420_LIVE");
  if (experimentalT8420Live && !apiToken) throw new Error("Experimental T8420 live video requires EUFY_GATEWAY_API_TOKEN");
  const experimentalNvrLive = captureBoolean(environment.EUFY_GATEWAY_EXPERIMENTAL_NVR_LIVE, "EUFY_GATEWAY_EXPERIMENTAL_NVR_LIVE");
  const experimentalNvrModeObserver = captureBoolean(environment.EUFY_GATEWAY_EXPERIMENTAL_NVR_MODE_OBSERVER, "EUFY_GATEWAY_EXPERIMENTAL_NVR_MODE_OBSERVER");
  if (experimentalNvrModeObserver && !apiToken) throw new Error("Experimental NVR mode observation requires EUFY_GATEWAY_API_TOKEN");
  const experimentalFixedH265Resolution = captureBoolean(
    environment.EUFY_GATEWAY_EXPERIMENTAL_FIXED_H265_RESOLUTION,
    "EUFY_GATEWAY_EXPERIMENTAL_FIXED_H265_RESOLUTION",
  );
  const experimentalLowCpuH265Conversion = captureBoolean(
    environment.EUFY_GATEWAY_EXPERIMENTAL_LOW_CPU_H265_CONVERSION,
    "EUFY_GATEWAY_EXPERIMENTAL_LOW_CPU_H265_CONVERSION",
  );
  const experimentalS340SmoothLive = captureBoolean(
    environment.EUFY_GATEWAY_EXPERIMENTAL_S340_SMOOTH_LIVE, "EUFY_GATEWAY_EXPERIMENTAL_S340_SMOOTH_LIVE",
  );
  if (experimentalS340SmoothLive && !apiToken) throw new Error("Experimental S340 smooth live view requires EUFY_GATEWAY_API_TOKEN");
  const experimentalNvrRegion = environment.EUFY_GATEWAY_EXPERIMENTAL_NVR_REGION ?? "auto";
  if (!["auto", "us", "eu", "ie"].includes(experimentalNvrRegion)) throw new Error("Choose auto, us, eu or ie for the experimental NVR service region");
  if (experimentalNvrLive && !apiToken) throw new Error("Experimental NVR live video requires EUFY_GATEWAY_API_TOKEN");
  if (experimentalModelControls && !apiToken) throw new Error("Experimental model controls require EUFY_GATEWAY_API_TOKEN");
  if (captureFailedEventImages && !apiToken) {
    throw new Error("Failed event-image capture requires EUFY_GATEWAY_API_TOKEN");
  }
  if (!isLoopbackHost(host) && !apiToken) {
    throw new Error("EUFY_GATEWAY_API_TOKEN is required when the gateway is not bound to loopback");
  }
  if (apiToken && apiToken.length < 32) {
    throw new Error("EUFY_GATEWAY_API_TOKEN must be at least 32 characters");
  }
  return {
    host,
    port: positiveInteger(environment.EUFY_GATEWAY_PORT, 3218),
    homeBaseLocalAddresses: parseHomeBaseAddresses(environment.EUFY_GATEWAY_HOMEBASE_LOCAL_ADDRESSES),
    dataDirectory: resolve(environment.EUFY_GATEWAY_DATA_DIR ?? "./data"),
    provider,
    streamGraceMilliseconds: positiveInteger(environment.EUFY_GATEWAY_STREAM_GRACE_SECONDS, 10) * 1_000,
    maxStreamSeconds: positiveInteger(environment.EUFY_GATEWAY_MAX_STREAM_SECONDS, 120),
    apiToken,
    supervisorIngress: Boolean(nonEmpty(environment.SUPERVISOR_TOKEN)),
    captureFailedEventImages,
    experimentalEventImageRequest,
    experimentalHomeBaseEventImages,
    experimentalE50EventPictures,
    experimentalHomeBaseEventNames,
    experimentalModelControls,
    experimentalHb2StartupRecovery,
    experimentalT8171StartupRecovery,
    experimentalT8210Hb3StartupRecovery,
    experimentalE30Locks,
    experimentalLockControl,
    experimentalNvrLive,
    experimentalT8420Live,
    experimentalNvrModeObserver,
    experimentalNvrControls,
    experimentalDoorbellRtc,
    experimentalGeneralRtc,
    experimentalC31LiveTalkback,
    experimentalHb2LiveTalkback,
    experimentalCloudRecordings,
    experimentalFixedH265Resolution,
    experimentalLowCpuH265Conversion,
    experimentalS340SmoothLive,
    experimentalNvrRegion: experimentalNvrRegion as "auto" | "us" | "eu" | "ie",
    eufy: {
      username: nonEmpty(environment.EUFY_USERNAME),

      // Passwords are opaque, so surrounding whitespace must reach encryption unchanged.
      password: environment.EUFY_PASSWORD || null,
      country: (environment.EUFY_COUNTRY ?? "AU").toUpperCase(),
      ...(verifyCode ? { verifyCode } : {}),
    },
  };
}

function captureBoolean(value: string | undefined, name = "EUFY_GATEWAY_CAPTURE_FAILED_EVENT_IMAGES"): boolean {
  const normalized = value?.trim().toLowerCase();
  if (!normalized || normalized === "false") return false;
  if (normalized === "true") return true;
  throw new Error(`${name} must be true or false`);
}

/** Returns whether a listener is restricted to the local machine. */
export function isLoopbackHost(host: string): boolean {
  return host === "127.0.0.1" || host === "::1" || host.toLowerCase() === "localhost";
}

function nonEmpty(value: string | undefined): string | null {
  const normalized = value?.trim();
  return normalized ? normalized : null;
}

function positiveInteger(value: string | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  const parsed = Number.parseInt(value, 10);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) throw new Error(`Expected a positive integer, received: ${value}`);
  return parsed;
}
