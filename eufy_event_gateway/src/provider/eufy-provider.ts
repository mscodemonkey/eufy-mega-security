/**
 * Adapts Eufy's Mega cloud and PPCS camera protocols to the gateway contract.
 *
 * Startup authenticates one account, parses and filters inventory, retrieves
 * station DSK material, registers Android FCM delivery, and reports camera
 * identities to `GatewayState`. Push callbacks become motion, person, or doorbell press events
 * and verified JPEG snapshots. A live request creates a first-party PPCS
 * session and exposes only its byte stream to `LiveStreamManager`. This is the
 * sole production translation point from Eufy-specific data to normalized
 * provider callbacks; Home Assistant-specific naming stays downstream. The
 * provider also emits field-limited push summaries for support logs without
 * forwarding private event fields into the logger. Periodic cloud refreshes admit
 * newly added devices without replacing push receivers or active media sessions.
 */
import { panTiltDevice, type PanTiltDevice } from "./pan-tilt-registry.js";
import { safeCameraModel } from "../domain/safe-camera-model.js";
import { homeBaseLocalAddress, homeBaseLocalAddressSelection, type HomeBaseAddress } from "./homebase-address.js";
import { QuickResponseListError, isQuickResponseRoute, validQuickResponseId, type DoorbellQuickResponse } from "./quick-responses.js";
import { ppcsSourceDiagnostic } from "../diagnostics/ppcs-source-diagnostic.js";
import { GENERATED_CATALOGUE_DEVICES } from "./devices/generated-catalogue.js";
import {
  classicLockInventory, heldLockReading, standaloneLockControllable, withDirectReading, type DirectLockReading,
} from "./classic-lock-inventory.js";
import { ParameterCheckError, parameterCheckLog, projectDeviceListMotion, type ParameterCheckModel, type ParameterCheckSummary } from "./reported-parameter-check.js";
import { nvrLiveProfile, NvrLiveControlError, type NvrLiveControl, type NvrLiveControlResult } from "./nvr-live-controls.js";
import { NvrModeObserver } from "./nvr-mode-observer.js";
import { S120LightTrialError, s120LightFailureDiagnostic, type S120LightFailureStage, type ManualLightBusyReason } from "./s120-light-diagnostic.js";
import type { NvrEffectiveMode, NvrEffectiveModeObservation } from "../stream/nvr-effective-mode.js";
import type { NvrLiveSettings } from "../stream/nvr-live-control-protocol.js";
import { InventoryMotionClock, type InventoryMotionOutcome } from "./inventory-motion.js";
import {
  cameraEnableRawValue, integer, inventoryBindingChanged, isDoorbellDevice, isRecord, mergeInventoryMetadata,
  isStandaloneT8224InventoryDevice, parseMegaInventory, safeInventoryReads, safeValue,
  type MegaInventoryDevice, type MegaInventoryReads,
} from "./inventory-normalization.js";

import { NvrPowerError, runNvrPowerTrial, type NvrPowerRequest, type NvrPowerSummary } from "./nvr-power-trial.js";
import { NvrGuardError, runNvrGuardTrial, type NvrGuardRequest, type NvrGuardState, type NvrGuardSummary } from "./nvr-guard-trial.js";
import { nvrGuardTimeZone, type NvrGuardEffective } from "./nvr-guard-schedule.js";
import { eventPictureUrl } from "./event-picture-url.js";
import { ppcsQueryEvidenceSummary } from "../stream/ppcs-query-trace.js";
import { T85V0StatusError, t85v0StatusFailureSummary, validT85V0StatusIdentity, type T85V0AdmissionReason, type LockAccountRole, type T85V0StatusBoundary, type T85V0StatusSummary } from "./t85v0-status.js";
import { confirmLockState, lockCommandOutcome, lockEvidenceIsFresh, lockReadingEvidence, lockCommandTarget, validLockCommandIdentity, type LockCommand, type LockCommandResult } from "./standalone-lock-control.js";
import {
  AUTHENTICATED_LOCK_FORMATS, framedLockFirmwareSupported, lockAccountMayOperate, lockAccountRole, lockTimezone, STANDALONE_LOCK_CHANNEL,
  standaloneLockFormat, type StandaloneLockFormat,
} from "./standalone-lock-status.js";
import { LocalMotionCollector, LocalMotionError, type LocalMotionSummary } from "../stream/local-motion-trial.js";
import { C31IndexError, validateC31IndexWindow, type C31IndexSummary, type C31IndexWindow } from "../stream/c31-recording-index.js";
import type { E30LockSettingChange, SmartLockState } from "../domain/types.js";
import { runS100SirenTrial, S100SirenTrialError, type S100SirenFailureStage } from "./s100-siren-trial.js";
import { E30LockProvider, isLockChangeEvent } from "./e30-lock-provider.js";
import { E30LockError } from "./e30-lock-protocol.js";
import { careMonitorPushKind, careMonitorSensorState } from "./care-monitor.js";
import { E21ControlError, e21Readings, e21PreferenceContracts, e21PreferenceNames, isE21, validateE21Preference } from "./e21-profile.js";
import { NvrRtcSession, type NvrSwitchTarget } from "../stream/nvr-rtc-session.js";
import type { NvrLensCall, NvrMultiViewOptions } from "../stream/native-lens-views.js";
import type { SharedLens } from "../stream/shared-lens-views.js";
import { NVR_STITCH_CELLS, NvrTrialError, nvrStitchLenses, nvrTrialSensor, type NvrSource, type NvrStateSummary, type NvrStitch } from "../stream/nvr-protocol.js";
import { nvrLayoutPlan, type NvrLayoutAnswer, type NvrLayoutCallRefusal, type NvrLayoutRequest } from "../stream/nvr-protocol.js";
import { modelControlTrialActions, parseModelControlTrial, runModelControlTrial, type ModelControlRoute, type ModelControlTrial, type ModelControlTrialAdmission, type ModelControlTrialFailureStage, type ModelControlTrialResult, type AlarmStateTrialResult } from "./model-control-trials.js";
import { join } from "node:path";
import { setTimeout as cancellableDelay } from "node:timers/promises";
import { createHmac, randomBytes } from "node:crypto";
import type { EventImageCapture, EventImageContext, EventImageReferences } from "../diagnostics/event-image-capture.js";
import { validateRecordingDate, type CameraStoredRecord, type StoredRecordingSummary } from "../stream/stored-recordings.js";
import { EventPictureResponseError, EventPictureUnavailableError, eventPicturePageDiagnostic, type EventPictureSummary } from "../stream/homebase-event-picture.js";
import { MediaHttpError } from "../mega/media-request-diagnostic.js";
import { pushRecordingReferenceDiagnostic, recordingPathDate } from "../mega/push-recording-reference.js";
import { EventNameHistoryError, eventHistoryCursor, eventHistoryId, nextEventHistoryDate, type EventNameHistorySummary, type EventNameRecoveryOutcome } from "../stream/homebase-event-names.js";

import type { BatteryState, CameraIdentity, CameraPresetPosition, DetectionKind, HomeBaseState, InventoryDiagnostic, NightVisionMode, SecuritySensorState } from "../domain/types.js";
import { createLogger } from "../logging.js";
import type { CloudHistoryQuery, CloudHistoryRecord } from "../mega/cloud-history.js";
import { CloudCalendarError, type CloudCalendarQuery, type CloudCalendarResult } from "../mega/cloud-calendar.js";
import type { MegaInventory } from "../mega/types.js";
import { MegaClient } from "../mega/client.js";
import { decodeEventImage, eventImageIdentity, isJpeg } from "../mega/image.js";
import { EventImageKeyLookupError, EventImageKeyUnavailableError } from "../mega/event-image-key-error.js";
import { parseV8EventImage, decodeV8EventImage } from "../mega/v8-image.js";
import { MegaPushReceiver, type MegaPushEvent } from "../mega/push.js";
import type { NvrSavedEventHistory, NvrSavedEventPage } from "../stream/nvr-saved-event-history.js";
import { CloudRecordingError } from "../stream/cloud-recordings.js";
import { DoorbellRtcSession } from "../stream/doorbell-rtc-session.js";
import { DoorbellRtcError } from "../stream/doorbell-rtc-offer.js";
import { CameraControlAcknowledgementTimeoutError, FirstPartyPpcsSession, type PpcsCipherKeyOutcome, PpcsLookupTimeoutError } from "../stream/first-party-ppcs.js";
import { CameraInfoReadError, cameraInfoFailureReason, cameraInfoFailureDiagnostic } from "../stream/camera-info-failure.js";
import { observeOwnedStartup } from "../stream/owned-startup-recovery.js";
import { withCameraControlDeadline } from "./camera-control-deadline.js";
import { HomeBaseCommandAcknowledgementTimeoutError, HomeBasePpcsSession, type HomeBaseChildParam, type HomeBasePpcsState, type HomeBaseStorageDiagnostic } from "../stream/homebase-ppcs.js";
import type { SensorContactObservation } from "../stream/sensor-status-notification.js";
import { cameraCapabilityLogSummaries, describeCameraCapabilities, cameraDetectionKinds, resolveCameraEventProfile, isSupportedCameraType, describeDeviceCapabilities, deviceCapabilityLogSummaries } from "./device-capabilities-core.js";
import { generalRtcBinding, GeneralRtcTrial, GeneralRtcPinLimiter, type GeneralRtcTrialLease, type GeneralRtcBinding } from "./general-rtc-trial.js";
import { GeneralRtcError } from "../stream/general-rtc-protocol.js";
import { catalogueIntegrationStatus, hasMainsBatterySentinel } from "./camera-capability-core.js";
import { GeneralRtcPreparationError, VerificationCodeCooldownError, type GeneralRtcPreparationState, type CameraProvider, type CaptchaChallenge, type CaptchaProvider, type LockActionResult, type ProviderEvents } from "./provider.js";
import { GeneralRtcPreparation } from "./general-rtc-preparation.js";
import { T8417ReadShapeTracker } from "./t8417-read-shape.js";
import { PushEventDeduplicator } from "./push-event-deduplicator.js";
import { isE50, isE50PersonPush } from "./e50-profile.js";
import { isT8442Camera } from "./t8442-profile.js";
import { S340_LIVE_QUALITY_MODES } from "./s340-live-quality.js";
import { isT8171SessionQualityRoute, T8171_SESSION_QUALITY_MODES } from "./t8171-session-quality.js";
import { resolveDeviceRoute } from "./device-routing.js";

import { CameraSettingError, cameraSettingProfile, cameraSettingWireValue, parseCameraSettingChange, readCameraSetting, runConfirmedCameraSetting, type CameraSettingChange } from "./camera-settings.js";
import { c31PreferenceNames, c31PreferenceValue, c31PreferenceReadField, validateC31Preference } from "./c31-preferences.js";

/** Retain the provider entry point for existing inventory consumers and fixtures. */
export {
  cameraEnableRawValue, isDoorbellDevice, mergeInventoryMetadata, parseMegaInventory, safeInventoryReads,
  safeParamTypes, type MegaInventoryDevice, type MegaInventoryReads,
} from "./inventory-normalization.js";

/** Classify a fresh cloud motion advance without retaining a sensor baseline. */
export { inventoryMotionOutcome } from "./inventory-motion.js";

/** Private ownership signal keeps arbitrary transport messages out of read responses. */
class AlarmReadRouteChangedError extends Error {
  constructor() { super("Model control route changed or closed"); }
}

const logger = createLogger("provider");
const knownPushModels = new Set(GENERATED_CATALOGUE_DEVICES.flatMap(device => device.models));
/** Allow about eight seconds for the bolt after a framed lock accepts a command. */
const FRAMED_LOCK_EXTRA_READS = 4;
const FRAMED_LOCK_READ_INTERVAL_MILLISECONDS = 2_000;
const DSK_REFRESH_SKEW_MILLISECONDS = 60_000;

// Long enough for a call to finish starting or moving, short of the wait a viewer will sit through.
const NVR_SWITCH_WAIT_MILLISECONDS = 6_000;

/**
 * Calls one T8N00 answers at once. With the mode observer connected it answered
 * two more calls and left a third unanswered, twice (measured 14 Nov 2026). The
 * observer never holds a call beside the others here: the first call takes it
 * over or closes it, and it stays off until every call has ended.
 */
const NVR_CALL_BUDGET = 3;

/**
 * The multi-view camera's picture: a 3x3 grid (`Std_3X3`) at 3840x2160, so
 * each cell is 1280x720. That is the largest 3x3 within H.265 level 5.1. On a
 * T8N00 it ran at 20 fps in real time, about 0.76 Mbit/s, encoder load 33 of
 * 240 (measured 16 Nov 2026).
 */
const NVR_MULTIVIEW_PICTURE = { mode: 3, width: 3840, height: 2160 } as const satisfies Omit<NvrStitch, "cells">;
const STATION_REFRESH_DISCONNECT_FAILURES = 4;

/** Return whether a cached PPCS lookup key should be replaced before another session starts. */
export function dskKeyNeedsRefresh(
  value: { readonly expiresAt: number | null } | null | undefined,
  now = Date.now(),
): boolean {
  return !value || (value.expiresAt !== null && value.expiresAt <= now + DSK_REFRESH_SKEW_MILLISECONDS);
}

/**
 * Keep an established station connection through isolated background read failures.
 *
 * Startup remains disconnected until a read succeeds. Once connected, four
 * consecutive failed refreshes are required before the command channel is
 * reported unavailable.
 */
export function stationConnectedAfterRefreshFailure(
  wasConnected: boolean,
  consecutiveFailures: number,
): boolean {
  return wasConnected && consecutiveFailures < STATION_REFRESH_DISCONNECT_FAILURES;
}

/** One request owns its fresh rows and the completion of subsequent discovery. */
interface InventoryRefresh {
  readonly observed: Promise<readonly MegaInventoryDevice[]>;
  readonly settled: Promise<readonly MegaInventoryDevice[]>;
}

/** One accepted camera visit owns cancellable picture/name work and its original inventory binding. */
interface PushPictureOwner {

  /** Station recovery remains limited to the previously qualified model and route. */
  readonly historyEligible: boolean;

  /** One finite retry schedule is shared by duplicate deliveries of this visit. */
  nameRecoveryStarted?: boolean;

  /** A native/recovered name or conflicting record binding retires this lookup. */
  nameRecoveryStopped?: boolean;

  /** Distinguish conflicting recording evidence from a name that already arrived. */
  nameRecoveryReferenceChanged?: boolean;
  readonly event: MegaPushEvent;
  readonly controller: AbortController;
  readonly generation: number;
  readonly device: MegaInventoryDevice;
  readonly parent: MegaInventoryDevice;
}

/** Credentials, storage, and transport limits for one Mega account. */
export interface EufyProviderConfig {
  readonly username: string;
  readonly password: string;
  readonly country: string;
  readonly persistentDirectory: string;
  readonly verifyCode?: string;
  readonly maxStreamSeconds: number;

  /** Operator-selected station destinations, never substitutes for authenticated peer identity. */
  readonly homeBaseLocalAddresses?: readonly HomeBaseAddress[];

  /** Explicit opt-in for exact official-model control trials, off by default. */
  readonly experimentalModelControls?: boolean;

  /** Default-off, authenticated single replacement for silent HB2 battery-camera starts. */
  readonly experimentalHb2StartupRecovery?: boolean;

  /** Permit one owned replacement for the T8171 missing-bootstrap startup trial. */
  readonly experimentalT8171StartupRecovery?: boolean;

  /** Permit one owned replacement after the exact T8210 HomeBase 3 wait timeout. */
  readonly experimentalT8210Hb3StartupRecovery?: boolean;

  /** Default-off C31 microphone input through its existing media session. */
  readonly experimentalC31LiveTalkback?: boolean;

  /** Admit browser microphone audio only on a qualified, owner-bound HomeBase 2 doorbell. */
  readonly experimentalHb2LiveTalkback?: boolean;

  /** Explicit E30 MQTT opt-in, independent of camera admission and controls. */
  readonly experimentalE30Locks?: boolean;

  /** Independent opt-in for lock and unlock commands to a standalone lock. */
  readonly experimentalLockControl?: boolean;

  /**
   * Replaces the reviewed list of lock formats with authenticated readings. The
   * app never sets this. Tests use it to exercise control while that list is empty.
   */
  readonly authenticatedLockFormats?: ReadonlySet<StandaloneLockFormat>;

  /** Default-off NVR transport admission for private Diagnostics tests. */
  readonly experimentalNvrLive?: boolean;

  /** Default-off exact standalone T8420 media trial, separate from controls and RTC routes. */
  readonly experimentalT8420Live?: boolean;

  /** Independent default-off station mode observer, with no media or security writes. */
  readonly experimentalNvrModeObserver?: boolean;

  /** Independent opt-in for a manually observed NVR camera-power and restore test. */
  readonly experimentalNvrControls?: boolean;

  /** Main-process promotion of hardware-confirmed NVR routes to normal live view. */
  readonly normalNvrLive?: boolean;

  /** Only presence is passed, never the gateway credential itself. */
  readonly apiAuthenticationConfigured?: boolean;

  /** Default-off, media-only native doorbell diagnostic trial. */
  readonly experimentalDoorbellRtc?: boolean;

  /** Default-off owner-account general portal diagnostic clip. */
  readonly experimentalGeneralRtc?: boolean;

  /** Default-off existing cloud recording download, independent of live camera capabilities. */
  readonly experimentalCloudRecordings?: boolean;

  /** Retained for saved configuration. This retired option never changes picture authentication. */
  readonly experimentalEventImageRequest?: boolean;

  /** Opt-in exact-record thumbnail recovery after a terminal cloud HTTP404. */
  readonly experimentalHomeBaseEventImages?: boolean;

  /** Opt-in person-alert pictures using only the standalone E50's delivered link. */
  readonly experimentalE50EventPictures?: boolean;

  /** Admit only bounded, exact-visit late names on the observed T8210/HomeBase 3 route. */
  readonly experimentalHomeBaseEventNames?: boolean;
  readonly experimentalNvrRegion?: "auto" | "us" | "eu" | "ie";

  /** Optional process-owned evidence collector, closed by the composition root. */
  readonly eventImageCapture?: EventImageCapture;
}

const COLOUR_NIGHT_VISION_MODELS: ReadonlySet<string> = new Set([
  "T8144",
  "T8160",
  "T8162",
  "T817L",
  "T8P00",
  "T8P10",
]);
const AUTO_NIGHT_VISION_DOORBELL_MODELS: ReadonlySet<string> = new Set([
  "T8210",
  "T8210C",
]);
const TIMED_LIGHT_JSON_DEVICE_TYPES: ReadonlySet<number> = new Set([151, 10005]);

// Type 61 acknowledged this candidate without operating the reporter's light.
const INT_STRING_LIGHT_DEVICE_TYPES: ReadonlySet<number> = new Set([45]);
const STANDALONE_GUARD_MODE_MODELS: ReadonlySet<string> = new Set([
  "T8170", "T8171", "T8400", "T8410", "T8442",
]);
const PRIVACY_PARAMETER_PROBE_DEVICE_TYPES: ReadonlySet<number> = new Set([104, 105]);

/**
 * Admit timed light commands while retaining the legacy wall-light profiles.
 *
 * T8425 is confirmed only on its exact owned, direct channel-zero route.
 * Callers still require current peer credentials before offering or writing it.
 */
export function supportsTimedCameraLight(
  device: Pick<MegaInventoryDevice, "deviceType"> & Partial<Pick<MegaInventoryDevice, "serial" | "model" | "channel" | "adminUserId">>,
  route: Pick<PpcsStreamRoute, "homeBaseAttached" | "peer"> | null = null,
): boolean {
  if (device.deviceType === 47) {
    return device.model === "T8425" && device.channel === 0
      && Boolean(device.serial?.trim()) && Boolean(device.adminUserId?.trim())
      && route?.homeBaseAttached === false && route.peer.serial === device.serial;
  }
  return device.deviceType !== null && TIMED_LIGHT_JSON_DEVICE_TYPES.has(device.deviceType);
}

/** Select a direct light format without widening exact-model ownership boundaries. */
export function cameraLightControlProtocol(
  device: Pick<MegaInventoryDevice, "deviceType"> & Partial<Pick<MegaInventoryDevice, "serial" | "model" | "channel" | "adminUserId">>,
  route: Pick<PpcsStreamRoute, "homeBaseAttached" | "peer"> | null = null,
): "timed-json" | "int-string" | "c31-json" | null {
  if (device.model === "T817L" && device.deviceType === 10031) return "c31-json";
  if (device.deviceType === null) return null;
  if (supportsTimedCameraLight(device, route)) return "timed-json";
  if (INT_STRING_LIGHT_DEVICE_TYPES.has(device.deviceType)) return "int-string";
  return null;
}

/** Admit attached sirens by command evidence and exact owned standalone models by native validation. */
export function supportsCameraSiren(
  device: Pick<MegaInventoryDevice, "paramTypes"> & Partial<Pick<MegaInventoryDevice, "serial" | "model" | "deviceType" | "channel" | "adminUserId">>,
  route: Pick<PpcsStreamRoute, "homeBaseAttached"> & Partial<Pick<PpcsStreamRoute, "peer">> | null,
): boolean {
  if (device.model === "T86C1" && device.deviceType === 298) return false;
  if (route?.homeBaseAttached === true) return device.paramTypes.includes(1015);
  return route?.homeBaseAttached === false
    && ((device.model === "T817L" && device.deviceType === 10_031) || (device.model === "T8425" && device.deviceType === 47))
    && device.channel === 0 && Boolean(device.serial) && route.peer?.serial === device.serial && Boolean(device.adminUserId);
}

/**
 * Expose camera enablement only when the existing confirmed-write path can verify the result.
 *
 * HomeBase sessions address the reported child channel, while standalone
 * control retains the established channel-zero boundary.
 */
export function supportsCameraEnablement(
  device: Pick<MegaInventoryDevice, "channel" | "adminUserId" | "reads">,
  route: Pick<PpcsStreamRoute, "homeBaseAttached"> | null,
  routeReady: boolean,
): boolean {
  return device.reads.enabled !== undefined
    && device.channel !== null
    && device.adminUserId !== null
    && routeReady
    && (route?.homeBaseAttached === true || device.channel === 0);
}

/** Return whether SDK evidence identifies this model as a standalone security endpoint. */
export function supportsStandaloneGuardMode(
  device: Pick<MegaInventoryDevice, "model">,
): boolean {
  return STANDALONE_GUARD_MODE_MODELS.has(device.model.toUpperCase());
}

/** Return whether a camera belongs to the narrowly scoped privacy-readback investigation. */
export function supportsPrivacyParameterProbe(
  device: Pick<MegaInventoryDevice, "deviceType">,
): boolean {
  return device.deviceType !== null && PRIVACY_PARAMETER_PROBE_DEVICE_TYPES.has(device.deviceType);
}

/** Describe parameter 6250 without claiming which raw value means physical privacy. */
export function privacyParameterLogSummary(
  device: Pick<MegaInventoryDevice, "deviceType" | "model" | "channel" | "paramTypes" | "reads">,
  previousValue?: 0 | 1,
): string | null {
  if (!supportsPrivacyParameterProbe(device)) return null;
  const value = device.reads.privacy6250Value;
  const status = value !== undefined
    ? String(value)
    : device.paramTypes.includes(6250) ? "invalid" : "missing";
  return [
    `model=${JSON.stringify(device.model)}`,
    `channel=${device.channel ?? "missing"}`,
    "parameter=6250",
    `value=${status}`,
    `previous=${previousValue ?? "missing"}`,
  ].join(" ");
}

function isAutoNightVisionDoorbell(
  device: Pick<MegaInventoryDevice, "model" | "deviceType" | "category">,
): boolean {
  return isDoorbellDevice(device) && AUTO_NIGHT_VISION_DOORBELL_MODELS.has(device.model);
}

/** Require the source-verified C31 child profile and its owned, authenticated HomeBase route. */
export function supportsAttachedDoorbellNightVision(
  device: Pick<MegaInventoryDevice, "model" | "deviceType" | "category" | "reads" | "channel" | "adminUserId" | "parentSerial">,
  route: Pick<PpcsStreamRoute, "homeBaseAttached" | "peer"> | null,
  routeReady: boolean,
): boolean {
  return device.model === "T8223" && device.deviceType === 95 && isDoorbellDevice(device)
    && Number.isSafeInteger(device.reads.nightVisionMode) && [0, 1].includes(device.reads.nightVisionMode!)
    && Number.isInteger(device.channel) && device.channel !== null && device.channel >= 0 && device.channel < 255
    && Boolean(device.adminUserId?.trim()) && route?.homeBaseAttached === true
    && ["T8010", "T8030"].includes(route.peer.model) && route.peer.serial === device.parentSerial
    && Boolean(route.peer.p2pDid && route.peer.p2pConnection) && routeReady;
}

/** Return model-specific wire values consumed by gateway and Home Assistant selects. */
export function nightVisionModes(
  device: Pick<MegaInventoryDevice, "model" | "reads" | "deviceType" | "category">,
): readonly NightVisionMode[] {
  if (device.model === "T8223" && device.deviceType === 95 && isDoorbellDevice(device)) {
    return Number.isSafeInteger(device.reads.nightVisionMode) && [0, 1].includes(device.reads.nightVisionMode!)
      ? [{ value: 0, name: "Off" }, { value: 1, name: "Auto night vision" }] : [];
  }
  if (device.reads.nightVisionMode === undefined || isDoorbellDevice(device)) return [];
  if (device.model === "T8171" && device.deviceType === 88) {
    return [
      { value: 3, name: "Infrared on" },
      { value: 1, name: "Infrared" },
      { value: 0, name: "Off" },
    ];
  }
  if (device.model === "T86C1" && device.deviceType === 298) {
    return [{ value: 1, name: "Infrared" }, { value: 2, name: "Spotlight" }];
  }
  const modeZeroName = COLOUR_NIGHT_VISION_MODELS.has(device.model) ? "Colour" : "Off";
  return [
    { value: 0, name: modeZeroName },
    { value: 1, name: "Infrared" },
    { value: 2, name: "Spotlight" },
  ];
}

/** Require a verified camera profile, owned ready peer and known mode before offering a direct write. */
export function supportsStandaloneNightVision(
  device: Pick<MegaInventoryDevice, "serial" | "model" | "deviceType" | "category" | "channel" | "adminUserId" | "reads">,
  route: Pick<PpcsStreamRoute, "homeBaseAttached" | "peer"> | null,
  routeReady: boolean,
): boolean {
  return ((device.model === "T8171" && device.deviceType === 88)
    || (device.model === "T817L" && device.deviceType === 10_031)
    || (device.model === "T8425" && device.deviceType === 47)) && device.channel === 0
    && route?.homeBaseAttached === false && route.peer.serial === device.serial
    && device.reads.nightVisionMode !== undefined && Boolean(device.adminUserId)
    && routeReady && !isDoorbellDevice(device);
}

/** Admit verified standalone motion writes only with an owned, ready direct route and known state. */
export function supportsStandaloneMotionDetection(
  device: Pick<MegaInventoryDevice, "serial" | "model" | "deviceType" | "channel" | "adminUserId" | "reads">,
  route: Pick<PpcsStreamRoute, "homeBaseAttached" | "peer"> | null,
  routeReady: boolean,
): boolean {
  return ((device.model === "T8171" && device.deviceType === 88) || (device.model === "T817L" && device.deviceType === 10_031)) && device.channel === 0
    && route?.homeBaseAttached === false && route.peer.serial === device.serial
    && device.reads.motionDetectionEnabled !== undefined && Boolean(device.adminUserId) && routeReady;
}

/** Admit the native T8171 HomeBase motion branch only with qualified topology and cached state. */
export function supportsAttachedT8171MotionDetection(
  device: Pick<MegaInventoryDevice, "serial" | "model" | "deviceType" | "channel" | "parentSerial" | "adminUserId" | "reads">,
  route: Pick<PpcsStreamRoute, "homeBaseAttached" | "peer"> | null,
  routeReady: boolean,
): boolean {
  return device.model === "T8171" && device.deviceType === 88 && routeReady
    && route?.homeBaseAttached === true && route.peer.model === "T8030" && route.peer.deviceType === 18
    && route.peer.serial !== device.serial && device.parentSerial === route.peer.serial
    && Number.isInteger(device.channel) && device.channel !== null && device.channel >= 0 && device.channel <= 31
    && Boolean(device.adminUserId) && device.reads.t8171OutdoorMode === false
    && typeof device.reads.motionDetectionEnabled === "boolean";
}

/** Admit verified recording-audio switches only with an owned, ready standalone route and known state. */
export function supportsStandaloneAudioRecording(
  device: Pick<MegaInventoryDevice, "serial" | "model" | "deviceType" | "channel" | "adminUserId" | "reads">,
  route: Pick<PpcsStreamRoute, "homeBaseAttached" | "peer"> | null,
  routeReady: boolean,
): boolean {
  return ((device.model === "T8171" && device.deviceType === 88) || (device.model === "T817L" && device.deviceType === 10_031)) && device.channel === 0
    && route?.homeBaseAttached === false && route.peer.serial === device.serial
    && device.reads.audioRecordingEnabled !== undefined && Boolean(device.adminUserId) && routeReady;
}

/** Admit exact hardware-tested quality profiles only on an owned, ready standalone route. */
export function supportsStandaloneStreamingQuality(
  device: Pick<MegaInventoryDevice, "serial" | "model" | "deviceType" | "channel" | "adminUserId" | "reads">,
  route: Pick<PpcsStreamRoute, "homeBaseAttached" | "peer"> | null,
  routeReady: boolean,
): boolean {
  const choices = device.model === "T8171" && device.deviceType === 88 ? [0, 1, 2, 3]
    : device.model === "T817L" && device.deviceType === 10_031 ? [0, 2, 3] : [];
  return device.channel === 0 && route?.homeBaseAttached === false && route.peer.serial === device.serial
    && choices.includes(device.reads.streamingQualityTier ?? -1) && Boolean(device.adminUserId) && routeReady;
}

/** Admit the SoloCam's pan actions only through its hardware-tested, self-owned direct route. */
export function supportsStandalonePanControl(
  device: Pick<MegaInventoryDevice, "serial" | "model" | "deviceType" | "channel" | "adminUserId">,
  route: Pick<PpcsStreamRoute, "homeBaseAttached" | "peer"> | null,
  routeReady: boolean,
): boolean {
  return device.model === "T8171" && device.deviceType === 88 && device.channel === 0
    && route?.homeBaseAttached === false && route.peer.serial === device.serial
    && Boolean(device.adminUserId) && routeReady;
}

/** Admit C31 saved-position actions on its exact, authorized standalone route. */
export function supportsStandaloneC31Presets(
  device: Pick<MegaInventoryDevice, "serial" | "model" | "deviceType" | "channel" | "adminUserId">,
  route: Pick<PpcsStreamRoute, "homeBaseAttached" | "peer"> | null,
  routeReady: boolean,
): boolean {
  return device.model === "T817L" && device.deviceType === 10_031 && device.channel === 0
    && route?.homeBaseAttached === false && route.peer.serial === device.serial
    && Boolean(device.adminUserId) && routeReady;
}

/**
 * Admit the owner or the signed-in type-1 member on an already qualified C31 row.
 * Unknown roles and another member's identity grant no microphone access. Route,
 * feature opt-in and speaker readiness remain the provider caller's responsibility.
 */
export function supportsC31LiveTalkbackAccount(
  device: Pick<MegaInventoryDevice, "adminUserId" | "memberType" | "memberUserId">,
  authenticated: (userId: string) => boolean,
): boolean {
  return !!device.adminUserId && (authenticated(device.adminUserId)
    || device.memberType === 1 && !!device.memberUserId && authenticated(device.memberUserId));
}

/**
 * Admit receive-only HB2 audio trials without changing a camera's audio setting.
 * Exact child identities share the existing owned video session. The normal
 * HA audio choice remains off, and trial entities start disabled. A matching
 * clear AAC frame is still required by the transport before playback.
 */
export function supportsExperimentalHb2LiveAudio(
  device: Pick<MegaInventoryDevice, "model" | "deviceType" | "channel" | "adminUserId">,
  route: Pick<PpcsStreamRoute, "homeBaseAttached" | "peer"> | null,
  routeReady: boolean,
): boolean {
  return routeReady && route?.homeBaseAttached === true
    && route.peer.model === "T8010" && route.peer.deviceType === 0
    && ((device.model === "T8210" && device.deviceType === 7)
      || (device.model === "T8140-Z" && device.deviceType === 14))
    && Number.isSafeInteger(device.channel) && device.channel! >= 0 && device.channel! <= 31
    && Boolean(device.adminUserId) && device.adminUserId === route.peer.adminUserId;
}

/**
 * Admit exact HB2 child routes for a default-off no-frame trial.
 * Transport readiness is checked by the caller. This grants no new device
 * capability and does not authorize recovery of another viewer or recording.
 * Normal live-view permission remains enforced by the existing media route.
 * @param authenticated True only for a protected gateway with an authenticated Eufy session.
 */
export function supportsExperimentalHb2StartupRecovery(
  device: Pick<MegaInventoryDevice, "model" | "deviceType" | "channel" | "adminUserId">,
  route: Pick<PpcsStreamRoute, "homeBaseAttached" | "peer"> | null,
  enabled: boolean,
  authenticated: boolean,
): boolean {
  return enabled && authenticated && route?.homeBaseAttached === true
    && route.peer.model === "T8010" && route.peer.deviceType === 0
    && ((device.model === "T8210" && device.deviceType === 7)
      || (device.model === "T8140-Z" && device.deviceType === 14))
    && Number.isSafeInteger(device.channel) && device.channel! >= 0 && device.channel! <= 31
    && Boolean(device.adminUserId) && device.adminUserId === route.peer.adminUserId;
}

/**
 * Admit the stalled-bootstrap trial only on the reported T8171 HomeBase 3 route.
 * The caller verifies the owner session and checks that the station is idle.
 */
export function supportsExperimentalT8171StartupRecovery(
  device: Pick<MegaInventoryDevice, "model" | "deviceType" | "channel" | "adminUserId">,
  route: Pick<PpcsStreamRoute, "homeBaseAttached" | "peer"> | null,
  enabled: boolean,
  authenticatedOwner: boolean,
): boolean {
  return enabled && authenticatedOwner && route?.homeBaseAttached === true
    && device.model === "T8171" && device.deviceType === 88
    && route.peer.model === "T8030" && route.peer.deviceType === 18
    && Number.isSafeInteger(device.channel) && device.channel! >= 0 && device.channel! <= 31
    && Boolean(device.adminUserId) && device.adminUserId === route.peer.adminUserId;
}

/**
 * Admit the opt-in T8210 wait-timeout recovery only where the transport
 * recognizes the selected-channel start result and owns its matching stop.
 */
export function supportsExperimentalT8210Hb3StartupRecovery(
  device: Pick<MegaInventoryDevice, "model" | "deviceType" | "channel" | "adminUserId">,
  route: Pick<PpcsStreamRoute, "homeBaseAttached" | "peer"> | null,
  enabled: boolean,
  authenticatedOwner: boolean,
): boolean {
  return enabled && authenticatedOwner && route?.homeBaseAttached === true
    && device.model === "T8210" && device.deviceType === 7 && device.channel === 4
    && route.peer.model === "T8030" && route.peer.deviceType === 18
    && Boolean(device.adminUserId) && device.adminUserId === route.peer.adminUserId;
}

/** Admit checked live AAC on qualified routes, including the exact E210/HB3 trial. */
export function supportsCameraLiveAudio(
  device: Pick<MegaInventoryDevice, "serial" | "model" | "deviceType" | "channel" | "adminUserId">,
  route: Pick<PpcsStreamRoute, "homeBaseAttached" | "peer"> | null,
  routeReady: boolean,
): boolean {
  if (!routeReady || !route || device.channel === null) return false;
  if (supportsExperimentalHb2LiveAudio(device, route, routeReady)) return true;
  if ((device.model === "T8442" && device.deviceType === 46) || (device.model === "T8420X" && device.deviceType === 3)) {
    return route.homeBaseAttached && route.peer.model === "T8030" && route.peer.deviceType === 18
      && Number.isSafeInteger(device.channel) && device.channel >= 0 && device.channel <= 31
      && Boolean(device.adminUserId) && route.peer.adminUserId === device.adminUserId;
  }
  if ((device.model === "T8113-Z" || device.model === "T8113") && device.deviceType === 8) {
    return route.homeBaseAttached && ["T8010", "T8030"].includes(route.peer.model)
      && (device.model !== "T8113" || route.peer.model === "T8010" && route.peer.deviceType === 0 && device.channel !== null && device.channel <= 31)
      && Number.isSafeInteger(device.channel) && device.channel >= 0 && Boolean(device.adminUserId);
  }
  if (device.model === "T8210" && device.deviceType === 7) {
    return route.homeBaseAttached && route.peer.model === "T8030"
      && Number.isSafeInteger(device.channel) && device.channel >= 0 && Boolean(device.adminUserId);
  }
  if (supportsStandaloneC31Presets(device, route, routeReady)) return true;
  if (device.model === "T8134" && device.deviceType === 63) {
    return !route.homeBaseAttached && device.channel === 0 && route.peer.serial === device.serial && Boolean(device.adminUserId);
  }
  if (device.model === "T8417" && device.deviceType === 105) {
    return !route.homeBaseAttached && device.channel === 0 && route.peer.serial === device.serial
      && route.peer.model === "T8417" && Boolean(device.adminUserId);
  }
  return device.model === "T8171" && device.deviceType === 88
    && ((route.homeBaseAttached && route.peer.model === "T8030")
      || (!route.homeBaseAttached && device.channel === 0 && route.peer.serial === device.serial));
}

/**
 * NVR camera models whose live audio is proven on hardware behind a T8N00: the
 * start request asks for it and the camera reports live audio, so viewers get
 * MPEG-TS. Each sent 16 kHz mono AAC on a fresh call and after a camera switch.
 */
const NVR_LIVE_AUDIO_MODELS: readonly (readonly [string, number])[] = [["T8E00", 301], ["T8416", 104], ["T8214", 94], ["T8P10", 303]];

/** Identify the receive-only S1 trial whose playback still needs hardware confirmation. */
function experimentalS1Audio(device: Pick<MegaInventoryDevice, "model" | "deviceType">,
  station: Pick<MegaInventoryDevice, "model" | "deviceType"> | undefined): boolean {
  return device.model === "T8214" && device.deviceType === 94
    && station?.model === "T9000" && station.deviceType === 27;
}

/**
 * Preserve established NVR listening and require normal live admission for S1.
 * Diagnostic, state and history requests must never request an audio channel.
 */
export function nvrLiveAudioAdmitted(device: Pick<MegaInventoryDevice, "model" | "deviceType">,
  station: Pick<MegaInventoryDevice, "model" | "deviceType"> | undefined, normalLiveAdmitted = false,
  session?: { diagnostic: boolean; stateOnly: boolean; historyOnly?: boolean }): boolean {
  if (session?.diagnostic || session?.stateOnly || session?.historyOnly) return false;
  return (normalLiveAdmitted && experimentalS1Audio(device, station))
    || (station?.model === "T8N00" && station.deviceType === 300
      && NVR_LIVE_AUDIO_MODELS.some(([model, type]) => model === device.model && type === device.deviceType));
}

/** Admit preset movement only on the exact SoloCam direct or HomeBase route proven by saved target scenes. */
export function supportsSoloCamPresetControl(
  device: Pick<MegaInventoryDevice, "serial" | "model" | "deviceType" | "channel" | "adminUserId">,
  route: Pick<PpcsStreamRoute, "homeBaseAttached" | "peer"> | null,
  routeReady: boolean,
): boolean {
  return supportsStandalonePanControl(device, route, routeReady) ||
    (device.model === "T8171" && device.deviceType === 88 && device.channel === 1 && Boolean(device.adminUserId) && routeReady &&
      route?.homeBaseAttached === true && route.peer.model === "T8030" && route.peer.serial !== device.serial);
}

/** Admit stored media on verified direct E30/C31 routes or the tested E30 HomeBase 3 child channel. */
export function supportsSoloCamStoredRecordings(
  device: Pick<MegaInventoryDevice, "serial" | "model" | "deviceType" | "channel" | "adminUserId">,
  route: Pick<PpcsStreamRoute, "homeBaseAttached" | "peer"> | null,
  routeReady: boolean,
): boolean {
  return supportsStandalonePanControl(device, route, routeReady) ||
    supportsStandaloneC31Presets(device, route, routeReady) ||
    (device.model === "T8171" && device.deviceType === 88 && device.channel === 1 && Boolean(device.adminUserId) && routeReady &&
      route?.homeBaseAttached === true && route.peer.model === "T8030" && route.peer.serial !== device.serial);
}

/** Admit only the observed T8210/type-7 HomeBase 3 metadata route, independently of media support. */
export function supportsEventNameHistory(
  device: Pick<MegaInventoryDevice, "serial" | "model" | "deviceType" | "channel" | "parentSerial" | "category" | "adminUserId">,
  route: Pick<PpcsStreamRoute, "homeBaseAttached" | "peer"> | null,
  routeReady: boolean,
): boolean {
  return device.model === "T8210" && device.deviceType === 7 && supportsOwnedHomeBaseHistory(device, route, routeReady);
}

/** Require a ready child route whose administrator and parent still agree. */
function supportsOwnedHomeBaseHistory(
  device: Pick<MegaInventoryDevice, "serial" | "channel" | "parentSerial" | "category" | "adminUserId">,
  route: Pick<PpcsStreamRoute, "homeBaseAttached" | "peer"> | null,
  routeReady: boolean,
): boolean {
  return routeReady && device.category === "eufy_security"
    && device.channel !== null && Number.isInteger(device.channel) && device.channel >= 0 && device.channel <= 31
    && route?.homeBaseAttached === true && route.peer.model === "T8030" && route.peer.deviceType === 18 && route.peer.category === "eufy_security"
    && route.peer.serial !== device.serial && route.peer.serial === device.parentSerial && Boolean(route.peer.adminUserId)
    && device.adminUserId === route.peer.adminUserId;
}

/** Admit opt-in saved playback only for exact 2C and T8210 children on an owner-bound HB3. */
export function supportsExperimentalHomeBaseStoredRecordings(
  device: Pick<MegaInventoryDevice, "serial" | "model" | "deviceType" | "channel" | "parentSerial" | "category" | "adminUserId">,
  route: Pick<PpcsStreamRoute, "homeBaseAttached" | "peer"> | null,
  routeReady: boolean,
): boolean {
  return ((device.model === "T8113-Z" && device.deviceType === 8) || (device.model === "T8210" && device.deviceType === 7))
    && supportsOwnedHomeBaseHistory(device, route, routeReady);
}

/** Admit the verified type-8 route and the opt-in E340 trial on an owner-bound HomeBase 3. */
export function supportsEventPictureHistory(
  device: Pick<MegaInventoryDevice, "serial" | "model" | "deviceType" | "channel" | "parentSerial" | "category" | "adminUserId">,
  route: Pick<PpcsStreamRoute, "homeBaseAttached" | "peer"> | null,
  routeReady: boolean,
): boolean {
  return ((device.model === "T8113-Z" && device.deviceType === 8)
    || (device.model === "T8214" && device.deviceType === 94))
    && supportsOwnedHomeBaseHistory(device, route, routeReady);
}

/** Admit tracking only on the exact tested standalone camera routes with a known preference. */
export function supportsStandaloneAiTracking(
  device: Pick<MegaInventoryDevice, "serial" | "model" | "deviceType" | "channel" | "adminUserId" | "reads">,
  route: Pick<PpcsStreamRoute, "homeBaseAttached" | "peer"> | null,
  routeReady: boolean,
): boolean {
  return (supportsStandalonePanControl(device, route, routeReady)
    || supportsStandaloneC31Presets(device, route, routeReady))
    && typeof device.reads.aiTrackingEnabled === "boolean";
}

/** Return whether hardware has proven this model/type's preset query contract. */
export function supportsPresetPositions(
  device: Pick<MegaInventoryDevice, "model"> & Partial<Pick<MegaInventoryDevice, "deviceType">>,
): boolean {
  return device.model.toUpperCase().startsWith("T817L") || (device.model === "T8171" && device.deviceType === 88);
}

/** Safe, grouped inventory evidence suitable for copied support logs. */
export interface InventoryLogSummary {
  readonly count: number;
  readonly model: string;
  readonly deviceType: number | null;
  readonly category: string | null;
  readonly hasParent: boolean;
  readonly hasChannel: boolean;
  readonly acceptedAsCamera: boolean;
  readonly stationPresent: boolean;
  readonly stationPpcsReady: boolean;
  readonly stationDskReady: boolean;
  readonly streamRoute: "homebase" | "direct" | "unavailable";
  readonly peerPpcsReady: boolean;
  readonly peerDskReady: boolean;
  readonly streamSupported: boolean;

  /** Content-free S4 evidence for a specific inventory group, with no effect on admission. */
  readonly unboundS4RtcMetadata?: MegaInventoryDevice["unboundS4RtcMetadata"];
}

/** Selects the peer that owns a camera's PPCS connection and DSK key. */
export interface PpcsStreamRoute {
  readonly peer: MegaInventoryDevice;
  readonly homeBaseAttached: boolean;
}

/** One NVR call and the camera it currently serves. */
interface NvrTrialEntry {
  controller: AbortController; device: MegaInventoryDevice; station: MegaInventoryDevice; stateOnly: boolean; diagnostic: boolean; historyOnly?: boolean;
  generation: number; sensor: number; connecting: boolean; retiring: boolean; terminalRetirement: boolean; sourceReported: boolean;
  startOwner: { promise: Promise<void>; cancelled: boolean } | undefined; session: NvrRtcSession | null;

  /** The first picture of a mode observer or parked call this view took over, instead of placing its own. */
  takenOver: Promise<number> | null;

  /** A parked call reserved for this view at admission, until its session takes it. */
  idleCall: NvrIdleCall | null; idleUsed: boolean;
  retireStart: () => void; releasePeer: () => void; release: () => Promise<void>;
}

/**
 * A native call one camera entity owns outright: an S4 lens pane's, keyed by
 * camera and lens, or a T8N00 multi-view camera's, keyed by NVR. These sit
 * beside the ordinary calls in `#nvrTrials`, never take over or yield an
 * ordinary call, and share the station reservation with it.
 */
interface NvrOwnCallEntry {
  readonly key: string; readonly controller: AbortController; readonly station: MegaInventoryDevice;

  /** The pane's camera, or the NVR itself for the multi-view and a layout. */
  readonly device: MegaInventoryDevice;
  readonly view: SharedLens | "multiview" | "layout"; readonly generation: number; session: NvrRtcSession | null;
  idleCall: NvrIdleCall | null; releasing: boolean;

  /** The camera, lens or stitch this call shows, and any doorbells it wakes first, fixed at admission. */
  readonly source: Pick<NvrSwitchTarget, "camera" | "channel" | "cameraType" | "sensor" | "cells" | "wake">;

  /** Log event prefix and the detail each line carries. */
  readonly event: "nvr_lens_call" | "nvr_multiview_call" | "nvr_layout_call"; readonly detail: string;

  /** Whether what this call shows is still admitted on current inventory. */
  readonly admitted: () => boolean;
  releasePeer: () => void; release: () => Promise<void>;
}

/**
 * A gateway call to a T8N00 kept connected with no camera. The T8N00 ends the
 * gateway's other calls when one of them hangs up, so a call whose viewers have
 * gone is parked here while other calls on its NVR are in use, and the next
 * pane or view there takes it over. The last call in use hangs up together
 * with every parked call on that NVR.
 */
interface NvrIdleCall {
  readonly station: string; readonly session: NvrRtcSession; readonly controller: AbortController;

  /** True once parked; false when parking failed and the call was closed. */
  readonly parked: Promise<boolean>;
  releasePeer: () => void;
}

/** One private manual sign-in owner; raw lock rows never leave the provider boundary. */
interface RtcPreparationOwner {
  readonly epoch: number;
  readonly generation: number;
  readonly events: ProviderEvents;
  readonly binding: GeneralRtcBinding;
  lockRows: MegaInventory["devices"] | null;
  stage: "stop" | "login" | "challenge" | "startup" | "identity";
}

/**
 * Bridges Mega cloud observations and first-party PPCS streams into callbacks.
 *
 * Startup is deliberately ordered. The provider authenticates, discovers all
 * devices, obtains the station keys needed for camera sessions, then starts
 * push delivery independently. Startup generations prevent late inventory or
 * receiver work from surviving close or replacement. A stream request creates one PPCS session per camera and
 * closes it when the last consumer releases the source. Runtime inventory refresh
 * owns additive discovery, while omitted devices retain their existing state.
 */
export class EufyProvider implements CameraProvider, CaptchaProvider {
  readonly #client: MegaClient;
  readonly #devices = new Map<string, MegaInventoryDevice>();
  #t8203GuestPressSerials = new Set<string>();
  readonly #generalRtcTrials = new Map<string, { parent: string; trial: GeneralRtcTrial }>();
  readonly #generalRtcPins = new GeneralRtcPinLimiter();
  readonly #generalRtcLockOperations = new Map<string, number>();
  readonly #nvrModePushTimes = new Map<string, number>();

  // Connected RTC sources that reported the current mode. A retiring source
  // cannot erase a newer push, a replacement, or a still-connected co-observer.
  readonly #nvrModeObservationOwners = new Map<string, { mode: NvrEffectiveMode | null; sources: Set<NvrRtcSession> }>();
  readonly #nvrModeObserver = new NvrModeObserver((state, retry, reason) => {
    logger.info("nvr_mode_observer_state", `state=${state} retry_ms=${retry ?? "none"} reason=${reason ?? "none"}`);
  });
  #nvrModeInventoryAt: number | null = null;
  #nvrModeAdmission: string | null = null;
  #nvrModePushStartedAt = 0;
  readonly #doorbellTrials = new Map<string, { controller: AbortController; device: MegaInventoryDevice; diagnostic: boolean;
    generation: number; connecting: boolean; retiring: boolean; terminalRetirement: boolean;
    session: DoorbellRtcSession | null; release: () => Promise<void> }>();
  readonly #ppcsStreams = new Map<string, FirstPartyPpcsSession>();
  readonly #diagnosticSourceAttempts = new WeakMap<FirstPartyPpcsSession, number>();
  #diagnosticSourceAttempt = 0;
  readonly #streamStarts = new Map<string, { promise: Promise<void>; cancelled: boolean }>();
  readonly #nvrExplicitOwners = new Map<string, string>();
  readonly #nvrLiveJobs = new Set<string>();
  readonly #nvrLiveIntervals = new Map<string, number>();
  readonly #nvrReadIntervals = new Map<string, number>();
  readonly #nvrViews = new Map<string, { binding: string; value: number }>();

  /** Each camera's chosen lens for its NVR's multi-view cell, where it has a choice, until restart or rebinding. */
  readonly #nvrMultiViewLenses = new Map<string, { binding: string; value: 0 | 1 }>();

  /**
   * NVRs that refused a stitched start. Results on one S4 don't qualify other
   * firmware, so such an NVR's multi-view stays unavailable until the gateway
   * restarts or the NVR's firmware or binding changes.
   */
  readonly #nvrMultiViewRefusals = new Map<string, string>();
  readonly #nvrSettings = new Map<string, { binding: string; values: NvrLiveSettings; nightAt: number; qualityAt: number; trackingAt: number; timer: NodeJS.Timeout | null }>();
  #nvrMediaChecks: { viewer: (serial: string) => boolean; active: (serial: string) => boolean; recording: (serial: string) => boolean; yieldable: (serial: string) => boolean; settling: (serial: string) => boolean; retiring?: (serial: string) => boolean; retireYieldable?: (serial: string, onlyIfUnused?: boolean) => Promise<boolean> } | null = null;
  readonly #nvrTrials = new Map<string, NvrTrialEntry>();
  readonly #nvrOwnCalls = new Map<string, NvrOwnCallEntry>();
  readonly #nvrIdleCalls = new Map<string, Set<NvrIdleCall>>();

  /**
   * Gateway hang-ups still running on each T8N00. A hang-up there ends the
   * gateway's other calls on that NVR, including one placed while it runs, so
   * no call is admitted on that NVR until they have finished.
   */
  readonly #nvrHangUps = new Map<string, Set<Promise<void>>>();

  /** The one station reservation every NVR call on that station shares: ordinary, pane or multi-view. */
  readonly #nvrCallPeers = new Map<string, { readonly owner: symbol | undefined; readonly holders: Set<symbol>; readonly release: () => void }>();

  /** Private card references expire in memory and are never published as filesystem paths. */
  readonly #recordingReferences = new Map<string, { serial: string; record: CameraStoredRecord; expiresAt: number }>();
  readonly #recordingIdSecret = randomBytes(32);
  #recordingClosing = false;
  #recordingIndexActive = false;
  #cloudReads = 0;
  readonly #recordingIndexCooldowns = new Map<string, number>();
  readonly #recordingReservations = new Set<string>();
  readonly #trialPeers = new Map<string, symbol>();
  #classicLocks: SmartLockState[] = [];

  /** Recent readings taken from standalone locks themselves, kept while Eufy's cloud catches up. */
  readonly #directLockReadings = new Map<string, DirectLockReading>();

  /** Runs one standalone lock command at a time, so locking two doors together works. */
  #lockCommandQueue: Promise<unknown> = Promise.resolve();
  #parameterCheck: AbortController | null = null;
  readonly #localMotionAborters = new Map<string, AbortController>();
  readonly #lockStatusAborters = new Map<string, AbortController>();
  readonly #lockStatusCooldowns = new Map<string, number>();
  #lockStatusTime = 0;
  #lockStatusSequence = 0;
  readonly #manualControlAborters = new Map<string, AbortController>();
  readonly #nvrPowerEntries = new Map<string, { controller: AbortController; session: NvrRtcSession | null }>();
  readonly #nvrPowerCooldowns = new Map<string, number>();
  readonly #nvrGuardEntries = new Map<string, { controller: AbortController; session: NvrRtcSession | null; attempted: boolean; warned: boolean }>();
  readonly #nvrGuardLatches = new Set<string>();
  readonly #nvrGuardCooldowns = new Map<string, number>();
  readonly #localMotionCooldowns = new Map<string, number>();
  readonly #trialSessions = new Map<string, FirstPartyPpcsSession>();
  readonly #trialSirenStops = new Map<string, { readonly cameraId: string; readonly stop: () => Promise<void>; readonly finished: Promise<void> }>();
  readonly #recordingSessions = new Map<string, FirstPartyPpcsSession>();

  /** Public keys of T8520 locks, kept only in memory so later commands need no extra cloud request. */
  readonly #lockPublicKeys = new Map<string, string>();
  readonly #dskKeys = new Map<string, { readonly key: string; readonly expiresAt: number | null }>();
  readonly #dskRefreshes = new Map<string, Promise<{ readonly key: string; readonly expiresAt: number | null } | null>>();
  readonly #cipherKeys = new Map<string, string>();
  readonly #cipherFlights = new Map<string, Promise<PpcsCipherKeyOutcome>>();
  readonly #originalCipherKeys = new Map<string, readonly string[]>();
  readonly #originalCipherFlights = new Map<string, Promise<readonly string[]>>();

  /** One provider lifetime salts log references without publishing notification or device IDs. */
  readonly #visitLogSecret = randomBytes(32);
  readonly #pictureOwners = new Map<string, PushPictureOwner>();
  readonly #pictureRecoveryCooldowns = new Map<string, number>();
  readonly #pushSnapshotQueues = new Map<string, Promise<void>>();
  readonly #pushDeduplicator = new PushEventDeduplicator();
  readonly #t8417ReadShapes = new T8417ReadShapeTracker();
  readonly #stationRefreshFailures = new Map<string, number>();
  readonly #stationReadConfirmed = new Set<string>();
  readonly #stationStorageDiagnosticLogged = new Set<string>();
  readonly #stations = new Map<string, HomeBaseState>();
  readonly #stationOperations = new Map<string, Promise<HomeBaseState>>();
  /** Raw inventory proof is retired at fetch start, never filled from metadata or live overlays. */
  readonly #e21Inventory = new Map<string, { readonly device: MegaInventoryDevice; readonly generation: number; readonly sequence: number }>();
  #e21FetchSequence = 0;

  readonly #cameraOperations = new Map<string, Promise<CameraIdentity>>();
  readonly #cameraCapabilityOperations = new Map<string, Promise<CameraIdentity>>();
  readonly #streamingQualityOperations = new Map<string, Promise<CameraIdentity>>();
  readonly #audioRecordingOperations = new Map<string, Promise<CameraIdentity>>();
  readonly #motionOperations = new Map<string, Promise<void>>();

  /** Hold peer ownership through predecessor completion, even when a queued caller expires. */
  readonly #homeBaseMotionOperations = new Map<string, Promise<void>>();
  readonly #motionAborters = new Set<AbortController>();
  readonly #guardModeOperations = new Map<string, Promise<CameraIdentity>>();
  readonly #nightVisionOperations = new Map<string, Promise<CameraIdentity>>();
  readonly #lightOperations = new Map<string, Promise<void>>();
  readonly #cameraSirenOperations = new Map<string, Promise<void>>();
  readonly #cameraSirenAborters = new Map<string, AbortController>();
  readonly #panControlOperations = new Map<string, Promise<void>>();
  readonly #pendingSensorMotionCloudConfirmations = new Map<string, { receivedAt: number }>();
  /** One paced inventory retry belongs to the current startup generation. */
  #startupInventoryRetry: NodeJS.Timeout | null = null;

  /** Fresh partial discovery may restore media, while confirmation reads remain complete-only. */
  #inventoryIncomplete = false;

  readonly #sensorMotionClocks = new Map<string, { device: MegaInventoryDevice; clock: InventoryMotionClock }>();
  readonly #liveDeviceReads = new Map<string, MegaInventoryReads>();
  readonly #liveDeviceParamTypes = new Map<string, readonly number[]>();
  #push: MegaPushReceiver | null = null;
  #startupGeneration = 0;
  #events: ProviderEvents | null = null;
  #captchaChallenge: CaptchaChallenge | null = null;
  #verificationRequired = false;

  // Each new code request is a full login, so requests are spaced to keep
  // repeated presses well short of Eufy's login attempt limit.
  #verificationCodeRequestAllowedAt = 0;
  #stationRefreshTimer: ReturnType<typeof setInterval> | null = null;
  #inventoryRefreshTimer: ReturnType<typeof setInterval> | null = null;
  #inventoryReadyGeneration: number | null = null;
  #inventoryRefresh: InventoryRefresh | null = null;
  #inventoryTrailingRefresh: Promise<InventoryRefresh | null> | null = null;
  #inventoryKeyFailures = 0;

  #locks: E30LockProvider | null = null;

  /** Manual preparation is process-owned and never persists an account, token or login secret. */
  readonly #rtcPreparation = new GeneralRtcPreparation(epoch => this.#failRtcPreparation(epoch, "deadline"));
  #rtcPreparationOwner: RtcPreparationOwner | null = null;

  /**
   * Borrow account configuration and own sessions until provider shutdown.
   *
   * @param eventRecoveryWait Schedule cancellable waits for recordings to become available. The default lets a closing process exit.
   */
  constructor(private readonly config: EufyProviderConfig,
    private readonly eventRecoveryWait: (milliseconds: number, signal: AbortSignal) => Promise<void> =
      (milliseconds, signal) => cancellableDelay(milliseconds, undefined, { signal, ref: false })) {
    this.#client = new MegaClient({
      email: config.username,
      password: config.password,
      country: config.country,
      persistentDirectory: config.persistentDirectory,
      experimentalGeneralRtc: config.experimentalGeneralRtc === true,
    });
  }

  /** Query one opt-in lock through its separately owned MQTT operation. */
  async refreshLock(serial: string, signal?: AbortSignal): Promise<SmartLockState> {
    this.#assertRtcPreparationIdle();
    if (this.#generalRtcReserved(serial)) throw new E30LockError("busy");
    if (!this.#locks) throw new E30LockError("unavailable");
    return this.#withGeneralRtcLockOperation(serial, () => this.#locks!.refresh(serial, signal));
  }

  /** Change lock state once and require an independent correlated query response. */
  async setLockState(serial: string, locked: boolean, signal?: AbortSignal, onDispatch?: () => void): Promise<LockActionResult> {
    this.#assertRtcPreparationIdle();
    if (this.#generalRtcReserved(serial)) throw new E30LockError("busy");
    if (this.#classicLocks.some(lock => lock.serial === serial && lock.controlSupported)) {
      const turn = this.#lockCommandQueue.then(() => this.#withGeneralRtcLockOperation(serial, () => this.#setStandaloneLockState(serial, locked, signal, onDispatch)));
      this.#lockCommandQueue = turn.catch(() => undefined);
      return turn;
    }
    if (!this.#locks) throw new E30LockError("unavailable");
    return this.#withGeneralRtcLockOperation(serial, () => this.#locks!.setLocked(serial, locked, signal, onDispatch));
  }

  /** Run one owned command, publish what the lock itself reported and reduce failures to the public categories. */
  async #setStandaloneLockState(serial: string, locked: boolean, signal?: AbortSignal, onDispatch?: () => void): Promise<LockActionResult> {

    // An automation may ask again at once, so wait out the short rest between connections instead of failing.
    const rest = (this.#lockStatusCooldowns.get(serial) ?? 0) - Date.now();
    if (rest > 0) {
      try { await cancellableDelay(Math.min(rest, 10_000), undefined, signal ? { signal } : undefined); }
      catch { throw new E30LockError("unavailable"); }
    }
    let result: LockCommandResult, state: SmartLockState | null = null;

    // From here the bolt may move, so a cloud value that arrives before the result must not show the old state as current.
    const dispatched = (): void => {
      this.#directLockReadings.set(serial, { state: "unknown", batteryPercent: null, readAt: Date.now() });
      onDispatch?.();
    };

    // Publish as soon as the lock has answered. Closing the connection takes time, and a change meanwhile must count as later.
    const onResult = ({ after, batteryPercent }: LockCommandResult): void => {
      state = this.#publishStandaloneLock(serial, { state: after, batteryPercent, readAt: Date.now() });
    };
    try { result = await this.runLockCommandTrial(serial, locked ? "lock" : "unlock", signal ?? new AbortController().signal, dispatched, onResult); }
    catch (error) {
      const failure = error instanceof T85V0StatusError ? error : new T85V0StatusError("session");
      logger.warn("lock_command_failed", t85v0StatusFailureSummary(failure));
      if (failure.detail?.commandSent) this.#publishStandaloneLock(serial, { state: "unknown", batteryPercent: null, readAt: Date.now() });
      throw new E30LockError(failure.detail?.commandSent ? "outcome_unknown" : failure.stage === "busy" ? "busy" : "unavailable");
    }
    if (result.outcome === "refused") throw new E30LockError(result.after === result.before ? "refused" : "outcome_unknown");
    if (result.outcome === "unconfirmed" || !result.confirmation || !state) throw new E30LockError("outcome_unknown");
    return { ...state as SmartLockState, confirmation: result.confirmation };
  }

  /** Publish one direct reading. "unknown" means the bolt may have moved, and lasts until a later observation. */
  #publishStandaloneLock(serial: string, reading: DirectLockReading): SmartLockState | null {
    const current = this.#classicLocks.find(lock => lock.serial === serial);
    if (!current) return null;
    this.#directLockReadings.set(serial, reading);
    const next = withDirectReading(current, reading);
    this.#classicLocks = this.#classicLocks.map(lock => lock === current ? next : lock);
    this.#publishLocks();
    return next;
  }

  /** Publish both lock families together, because each update replaces the whole list. */
  #publishLocks(): void {
    if (this.#locks || this.config.experimentalModelControls) this.#events?.locks?.([...(this.#locks?.list() ?? []), ...this.#classicLocks]);
  }

  /** Forward one closed settings operation through the lock registry's shared lease. */
  async setLockSetting(serial: string, change: E30LockSettingChange, signal?: AbortSignal, onDispatch?: () => void): Promise<SmartLockState> {
    this.#assertRtcPreparationIdle();
    if (this.#generalRtcReserved(serial)) throw new E30LockError("busy");
    if (!this.#locks) throw new E30LockError("unavailable");
    return this.#withGeneralRtcLockOperation(serial, () => this.#locks!.setSetting(serial, change, signal, onDispatch));
  }


  /** Preserve the ordinary media key contract while sharing the classified private lookup. */
  async #resolveCipherKey(cipherId: number, peer: MegaInventoryDevice): Promise<string | undefined> {
    const outcome = await this.#resolveCipherKeyOutcome(cipherId, peer);
    return outcome.kind === "key" ? outcome.value : undefined;
  }

  /**
   * Fetch one original HomeBase's RSA candidates, sharing work between its cameras.
   * The account-only shape used by v4 is tried first. The station-named shape is a fallback,
   * because the cloud client serializes requests. Keys stay in memory and are never logged.
   */
  async #resolveOriginalHomeBaseKeys(cipherId: number, peer: MegaInventoryDevice): Promise<readonly string[]> {
    const owner = peer.adminUserId;
    if (!owner) return [];
    const generation = this.#startupGeneration;
    const cacheKey = JSON.stringify([generation, peer.serial, peer.p2pDid, owner, cipherId]);
    const cached = this.#originalCipherKeys.get(cacheKey);
    if (cached) return cached;
    let pending = this.#originalCipherFlights.get(cacheKey);
    if (!pending) {
      pending = (async (): Promise<readonly string[]> => {
        let answered = false;
        for (const field of ["omitted", "sn"] as const) {
          if (generation !== this.#startupGeneration) break;
          let rows: readonly Record<string, unknown>[];
          try {
            rows = await this.#client.getCiphers([cipherId], owner, peer.serial, field);
          } catch {

            // The other request shape may still answer.
            continue;
          }
          answered = true;
          const keys = rows.flatMap((row) => (
            Number(row.cipher_id) === cipherId && typeof row.private_key === "string" && row.private_key ? [row.private_key] : []
          ));
          if (keys.length > 0) {
            if (generation === this.#startupGeneration) this.#originalCipherKeys.set(cacheKey, keys);
            return keys;
          }
        }
        if (!answered) throw new Error("Original HomeBase key lookup unavailable");
        return [];
      })();
      this.#originalCipherFlights.set(cacheKey, pending);
    }
    try {
      return await pending;
    } finally {
      if (this.#originalCipherFlights.get(cacheKey) === pending) this.#originalCipherFlights.delete(cacheKey);
    }
  }

  /** Classify lookup ownership without returning arbitrary errors or sharing session failure phases. */
  async #resolveCipherKeyOutcome(cipherId: number, peer: MegaInventoryDevice): Promise<PpcsCipherKeyOutcome> {
    if (!peer.adminUserId) return { kind: "missing_key" };
    const generation = this.#startupGeneration;
    const current = (): boolean => {
      const live = this.#devices.get(peer.serial);
      return generation === this.#startupGeneration && !this.#recordingClosing && !!live
        && !inventoryBindingChanged(peer, live) && live.p2pDid === peer.p2pDid && live.p2pConnection === peer.p2pConnection;
    };
    const cacheKey = JSON.stringify([peer.serial, peer.adminUserId, cipherId]);
    const cached = this.#cipherKeys.get(cacheKey);
    if (cached) return current() ? { kind: "key", value: cached } : { kind: "retired" };
    let pending = this.#cipherFlights.get(cacheKey);
    if (!pending) {
      pending = (async (): Promise<PpcsCipherKeyOutcome> => {
        try {
          const ciphers = await this.#client.getCiphers([cipherId], peer.adminUserId!, peer.serial);
          if (!current()) return { kind: "retired" };
          if (!Array.isArray(ciphers)) throw new TypeError("Invalid cipher collection");
          const matches = ciphers.filter(cipher => {
            const id = cipher.cipher_id;
            return (typeof id === "number" && Number.isSafeInteger(id)
              || typeof id === "string" && /^\d{1,10}$/.test(id)) && Number(id) === cipherId;
          });
          const key = matches.length === 1 && typeof matches[0]!.ecc_private_key === "string" ? matches[0]!.ecc_private_key : undefined;
          if (key) { this.#cipherKeys.set(cacheKey, key); return { kind: "key", value: key }; }
          return { kind: "missing_key", confirmedAbsent: ciphers.length === 0 };
        } catch (error) {
          if (!current()) return { kind: "retired" };
          let reason = "unknown";
          try { reason = this.#client.isSessionInvalidError(error) ? "session_invalid" : error instanceof TypeError ? "transport" : error instanceof Error ? "request" : "unknown"; } catch {}
          logger.warn("cipher_lookup_unavailable", `Mega cipher lookup unavailable: reason=${reason}`);
          return { kind: "lookup_failed" };
        }
      })();
      this.#cipherFlights.set(cacheKey, pending);
    }
    try {
      const outcome = await pending;
      if (!current()) return { kind: "retired" };
      return outcome.kind === "retired" ? { kind: "lookup_failed" } : outcome;
    } finally { if (this.#cipherFlights.get(cacheKey) === pending) this.#cipherFlights.delete(cacheKey); }
  }

  async #dskKey(peerSerial: string): Promise<{ readonly key: string; readonly expiresAt: number | null } | null> {
    const cached = this.#dskKeys.get(peerSerial);
    if (!dskKeyNeedsRefresh(cached)) return cached ?? null;
    const pending = this.#dskRefreshes.get(peerSerial);
    if (pending) return await pending;
    const generation = this.#startupGeneration;
    const category = this.#devices.get(peerSerial)?.category === "eufy_care" ? "eufy_care" : "eufy_security";
    const refresh = this.#client.dskKeys([{ serial: peerSerial, category }]).then((keys) => {
      if (generation !== this.#startupGeneration) throw new Error("Device key lookup cancelled");
      const replacement = keys[peerSerial] ?? null;
      if (replacement) {
        this.#dskKeys.set(peerSerial, replacement);
        return replacement;
      }
      if (cached && cached.expiresAt !== null && cached.expiresAt > Date.now()) {
        logger.warn("dsk_refresh_deferred", "PPCS lookup-key refresh returned no replacement before expiry; using the still-valid cached key");
        return cached;
      }
      return null;
    }).catch((error: unknown) => {
      if (generation !== this.#startupGeneration) throw new Error("Device key lookup cancelled");
      if (cached && cached.expiresAt !== null && cached.expiresAt > Date.now()) {
        logger.warn("dsk_refresh_deferred", "PPCS lookup-key refresh failed before expiry; using the still-valid cached key");
        return cached;
      }
      throw error;
    }).finally(() => {
      if (this.#dskRefreshes.get(peerSerial) === refresh) this.#dskRefreshes.delete(peerSerial);
    });
    this.#dskRefreshes.set(peerSerial, refresh);
    return await refresh;
  }

  /** Read cloud metadata only for a camera admitted in the current account. */
  async cloudHistory(serial: string, query: CloudHistoryQuery): Promise<readonly CloudHistoryRecord[]> {
    this.#assertRtcPreparationIdle();
    this.#cloudReads++;
    try {
      this.#assertLegacyCamera(serial);
      const camera = this.#devices.get(serial);
      if (!camera || !isSupportedCameraType(camera)) throw new Error("Camera not found");
      return await this.#client.cloudHistory(serial, query);
    } finally { this.#cloudReads--; }
  }

  /** Read unconfirmed calendar hints without modifying inventory or retained media. */
  async cloudCalendar(serial: string, query: CloudCalendarQuery, signal: AbortSignal): Promise<CloudCalendarResult> {
    this.#assertRtcPreparationIdle();
    this.#cloudReads++;
    try {
      this.#assertLegacyCamera(serial);
      const original = this.#devices.get(serial), generation = this.#startupGeneration;
      if (!this.config.experimentalCloudRecordings || !original || !isSupportedCameraType(original)
        || !this.#client.isAuthenticated || this.#recordingClosing || signal.aborted) throw new CloudCalendarError("admission");
      const current = (): void => {
        if (signal.aborted || this.#recordingClosing || generation !== this.#startupGeneration) throw new CloudCalendarError("cancelled");
        if (!this.#client.isAuthenticated) throw new CloudCalendarError("auth");
        const live = this.#devices.get(serial);
        if (!live || inventoryBindingChanged(original, live)) throw new CloudCalendarError("inventory");
      };
      const fresh = async (): Promise<void> => {
        current();
        let inventory: MegaInventory;
        try { inventory = await this.#client.inventory(signal); }
        catch { throw new CloudCalendarError(signal.aborted ? "cancelled" : "inventory"); }
        current();
        if (!inventory || !Array.isArray(inventory.devices)) throw new CloudCalendarError("inventory");
        if (inventory.devices.filter(row => safeValue(row.device_sn, 128) === serial).length !== 1) throw new CloudCalendarError("inventory");
        const device = parseMegaInventory(inventory).find(row => row.serial === serial);
        if (!device || inventoryBindingChanged(original, device)) throw new CloudCalendarError("inventory");
      };
      await fresh();
      const result = await this.#client.cloudCalendar(serial, original.parentSerial || serial, query, signal);
      current(); await fresh(); current();
      logger.info("cloud_calendar_read", `days=${result.days.length} dropped_rows=${result.droppedRows}`);
      return { month: result.month, days: result.days };
    } finally { this.#cloudReads--; }
  }

  /** Prepare existing cloud video for one currently admitted camera without waking or controlling it. */
  async cloudRecordingTrial(serial: string, id: string, query: CloudHistoryQuery, signal: AbortSignal): Promise<Buffer> {
    this.#assertRtcPreparationIdle();
    this.#cloudReads++;
    try {
      this.#assertLegacyCamera(serial);
      const device = this.#devices.get(serial), generation = this.#startupGeneration;
      if (!this.config.experimentalCloudRecordings || !device || !isSupportedCameraType(device)
        || this.#recordingClosing || signal.aborted || !this.#client.isAuthenticated) throw new CloudRecordingError("admission");
      const media = await this.#client.cloudRecordingTrial(serial, device.parentSerial, id, query, signal);
      const current = this.#devices.get(serial);
      if (signal.aborted || this.#recordingClosing || generation !== this.#startupGeneration || !current
        || inventoryBindingChanged(device, current) || current.adminUserId !== device.adminUserId) {
        media.fill(0); throw new CloudRecordingError("cancelled");
      }
      return media;
    } finally { this.#cloudReads--; }
  }

  /**
   * Reserve one exact direct C31 for a manual index test without changing settings.
   * Fresh cloud bindings bracket the source-defined query. The result contains
   * no recording references, and its success does not establish playback.
   */
  async readRecordingIndexTrial(serial: string, signal: AbortSignal, window?: C31IndexWindow): Promise<C31IndexSummary> {
    const selected = window ? { beginTime: window.beginTime, endTime: window.endTime } : undefined;
    if (selected) validateC31IndexWindow(selected.beginTime, selected.endTime, Math.floor(Date.now() / 1000));
    return await this.#c31RecordingOperation(serial, signal, async (session, current) => {
      const end = Math.floor(Date.now() / 1000);
      return await session.readC31RecordingIndex(selected?.beginTime ?? end - 1800, selected?.endTime ?? end, current);
    });
  }

  /** Retrieve one separately consented continuous preview under the signed-in account and fresh index. */
  async readC31ContinuousTrial(serial: string, begin: number, signal: AbortSignal): Promise<Buffer> {
    this.#assertRtcPreparationIdle();
    validateC31IndexWindow(begin, begin + 10, Math.floor(Date.now() / 1000));
    const account = this.#client.authenticatedUserId(), binding = this.#client.authenticatedBinding();
    if (!account || !binding) throw new C31IndexError("admission");
    return await this.#c31RecordingOperation(serial, signal, async (session, current) => {
      const valid = (): void => { current(); if (!binding()) throw new C31IndexError("cancelled"); };
      return await session.readC31ContinuousClip(begin, account, signal, valid);
    }, 90);
  }

  /** Reserve and retire the exact C31 peer while fresh inventory brackets one owned operation. */
  async #c31RecordingOperation<T>(serial: string, signal: AbortSignal,
    operation: (session: FirstPartyPpcsSession, current: () => void) => Promise<T>, maxSeconds = 45): Promise<T> {
    this.#assertRtcPreparationIdle();
    this.#assertLegacyCamera(serial);
    const device = this.#devices.get(serial), generation = this.#startupGeneration;
    const route = device ? ppcsStreamRoute(device, this.#devices) : null;
    if (!this.config.experimentalModelControls || !device || device.model !== "T817L"
      || device.deviceType !== 10031 || device.channel !== 0 || !device.adminUserId
      || !route || route.homeBaseAttached || route.peer.serial !== device.serial
      || !isPpcsRouteReady(device, this.#devices, new Set(this.#dskKeys.keys()))) throw new C31IndexError("admission");
    if (this.#localMotionAborters.size || this.#recordingIndexActive || this.#panControlOperations.has(serial) || this.#recordingPeerReserved(serial)
      || this.#ppcsStreams.has(serial) || this.#streamStarts.has(serial)
      || (this.#recordingIndexCooldowns.get(serial) ?? 0) > Date.now()) throw new C31IndexError("busy");
    const current = (): void => {
      const fresh = this.#devices.get(serial);
      if (signal.aborted || this.#recordingClosing || generation !== this.#startupGeneration) throw new C31IndexError("cancelled");
      if (!fresh || !this.#sameE21Binding(device, fresh) || fresh.adminUserId !== device.adminUserId) throw new C31IndexError("admission");
    };
    const freshBinding = async (): Promise<void> => {
      current();
      const inventory = await this.#client.inventory(signal);
      current();
      if (inventory.devices.filter(row => row.device_sn === serial).length !== 1) throw new C31IndexError("admission");
      const fresh = parseMegaInventory(inventory).find(row => row.serial === serial);
      if (!fresh || inventoryBindingChanged(device, fresh) || fresh.adminUserId !== device.adminUserId) throw new C31IndexError("admission");
    };
    this.#recordingIndexActive = true;
    this.#recordingReservations.add(serial);
    let session: FirstPartyPpcsSession | null = null;
    const abort = (): void => { session?.close(); };
    signal.addEventListener("abort", abort, { once: true });
    try {
      await freshBinding();
      const peer = route.peer, dsk = await this.#dskKey(peer.serial);
      current();
      if (!dsk) throw new C31IndexError("admission");
      session = new FirstPartyPpcsSession({ stationSerial: peer.serial, p2pDid: peer.p2pDid!,
        appConnection: peer.p2pConnection!, localAddress: homeBaseLocalAddress(peer, this.config.homeBaseLocalAddresses ?? []), dskKey: dsk.key,
        channel: 0, cameraModel: "T817L", stationModel: peer.model, recordingCameraSerial: device.serial,
        accountId: device.adminUserId, homeBaseAttached: false, purpose: "control", maxSeconds,
        resolveCipherKey: id => this.#resolveCipherKey(id, peer) });
      this.#recordingSessions.set(serial, session);
      await session.start(); current();
      const result = await operation(session, current);
      current(); await freshBinding(); current();
      return result;
    } catch (error) {
      throw error instanceof C31IndexError ? error : new C31IndexError(signal.aborted ? "cancelled" : "session");
    } finally {
      signal.removeEventListener("abort", abort); session?.close(); await session?.waitUntilClosed();
      if (this.#recordingSessions.get(serial) === session) this.#recordingSessions.delete(serial);
      this.#recordingReservations.delete(serial); this.#recordingIndexActive = false;
      this.#recordingIndexCooldowns.delete(serial); this.#recordingIndexCooldowns.set(serial, Date.now() + 10_000);
      while (this.#recordingIndexCooldowns.size > 100) this.#recordingIndexCooldowns.delete(this.#recordingIndexCooldowns.keys().next().value!);
    }
  }

  /**
   * Read one explicitly requested cloud profile under the current account and fresh inventory snapshots.
   * This flight owns cancellation only. It never ingests those snapshots into
   * normal state, opens a peer, or treats cached candidates as control readback.
   * The HTTP caller requires authenticated per-request consent independently
   * of the experimental setting that enables device controls.
   */
  async readReportedParameters(serial: string, signal: AbortSignal, source?: "device_list"): Promise<ParameterCheckSummary> {
    if (this.#rtcPreparation.gated) throw new ParameterCheckError("busy");
    if (this.#recordingClosing) throw new ParameterCheckError("shutdown");
    if (!this.config.apiAuthenticationConfigured) throw new ParameterCheckError("unauthorized");
    if (this.#parameterCheck || this.#rtcPreparation.gated) throw new ParameterCheckError("busy");
    const device = this.#devices.get(serial), generation = this.#startupGeneration;
    if (!device || !((device.model === "T8410" && device.deviceType === 31)
      || (device.model === "T8417" && device.deviceType === 105) || (device.model === "T8030" && device.deviceType === 18)
      || (device.model === "T8910" && device.deviceType === 10)
      || (device.model === "T8170" && device.deviceType === 48))) throw new ParameterCheckError("unsupported");
    if (source !== undefined && (source !== "device_list" || device.model !== "T8910")) throw new ParameterCheckError("unsupported");
    const attached = !!device.parentSerial && device.parentSerial !== serial;
    const parent = attached ? this.#devices.get(device.parentSerial) : undefined;
    if ((device.model === "T8910" || device.model === "T8170") && !attached) throw new ParameterCheckError("unsupported");
    if (device.model === "T8170" && (!parent || parent.model !== "T8030" || parent.deviceType !== 18
      || device.channel === null || !Number.isInteger(device.channel) || device.channel < 0 || device.channel > 31)) {
      throw new ParameterCheckError("unsupported");
    }
    if (attached && ((device.model !== "T8417" && device.model !== "T8910" && device.model !== "T8170") || !parent
      || !((parent.model === "T8010" && parent.deviceType === 0) || (parent.model === "T8030" && parent.deviceType === 18))
      || device.channel === null || device.channel < 0 || device.channel > 254 || !Number.isInteger(device.channel))) throw new ParameterCheckError("unsupported");

    // Cloud reads use the current session token. Eufy authorizes that token,
    // rather than treating an inventory administrator ID as an account-role proof.
    if (!source && (!device.adminUserId || (parent && parent.adminUserId !== device.adminUserId))) {
      logger.warn("reported_parameter_check", `model=${device.model} outcome=owner_binding_unavailable`);
      throw new ParameterCheckError("owner_binding_unavailable");
    }
    const binding = this.#client.authenticatedBinding();
    if (!binding) throw new ParameterCheckError("unauthorized");
    const controller = new AbortController();
    this.#parameterCheck = controller;
    let timedOut = false;
    const abort = (): void => controller.abort();
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
    const timer = setTimeout(() => { timedOut = true; abort(); }, 30_000);
    const current = (): void => {
      if (this.#recordingClosing) throw new ParameterCheckError("shutdown");
      if (controller.signal.aborted) throw new ParameterCheckError(timedOut ? "timeout" : "cancelled");
      const active = this.#devices.get(serial), activeParent = parent ? this.#devices.get(parent.serial) : undefined;
      if (generation !== this.#startupGeneration || !binding() || !active || inventoryBindingChanged(device, active)
        || (parent && (!activeParent || inventoryBindingChanged(parent, activeParent)))) throw new ParameterCheckError("binding_changed");
    };
    const owned = async <T>(operation: () => Promise<T>): Promise<T> => {
      current();
      let cancel!: () => void;
      const cancelled = new Promise<never>((_resolve, reject) => {
        cancel = () => { try { current(); } catch (error) { reject(error); } };
        controller.signal.addEventListener("abort", cancel, { once: true });
        if (controller.signal.aborted) cancel();
      });
      try { const result = await Promise.race([Promise.resolve().then(() => { current(); return operation(); }), cancelled]); current(); return result; }
      finally { controller.signal.removeEventListener("abort", cancel); }
    };
    const fresh = async () => {
      let inventory;
      try { inventory = await owned(() => source === "device_list"
        ? this.#client.inventory(controller.signal, { includeChargingDays: false })
        : this.#client.inventory(controller.signal)); }
      catch (error) { throw error instanceof ParameterCheckError ? error : new ParameterCheckError("inventory"); }
      const rows = parseMegaInventory(inventory);
      for (const selected of parent ? [device, parent] : [device]) {
        const raw = inventory.devices.filter(row => row.device_sn === selected.serial);
        const parsed = rows.find(row => row.serial === selected.serial);
        if (raw.length !== 1 || raw[0]!.device_type !== selected.deviceType || !parsed || inventoryBindingChanged(selected, parsed)) throw new ParameterCheckError("binding_changed");
      }
      if (parent && rows.filter(row => row.parentSerial === parent.serial && row.channel === device.channel).length !== 1) throw new ParameterCheckError("binding_changed");
      const params = inventory.devices.find(row => row.device_sn === serial)!.params;
      return { params: params === undefined ? [] : params };
    };
    try {
      const before = await fresh();
      let summary: ParameterCheckSummary;
      if (source === "device_list") {
        await owned(() => waitForMotionListComparison(controller.signal));
        const after = await fresh();
        summary = projectDeviceListMotion(before, after);
      } else {
        summary = await owned(() => this.#client.readReportedParameters(serial, device.model as ParameterCheckModel, controller.signal));
        await fresh();
      }
      current();
      logger.info("reported_parameter_check", parameterCheckLog(summary));
      return summary;
    } catch (error) {
      const failure = error instanceof ParameterCheckError ? error : new ParameterCheckError("request");
      logger.warn("reported_parameter_check", `model=${device.model} outcome=${failure.stage}`);
      throw failure;
    } finally {
      clearTimeout(timer); signal.removeEventListener("abort", abort); controller.abort();
      if (this.#parameterCheck === controller) this.#parameterCheck = null;
    }
  }

  /**
   * Watch one exact T8910 channel without changing sensor or phone settings.
   * A parent-wide lease excludes local controls and media. Results are candidate
   * counts only and are discarded if the fresh binding cannot be rechecked.
   */
  async readLocalMotionTrial(serial: string, signal: AbortSignal): Promise<LocalMotionSummary> {
    this.#assertRtcPreparationIdle();
    const device = this.#devices.get(serial), generation = this.#startupGeneration;
    const peer = device ? this.#devices.get(device.parentSerial) : undefined;
    const admitted = (rows: readonly MegaInventoryDevice[]): boolean => {
      if (!device || !peer || device.model !== "T8910" || device.deviceType !== 10
        || device.channel === null || !Number.isInteger(device.channel) || device.channel < 0 || device.channel > 254
        || !device.adminUserId || device.adminUserId !== peer.adminUserId
        || !((peer.model === "T8010" && peer.deviceType === 0) || (peer.model === "T8030" && peer.deviceType === 18))
        || device.parentSerial === device.serial || !peer.p2pDid || !peer.p2pConnection
        || !this.#dskKeys.has(peer.serial)) return false;
      const children = rows.filter(row => row.serial === serial);
      const parents = rows.filter(row => row.serial === peer.serial);
      return children.length === 1 && parents.length === 1
        && rows.filter(row => row.parentSerial === peer.serial && row.channel === device.channel).length === 1
        && !inventoryBindingChanged(device, children[0]!) && children[0]!.adminUserId === device.adminUserId
        && !inventoryBindingChanged(peer, parents[0]!) && parents[0]!.adminUserId === peer.adminUserId
        && parents[0]!.p2pDid === peer.p2pDid && parents[0]!.p2pConnection === peer.p2pConnection;
    };
    if (!this.config.experimentalModelControls || !admitted([...this.#devices.values()]) || signal.aborted || this.#recordingClosing) throw new LocalMotionError("admission");
    const station = peer!;
    const related = [...this.#devices.values()].filter(row => row.serial === station.serial || row.parentSerial === station.serial);
    const controls = [this.#cameraOperations, this.#cameraCapabilityOperations, this.#streamingQualityOperations,
      this.#audioRecordingOperations, this.#motionOperations, this.#nightVisionOperations, this.#guardModeOperations,
      this.#lightOperations, this.#panControlOperations, this.#cameraSirenOperations];
    if (this.#trialPeers.size || this.#recordingIndexActive || this.#localMotionAborters.size
      || this.#stationOperations.has(station.serial) || this.#stationHasActiveMedia(station.serial)
      || related.some(row => this.#streamStarts.has(row.serial) || controls.some(map => map.has(row.serial)))
      || (this.#localMotionCooldowns.get(station.serial) ?? 0) > Date.now()) throw new LocalMotionError("busy");
    const controller = new AbortController();
    const releaseTrialPeer = this.#reserveTrialPeer(station.serial); this.#localMotionAborters.set(station.serial, controller);
    let session: FirstPartyPpcsSession | null = null, collector: LocalMotionCollector | null = null;
    let failure: LocalMotionError | null = null, finished = false;
    let watchTimer: ReturnType<typeof setTimeout> | undefined;
    const abort = (): void => { controller.abort(); session?.close(); };
    const deadline = setTimeout(() => { failure = new LocalMotionError("timeout"); abort(); }, 90_000);
    const bindingTimer = setInterval(() => {
      if (!admitted([...this.#devices.values()]) || generation !== this.#startupGeneration || this.#recordingClosing) {
        failure = new LocalMotionError("cancelled"); abort();
      }
    }, 1_000);
    signal.addEventListener("abort", abort, { once: true });
    const current = (): void => {
      if (controller.signal.aborted || signal.aborted || this.#recordingClosing || generation !== this.#startupGeneration) {
        throw failure ?? new LocalMotionError("cancelled");
      }
      if (!admitted([...this.#devices.values()])) throw new LocalMotionError("admission");
    };
    const owned = async <T>(operation: () => Promise<T>): Promise<T> => {
      current();
      let cancel!: () => void;
      const aborted = new Promise<never>((_resolve, reject) => {
        cancel = () => reject(failure ?? new LocalMotionError("cancelled"));
        controller.signal.addEventListener("abort", cancel, { once: true });
        if (controller.signal.aborted) cancel();
      });
      try { const result = await Promise.race([operation(), aborted]); current(); return result; }
      finally { controller.signal.removeEventListener("abort", cancel); }
    };
    const fresh = async (): Promise<void> => {
      const inventory = await owned(() => this.#client.inventory(controller.signal));
      if (inventory.devices.filter(row => row.device_sn === serial).length !== 1
        || inventory.devices.filter(row => row.device_sn === station.serial).length !== 1
        || !admitted(parseMegaInventory(inventory))) throw new LocalMotionError("admission");
    };
    try {
      await fresh();
      const dsk = await owned(() => this.#dskKey(station.serial));
      if (!dsk) throw new LocalMotionError("admission");
      session = new FirstPartyPpcsSession({ stationSerial: station.serial, p2pDid: station.p2pDid!,
        appConnection: station.p2pConnection!, localAddress: homeBaseLocalAddress(station, this.config.homeBaseLocalAddresses ?? []), dskKey: dsk.key,
        channel: device!.channel!, cameraModel: "T8910", stationModel: station.model,
        accountId: station.adminUserId!, homeBaseAttached: true, purpose: "passive", maxSeconds: 65,
        resolveCipherKey: id => this.#resolveCipherKey(id, station),
        onSensorMotion: observation => {
          if (!collector || finished || controller.signal.aborted) return;
          try { current(); collector.observe(observation, Date.now()); }
          catch { failure = new LocalMotionError("admission"); abort(); }
        } });
      this.#trialSessions.set(station.serial, session);
      const closed = (): void => { if (!finished) { failure ??= new LocalMotionError("session"); controller.abort(); } };
      session.output.once("end", closed); session.output.resume();
      await owned(() => session!.start());
      if (session.stats.closeReason !== "open") throw new LocalMotionError("session");
      collector = new LocalMotionCollector(device!.channel!, Date.now());
      await owned(() => new Promise<void>(resolve => { watchTimer = setTimeout(resolve, 45_000); }));
      await fresh(); current();
      return collector.finish();
    } catch (error) {
      throw error instanceof LocalMotionError ? error : failure ?? new LocalMotionError(controller.signal.aborted ? "cancelled" : "session");
    } finally {
      finished = true; collector?.finish(); clearTimeout(deadline); clearInterval(bindingTimer); if (watchTimer) clearTimeout(watchTimer); signal.removeEventListener("abort", abort);
      controller.abort(); session?.close();
      if (this.#trialSessions.get(station.serial) === session) this.#trialSessions.delete(station.serial);
      this.#localMotionAborters.delete(station.serial); releaseTrialPeer();
      this.#localMotionCooldowns.delete(station.serial); this.#localMotionCooldowns.set(station.serial, Date.now() + 10_000);
      while (this.#localMotionCooldowns.size > 100) this.#localMotionCooldowns.delete(this.#localMotionCooldowns.keys().next().value!);
    }
  }


  /**
   * Read one lock's status under the existing account and an exclusive station
   * lease. A FamiLock is reached through its HomeBase 3. An exact standalone
   * T8520 or T8502 is its own station, and also reports the account's role. The
   * app selects the device administrator for the query identity even on shared access. Fresh inventory and the authenticated session must
   * remain unchanged throughout this read. No lock operation is admitted here.
   */
  async readT85V0StatusTrial(serial: string, signal: AbortSignal): Promise<T85V0StatusSummary> {
    return await this.#lockTrial(serial, signal) as T85V0StatusSummary;
  }

  /**
   * Send one lock or unlock command to an exact standalone T8520 or T8502 on explicit request.
   *
   * It needs its own opt-in, the lock's owner account and a lock format with
   * authenticated readings. The lock is read first and nothing is sent when that
   * reading is not authenticated, already matches or is unknown. It is read again
   * afterwards. Only that authenticated reading can confirm the command, and it
   * never overrides a refusal. ``onResult`` gets the result as soon as it is
   * known, before the connection closes.
   */
  async runLockCommandTrial(serial: string, command: LockCommand, signal: AbortSignal, onDispatch?: () => void,
    onResult?: (result: LockCommandResult) => void): Promise<LockCommandResult> {
    this.#assertRtcPreparationIdle();
    if (!this.config.experimentalLockControl || command !== "lock" && command !== "unlock") throw new T85V0StatusError("admission", "feature_disabled");
    return await this.#lockTrial(serial, signal, command, onDispatch, onResult) as LockCommandResult;
  }

  /** Own one exclusive standalone or attached lock connection for a reading or a command. */
  async #lockTrial(serial: string, signal: AbortSignal, command?: LockCommand, onDispatch?: () => void,
    onResult?: (result: LockCommandResult) => void): Promise<T85V0StatusSummary | LockCommandResult> {
    this.#assertRtcPreparationIdle();
    const device = this.#devices.get(serial), generation = this.#startupGeneration;
    const accountBinding = this.#client.authenticatedBinding();
    const standalone = device ? standaloneLockFormat(device) : null;
    const peer = device ? standalone ? device : this.#devices.get(device.parentSerial) : undefined;
    if (command && !standalone) throw new T85V0StatusError("admission", "unsupported_model");
    if (command && !this.#authenticatedLockFormats().has(standalone!)) throw new T85V0StatusError("admission", "authenticated_reading_unavailable");
    let accountRole: LockAccountRole | undefined, timezone: string | null = null;
    let shortUserId = "", userName = "", commandSent = false, mayOperate = false;
    const standaloneReason = (rows: readonly MegaInventoryDevice[], lock: MegaInventoryDevice): T85V0AdmissionReason | null => {
      if (lock.category !== "eufy_security" || lock.parentSerial && lock.parentSerial !== lock.serial
        || !lock.p2pDid || !lock.p2pConnection) return "station_route_unavailable";
      if (standalone === "framed" && !framedLockFirmwareSupported(lock.firmware)) return "firmware_unsupported";
      if (!lock.adminUserId) return "owner_binding_unavailable";
      if (!validT85V0StatusIdentity({ serial, accountId: lock.adminUserId, channel: STANDALONE_LOCK_CHANNEL })) return "identity_unavailable";
      const matches = rows.filter(row => row.serial === serial);
      if (matches.length !== 1 || rows.some(row => row.serial !== serial && row.parentSerial === serial)) return "ambiguous_inventory";
      const fresh = matches[0]!;
      return inventoryBindingChanged(lock, fresh) || fresh.p2pDid !== lock.p2pDid || fresh.p2pConnection !== lock.p2pConnection
        || fresh.firmware !== lock.firmware ? "inventory_changed" : null;
    };
    const admissionReason = (rows: readonly MegaInventoryDevice[]): T85V0AdmissionReason | null => {
      if (!accountBinding) return "api_authentication_required";
      if (!accountBinding()) return "inventory_changed";
      if (!device) return "device_unavailable";
      if (standalone) return standaloneReason(rows, device);
      if (device.model !== "T85V0" || device.deviceType !== 203) return "unsupported_model";
      if (device.channel === null || !Number.isInteger(device.channel) || device.channel < 0 || device.channel > 254) return "channel_unavailable";
      if (!peer || !(peer.model === "T8030" && peer.deviceType === 18) || device.parentSerial === device.serial
        || !peer.p2pDid || !peer.p2pConnection) return "station_route_unavailable";
      if (!device.adminUserId || device.adminUserId !== peer.adminUserId) return "owner_binding_unavailable";
      if (!validT85V0StatusIdentity({ serial, accountId: device.adminUserId, channel: device.channel })) return "identity_unavailable";
      if (!this.#dskKeys.has(peer.serial)) return "connection_key_unavailable";
      const children = rows.filter(row => row.serial === serial);
      const parents = rows.filter(row => row.serial === peer.serial);
      if (children.length !== 1 || parents.length !== 1) return "ambiguous_inventory";
      if (inventoryBindingChanged(device, children[0]!) || children[0]!.adminUserId !== device.adminUserId
        || inventoryBindingChanged(peer, parents[0]!) || parents[0]!.adminUserId !== peer.adminUserId
        || parents[0]!.p2pDid !== peer.p2pDid || parents[0]!.p2pConnection !== peer.p2pConnection) return "inventory_changed";
      if (rows.filter(row => row.parentSerial === peer.serial && row.channel === device.channel).length !== 1) return "ambiguous_inventory";
      return null;
    };
    if (!this.config.experimentalModelControls) throw new T85V0StatusError("admission", "feature_disabled");
    if (signal.aborted || this.#recordingClosing) throw new T85V0StatusError("admission", "operation_unavailable");
    const initialReason = admissionReason([...this.#devices.values()]);
    if (initialReason) throw new T85V0StatusError("admission", initialReason);
    const station = peer!;
    const related = [...this.#devices.values()].filter(row => row.serial === station.serial || row.parentSerial === station.serial);
    const controls = [this.#cameraOperations, this.#cameraCapabilityOperations, this.#streamingQualityOperations,
      this.#audioRecordingOperations, this.#motionOperations, this.#nightVisionOperations, this.#guardModeOperations,
      this.#lightOperations, this.#panControlOperations, this.#cameraSirenOperations];
    if (this.#trialPeers.size || this.#recordingIndexActive || this.#localMotionAborters.size
      || this.#recordingPeerReserved(serial) || this.#stationOperations.has(station.serial) || this.#stationHasActiveMedia(station.serial)
      || related.some(row => this.#streamStarts.has(row.serial) || controls.some(map => map.has(row.serial)))
      || (this.#lockStatusCooldowns.get(station.serial) ?? 0) > Date.now()) throw new T85V0StatusError("busy");
    const controller = new AbortController();
    const releaseTrialPeer = this.#reserveTrialPeer(station.serial); this.#lockStatusAborters.set(station.serial, controller);
    let session = null as FirstPartyPpcsSession | null;
    let boundary: T85V0StatusBoundary = "inventory";
    let started = false;
    const began = Date.now(), timings: string[] = [];

    // Every later query time must be greater, so an answer in the same second still shows which came first.
    const markRequest = (): number => this.#lockStatusTime = Math.max(this.#lockStatusTime, Math.floor(Date.now() / 1000));
    let requestedAt = command ? markRequest() : 0;
    const mark = (step: string): void => { timings.push(`${step}_ms=${Date.now() - began}`); };
    let failure: T85V0StatusError | null = null, finished = false;
    const abort = (): void => { controller.abort(); session?.close(); };
    const deadline = setTimeout(() => { failure = new T85V0StatusError("timeout"); abort(); }, command ? 100_000 : 60_000);
    const bindingTimer = setInterval(() => {
      if (admissionReason([...this.#devices.values()]) !== null || generation !== this.#startupGeneration || this.#recordingClosing) {
        failure = new T85V0StatusError("cancelled"); abort();
      }
    }, 1_000);
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
    const current = (): void => {
      if (controller.signal.aborted || signal.aborted || this.#recordingClosing || generation !== this.#startupGeneration || (session !== null && session.stats.closeReason !== "open")) {
        throw failure ?? new T85V0StatusError("cancelled");
      }
      const reason = admissionReason([...this.#devices.values()]);
      if (reason) throw new T85V0StatusError("admission", reason);
    };
    const owned = async <T>(operation: () => Promise<T>): Promise<T> => {
      current();
      let cancel!: () => void;
      const aborted = new Promise<never>((_resolve, reject) => {
        cancel = () => reject(failure ?? new T85V0StatusError("cancelled"));
        controller.signal.addEventListener("abort", cancel, { once: true });
        if (controller.signal.aborted) cancel();
      });
      try { const result = await Promise.race([operation(), aborted]); current(); return result; }
      finally { controller.signal.removeEventListener("abort", cancel); }
    };
    const fresh = async (): Promise<void> => {

      // Each cloud request waits its turn, so a command leaves out the battery charging details.
      const inventory = await owned(() => this.#client.inventory(controller.signal, command ? { includeChargingDays: false } : {}));
      if (inventory.devices.filter(row => row.device_sn === serial).length !== 1
        || inventory.devices.filter(row => row.device_sn === station.serial).length !== 1) throw new T85V0StatusError("admission", "ambiguous_inventory");
      const rows = parseMegaInventory(inventory), reason = admissionReason(rows);
      if (standalone) {
        const row = rows.find(candidate => candidate.serial === serial);
        if (row) accountRole = lockAccountRole(row, id => this.#client.isAuthenticatedUser(id));
        mayOperate = row !== undefined && lockAccountMayOperate(row, id => this.#client.isAuthenticatedUser(id));
        const source = inventory.devices.find(candidate => candidate.device_sn === serial);
        timezone = lockTimezone(source?.time_zone);
        const member = source?.member as Record<string, unknown> | undefined;
        shortUserId = typeof member?.short_user_id === "string" ? member.short_user_id : "";

        // The lock only shows this name in its history. Shared members may have none, so use the E30 fallback.
        userName = typeof member?.nick_name === "string" && member.nick_name.trim() ? member.nick_name.trim().slice(0, 128)
          : this.config.username.split("@")[0] || "Home Assistant";
      }
      if (reason) throw new T85V0StatusError("admission", reason);
      if (command && !mayOperate) throw new T85V0StatusError("admission", "owner_account_required");
      if (command && !/^[a-f0-9]{4}$/i.test(shortUserId)) {
        throw new T85V0StatusError("admission", shortUserId ? "member_number_unusable" : "member_number_missing");
      }
      if (standalone === "classic" && !timezone) throw new T85V0StatusError("admission", "timezone_unavailable");
    };
    const connect = async (): Promise<void> => {
      const dsk = await owned(() => this.#dskKey(station.serial));
      if (!dsk) throw new T85V0StatusError("admission", "connection_key_unavailable", "connection_key");
      session = new FirstPartyPpcsSession({ stationSerial: station.serial, p2pDid: station.p2pDid!,
        appConnection: station.p2pConnection!, localAddress: homeBaseLocalAddress(station, this.config.homeBaseLocalAddresses ?? []), dskKey: dsk.key,
        channel: standalone ? STANDALONE_LOCK_CHANNEL : device!.channel!, cameraModel: standalone ? device!.model : "T85V0", stationModel: station.model,
        accountId: station.adminUserId!, homeBaseAttached: !standalone, purpose: "control", maxSeconds: command ? 90 : 45,
        ...(standalone ? { standaloneLockStatus: true } : {}), ...(command ? { standaloneLockControl: true } : {}),
        resolveCipherKey: id => this.#resolveCipherKey(id, station) });
      this.#trialSessions.set(station.serial, session);
      const closed = (): void => { if (!finished) { failure ??= new T85V0StatusError("session"); controller.abort(); } };
      session.output.once("end", closed); session.output.resume();
      boundary = "connect";
      await owned(() => { started = true; return session!.start(); });
      if (session.stats.closeReason !== "open") throw new T85V0StatusError("session");
      mark("connected");
    };
    const lockKey = async (): Promise<string> => {
      if (!command || standalone !== "classic") return "";
      const cached = this.#lockPublicKeys.get(serial);
      if (cached) return cached;
      try {
        const publicKey = await owned(() => this.#client.lockPublicKey(serial, controller.signal));
        this.#lockPublicKeys.set(serial, publicKey);
        return publicKey;
      } catch (error) { throw error instanceof T85V0StatusError ? error : failure ?? new T85V0StatusError("admission", "lock_key_unavailable", "connection_key"); }
    };
    try {
      let publicKey = "";
      if (command) {

        // Connecting cannot move the bolt, so it overlaps the cloud check. Nothing is sent unless both succeed.
        [, publicKey] = await Promise.all([fresh().then(() => mark("checked")), lockKey(), connect()]);
        if (!validLockCommandIdentity({ format: standalone!, serial, accountId: device!.adminUserId!, shortUserId, userName, publicKey, keyTime: 0 })) {
          throw new T85V0StatusError("admission", "lock_key_unavailable");
        }
      } else {
        await fresh();
        boundary = "connection_key"; await connect();
        boundary = "inventory"; await fresh();
      }
      current();

      // Framed answers are matched by this time, so every request on a connection needs its own.
      const nextKeyTime = (): number => {
        const next = Math.max(Math.floor(Date.now() / 1000), this.#lockStatusTime + 1);
        if (next > 0xffffffff || this.#lockStatusSequence >= 0xffffffff) throw new T85V0StatusError("admission", "query_counter_exhausted");
        return this.#lockStatusTime = next;
      };

      // A command's requests date its proof, so each waits until the clock reaches its time and none lies in the future.
      const reachedKeyTime = async (): Promise<number> => {
        const next = nextKeyTime();
        for (let wait = next * 1_000 - Date.now(); wait > 0; wait = next * 1_000 - Date.now()) {
          await owned(() => cancellableDelay(Math.min(wait, 1_000), undefined, { signal: controller.signal }));
        }
        return next;
      };
      const seconds = (): number => Math.floor(Date.now() / 1_000);
      const sequence = ++this.#lockStatusSequence;
      if (command) {
        const read = async (): Promise<T85V0StatusSummary> => {
          const keyTime = await reachedKeyTime();
          return owned(() => session!.readStandaloneLockStatus({ format: standalone!, serial, accountId: device!.adminUserId!, timezone, keyTime },
            current, phase => { boundary = phase; if (phase === "reply" && !commandSent) mark("asked"); }));
        };
        const target = lockCommandTarget(command), first = await read(), firstReceivedAt = seconds(); mark("read");
        const before = first.reportedState;
        const role = accountRole ? { accountRole } : {};
        const finish = (result: LockCommandResult): LockCommandResult => { onResult?.(result); return result; };

        // If this reading would not count as proof, no later one could confirm the command, so do not move the bolt.
        const now = lockReadingEvidence(first);
        if (!lockEvidenceIsFresh(now, serial, requestedAt, firstReceivedAt)) throw new T85V0StatusError("admission", "authenticated_reading_unavailable");
        if (before === "unknown") throw new T85V0StatusError("admission", "current_state_unknown");
        const already = confirmLockState(now, serial, target, requestedAt, firstReceivedAt);
        if (already) return finish({ command, outcome: "already", before, after: before, batteryPercent: first.batteryPercent, resultCode: null, ...role, confirmation: already });

        // The next step is the only one that can move the bolt.
        boundary = "command";
        const commandTime = await reachedKeyTime();
        const answer = await owned(() => session!.commandStandaloneLock({ format: standalone!, serial, accountId: device!.adminUserId!, shortUserId, userName,
          publicKey, keyTime: commandTime }, command, standalone === "framed" ? commandTime : 1 + Math.floor(Math.random() * 999), current, () => { commandSent = true; requestedAt = markRequest(); onDispatch?.(); }));
        mark("answered");

        // Past this point the bolt may have moved, so report uncertainty instead of failing.
        let last: T85V0StatusSummary | null = null;
        try {
          last = await read();

          // A framed lock answers when it accepts, before the bolt finishes. Reading again is safe because it cannot move it.
          for (let extra = 0; standalone === "framed" && answer.resultCode === 0 && last.reportedState !== target && extra < FRAMED_LOCK_EXTRA_READS; extra++) {
            await owned(() => new Promise(resolve => setTimeout(resolve, FRAMED_LOCK_READ_INTERVAL_MILLISECONDS)));
            last = await read();
          }
        } catch { last = null; }

        // Any other reading states nothing that may be published or acted on.
        const evidence = lockReadingEvidence(last), receivedAt = seconds();
        const proven = lockEvidenceIsFresh(evidence, serial, requestedAt, receivedAt) ? last : null;
        const confirmation = confirmLockState(evidence, serial, target, requestedAt, receivedAt);
        const after = proven?.reportedState ?? "unknown", batteryPercent = proven?.batteryPercent ?? first.batteryPercent;
        const outcome = lockCommandOutcome(answer, confirmation);

        // A lock that was set up again has a new key, so fetch it again after any doubt.
        if (outcome !== "confirmed") this.#lockPublicKeys.delete(serial);
        logger.info("lock_command_trial", `command=${command} outcome=${outcome} before=${before} after=${after} result_code=${answer.resultCode ?? "none"} reported=${answer.reported} ${timings.join(" ")} finished_ms=${Date.now() - began}`);
        return finish({ command, outcome, before, after, batteryPercent, resultCode: answer.resultCode, ...role, ...(outcome === "confirmed" ? { confirmation: confirmation! } : {}) });
      }
      const keyTime = nextKeyTime();
      const summary = await owned(() => standalone
        ? session!.readStandaloneLockStatus({ format: standalone, serial, accountId: device!.adminUserId!, timezone, keyTime },
          current, phase => { boundary = phase; })
        : session!.readT85V0Status({ serial, accountId: device!.adminUserId!, channel: device!.channel! }, keyTime, sequence, current, phase => { boundary = phase; }));
      boundary = "confirmation"; await fresh(); current();
      return standalone ? { ...summary, ...(accountRole ? { accountRole } : {}) } : summary;
    } catch (error) {
      const result = error instanceof T85V0StatusError ? error : failure ?? new T85V0StatusError(controller.signal.aborted ? "cancelled" : "session");
      const detail = standalone ? { ...result.detail, ...(accountRole ? { accountRole } : {}), ...(command ? { commandSent } : {}) } : result.detail;
      throw new T85V0StatusError(result.stage, result.reason, result.boundary ?? boundary, result.query, detail);
    } finally {
      finished = true; clearTimeout(deadline); clearInterval(bindingTimer); signal.removeEventListener("abort", abort);
      controller.abort(); session?.close(); await session?.waitUntilClosed();
      if (this.#trialSessions.get(station.serial) === session) this.#trialSessions.delete(station.serial);
      this.#lockStatusAborters.delete(station.serial); releaseTrialPeer();
      if (started) {
        const now = Date.now();
        for (const [key, until] of this.#lockStatusCooldowns) if (until <= now) this.#lockStatusCooldowns.delete(key);
        this.#lockStatusCooldowns.delete(station.serial); this.#lockStatusCooldowns.set(station.serial, now + 10_000);
        while (this.#lockStatusCooldowns.size > 100) this.#lockStatusCooldowns.delete(this.#lockStatusCooldowns.keys().next().value!);
      }
    }
  }

  /** List validated, completed SoloCam event clips through its currently verified storage route. */
  async listStoredRecordings(serial: string, date: string, signal?: AbortSignal): Promise<readonly StoredRecordingSummary[]> {
    this.#assertRtcPreparationIdle();
    this.#assertLegacyCamera(serial);
    validateRecordingDate(date);
    return await this.#recordingOperation(serial, signal, async (session) => {
      const records = await session.listStoredRecordings(date, signal);
      for (const [id, reference] of this.#recordingReferences) {
        if (reference.expiresAt <= Date.now()) this.#recordingReferences.delete(id);
      }
      return records.map((record) => {
        const id = createHmac("sha256", this.#recordingIdSecret).update(`${serial}\0${record.storagePath}`).digest("hex");
        this.#recordingReferences.delete(id);
        this.#recordingReferences.set(id, { serial, record, expiresAt: Date.now() + 30 * 60_000 });
        while (this.#recordingReferences.size > 1_000) this.#recordingReferences.delete(this.#recordingReferences.keys().next().value!);
        return { id, startTime: record.startTime, endTime: record.endTime };
      });
    });
  }

  /** Run one authenticated manual history-name diagnostic; names never enter its result or detection callbacks. */
  async diagnoseEventNames(serial: string, date: string, startId: string, signal: AbortSignal): Promise<EventNameHistorySummary> {
    this.#assertRtcPreparationIdle();
    if (!this.config.apiAuthenticationConfigured) throw new EventNameHistoryError("unavailable");
    if (this.#panControlOperations.has(serial) || this.#recordingPeerReserved(serial)) throw new EventNameHistoryError("busy");
    nextEventHistoryDate(date); eventHistoryCursor(startId);
    try {
      return await this.#recordingOperation(serial, signal,
        async session => await session.readEventNameHistory(date, startId, signal), "event_names");
    } catch (error) {
      throw error instanceof EventNameHistoryError ? error : new EventNameHistoryError(signal.aborted ? "cancelled" : "unavailable");
    }
  }

  /** Check one history-owned thumbnail without changing event pictures or detection state. */
  async diagnoseEventPicture(serial: string, date: string, startId: string, recordId: string | undefined, signal: AbortSignal, recordingPath?: string): Promise<EventPictureSummary> {
    this.#assertRtcPreparationIdle();
    if (!this.config.apiAuthenticationConfigured) throw new EventNameHistoryError("unavailable");
    if (this.#panControlOperations.has(serial) || this.#recordingPeerReserved(serial)) throw new EventNameHistoryError("busy");
    nextEventHistoryDate(date); eventHistoryCursor(startId);
    if (recordId !== undefined) eventHistoryId(recordId);
    if (recordingPath !== undefined && (recordId === undefined || recordingPathDate(recordingPath) !== date)) throw new EventNameHistoryError("invalid_request");
    try {
      return await this.#recordingOperation(serial, signal,
        async session => await session.readEventPicture(date, startId, recordId, signal, recordingPath), "event_picture");
    } catch (error) {
      throw error instanceof EventNameHistoryError ? error : new EventNameHistoryError(signal.aborted ? "cancelled" : "unavailable");
    }
  }

  /** Resolve an opaque owned reference only while its verified storage route remains available. */
  async downloadStoredRecording(serial: string, id: string, signal?: AbortSignal): Promise<Buffer | null> {
    this.#assertRtcPreparationIdle();
    this.#assertLegacyCamera(serial);
    const reference = this.#recordingReferences.get(id);
    if (!reference || reference.serial !== serial || reference.expiresAt <= Date.now()) return null;
    return await this.#recordingOperation(serial, signal,
      async (session) => await session.downloadStoredRecording(reference.record, signal));
  }

  async #recordingOperation<T>(serial: string, signal: AbortSignal | undefined,
    operation: (session: FirstPartyPpcsSession) => Promise<T>, purpose: "recordings" | "event_names" | "event_picture" = "recordings"): Promise<T> {
    const generation = this.#startupGeneration, diagnostic = purpose !== "recordings";
    const previous = this.#panControlOperations.get(serial) ?? Promise.resolve();
    let result!: T;
    const current = previous.catch(() => undefined).then(async () => {
      const device = this.#devices.get(serial);
      const route = device ? ppcsStreamRoute(device, this.#devices) : null;
      const ready = device ? isPpcsRouteReady(device, this.#devices, new Set(this.#dskKeys.keys())) : false;
      const trial = purpose === "recordings" && !!device && supportsExperimentalHomeBaseStoredRecordings(device, route, ready);
      const admitted = device && (purpose === "event_picture" ? supportsEventPictureHistory(device, route, ready)
          && (device.model !== "T8214" || this.config.experimentalHomeBaseEventImages === true)
        : diagnostic ? supportsEventNameHistory(device, route, ready)
          : supportsSoloCamStoredRecordings(device, route, ready) || this.#homeBaseRecordingTrialAdmitted(device));
      if (this.#recordingClosing || !device || !admitted || signal?.aborted
        || diagnostic && generation !== this.#startupGeneration) {
        throw new Error("Stored recordings require a verified ready SoloCam route");
      }
      if (this.#recordingPeerReserved(serial)) throw new Error("Wait for this camera peer's recording retrieval");
      if (this.#ppcsStreams.has(serial) || (route!.homeBaseAttached && this.#stationHasActiveMedia(route!.peer.serial))) {
        throw new Error("Close this camera peer's live views before browsing recordings");
      }
      this.#recordingReservations.add(serial);
      try {
        const peer = route!.peer;
        const binding = trial ? this.#client.authenticatedBinding() : null;
        const checkTrial = (): void => {
          if (!trial) return;
          const child = this.#devices.get(serial), parent = this.#devices.get(peer.serial);
          if (this.#recordingClosing || generation !== this.#startupGeneration || signal?.aborted || !binding?.()
            || !child || !parent || inventoryBindingChanged(device, child) || inventoryBindingChanged(peer, parent)
            || peer.p2pDid !== parent.p2pDid || peer.p2pConnection !== parent.p2pConnection
            || !this.#homeBaseRecordingTrialAccount(child, parent)) throw new Error("Recording trial binding changed");
        };
        await this.#stationOperations.get(peer.serial)?.catch(() => undefined);
        checkTrial();
        if (diagnostic || trial) {
          const inventory = await this.#client.inventory(signal);
          if (inventory.devices.filter(row => row.device_sn === serial).length !== 1
            || inventory.devices.filter(row => row.device_sn === peer.serial).length !== 1) throw new EventNameHistoryError("unavailable");
          const rows = parseMegaInventory(inventory), child = rows.find(row => row.serial === serial), parent = rows.find(row => row.serial === peer.serial);
          if (!child || !parent || inventoryBindingChanged(device, child) || inventoryBindingChanged(peer, parent)
            || peer.p2pDid !== parent.p2pDid || peer.p2pConnection !== parent.p2pConnection) throw new EventNameHistoryError("cancelled");
          if (trial && (!this.#homeBaseRecordingTrialAccount(child, parent)
            || rows.filter(row => row.parentSerial === peer.serial && row.channel === device.channel).length !== 1)) throw new Error("Recording trial membership unavailable");
        }
        const dsk = await this.#dskKey(peer.serial);
        if (!dsk || signal?.aborted || this.#recordingClosing || this.#ppcsStreams.has(serial)) throw new Error("Recording camera connection is unavailable");
        if (diagnostic && (inventoryBindingChanged(device, this.#devices.get(serial) ?? device)
          || this.#devices.get(serial) === undefined || !this.#devices.get(peer.serial)
          || inventoryBindingChanged(peer, this.#devices.get(peer.serial)!))) throw new EventNameHistoryError("cancelled");
        const session = new FirstPartyPpcsSession({ stationSerial: peer.serial, p2pDid: peer.p2pDid!,
          appConnection: peer.p2pConnection!, localAddress: homeBaseLocalAddress(peer, this.config.homeBaseLocalAddresses ?? []), dskKey: dsk.key,
          channel: device.channel!, cameraModel: device.model, cameraDeviceType: device.deviceType, stationModel: peer.model, stationDeviceType: peer.deviceType, recordingCameraSerial: device.serial,
          ...(trial ? { experimentalHomeBaseRecordings: true, recordingCurrent: checkTrial } : {}),
          accountId: diagnostic ? peer.adminUserId! : device.adminUserId!, homeBaseAttached: route!.homeBaseAttached,
          purpose: "control", maxSeconds: purpose === "event_picture" ? 60 : 120, resolveCipherKey: (id) => this.#resolveCipherKey(id, peer) });
        this.#recordingSessions.set(serial, session);
        const abort = (): void => session.close();
        signal?.addEventListener("abort", abort, { once: true });
        try {
          await session.start();
          checkTrial();
          if (diagnostic && (signal?.aborted || this.#recordingClosing || generation !== this.#startupGeneration
            || !this.#devices.get(serial) || inventoryBindingChanged(device, this.#devices.get(serial)!)
            || !this.#devices.get(peer.serial) || inventoryBindingChanged(peer, this.#devices.get(peer.serial)!))) {
            throw new EventNameHistoryError("cancelled");
          }
          result = await operation(session);
          checkTrial();
          if (trial) {
            const inventory = await this.#client.inventory(signal);
            if (inventory.devices.filter(row => row.device_sn === serial).length !== 1
              || inventory.devices.filter(row => row.device_sn === peer.serial).length !== 1) throw new Error("Recording trial identity changed");
            const fresh = parseMegaInventory(inventory);
            const child = fresh.find(row => row.serial === serial), parent = fresh.find(row => row.serial === peer.serial);
            if (!child || !parent || inventoryBindingChanged(device, child) || inventoryBindingChanged(peer, parent)
              || peer.p2pDid !== parent.p2pDid || peer.p2pConnection !== parent.p2pConnection
              || fresh.filter(row => row.parentSerial === peer.serial && row.channel === device.channel).length !== 1
              || !this.#homeBaseRecordingTrialAccount(child, parent)) throw new Error("Recording trial permission changed");
            checkTrial();
          }
          const currentDevice = this.#devices.get(serial);
          if (!currentDevice || inventoryBindingChanged(device, currentDevice)
            || diagnostic && (signal?.aborted || this.#recordingClosing || generation !== this.#startupGeneration
              || !this.#devices.get(peer.serial) || inventoryBindingChanged(peer, this.#devices.get(peer.serial)!))) {
            throw new Error("Camera connection changed during recording retrieval");
          }
        } finally {
          signal?.removeEventListener("abort", abort);
          session.close();
          if (diagnostic) await session.waitUntilClosed();
          this.#recordingSessions.delete(serial);
        }
      } finally { this.#recordingReservations.delete(serial); }
    });
    this.#panControlOperations.set(serial, current);
    try { await current; return result; }
    finally { if (this.#panControlOperations.get(serial) === current) this.#panControlOperations.delete(serial); }
  }

  /** Authenticate and publish cameras independently of background push readiness. */
  async start(events: ProviderEvents): Promise<void> {
    this.#assertRtcPreparationIdle();
    this.#retirePictureOwners();
    const closingModeObserver = this.#nvrModeObserver.active || !this.#nvrModeObserver.settled
      ? this.#nvrModeObserver.close() : null;
    for (const controller of this.#motionAborters) controller.abort();
    this.#nvrModePushStartedAt = Date.now();
    this.#nvrModePushTimes.clear();
    for (const pending of this.#streamStarts.values()) pending.cancelled = true;
    this.#streamStarts.clear();
    this.#cipherFlights.clear();
    this.#originalCipherFlights.clear();
    this.#recordingClosing = false;
    const generation = ++this.#startupGeneration;
    for (const serial of this.#nvrSettings.keys()) this.#clearNvrSettings(serial);
    this.#nvrViews.clear(); this.#nvrMultiViewLenses.clear(); this.#nvrMultiViewRefusals.clear();
    this.#retireInventoryRefresh();
    this.#events = events;
    this.#rebuildLockAdapter(events, generation);
    if (closingModeObserver) await closingModeObserver;
    if (generation !== this.#startupGeneration) return;
    let auth;
    try { auth = await this.#client.connect(this.config.verifyCode); }
    catch (error) { if (generation !== this.#startupGeneration) return; throw error; }
    if (generation !== this.#startupGeneration) return;
    if (auth.state !== "authenticated") {
      this.#captchaChallenge = auth.captcha ?? null;
      this.#verificationRequired = auth.state === "verification-required";
      const detail = auth.state === "captcha-required"
        ? "Open the add-on web interface to complete Eufy's CAPTCHA"
        : "Open the add-on web interface to enter Eufy's email verification code";
      events.connection("authentication-required", detail);
      return;
    }
    await this.#completeStartup(events, generation);
  }

  /** Read only the current video identity state, without renewing a session. */
  generalRtcPrepareStatus(): GeneralRtcPreparationState {
    return this.#rtcPreparation.status(!!this.#client.generalRtcCipher());
  }

  /** Admit one detached, explicitly requested account sign-in and join duplicate requests. */
  prepareGeneralRtc(serial: string): GeneralRtcPreparationState {
    if (!this.config.experimentalGeneralRtc || !this.config.apiAuthenticationConfigured || this.#recordingClosing) throw new GeneralRtcPreparationError("admission");
    if (this.#rtcPreparationOwner && this.#rtcPreparation.gated) return this.generalRtcPrepareStatus();
    this.#assertRtcPreparationIdle();
    const admitted = (() => {
      try { return this.#generalRtcAdmission(serial); }
      catch { throw new GeneralRtcPreparationError("admission"); }
    })();
    const { account, device, parent, parentSerial } = admitted;
    if (!this.#events || this.#inventoryReadyGeneration !== this.#startupGeneration) throw new GeneralRtcPreparationError("admission");
    if (account.cipher) return "ready";
    this.#assertRtcPreparationAccountIdle();
    const epoch = this.#rtcPreparation.begin();
    const owner: RtcPreparationOwner = { epoch, generation: ++this.#startupGeneration, events: this.#events,
      binding: { child: { serial, model: device.model, type: device.deviceType!, category: device.category!,
        parent: parentSerial, channel: device.channel!, administrator: account.userId },
      parent: { serial: parentSerial, model: parent.model, type: parent.deviceType!, category: parent.category!, administrator: account.userId } },
      lockRows: null, stage: "stop" };
    this.#rtcPreparationOwner = owner;
    this.#captchaChallenge = null;
    this.#verificationRequired = false;

    // Close synchronously after the idle check so its autonomous poll cannot start in the gap.
    this.#locks?.close();
    owner.events.connection("disconnected", "Video sign-in preparation has paused the gateway.");
    owner.events.locks?.([]);
    void this.#runRtcPreparation(owner).catch(() => this.#failRtcPreparation(epoch, owner.stage));
    return "signing-in";
  }

  /** Refuse every effect entry point while an account sign-in owns the provider. */
  #assertRtcPreparationIdle(): void {
    if (this.#rtcPreparation.gated) throw new GeneralRtcPreparationError("preparing");
  }

  /** Account-wide work, including autonomous lock polling, must settle before pausing. */
  #assertRtcPreparationAccountIdle(): void {
    const maps: readonly { readonly size: number }[] = [this.#ppcsStreams, this.#streamStarts, this.#stationOperations,
      this.#cameraOperations, this.#cameraCapabilityOperations, this.#streamingQualityOperations, this.#audioRecordingOperations,
      this.#motionOperations, this.#guardModeOperations, this.#nightVisionOperations, this.#lightOperations,
      this.#cameraSirenOperations, this.#cameraSirenAborters, this.#panControlOperations, this.#nvrTrials, this.#nvrOwnCalls, this.#nvrIdleCalls, this.#doorbellTrials,
      this.#localMotionAborters, this.#lockStatusAborters, this.#manualControlAborters, this.#recordingSessions,
      this.#trialSirenStops, this.#generalRtcLockOperations, this.#generalRtcTrials, this.#trialPeers, this.#trialSessions,
      this.#recordingReservations, this.#nvrLiveJobs, this.#nvrPowerEntries, this.#nvrGuardEntries,
      this.#nvrGuardLatches, this.#dskRefreshes, this.#cipherFlights, this.#pushSnapshotQueues];
    let locksBusy = true;
    try { locksBusy = this.#locks?.busy ?? false; } catch {}
    const now = performance.now();
    if (locksBusy || this.#parameterCheck || this.#cloudReads > 0 || this.#recordingIndexActive || this.#inventoryRefresh || this.#inventoryTrailingRefresh
      || maps.some(map => map.size > 0)
      || [this.#nvrPowerCooldowns, this.#nvrGuardCooldowns].some(map => [...map.values()].some(until => until > now))) {
      throw new GeneralRtcPreparationError("busy");
    }
  }

  /** A retired owner must never stop or restart resources belonging to a replacement generation. */
  #assertRtcPreparationOwner(owner: RtcPreparationOwner): void {
    if (!this.#rtcPreparation.owns(owner.epoch) || this.#rtcPreparationOwner !== owner
      || this.#startupGeneration !== owner.generation || this.#recordingClosing) throw new GeneralRtcPreparationError("preparing");
  }

  /** Stop ordinary work before the single forced login, with ownership checked after each await. */
  async #runRtcPreparation(owner: RtcPreparationOwner): Promise<void> {
    await this.#stopProviderResources(() => this.#assertRtcPreparationOwner(owner));
    this.#assertRtcPreparationOwner(owner);
    this.#rebuildLockAdapter(owner.events, owner.generation);
    owner.stage = "login";
    const result = await this.#client.connect(undefined, undefined, true);
    this.#assertRtcPreparationOwner(owner);
    if (result.state !== "authenticated") {
      this.#captchaChallenge = result.state === "captcha-required" ? result.captcha ?? null : null;
      this.#verificationRequired = result.state === "verification-required";
      this.#waitRtcPreparationChallenge(owner);
      return;
    }
    await this.#finishRtcPreparation(owner);
  }

  /** Pause the active deadline while the existing authentication page waits for explicit input. */
  #waitRtcPreparationChallenge(owner: RtcPreparationOwner): void {
    this.#assertRtcPreparationOwner(owner);
    owner.stage = "challenge";
    this.#rtcPreparation.challenge(owner.epoch);
    owner.events.connection("authentication-required", "Complete the CAPTCHA or email code in Open web UI.");
  }

  /** Startup must prove the fresh raw device binding before releasing the account gate. */
  async #finishRtcPreparation(owner: RtcPreparationOwner): Promise<void> {
    owner.stage = "startup";
    await this.#completeStartup(owner.events, owner.generation, false);
    this.#assertRtcPreparationOwner(owner);
    if (this.#inventoryReadyGeneration !== owner.generation) throw new GeneralRtcPreparationError("preparing");
    owner.stage = "identity";
    if (this.#client.generalRtcAccount()?.userId !== owner.binding.child.administrator) throw new GeneralRtcPreparationError("admission");
    const bound = !!this.#client.generalRtcCipher();
    if (!this.#rtcPreparation.complete(owner.epoch, bound)) return;
    this.#rtcPreparationOwner = null;
    this.#applyLockInventory(owner.lockRows ?? [], true);
    owner.events.connection("connected", "Cameras are ready. Video identity readiness does not confirm playable video.");
  }

  /** Retire failed I/O without logging account data or an arbitrary authentication error. */
  #failRtcPreparation(epoch: number, stage: RtcPreparationOwner["stage"] | "deadline" | "shutdown"): void {
    const owner = this.#rtcPreparationOwner;
    if (!owner || owner.epoch !== epoch || !this.#rtcPreparation.fail(epoch)) return;
    this.#rtcPreparationOwner = null;
    const generation = ++this.#startupGeneration;
    this.#client.cancelPendingRequests();
    this.#captchaChallenge = null;
    this.#verificationRequired = false;
    logger.warn("general_rtc_prepare_failed", `stage=${stage}`);
    try { owner.events.connection("error", "Video sign-in preparation failed. Restart the gateway before trying other operations."); } catch {}
    void this.#stopProviderResources(() => {
      if (generation !== this.#startupGeneration) throw new GeneralRtcPreparationError("preparing");
    }).catch(() => undefined);
  }

  /** Rebind lock callbacks to the generation that will actually complete startup. */
  #rebuildLockAdapter(events: ProviderEvents, generation: number): void {
    this.#locks?.close();
    this.#classicLocks = [];
    this.#locks = this.config.experimentalE30Locks ? new E30LockProvider({
      accountName: this.config.username.split("@")[0] || "Home Assistant",
      credentials: () => this.#client.e30MqttCredentials(),
      backgroundReadAllowed: serial => generation === this.#startupGeneration
        && !this.#rtcPreparation.gated && !this.#generalRtcReserved(serial),
      freshDevices: async () => (await this.#client.inventory()).devices,
      changed: locks => { if (generation === this.#startupGeneration) events.locks?.([...locks, ...this.#classicLocks]); },
    }) : null;
  }

  /** Defer new background lock polls until a preparation-owned startup releases its gate. */
  #observeLockInventory(rows: MegaInventory["devices"], initial = false): void {
    const owner = this.#rtcPreparationOwner;
    if (owner && this.#rtcPreparation.owns(owner.epoch)) { owner.lockRows = rows; return; }
    if (!this.#rtcPreparation.gated) this.#applyLockInventory(rows, initial);
  }

  /** Name the lock formats that may be controlled at all, because their readings can be authenticated. */
  #authenticatedLockFormats(): ReadonlySet<StandaloneLockFormat> { return this.config.authenticatedLockFormats ?? AUTHENTICATED_LOCK_FORMATS; }

  /** Publish cached read-only locks separately from the MQTT adapter's actuator authority. */
  #applyLockInventory(rows: MegaInventory["devices"], initial: boolean): void {
    const now = Date.now();
    this.#classicLocks = classicLockInventory(rows, this.config.experimentalModelControls === true, now).map(cloud => {
      const row = rows.find(candidate => candidate.device_sn === cloud.serial);
      const controllable = this.config.experimentalLockControl === true && row !== undefined
        && standaloneLockControllable(row, id => this.#client.isAuthenticatedUser(id), this.#authenticatedLockFormats());
      const held = heldLockReading(cloud, row, this.#directLockReadings.get(cloud.serial), now);
      if (!held) this.#directLockReadings.delete(cloud.serial);
      return { ...held ?? cloud, ...(controllable ? { controlSupported: true as const } : {}) };
    });
    if (this.#locks) this.#locks.inventory(rows, initial);
    else this.#publishLocks();
  }

  /** Snapshot an existing source, preserving sampled-instance identity without starting work. */
  streamDiagnostic(serial: string) {
    const stream = this.#ppcsStreams.get(serial);
    if (!stream) return null;
    let attempt = this.#diagnosticSourceAttempts.get(stream);
    if (attempt === undefined) {
      attempt = ++this.#diagnosticSourceAttempt;
      this.#diagnosticSourceAttempts.set(stream, attempt);
    }
    return ppcsSourceDiagnostic(stream.stats, attempt);
  }

  /** Admit the exact standalone doorbell rows that use the call service. */
  #doorbellRtcBinding(device: MegaInventoryDevice | undefined): boolean {
    return this.config.experimentalDoorbellRtc === true && this.#client.isAuthenticated
      && !!device && (device.model === "T8224" && device.deviceType === 96
        || device.model === "T8223" && device.deviceType === 95)
      && device.category === "eufy_security" && device.parentSerial === device.serial && !device.p2pConnection
      && !!device.adminUserId && device.channel !== null && Number.isInteger(device.channel)
      && device.channel >= 0 && device.channel <= 254;
  }

  /** Share the existing owner and camera eligibility facts without starting authentication or checking a PIN. */
  #generalRtcAdmission(serial: string, signal?: AbortSignal) {
    if (!this.config.experimentalGeneralRtc || !this.config.apiAuthenticationConfigured || this.#recordingClosing || signal?.aborted) throw new GeneralRtcError("admission");
    const account = this.#client.generalRtcAccount();
    if (!account || !this.#client.generalRtcHasNativeIdentities()) throw new GeneralRtcError("admission", "native_identity_missing");
    const device = this.#devices.get(serial);
    const parentSerial = device?.parentSerial || serial;
    const parent = this.#devices.get(parentSerial);
    if (!device || !parent || !isSupportedMegaCamera(device) || device.deviceType === null || parent.deviceType === null
      || device.category !== "eufy_security" || parent.category !== "eufy_security"
      || !/^[A-Za-z0-9_-]{1,128}$/.test(serial) || !/^[A-Za-z0-9_-]{1,128}$/.test(parentSerial)
      || !device.adminUserId || !/^[A-Za-z0-9_-]{1,255}$/.test(device.adminUserId)
      || device.adminUserId !== account.userId || parent.adminUserId !== account.userId
      || device.channel === null || !Number.isInteger(device.channel) || device.channel < 0 || device.channel > 254
      || parent.model === "T8N00" && parent.deviceType === 300 || parent.model === "T9000" && parent.deviceType === 27
      || device.model === "T8224" && device.deviceType === 96 || !account.smartHost || !/^[A-Z]{2}$/.test(account.country)
      || !/^[!#$%&'*+\-.^_`|~0-9A-Za-z]{1,4096}$/.test(account.token)) throw new GeneralRtcError("admission");
    return { account, device, parent, parentSerial };
  }

  /** Reserve a default-off owner-account clip without changing normal media admission. */
  reserveGeneralRtcTrial(serial: string, signal: AbortSignal): GeneralRtcTrialLease {
    this.#assertRtcPreparationIdle();
    const { account, device, parent, parentSerial } = this.#generalRtcAdmission(serial, signal);
    if (!account.cipher) throw new GeneralRtcError("reconnect_required");
    this.#generalRtcPins.check(account.userId);
    const related = new Set([parentSerial, ...[...this.#devices.values()]
      .filter(row => (row.parentSerial || row.serial) === parentSerial).map(row => row.serial)]);
    const busyMaps: readonly ReadonlyMap<string, unknown>[] = [this.#ppcsStreams, this.#streamStarts, this.#stationOperations,
      this.#cameraOperations, this.#cameraCapabilityOperations, this.#streamingQualityOperations, this.#audioRecordingOperations,
      this.#motionOperations, this.#guardModeOperations, this.#nightVisionOperations, this.#lightOperations,
      this.#cameraSirenOperations, this.#cameraSirenAborters, this.#panControlOperations, this.#nvrTrials, this.#doorbellTrials,
      this.#localMotionAborters, this.#lockStatusAborters, this.#manualControlAborters, this.#recordingSessions, this.#trialSirenStops,
      this.#generalRtcLockOperations];
    if (this.#recordingIndexActive || this.#recordingPeerReserved(serial) || this.#nvrControlReserved(parentSerial)
      || [...this.#nvrLiveJobs].some(id => related.has(id)) || [...this.#generalRtcTrials.values()].some(entry => entry.parent === parentSerial)
      || busyMaps.some(map => [...map.keys()].some(id => related.has(id)))) throw new GeneralRtcError("busy");
    const initial: GeneralRtcBinding = { child: { serial, model: device.model, type: device.deviceType!, category: device.category!,
      parent: parentSerial, channel: device.channel!, administrator: account.userId }, parent: { serial: parentSerial,
      model: parent.model, type: parent.deviceType!, category: parent.category!, administrator: account.userId } };
    const generation = this.#startupGeneration;
    const releaseReservation = this.#reserveTrialPeer(parentSerial);
    let trial: GeneralRtcTrial;
    try {
      trial = new GeneralRtcTrial({ client: this.#client, initial, limiter: this.#generalRtcPins, signal,
        normalize: inventory => parseMegaInventory(inventory), releaseReservation,
        current: () => {
          const child = this.#devices.get(serial), station = this.#devices.get(parentSerial);
          return !this.#recordingClosing && generation === this.#startupGeneration && this.#generalRtcTrials.get(serial)?.trial === trial
            && !!child && !!station && !inventoryBindingChanged(device, child) && !inventoryBindingChanged(parent, station)
            && child.adminUserId === account.userId && station.adminUserId === account.userId;
        }, retired: () => { if (this.#generalRtcTrials.get(serial)?.trial === trial) this.#generalRtcTrials.delete(serial); },
      });
    } catch { releaseReservation(); throw new GeneralRtcError("admission"); }
    this.#generalRtcTrials.set(serial, { parent: parentSerial, trial });
    return trial;
  }

  /** Reserve one exact standalone doorbell for a private, video-only diagnostic clip. */
  reserveDoorbellRtcTrial(serial: string, signal: AbortSignal): () => Promise<void> {
    this.#assertRtcPreparationIdle();
    return this.#reserveDoorbellRtc(serial, signal, true);
  }

  /** Own either the explicit diagnostic or the opted-in normal live lease. */
  #reserveDoorbellRtc(serial: string, signal: AbortSignal, diagnostic: boolean): () => Promise<void> {
    const device = this.#devices.get(serial);
    if (!this.#doorbellRtcBinding(device) || !device || signal.aborted || this.#recordingClosing
      || !this.#client.isAuthenticated || this.#localMotionAborters.size || this.#doorbellTrials.size || this.#nvrTrials.size || this.#nvrOwnCalls.size || this.#nvrIdleCalls.size
      || this.#trialPeers.has(serial) || this.#recordingPeerReserved(serial) || this.#stationHasActiveMedia(serial)) {
      throw new DoorbellRtcError("admission");
    }
    const controller = new AbortController();
    let closed: Promise<void> | null = null;
    const deadline = diagnostic
      ? setTimeout(() => { void entry.release().catch(() => logger.warn("doorbell_rtc_trial_failed", "stage=stop")); }, 85_000)
      : null;
    const entry = { controller, device, diagnostic, generation: this.#startupGeneration, connecting: false,
      retiring: false, terminalRetirement: false, session: null as DoorbellRtcSession | null,
      release: (): Promise<void> => {
        if (closed) return closed;
        entry.retiring = true;
        controller.abort();
        closed = (async () => {
          if (deadline) clearTimeout(deadline);
          try { await entry.session?.close(); }
          finally {
            signal.removeEventListener("abort", abort);
            const owned = this.#doorbellTrials.get(serial) === entry;
            if (owned) this.#doorbellTrials.delete(serial);
            releaseTrialPeer();
            const waiting = this.#streamStarts.get(serial);
            const handingOff = entry.terminalRetirement && waiting && !waiting.cancelled
              && entry.generation === this.#startupGeneration;
            if (owned && !handingOff) this.#events?.streamStopped(serial);
          }
        })();
        return closed;
      },
    };
    const abort = (): void => { void entry.release().catch(() => logger.warn("doorbell_rtc_trial_failed", "stage=stop")); };
    signal.addEventListener("abort", abort, { once: true });
    const releaseTrialPeer = this.#reserveTrialPeer(serial); this.#doorbellTrials.set(serial, entry);
    return entry.release;
  }

  async #startDoorbellRtcTrial(serial: string): Promise<void> {
    const entry = this.#doorbellTrials.get(serial)!;
    if (entry.connecting || entry.session || entry.controller.signal.aborted) throw new DoorbellRtcError("cancelled");
    entry.connecting = true;
    let startupPending = true, failureLogged = false;
    const generation = entry.generation;
    const current = (): boolean => {
      const device = this.#devices.get(serial);
      return generation === this.#startupGeneration && this.#doorbellTrials.get(serial) === entry
        && !this.#recordingClosing && !entry.controller.signal.aborted && !!device
        && this.#doorbellRtcBinding(device) && !inventoryBindingChanged(entry.device, device)
        && device.adminUserId === entry.device.adminUserId
        && (!startupPending || entry.diagnostic || !this.#nvrMediaChecks?.retiring?.(serial));
    };
    const reportFailure = (failure: DoorbellRtcError): void => {
      if (failureLogged) return;
      failureLogged = true;
      logger.warn(entry.diagnostic ? "doorbell_rtc_trial_failed" : "doorbell_rtc_stream_failed",
        `stage=${failure.stage} reason=${failure.reason}${failure.httpStatus === undefined ? "" : ` http_status=${failure.httpStatus}`} call_progress=${entry.session?.callProgress ?? "not_sent"} offer_received=${entry.session?.offerReceived ?? false}`);
    };
    const viewerWatch = !entry.diagnostic && this.#nvrMediaChecks?.retiring ? setInterval(() => {
      if (!entry.controller.signal.aborted && !current()) entry.controller.abort();
    }, 100) : null;
    try {
      if (!current()) throw new DoorbellRtcError("cancelled");
      const context = await this.#client.nvrSignallingContext(serial, this.config.experimentalNvrRegion ?? "auto", entry.controller.signal);
      if (!current()) throw new DoorbellRtcError("cancelled");
      const session = entry.session = new DoorbellRtcSession({ station: serial,
        administrator: entry.device.adminUserId!, context, signal: entry.controller.signal, current,
        maximumLifetimeMilliseconds: entry.diagnostic ? 25_000 : Math.min(this.config.maxStreamSeconds * 1_000, 2_147_000_000),
        ready: output => {
          if (!current()) throw new DoorbellRtcError("cancelled");
          this.#events?.streamStarted(serial, output, () => "h264");
        },
      });
      let terminalHandled = false;
      const retire = (): void => {
        if (terminalHandled || entry.retiring) return;
        terminalHandled = true; entry.terminalRetirement = true;
        void entry.release().catch(() => {});
      };
      session.output.once("end", retire); session.output.once("close", retire);
      session.output.once("error", error => {
        reportFailure(error instanceof DoorbellRtcError ? error : new DoorbellRtcError("video"));
        retire();
      });
      await session.start();
    } catch (error) {
      const failure = error instanceof DoorbellRtcError ? error : new DoorbellRtcError(
        entry.controller.signal.aborted || error instanceof NvrTrialError && error.stage === "cancelled" ? "cancelled" : "sign",
        error instanceof NvrTrialError && error.stage === "region_or_authorization_rejected" ? "region_or_authorization_rejected" : "unspecified",
        error instanceof NvrTrialError ? error.httpStatus : undefined);
      reportFailure(failure);
      await entry.release(); throw failure;
    } finally {
      startupPending = false;
      if (viewerWatch) clearInterval(viewerWatch);
    }
  }

  /** Admit only the owned standalone E10 to video, without granting camera settings. */
  #e10RtcTrialBinding(device: MegaInventoryDevice | undefined, station: MegaInventoryDevice | undefined): boolean {
    return !!device && !!station && device.model === "T8404" && device.deviceType === 314
      && station.model === "T8404" && station.deviceType === 314
      && device.serial === station.serial && device.parentSerial === device.serial
      && device.channel === 0 && !device.p2pConnection && !!device.adminUserId
      && this.#client.isAuthenticatedUser(device.adminUserId);
  }

  #nvrBinding(device: MegaInventoryDevice | undefined, station: MegaInventoryDevice | undefined): boolean {
    const parents = [["T8N00", 300], ["T9000", 27]] as const;
    return !!this.config.experimentalNvrLive && !!device && !!station
      && device.category === "eufy_security" && station.category === "eufy_security"
      && nvrTrialSensor(device.model, device.deviceType) !== null && device.channel !== null
      && Number.isInteger(device.channel) && device.channel >= 0 && device.channel <= 254
      && (device.model === "T8404" ? this.#e10RtcTrialBinding(device, station)
        : parents.some(([model, type]) => station.model === model && station.deviceType === type))
      && (!["T8215", "T8210"].includes(device.model) || station.model === "T9000" && station.deviceType === 27)
      && (!["T8P10", "T8416"].includes(device.model) || station.model === "T8N00" && station.deviceType === 300)
      && !!station.adminUserId && (device.adminUserId === null || device.adminUserId === station.adminUserId);
  }

  /** Supported cameras keep their normal identity, with NVR video added there, until NVR controls are admitted. */
  #normalNvrIdentity(device: MegaInventoryDevice): Required<Omit<CameraIdentity, "streamingQualityControlReason" | "streamingQualityControlScope">> | null {
    const station = this.#devices.get(device.parentSerial);
    if (!this.#normalNvrLiveBinding(device, station)) return null;
    return isSupportedMegaCamera(device) && !this.#nvrLiveAdmitted(device, station) ? null : this.#nvrTrialIdentity(device);
  }

  #nvrTrialIdentity(device: MegaInventoryDevice): Required<Omit<CameraIdentity, "streamingQualityControlReason" | "streamingQualityControlScope">> | null {
    const station = this.#devices.get(device.parentSerial);
    if (!this.#nvrBinding(device, station) && !this.#nvrLiveAdmitted(device, station)) return null;
    const profile = this.#normalNvrLiveBinding(device, station) && this.#nvrLiveAdmitted(device, station) ? this.#nvrProfile(device) : null;
    const values = this.#nvrCachedSettings(device);
    const inventoryTracking = profile && station?.model === "T8N00" && station.deviceType === 300
      && device.model === "T8E00" && device.deviceType === 301 ? device.reads.aiTrackingEnabled : undefined;
    const view = this.#nvrView(device), lensOptions = this.#nvrMultiViewLensOptions(device);
    return {
      serial: device.serial, name: device.name, model: device.model, deviceType: device.deviceType, stationSerial: device.parentSerial,
      catalogueStatus: profile ? "ready_to_test" : "recognised", firmware: device.firmware, hardwareVersion: device.hardwareVersion ?? null, firmwareSubVersion: device.firmwareSubVersion ?? null,
      firmwareUpdateAvailable: device.firmwareUpdateAvailable ?? null, rssi: cameraSignal(device.reads), audioSettings: null,
      reportedSettings: profile ? {
        streamingQualityTier: values.quality, imageFlipped: null, statusLedEnabled: null, soundDetectionEnabled: null,
        ...(station?.model === "T8N00" && station.deviceType === 300 ? { cameraEnabled: device.reads.nvrCameraEnabled ?? null } : {}),
      } : null,
      enabled: null, motionDetectionEnabled: null, guardMode: null, guardModeReadOnlySupported: false, nightVisionMode: values.night,
      nvrPanControlSupported: !!profile && (profile.movementView === null || view === profile.movementView || view === profile.stackedView),
      directionalPanControlSupported: false,
      nvrOpticalZoomControlSupported: !!profile?.opticalZoom && (profile.movementView === null || view === profile.movementView || view === profile.stackedView),
      nvrViewOptions: profile?.views ?? [], nvrSelectedView: profile?.views.length ? view : null, nvrLiveControlsSupported: !!profile,
      nvrMultiViewLensOptions: lensOptions, nvrMultiViewLens: lensOptions.length ? this.#nvrMultiViewLens(device) : null,
      nvrLayoutLenses: this.#nvrLayoutLenses(device),
      autoNightVisionEnabled: null, aiTrackingEnabled: values.tracking === null ? inventoryTracking ?? null : values.tracking === 1,
      battery: batteryState(device),
      streamSupported: this.#normalNvrLiveBinding(device, station), startupSnapshotSupported: false,
      hlsIdleHandoverSupported: this.#normalNvrLiveBinding(device, station),
      mainLensViewSupported: false,
      doorbellSupported: isDoorbellDevice(device), audioRecordingControlSupported: false,
      careMonitor: false, preferenceRanges: {}, carePreferences: {},
      supportedDetections: ["motion", "person", "stranger", "pet", "vehicle", "dog", "crying", "sound", "packageDelivered", "packageTaken", "packageStranded"],
      streamingQualityControlSupported: !!profile && values.quality !== null, storedRecordingsSupported: false,
      liveAudioSupported: this.#normalNvrLiveBinding(device, station) && nvrLiveAudioAdmitted(device, station, true),
      liveAudioExperimental: this.#normalNvrLiveBinding(device, station) && experimentalS1Audio(device, station),
      talkbackSupported: false, liveTalkbackSupported: false, liveTalkbackEnabled: false, enableControlSupported: false, motionDetectionControlSupported: false,
      guardModeControlSupported: false, guardModeRefreshSupported: false, nightVisionControlSupported: !!profile && values.night !== null,
      autoNightVisionControlSupported: false, cameraLightControlSupported: false, experimentalLightControlSupported: false, experimentalQuickResponseSupported: false,
      timedLightControlSupported: false,
      cameraSirenControlSupported: false, presetPositionControlSupported: false, aiTrackingControlSupported: !!profile?.aiTracking && values.tracking !== null,
      autoCruiseControlSupported: false, motionSensitivityControlSupported: false, motionSensitivitySteps: null, motionSensitivityExperimental: false, homebaseChimeControlSupported: false, lightBrightnessControlSupported: false, manualFloodlightControlSupported: false, manualFloodlightControlReason: "route_unsupported", preferenceControls: [], streamingQualityModes: profile?.quality ?? [], nightVisionModes: profile?.night ?? [],
    };
  }

  /** Reserve an explicit diagnostic lease before credentials or sockets are requested. */
  reserveNvrLiveTrial(serial: string, signal: AbortSignal): () => Promise<void> {
    this.#assertRtcPreparationIdle();
    return this.#reserveNvrTrial(serial, signal, false, true);
  }

  /**
   * Find the call a new view may move to this camera. Only a normal NVR view
   * that is idle or merely watched gives way, and nothing else may be using the
   * NVR. HomeBase routes have no such call.
   */
  #nvrCallToTake(device: MegaInventoryDevice, station: MegaInventoryDevice): NvrTrialEntry | null {
    const rows = [...this.#nvrTrials];
    if (rows.length !== 1 || station.model !== "T8N00" || station.deviceType !== 300 || this.#localMotionAborters.size
      || [...this.#recordingReservations].some(camera => this.#devices.get(camera)?.parentSerial === station.serial)) return null;
    const [serial, entry] = rows[0]!;
    return serial !== device.serial && entry.station.serial === station.serial && !entry.diagnostic && !entry.stateOnly && !entry.retiring
      && entry.generation === this.#startupGeneration && entry.session?.switchable && this.#nvrMediaChecks?.yieldable(serial) ? entry : null;
  }

  /**
   * Let the media owner close an eligible S1 call before opening a new one.
   * S1 does not reuse the NVR S4 in-call camera switch. Leases, recordings,
   * unmarked viewers, diagnostic sessions and other parent operations retain
   * their existing reservations. The manager rechecks eligibility atomically.
   */
  async #retireS1CallForView(device: MegaInventoryDevice, station: MegaInventoryDevice): Promise<void> {
    if (station.model !== "T9000" || station.deviceType !== 27) return;
    const rows = [...this.#nvrTrials];
    if (rows.length !== 1 || this.#localMotionAborters.size
      || [...this.#recordingReservations].some(camera => this.#devices.get(camera)?.parentSerial === station.serial)) return;
    const [serial, entry] = rows[0]!;
    if (serial === device.serial || entry.station.serial !== station.serial || entry.diagnostic || entry.stateOnly || entry.retiring
      || entry.generation !== this.#startupGeneration || !entry.session?.switchable || !this.#nvrMediaChecks?.yieldable(serial)) return;
    if (!await this.#nvrMediaChecks.retireYieldable?.(serial)) throw new NvrTrialError("admission");
  }

  /**
   * Wait for a call that is only part-way through starting, stopping or moving.
   * A person opening cameras in quick succession lands here, and refusing would
   * cost them Home Assistant's whole retry backoff. A call held by a recording
   * or a lease is not going anywhere, so that case is refused at once as before.
   * An aged HA retry can also wait for an S1 HA worker within this same budget.
   * It never gains takeover permission. Only the media owner's unused-source
   * gate may retire the call after its final consumer has actually closed.
   */
  async #nvrCallOnceSettled(device: MegaInventoryDevice, station: MegaInventoryDevice, current: () => void, signal: AbortSignal, takeOver: boolean): Promise<NvrTrialEntry | null> {
    const deadline = performance.now() + NVR_SWITCH_WAIT_MILLISECONDS;
    let requestedRetirement: NvrTrialEntry | null = null;
    for (;;) {
      const call = takeOver ? this.#nvrCallToTake(device, station) : null;
      const rows = [...this.#nvrTrials];
      const settling = rows.length === 1 && rows[0]![0] !== device.serial && rows[0]![1].station.serial === station.serial
        && !rows[0]![1].diagnostic && !rows[0]![1].stateOnly
        && (takeOver ? this.#nvrMediaChecks?.settling(rows[0]![0]) || !rows[0]![1].session?.switchable
          : rows[0]![1].retiring || this.#nvrMediaChecks?.retiring?.(rows[0]![0])
            || station.model === "T9000" && station.deviceType === 27 && this.#nvrMediaChecks?.settling(rows[0]![0]));

      // A view also waits for a hang-up on this NVR to finish, as a pane does.
      const hangingUp = this.#nvrHangUps.has(station.serial);
      if (call || !settling && !hangingUp || performance.now() >= deadline) return call;
      if (settling && !takeOver && requestedRetirement !== rows[0]![1]) {
        const retiring: NvrTrialEntry = rows[0]![1];
        requestedRetirement = retiring;

        // Only the media owner can atomically waive idle grace for a wholly unused call.
        const retirement = this.#nvrMediaChecks?.retireYieldable?.(rows[0]![0], true);
        void retirement?.then(retired => {

          // A still-active consumer can close during this wait. Recheck the
          // unused-only gate, without repeating a retirement already accepted.
          if (!retired && requestedRetirement === retiring) requestedRetirement = null;
        }).catch(() => {});
      }
      await new Promise<void>(resolve => {
        const done = (): void => { clearTimeout(timer); signal.removeEventListener("abort", done); resolve(); };
        const timer = setTimeout(done, 100);
        signal.addEventListener("abort", done, { once: true });
      });
      current();
    }
  }

  #nvrHistoryBinding(device: MegaInventoryDevice | undefined, station: MegaInventoryDevice | undefined): boolean {
    const account = this.#client.authenticatedUserId();
    return !!account && !!this.config.apiAuthenticationConfigured && !!device && !!station
      && device.model === "T8417" && device.deviceType === 105 && station.model === "T9000" && station.deviceType === 27
      && device.category === "eufy_security" && station.category === "eufy_security"
      && device.serial !== station.serial && device.parentSerial === station.serial
      && device.channel !== null && Number.isInteger(device.channel) && device.channel >= 0 && device.channel <= 254
      && station.adminUserId === account && (device.adminUserId === null || device.adminUserId === account);
  }

  #reserveNvrTrial(serial: string, signal: AbortSignal, stateOnly: boolean, diagnostic: boolean,
    handover: NvrTrialEntry | null = null, historyOnly = false): () => Promise<void> {
    const device = this.#devices.get(serial), station = device ? this.#devices.get(device.parentSerial) : undefined;

    // Pane and multi-view calls and parked calls share the station reservation, so only what else holds it refuses a view.
    // An exclusive diagnostic lease and a call for state alone wait for them to close: a call
    // that ends with a hang-up would end theirs too.
    const besideOwnCalls = !!station && (this.#nvrOwnCallCount(station.serial) > 0 || this.#nvrIdleCallCount(station.serial) > 0);
    const refusal = !this.config.experimentalNvrLive ? "disabled" : this.#recordingClosing ? "closing"
      : signal.aborted ? "cancelled" : !this.#client.isAuthenticated ? "unauthenticated"
        : this.#localMotionAborters.size ? "motion_reserved" : !handover && this.#nvrTrials.size ? "call_reserved"
          : !device ? "missing_device" : !station ? "missing_station" : this.#nvrControlReserved(station.serial) ? "controls_reserved"
            : !(historyOnly ? this.#nvrHistoryBinding(device, station) : diagnostic ? this.#nvrBinding(device, station) : this.#normalNvrLiveBinding(device, station)) ? "binding"
              : !handover && this.#nvrHangUps.has(station.serial) ? "hang_up_pending"
              : !handover && besideOwnCalls && (diagnostic || stateOnly) ? "call_reserved"
                : !handover && (besideOwnCalls ? this.#stationReservedBesideNvrCalls(station.serial) : this.#recordingPeerReserved(serial)) ? "recording_reserved"
                  : !handover && !besideOwnCalls && this.#stationHasActiveMedia(station.serial) ? "media_active"
                    : !handover && !this.#nvrIdleCallCount(station.serial) && this.#nvrCallCount(station.serial) >= NVR_CALL_BUDGET ? "call_budget" : null;
    if (refusal || !device || !station) {
      const active = this.#nvrTrials.values().next().value as NvrTrialEntry | undefined;
      try {
        logger.warn("nvr_live_start_refused", [
          `reason=${refusal ?? "binding"} model=${device ? safeLogModel(device.model) : "unknown"}`,
          `active_model=${active ? safeLogModel(active.device.model) : "none"}`,
          `same_camera=${active?.device.serial === serial} same_station=${!!station && active?.station.serial === station.serial}`,
          `call_retiring=${active?.retiring ?? false} call_diagnostic=${active?.diagnostic ?? false} call_state_only=${active?.stateOnly ?? false}`,
        ].join(" "));
      } catch {}
      throw new NvrTrialError("admission");
    }
    if (stateOnly && this.#e10RtcTrialBinding(device, station)) throw new NvrTrialError("admission");
    const controller = new AbortController();
    let closed: Promise<void> | null = null;
    const deadline = diagnostic
      ? setTimeout(() => { controller.abort(); void entry.session?.close().catch(() => {}); }, 85_000)
      : null;
    const entry: NvrTrialEntry = { controller, device, station, stateOnly, diagnostic, historyOnly, generation: this.#startupGeneration,
      sensor: historyOnly ? 0 : diagnostic ? nvrTrialSensor(device.model, device.deviceType)! : this.#nvrView(device), connecting: false, retiring: false, terminalRetirement: false,
      sourceReported: false, startOwner: this.#streamStarts.get(serial), takenOver: null, idleCall: null, idleUsed: false, retireStart: (): void => {
        entry.terminalRetirement = true;

        // An attached source can end before its failed startup finishes closing.
        // New viewers must queue a replacement instead of sharing that failed
        // promise. Retire only this lease's ticket, never a queued replacement.
        if (entry.sourceReported && entry.startOwner && this.#streamStarts.get(serial) === entry.startOwner) {
          entry.startOwner.cancelled = true;
        }
      },
      session: null, releasePeer: (): void => {}, release: (): Promise<void> => {
      if (closed) return closed;
      entry.retiring = true;

      // The media manager detaches its source listeners before stopping it.
      // Cancellation must still have an error sink during transport retirement.
      if (entry.session && entry.session.output.listenerCount("error") === 0) entry.session.output.on("error", () => {});
      closed = (async () => {
        if (deadline) clearTimeout(deadline);
        try {

          // Retire the call before cancellation can report this intentional
          // close as a failed source. Beside other calls on its NVR it is parked instead.
          const idle = entry.idleCall;
          entry.idleCall = null;
          const closing = this.#endNvrCall(station, entry.session, idle);
          controller.abort();
          await closing;
        }
        finally {
          controller.abort();
          signal.removeEventListener("abort", abort);
          const owned = this.#nvrTrials.get(serial) === entry;
          if (owned) this.#nvrTrials.delete(serial);
          entry.releasePeer();
          const waiting = this.#streamStarts.get(serial);

          // The manager already observed the terminal source. Its replacement
          // viewer may now be waiting here, so old cleanup must not stop it.
          const handingOff = entry.terminalRetirement && waiting && !waiting.cancelled
            && entry.generation === this.#startupGeneration;
          if (owned && !handingOff && !entry.historyOnly) this.#events?.streamStopped(serial);
        }
      })();
      return closed;
    } };
    const abort = (): void => { controller.abort(); void entry.session?.close().catch(() => {}); };
    signal.addEventListener("abort", abort, { once: true });
    if (handover) { entry.releasePeer = handover.releasePeer; handover.releasePeer = () => {}; }
    else entry.releasePeer = this.#reserveNvrCallPeer(station.serial);
    if (!handover && !stateOnly && !diagnostic) entry.idleCall = this.#takeNvrIdleCall(station.serial);
    this.#nvrTrials.set(serial, entry);
    return entry.release;
  }

  /** Calls the budget limits on one NVR: those in use and those parked for reuse. */
  #nvrCallCount(station: string): number {
    return this.#nvrActiveCallCount(station) + this.#nvrIdleCallCount(station);
  }

  /** Ordinary, pane and multi-view calls in use on one NVR, those not yet released. */
  #nvrActiveCallCount(station: string): number {
    return [...this.#nvrTrials.values()].filter(entry => entry.station.serial === station && !entry.retiring).length
      + [...this.#nvrOwnCalls.values()].filter(entry => entry.station.serial === station && !entry.releasing).length;
  }

  #nvrIdleCallCount(station: string): number {
    return this.#nvrIdleCalls.get(station)?.size ?? 0;
  }

  /** Reserve a parked call for a new pane, multi-view or view; its share of the station passes to that entry's own. */
  #takeNvrIdleCall(station: string): NvrIdleCall | null {
    const calls = this.#nvrIdleCalls.get(station);
    const idle = calls?.values().next().value as NvrIdleCall | undefined;
    if (!calls || !idle) return null;
    calls.delete(idle);
    if (!calls.size) this.#nvrIdleCalls.delete(station);
    idle.releasePeer(); idle.releasePeer = () => {};
    return idle;
  }

  #poolNvrIdleCall(idle: NvrIdleCall): void {
    const calls = this.#nvrIdleCalls.get(idle.station) ?? new Set<NvrIdleCall>();
    this.#nvrIdleCalls.set(idle.station, calls);
    calls.add(idle);
    idle.releasePeer = this.#reserveNvrCallPeer(idle.station);

    // A call whose parking failed was closed, so it never waits here.
    void idle.parked.then(parked => {
      if (parked || !calls.has(idle) || this.#nvrIdleCalls.get(idle.station) !== calls) return;
      calls.delete(idle);
      if (!calls.size) this.#nvrIdleCalls.delete(idle.station);
      idle.releasePeer(); idle.releasePeer = () => {};
    });
  }

  /**
   * End one call's use. While other calls on its T8N00 are in use, a healthy
   * call is parked for reuse instead of hung up, because a hang-up there ends
   * the gateway's other calls on that NVR too. The last call in use hangs up
   * together with every parked call on the NVR. A parked call reserved for a
   * view that never used it goes back the same way.
   */
  #endNvrCall(station: MegaInventoryDevice, session: NvrRtcSession | null, unused: NvrIdleCall | null): Promise<void> {
    const nvr = station.model === "T8N00" && station.deviceType === 300;
    const inUse = nvr && !this.#recordingClosing && this.#nvrActiveCallCount(station.serial) > 0;
    const hangUp = (call: NvrRtcSession): Promise<void> => nvr ? this.#hangUpNvrCall(station.serial, call) : call.close();
    const closing: Promise<unknown>[] = [];
    if (unused && inUse) this.#poolNvrIdleCall(unused);
    else if (unused) closing.push(hangUp(unused.session).finally(() => unused.controller.abort()));
    if (session && inUse && session.switchable) return Promise.allSettled([this.#parkNvrCall(station.serial, session), ...closing]).then(() => {});
    if (!inUse) closing.push(...this.#hangUpNvrIdleCalls(station.serial));

    // This call's own close failure still reaches its owner, after the rest have closed.
    const own = session ? hangUp(session).then(() => null, (error: unknown) => ({ error })) : Promise.resolve(null);
    return Promise.all([own, Promise.allSettled(closing)]).then(([result]) => { if (result) throw result.error; });
  }

  async #parkNvrCall(station: string, session: NvrRtcSession): Promise<void> {
    const controller = new AbortController(), generation = this.#startupGeneration;
    let settle: (parked: boolean) => void = () => {};
    const idle: NvrIdleCall = { station, session, controller, parked: new Promise<boolean>(resolve => { settle = resolve; }), releasePeer: () => {} };
    this.#poolNvrIdleCall(idle);
    const pooled = (): boolean => !!this.#nvrIdleCalls.get(station)?.has(idle);
    try {
      await session.park({ signal: controller.signal,
        current: () => !controller.signal.aborted && generation === this.#startupGeneration && !this.#recordingClosing });
      settle(true);
      logger.info("nvr_call_parked", `calls_in_use=${this.#nvrActiveCallCount(station)} parked=${this.#nvrIdleCallCount(station)}`);

      // A parked call that fails by itself leaves the pool; it has hung itself up.
      const failed = (): void => {
        if (!pooled()) return;
        this.#nvrIdleCalls.get(station)!.delete(idle);
        if (!this.#nvrIdleCallCount(station)) this.#nvrIdleCalls.delete(station);
        idle.releasePeer(); idle.releasePeer = () => {}; controller.abort();
        logger.warn("nvr_parked_call_lost", `calls_in_use=${this.#nvrActiveCallCount(station)}`);
      };
      session.output.once("error", failed);
      session.output.once("close", failed);
    } catch (error) {
      settle(false);
      if (pooled()) {
        const failure = error instanceof NvrTrialError ? error : new NvrTrialError("stop");
        logger.warn("nvr_call_park_failed", `stage=${failure.stage} reason=${failure.reason} ${nvrTrialCounters(session)}`);
        this.#nvrIdleCalls.get(station)!.delete(idle);
        if (!this.#nvrIdleCallCount(station)) this.#nvrIdleCalls.delete(station);
        idle.releasePeer(); idle.releasePeer = () => {};
      }
      await this.#hangUpNvrCall(station, session);
      controller.abort();
    }

    // The calls in use may have ended while this one parked.
    if (!this.#nvrActiveCallCount(station)) await Promise.allSettled(this.#hangUpNvrIdleCalls(station));
  }

  /** Hang up every parked call on one NVR, together. */
  #hangUpNvrIdleCalls(station: string): Promise<void>[] {
    const calls = [...this.#nvrIdleCalls.get(station) ?? []];
    this.#nvrIdleCalls.delete(station);
    if (calls.length) logger.info("nvr_parked_calls_hung_up", `count=${calls.length}`);
    return calls.map(async idle => {
      try { await this.#hangUpNvrCall(station, idle.session); }
      finally { idle.controller.abort(); idle.releasePeer(); idle.releasePeer = () => {}; }
    });
  }

  /** Hang up one call on a T8N00, holding admission on that NVR until the hang-up has finished. */
  #hangUpNvrCall(station: string, session: NvrRtcSession): Promise<void> {
    const closing = session.close();
    const running = this.#nvrHangUps.get(station) ?? new Set<Promise<void>>();
    this.#nvrHangUps.set(station, running);
    running.add(closing);
    const finished = (): void => {
      running.delete(closing);
      if (!running.size && this.#nvrHangUps.get(station) === running) this.#nvrHangUps.delete(station);
    };
    void closing.then(finished, finished);
    return closing;
  }

  /**
   * Wait for the hang-ups on one NVR to finish, within the time a view waits
   * for a call to settle, so a pane opened just as the last one closes gets
   * its call instead of Home Assistant's retry backoff. Admission still
   * refuses if one is running at the deadline.
   */
  async #nvrHangUpsFinished(station: string): Promise<void> {
    const deadline = performance.now() + NVR_SWITCH_WAIT_MILLISECONDS;
    while (this.#nvrHangUps.has(station) && performance.now() < deadline) await new Promise(resolve => setTimeout(resolve, 100));
  }

  #nvrOwnCallCount(station: string): number {
    return [...this.#nvrOwnCalls.values()].filter(entry => entry.station.serial === station).length;
  }

  /**
   * Hold the station for an NVR call, shared with the station's other NVR calls.
   * Other station work sees one reservation while any of them is open, as it did
   * when one call was the most an NVR could have. The last call out releases it.
   */
  #reserveNvrCallPeer(station: string): () => void {
    let shared = this.#nvrCallPeers.get(station);
    if (!shared) {
      const release = this.#reserveTrialPeer(station);
      shared = { owner: this.#trialPeers.get(station), holders: new Set(), release };
      this.#nvrCallPeers.set(station, shared);
    }
    const holder = Symbol(), held = shared;
    held.holders.add(holder);
    return () => {
      if (!held.holders.delete(holder) || held.holders.size) return;
      if (this.#nvrCallPeers.get(station) === held) this.#nvrCallPeers.delete(station);
      held.release();
    };
  }

  /** A recording, another trial or other media holds this station, apart from its NVR calls. */
  #stationReservedBesideNvrCalls(station: string): boolean {
    const shared = this.#nvrCallPeers.get(station);
    return this.#trialPeers.has(station) && (!shared || this.#trialPeers.get(station) !== shared.owner)
      || [...this.#recordingReservations].some(camera => (this.#devices.get(camera)?.parentSerial || camera) === station)
      || this.#homeBaseMotionOperations.has(station)
      || [...this.#ppcsStreams.keys()].some(camera => this.#devices.get(camera)?.parentSerial === station);
  }

  /**
   * Open one S4 lens on its own native call for a pane camera.
   * One call carries one live picture (a second start inside it replaces the
   * first), so each lens needs a call of its own. Both lenses and one ordinary
   * view fit the NVR's call budget. A refusal opens nothing, and every exit
   * after admission hangs the call up and releases its reservation.
   */
  async openNvrLensCall(serial: string, lens: SharedLens): Promise<NvrLensCall> {
    this.#assertRtcPreparationIdle();
    await this.#nvrOwnCallHangUpsFinished(this.#devices.get(serial)?.parentSerial);
    return await this.#runNvrOwnCall(this.#reserveNvrLensCall(serial, lens));
  }

  /**
   * Open one T8N00's multi-view on its own native call: a single stitched
   * picture of the cameras it can carry, shared by the multi-view camera's
   * viewers. It counts as one call in the budget, and is admitted, parked and
   * hung up as a pane's call is. A refusal opens nothing. With `doorbell`, the
   * NVR's doorbells take their cells and the call wakes each one first.
   */
  async openNvrMultiViewCall(stationSerial: string, options: NvrMultiViewOptions = {}): Promise<NvrLensCall> {
    this.#assertRtcPreparationIdle();
    await this.#nvrOwnCallHangUpsFinished(stationSerial);
    return await this.#runNvrOwnCall(this.#reserveNvrMultiViewCall(stationSerial, options.doorbell === true));
  }

  /** Wait out a hang-up running on this NVR before admission, as an ordinary view does. */
  async #nvrOwnCallHangUpsFinished(station: string | undefined): Promise<void> {
    if (!station || !this.#nvrHangUps.has(station)) return;
    await this.#nvrHangUpsFinished(station);
    this.#assertRtcPreparationIdle();
  }

  /** Start an admitted own call, and release it when its video ends or its start fails. */
  async #runNvrOwnCall(entry: NvrOwnCallEntry): Promise<NvrLensCall> {
    try {
      const session = await this.#startNvrOwnSession(entry);
      const output = session.output;
      let ended = false;
      const finish = (error?: unknown): void => {
        if (ended) return;
        ended = true;
        const failure = error === undefined ? null : error instanceof NvrTrialError ? error : new NvrTrialError("video");
        if (failure && failure.stage !== "cancelled") logger.warn(`${entry.event}_failed`, `stage=${failure.stage} reason=${failure.reason} ${entry.detail} ${nvrTrialCounters(session)}`);
        else logger.info(`${entry.event}_completed`, `${entry.detail} ${nvrTrialCounters(session)}`);
        void entry.release().catch(() => {});
      };
      output.on("error", finish);
      output.once("end", () => finish());
      output.once("close", () => finish());
      return { output, codec: () => session.codec, close: entry.release };
    } catch (error) {
      const failure = error instanceof NvrTrialError ? error : new NvrTrialError("sign");
      logger.warn(`${entry.event}_failed`, `stage=${failure.stage} reason=${failure.reason} ${entry.detail}${entry.session ? " " + nvrTrialCounters(entry.session) : ""}`);
      await entry.release();

      // The NVR answered the call but refused, or never acknowledged, the stitched start itself.
      if ((entry.view === "multiview" || entry.view === "layout" && typeof entry.source.sensor === "object") && failure.stage === "start") {
        this.#refuseNvrMultiView(entry.station.serial, failure);
      }
      throw failure;
    }
  }

  /** Refusals every own call shares before its own binding is checked. */
  #nvrOwnCallGatewayRefusal(): string | null {
    return !this.config.experimentalNvrLive ? "disabled" : this.#recordingClosing ? "closing"
      : !this.#client.isAuthenticated ? "unauthenticated" : this.#localMotionAborters.size ? "motion_reserved" : null;
  }

  /**
   * Refusals every own call shares on its NVR, the call budget last. A parked
   * call there is always reused before anything is refused for the budget.
   */
  #nvrOwnCallStationRefusal(station: string, calls: number): string | null {
    return this.#nvrControlReserved(station) || this.#nvrLiveJobs.has(station) ? "controls_reserved"
      : [...this.#nvrTrials.values()].some(entry => entry.station.serial === station && entry.diagnostic) ? "call_reserved"
        : this.#nvrHangUps.has(station) ? "hang_up_pending"
          : this.#stationReservedBesideNvrCalls(station) ? "media_active"
            : !this.#nvrIdleCallCount(station) && calls >= NVR_CALL_BUDGET ? "call_budget" : null;
  }

  /** Admit one lens call within the NVR's call budget, or refuse it with the reason logged. */
  #reserveNvrLensCall(serial: string, lens: SharedLens): NvrOwnCallEntry {
    const device = this.#devices.get(serial), station = device ? this.#devices.get(device.parentSerial) : undefined;
    const key = JSON.stringify([serial, lens]);
    const calls = station ? this.#nvrCallCount(station.serial) : 0;
    const refusal = this.#nvrOwnCallGatewayRefusal() ?? (!device ? "missing_device" : !station ? "missing_station"
      : !this.#normalNvrLiveBinding(device, station) || !this.nvrSharedLensViewsAdmitted(serial) ? "binding"
        : this.#nvrOwnCalls.has(key) ? "lens_reserved" : this.#nvrOwnCallStationRefusal(station.serial, calls));
    if (refusal || !device || !station) {
      try { logger.warn("nvr_lens_call_refused", `reason=${refusal ?? "binding"} lens=${lens} calls=${calls} budget=${NVR_CALL_BUDGET}`); } catch {}
      throw new NvrTrialError("admission");
    }
    return this.#admitNvrOwnCall({ key, device, station, view: lens, event: "nvr_lens_call", detail: `lens=${lens}`,
      source: { camera: serial, channel: device.channel!, cameraType: device.deviceType!, sensor: lens === "fixed" ? 0 : 1 },
      admitted: () => {
        const now = this.#devices.get(serial), parent = this.#devices.get(station.serial);
        return !!now && !!parent && this.#normalNvrLiveBinding(now, parent) && this.nvrSharedLensViewsAdmitted(serial)
          && !inventoryBindingChanged(device, now);
      } });
  }

  /**
   * Admit one T8N00's multi-view call within its call budget, or refuse it with
   * the reason logged. The cells are fixed here: a camera added, removed or
   * rebound afterwards ends the call, and the viewer's retry gets the new set.
   * With `doorbell`, each doorbell in the cells is woken first, in cell order.
   */
  #reserveNvrMultiViewCall(stationSerial: string, doorbell: boolean): NvrOwnCallEntry {
    const station = this.#devices.get(stationSerial), key = JSON.stringify([stationSerial, "multiview"]);
    const cells = station ? this.#nvrMultiViewCells(station, doorbell) : [];
    const calls = station ? this.#nvrCallCount(stationSerial) : 0;
    const refusal = this.#nvrOwnCallGatewayRefusal() ?? (!station ? "missing_station" : !this.nvrMultiViewAdmitted(stationSerial) ? "binding"
      : this.#nvrOwnCalls.has(key) ? "view_reserved" : this.#nvrOwnCallStationRefusal(stationSerial, calls));
    if (refusal || !station || !cells.length) {
      try { logger.warn("nvr_multiview_call_refused", `reason=${refusal ?? "binding"} cells=${cells.length} calls=${calls} budget=${NVR_CALL_BUDGET}`); } catch {}
      throw new NvrTrialError("admission");
    }
    const first = cells[0]!, layout = this.#nvrMultiViewLayout(cells);
    const wake = cells.filter(cell => isDoorbellDevice(cell)).map(cell => cell.channel!);
    return this.#admitNvrOwnCall({ key, device: station, station, view: "multiview", event: "nvr_multiview_call",
      detail: `cells=${cells.length}${wake.length ? ` wake=${wake.length}` : ""}`,
      source: { camera: first.serial, channel: first.channel!, cameraType: first.deviceType!,
        sensor: { ...NVR_MULTIVIEW_PICTURE, cells: cells.map(cell => ({ channel: cell.channel!, sensor: this.#nvrMultiViewLens(cell) })) },
        cells: cells.map(cell => ({ camera: cell.serial, channel: cell.channel!, cameraType: cell.deviceType! })),
        ...wake.length ? { wake } : {} },
      admitted: () => {
        const now = this.#devices.get(stationSerial);
        return !!now && this.nvrMultiViewAdmitted(stationSerial) && this.#nvrMultiViewLayout(this.#nvrMultiViewCells(now, doorbell)) === layout;
      } });
  }

  /** Record an admitted own call, holding its share of the station and any parked call it will take. */
  #admitNvrOwnCall(admitted: Pick<NvrOwnCallEntry, "key" | "device" | "station" | "view" | "event" | "detail" | "source" | "admitted">): NvrOwnCallEntry {
    const { key, station } = admitted;
    const controller = new AbortController();
    let closed: Promise<void> | null = null;
    const entry: NvrOwnCallEntry = { ...admitted, controller, generation: this.#startupGeneration, session: null,
      idleCall: null, releasing: false, releasePeer: () => {}, release: () => {
        if (closed) return closed;
        entry.releasing = true;
        closed = (async () => {
          try {

            // Stop and hang up (or park, beside other calls on this NVR) first,
            // so cancellation cannot report this close as a failure.
            const idle = entry.idleCall;
            entry.idleCall = null;
            const closing = this.#endNvrCall(station, entry.session, idle);
            controller.abort();
            await closing;
          } finally {
            controller.abort();
            if (this.#nvrOwnCalls.get(key) === entry) this.#nvrOwnCalls.delete(key);
            entry.releasePeer();
          }
        })();
        return closed;
      } };
    entry.releasePeer = this.#reserveNvrCallPeer(station.serial);
    entry.idleCall = this.#takeNvrIdleCall(station.serial);
    this.#nvrOwnCalls.set(key, entry);
    return entry;
  }

  /**
   * Place the own call, or take over the listening observer's call, which the
   * T8N00 answers more reliably than a fresh call just after a hang-up. A failed
   * takeover hangs up and places one fresh call, as an ordinary view does.
   */
  async #startNvrOwnSession(entry: NvrOwnCallEntry): Promise<NvrRtcSession> {
    const current = (): boolean => {
      const station = this.#devices.get(entry.station.serial);
      return this.#nvrOwnCalls.get(entry.key) === entry && entry.generation === this.#startupGeneration && !this.#recordingClosing
        && !entry.controller.signal.aborted && !!station && entry.admitted()
        && station.deviceType === entry.station.deviceType && station.model === entry.station.model && station.adminUserId === entry.station.adminUserId;
    };
    const binding: NvrSwitchTarget = { ...entry.source, liveControls: false, panReceiptOnly: false, audio: false,
      signal: entry.controller.signal, current, ready: () => {},
      onEffectiveMode: observation => { if (entry.session) this.#publishNvrMode(entry.station.serial, entry.session, observation, current); },
      onTimings: timings => logger.info(`${entry.event}_timings`, `${entry.detail} offer_ms=${timings.offer ?? "none"} channel_open_ms=${timings.channelOpen ?? "none"} media_request_ms=${timings.mediaRequest ?? "none"} first_video_ms=${timings.firstVideo ?? "none"}`),

      // A doorbell that sent no picture in time, even on its retry, leaves its cell to
      // the stitch, possibly blank; the multi-view still opens. attempts=2 is a retry.
      ...entry.source.wake ? { onWake: (firstPicture: number | null, attempts: number) => {
        if (firstPicture === null) logger.warn("nvr_multiview_doorbell_wake_missed", `${entry.detail} attempts=${attempts}`);
        else logger.info("nvr_multiview_doorbell_woken", `${entry.detail} attempts=${attempts} first_video_ms=${firstPicture}`);
      } } : {} };
    const idle = entry.idleCall;
    if (idle) {
      entry.idleCall = null;
      const parked = await idle.parked;
      if (parked && idle.session.idle && current()) {
        entry.session = idle.session;
        try {
          logger.info(`${entry.event}_idle_used`, `${entry.detail} first_video_ms=${await idle.session.switchCamera(binding)}`);
          return idle.session;
        } catch (error) {
          const failure = error instanceof NvrTrialError ? error : new NvrTrialError("video");
          if (failure.stage === "cancelled" || entry.controller.signal.aborted) throw failure;
          logger.warn(`${entry.event}_idle_failed`, `stage=${failure.stage} reason=${failure.reason} ${entry.detail}`);
          entry.session = null;
          await this.#hangUpNvrCall(entry.station.serial, idle.session);
          if (!current()) throw new NvrTrialError("cancelled");
        }
      } else {

        // Cancelled: the parked call goes back, or hangs up with the rest. One lost while waiting is closed.
        if (parked && idle.session.idle) await this.#endNvrCall(entry.station, null, idle);
        else if (parked) await this.#hangUpNvrCall(entry.station.serial, idle.session);
        if (!current()) throw new NvrTrialError("cancelled");
      }
    }
    const taken: { picture: Promise<number> | null } = { picture: null };
    await this.#nvrModeObserver.handOver(session => {
      if (!current() || !session.canTakeOver(entry.station.serial)) return false;
      entry.session = session;
      taken.picture = session.switchCamera(binding);
      void taken.picture.catch(() => {});
      return true;
    });
    if (!current()) throw new NvrTrialError("cancelled");
    if (entry.session && taken.picture) {
      try {
        logger.info(`${entry.event}_observer_used`, `${entry.detail} first_video_ms=${await taken.picture}`);
        return entry.session;
      } catch (error) {
        const failure = error instanceof NvrTrialError ? error : new NvrTrialError("video");
        if (failure.stage === "cancelled" || entry.controller.signal.aborted) throw failure;
        logger.warn(`${entry.event}_observer_failed`, `stage=${failure.stage} reason=${failure.reason} ${entry.detail}`);
        const old = entry.session; entry.session = null;
        await this.#hangUpNvrCall(entry.station.serial, old);
        if (!current()) throw new NvrTrialError("cancelled");
      }
    }
    let phaseAbort: (() => void) | undefined;
    try {
      const context = await Promise.race([
        this.#client.nvrSignallingContext(entry.station.serial, this.config.experimentalNvrRegion ?? "auto", entry.controller.signal),
        new Promise<never>((_, reject) => { phaseAbort = () => reject(new NvrTrialError("cancelled"));
          entry.controller.signal.addEventListener("abort", phaseAbort, { once: true }); }),
      ]);
      if (!current()) throw new NvrTrialError("cancelled");
      const session = new NvrRtcSession({ ...binding, station: entry.station.serial, administrator: entry.station.adminUserId!, context,
        maximumLifetimeMilliseconds: null });
      entry.session = session;
      await session.start();
      return session;
    } finally { if (phaseAbort) entry.controller.signal.removeEventListener("abort", phaseAbort); }
  }

  /**
   * Admit one T8N00's multi-view camera: native NVR live view is on, and the
   * NVR has at least two cameras its stitcher can carry, so the grid is more
   * than one camera with eight blank cells.
   */
  nvrMultiViewAdmitted(stationSerial: string): boolean {
    const station = this.#devices.get(stationSerial);
    return !!station && station.model === "T8N00" && station.deviceType === 300
      && station.category === "eufy_security" && !!this.config.experimentalNvrLive && !!this.config.normalNvrLive
      && this.#nvrMultiViewRefusals.get(stationSerial) !== this.#nvrMultiViewRefusalKey(station)
      && this.#nvrMultiViewCells(station).length >= 2;
  }

  /**
   * The cameras in one T8N00's multi-view, in cell order: the children it
   * plays natively, in channel order, leaving out models its stitcher can't
   * carry, up to the 3x3's nine cells. Each S4 shows its Fixed lens. Doorbells
   * (the gateway's doorbell types) sleep on battery and the stitcher doesn't
   * wake them, so they are left out unless `doorbell` asks for them to be
   * woken; then each takes its place in channel order like any camera.
   */
  #nvrMultiViewCells(station: MegaInventoryDevice, doorbell = false): MegaInventoryDevice[] {
    const children = [...this.#devices.values()].filter(device => device.parentSerial === station.serial && device.serial !== station.serial);
    return children.filter(device => this.#normalNvrLiveBinding(device, station) && nvrStitchLenses(device.model, device.deviceType).length > 0
      && (doorbell || !isDoorbellDevice(device)) && children.filter(other => other.channel === device.channel).length === 1)
      .sort((a, b) => a.channel! - b.channel!).slice(0, NVR_STITCH_CELLS[NVR_MULTIVIEW_PICTURE.mode]);
  }

  /** What binds a multi-view call to its cells and their lenses, so a change to any of them ends it. */
  #nvrMultiViewLayout(cells: readonly MegaInventoryDevice[]): string {
    return JSON.stringify(cells.map(cell => [cell.serial, this.#nvrBindingKey(cell), this.#nvrMultiViewLens(cell)]));
  }

  /** The lens a camera shows in its NVR's multi-view cell: the one chosen, or its first (the S4's Fixed lens). */
  #nvrMultiViewLens(device: MegaInventoryDevice): 0 | 1 {
    const lenses = nvrStitchLenses(device.model, device.deviceType);
    const chosen = this.#nvrMultiViewLenses.get(device.serial);
    if (chosen?.binding === this.#nvrBindingKey(device) && lenses.includes(chosen.value)) return chosen.value;
    this.#nvrMultiViewLenses.delete(device.serial);
    return lenses[0] ?? 0;
  }

  /** The lens choice this camera offers for its NVR's multi-view, or none. */
  #nvrMultiViewLensOptions(device: MegaInventoryDevice): string[] {
    const station = this.#devices.get(device.parentSerial);
    return station && nvrStitchLenses(device.model, device.deviceType).length === 2 && this.nvrMultiViewAdmitted(station.serial)
      && this.#nvrMultiViewCells(station).some(cell => cell.serial === device.serial) ? ["Fixed", "Movable"] : [];
  }

  /**
   * Choose which lens a camera shows in its NVR's multi-view cell. It is its
   * own setting, independent of Camera view, so the cell never changes under a
   * viewer. Like Camera view it changes only while the multi-view is closed,
   * and holds until the gateway restarts.
   */
  async setNvrMultiViewLens(serial: string, lens: number): Promise<CameraIdentity> {
    this.#assertRtcPreparationIdle();
    const device = this.#devices.get(serial);
    if (!device || !this.#nvrMultiViewLensOptions(device).length) throw new NvrLiveControlError("disabled");
    if (lens !== 0 && lens !== 1) throw new NvrLiveControlError("unavailable");
    if (this.#nvrOwnCalls.has(JSON.stringify([device.parentSerial, "multiview"]))) throw new NvrLiveControlError("busy");
    this.#nvrMultiViewLenses.set(serial, { binding: this.#nvrBindingKey(device), value: lens });
    const identity = this.#nvrTrialIdentity(device)!;
    this.#events?.camera(identity);
    return identity;
  }

  /**
   * Withdraw one NVR's multi-view after it refused a stitched start, with one
   * log line, until the gateway restarts or the NVR's firmware or binding changes.
   */
  #refuseNvrMultiView(stationSerial: string, failure: NvrTrialError): void {
    const station = this.#devices.get(stationSerial);
    if (!station) return;
    this.#nvrMultiViewRefusals.set(stationSerial, this.#nvrMultiViewRefusalKey(station));
    const firmware = station.firmware && /^[0-9A-Za-z._-]{1,32}$/.test(station.firmware) ? station.firmware : "unknown";
    logger.warn("nvr_multiview_unavailable", `reason=stitched_start_refused stage=${failure.stage} detail=${failure.reason} model=${safeLogModel(station.model)} firmware=${firmware}`);
    const state = this.#stations.get(stationSerial);
    if (state) try { this.#events?.station(this.#publishedStation(state)); } catch {}

    // Each camera's layout lenses depend on that admission too, so HA hears its cameras withdrawn at once.
    for (const device of this.#devices.values()) {
      if (device.parentSerial !== stationSerial || device.serial === stationSerial) continue;
      const identity = this.#normalNvrIdentity(device) ?? (isSupportedMegaCamera(device) ? this.#cameraIdentity(device) : this.#nvrTrialIdentity(device));
      if (identity) try { this.#events?.camera(identity); } catch {}
    }
  }

  #nvrMultiViewRefusalKey(station: MegaInventoryDevice): string {
    return JSON.stringify([station.firmware, station.adminUserId, this.#startupGeneration]);
  }

  /**
   * Admit layouts on one T8N00: native NVR live view is on, the NVR hasn't
   * refused a stitched start (which withdraws its multi-view and layouts
   * together), and it has at least one camera a layout can hold.
   */
  nvrLayoutsAdmitted(stationSerial: string): boolean {
    const station = this.#devices.get(stationSerial);
    return !!station && station.model === "T8N00" && station.deviceType === 300
      && station.category === "eufy_security" && !!this.config.experimentalNvrLive && !!this.config.normalNvrLive
      && this.#nvrMultiViewRefusals.get(stationSerial) !== this.#nvrMultiViewRefusalKey(station)
      && this.#nvrLayoutCameras(station).size > 0;
  }

  /**
   * Place a requested layout on current inventory, and say whether a call for
   * it could be admitted now, without placing one. Every camera must be one
   * this NVR plays natively and can stitch, with a lens it has.
   */
  nvrLayout(stationSerial: string, request: NvrLayoutRequest): NvrLayoutAnswer | { readonly refusal: NvrLayoutCallRefusal } {
    const answer = this.#placeNvrLayout(stationSerial, request);
    if ("refusal" in answer) return answer;
    const open = this.#nvrOwnCalls.get(JSON.stringify([stationSerial, "layout"]));

    // A new layout replaces the one open, so the open one's call doesn't count against it.
    const calls = this.#nvrCallCount(stationSerial) - (open && !open.releasing ? 1 : 0);
    const refusal = this.#nvrOwnCallGatewayRefusal() ?? this.#nvrOwnCallStationRefusal(stationSerial, calls);
    return !refusal || refusal === "hang_up_pending" ? answer : { refusal: refusal === "call_budget" ? "call_budget" : "busy" };
  }

  /**
   * Open one T8N00's layout on its own native call: one camera's own picture,
   * or a stitch of up to nine. It counts as one call in the budget, and is
   * admitted, parked and hung up as the multi-view is. The NVR has one layout
   * call, and the last request wins: one still open, or still starting, is
   * released first (parked beside other calls, or hung up), then this one is
   * admitted.
   */
  async openNvrLayoutCall(stationSerial: string, request: NvrLayoutRequest): Promise<NvrLensCall> {
    this.#assertRtcPreparationIdle();
    await this.#nvrOwnCalls.get(JSON.stringify([stationSerial, "layout"]))?.release();
    await this.#nvrOwnCallHangUpsFinished(stationSerial);
    return await this.#runNvrOwnCall(this.#reserveNvrLayoutCall(stationSerial, request));
  }

  /**
   * The cameras a layout on this NVR can hold, by serial: those it plays
   * natively and can stitch, on a channel of their own. Doorbells sleep on
   * battery and a stitch doesn't wake them, so they are left out.
   */
  #nvrLayoutCameras(station: MegaInventoryDevice): Map<string, MegaInventoryDevice> {
    const children = [...this.#devices.values()].filter(device => device.parentSerial === station.serial && device.serial !== station.serial);
    return new Map(children.filter(device => this.#normalNvrLiveBinding(device, station) && !isDoorbellDevice(device)
      && nvrStitchLenses(device.model, device.deviceType).length > 0 && children.filter(other => other.channel === device.channel).length === 1)
      .map(device => [device.serial, device]));
  }

  /** How many lenses this camera can show in a layout cell on its NVR: 2 for an S4, 1, or 0 when it can't be in one. */
  #nvrLayoutLenses(device: MegaInventoryDevice): number {
    const station = this.#devices.get(device.parentSerial);
    return station && this.nvrLayoutsAdmitted(station.serial) && this.#nvrLayoutCameras(station).has(device.serial)
      ? nvrStitchLenses(device.model, device.deviceType).length : 0;
  }

  /** Check a request's cameras and lenses against this NVR, then place them. */
  #placeNvrLayout(stationSerial: string, request: NvrLayoutRequest): NvrLayoutAnswer | { readonly refusal: NvrLayoutCallRefusal } {
    const station = this.#devices.get(stationSerial);
    if (!station || !this.nvrLayoutsAdmitted(stationSerial)) return { refusal: "unavailable" };
    const allowed = this.#nvrLayoutCameras(station), cameras = new Map<string, MegaInventoryDevice>();
    const cells: { channel: number; sensor: 0 | 1 }[] = [];
    for (const asked of request.cells) {
      const device = allowed.get(asked.camera);
      if (!device) return { refusal: this.#devices.get(asked.camera)?.parentSerial === stationSerial ? "not_stitchable" : "not_on_nvr" };
      const lenses = nvrStitchLenses(device.model, device.deviceType), sensor = asked.lens ?? lenses[0]!;
      if (!lenses.includes(sensor)) return { refusal: "not_stitchable" };
      cameras.set(String(device.channel), device);
      cells.push({ channel: device.channel!, sensor });
    }
    const plan = nvrLayoutPlan(request.layout, cells);
    if ("refusal" in plan) return plan;
    const placed = plan.cells.map(cell => cameras.get(String(cell.channel))!);
    return { plan, cameras: placed.map(device => device.serial),
      key: JSON.stringify([plan.layout, plan.cells.map((cell, index) => [placed[index]!.serial, cell.sensor, this.#nvrBindingKey(placed[index]!)])]) };
  }

  /**
   * Admit one T8N00's layout call within its call budget, or refuse it with the
   * reason logged. Its cells are fixed here: a camera rebound or no longer
   * stitchable afterwards ends the call.
   */
  #reserveNvrLayoutCall(stationSerial: string, request: NvrLayoutRequest): NvrOwnCallEntry {
    const station = this.#devices.get(stationSerial), key = JSON.stringify([stationSerial, "layout"]);
    const answer = this.#placeNvrLayout(stationSerial, request);
    const calls = station ? this.#nvrCallCount(stationSerial) : 0;
    const refusal = this.#nvrOwnCallGatewayRefusal() ?? ("refusal" in answer ? answer.refusal
      : this.#nvrOwnCalls.has(key) ? "view_reserved" : this.#nvrOwnCallStationRefusal(stationSerial, calls));
    if (refusal || !station || "refusal" in answer) {
      const layout = "refusal" in answer ? request.layout : answer.plan.layout;
      try { logger.warn("nvr_layout_call_refused", `reason=${refusal ?? "binding"} layout=${layout} cells=${request.cells.length} calls=${calls} budget=${NVR_CALL_BUDGET}`); } catch {}
      throw new NvrTrialError("admission");
    }
    const { plan, cameras } = answer, devices = cameras.map(serial => this.#devices.get(serial)!), first = devices[0]!;
    return this.#admitNvrOwnCall({ key, device: station, station, view: "layout", event: "nvr_layout_call",
      detail: `layout=${plan.layout} cells=${plan.cells.length}`,
      source: { camera: first.serial, channel: first.channel!, cameraType: first.deviceType!, sensor: plan.source,
        ...typeof plan.source === "object" ? { cells: devices.map(device => ({ camera: device.serial, channel: device.channel!, cameraType: device.deviceType! })) } : {} },
      admitted: () => {
        const now = this.#placeNvrLayout(stationSerial, request);
        return !("refusal" in now) && now.key === answer.key;
      } });
  }

  /** Everything that binds a call to this entry's camera, for a new call or one moved here. */
  #nvrSessionBinding(serial: string, entry: NvrTrialEntry): NvrSwitchTarget {
    const current = (): boolean => {
      const device = this.#devices.get(serial), station = this.#devices.get(entry.station.serial);
      return this.#nvrTrials.get(serial) === entry && entry.generation === this.#startupGeneration
        && (entry.diagnostic || this.#nvrView(entry.device) === entry.sensor) && !this.#recordingClosing && !entry.controller.signal.aborted
        && !!device && !!station && (entry.historyOnly ? this.#nvrHistoryBinding(device, station) : entry.diagnostic ? this.#nvrBinding(device, station) : this.#normalNvrLiveBinding(device, station)) && !inventoryBindingChanged(entry.device, device)
        && station.deviceType === entry.station.deviceType && station.model === entry.station.model && station.adminUserId === entry.station.adminUserId;
    };
    return { camera: serial, channel: entry.device.channel!,
      cameraType: entry.device.deviceType!, sensor: this.#nvrSource(entry),
      liveControls: !entry.diagnostic && this.#nvrLiveAdmitted(entry.device, entry.station),
      panReceiptOnly: this.#nvrProfile(entry.device)?.panReceiptOnly === true,
      audio: nvrLiveAudioAdmitted(entry.device, entry.station,
        this.#normalNvrLiveBinding(entry.device, entry.station), entry),
      signal: entry.controller.signal, current,
      ...(!entry.diagnostic && !entry.stateOnly && entry.station.model === "T8N00" && entry.station.deviceType === 300 ? {
        onEffectiveMode: (observation: NvrEffectiveModeObservation | null): void => {
          if (entry.session) this.#publishNvrMode(entry.station.serial, entry.session, observation, current);
        },
      } : {}),
      ...(!entry.stateOnly ? { onTimings: (timings: import("../stream/nvr-rtc-session.js").NvrTimings): void => {
        const model = safeLogModel(entry.device.model);
        logger.info("nvr_live_timings", `model=${model} offer_ms=${timings.offer ?? "none"} first_local_candidate_ms=${timings.firstLocalCandidate ?? "none"} answer_sent_ms=${timings.answerSent ?? "none"} channel_open_ms=${timings.channelOpen ?? "none"} media_request_ms=${timings.mediaRequest ?? "none"} first_video_ms=${timings.firstVideo ?? "none"}`);
      } } : {}),
      ready: (output, codec, audio) => {
        entry.sourceReported = true;
        this.#events?.streamStarted(serial, output, codec, audio);
      } };
  }

  async #nvrTrialSession(serial: string): Promise<NvrRtcSession> {
    const entry = this.#nvrTrials.get(serial)!;
    if (entry.connecting || entry.session || entry.controller.signal.aborted) throw new NvrTrialError("cancelled");
    entry.connecting = true;
    const binding = this.#nvrSessionBinding(serial, entry);
    let phaseAbort: (() => void) | undefined;
    try {

      // Beside open panes or a multi-view, a view first takes a call parked on this NVR.
      const idle = entry.idleCall;
      if (idle) {
        entry.idleCall = null;
        const parked = await idle.parked;
        if (parked && idle.session.idle && binding.current()) {
          entry.session = idle.session; entry.idleUsed = true;
          entry.takenOver = idle.session.switchCamera(binding);
          void entry.takenOver.catch(() => {});
          return idle.session;
        }
        if (parked && idle.session.idle) await this.#endNvrCall(entry.station, null, idle);
        else if (parked) await this.#hangUpNvrCall(entry.station.serial, idle.session);
        if (!binding.current()) throw new NvrTrialError("cancelled");
      }

      // A hang-up on the background call can end a later live call on this
      // NVR. Finish its cleanup before obtaining credentials for the new call.
      // Inventory refreshes keep the observer retired while this entry exists.
      // A T8N00 also ignores or half-handles a call placed just after a
      // hang-up, so a view takes over a listening observer call instead.
      if (entry.station.model === "T8N00" && entry.station.deviceType === 300) {
        await this.#nvrModeObserver.handOver(session => {
          if (entry.diagnostic || entry.stateOnly || !binding.current() || !session.canTakeOver(entry.station.serial)) return false;
          entry.session = session;
          entry.takenOver = session.switchCamera(binding);

          // A view cancelled before it awaits the picture still closes this call.
          void entry.takenOver.catch(() => {});
          return true;
        });
        if (!binding.current()) throw new NvrTrialError("cancelled");
        if (entry.session) return entry.session;
      }
      const context = await Promise.race([
        this.#client.nvrSignallingContext(entry.station.serial, this.config.experimentalNvrRegion ?? "auto", entry.controller.signal),
        new Promise<never>((_, reject) => { phaseAbort = () => reject(new NvrTrialError("cancelled"));
          entry.controller.signal.addEventListener("abort", phaseAbort, { once: true }); }),
      ]);
      if (!binding.current()) throw new NvrTrialError("cancelled");
      const session = new NvrRtcSession({ ...binding, station: entry.station.serial, historyOnly: entry.historyOnly === true,
        e10RtpTrial: !entry.stateOnly && this.#e10RtcTrialBinding(entry.device, entry.station),
        ...(!entry.diagnostic && !entry.stateOnly && entry.sensor === 0 && entry.device.model === "T8172" && entry.device.deviceType === 89
          && entry.station.model === "T9000" && entry.station.deviceType === 27 ? { s1FirstPictureGrace: true } : {}),
        administrator: entry.station.adminUserId!, context,
        maximumLifetimeMilliseconds: entry.diagnostic ? 75_000
          : entry.stateOnly ? this.config.maxStreamSeconds * 1_000 : null });
      entry.session = session;
      return session;
    } finally { if (phaseAbort) entry.controller.signal.removeEventListener("abort", phaseAbort); }
  }

  /**
   * Start this entry's source on a new call, or on the call of the view it
   * replaces. That view's source ends as the call moves. A failed move closes
   * the call and opens a fresh one, so the new viewer still gets a picture.
   */
  async #startNvrTrial(serial: string, handover: NvrTrialEntry | null = null): Promise<void> {
    const entry = this.#nvrTrials.get(serial)!;
    let moved: Promise<number> | null = null;
    try {
      let session: NvrRtcSession;
      if (handover) {
        session = entry.session = handover.session!;
        handover.session = null;
        moved = session.switchCamera(this.#nvrSessionBinding(serial, entry));
      } else {
        session = await this.#nvrTrialSession(serial);
        moved = entry.takenOver;
      }
      let terminalHandled = false;
      const retire = (): void => {
        if (terminalHandled || entry.retiring) return;
        terminalHandled = true;
        entry.retireStart();
        void entry.release().catch(() => {});
      };
      const failure = (error: unknown): void => {
        if (terminalHandled) return;
        const failure = error instanceof NvrTrialError ? error : new NvrTrialError("video");
        const details = `stage=${failure.stage} reason=${failure.reason} ${nvrTrialCounters(session)}`;
        if (failure.stage === "cancelled" && session.stats.video > 0) {
          logger.info(entry.diagnostic ? "nvr_live_trial_completed" : "nvr_live_stream_completed", `stage=completed ${nvrTrialCounters(session)}`);
        } else logger.warn(entry.diagnostic ? "nvr_live_trial_failed" : "nvr_live_stream_failed", details);
        if (!entry.diagnostic && !entry.stateOnly) retire();
      };
      if (entry.diagnostic || entry.stateOnly) session.output.once("error", failure);
      else {
        session.output.on("error", failure);
        session.output.once("end", retire);
        session.output.once("close", retire);

        // PassThrough finishes even when no reader consumes its readable side.
        session.output.once("finish", retire);
      }
      if (moved) logger.info(handover ? "nvr_live_camera_switched" : entry.idleUsed ? "nvr_live_idle_call_used" : "nvr_live_observer_call_used", `model=${safeLogModel(entry.device.model)} first_video_ms=${await moved}`);
      else await session.start();
      if (!entry.diagnostic && this.#nvrLiveAdmitted(entry.device, entry.station)) {
        void session.initialLiveSettings().then(values => {
          if (this.#nvrTrials.get(serial) === entry && !entry.retiring && !entry.controller.signal.aborted) this.#publishNvrSettings(entry.device, values);
        }).catch(() => {});
      }
    }
    catch (error) {
      const failure = error instanceof NvrTrialError ? error : new NvrTrialError("sign");
      if (moved && failure.stage !== "cancelled" && !entry.controller.signal.aborted) {
        logger.warn(handover ? "nvr_live_switch_failed" : entry.idleUsed ? "nvr_live_idle_call_failed" : "nvr_live_observer_call_failed", `stage=${failure.stage} reason=${failure.reason} ${nvrTrialCounters(entry.session!)}`);
        entry.retireStart();
        await entry.release();
        this.#reserveNvrTrial(serial, new AbortController().signal, false, false);
        return this.#startNvrTrial(serial);
      }
      logger.warn(entry.diagnostic ? "nvr_live_trial_failed" : "nvr_live_stream_failed",
        `stage=${failure.stage} reason=${failure.reason}${failure.httpStatus === undefined ? "" : ` http_status=${failure.httpStatus}`}${entry.session ? " " + nvrTrialCounters(entry.session) : ""}`);
      if (!entry.diagnostic && !entry.stateOnly && entry.sourceReported) entry.retireStart();
      await entry.release(); throw failure;
    }
  }

  /** Read the selected owner's current-day T8417 history under an exclusive T9000 lease. */
  async readNvrSavedEventHistory(serial: string, signal: AbortSignal, paging?: NvrSavedEventPage): Promise<NvrSavedEventHistory> {
    this.#assertRtcPreparationIdle();
    const release = this.#reserveNvrTrial(serial, signal, true, true, null, true);
    const entry = this.#nvrTrials.get(serial)!;
    const { current } = this.#nvrSessionBinding(serial, entry);
    const checkFreshInventory = async (): Promise<void> => {
      if (!current()) throw new NvrTrialError("cancelled");
      const inventory = await this.#client.inventory(entry.controller.signal);
      const devices = parseMegaInventory(inventory);
      const children = devices.filter(device => device.serial === serial);
      const stations = devices.filter(device => device.serial === entry.station.serial);
      const [child] = children, [station] = stations;
      if (!current() || !child || !station || children.length !== 1 || stations.length !== 1
        || inventory.devices.filter(device => device.device_sn === serial).length !== 1
        || inventory.devices.filter(device => device.device_sn === station.serial).length !== 1
        || !this.#nvrHistoryBinding(child, station)
        || inventoryBindingChanged(entry.device, child) || inventoryBindingChanged(entry.station, station)) {
        throw new NvrTrialError("history", "state_binding_changed");
      }
    };
    try {
      await checkFreshInventory();
      const result = await (await this.#nvrTrialSession(serial)).readSavedEventHistory(paging);
      await checkFreshInventory();
      return result;
    } finally { await release(); }
  }

  /** Query selected NVR settings under an exclusive lease, without media or writes. */
  async readNvrStateTrial(serial: string, signal: AbortSignal): Promise<NvrStateSummary> {
    this.#assertRtcPreparationIdle();
    let release: (() => Promise<void>) | undefined;
    try {
      release = this.#reserveNvrTrial(serial, signal, true, true);
      const entry = this.#nvrTrials.get(serial)!;
      const startedAt = Date.now();
      const current = (): void => {
        if (signal.aborted || entry.controller.signal.aborted || this.#nvrTrials.get(serial) !== entry || this.#recordingClosing) {
          throw new NvrTrialError("cancelled");
        }
        const child = this.#devices.get(serial), parent = this.#devices.get(entry.station.serial);
        if (!child || !parent || inventoryBindingChanged(entry.device, child)
          || inventoryBindingChanged(entry.station, parent)) throw new NvrTrialError("state", "state_binding_changed");
        if (Date.now() < startedAt || Date.now() - startedAt > 45_000) throw new NvrTrialError("state", "state_inventory_expired");
      };
      const freshInventory = async (): Promise<MegaInventoryDevice> => {
        current();
        const inventory = await this.#client.inventory(entry.controller.signal);
        current();
        if (inventory.devices.filter(device => device.device_sn === serial).length !== 1
          || inventory.devices.filter(device => device.device_sn === entry.station.serial).length !== 1) {
          throw new NvrTrialError("state", "state_binding_changed");
        }
        const devices = parseMegaInventory(inventory);
        const children = devices.filter(device => device.serial === serial);
        const parents = devices.filter(device => device.serial === entry.station.serial);
        const child = children[0], parent = parents[0];
        if (children.length !== 1 || parents.length !== 1 || !child || !parent || !this.#nvrBinding(child, parent)
          || inventoryBindingChanged(entry.device, child) || inventoryBindingChanged(entry.station, parent)) {
          throw new NvrTrialError("state", "state_binding_changed");
        }
        return parent;
      };
      await freshInventory();
      const result = await (await this.#nvrTrialSession(serial)).readState();
      current();
      const station = await freshInventory();
      current();
      const configured = station.reads.guardMode ?? null;
      return { ...result,
        configuredGuardMode: validGuardMode(configured) ? configured : null,
        configuredGuardModeSource: validGuardMode(configured) ? "inventory" : null,
        inventoryQueriedAt: new Date().toISOString(),
        effectiveGuardMode: entry.station.model === "T8N00" ? null : result.effectiveGuardMode,
        cameraPowerSource: result.cameraPower === null ? null : "query",
      };
    } catch (error) {
      const failure = error instanceof NvrTrialError ? error : new NvrTrialError(signal.aborted ? "cancelled" : "state");
      logger.warn("nvr_state_trial_failed", `stage=${failure.stage} reason=${failure.reason}`);
      throw failure;
    } finally {
      try { await release?.(); }
      catch { throw new NvrTrialError("state"); }
    }
  }

  /** Test one separately admitted NVR camera and retain its lease through recovery. */
  async testNvrCameraPower(serial: string, request: NvrPowerRequest, signal: AbortSignal): Promise<NvrPowerSummary> {
    if (this.#nvrModeObserver.active || !this.#nvrModeObserver.settled) throw new NvrPowerError("busy");
    this.#assertRtcPreparationIdle();
    const device = this.#devices.get(serial), generation = this.#startupGeneration;
    const station = device ? this.#devices.get(device.parentSerial) : undefined;
    const valid = (rows: readonly MegaInventoryDevice[]): boolean => {
      if (!device || !station || device.model !== "T8E00" || device.deviceType !== 301
        || station.model !== "T8N00" || station.deviceType !== 300 || device.parentSerial === serial
        || device.channel === null || !Number.isInteger(device.channel) || device.channel < 0 || device.channel > 254
        || !device.adminUserId || device.adminUserId !== station.adminUserId
        || !/^[A-Za-z0-9_-]{1,255}$/.test(device.adminUserId) || !this.#client.isAuthenticatedUser(device.adminUserId)) return false;
      const children = rows.filter(row => row.serial === serial), parents = rows.filter(row => row.serial === station.serial);
      return children.length === 1 && parents.length === 1
        && rows.filter(row => row.serial !== station.serial && row.parentSerial === station.serial && row.channel === device.channel).length === 1
        && !inventoryBindingChanged(device, children[0]!) && !inventoryBindingChanged(station, parents[0]!);
    };
    if (!this.config.experimentalNvrControls || !this.config.experimentalModelControls || !this.config.experimentalNvrLive
      || !valid([...this.#devices.values()]) || !["on", "off"].includes(request.originalPower) || !["on", "off"].includes(request.target)
      || signal.aborted || this.#recordingClosing) throw new NvrPowerError("admission");
    const peer = station!;
    const now = performance.now();
    for (const [key, until] of this.#nvrPowerCooldowns) if (until <= now) this.#nvrPowerCooldowns.delete(key);
    const controls = [this.#cameraOperations, this.#cameraCapabilityOperations, this.#streamingQualityOperations,
      this.#audioRecordingOperations, this.#motionOperations, this.#nightVisionOperations, this.#guardModeOperations,
      this.#lightOperations, this.#panControlOperations, this.#cameraSirenOperations];
    const related = [...this.#devices.values()].filter(row => row.serial === peer.serial || row.parentSerial === peer.serial);
    if (this.#trialPeers.has(peer.serial) || this.#recordingPeerReserved(serial) || this.#recordingIndexActive
      || this.#stationOperations.has(peer.serial) || this.#nvrPowerEntries.has(peer.serial) || this.#nvrGuardEntries.has(peer.serial)
      || (this.#nvrPowerCooldowns.get(peer.serial) ?? 0) > performance.now()
      || (this.#nvrGuardCooldowns.get(peer.serial) ?? 0) > performance.now() || this.#nvrGuardLatches.has(peer.serial)
      || this.#nvrPowerCooldowns.size + this.#nvrPowerEntries.size >= 100
      || [...this.#nvrTrials.values()].some(row => row.station.serial === peer.serial)
      || related.some(row => this.#ppcsStreams.has(row.serial) || this.#streamStarts.has(row.serial) || controls.some(map => map.has(row.serial)))) {
      throw new NvrPowerError("busy");
    }
    const entry = { controller: new AbortController(), session: null as NvrRtcSession | null };
    const releaseTrialPeer = this.#reserveTrialPeer(peer.serial); this.#nvrPowerEntries.set(peer.serial, entry);
    let invalid = false, recovering = false, attempted = false;
    const current = (): void => {
      if (this.#recordingClosing || entry.controller.signal.aborted) throw new NvrPowerError("shutdown", attempted);
      if (invalid || generation !== this.#startupGeneration || this.#nvrPowerEntries.get(peer.serial) !== entry
        || !valid([...this.#devices.values()])) throw new NvrPowerError("identity", attempted);
    };
    const bounded = async <T>(operation: (signal: AbortSignal) => Promise<T>, phase: AbortSignal, timeoutMilliseconds = 5_000): Promise<T> => {
      const ownedSignal = AbortSignal.any([phase, entry.controller.signal, AbortSignal.timeout(timeoutMilliseconds)]);
      current(); ownedSignal.throwIfAborted();
      let abort!: () => void;
      const cancelled = new Promise<never>((_resolve, reject) => {
        abort = () => reject(new NvrPowerError("inventory", attempted));
        ownedSignal.addEventListener("abort", abort, { once: true });
        if (ownedSignal.aborted) abort();
      });
      try { const value = await Promise.race([operation(ownedSignal), cancelled]); current(); ownedSignal.throwIfAborted(); return value; }
      finally { ownedSignal.removeEventListener("abort", abort); }
    };
    const inventory = async (recovery: boolean, phase: AbortSignal): Promise<void> => {
      current(); phase.throwIfAborted();
      let raw: Awaited<ReturnType<MegaClient["inventory"]>>;
      try {
        raw = await bounded(cancellation => this.#client.inventory(cancellation), phase, 10_000);
      } catch (error) {
        current(); phase.throwIfAborted();
        if (!recovery || invalid || !entry.session) throw error instanceof NvrPowerError ? error : new NvrPowerError("inventory", attempted);

        // Only request failure can use the same-session recovery fallback.
        await bounded(cancellation => entry.session!.validatePowerTrial(cancellation), phase);
        return;
      }
      try {
        if (!Array.isArray(raw.devices) || raw.devices.filter(row => row.device_sn === serial).length !== 1
          || raw.devices.filter(row => row.device_sn === peer.serial).length !== 1
          || raw.devices.filter(row => row.device_sn === serial || row.device_sn === peer.serial).some(row => !isRecord(row.member) || row.member.admin_user_id !== peer.adminUserId)
          || !valid(parseMegaInventory(raw))) {
          throw new NvrPowerError("identity", attempted);
        }
      } catch {
        invalid = true;
        throw new NvrPowerError("identity", attempted);
      }
      current();
    };
    const deadline = setTimeout(() => entry.controller.abort(), 120_000);
    const bindingTimer = setInterval(() => {
      try { current(); } catch { entry.controller.abort(); }
    }, 1_000);
    const transport = {
      prepare: async (phase: AbortSignal): Promise<void> => {
        await inventory(false, phase); current(); phase.throwIfAborted();
        const context = await bounded(cancellation => this.#client.nvrSignallingContext(peer.serial, this.config.experimentalNvrRegion ?? "auto", cancellation), phase);
        current(); phase.throwIfAborted();
        entry.session = new NvrRtcSession({ station: peer.serial, camera: serial, channel: device!.channel!, cameraType: 301,
          administrator: peer.adminUserId!, context, signal: entry.controller.signal, powerTrial: true, maximumLifetimeMilliseconds: 120_000,
          current: () => { try { current(); return true; } catch { return false; } }, ready: () => { throw new NvrPowerError("identity"); } });
        await entry.session.preparePowerTrial(); current(); phase.throwIfAborted();
      },
      validate: async (recovery: boolean, phase: AbortSignal): Promise<void> => {
        recovering = recovery;
        await inventory(recovery, phase); current(); phase.throwIfAborted();
        if (!entry.session) throw new NvrPowerError("identity", attempted);
        await entry.session.validatePowerTrial(phase); current();
      },
      read: async (phase: AbortSignal) => {
        current(); phase.throwIfAborted();
        if (!entry.session) throw new NvrPowerError("identity", attempted);
        const value = await entry.session.readPowerTrial(phase);
        await inventory(recovering, phase); current();
        return value;
      },
      write: async (value: "on" | "off", phase: AbortSignal, dispatched: () => void): Promise<void> => {
        current(); phase.throwIfAborted();
        if (!entry.session) throw new NvrPowerError("identity", attempted);
        await entry.session.writePowerTrial(value, phase, () => { current(); phase.throwIfAborted(); attempted = true; dispatched(); });
      },
      close: async (): Promise<void> => { await entry.session?.close(); },
    };
    try {
      const result = await runNvrPowerTrial(transport, request, signal);
      logger.info("nvr_power_trial_result", `outcome=${result.outcome} restored=true physical_confirmation_required=true`);
      return result;
    } catch (error) {
      const failure = error instanceof NvrPowerError ? error : new NvrPowerError("restore", attempted);
      logger.warn("nvr_power_trial_failed", `stage=${failure.stage} manual_restore_required=${failure.manualRestoreRequired}`);
      throw failure;
    } finally {
      clearTimeout(deadline); clearInterval(bindingTimer); entry.controller.abort();
      if (attempted) this.#nvrPowerCooldowns.set(peer.serial, performance.now() + 60_000);
      if (this.#nvrPowerEntries.get(peer.serial) === entry) {
        this.#nvrPowerEntries.delete(peer.serial); releaseTrialPeer();
      }
    }
  }

  /** Temporarily change one exact T8N00 from Schedule to Home and restore it. */
  async testNvrGuardMode(serial: string, request: NvrGuardRequest, signal: AbortSignal): Promise<NvrGuardSummary> {
    if (this.#nvrModeObserver.active || !this.#nvrModeObserver.settled) throw new NvrGuardError("busy");
    this.#assertRtcPreparationIdle();
    nvrGuardTimeZone(request.timeZone);
    const device = this.#devices.get(serial), generation = this.#startupGeneration;
    const station = device ? this.#devices.get(device.parentSerial) : undefined;
    const valid = (rows: readonly MegaInventoryDevice[]): boolean => {
      if (!device || !station || device.model !== "T8E00" || device.deviceType !== 301
        || station.model !== "T8N00" || station.deviceType !== 300 || device.parentSerial === serial
        || device.channel === null || !Number.isInteger(device.channel) || device.channel < 0 || device.channel > 254
        || !device.adminUserId || device.adminUserId !== station.adminUserId
        || !/^[A-Za-z0-9_-]{1,255}$/.test(device.adminUserId) || !this.#client.isAuthenticatedUser(device.adminUserId)) return false;
      const children = rows.filter(row => row.serial === serial), parents = rows.filter(row => row.serial === station.serial);
      return children.length === 1 && parents.length === 1
        && rows.filter(row => row.serial !== station.serial && row.parentSerial === station.serial && row.channel === device.channel).length === 1
        && !inventoryBindingChanged(device, children[0]!) && !inventoryBindingChanged(station, parents[0]!);
    };
    const state = (raw: unknown): NvrGuardState | null => {
      if (!isRecord(raw) || !Array.isArray(raw.devices)) return null;
      const matches = raw.devices.filter((row: unknown) => isRecord(row) && row.device_sn === station?.serial);
      if (matches.length !== 1 || !isRecord(matches[0]) || !Array.isArray(matches[0].params)) return null;
      const parameter = (type: number): unknown => {
        const rows = matches[0]!.params.filter((row: unknown) => isRecord(row) && integer(row.param_type) === type);
        if (rows.length !== 1) throw new NvrGuardError("inventory");
        return rows[0]!.param_value;
      };
      const configured = integer(parameter(1224));
      const schedule = parameter(1254);
      return { mode: configured !== null && [0, 1, 2, 3, 4, 5, 47, 63].includes(configured) ? configured : null,
        schedule: typeof schedule === "string" && schedule.length > 0 && schedule.length <= 65_536 ? schedule : null };
    };
    if (!this.config.experimentalNvrControls || !this.config.experimentalModelControls || !this.config.experimentalNvrLive
      || !valid([...this.#devices.values()]) || request.target !== "home" || signal.aborted || this.#recordingClosing) {
      throw new NvrGuardError("admission");
    }
    const peer = station!;
    const now = performance.now();
    for (const [key, until] of this.#nvrGuardCooldowns) if (until <= now) this.#nvrGuardCooldowns.delete(key);
    const controls = [this.#cameraOperations, this.#cameraCapabilityOperations, this.#streamingQualityOperations,
      this.#audioRecordingOperations, this.#motionOperations, this.#nightVisionOperations, this.#guardModeOperations,
      this.#lightOperations, this.#panControlOperations, this.#cameraSirenOperations];
    const related = [...this.#devices.values()].filter(row => row.serial === peer.serial || row.parentSerial === peer.serial);
    if (this.#trialPeers.has(peer.serial) || this.#recordingPeerReserved(serial) || this.#recordingIndexActive
      || this.#stationOperations.has(peer.serial) || this.#nvrPowerEntries.has(peer.serial) || this.#nvrGuardEntries.has(peer.serial)
      || (this.#nvrPowerCooldowns.get(peer.serial) ?? 0) > performance.now()
      || (this.#nvrGuardCooldowns.get(peer.serial) ?? 0) > performance.now() || this.#nvrGuardLatches.has(peer.serial)
      || this.#nvrGuardCooldowns.size + this.#nvrGuardEntries.size + this.#nvrGuardLatches.size >= 100
      || [...this.#nvrTrials.values()].some(row => row.station.serial === peer.serial)
      || related.some(row => this.#ppcsStreams.has(row.serial) || this.#streamStarts.has(row.serial)
        || controls.some(map => map.has(row.serial)))) throw new NvrGuardError("busy");
    const entry = { controller: new AbortController(), session: null as NvrRtcSession | null, attempted: false, warned: false };
    const releaseTrialPeer = this.#reserveTrialPeer(peer.serial); this.#nvrGuardEntries.set(peer.serial, entry);
    let invalid = false, recovering = false, attempted = false;
    const current = (): void => {
      if (this.#recordingClosing || entry.controller.signal.aborted) throw new NvrGuardError("shutdown", attempted);
      if (invalid || generation !== this.#startupGeneration || this.#nvrGuardEntries.get(peer.serial) !== entry
        || !attempted && !valid([...this.#devices.values()])) throw new NvrGuardError("identity", attempted);
    };
    const bounded = async <T>(operation: (owned: AbortSignal) => Promise<T>, phase: AbortSignal): Promise<T> => {
      const ownedSignal = AbortSignal.any([phase, entry.controller.signal, AbortSignal.timeout(5_000)]);
      current(); ownedSignal.throwIfAborted();
      let abort!: () => void;
      const cancelled = new Promise<never>((_resolve, reject) => {
        abort = () => reject(new NvrGuardError("inventory", attempted));
        ownedSignal.addEventListener("abort", abort, { once: true });
        if (ownedSignal.aborted) abort();
      });
      try { const value = await Promise.race([operation(ownedSignal), cancelled]); current(); ownedSignal.throwIfAborted(); return value; }
      finally { ownedSignal.removeEventListener("abort", abort); }
    };
    let reads = 0, nextRead = 0, backoff = 2_000;
    const inventory = async (recovery: boolean, phase: AbortSignal): Promise<NvrGuardState> => {
      if (++reads > 60) throw new NvrGuardError("inventory", attempted);
      if (performance.now() < nextRead) await guardDelay(nextRead - performance.now(), phase);
      nextRead = performance.now() + backoff;
      current(); phase.throwIfAborted();
      let raw: Awaited<ReturnType<MegaClient["inventory"]>>;
      try { raw = await bounded(cancellation => this.#client.inventory(cancellation), phase); }
      catch (error) {
        backoff = Math.min(8_000, backoff * 2);
        current(); phase.throwIfAborted();
        if (!recovery || invalid || !entry.session) throw error instanceof NvrGuardError
          ? error : new NvrGuardError("inventory", attempted);
        await bounded(cancellation => entry.session!.validateGuardTrial(cancellation), phase);
        throw new NvrGuardError("inventory", attempted);
      }
      if (!this.#client.isAuthenticatedUser(peer.adminUserId!)) {
        if (this.#client.isAuthenticated) { invalid = true; throw new NvrGuardError("identity", attempted); }
        throw new NvrGuardError("inventory", attempted);
      }
      try {
        if (!Array.isArray(raw.devices) || raw.devices.filter(row => row.device_sn === serial).length !== 1
          || raw.devices.filter(row => row.device_sn === peer.serial).length !== 1
          || raw.devices.filter(row => row.device_sn === serial || row.device_sn === peer.serial).some(row => !isRecord(row.member) || row.member.admin_user_id !== peer.adminUserId)
          || !valid(parseMegaInventory(raw))) {
          throw new NvrGuardError("identity", attempted);
        }
      } catch { invalid = true; throw new NvrGuardError("identity", attempted); }
      backoff = 2_000;
      const projected = state(raw);
      if (!projected) throw new NvrGuardError("inventory", attempted);
      current(); return projected;
    };
    const deadline = setTimeout(() => entry.controller.abort(), 180_000);
    const bindingTimer = setInterval(() => { try { current(); } catch { entry.controller.abort(); } }, 1_000);
    const transport = {
      prepare: async (phase: AbortSignal): Promise<void> => {
        await inventory(false, phase); current(); phase.throwIfAborted();
        const context = await bounded(cancellation => this.#client.nvrSignallingContext(peer.serial,
          this.config.experimentalNvrRegion ?? "auto", cancellation), phase);
        current(); phase.throwIfAborted();
        entry.session = new NvrRtcSession({ station: peer.serial, camera: serial, channel: device!.channel!, cameraType: 301,
          administrator: peer.adminUserId!, userName: peer.userName ?? "", context, signal: entry.controller.signal,
          guardTrial: true, maximumLifetimeMilliseconds: 175_000,
          current: () => { try { current(); return true; } catch { return false; } },
          ready: () => { throw new NvrGuardError("identity"); } });
        await entry.session.prepareGuardTrial(); current(); phase.throwIfAborted();
      },
      validate: async (recovery: boolean, phase: AbortSignal): Promise<void> => {
        recovering = recovery;
        if (!recovery) await inventory(false, phase);
        current(); phase.throwIfAborted();
        const currentChild = this.#devices.get(serial), currentParent = this.#devices.get(peer.serial);
        if (!currentChild || !currentParent || inventoryBindingChanged(device!, currentChild)
          || inventoryBindingChanged(peer, currentParent)) { invalid = true; throw new NvrGuardError("identity", attempted); }
        if (!this.#client.isAuthenticatedUser(peer.adminUserId!)) {
          if (this.#client.isAuthenticated) { invalid = true; throw new NvrGuardError("identity", attempted); }
          throw new NvrGuardError("inventory", attempted);
        }
        if (!entry.session) throw new NvrGuardError("identity", attempted);
        await entry.session.validateGuardTrial(phase, recovery); current();
      },
      read: async (phase: AbortSignal): Promise<NvrGuardState> => inventory(recovering, phase),
      write: async (mode: 1 | 2, phase: AbortSignal, dispatched: () => void): Promise<void> => {
        current(); phase.throwIfAborted();
        if (!entry.session) throw new NvrGuardError("identity", attempted);
        await entry.session.writeGuardTrial(mode, phase, () => {
          current(); phase.throwIfAborted();
          const child = this.#devices.get(serial), parent = this.#devices.get(peer.serial);
          if (!child || !parent || inventoryBindingChanged(device!, child) || inventoryBindingChanged(peer, parent)) {
            invalid = true; throw new NvrGuardError("identity", attempted);
          }
          if (!this.#client.isAuthenticatedUser(peer.adminUserId!)) throw new NvrGuardError("inventory", attempted);
          attempted = true; entry.attempted = true; dispatched();
        });
      },
      effective: async (mode: NvrGuardEffective, phase: AbortSignal): Promise<void> => {
        current(); phase.throwIfAborted();
        if (!entry.session) throw new NvrGuardError("identity", attempted);
        await entry.session.confirmGuardEffectiveTrial(mode, phase); current();
      },
      close: async (): Promise<void> => { await entry.session?.close(); },
    };
    try {
      const result = await runNvrGuardTrial(transport, request, signal);
      logger.info("nvr_guard_trial_result", "outcome=" + result.outcome
        + " restored=true schedule_unchanged=true physical_confirmation_required=true");
      return result;
    } catch (error) {
      const failure = error instanceof NvrGuardError ? error : new NvrGuardError("restore", attempted);
      if (attempted && failure.manualRestoreRequired) this.#nvrGuardLatches.add(peer.serial);
      if (!entry.warned) logger.warn("nvr_guard_trial_failed", `stage=${failure.stage} manual_restore_required=${failure.manualRestoreRequired}`);
      throw failure;
    } finally {
      clearTimeout(deadline); clearInterval(bindingTimer); entry.controller.abort();
      if (attempted) this.#nvrGuardCooldowns.set(peer.serial, performance.now() + 60_000);
      if (this.#nvrGuardEntries.get(peer.serial) === entry) {
        this.#nvrGuardEntries.delete(peer.serial); releaseTrialPeer();
      }
    }
  }

  /**
   * Share an in-flight media start and wait for existing pan/preset ownership.
   * Stop cancels that wait without waking a peer after the control has retired.
   * Control waits and lookup retries retain their existing bounded deadlines.
   */
  async startStream(serial: string, takeOver = false): Promise<void> {
    this.#assertRtcPreparationIdle();
    const nvrStartingDevice = this.#devices.get(serial);
    if (nvrStartingDevice && this.#nvrLiveJobs.has(nvrStartingDevice.parentSerial)) throw new NvrLiveControlError("busy");
    if (this.#doorbellTrials.has(serial)) return this.#startDoorbellRtcTrial(serial);
    const nvrTrial = this.#nvrTrials.get(serial);
    if (nvrTrial?.stateOnly) throw new NvrTrialError("admission");
    if (nvrTrial?.diagnostic && nvrTrial.retiring) throw new NvrTrialError("cancelled");
    if (nvrTrial && !nvrTrial.retiring) return this.#startNvrTrial(serial);
    const pending = this.#streamStarts.get(serial);
    if (pending && !pending.cancelled) return pending.promise;
    const cancellation = new AbortController();
    let cancelled = false;
    const ticket = {
      promise: Promise.resolve(),
      get cancelled(): boolean { return cancelled; },
      set cancelled(value: boolean) {
        cancelled = value;
        if (value) cancellation.abort();
      },
    };
    const generation = this.#startupGeneration;
    const current = (): void => {
      if (ticket.cancelled || this.#streamStarts.get(serial) !== ticket
        || this.#recordingClosing || generation !== this.#startupGeneration) {
        throw new Error("Camera stream start cancelled");
      }
    };
    ticket.promise = Promise.resolve().then(async () => {
      current();
      if (this.#panControlOperations.has(serial)) {
        try {
          await withCameraControlDeadline(async scope => {
            let reservation: Promise<void> | undefined;
            while ((reservation = this.#panControlOperations.get(serial))) {
              current();
              await scope.wait(() => reservation!.catch(() => undefined));
              current();
            }
          }, cancellation.signal);
        } catch {
          current();
          throw new Error("Camera stream start timed out waiting for preset or pan control");
        }
      }
      const doorbell = this.#devices.get(serial);
      if (this.#doorbellRtcBinding(doorbell)) {
        this.#reserveDoorbellRtc(serial, cancellation.signal, false);
        return this.#startDoorbellRtcTrial(serial);
      }
      const stationReservation = (): Promise<HomeBaseState> | undefined => {
        const device = this.#devices.get(serial);
        const route = device ? ppcsStreamRoute(device, this.#devices) : null;
        return route?.homeBaseAttached ? this.#stationOperations.get(route.peer.serial) : undefined;
      };
      if (stationReservation()) {
        try {
          await withCameraControlDeadline(async scope => {
            let reservation: Promise<HomeBaseState> | undefined;
            while ((reservation = stationReservation())) {
              current();
              await scope.wait(() => reservation!.catch(() => undefined));
              current();
            }
          }, cancellation.signal);
        } catch {
          current();
          throw new Error("Camera stream start timed out waiting for HomeBase state refresh");
        }
      }
      if (this.#homeBaseMotionReservation(serial)) {
        try {
          await withCameraControlDeadline(async scope => {
            let reservation: Promise<void> | undefined;
            while ((reservation = this.#homeBaseMotionReservation(serial))) {
              current();
              await scope.wait(() => reservation!.catch(() => undefined));
              current();
            }
          }, cancellation.signal);
        } catch {
          current();
          throw new Error("Camera stream start timed out waiting for motion control");
        }
      }
      current();
      if (nvrTrial?.retiring) {
        await nvrTrial.release().catch(() => {});
        current();
        if (this.#nvrTrials.has(serial)) throw new NvrTrialError("admission");
      }
      const nvrDevice = this.#devices.get(serial);
      const nvrStation = nvrDevice ? this.#devices.get(nvrDevice.parentSerial) : undefined;
      if (nvrStation && this.#nvrControlReserved(nvrStation.serial)) throw new NvrTrialError("admission");
      if (nvrDevice && this.#normalNvrLiveBinding(nvrDevice, nvrStation)) {
        const currentView = (): void => {
          current();
          if (this.#nvrMediaChecks?.retiring?.(serial)) throw new NvrTrialError("cancelled");
        };
        currentView();
        const handover = await this.#nvrCallOnceSettled(nvrDevice, nvrStation!, currentView, cancellation.signal, takeOver);
        currentView();
        if (takeOver && !handover) {
          await this.#retireS1CallForView(nvrDevice, nvrStation!);
          currentView();
        }
        this.#reserveNvrTrial(serial, new AbortController().signal, false, false, handover);
        return this.#startNvrTrial(serial, handover);
      }
      for (let attempt = 0; ; attempt++) {
        current();
        try { await this.#startStreamOnce(serial, current, cancellation.signal); return; }
        catch (error) {
          current();
          const device = this.#devices.get(serial);
          const route = device ? ppcsStreamRoute(device, this.#devices) : null;
          if (!(error instanceof PpcsLookupTimeoutError) || attempt >= 3 || !route || route.homeBaseAttached
            || device?.model !== "T8170" || device.deviceType !== 48) throw error;
        }
      }
    });
    this.#streamStarts.set(serial, ticket);
    try { await ticket.promise; }
    finally { if (this.#streamStarts.get(serial) === ticket) this.#streamStarts.delete(serial); }
  }

  /** Keep HA live trials behind opt-in and exact approved camera/station model-type pairs. */
  #normalNvrLiveBinding(device: MegaInventoryDevice, station: MegaInventoryDevice | undefined): boolean {
    if (!this.config.normalNvrLive || !this.#nvrBinding(device, station) || !station) return false;
    if (this.#e10RtcTrialBinding(device, station)) return true;
    return station.model === "T8N00" && station.deviceType === 300
      && (device.model === "T8E00" && device.deviceType === 301 || device.model === "T8P10" && device.deviceType === 303
        || device.model === "T8416" && device.deviceType === 104 || device.model === "T8214" && device.deviceType === 94)
      || station.model === "T9000" && station.deviceType === 27 && (
        device.model === "T8E00" && device.deviceType === 301
        || (device.model === "T8140-Z" || device.model === "T8140") && device.deviceType === 14
        || device.model === "T8113-V" && device.deviceType === 8
        || device.model === "T8172" && device.deviceType === 89
        || device.model === "T8215" && device.deviceType === 97
        || device.model === "T8214" && device.deviceType === 94
        || device.model === "T8210" && device.deviceType === 7
        || device.model === "T8162" && device.deviceType === 26);
  }

  /**
   * Install media checks and guarded retirement owned by the media manager.
   * The provider awaits retirement before a fresh S1 call. Recording and viewer
   * eligibility remain the manager's decision rather than provider policy.
   * The optional retiring check reports existing cleanup only and never grants takeover.
   */
  setNvrLiveMediaChecks(checks: { viewer: (serial: string) => boolean; active: (serial: string) => boolean; recording: (serial: string) => boolean; yieldable: (serial: string) => boolean; settling: (serial: string) => boolean; retiring?: (serial: string) => boolean; retireYieldable?: (serial: string, onlyIfUnused?: boolean) => Promise<boolean> }): void {
    this.#nvrMediaChecks = checks;
  }

  #nvrBindingKey(device: MegaInventoryDevice): string {
    const station = this.#devices.get(device.parentSerial);
    return JSON.stringify([device.model, device.deviceType, device.parentSerial, device.channel, device.adminUserId,
      station?.model, station?.deviceType, station?.adminUserId, this.#startupGeneration]);
  }

  #nvrView(device: MegaInventoryDevice): number {
    const preference = this.#nvrViews.get(device.serial);
    if (preference?.binding === this.#nvrBindingKey(device)) return preference.value;
    this.#nvrViews.delete(device.serial);
    const profile = this.#nvrProfile(device);

    // Both is the default only where Camera view is offered. Video without
    // the view choice keeps the movable lens it has always shown.
    if (profile?.stackedView !== null && profile?.stackedView !== undefined && profile.movementView !== null
      && !this.#nvrLiveAdmitted(device, this.#devices.get(device.parentSerial))) return profile.movementView;
    return profile?.defaultView ?? nvrTrialSensor(device.model, device.deviceType) ?? 0;
  }

  /** The lens a session asks for: the trial's own lens, the selected single view, or both lenses stacked. */
  #nvrSource(entry: { device: MegaInventoryDevice; diagnostic: boolean; sensor: number }): NvrSource {
    if (!entry.diagnostic && entry.sensor === this.#nvrProfile(entry.device)?.stackedView) return "both";
    if (entry.sensor !== 0 && entry.sensor !== 1) throw new NvrTrialError("framing");
    return entry.sensor;
  }

  #nvrLiveAdmitted(device: MegaInventoryDevice, station: MegaInventoryDevice | undefined): boolean {
    return !this.#recordingClosing && !!this.config.normalNvrLive && !!this.config.experimentalNvrLive && !!this.config.experimentalModelControls && !!this.config.experimentalNvrControls
      && !!this.config.apiAuthenticationConfigured && !!this.#nvrProfile(device)
      && device.category === "eufy_security" && !!station && station.category === "eufy_security"
      && (station.model === "T8N00" && station.deviceType === 300
        || station.model === "T9000" && station.deviceType === 27 && device.model === "T8E00" && device.deviceType === 301)
      && !!station.adminUserId
      && /^[A-Za-z0-9_-]{1,255}$/.test(station.adminUserId) && this.#client.isAuthenticatedUser(station.adminUserId) && device.adminUserId === station.adminUserId
      && this.#nvrExplicitOwners.get(device.serial) === station.adminUserId && this.#nvrExplicitOwners.get(station.serial) === station.adminUserId
      && Number.isInteger(device.channel) && device.channel !== null && device.channel >= 0 && device.channel <= 254
      && [...this.#devices.values()].filter(row => row.parentSerial === station.serial && row.serial !== station.serial && row.channel === device.channel).length === 1;
  }

  /** Select controls for the bound station without giving S1 the NVR settings profile. */
  #nvrProfile(device: MegaInventoryDevice): ReturnType<typeof nvrLiveProfile> {
    const station = this.#devices.get(device.parentSerial);
    return nvrLiveProfile(device.model, device.deviceType, station?.model, station?.deviceType);
  }

  /** Admit a geometry-checked E340 crop on its existing ready HB3 video route. */
  mainLensViewAdmitted(serial: string): boolean {
    const device = this.#devices.get(serial), station = device && this.#devices.get(device.parentSerial);
    return !!device && device.model === "T8214" && device.deviceType === 94
      && station?.model === "T8030" && station.deviceType === 18
      && Boolean(device.adminUserId) && device.adminUserId === station.adminUserId
      && isPpcsStreamSupported(device, this.#devices, new Set(this.#dskKeys.keys()));
  }

  /** Admit derived panes only on the existing owned T8E00/T8N00 Both source. */
  nvrSharedLensViewsAdmitted(serial: string): boolean {
    const device = this.#devices.get(serial), station = device && this.#devices.get(device.parentSerial);
    return !!device && device.model === "T8E00" && device.deviceType === 301
      && station?.model === "T8N00" && station.deviceType === 300
      && this.#nvrLiveAdmitted(device, station) && this.#nvrView(device) === 2;
  }

  /** Query current provider admission only. Optional quality validates the closed profile. */
  nvrLiveSettingAdmitted(serial: string, quality?: number): boolean {
    const device = this.#devices.get(serial);
    if (!device || !this.#nvrLiveAdmitted(device, this.#devices.get(device.parentSerial))) return false;
    return quality === undefined || this.#nvrProfile(device)!.quality.some(mode => mode.value === quality);
  }

  #clearNvrSettings(serial: string): void {
    const cached = this.#nvrSettings.get(serial); if (cached?.timer) clearTimeout(cached.timer);
    this.#nvrSettings.delete(serial); this.#nvrViews.delete(serial); this.#nvrMultiViewLenses.delete(serial);
  }

  #nvrObserveOwners(raw: Awaited<ReturnType<MegaClient["inventory"]>>): void {
    this.#nvrExplicitOwners.clear();
    for (const row of raw.devices) {
      if (raw.devices.filter(other => other.device_sn === row.device_sn).length !== 1 || !isRecord(row.member)
        || typeof row.member.admin_user_id !== "string" || typeof row.device_sn !== "string") continue;
      this.#nvrExplicitOwners.set(row.device_sn, row.member.admin_user_id);
    }
  }

  #nvrCachedSettings(device: MegaInventoryDevice): NvrLiveSettings {
    if (!this.#nvrLiveAdmitted(device, this.#devices.get(device.parentSerial))) {
      this.#clearNvrSettings(device.serial); return { night: null, quality: null, tracking: null };
    }
    const value = this.#nvrSettings.get(device.serial), now = Date.now();
    if (value && value.binding === this.#nvrBindingKey(device)) return {
      night: now >= value.nightAt && now - value.nightAt < 1800000 ? value.values.night : null,
      quality: now >= value.qualityAt && now - value.qualityAt < 1800000 ? value.values.quality : null,
      tracking: now >= value.trackingAt && now - value.trackingAt < 1800000 ? value.values.tracking : null,
    };
    if (value) this.#clearNvrSettings(device.serial);
    return { night: null, quality: null, tracking: null };
  }

  #publishNvrSettings(device: MegaInventoryDevice, values: NvrLiveSettings, field?: "night" | "quality" | "tracking" | "expiry"): void {
    const profile = this.#nvrProfile(device), stored = this.#devices.get(device.serial);
    if (!stored || inventoryBindingChanged(device, stored) || !profile || !this.#nvrLiveAdmitted(stored, this.#devices.get(stored.parentSerial))) {
      this.#clearNvrSettings(device.serial); return;
    }
    const previous = this.#nvrSettings.get(device.serial); if (previous?.timer) clearTimeout(previous.timer);
    const bound = this.#nvrBindingKey(device), now = Date.now();

    // A single-field publish keeps the other fields' observation times.
    const kept = (name: "night" | "quality" | "tracking"): boolean => field !== undefined && field !== name && previous?.binding === bound;
    const nightAt = kept("night") ? previous!.nightAt : now, qualityAt = kept("quality") ? previous!.qualityAt : now;
    const trackingAt = kept("tracking") ? previous!.trackingAt : now;
    const filtered = {
      night: profile.night.some(mode => mode.value === values.night) && now >= nightAt && now - nightAt < 1800000 ? values.night : null,
      quality: profile.quality.some(mode => mode.value === values.quality) && now >= qualityAt && now - qualityAt < 1800000 ? values.quality : null,
      tracking: profile.aiTracking && values.tracking !== null && now >= trackingAt && now - trackingAt < 1800000 ? values.tracking : null,
    };
    const expiries = [filtered.night === null ? Infinity : nightAt + 1800000, filtered.quality === null ? Infinity : qualityAt + 1800000,
      filtered.tracking === null ? Infinity : trackingAt + 1800000];
    const nextExpiry = Math.min(...expiries);
    const timer = Number.isFinite(nextExpiry) ? setTimeout(() => {
      if (this.#nvrSettings.get(device.serial)?.timer !== timer) return;
      const current = this.#devices.get(device.serial);
      if (current) this.#publishNvrSettings(current, this.#nvrCachedSettings(current), "expiry");
    }, Math.max(1, nextExpiry - now)) : null; timer?.unref();
    this.#nvrSettings.set(device.serial, { binding: bound, nightAt, qualityAt, trackingAt, timer, values: filtered });
    const identity = this.#nvrTrialIdentity(device); if (identity) this.#events?.camera(identity);
  }

  /** Change the next normal source only while the entire camera is idle. */
  async setNvrView(serial: string, view: number): Promise<CameraIdentity> {
    this.#assertRtcPreparationIdle();
    const device = this.#devices.get(serial), station = device && this.#devices.get(device.parentSerial);
    if (!device || !this.#nvrLiveAdmitted(device, station)) throw new NvrLiveControlError("disabled");
    if (![0, 1, 2].includes(view) || view >= (this.#nvrProfile(device)?.views.length ?? 0)) throw new NvrLiveControlError("unavailable");
    if (!this.#nvrMediaChecks || this.#nvrMediaChecks.active(serial) || this.#nvrTrials.has(serial) || this.#streamStarts.has(serial)
      || [...this.#nvrOwnCalls.values()].some(entry => entry.device.serial === serial)
      || this.#nvrLiveJobs.has(device.parentSerial) || this.#recordingPeerReserved(serial) || this.#nvrControlReserved(device.parentSerial)) throw new NvrLiveControlError("busy");
    this.#nvrViews.set(serial, { binding: this.#nvrBindingKey(device), value: view });
    this.#publishNvrSettings(device, { night: null, quality: null, tracking: null });
    return this.#nvrTrialIdentity(device)!;
  }

  /** Submit one click or absolute optical step. A receipt never confirms physical movement. */
  async performNvrLiveControl(serial: string, request: NvrLiveControl, signal = AbortSignal.timeout(90000)): Promise<NvrLiveControlResult> {
    this.#assertRtcPreparationIdle();
    await this.#runNvrLiveControl(serial, request, signal);
    return { outcome: "request_accepted", physicalConfirmationRequired: true };
  }

  async #runNvrLiveControl(serial: string, request: NvrLiveControl | { kind: "night"; value: number } | { kind: "quality"; value: number } | { kind: "tracking"; value: 0 | 1 },
    external?: AbortSignal): Promise<CameraIdentity> {
    const device = this.#devices.get(serial), station = device && this.#devices.get(device.parentSerial);
    if (!device || !station || !this.#nvrLiveAdmitted(device, station)) throw new NvrLiveControlError("disabled");
    const profile = this.#nvrProfile(device)!;
    const movement = request.kind === "pan" || request.kind === "zoom";
    const entry = this.#nvrTrials.get(serial), binding = this.#nvrBindingKey(device), view = this.#nvrView(device);
    const signal = AbortSignal.any([external ?? new AbortController().signal, entry?.controller.signal ?? AbortSignal.abort(), AbortSignal.timeout(90000)]);
    const current = (): void => {
      const child = this.#devices.get(serial), parent = this.#devices.get(station.serial);
      if (signal.aborted || this.#recordingClosing || !child || !parent || this.#nvrBindingKey(child) !== binding
        || !this.#nvrLiveAdmitted(child, parent) || this.#nvrView(child) !== view || this.#nvrTrials.get(serial) !== entry || entry?.generation !== this.#startupGeneration || entry?.sensor !== view || entry?.controller.signal.aborted) throw new NvrLiveControlError("unavailable");
      if (!entry || entry.diagnostic || entry.stateOnly || !entry.session || !this.#nvrMediaChecks
        || [...this.#devices.values()].some(row => row.parentSerial === station.serial && this.#nvrMediaChecks!.recording(row.serial)) || movement && !this.#nvrMediaChecks.viewer(serial)
        || this.#nvrControlReserved(station.serial) || this.#recordingIndexActive || this.#recordingReservations.size) throw new NvrLiveControlError("busy");
    };
    current();
    if (this.#nvrLiveJobs.has(station.serial)) throw new NvrLiveControlError("busy");
    if (movement && profile.movementView !== null && view !== profile.movementView && view !== profile.stackedView || request.kind === "zoom" && (!profile.opticalZoom || ![1, 2, 3].includes(request.level))
      || request.kind === "night" && !profile.night.some(mode => mode.value === request.value)
      || request.kind === "quality" && !profile.quality.some(mode => mode.value === request.value)
      || request.kind === "tracking" && !profile.aiTracking) throw new NvrLiveControlError("unavailable");
    const last = this.#nvrLiveIntervals.get(station.serial);
    if (last !== undefined && performance.now() - last < 1000) throw new NvrLiveControlError("rate_limited");
    this.#nvrLiveJobs.add(station.serial); this.#nvrLiveIntervals.set(station.serial, performance.now());
    let dispatched = false;
    try {
      const raw = await this.#client.inventory(signal); current();
      const rows = parseMegaInventory(raw);
      if ([device, station].some(expected => {
        const originals = raw.devices.filter(row => row.device_sn === expected.serial);
        const parsed = rows.filter(row => row.serial === expected.serial);
        return originals.length !== 1 || !isRecord(originals[0]?.member) || originals[0].member.admin_user_id !== station.adminUserId
          || parsed.length !== 1 || inventoryBindingChanged(expected, parsed[0]!);
      }) || rows.filter(row => row.parentSerial === station.serial && row.serial !== station.serial && row.channel === device.channel).length !== 1) throw new NvrLiveControlError("unavailable");
      const session = entry!.session!;
      await session.prepareLiveControl(movement); current();
      if (request.kind === "night" || request.kind === "quality" || request.kind === "tracking") {
        const field = request.kind;
        try {
          const initial = await session.readLiveSettings(signal);
          if (initial[field] === null) throw new NvrLiveControlError("unavailable");
        } catch {
          this.#publishNvrSettings(device, { ...this.#nvrCachedSettings(device), [field]: null }, field);
          throw new NvrLiveControlError("unavailable");
        }
      }
      const before = (): void => { current(); dispatched = true; };
      if (request.kind === "quality" || request.kind === "night" || request.kind === "tracking") {
        const field = request.kind;
        this.#publishNvrSettings(device, { ...this.#nvrCachedSettings(device), [field]: null }, field);
        if (request.kind === "quality") {
          await session.writeLiveControl({ ...request, sensor: 0 }, signal, before);
          await session.writeLiveControl({ ...request, sensor: 1 }, signal, before);
        } else await session.writeLiveControl(request, signal, before);
        const until = performance.now() + Math.min(10000, Math.max(0, session.remainingLifetimeMilliseconds - 2000));
        while (performance.now() < until) {
          current(); const remaining = Math.floor(until - performance.now());
          if (remaining < 1) break;
          const value = await session.readLiveSettings(signal, Math.min(5000, remaining)); current();
          if (value[field] === request.value) {
            this.#publishNvrSettings(device, { ...this.#nvrCachedSettings(device), [field]: request.value }, field);
            return this.#nvrTrialIdentity(device)!;
          }
          await cancellableDelay(Math.min(1000, Math.max(1, until - performance.now())), undefined, { signal });
        }
        throw new NvrLiveControlError("outcome_unknown", "dispatch");
      }
      await session.writeLiveControl(request, signal, before);
      logger.info("nvr_live_control_completed", `stage=request_accepted pan_data=${session.controlStats.panData} pan_receipts=${session.controlStats.panReceipts} pan_ack_without_data=${session.controlStats.panAcknowledgedWithoutData}`);
      return this.#nvrTrialIdentity(device)!;
    } catch (error) {
      logger.warn("nvr_live_control_failed", `stage=${error instanceof NvrLiveControlError ? error.stage : "request"} pan_data=${entry?.session?.controlStats.panData ?? 0} pan_ack_without_data=${entry?.session?.controlStats.panAcknowledgedWithoutData ?? 0} pan_timeouts=${entry?.session?.controlStats.panTimeouts ?? 0}`);
      if (!this.nvrLiveSettingAdmitted(serial)) this.#clearNvrSettings(serial);
      if (dispatched) throw new NvrLiveControlError("outcome_unknown", "dispatch");
      throw error instanceof NvrLiveControlError ? error : new NvrLiveControlError("unavailable");
    } finally { this.#nvrLiveJobs.delete(station.serial); }
  }

  async #refreshNvrLiveCapabilities(serial: string): Promise<CameraIdentity> {
    const device = this.#devices.get(serial), station = device && this.#devices.get(device.parentSerial);
    if (!device || !station || !this.#nvrLiveAdmitted(device, station)) throw new NvrLiveControlError("disabled");
    if (this.#nvrLiveJobs.has(station.serial) || this.#streamStarts.has(serial) || this.#nvrControlReserved(station.serial)
      || this.#nvrMediaChecks?.recording(serial)) throw new NvrLiveControlError("busy");
    const last = this.#nvrReadIntervals.get(station.serial);
    if (last !== undefined && performance.now() - last < 10000) throw new NvrLiveControlError("rate_limited");
    this.#nvrReadIntervals.set(station.serial, performance.now()); this.#nvrLiveJobs.add(station.serial);
    let release: (() => Promise<void>) | undefined;
    try {
      let entry = this.#nvrTrials.get(serial);
      if (entry && (entry.generation !== this.#startupGeneration || entry.diagnostic || entry.stateOnly || !entry.session)) throw new NvrLiveControlError("busy");
      if (!entry) { release = this.#reserveNvrTrial(serial, AbortSignal.timeout(30000), true, false); entry = this.#nvrTrials.get(serial)!; }
      const session = entry.session ?? await this.#nvrTrialSession(serial);
      let values: NvrLiveSettings;
      try { await session.initialLiveSettings(); values = await session.readLiveSettings(entry.controller.signal); }
      catch { this.#publishNvrSettings(device, { night: null, quality: null, tracking: null }); throw new NvrLiveControlError("unavailable", "reply"); }
      if (this.#nvrTrials.get(serial) !== entry || entry.generation !== this.#startupGeneration || entry.controller.signal.aborted) throw new NvrLiveControlError("unavailable");
      this.#publishNvrSettings(device, values); return this.#nvrTrialIdentity(device)!;
    } catch (error) {
      if (error instanceof NvrLiveControlError) throw error;
      throw new NvrLiveControlError(error instanceof NvrTrialError && error.stage === "admission" ? "busy" : "unavailable");
    } finally { try { await release?.(); } finally { this.#nvrLiveJobs.delete(station.serial); } }
  }

  /** Decline early replacement while another local media owner uses the station. */
  #startupPeerIdle(serial: string, stationSerial: string): boolean {
    if (this.#recordingPeerReserved(serial)) return false;
    for (const map of [this.#ppcsStreams, this.#streamStarts]) {
      for (const other of map.keys()) {
        if (other !== serial && this.#devices.get(other)?.parentSerial === stationSerial) return false;
      }
    }
    return true;
  }

  async #startStreamOnce(serial: string, current: () => void, signal: AbortSignal): Promise<void> {
    const startedAt = performance.now();
    current();
    if (this.#recordingPeerReserved(serial)) throw new Error("Wait for recording retrieval before starting live view");
    const device = this.#devices.get(serial);
    if (!device || !isSupportedMegaCamera(device)) throw new Error(`Unknown Eufy camera: ${serial}`);
    const route = ppcsStreamRoute(device, this.#devices);
    const peer = route?.peer;
    if (peer && isRtcOnlyStation(peer)) throw new NvrTrialError("admission");
    if (isE21(device) && (!this.#e21Inventory.has(serial) || !this.config.experimentalModelControls || !route || route.homeBaseAttached || device.channel !== 0)) throw new E21ControlError("admission");
    const dsk = peer ? await this.#dskKey(peer.serial) : null;
    const dskReadyAt = performance.now();
    current();

    // The production path is deliberately first-party Mega/PPCS.
    if (route && peer?.p2pDid && peer.p2pConnection && dsk && device.channel !== null) {
      if (this.#recordingPeerReserved(serial)) throw new Error("Wait for recording retrieval before starting live view");
      const previous = this.#ppcsStreams.get(serial);
      previous?.close("replaced");
      await previous?.waitUntilClosed();
      const previousClosedAt = performance.now();
      current();
      const initialEccPrivateKey = !route.homeBaseAttached && device.cipherId !== null
        ? await this.#resolveCipherKey(device.cipherId, peer)
        : undefined;
      const cipherReadyAt = performance.now();
      current();
      if (this.#recordingPeerReserved(serial)) throw new Error("Wait for recording retrieval before starting live view");
      const recoverHb2Silence = supportsExperimentalHb2StartupRecovery(device, route,
        this.config.experimentalHb2StartupRecovery === true, this.config.apiAuthenticationConfigured === true
          && this.#client.isAuthenticated)
        && this.#startupPeerIdle(serial, peer.serial);
      const recoverT8171 = supportsExperimentalT8171StartupRecovery(device, route,
        this.config.experimentalT8171StartupRecovery === true, this.config.apiAuthenticationConfigured === true
          && Boolean(device.adminUserId && this.#client.isAuthenticatedUser(device.adminUserId)))
        && this.#startupPeerIdle(serial, peer.serial) && !this.#stationOperations.has(peer.serial);
      const stationIdle = (): boolean => this.#startupPeerIdle(serial, peer.serial)
        && !this.#stationOperations.has(peer.serial) && !this.#homeBaseMotionOperations.has(peer.serial);
      const recoverT8210Hb3 = supportsExperimentalT8210Hb3StartupRecovery(device, route,
        this.config.experimentalT8210Hb3StartupRecovery === true, this.config.apiAuthenticationConfigured === true
          && Boolean(device.adminUserId && this.#client.isAuthenticatedUser(device.adminUserId)))
        && stationIdle() && !hasOtherHomeBaseChannelClaim(device, this.#devices);
      const ownedHb3Trial = recoverT8171 || recoverT8210Hb3;
      const startupTrial = recoverHb2Silence || ownedHb3Trial;
      const recoverOwnedPeer = startupTrial || route.homeBaseAttached && peer.model === "T8010"
        && device.model === "T8113-Z" && device.deviceType === 8 && device.channel === 0;
      const checkFloodlightChannel = usesT8420XHomeBase3Route(device, route);
      const assertStartupRoute = (): void => {
        const fresh = this.#devices.get(serial);
        const freshRoute = fresh ? ppcsStreamRoute(fresh, this.#devices) : null;
        if (!fresh || fresh.model !== device.model || fresh.deviceType !== device.deviceType
          || fresh.channel !== device.channel || fresh.adminUserId !== device.adminUserId
          || !freshRoute?.homeBaseAttached || freshRoute.peer.serial !== peer.serial
          || freshRoute.peer.model !== peer.model || freshRoute.peer.deviceType !== peer.deviceType
          || freshRoute.peer.adminUserId !== peer.adminUserId
          || freshRoute.peer.p2pDid !== peer.p2pDid || freshRoute.peer.p2pConnection !== peer.p2pConnection
          || recoverT8210Hb3 && hasOtherHomeBaseChannelClaim(fresh, this.#devices)) {
          throw new Error(checkFloodlightChannel ? "Floodlight stream channel could not be confirmed"
            : "Camera startup route changed before peer recovery");
        }
      };
      let startupDeadline: number | undefined;
      let maximumDeadline: number | undefined;
      let replacements = 0;
      for (;;) {
        current();
        if (startupTrial && (!this.#client.isAuthenticated
          || ownedHb3Trial && !this.#client.isAuthenticatedUser(device.adminUserId!))) {
          throw new Error("Camera startup session authentication ended");
        }
        if (startupTrial && (!this.#startupPeerIdle(serial, peer.serial)
          || recoverT8171 && this.#stationOperations.has(peer.serial)
          || recoverT8210Hb3 && !stationIdle())) {
          throw new Error("Wait for this HomeBase's other media owner");
        }
        if (startupDeadline !== undefined && performance.now() >= startupDeadline) throw new Error("Camera startup deadline expired");
        if (recoverOwnedPeer || checkFloodlightChannel) assertStartupRoute();
        const stream = new FirstPartyPpcsSession({
          ...(device.model === "T8170" && device.deviceType === 48 && !route.homeBaseAttached ? { lookupTimeoutMs: 8_000 } : {}),
          stationSerial: peer.serial, p2pDid: peer.p2pDid, appConnection: peer.p2pConnection,
          localAddress: homeBaseLocalAddress(peer, this.config.homeBaseLocalAddresses ?? []),
          dskKey: dsk.key, channel: device.channel, cameraModel: device.model, cameraDeviceType: device.deviceType, stationModel: peer.model, stationDeviceType: peer.deviceType,
          accountId: device.adminUserId,
          homeBaseAttached: route.homeBaseAttached,
          cipherId: device.cipherId,
          ...(peer.model === "T8001" ? {
            accountId: peer.adminUserId ?? device.adminUserId,
            stationFirmware: peer.firmware,
            resolveOriginalHomeBaseKeys: (cipherId: number) => this.#resolveOriginalHomeBaseKeys(cipherId, peer),
          } : {}),
          experimentalT8420Live: this.config.experimentalT8420Live === true && this.config.apiAuthenticationConfigured === true,
          ...(this.config.experimentalT8420Live && this.config.apiAuthenticationConfigured
            ? { resolveCipherKeyOutcome: (cipherId: number) => this.#resolveCipherKeyOutcome(cipherId, peer) } : {}),
          ...(initialEccPrivateKey ? { initialEccPrivateKey } : {}),
          resolveCipherKey: (cipherId: number) => this.#resolveCipherKey(cipherId, peer),
          ...(startupDeadline === undefined ? {} : { startupDeadlineMilliseconds: startupDeadline }),
          maxSeconds: maximumDeadline === undefined ? this.config.maxStreamSeconds
            : Math.max(0, (maximumDeadline - performance.now()) / 1000),
          onSensorContact: (observation) => {
            const observed = resolveHomeBaseContactObservation(this.#devices.values(), peer.serial, observation);
            if (!observed) return;
            this.#devices.set(observed.serial, observed);
            const cached = this.#liveDeviceReads.get(observed.serial) ?? {};
            this.#liveDeviceReads.set(observed.serial, { ...cached, contactOpen: observation.open });
            publishHomeBaseChildSensorObservation(observed, this.#events);
          },
        });
        this.#ppcsStreams.set(serial, stream);
        try {
          await stream.start();
          current();
          if (checkFloodlightChannel) assertStartupRoute();
          if (recoverOwnedPeer) {
            startupDeadline ??= performance.now() + 20_000;
            maximumDeadline ??= performance.now() + this.config.maxStreamSeconds * 1000;

            // One failed T8171 start emitted its non-decodable prefix through 8.5 seconds.
            // Leave room to observe the ensuing stall and still retry within the original budget.
            const observationMilliseconds = recoverT8171 ? 12_000 : 6_000;
            const observed = await observeOwnedStartup(stream.output, stream.stats,
              Math.min(observationMilliseconds, Math.max(0, startupDeadline - performance.now())), signal);
            current();
            const t8210WaitTimeout = recoverT8210Hb3 && observed === "unconfirmed"
              && stream.stats.mediaStartAttempts === 1 && stream.stats.mediaStartAcknowledged > 0
              && stream.stats.mediaStartResult === -108 && stream.stats.mediaStartLowPower === 0
              && stream.stats.videoFrames === 0 && stream.stats.videoOutputFrames === 0 && stream.stats.audioFrames === 0
              && stationIdle() && this.#client.isAuthenticatedUser(device.adminUserId!);
            const replacementAllowed = recoverT8210Hb3 ? t8210WaitTimeout : recoverHb2Silence
              ? observed === "silent" && stream.stats.audioFrames === 0 && this.#startupPeerIdle(serial, peer.serial)
              : recoverT8171
                ? observed === "stalled" && this.#client.isAuthenticatedUser(device.adminUserId!)
                  && this.#startupPeerIdle(serial, peer.serial)
                  && !this.#stationOperations.has(peer.serial)
                  && !stream.stats.videoDecoderReady
                : observed === "silent" || observed === "unacknowledged" || observed === "stalled";
            if (replacementAllowed && replacements < (startupTrial ? 1 : 2) && startupDeadline - performance.now() > 500) {
              if (t8210WaitTimeout) assertStartupRoute();
              const reason = t8210WaitTimeout ? "station_wait_timeout" : observed === "silent" ? "acknowledged_no_response"
                : observed === "unacknowledged" ? "unacknowledged_start" : "startup_media_stall";
              logger.info("camera_stream_peer_recovery", `model=${device.model} topology=attached attempt=${replacements + 1} reason=${reason}`);
              stream.close("replaced");
              await stream.waitUntilClosed();
              if (this.#ppcsStreams.get(serial) === stream) this.#ppcsStreams.delete(serial);
              replacements++;
              continue;
            }
          }
        } catch (error) {
          logger.warn(
            "camera_stream_start_failed",
            ppcsStreamLogSummary(device.model, route, stream.stats, error),
          );
          stream.close("start_failed");
          if (recoverOwnedPeer || checkFloodlightChannel) await stream.waitUntilClosed();
          if (this.#ppcsStreams.get(serial) === stream) this.#ppcsStreams.delete(serial);
          throw error;
        }
        const transportReadyAt = performance.now();
        const elapsed = (later: number, earlier: number): number => Math.round(Math.max(0, later - earlier));
        logger.info("camera_stream_start_timings", [
          `model=${device.model}`,
          `topology=${route.homeBaseAttached ? "attached" : "direct"}`,
          `dsk_ms=${elapsed(dskReadyAt, startedAt)}`,
          `previous_close_ms=${elapsed(previousClosedAt, dskReadyAt)}`,
          `cipher_ms=${elapsed(cipherReadyAt, previousClosedAt)}`,
          `transport_ms=${elapsed(transportReadyAt, cipherReadyAt)}`,
          `total_ms=${elapsed(transportReadyAt, startedAt)}`,
          `owned_startup_recovery=${recoverOwnedPeer}`,
          `channel=${device.channel}`,
        ].join(" "));
        const audio = (isE21(device) || supportsCameraLiveAudio(device, route, true))
          ? stream.audioOutput : undefined;
        this.#events?.streamStarted(serial, stream.output, () => stream.videoCodec, audio);
        if (isT8171SessionQualityRoute(this.#modelTrialRoute(device, route))) {

          // The emitter advances its frame counter after the data callback returns.
          stream.output.once("data", () => queueMicrotask(() => {
            const fresh = this.#devices.get(serial);
            if (fresh && this.#ppcsStreams.get(serial) === stream) this.#events?.camera(this.#cameraIdentity(fresh));
          }));
        }
        const finalize = () => this.#finalizeStream(serial, stream, device, route);
        stream.output.once("end", finalize);
        stream.output.once("close", finalize);
        return;
      }
    }
    throw new Error("First-party PPCS camera transport is unavailable for this camera");
  }

  /** Report the live limit only for the exact HomeBase 3 routes covered by the HLS trial. */
  plannedHlsRemainingMilliseconds(serial: string): number | null {
    if (this.#rtcPreparation.gated) return null;
    const device = this.#devices.get(serial);
    if (!device || !(device.model === "T8600" && device.deviceType === 24
      || device.model === "T8223" && (device.deviceType === 95 || device.deviceType === 96))) return null;
    const route = ppcsStreamRoute(device, this.#devices);
    return route?.homeBaseAttached && route.peer.model === "T8030" && route.peer.deviceType === 18
      ? this.#ppcsStreams.get(serial)?.remainingLiveMilliseconds() ?? null : null;
  }

  async stopStream(serial: string): Promise<void> {
    this.#assertRtcPreparationIdle();
    const doorbell = this.#doorbellTrials.get(serial);
    if (doorbell) { await doorbell.release(); return; }
    const pending = this.#streamStarts.get(serial);
    if (pending) pending.cancelled = true;
    const trial = this.#nvrTrials.get(serial);
    if (trial) { await trial.release(); return; }
    const stream = this.#ppcsStreams.get(serial);
    const device = this.#devices.get(serial);
    if (!stream || !device) return;
    const route = ppcsStreamRoute(device, this.#devices);
    stream.close("client_stop");
    await stream.waitUntilClosed();
    this.#finalizeStream(serial, stream, device, route);
  }

  /** Borrow the server-leased media source for one exact C31 speaker operation. */
  async playCameraAudio(serial: string, audio: Buffer, signal?: AbortSignal): Promise<void> {
    this.#assertRtcPreparationIdle();
    this.#assertLegacyCamera(serial);
    const previous = this.#panControlOperations.get(serial) ?? Promise.resolve();
    const current = previous.catch(() => undefined).then(async () => {
      const device = this.#devices.get(serial);
      const route = device ? ppcsStreamRoute(device, this.#devices) : null;
      const session = this.#ppcsStreams.get(serial);
      if (!device || !session || this.#recordingClosing || !supportsStandaloneC31Presets(device, route, true)
        || device.reads.speakerEnabled !== true) throw new Error("Speaker playback requires an enabled speaker on the owned standalone C31");
      await session.playC31Audio(audio, signal);
    });
    this.#panControlOperations.set(serial, current);
    try { await current; }
    finally { if (this.#panControlOperations.get(serial) === current) this.#panControlOperations.delete(serial); }
  }

  /** Choose the opt-in speaker profile for the current camera, peer and account. */
  #liveSpeakerProfile(device: MegaInventoryDevice, route: PpcsStreamRoute | null): "c31" | "hb2" | null {
    if (this.config.apiAuthenticationConfigured !== true) return null;
    if (this.config.experimentalC31LiveTalkback === true && supportsStandaloneC31Presets(device, route, true)
      && supportsC31LiveTalkbackAccount(device, id => this.#client.isAuthenticatedUser(id))) return "c31";
    if (this.config.experimentalHb2LiveTalkback === true && device.model === "T8210" && device.deviceType === 7
      && supportsExperimentalHb2LiveAudio(device, route, true) && device.adminUserId
      && this.#client.isAuthenticatedUser(device.adminUserId) && !hasOtherHomeBaseChannelClaim(device, this.#devices)) return "hb2";
    return null;
  }

  /** Retain the original speaker and media owner until the microphone input settles. */
  async streamCameraAudio(serial: string, frames: AsyncIterable<Buffer>, signal: AbortSignal): Promise<void> {
    this.#assertRtcPreparationIdle();
    this.#assertLegacyCamera(serial);
    const device = this.#devices.get(serial);
    const route = device ? ppcsStreamRoute(device, this.#devices) : null;
    const session = this.#ppcsStreams.get(serial);
    const account = this.#client.authenticatedBinding();
    const profile = device ? this.#liveSpeakerProfile(device, route) : null;
    if (!profile || !device || !account || signal.aborted || this.#panControlOperations.has(serial)
      || !session || this.#recordingClosing
      || device.reads.speakerEnabled !== true) throw new Error("Live speaker unavailable or busy");
    const speakerRouteMatches = (selected: MegaInventoryDevice, selectedRoute: PpcsStreamRoute | null): boolean => {
      if (profile === "c31") return true;
      const peer = selectedRoute?.peer;
      return !!peer?.p2pDid && !!peer.p2pConnection && selected.channel !== null && !!selected.adminUserId
        && session.hasHb2TalkbackViewerBinding({ stationSerial: peer.serial, p2pDid: peer.p2pDid,
          appConnection: peer.p2pConnection, channel: selected.channel, accountId: selected.adminUserId });
    };
    if (!speakerRouteMatches(device, route)) throw new Error("Live speaker requires the current doorbell view");
    const current = async function* (provider: EufyProvider): AsyncGenerator<Buffer> {
      for await (const frame of frames) {
        signal.throwIfAborted();
        const observed = provider.#devices.get(serial);
        const observedRoute = observed ? ppcsStreamRoute(observed, provider.#devices) : null;
        if (!account() || provider.#recordingClosing || provider.#ppcsStreams.get(serial) !== session || !observed
          || inventoryBindingChanged(device, observed) || observed.reads.speakerEnabled !== true
          || provider.#liveSpeakerProfile(observed, observedRoute) !== profile || !speakerRouteMatches(observed, observedRoute)) {
          throw new Error("Live speaker source changed");
        }
        yield frame;
      }
    };
    const play = profile === "hb2" ? session.playHb2DoorbellAudioStream : session.playC31AudioStream;
    const operation = play.call(session, current(this), signal, summary => {
      logger.info(profile === "hb2" ? "hb2_live_speaker_finished" : "c31_live_speaker_finished",
        `model=${profile === "hb2" ? "T8210" : "T817L"} sent_frames=${summary.sentFrames} acknowledged_frames=${summary.acknowledgedFrames}`
        + ` retransmissions=${summary.retransmissions} stop_attempts=${summary.stopAttempts} pending_frames=${summary.pendingFrames}`);
    });
    this.#panControlOperations.set(serial, operation);
    try { await operation; }
    finally { if (this.#panControlOperations.get(serial) === operation) this.#panControlOperations.delete(serial); }
  }

  /** Write camera enablement once and publish only cloud-confirmed state. */
  setCameraEnabled(serial: string, enabled: boolean): Promise<CameraIdentity> {
    const selected = this.#devices.get(serial);
    if (selected?.model === "T8171" && ppcsStreamRoute(selected, this.#devices)?.homeBaseAttached) {
      return this.#queueAttachedT8171Setting(serial, { setting: "cameraEnabled", value: enabled });
    }
    if ((selected?.model === "T8110" && selected.deviceType === 10035)
      || (selected?.model === "T8417" && selected.deviceType === 105 && selected.channel === 0
        && ppcsStreamRoute(selected, this.#devices)?.homeBaseAttached === false)) {
      return this.setCameraSetting(serial, { setting: "cameraEnabled", value: enabled });
    }
    this.#assertRtcPreparationIdle();
    this.#assertCameraControlsAdmitted(serial);
    this.#assertLegacyCamera(serial);
    this.#assertNoModelTrial(serial);
    const previous = this.#cameraOperations.get(serial) ?? Promise.resolve(this.#requireCameraIdentity(serial));
    const current = previous.catch(() => this.#requireCameraIdentity(serial)).then(async () => {
      const device = this.#devices.get(serial);
      if (!device || !isSupportedMegaCamera(device)) throw new Error(`Unknown Eufy camera: ${serial}`);
      const route = ppcsStreamRoute(device, this.#devices);
      const peer = route?.peer;
      const dsk = peer ? await this.#dskKey(peer.serial) : null;
      const routeReady = Boolean(peer?.p2pDid && peer.p2pConnection && dsk);
      if (!route || !peer?.p2pDid || !peer.p2pConnection || !dsk || device.channel === null || !device.adminUserId) {
        throw new Error("Camera enablement control is unavailable for this camera");
      }
      if (!supportsCameraEnablement(device, route, routeReady)) {
        throw new Error("Camera enablement control requires reported state and a supported route");
      }
      if (device.model === "T817L" && !route.homeBaseAttached
        && (!supportsStandaloneC31Presets(device, route, true)
          || ![0, 1].includes(device.reads.privacy6250Value ?? -1))) {
        throw new Error("C31 enablement requires a known owned standalone channel-zero privacy setting");
      }
      await this.stopStream(serial);
      const session = new FirstPartyPpcsSession({
        stationSerial: peer.serial,
        p2pDid: peer.p2pDid,
        appConnection: peer.p2pConnection,
        localAddress: homeBaseLocalAddress(peer, this.config.homeBaseLocalAddresses ?? []),
        dskKey: dsk.key,
        channel: device.channel,
        cameraModel: device.model,
        accountId: device.adminUserId,
        homeBaseAttached: route.homeBaseAttached,
        purpose: "control",
        maxSeconds: 40,
        ...((route.homeBaseAttached || supportsStandaloneC31Presets(device, route, true)) ? {
          resolveCipherKey: (cipherId: number) => this.#resolveCipherKey(cipherId, peer),
        } : {}),
      });
      let acknowledgementTimedOut = false;
      try {
        await session.start();
        try {
          await session.writeCameraEnabled(cameraEnableRawValue(device.deviceType, enabled));
        } catch (error) {
          if (!(error instanceof CameraControlAcknowledgementTimeoutError)) throw error;
          acknowledgementTimedOut = true;
        }
      } finally {
        session.close();
      }

      // Retire the pre-write setting without discarding unrelated local readings.
      this.#invalidateLiveReads(serial, supportsStandaloneC31Presets(device, route, true)
        ? ["enabled", "privacy6250Value"] : ["enabled"]);
      for (let attempt = 0; attempt < 12; attempt += 1) {
        const observed = await this.#refreshInventoryReads(true, false, "observed");
        const refreshed = this.#confirmedCameraInventoryRead(observed, device, peer, "enabled", enabled);
        if (refreshed) {
          if (acknowledgementTimedOut) {
            logger.warn("camera_enablement_acknowledgement_missing", "Camera enablement was confirmed by cloud readback after its acknowledgement timed out");
          }
          return this.#cameraIdentity(refreshed);
        }
        await delay(2_000);
      }
      throw new Error("Camera enablement write was not confirmed by readback");
    }).catch((error: unknown) => {
      logger.warn("camera_enablement_failed", `Camera enablement command failed: error=${safeError(error)}`);
      throw error;
    });
    this.#cameraOperations.set(serial, current);
    void current.finally(() => {
      if (this.#cameraOperations.get(serial) === current) this.#cameraOperations.delete(serial);
    }).catch(() => undefined);
    return current;
  }

  /** Serialize all E21 writes and accept only a post-dispatch raw inventory observation as confirmation. */
  setE21Preference(serial: string, name: string, value: number): Promise<CameraIdentity> {
    this.#assertRtcPreparationIdle();
    const preference = validateE21Preference(name, value);
    const generation = this.#startupGeneration;
    if (!this.#e21ControlDevice(serial)) return Promise.reject(new E21ControlError("admission"));
    const previous = this.#cameraOperations.get(serial) ?? Promise.resolve(this.#requireCameraIdentity(serial));
    const current = previous.catch(() => this.#requireCameraIdentity(serial)).then(async () => {
      const device = this.#e21ControlDevice(serial);
      const reads = this.#e21Inventory.get(serial)?.device.reads.e21;
      if (generation !== this.#startupGeneration || !device || reads?.preferences[preference] === undefined) throw new E21ControlError("admission");
      if (reads.preferences[preference] === value) return this.#cameraIdentity(device);
      if (this.#ppcsStreams.has(serial) || this.#streamStarts.has(serial) || this.#recordingPeerReserved(serial)) throw new E21ControlError("busy");
      const release = this.#reserveTrialPeer(serial);
      let session: FirstPartyPpcsSession | null = null;
      let timeout: ReturnType<typeof setTimeout> | undefined;
      let expired = false;
      const deadline = Date.now() + 35_000;
      const check = () => {
        const fresh = this.#devices.get(serial);
        if (expired || Date.now() >= deadline || generation !== this.#startupGeneration || this.#recordingClosing || !fresh || !isE21(fresh)
          || inventoryBindingChanged(device, fresh) || fresh.adminUserId !== device.adminUserId
          || !this.#client.isAuthenticatedUser(device.adminUserId!)) throw new E21ControlError("outcome_unknown");
      };
      const closeSession = () => session?.close();
      const work = async () => {
        try {
          check();
          const dsk = this.#dskKeys.get(serial);
          if (!dsk || dsk.expiresAt !== null && dsk.expiresAt <= Date.now()) throw new E21ControlError("admission");
          session = new FirstPartyPpcsSession({ stationSerial: serial, p2pDid: device.p2pDid!, appConnection: device.p2pConnection!,
            localAddress: homeBaseLocalAddress(device, this.config.homeBaseLocalAddresses ?? []), dskKey: dsk.key, channel: 0, cameraModel: "T8354", accountId: device.adminUserId!,
            homeBaseAttached: false, purpose: "control", maxSeconds: 60, resolveCipherKey: (id) => this.#resolveCipherKey(id, device) });
          await session.start(); check();
          await session.writeE21Preference(preference, value, reads.videoMode); check();
          const afterSequence = this.#e21FetchSequence;
          while (Date.now() < deadline) {
            await this.#refreshInventoryReads(); check();
            if (Date.now() >= deadline) throw new E21ControlError("outcome_unknown");
            const proof = this.#e21Inventory.get(serial);
            if (proof && proof.generation === generation && proof.sequence > afterSequence
              && this.#sameE21Binding(device, proof.device) && proof.device.adminUserId === device.adminUserId
              && proof.device.reads.e21?.preferences[preference] === value
              && (preference !== "streamingQuality" || proof.device.reads.e21.videoMode === reads.videoMode)) {
              return this.#cameraIdentity(proof.device);
            }
            await delay(Math.min(2_000, Math.max(0, deadline - Date.now()))); check();
          }
          throw new E21ControlError("outcome_unknown");
        } catch (error) {
          if (error instanceof E21ControlError) throw error;
          throw new E21ControlError("outcome_unknown");
        }
      };
      try {
        return await Promise.race([work(), new Promise<never>((_resolve, reject) => {
          timeout = setTimeout(() => { expired = true; closeSession(); reject(new E21ControlError("outcome_unknown")); }, 35_000);
          timeout.unref();
        })]);
      } finally { if (timeout) clearTimeout(timeout); closeSession(); release(); }
    });
    this.#cameraOperations.set(serial, current);
    void current.finally(() => { if (this.#cameraOperations.get(serial) === current) this.#cameraOperations.delete(serial); }).catch(() => undefined);
    return current;
  }

  /** Check exact ownership and current direct transport without causing authentication or key refresh. */
  #e21ControlDevice(serial: string): MegaInventoryDevice | null {
    const device = this.#devices.get(serial);
    const proof = this.#e21Inventory.get(serial);
    const dsk = this.#dskKeys.get(serial);
    if (!this.config.experimentalModelControls || !this.config.apiAuthenticationConfigured || this.#recordingClosing
      || this.#inventoryReadyGeneration !== this.#startupGeneration || !device || !isE21(device)
      || !proof || proof.generation !== this.#startupGeneration || !this.#sameE21Binding(device, proof.device)
      || device.adminUserId !== proof.device.adminUserId || !device.adminUserId || !this.#client.isAuthenticatedUser(device.adminUserId)
      || device.parentSerial !== serial || device.channel !== 0 || !device.p2pDid || !device.p2pConnection
      || !dsk || dsk.expiresAt !== null && dsk.expiresAt <= Date.now()) return null;
    return device;
  }

  /** Keep one E21 operation bound to its current account, direct peer and transport identity. */
  #sameE21Binding(before: MegaInventoryDevice, after: MegaInventoryDevice): boolean {
    return !inventoryBindingChanged(before, after) && before.p2pDid === after.p2pDid
      && before.p2pConnection === after.p2pConnection && before.cipherId === after.cipherId;
  }

  /** Inventory identity in this provider lifetime; account, endpoint and session checks stay with the operation. */
  #inventoryRouteCurrent(device: MegaInventoryDevice, peer: MegaInventoryDevice, generation: number): boolean {
    const child = this.#devices.get(device.serial), parent = this.#devices.get(peer.serial);
    return generation === this.#startupGeneration && !!child && !!parent
      && !inventoryBindingChanged(device, child) && !inventoryBindingChanged(peer, parent);
  }

  /** Retain complete E21 media routes for the current account; preference writes check ownership separately. */
  #observeE21Inventory(devices: readonly MegaInventoryDevice[], generation: number, sequence: number): void {
    this.#e21Inventory.clear();
    for (const device of devices) {
      if (!isE21(device) || device.parentSerial !== device.serial || device.channel !== 0
        || !device.p2pDid || !device.p2pConnection || !device.adminUserId) continue;
      this.#e21Inventory.set(device.serial, { device, generation, sequence });
    }
  }

  /** Write a known standalone C31 preference and publish only fresh camera confirmation. */
  setCameraPreference(serial: string, name: string, value: number): Promise<CameraIdentity> {
    this.#assertRtcPreparationIdle();
    this.#assertLegacyCamera(serial);
    this.#assertNoModelTrial(serial);
    const preference = validateC31Preference(name, value);
    const previous = this.#cameraOperations.get(serial) ?? Promise.resolve(this.#requireCameraIdentity(serial));
    const current = previous.catch(() => this.#requireCameraIdentity(serial)).then(async () => {
      const device = this.#devices.get(serial);
      const route = device ? ppcsStreamRoute(device, this.#devices) : null;
      const peer = route?.peer;
      const dsk = peer ? await this.#dskKey(peer.serial) : null;
      if (!device || !route || !peer?.p2pDid || !peer.p2pConnection || !dsk
        || !supportsStandaloneC31Presets(device, route, true) || c31PreferenceValue(device.reads, preference) === undefined) {
        throw new Error("Camera preference requires a known owned standalone C31 setting");
      }
      await this.stopStream(serial);
      const session = new FirstPartyPpcsSession({ stationSerial: peer.serial, p2pDid: peer.p2pDid,
        appConnection: peer.p2pConnection, localAddress: homeBaseLocalAddress(peer, this.config.homeBaseLocalAddresses ?? []), dskKey: dsk.key,
        channel: 0, cameraModel: device.model, accountId: device.adminUserId!, homeBaseAttached: false,
        purpose: "control", maxSeconds: 40, resolveCipherKey: (id) => this.#resolveCipherKey(id, peer) });
      try {
        await session.start();
        await session.writeC31Preference(preference, value);
        for (let attempt = 0; attempt < 3; attempt += 1) {
          await delay(500);
          try {
            const params = await session.readCameraInfo();
            const freshReads = safeInventoryReads(params, device.deviceType, device.model, true);
            if (c31PreferenceValue(freshReads, preference) === value) {
              return this.#cameraIdentity(this.#mergeCameraInfo(device, params));
            }
          } catch {

            // Retry a missed read without resending the write, then fall back to fresh cloud state.
            continue;
          }
        }
      } finally { session.close(); }

      // A previous direct parameter query must not shadow this fresh cloud read.
      const retained = this.#liveDeviceReads.get(serial);
      if (retained) {
        const remaining = { ...retained };
        delete remaining[c31PreferenceReadField(preference)];
        this.#liveDeviceReads.set(serial, remaining);
      }
      for (let attempt = 0; attempt < 12; attempt += 1) {
        await this.#refreshInventoryReads();
        const refreshed = this.#devices.get(serial);
        if (refreshed && supportsStandaloneC31Presets(refreshed, ppcsStreamRoute(refreshed, this.#devices), true)
          && c31PreferenceValue(refreshed.reads, preference) === value) return this.#cameraIdentity(refreshed);
        await delay(2_000);
      }
      throw new Error("Camera preference write was not confirmed by fresh readback");
    });
    this.#cameraOperations.set(serial, current);
    void current.finally(() => {
      if (this.#cameraOperations.get(serial) === current) this.#cameraOperations.delete(serial);
    }).catch(() => undefined);
    return current;
  }

  /** Retain synchronous queue ownership until the confirmed setting reserves its peer. */
  #queueAttachedT8171Setting(serial: string, change: CameraSettingChange, signal?: AbortSignal): Promise<CameraIdentity> {
    this.#assertRtcPreparationIdle();
    this.#assertCameraControlsAdmitted(serial);
    this.#assertLegacyCamera(serial);
    this.#assertNoModelTrial(serial);
    if (this.#cameraOperations.has(serial)) return Promise.reject(new CameraSettingError("busy"));
    const operation = Promise.resolve().then(() => {
      if (this.#cameraOperations.get(serial) !== operation) throw new CameraSettingError("busy");

      // The following synchronous prefix reserves the peer before its first
      // await. Its own queue marker must not be mistaken for another control.
      this.#cameraOperations.delete(serial);
      return this.setCameraSetting(serial, change, signal);
    });
    this.#cameraOperations.set(serial, operation);
    void operation.finally(() => {
      if (this.#cameraOperations.get(serial) === operation) this.#cameraOperations.delete(serial);
    }).catch(() => undefined);
    return operation;
  }

  /** Own one peer until a single reviewed setting is freshly confirmed or invalidated. */
  async setCameraSetting(serial: string, input: CameraSettingChange, signal?: AbortSignal): Promise<CameraIdentity> {
    this.#assertRtcPreparationIdle();
    this.#assertCameraControlsAdmitted(serial);
    this.#assertLegacyCamera(serial);
    const change = parseCameraSettingChange(input);
    const device = this.#devices.get(serial);
    const route = device ? ppcsStreamRoute(device, this.#devices) : null;
    const peer = route?.peer;
    const settingRoute = device && route ? this.#modelTrialRoute(device, route) : null;
    const profile = settingRoute ? cameraSettingProfile(settingRoute, change.setting) : null;
    if (!device || !route || !peer || !settingRoute || !profile || !device.adminUserId || this.#recordingClosing) throw new CameraSettingError("unavailable");
    const optInSetting = profile.experimental === true || change.setting === "lightBrightness" || change.setting === "manualFloodlight"
      || profile.form === "motion-control" || profile.form === "solo-sensitivity" || profile.form === "solo-quality" || profile.form === "attached-quality" || profile.form === "privacy";
    if (["solo-sensitivity", "solo-quality", "attached-quality", "privacy"].includes(profile.form) && !this.config.apiAuthenticationConfigured) throw new CameraSettingError("unavailable");
    if (profile.experimental && (!this.config.apiAuthenticationConfigured || peer.adminUserId !== device.adminUserId)) throw new CameraSettingError("unavailable");
    const attachedC35 = device.model === "T8110" && change.setting === "cameraEnabled" && route.homeBaseAttached;
    if (attachedC35 && !this.#attachedC35EnableAccount(device, peer)) throw new CameraSettingError("unavailable");
    const standaloneT8417 = device.model === "T8417" && change.setting === "cameraEnabled" && !route.homeBaseAttached;
    const administratorStandaloneT8417 = standaloneT8417 && this.#standaloneT8417EnableAccount(device, peer);
    if (standaloneT8417 && !administratorStandaloneT8417) throw new CameraSettingError("unavailable");
    const administratorLight = change.setting === "manualFloodlight" && profile.experimental === true
      && this.#manual2cLightMember(device, peer);
    const administratorSensitivity = change.setting === "motionSensitivity" && profile.experimental === true
      && this.#hb2SensitivityMember(device, peer);
    const attachedSetting = ["attached-privacy", "attached-audio", "attached-tracking"].includes(profile.form);
    const administratorAttached = attachedSetting && this.#attachedT8171SettingAccount(device, peer);
    if (attachedSetting && !administratorAttached) throw new CameraSettingError("unavailable");
    const settingBinding = optInSetting ? this.#client.authenticatedBinding() : null;
    if (optInSetting && (!this.config.experimentalModelControls
      || (!this.#client.isAuthenticatedUser(device.adminUserId) && !administratorLight && !administratorSensitivity && !administratorAttached && !administratorStandaloneT8417)
      || !settingBinding)) throw new CameraSettingError("unavailable");
    if (profile.form === "attached-quality" && (peer.adminUserId !== device.adminUserId
      || device.reads.streamingQualityTier === undefined)) throw new CameraSettingError("unavailable");
    cameraSettingWireValue(profile, change);
    const lightWakeSource = profile.form === "attached-light" ? this.#ppcsStreams.get(serial) : undefined;
    const lightWakeReady = lightWakeSource?.hasAttached2CLightWakeBinding(peer.serial, device.channel, device.adminUserId) === true;
    const controlMaps = [this.#cameraOperations, this.#cameraCapabilityOperations, this.#streamingQualityOperations,
      this.#audioRecordingOperations, this.#motionOperations, this.#nightVisionOperations, this.#guardModeOperations,
      this.#lightOperations, this.#panControlOperations, this.#cameraSirenOperations];
    const related = [...this.#devices.values()].filter(row => (row.parentSerial || row.serial) === peer.serial || row.serial === peer.serial);
    if (this.#trialPeers.has(peer.serial) || this.#recordingPeerReserved(serial) || this.#stationOperations.has(peer.serial)
      || related.some(row => (this.#ppcsStreams.has(row.serial) && !(row.serial === serial && lightWakeReady)) || controlMaps.some(map => map.has(row.serial))
        || (attachedC35 || ["attached-quality", "privacy"].includes(profile.form)) && this.#streamStarts.has(row.serial))) throw new CameraSettingError("busy");
    const releaseTrialPeer = this.#reserveTrialPeer(peer.serial);
    const generation = this.#startupGeneration;
    const deadline = Date.now() + 90_000;
    const field = change.setting === "cameraEnabled" ? "enabled" : change.setting === "audioRecording" ? "audioRecordingEnabled" : change.setting === "aiTracking" ? "aiTrackingEnabled" : change.setting === "streamingQuality" ? "streamingQualityTier" : change.setting === "motionSensitivity" ? "motionSensitivityStep" : change.setting === "motionDetection" ? "motionDetectionEnabled" : change.setting === "lightBrightness" ? "lightBrightness" : change.setting === "manualFloodlight" ? "manualFloodlightEnabled" : "homebaseChimeEnabled";
    let session: FirstPartyPpcsSession | null = null;
    let dispatched = false;
    let confirmedLightState: boolean | undefined;
    const check = (): void => {
      const current = this.#devices.get(serial), currentPeer = this.#devices.get(peer.serial);
      if (this.#recordingClosing || generation !== this.#startupGeneration || Date.now() >= deadline || (!dispatched && signal?.aborted)
        || !current || !currentPeer || inventoryBindingChanged(device, current) || inventoryBindingChanged(peer, currentPeer)
        || currentPeer.p2pDid !== peer.p2pDid || currentPeer.p2pConnection !== peer.p2pConnection
        || (settingBinding !== null && !settingBinding())
        || (lightWakeSource !== undefined && (this.#ppcsStreams.get(serial) !== lightWakeSource
          || !lightWakeSource.hasAttached2CLightWakeBinding(peer.serial, current?.channel ?? null, current?.adminUserId ?? null)))
        || (administratorLight && !this.#manual2cLightMember(current, currentPeer))
        || (administratorSensitivity && !this.#hb2SensitivityMember(current, currentPeer))
        || (standaloneT8417 && !this.#standaloneT8417EnableAccount(current, currentPeer))
        || (attachedC35 && !this.#attachedC35EnableAccount(current, currentPeer))
        || (attachedSetting && !this.#attachedT8171SettingAccount(current, currentPeer))) throw new CameraSettingError("unavailable");
    };
    const clear = (): void => {
      this.#invalidateLiveReads(serial, standaloneT8417 ? [field, "privacy6250Value"] : profile.form === "attached-quality" ? [field, "s340LiveViewMode"] : [field]);
      const current = this.#devices.get(serial);
      if (current && !inventoryBindingChanged(device, current)) {
        const reads = { ...current.reads }; delete reads[field];
        if (standaloneT8417) delete reads.privacy6250Value;
        if (profile.form === "attached-quality") delete reads.s340LiveViewMode;
        this.#devices.set(serial, { ...current, reads });
      }
    };
    const open = async (): Promise<FirstPartyPpcsSession> => {
      if (session) return session;
      const dsk = await this.#dskKey(peer.serial); check();
      if (!dsk || !peer.p2pDid || !peer.p2pConnection || device.channel === null) throw new CameraSettingError("unavailable");
      session = new FirstPartyPpcsSession({ stationSerial: peer.serial, p2pDid: peer.p2pDid,
        appConnection: peer.p2pConnection, localAddress: homeBaseLocalAddress(peer, this.config.homeBaseLocalAddresses ?? []), dskKey: dsk.key,
        channel: device.channel, cameraModel: device.model, cameraDeviceType: device.deviceType, stationModel: peer.model, accountId: device.adminUserId!,
        homeBaseAttached: route.homeBaseAttached, purpose: "control", maxSeconds: 90,
        resolveCipherKey: id => this.#resolveCipherKey(id, peer) });
      this.#trialSessions.set(peer.serial, session);
      await session.start(); check(); return session;
    };
    const retireSession = async (): Promise<void> => {
      session?.close(); await session?.waitUntilClosed();
    };
    const originalPublic = this.#cameraIdentity(device);
    const abort = (): void => { if (!dispatched) session?.close(); };
    signal?.addEventListener("abort", abort, { once: true });
    try {
      await runConfirmedCameraSetting({ deadline, ...(profile.form === "attached-light" ? { alwaysWrite: true as const } : {}), ...(signal ? { signal } : {}), check,
        read: async () => {
          if (dispatched && profile.form === "attached-light") {
            if (confirmedLightState === undefined) throw new CameraSettingError("outcome_unknown");
            const current = this.#devices.get(serial)!;
            this.#devices.set(serial, { ...current, reads: { ...current.reads, manualFloodlightEnabled: confirmedLightState } });
            this.#liveDeviceReads.set(serial, { ...this.#liveDeviceReads.get(serial), manualFloodlightEnabled: confirmedLightState });
            return confirmedLightState;
          }
          if (!route.homeBaseAttached && (session !== null || !dispatched)) {
            const owned = await open(); check();
            try {
              const params = await owned.readCameraInfo(); check();
              const value = readCameraSetting(params, device.model, device.deviceType, true, change.setting);
              clear(); this.#mergeCameraInfo(this.#devices.get(serial)!, params);
              return value;
            } catch (error) {
              check();
              if (!dispatched) throw error;
              session?.close(); await session?.waitUntilClosed(); session = null; this.#trialSessions.delete(peer.serial);
            }
          }
          clear(); await this.#refreshInventoryReads(); check();
          if (profile.form === "attached-quality"
            && this.#devices.get(serial)?.reads.s340LiveViewMode !== settingRoute.liveQualityVideoMode) throw new CameraSettingError("unavailable");
          return this.#devices.get(serial)?.reads[field];
        },
        write: async onDispatch => {
          const owned = await open(); check();
          const observed = await owned.writeReviewedCameraSetting(change, settingRoute, () => {
            check();
            if (profile.form === "attached-quality"
              && this.#devices.get(serial)?.reads.s340LiveViewMode !== settingRoute.liveQualityVideoMode) throw new CameraSettingError("unavailable");
            onDispatch(); dispatched = true;
          });
          if (profile.form === "attached-light") {
            if (typeof observed !== "boolean" || observed !== change.value) throw new CameraSettingError("outcome_unknown");
            confirmedLightState = observed;
          }
          check();
          if (route.homeBaseAttached) { owned.close(); await owned.waitUntilClosed(); session = null; this.#trialSessions.delete(peer.serial); }
        },
        invalidate: () => { clear(); const current = this.#devices.get(serial); if (current) this.#events?.camera(this.#cameraIdentity(current)); },
      }, change.value);
      check();
      const identity = this.#cameraIdentity(this.#devices.get(serial)!); this.#events?.camera(identity); return identity;
    } catch (error) {
      if (!dispatched && generation === this.#startupGeneration) {
        const current = this.#devices.get(serial);
        this.#events?.camera((profile.form === "attached-quality" || administratorSensitivity || attachedSetting) && current
          ? this.#cameraIdentity(current) : originalPublic);
      }
      throw error;
    } finally {
      signal?.removeEventListener("abort", abort);
      await retireSession();
      this.#trialSessions.delete(peer.serial); releaseTrialPeer();
    }
  }

  /** Invalidate only the exact 2C/HB3 retained light reply when its media lease retires. */
  retireManualLightState(serial: string): void {
    const device = this.#devices.get(serial), route = device ? ppcsStreamRoute(device, this.#devices) : null;
    if (!device || !route || cameraSettingProfile(this.#modelTrialRoute(device, route), "manualFloodlight")?.form !== "attached-light") return;
    this.#invalidateLiveReads(serial, ["manualFloodlightEnabled"]);
    const reads = { ...device.reads }; delete reads.manualFloodlightEnabled;
    const current = { ...device, reads }; this.#devices.set(serial, current);
    this.#events?.camera(this.#cameraIdentity(current));
  }

  /** List trials independently of normal hardware-verified capability flags. */
  modelControlTrials(serial: string): readonly ModelControlTrial["action"][] {
    return this.modelControlTrialAdmission(serial).actions;
  }

  /** Explain trial refusal without returning account, route, or key material. */
  modelControlTrialAdmission(serial: string): ModelControlTrialAdmission {
    if (this.#devices.get(serial) && isE21(this.#devices.get(serial)!)) return { actions: [], unavailableReason: "unsupported_identity" };
    if (!this.config.experimentalModelControls || this.#recordingClosing) return { actions: [], unavailableReason: "unsupported_identity" };
    const device = this.#devices.get(serial);
    const route = device ? ppcsStreamRoute(device, this.#devices) : null;
    if (!device) return { actions: [], unavailableReason: "unsupported_identity" };
    if (!route || !route.peer.p2pDid || !route.peer.p2pConnection) return { actions: [], unavailableReason: "direct_route_unavailable" };
    const accountId = device.adminUserId;
    if (!accountId) return { actions: [], unavailableReason: "owner_account_required" };
    const actions = modelControlTrialActions(this.#modelTrialRoute(device, route)).filter(action =>
      action !== "s100Read" || (this.config.apiAuthenticationConfigured
        && route.peer.adminUserId === accountId && this.#client.isAuthenticatedUser(accountId)));
    if (!actions.length) return { actions: [], unavailableReason: "unsupported_identity" };
    if (device.model === "T8425" && (!this.config.apiAuthenticationConfigured
      || route.peer.adminUserId !== device.adminUserId || !this.#client.isAuthenticatedUser(device.adminUserId))) {
      return { actions: [], unavailableReason: "owner_account_required" };
    }
    if (device.model === "T814X" && device.deviceType === 10037) {
      if (!this.config.apiAuthenticationConfigured || route.peer.adminUserId !== device.adminUserId
        || !this.#client.isAuthenticatedUser(device.adminUserId)) return { actions: [], unavailableReason: "owner_account_required" };
      if (!this.#c37ControlRouteReady(device)) return { actions: [], unavailableReason: "connection_key_unavailable" };
    }
    if (device.model === "T8110" && device.deviceType === 10035 && !this.#c35LightRouteReady(device)) {
      return { actions: [], unavailableReason: "owner_account_required" };
    }
    if (actions.includes("manualLight") && (route.peer.adminUserId !== device.adminUserId
      || !this.#client.isAuthenticatedUser(device.adminUserId)
      || route.homeBaseAttached && [...this.#devices.values()].filter(row => row.parentSerial === route.peer.serial && row.channel === device.channel).length !== 1)) {
      return { actions: [], unavailableReason: "owner_account_required" };
    }
    if (actions.includes("alarmState")) {
      const dsk = this.#dskKeys.get(route.peer.serial);
      if (!this.config.apiAuthenticationConfigured || route.peer.adminUserId !== device.adminUserId
        || !this.#client.isAuthenticatedUser(device.adminUserId)) return { actions: [], unavailableReason: "owner_account_required" };
      if (!dsk?.key || dskKeyNeedsRefresh(dsk)) return { actions: [], unavailableReason: "connection_key_unavailable" };
    }
    return { actions };
  }

  /** Own the cached-key read experiment without publishing security state. */
  async #performAlarmStateRead(serial: string): Promise<AlarmStateTrialResult> {
    const unavailable: AlarmStateTrialResult = { outcome: "unavailable", frames: 0, parseStage: "none", keyReady: false };
    let result: AlarmStateTrialResult = unavailable;
    let session: FirstPartyPpcsSession | null = null;
    let release: (() => void) | undefined;
    let peerSerial: string | undefined;
    try {
      if (!this.modelControlTrials(serial).includes("alarmState")) return unavailable;
      const device = this.#devices.get(serial)!;
      const route = ppcsStreamRoute(device, this.#devices)!;
      const peer = route.peer, generation = this.#startupGeneration;
      const dsk = this.#dskKeys.get(peer.serial);
      const maps = [this.#cameraOperations, this.#cameraCapabilityOperations, this.#streamingQualityOperations,
        this.#audioRecordingOperations, this.#motionOperations, this.#nightVisionOperations, this.#guardModeOperations,
        this.#lightOperations, this.#panControlOperations, this.#cameraSirenOperations];
      const related = [...this.#devices.values()].filter(row => (row.parentSerial || row.serial) === peer.serial || row.serial === peer.serial);
      if (!dsk?.key || dskKeyNeedsRefresh(dsk) || this.#localMotionAborters.size || this.#trialPeers.has(peer.serial)
        || this.#recordingPeerReserved(serial) || this.#stationOperations.has(peer.serial)
        || related.some(row => this.#ppcsStreams.has(row.serial) || this.#streamStarts.has(row.serial)
          || maps.some(map => map.has(row.serial)))) return unavailable;
      release = this.#reserveTrialPeer(peer.serial); peerSerial = peer.serial;
      const current = (): void => {
        const live = this.#devices.get(serial), livePeer = this.#devices.get(peer.serial);
        if (this.#recordingClosing || generation !== this.#startupGeneration || !live || !livePeer
          || inventoryBindingChanged(device, live) || inventoryBindingChanged(peer, livePeer)
          || livePeer.p2pDid !== peer.p2pDid || livePeer.p2pConnection !== peer.p2pConnection) throw new AlarmReadRouteChangedError();
      };
      session = new FirstPartyPpcsSession({ stationSerial: peer.serial, p2pDid: peer.p2pDid!, appConnection: peer.p2pConnection!,
        localAddress: homeBaseLocalAddress(peer, this.config.homeBaseLocalAddresses ?? []), dskKey: dsk.key, channel: 0, cameraModel: "T8170", accountId: device.adminUserId!,
        homeBaseAttached: false, purpose: "control", modelControlTrial: true, maxSeconds: 40,
        resolveCipherKey: cipherId => this.#resolveCipherKey(cipherId, peer) });
      this.#trialSessions.set(peer.serial, session);
      await session.start(); current();
      const observed = await session.readT8170AlarmState(); current();
      result = observed;
      return result;
    } catch (error) {
      if (error instanceof AlarmReadRouteChangedError) throw error;
      return unavailable;
    } finally {
      logger.info("model_control_trial_result", `Model control trial: model=T8170 action=alarmState outcome=${result.outcome}`);
      session?.close();
      if (peerSerial && this.#trialSessions.get(peerSerial) === session) this.#trialSessions.delete(peerSerial);
      release?.();
    }
  }

  /** Own one peer exclusively for an explicit trial, publishing only fresh native state. */
  async performModelControlTrial(serial: string, input: ModelControlTrial, signal?: AbortSignal): Promise<ModelControlTrialResult> {
    this.#assertRtcPreparationIdle();
    this.#assertLegacyCamera(serial);
    const request = parseModelControlTrial(input);
    if (request.action === "alarmState") return await this.#performAlarmStateRead(serial);
    if (request.action === "manualLight") return await this.#performManualLightTrial(serial, request, signal);
    if (!this.modelControlTrials(serial).includes(request.action)) throw new Error("Experimental model control is unavailable");
    const device = this.#devices.get(serial)!;
    const route = ppcsStreamRoute(device, this.#devices)!;
    const peer = route.peer;
    if (device.model === "T8425" && request.action === "ptz") return await this.#performT8425DirectionTrial(serial, request, signal);
    const activeSiren = this.#trialSirenStops.get(peer.serial);
    if (request.action === "siren" && !request.enabled && activeSiren?.cameraId === serial) {
      try {
        await activeSiren.stop().finally(() => activeSiren.finished);
        logger.info("model_control_trial_result", `Model control trial: model=${safeLogModel(device.model)} action=siren outcome=acknowledged physical_confirmation_required=true`);
        return { outcome: "acknowledged", physicalConfirmationRequired: true, stoppedEarly: true };
      } catch (error) {
        const failure = error instanceof S100SirenTrialError ? error : new S100SirenTrialError(["session_prepare"]);
        logger.warn("model_control_trial_failed", `Model control trial failed: model=${safeLogModel(device.model)} action=siren stages=${failure.stages.join(",")}`);
        throw failure;
      }
    }
    const controlMaps = [this.#cameraOperations, this.#cameraCapabilityOperations, this.#streamingQualityOperations,
      this.#audioRecordingOperations, this.#motionOperations, this.#nightVisionOperations, this.#guardModeOperations,
      this.#lightOperations, this.#panControlOperations, this.#cameraSirenOperations];
    const related = [...this.#devices.values()].filter(row => (row.parentSerial || row.serial) === peer.serial || row.serial === peer.serial);
    if (this.#localMotionAborters.size || this.#trialPeers.has(peer.serial) || this.#recordingPeerReserved(serial)
      || this.#stationOperations.has(peer.serial) || related.some(row => this.#ppcsStreams.has(row.serial)
        || controlMaps.some(map => map.has(row.serial)))) throw new Error("Stop live view and wait for other device operations before a control trial");
    const releaseTrialPeer = this.#reserveTrialPeer(peer.serial);
    let session: FirstPartyPpcsSession | null = null;
    let finishSiren: (() => void) | undefined;
    let sirenSetupStage: S100SirenFailureStage = "session_key";
    let failureStage: ModelControlTrialFailureStage = "session_key";
    const abortRead = (): void => { if (request.action === "spotlightState") session?.close(); };
    if (request.action === "spotlightState") signal?.addEventListener("abort", abortRead, { once: true });
    const checkOwnership = () => {
      const current = this.#devices.get(serial);
      const currentPeer = this.#devices.get(peer.serial);
      const ownerLost = request.action === "s100Read" && (!device.adminUserId
        || !this.#client.isAuthenticatedUser(device.adminUserId));
      if (ownerLost || this.#recordingClosing || !current || !currentPeer || inventoryBindingChanged(device, current)
        || inventoryBindingChanged(peer, currentPeer) || currentPeer.p2pDid !== peer.p2pDid
        || currentPeer.p2pConnection !== peer.p2pConnection
        || (device.model === "T8110" && device.deviceType === 10035 && (signal?.aborted || !this.#c35LightRouteReady(current)))
        || (device.model === "T814X" && device.deviceType === 10037 && (signal?.aborted || !this.#c37ControlRouteReady(current)))) {
        if (request.action === "sirenConnection" || request.action === "s100Read") throw new S100SirenTrialError(["session_prepare"]);
        throw new Error("Model control route changed or closed");
      }
    };
    try {
      const dsk = await this.#dskKey(peer.serial);
      checkOwnership();
      if (!dsk || !peer.p2pDid || !peer.p2pConnection || device.channel === null || !device.adminUserId) {
        throw new Error("Model control session keys unavailable");
      }
      sirenSetupStage = "session_connect";
      failureStage = "session_connect";
      session = new FirstPartyPpcsSession({ stationSerial: peer.serial, p2pDid: peer.p2pDid,
        appConnection: peer.p2pConnection, localAddress: homeBaseLocalAddress(peer, this.config.homeBaseLocalAddresses ?? []), dskKey: dsk.key,
        channel: device.channel, cameraModel: device.model, cameraDeviceType: device.deviceType, accountId: device.adminUserId,
        homeBaseAttached: route.homeBaseAttached, purpose: "control", modelControlTrial: true, maxSeconds: 40,
        resolveCipherKey: cipherId => this.#resolveCipherKey(cipherId, peer),
        ...(["siren", "sirenConnection"].includes(request.action)
          ? { resolveCipherKeyOutcome: (cipherId: number) => this.#resolveCipherKeyOutcome(cipherId, peer) } : {}) });
      this.#trialSessions.set(peer.serial, session);
      await session.start();
      sirenSetupStage = "session_prepare";
      failureStage = "session_prepare";
      checkOwnership();
      const owned = session;
      const profile = this.#modelTrialRoute(device, route);
      let result: ModelControlTrialResult;
      if (request.action === "spotlightState") {
        failureStage = "initial_read";
        const params = await owned.readCameraInfo(device.model === "T8110" ? "c35-spotlight-state" : undefined);
        checkOwnership();
        const value = safeInventoryReads(params, device.deviceType, device.model,
          !route.homeBaseAttached && device.channel === 0).spotlightEnabled;
        if (typeof value !== "boolean") throw new CameraInfoReadError("setting_missing");
        result = { outcome: "reported", readOnly: true, spotlightEnabled: value };
      } else if (request.action === "s100Read") {
        sirenSetupStage = "legacy_read";
        await owned.readCameraInfo("s100-legacy");
        checkOwnership();
        result = { outcome: "prepared", physicalConfirmationRequired: true };
      } else if (request.action === "sirenConnection") {

        // HTTP cancellation cannot authorize a stop or sound command. Provider shutdown closes the session.
        await owned.prepareS100SirenTrial(profile, false);
        checkOwnership();
        result = { outcome: "prepared", physicalConfirmationRequired: true };
      } else if (request.action === "siren") {
        const transport = await owned.prepareS100SirenTrial(profile, request.enabled);
        checkOwnership();
        const controller = new AbortController();
        const stop = () => { controller.abort(); return transport.stop(); };
        const finished = new Promise<void>(resolve => { finishSiren = resolve; });
        this.#trialSirenStops.set(peer.serial, { cameraId: serial, stop, finished });
        result = await runS100SirenTrial(transport, request.enabled, controller.signal, checkOwnership);
      } else {
        result = await runModelControlTrial({
          read: async () => {
            const params = await owned.readCameraInfo();
            checkOwnership();
            return safeInventoryReads(params, device.deviceType, device.model, !route.homeBaseAttached && device.channel === 0);
          },
          write: async value => { checkOwnership(); await owned.writeModelControlTrial(value, profile, checkOwnership); },
        }, request, checkOwnership, error => error instanceof CameraControlAcknowledgementTimeoutError,
        stage => { failureStage = stage; });
      }
      if (request.action === "motion" || request.action === "spotlight") {
        const field = request.action === "motion" ? "motionDetectionEnabled" : "spotlightEnabled";
        this.#liveDeviceReads.set(serial, { ...this.#liveDeviceReads.get(serial), [field]: request.enabled });
        const current = this.#devices.get(serial)!;
        const refreshed = { ...current, reads: { ...current.reads, [field]: request.enabled } };
        this.#devices.set(serial, refreshed);
        this.#events?.camera(this.#cameraIdentity(refreshed));
      }
      if (request.action === "spotlightState") {
        logger.info("model_control_read_result", `Model state read: model=${safeLogModel(device.model)} action=spotlightState outcome=reported read_only=true`);
      } else logger.info("model_control_trial_result", `Model control trial: model=${safeLogModel(device.model)} action=${request.action} outcome=${result.outcome} physical_confirmation_required=true`);
      return result;
    } catch (error) {
      const s100 = request.action === "siren" || request.action === "sirenConnection" || request.action === "s100Read";
      const stages = error instanceof S100SirenTrialError ? error.stages : [sirenSetupStage];
      const readReason = request.action === "s100Read" && sirenSetupStage === "legacy_read"
        || (!s100 && ["initial_read", "confirmation_read"].includes(failureStage))
        ? ` ${cameraInfoFailureDiagnostic(error)}` : "";
      logger.warn("model_control_trial_failed", `Model control trial failed: model=${safeLogModel(device.model)} action=${request.action}${s100 ? ` stages=${stages.join(",")}` : ` stage=${failureStage}${readReason}`}`);
      if (s100) throw new S100SirenTrialError(stages, request.action !== "siren");
      if (request.action === "spotlightState") return { outcome: "unavailable", readOnly: true, reason: cameraInfoFailureReason(error) };
      throw error;
    } finally {
      if (request.action === "spotlightState") signal?.removeEventListener("abort", abortRead);
      session?.close();
      this.#trialSirenStops.delete(peer.serial);
      this.#trialSessions.delete(peer.serial);
      releaseTrialPeer();
      finishSiren?.();
    }
  }

  /** Own a single explicit standalone floodlight move without publishing position or retrying it. */
  async #performT8425DirectionTrial(serial: string, request: Extract<ModelControlTrial, { action: "ptz" }>,
    signal?: AbortSignal): Promise<ModelControlTrialResult> {
    const unknown = (): Error => new Error("Movement test did not confirm the camera position. Check it and restore the original view in Eufy before trying again.");
    if (!this.modelControlTrials(serial).includes("ptz") || signal?.aborted) throw unknown();
    const device = this.#devices.get(serial)!;
    const route = ppcsStreamRoute(device, this.#devices)!;
    const peer = route.peer;
    const controls = [this.#cameraOperations, this.#cameraCapabilityOperations, this.#streamingQualityOperations,
      this.#audioRecordingOperations, this.#motionOperations, this.#nightVisionOperations, this.#guardModeOperations,
      this.#lightOperations, this.#panControlOperations, this.#cameraSirenOperations];
    if (this.#localMotionAborters.size || this.#trialPeers.has(peer.serial) || this.#recordingPeerReserved(serial)
      || this.#stationOperations.has(peer.serial) || this.#ppcsStreams.has(serial) || this.#streamStarts.has(serial)
      || controls.some(map => map.has(serial))) throw new Error("Stop live view and wait for other device operations before a movement test");
    const controller = new AbortController(), generation = this.#startupGeneration;
    const release = this.#reserveTrialPeer(peer.serial);
    this.#manualControlAborters.set(peer.serial, controller);
    let session: FirstPartyPpcsSession | null = null;
    let stage: ModelControlTrialFailureStage = "session_key";
    const abort = (): void => { controller.abort(); session?.close(); };
    const deadline = setTimeout(abort, 60_000);
    signal?.addEventListener("abort", abort, { once: true });
    const valid = (rows: readonly MegaInventoryDevice[]): boolean => {
      const matches = rows.filter(row => row.serial === serial);
      const fresh = matches[0];
      return matches.length === 1 && !!fresh && !inventoryBindingChanged(device, fresh)
        && fresh.p2pDid === peer.p2pDid && fresh.p2pConnection === peer.p2pConnection
        && fresh.adminUserId === device.adminUserId;
    };
    const current = (): void => {
      if (controller.signal.aborted || signal?.aborted || this.#recordingClosing || generation !== this.#startupGeneration
        || (session !== null && session.stats.closeReason !== "open")
        || !this.#client.isAuthenticatedUser(device.adminUserId!) || !valid([...this.#devices.values()])) throw unknown();
    };
    const owned = async <T>(operation: () => Promise<T>): Promise<T> => {
      current();
      let cancel!: () => void;
      const cancelled = new Promise<never>((_resolve, reject) => {
        cancel = () => reject(unknown()); controller.signal.addEventListener("abort", cancel, { once: true });
        if (controller.signal.aborted) cancel();
      });
      try { const result = await Promise.race([operation(), cancelled]); current(); return result; }
      finally { controller.signal.removeEventListener("abort", cancel); }
    };
    const fresh = async (): Promise<void> => {
      const inventory = await owned(() => this.#client.inventory(controller.signal));
      if (inventory.devices.filter(row => row.device_sn === serial).length !== 1
        || !valid(parseMegaInventory(inventory))) throw unknown();
    };
    try {
      await fresh();
      const dsk = await owned(() => this.#dskKey(peer.serial));
      if (!dsk) throw unknown();
      stage = "session_connect";
      session = new FirstPartyPpcsSession({ stationSerial: peer.serial, p2pDid: peer.p2pDid!, appConnection: peer.p2pConnection!,
        localAddress: homeBaseLocalAddress(peer, this.config.homeBaseLocalAddresses ?? []), dskKey: dsk.key, channel: 0, cameraModel: "T8425", accountId: device.adminUserId!,
        homeBaseAttached: false, purpose: "control", modelControlTrial: true, maxSeconds: 40,
        resolveCipherKey: id => this.#resolveCipherKey(id, peer) });
      this.#trialSessions.set(peer.serial, session);
      session.output.once("end", abort); session.output.resume();
      await owned(() => session!.start());
      stage = "session_prepare";
      await fresh();
      stage = "write";
      await owned(() => session!.writeModelControlTrial(request, this.#modelTrialRoute(device, route), current));
      logger.info("model_control_trial_result", "Model control trial: model=T8425 action=ptz outcome=acknowledged physical_confirmation_required=true");
      return { outcome: "acknowledged", physicalConfirmationRequired: true };
    } catch {
      logger.warn("model_control_trial_failed", `Model control trial failed: model=T8425 action=ptz stage=${stage}`);
      throw unknown();
    } finally {
      clearTimeout(deadline); signal?.removeEventListener("abort", abort);
      session?.output.removeListener("end", abort); controller.abort(); session?.close();
      try { await session?.waitUntilClosed(); }
      finally {
        if (this.#trialSessions.get(peer.serial) === session) this.#trialSessions.delete(peer.serial);
        this.#manualControlAborters.delete(peer.serial); release();
      }
    }
  }

  /** Read only reply IDs and labels, retaining no private audio paths. */
  getQuickResponses(serial: string): Promise<readonly DoorbellQuickResponse[]> {
    return this.#quickResponseOperation(serial);
  }

  /** Recheck current saved slots and play once, never retrying an uncertain result. */
  async playQuickResponse(serial: string, id: number): Promise<void> {
    this.#assertRtcPreparationIdle();
    if (!validQuickResponseId(id)) throw new Error("Saved reply is unavailable");
    await this.#quickResponseOperation(serial, id);
  }

  /** Own one finite peer reservation through fresh admission, dispatch and awaited disconnect. */
  async #quickResponseOperation(serial: string, id?: number): Promise<readonly DoorbellQuickResponse[]> {
    this.#assertRtcPreparationIdle();
    const device = this.#devices.get(serial), generation = this.#startupGeneration;
    const route = device ? ppcsStreamRoute(device, this.#devices) : null, peer = route?.peer;
    const binding = this.#client.authenticatedBinding();
    let stage = "admission";
    const failure = (): Error => new Error(`Quick response unavailable: stage=${stage}. Playback outcome may be unknown. Do not retry automatically.`);
    if (!this.config.experimentalModelControls || !this.config.apiAuthenticationConfigured || !device || !route || !peer
      || !isQuickResponseRoute(this.#modelTrialRoute(device, route)) || !binding || !binding()
      || !device.adminUserId || peer.adminUserId !== device.adminUserId || this.#recordingClosing
      || !isPpcsRouteReady(device, this.#devices, new Set(this.#dskKeys.keys()))) throw failure();
    stage = "busy";
    const controls = [this.#cameraOperations, this.#cameraCapabilityOperations, this.#streamingQualityOperations,
      this.#audioRecordingOperations, this.#motionOperations, this.#nightVisionOperations, this.#guardModeOperations,
      this.#lightOperations, this.#panControlOperations, this.#cameraSirenOperations];
    const related = [...this.#devices.values()].filter(row => row.serial === peer.serial || row.parentSerial === peer.serial);
    if (this.#localMotionAborters.size || this.#trialPeers.has(peer.serial) || this.#recordingPeerReserved(serial)
      || this.#stationOperations.has(peer.serial) || related.some(row => this.#ppcsStreams.has(row.serial)
        || this.#streamStarts.has(row.serial) || controls.some(map => map.has(row.serial)))) throw failure();
    const release = this.#reserveTrialPeer(peer.serial), controller = new AbortController();
    this.#manualControlAborters.set(peer.serial, controller);
    let session: FirstPartyPpcsSession | null = null;
    const abort = (): void => { controller.abort(); session?.close(); };
    const deadline = setTimeout(abort, 60_000);
    const valid = (rows: readonly MegaInventoryDevice[]): boolean => {
      const child = rows.filter(row => row.serial === serial), parent = rows.filter(row => row.serial === peer.serial);
      return child.length === 1 && parent.length === 1
        && rows.filter(row => row.parentSerial === peer.serial && row.channel === device.channel).length === 1
        && !inventoryBindingChanged(device, child[0]!) && !inventoryBindingChanged(peer, parent[0]!)
        && parent[0]!.p2pDid === peer.p2pDid && parent[0]!.p2pConnection === peer.p2pConnection
        && child[0]!.adminUserId === device.adminUserId && parent[0]!.adminUserId === device.adminUserId;
    };
    const current = (): void => {
      if (controller.signal.aborted || this.#recordingClosing || generation !== this.#startupGeneration
        || session !== null && session.stats.closeReason !== "open" || !binding() || !valid([...this.#devices.values()])) throw failure();
    };
    const owned = async <T>(operation: () => Promise<T>): Promise<T> => {
      current();
      let cancel!: () => void;
      const cancelled = new Promise<never>((_resolve, reject) => {
        cancel = () => reject(failure()); controller.signal.addEventListener("abort", cancel, { once: true });
        if (controller.signal.aborted) cancel();
      });
      try { const result = await Promise.race([operation(), cancelled]); current(); return result; }
      finally { controller.signal.removeEventListener("abort", cancel); }
    };
    const fresh = async (): Promise<void> => {
      const inventory = await owned(() => this.#client.inventory(controller.signal));
      if (inventory.devices.filter(row => row.device_sn === serial).length !== 1
        || inventory.devices.filter(row => row.device_sn === peer.serial).length !== 1 || !valid(parseMegaInventory(inventory))) throw failure();
    };
    try {
      stage = "inventory"; await fresh();
      stage = "session_key";
      const dsk = await owned(() => this.#dskKey(peer.serial));
      if (!dsk) throw failure();
      session = new FirstPartyPpcsSession({ stationSerial: peer.serial, p2pDid: peer.p2pDid!, appConnection: peer.p2pConnection!,
        localAddress: homeBaseLocalAddress(peer, this.config.homeBaseLocalAddresses ?? []), dskKey: dsk.key, channel: device.channel!, cameraModel: device.model,
        stationModel: peer.model, accountId: device.adminUserId!, homeBaseAttached: true, purpose: "control",
        maxSeconds: 60, resolveCipherKey: key => this.#resolveCipherKey(key, peer) });
      this.#trialSessions.set(peer.serial, session); session.output.once("end", abort); session.output.resume();
      stage = "connect"; await owned(() => session!.start());
      stage = "inventory"; await fresh();
      stage = "list";
      const replies = await owned(() => session!.queryQuickResponses());
      if (id !== undefined) {
        if (!replies.some(reply => reply.id === id)) throw failure();
        stage = "inventory"; await fresh();
        stage = "playback"; await owned(() => session!.playQuickResponse(id, current));
      }
      return replies;
    } catch (error) {
      const reason = error instanceof QuickResponseListError ? error.reason : "unspecified";
      logger.warn("doorbell_quick_response_failed", `Quick response failed: stage=${stage} reason=${reason} playback_requested=${id !== undefined}${ppcsQueryEvidenceSummary(error instanceof QuickResponseListError ? error.query : undefined)}`);
      throw failure();
    } finally {
      clearTimeout(deadline); session?.output.removeListener("end", abort); controller.abort();
      try { session?.close(); await session?.waitUntilClosed(); }
      finally {
        if (this.#trialSessions.get(peer.serial) === session) this.#trialSessions.delete(peer.serial);
        this.#manualControlAborters.delete(peer.serial); release();
      }
    }
  }

  /** Own one opt-in manual-light write and its cleanup without claiming reported or physical light state. */
  async #performManualLightTrial(serial: string, request: Extract<ModelControlTrial, { action: "manualLight" }>,
    signal?: AbortSignal): Promise<ModelControlTrialResult> {
    let stage: S120LightFailureStage = "admission", failedStage: S120LightFailureStage | undefined;
    let writeAttempted = false, acknowledgementReceived = false;
    let busyReason: ManualLightBusyReason | undefined;
    let session: FirstPartyPpcsSession | null = null;
    const unknown = (): Error => new S120LightTrialError(stage, writeAttempted, acknowledgementReceived,
      false, session?.controlReceiptEvidence(), busyReason);
    const device = this.#devices.get(serial);
    const route = device ? ppcsStreamRoute(device, this.#devices) : null;
    const peer = route?.peer;
    if (!this.config.experimentalModelControls || !device || !peer || !route
      || !modelControlTrialActions(this.#modelTrialRoute(device, route)).includes("manualLight")
      || !device.adminUserId || device.adminUserId !== peer.adminUserId
      || !this.#client.isAuthenticatedUser(device.adminUserId) || signal?.aborted || this.#recordingClosing
      || !isPpcsRouteReady(device, this.#devices, new Set(this.#dskKeys.keys()))) throw unknown();
    stage = "busy";
    const controls = [this.#cameraOperations, this.#cameraCapabilityOperations, this.#streamingQualityOperations,
      this.#audioRecordingOperations, this.#motionOperations, this.#nightVisionOperations, this.#guardModeOperations,
      this.#lightOperations, this.#panControlOperations, this.#cameraSirenOperations];
    const related = [...this.#devices.values()].filter(row => row.serial === peer.serial || row.parentSerial === peer.serial);
    busyReason = this.#localMotionAborters.size ? "local_motion" : this.#trialPeers.has(peer.serial) ? "trial"
      : this.#recordingPeerReserved(serial) ? "recording" : this.#stationOperations.has(peer.serial) ? "station"
      : related.some(row => this.#ppcsStreams.has(row.serial)) ? "stream"
      : related.some(row => this.#streamStarts.has(row.serial)) ? "stream_start"
      : related.some(row => controls.some(map => map.has(row.serial))) ? "control" : undefined;
    if (busyReason) throw unknown();
    const controller = new AbortController(), generation = this.#startupGeneration;
    const releaseTrialPeer = this.#reserveTrialPeer(peer.serial); this.#manualControlAborters.set(peer.serial, controller);
    const abort = (): void => { controller.abort(); session?.close(); };
    const deadline = setTimeout(abort, 60_000);
    signal?.addEventListener("abort", abort, { once: true });
    const valid = (rows: readonly MegaInventoryDevice[]): boolean => {
      const child = rows.filter(row => row.serial === serial), parent = rows.filter(row => row.serial === peer.serial);
      return child.length === 1 && parent.length === 1
        && (route.homeBaseAttached
          ? rows.filter(row => row.parentSerial === peer.serial && row.channel === device.channel).length === 1
          : child[0]!.serial === parent[0]!.serial)
        && !inventoryBindingChanged(device, child[0]!) && !inventoryBindingChanged(peer, parent[0]!)
        && parent[0]!.p2pDid === peer.p2pDid && parent[0]!.p2pConnection === peer.p2pConnection
        && child[0]!.adminUserId === device.adminUserId && parent[0]!.adminUserId === device.adminUserId;
    };
    const current = (): void => {
      if (controller.signal.aborted || signal?.aborted || this.#recordingClosing || generation !== this.#startupGeneration
        || (session !== null && session.stats.closeReason !== "open") || !this.#client.isAuthenticatedUser(device.adminUserId!) || !valid([...this.#devices.values()])) throw unknown();
    };
    const owned = async <T>(operation: () => Promise<T>): Promise<T> => {
      current();
      let cancel!: () => void;
      const cancelled = new Promise<never>((_resolve, reject) => {
        cancel = () => reject(unknown()); controller.signal.addEventListener("abort", cancel, { once: true });
        if (controller.signal.aborted) cancel();
      });
      try { const result = await Promise.race([operation(), cancelled]); current(); return result; }
      finally { controller.signal.removeEventListener("abort", cancel); }
    };
    const fresh = async (): Promise<void> => {
      const inventory = await owned(() => this.#client.inventory(controller.signal));
      if (inventory.devices.filter(row => row.device_sn === serial).length !== 1
        || inventory.devices.filter(row => row.device_sn === peer.serial).length !== 1
        || !valid(parseMegaInventory(inventory))) throw unknown();
    };
    try {
      stage = "initial_inventory";
      await fresh();
      stage = "session_key";
      const dsk = await owned(() => this.#dskKey(peer.serial));
      if (!dsk) throw unknown();
      session = new FirstPartyPpcsSession({ stationSerial: peer.serial, p2pDid: peer.p2pDid!, appConnection: peer.p2pConnection!,
        localAddress: homeBaseLocalAddress(peer, this.config.homeBaseLocalAddresses ?? []), dskKey: dsk.key, channel: device.channel!, cameraModel: device.model,
        stationModel: peer.model, accountId: device.adminUserId!, homeBaseAttached: route.homeBaseAttached, purpose: "control",
        modelControlTrial: true, maxSeconds: 40, resolveCipherKey: id => this.#resolveCipherKey(id, peer) });
      this.#trialSessions.set(peer.serial, session); session.output.once("end", abort); session.output.resume();
      stage = "session_connect";
      await owned(() => session!.start());
      stage = "session_inventory";
      await fresh();
      stage = "write_prepare";
      await owned(async () => {
        await session!.writeModelControlTrial(request, this.#modelTrialRoute(device, route), current, () => {
          writeAttempted = true; stage = "write_receipt";
        });
        acknowledgementReceived = true;
      });
      current();
      logger.info("model_control_trial_result", `Model control trial: model=${safeLogModel(device.model)} action=manualLight outcome=acknowledged physical_confirmation_required=true`);
      return { outcome: "acknowledged", physicalConfirmationRequired: true };
    } catch {
      failedStage = stage;
      throw unknown();
    } finally {
      clearTimeout(deadline); signal?.removeEventListener("abort", abort);
      session?.output.removeListener("end", abort); controller.abort();

      // A peer remains busy while its local disconnect is still retiring.
      try { session?.close(); await session?.waitUntilClosed(); }
      catch { throw new S120LightTrialError(failedStage ?? "cleanup", writeAttempted, acknowledgementReceived,
        true, session?.controlReceiptEvidence()); }
      finally {
        if (this.#trialSessions.get(peer.serial) === session) this.#trialSessions.delete(peer.serial);
        this.#manualControlAborters.delete(peer.serial); releaseTrialPeer();
      }
    }
  }

  /** Discovery of this trial camera does not admit preference or security writes. */
  #assertCameraControlsAdmitted(serial: string): void {
    const device = this.#devices.get(serial);
    if (device && isT8442Camera(device)) throw new Error("T8442 camera controls are not available in this trial");
  }

  #assertNoModelTrial(serial: string): void {
    const peer = this.#devices.get(serial)?.parentSerial || serial;
    if (this.#trialPeers.has(peer) || this.#trialPeers.has(serial)) throw new Error("Wait for the model control trial to finish");
  }

  #modelTrialRoute(device: MegaInventoryDevice, route: NonNullable<ReturnType<typeof ppcsStreamRoute>>): ModelControlRoute {
    return { model: device.model, deviceType: device.deviceType, channel: device.channel,
      homeBaseAttached: route.homeBaseAttached, peerModel: route.peer.model,
      ...(device.reads.s340LiveViewMode === undefined ? {} : { liveQualityVideoMode: device.reads.s340LiveViewMode }),
      ...(route.homeBaseAttached ? { peerDeviceType: route.peer.deviceType } : {}), selfPeer: route.peer.serial === device.serial };
  }

  /**
   * Confirm motion writes within one request budget, reserving legacy HomeBase peers.
   * T8010 controls stop media and postpone existing viewer reconnects until cleanup.
   * A caller's expiry never releases a still-running predecessor's reservation.
   */
  setCameraMotionDetection(serial: string, enabled: boolean): Promise<CameraIdentity> {
    this.#assertRtcPreparationIdle();
    this.#assertCameraControlsAdmitted(serial);
    this.#assertLegacyCamera(serial);
    this.#assertNoModelTrial(serial);
    const requested = this.#devices.get(serial);
    if (requested?.model === "T8425" || requested?.model === "T8426") {
      return this.setCameraSetting(serial, { setting: "motionDetection", value: enabled });
    }
    const requestedRoute = requested ? ppcsStreamRoute(requested, this.#devices) : null;
    const peerKey = requestedRoute?.homeBaseAttached && requestedRoute.peer.model === "T8010"
      ? requestedRoute.peer.serial : null;
    const startedAt = performance.now();
    const elapsed = { queue: 0, prepare: 0, connect: 0, write: 0, retire: 0, readback: 0, backoff: 0 };
    let phase: keyof typeof elapsed = "queue", phaseAt = startedAt;
    let failurePhase: keyof typeof elapsed | "none" = "none";
    let confirmed = false, readbackAttempts = 0, connections = 0;
    const readbackEvidence = { missingCamera: 0, missingValue: 0, differentValue: 0, bindingChanged: 0, unreconciled: 0 };
    const enterPhase = (next: keyof typeof elapsed): void => {
      const now = performance.now();
      elapsed[phase] += now - phaseAt;
      phase = next; phaseAt = now;
    };
    const previous = (peerKey ? this.#homeBaseMotionOperations.get(peerKey) : this.#motionOperations.get(serial)) ?? Promise.resolve();
    let predecessorSettled = false;
    void previous.finally(() => { predecessorSettled = true; });
    const generation = this.#startupGeneration;
    const controller = new AbortController();
    this.#motionAborters.add(controller);
    const retirements: Promise<void>[] = [];
    const result = withCameraControlDeadline(async scope => {
      await scope.wait(() => previous.catch(() => undefined));
      enterPhase("prepare");
      const current = (): void => {
        scope.signal.throwIfAborted();
        if (generation !== this.#startupGeneration || this.#recordingClosing) throw new Error("Camera motion control cancelled");
        if (requested?.model === "T8171") {
          const observed = this.#devices.get(serial);
          if (!observed || inventoryBindingChanged(requested, observed)
            || requestedRoute?.homeBaseAttached && observed.reads.t8171OutdoorMode !== false) {
            throw new Error("Camera motion route changed before confirmation");
          }
        }
      };
      current();
      if (peerKey) {
        let stationOperation: Promise<HomeBaseState> | undefined;
        while ((stationOperation = this.#stationOperations.get(peerKey))) {
          enterPhase("queue");
          await scope.wait(() => stationOperation!.catch(() => undefined));
          enterPhase("prepare");
          current();
        }
      }
      const device = this.#devices.get(serial);
      if (!device || !isSupportedMegaCamera(device)) throw new Error(`Unknown Eufy camera: ${serial}`);
      const route = ppcsStreamRoute(device, this.#devices);
      const peer = route?.peer;
      const actualPeerKey = route?.homeBaseAttached && peer?.model === "T8010" ? peer.serial : null;
      if (actualPeerKey !== peerKey) throw new Error("Camera motion route changed before dispatch");
      if (this.#recordingPeerReserved(serial)) throw new Error("Wait for recording retrieval before changing motion detection");
      this.#assertNoModelTrial(serial);
      const soloCam = (device.deviceType === 88 && device.model === "T8171" && route?.homeBaseAttached === false)
        || (device.deviceType === 10_031 && device.model === "T817L" && route?.homeBaseAttached === false);
      if (!route || !peer?.p2pDid || !peer.p2pConnection || device.channel === null || !device.adminUserId) {
        throw new Error("Camera motion detection control is unavailable for this camera");
      }
      const assertDispatchBinding = (): void => {
        current();
        const latest = this.#devices.get(serial);
        const latestPeer = latest && ppcsStreamRoute(latest, this.#devices)?.peer;
        if (!requested || !latest || inventoryBindingChanged(requested, latest)
          || !requestedRoute || !latestPeer || requestedRoute.peer.serial !== latestPeer.serial
          || inventoryBindingChanged(requestedRoute.peer, latestPeer)
          || requestedRoute.peer.p2pDid !== latestPeer.p2pDid) {
          throw new Error("Camera motion route changed before dispatch");
        }
      };
      assertDispatchBinding();
      if (device.model === "T86C1" && device.deviceType === 298 && device.reads.motionDetectionEnabled === undefined) {
        throw new Error("Wall Light Cam S4 motion control requires a reported setting");
      }
      if (device.model === "T8171" && !soloCam && !supportsAttachedT8171MotionDetection(
        device, route, isPpcsRouteReady(device, this.#devices, new Set(this.#dskKeys.keys())),
      )) throw new Error("Attached T8171 motion control requires a known HomeBase 3 motion setting");
      if (soloCam && (route.homeBaseAttached || peer.serial !== device.serial || device.channel !== 0
        || device.reads.motionDetectionEnabled === undefined)) {
        throw new Error("SoloCam motion control requires a known standalone channel-zero setting");
      }
      if (peerKey) {
        const starts = [...new Set([...this.#streamStarts.keys(), ...this.#ppcsStreams.keys()])]
          .filter(key => this.#devices.get(key)?.parentSerial === peerKey);
        for (const key of starts) await scope.wait(() => this.stopStream(key));
      } else if (soloCam) await scope.wait(() => this.stopStream(serial));
      const dsk = await scope.wait(() => this.#dskKey(peer.serial));
      current();
      if (!dsk) throw new Error("Camera motion detection control is unavailable for this camera");
      for (let operation = 0; operation < (soloCam ? 2 : 1); operation++) {
        enterPhase("prepare");
        current();
        const session = new FirstPartyPpcsSession({
          stationSerial: peer.serial, p2pDid: peer.p2pDid, appConnection: peer.p2pConnection,
          localAddress: homeBaseLocalAddress(peer, this.config.homeBaseLocalAddresses ?? []), dskKey: dsk.key, channel: device.channel, cameraModel: device.model, cameraDeviceType: device.deviceType, stationModel: peer.model,
          accountId: device.adminUserId, homeBaseAttached: route.homeBaseAttached, purpose: "control", maxSeconds: 40,
          resolveCipherKey: (cipherId: number) => this.#resolveCipherKey(cipherId, peer),
        });
        let retirement: Promise<void> | undefined;
        const retire = (): void => {
          session.close();
          if (!retirement) {
            retirement = session.waitUntilClosed();
            retirements.push(retirement);
          }
        };
        const removeCleanup = scope.onAbort(retire);
        let acknowledgementTimedOut = false;
        let dispatchBindingVerified = true;
        try {
          connections++; enterPhase("connect");
          await scope.wait(() => session.start());
          current();
          enterPhase("write");
          await scope.wait(() => {
            dispatchBindingVerified = false;
            assertDispatchBinding();
            dispatchBindingVerified = true;
            return session.writeMotionDetection(enabled, scope.dispatched, "fresh-inventory");
          });
        } catch (error) {
          current();
          if (error instanceof CameraControlAcknowledgementTimeoutError) acknowledgementTimedOut = true;
          else if (!soloCam || !dispatchBindingVerified) { failurePhase = phase; throw error; }
        } finally {
          if (scope.signal.aborted) failurePhase = phase;
          enterPhase("retire");
          removeCleanup(); retire(); await retirement;
        }

        // A pre-write HomeBase snapshot must not override fresh command confirmation.
        this.#invalidateLiveReads(serial, ["motionDetectionEnabled"]);
        for (let attempt = 0; attempt < 12; attempt++) {
          current();
          enterPhase("readback"); readbackAttempts++;
          const observed = await scope.wait(() => this.#refreshInventoryReads(true, false, "observed"));
          current();
          const row = observed.find(item => item.serial === serial);
          if (!row) readbackEvidence.missingCamera++;
          else if (inventoryBindingChanged(device, row)) readbackEvidence.bindingChanged++;
          else if (row.reads.motionDetectionEnabled === undefined) readbackEvidence.missingValue++;
          else if (row.reads.motionDetectionEnabled !== enabled) readbackEvidence.differentValue++;
          const refreshed = this.#confirmedCameraInventoryRead(observed, device, peer, "motionDetectionEnabled", enabled);
          if (!refreshed && row && !inventoryBindingChanged(device, row)
            && row.reads.motionDetectionEnabled === enabled) readbackEvidence.unreconciled++;
          if (refreshed) {
            if (acknowledgementTimedOut) logger.warn("camera_motion_acknowledgement_missing", "Camera motion detection was confirmed by fresh inventory after its acknowledgement was unavailable");
            confirmed = true;
            return this.#cameraIdentity(refreshed);
          }
          enterPhase("backoff");
          await scope.wait(() => delay(2000));
        }
      }
      failurePhase = "readback";
      throw new Error("Camera motion detection write was not confirmed by readback");
    }, controller.signal).catch((error: unknown) => {
      if (failurePhase === "none") failurePhase = phase;
      logger.warn("camera_motion_detection_failed", `Camera motion command failed: error=${safeError(error)}`);
      throw error;
    }).finally(async () => {
      await Promise.allSettled(retirements);
      enterPhase(phase);
      logger.info("camera_motion_control_timings",
        `model=${safeLogModel(requested?.model ?? "unknown")} outcome=${confirmed ? "confirmed" : "failed"} failure_phase=${failurePhase}`
        + ` total_ms=${Math.round(performance.now() - startedAt)} ${Object.entries(elapsed).map(([name, value]) => `${name}_ms=${Math.round(value)}`).join(" ")}`
        + ` connections=${connections} readback_attempts=${readbackAttempts}`
        + ` readback_missing_camera=${readbackEvidence.missingCamera} readback_missing_value=${readbackEvidence.missingValue}`
        + ` readback_different_value=${readbackEvidence.differentValue} readback_binding_changed=${readbackEvidence.bindingChanged}`
        + ` readback_unreconciled=${readbackEvidence.unreconciled}`);
      this.#motionAborters.delete(controller);
    });

    // Keep expired queue members attached to their predecessor until it retires.
    const reservation = Promise.allSettled([previous, result]).then(() => undefined);
    this.#motionOperations.set(serial, reservation);
    if (peerKey) this.#homeBaseMotionOperations.set(peerKey, reservation);
    const release = (): void => {
      if (this.#motionOperations.get(serial) === reservation) this.#motionOperations.delete(serial);
      if (peerKey && this.#homeBaseMotionOperations.get(peerKey) === reservation) this.#homeBaseMotionOperations.delete(peerKey);
    };
    void reservation.finally(release);
    return result.finally(() => {

      // Settled predecessors permit immediate reuse; expired queue members keep ownership.
      if (predecessorSettled) release();
    });
  }

  /** Return only an attached T8010 peer's current motion reservation. */
  #homeBaseMotionReservation(serial: string): Promise<void> | undefined {
    const device = this.#devices.get(serial);
    const route = device ? ppcsStreamRoute(device, this.#devices) : null;
    return route?.homeBaseAttached && route.peer.model === "T8010"
      ? this.#homeBaseMotionOperations.get(route.peer.serial) : undefined;
  }

  /** Write the model's verified audio-recording command and require fresh inventory confirmation. */
  setCameraAudioRecording(serial: string, enabled: boolean): Promise<CameraIdentity> {
    const selected = this.#devices.get(serial);
    if (selected?.model === "T8171" && ppcsStreamRoute(selected, this.#devices)?.homeBaseAttached) {
      return this.#queueAttachedT8171Setting(serial, { setting: "audioRecording", value: enabled });
    }
    this.#assertRtcPreparationIdle();
    this.#assertLegacyCamera(serial);
    this.#assertNoModelTrial(serial);
    const previous = this.#audioRecordingOperations.get(serial) ?? Promise.resolve(this.#requireCameraIdentity(serial));
    const current = previous.catch(() => this.#requireCameraIdentity(serial)).then(async () => {
      const device = this.#devices.get(serial);
      if (!device || !isSupportedMegaCamera(device)) throw new Error(`Unknown Eufy camera: ${serial}`);
      if (!((device.deviceType === 88 && device.model === "T8171") || (device.deviceType === 10_031 && device.model === "T817L"))) throw new Error("Audio recording control is unavailable for this camera");
      const route = ppcsStreamRoute(device, this.#devices);
      const peer = route?.peer;
      const dsk = peer ? await this.#dskKey(peer.serial) : null;
      if (!route || !peer?.p2pDid || !peer.p2pConnection || !dsk || device.channel === null || !device.adminUserId) {
        throw new Error("Camera audio recording control is unavailable for this camera");
      }
      if (route.homeBaseAttached || peer.serial !== device.serial || device.channel !== 0
        || device.reads.audioRecordingEnabled === undefined) {
        throw new Error("SoloCam audio recording control requires a known standalone channel-zero setting");
      }
      await this.stopStream(serial);
      for (let operation = 0; operation < 2; operation += 1) {
        const session = new FirstPartyPpcsSession({
          stationSerial: peer.serial, p2pDid: peer.p2pDid, appConnection: peer.p2pConnection,
          localAddress: homeBaseLocalAddress(peer, this.config.homeBaseLocalAddresses ?? []),
          dskKey: dsk.key, channel: device.channel, cameraModel: device.model,
          accountId: device.adminUserId, homeBaseAttached: route.homeBaseAttached, purpose: "control", maxSeconds: 40,
          resolveCipherKey: (cipherId: number) => this.#resolveCipherKey(cipherId, peer),
        });
        try {
          await session.start();
          await session.writeAudioRecording(enabled);
        } catch {

          // A failed send can still have changed the setting. Read it before retrying.
        } finally {
          session.close();
        }
        if (supportsStandaloneC31Presets(device, route, true)) {
          this.#invalidateLiveReads(serial, ["audioRecordingEnabled"]);
        }
        for (let attempt = 0; attempt < 12; attempt += 1) {
          await this.#refreshInventoryReads();
          const refreshed = this.#devices.get(serial);
          if (refreshed?.reads.audioRecordingEnabled === enabled) return this.#cameraIdentity(refreshed);
          await delay(2_000);
        }
      }
      throw new Error("Camera audio recording write was not confirmed by readback");
    }).catch((error: unknown) => {
      logger.warn("camera_audio_recording_failed", `Camera audio-recording command failed: error=${safeError(error)}`);
      throw error;
    });
    this.#audioRecordingOperations.set(serial, current);
    void current.finally(() => {
      if (this.#audioRecordingOperations.get(serial) === current) this.#audioRecordingOperations.delete(serial);
    }).catch(() => undefined);
    return current;
  }

  /** Write the admitted route's native live-quality preference and require fresh readback. */
  setCameraStreamingQuality(serial: string, quality: number, signal?: AbortSignal): Promise<CameraIdentity> {
    this.#assertRtcPreparationIdle();
    this.#assertLegacyCamera(serial);
    const selected = this.#devices.get(serial);
    if (selected?.model === "T8171" && selected.deviceType === 88
      && ppcsStreamRoute(selected, this.#devices)?.homeBaseAttached === true) {
      this.#assertNoModelTrial(serial);
      if (this.#streamingQualityOperations.has(serial)) return Promise.reject(new CameraSettingError("busy"));
      const operation = this.#setAttachedLiveQuality(serial, quality, signal);
      this.#streamingQualityOperations.set(serial, operation);
      void operation.finally(() => {
        if (this.#streamingQualityOperations.get(serial) === operation) this.#streamingQualityOperations.delete(serial);
      }).catch(() => undefined);
      return operation;
    }
    if (selected?.model === "T8170" && selected.deviceType === 48) {
      return this.setCameraSetting(serial, { setting: "streamingQuality", value: quality }, signal);
    }
    const nvr = this.#devices.get(serial);
    if (nvr && this.#nvrLiveAdmitted(nvr, this.#devices.get(nvr.parentSerial))) return this.#runNvrLiveControl(serial, { kind: "quality", value: quality }, signal);
    if (nvr?.model === "T8134" && nvr.deviceType === 63) {
      return this.setCameraSetting(serial, { setting: "streamingQuality", value: quality }, signal);
    }
    this.#assertNoModelTrial(serial);
    if (!Number.isInteger(quality) || quality < 0 || quality > 3) return Promise.reject(new Error("Unsupported streaming quality"));
    const previous = this.#streamingQualityOperations.get(serial) ?? Promise.resolve(this.#requireCameraIdentity(serial));
    const current = previous.catch(() => this.#requireCameraIdentity(serial)).then(async () => {
      const device = this.#devices.get(serial);
      if (!device || !isSupportedMegaCamera(device)) throw new Error(`Unknown Eufy camera: ${serial}`);
      const c31 = device.deviceType === 10_031 && device.model === "T817L";
      if (!(device.deviceType === 88 && device.model === "T8171") && !c31) throw new Error("Streaming quality control is unavailable for this camera");
      if (c31 && ![0, 2, 3].includes(quality)) throw new Error("Unsupported C31 streaming quality");
      const route = ppcsStreamRoute(device, this.#devices);
      const peer = route?.peer;
      const dsk = peer ? await this.#dskKey(peer.serial) : null;
      if (!route || !peer?.p2pDid || !peer.p2pConnection || !dsk || device.channel === null || !device.adminUserId) {
        throw new Error("Camera streaming quality control is unavailable for this camera");
      }
      if (!supportsStandaloneStreamingQuality(device, route, true)) {
        throw new Error("SoloCam streaming quality control requires a known standalone channel-zero setting");
      }
      await this.stopStream(serial);
      const session = new FirstPartyPpcsSession({
        stationSerial: peer.serial, p2pDid: peer.p2pDid, appConnection: peer.p2pConnection,
        localAddress: homeBaseLocalAddress(peer, this.config.homeBaseLocalAddresses ?? []),
        dskKey: dsk.key, channel: device.channel, cameraModel: device.model,
        accountId: device.adminUserId, homeBaseAttached: route.homeBaseAttached, purpose: "control", maxSeconds: 40,
        resolveCipherKey: (cipherId: number) => this.#resolveCipherKey(cipherId, peer),
      });
      try {
        await session.start();
        await session.writeStreamingQuality(quality);
      } catch {

        // A failed send can still have changed the setting. Read it before reporting failure.
      } finally {
        session.close();
      }

      // A cached local read predates this write and must not confirm it.
      const cached = this.#liveDeviceReads.get(serial);
      if (cached) {
        const { streamingQualityTier: _stale, ...remaining } = cached;
        this.#liveDeviceReads.set(serial, remaining);
      }
      const readDeadline = Date.now() + 65_000;
      for (let attempt = 0; attempt < 13 && Date.now() < readDeadline; attempt += 1) {
        await this.#refreshInventoryReads();
        const refreshed = this.#devices.get(serial);
        if (refreshed?.reads.streamingQualityTier === quality) return this.#cameraIdentity(refreshed);
        await delay(5_000);
      }
      throw new Error("Camera streaming quality write was not confirmed by readback");
    }).catch((error: unknown) => {
      logger.warn("camera_streaming_quality_failed", `Camera streaming-quality command failed: error=${safeError(error)}`);
      throw error;
    });
    this.#streamingQualityOperations.set(serial, current);
    void current.finally(() => {
      if (this.#streamingQualityOperations.get(serial) === current) this.#streamingQualityOperations.delete(serial);
    }).catch(() => undefined);
    return current;
  }

  /** Admit the owner or the observed signed-in type-1 member on both exact quality-route rows. */
  #attachedQualityMember(device: MegaInventoryDevice, peer: MegaInventoryDevice): boolean {
    if (!device.adminUserId || peer.adminUserId !== device.adminUserId) return false;
    if (this.#client.isAuthenticatedUser(device.adminUserId)) return true;
    return [device, peer].every(row => row.memberType === 1 && !!row.memberUserId
      && this.#client.isAuthenticatedUser(row.memberUserId));
  }

  /** Explain exact-route admission without exposing account or membership identities. */
  #attachedQualityAdmissionReason(device: MegaInventoryDevice): NonNullable<CameraIdentity["streamingQualityControlReason"]> {
    if (!this.config.experimentalModelControls) return "trial_disabled";
    if (!this.config.apiAuthenticationConfigured) return "api_authentication_required";
    if (this.#client.authenticatedBinding()?.() !== true) return "account_binding_unavailable";
    const route = ppcsStreamRoute(device, this.#devices);
    if (!route || !isPpcsRouteReady(device, this.#devices, new Set(this.#dskKeys.keys()))) return "route_unavailable";
    if (!isT8171SessionQualityRoute(this.#modelTrialRoute(device, route))) return "route_unsupported";
    if (!device.adminUserId || route.peer.adminUserId !== device.adminUserId) return "parent_owner_mismatch";
    if (!this.#attachedQualityMember(device, route.peer)) return "account_membership_unconfirmed";
    return "ready";
  }

  /** Require current authority without interpreting the camera's old cloud quality. */
  #attachedQualityAdmitted(device: MegaInventoryDevice): boolean {
    return this.#attachedQualityAdmissionReason(device) === "ready";
  }

  /** Borrow one live source for a correlated quality request, preserving the existing viewer. */
  async #setAttachedLiveQuality(serial: string, quality: number, external?: AbortSignal): Promise<CameraIdentity> {
    const device = this.#devices.get(serial), session = this.#ppcsStreams.get(serial);
    const route = device ? ppcsStreamRoute(device, this.#devices) : null;
    if (!device || !route || !session?.hasAttachedQualityBinding(route.peer.serial, device.channel, device.adminUserId) || !this.#attachedQualityAdmitted(device)
      || !Number.isInteger(quality) || quality < 0 || quality > 3) throw new CameraSettingError("unavailable");
    const peer = route.peer, generation = this.#startupGeneration, account = this.#client.authenticatedBinding();
    const related = [...this.#devices.values()].filter(row => row.serial === peer.serial || row.parentSerial === peer.serial);
    const controls = [this.#cameraOperations, this.#cameraCapabilityOperations, this.#streamingQualityOperations,
      this.#audioRecordingOperations, this.#motionOperations, this.#nightVisionOperations, this.#guardModeOperations,
      this.#lightOperations, this.#panControlOperations, this.#cameraSirenOperations];
    if (this.#localMotionAborters.size || this.#recordingPeerReserved(serial) || this.#stationOperations.has(peer.serial)
      || related.some(row => this.#streamStarts.has(row.serial) || controls.some(map => map.has(row.serial))
        || row.serial !== serial && this.#ppcsStreams.has(row.serial))) throw new CameraSettingError("busy");
    const signal = AbortSignal.any([external ?? new AbortController().signal, AbortSignal.timeout(25_000)]);
    const release = this.#reserveTrialPeer(peer.serial);
    const current = (): void => {
      const fresh = this.#devices.get(serial), parent = this.#devices.get(peer.serial);
      if (signal.aborted || this.#recordingClosing || !account?.()
        || !fresh || !parent || !this.#inventoryRouteCurrent(device, peer, generation)
        || fresh.memberUserId !== device.memberUserId || fresh.memberType !== device.memberType
        || parent.memberUserId !== peer.memberUserId || parent.memberType !== peer.memberType
        || this.#ppcsStreams.get(serial) !== session || !session.attachedQualityReady || !this.#attachedQualityAdmitted(fresh)) {
        throw new CameraSettingError("unavailable");
      }
    };
    try {
      current();
      const inventory = await this.#client.inventory(signal, { includeChargingDays: false }); current();
      const parsed = parseMegaInventory(inventory);
      for (const expected of [device, peer]) {
        const raw = inventory.devices.filter(row => row.device_sn === expected.serial);
        const fresh = parsed.filter(row => row.serial === expected.serial);
        if (raw.length !== 1 || !isRecord(raw[0]?.member) || raw[0].member.admin_user_id !== device.adminUserId
          || fresh.length !== 1 || inventoryBindingChanged(expected, fresh[0]!)
          || fresh[0]!.memberUserId !== expected.memberUserId || fresh[0]!.memberType !== expected.memberType) {
          throw new CameraSettingError("unavailable");
        }
      }
      if (parsed.filter(row => row.parentSerial === peer.serial && row.serial !== peer.serial && row.channel === device.channel).length !== 1) {
        throw new CameraSettingError("unavailable");
      }
      current(); await session.writeAttachedStreamingQuality(quality, signal); current();
      return this.#cameraIdentity(this.#devices.get(serial)!);
    } finally {
      release();
      const fresh = this.#devices.get(serial);
      if (fresh) this.#events?.camera(this.#cameraIdentity(fresh));
    }
  }

  /** Refresh a direct camera's known reads from its read-only parameter table. */
  refreshCameraCapabilities(serial: string): Promise<CameraIdentity> {
    this.#assertRtcPreparationIdle();
    this.#assertLegacyCamera(serial);
    const nvr = this.#devices.get(serial);
    if (nvr && this.#nvrLiveAdmitted(nvr, this.#devices.get(nvr.parentSerial))) return this.#refreshNvrLiveCapabilities(serial);
    this.#assertNoModelTrial(serial);
    const previous = this.#cameraCapabilityOperations.get(serial)
      ?? Promise.resolve(this.#requireCameraIdentity(serial));
    const current = previous.catch(() => this.#requireCameraIdentity(serial)).then(async () => {
      const device = this.#devices.get(serial);
      if (!device || !isSupportedMegaCamera(device)) throw new Error(`Unknown Eufy camera: ${serial}`);
      const route = ppcsStreamRoute(device, this.#devices);
      const peer = route?.peer;
      if (route?.homeBaseAttached && peer) {
        await this.refreshStation(peer.serial);
        return this.#cameraIdentity(this.#devices.get(serial) ?? device);
      }
      const dsk = peer ? await this.#dskKey(peer.serial) : null;
      if (!route || !peer?.p2pDid || !peer.p2pConnection || !dsk
        || device.channel === null || !device.adminUserId) {
        throw new Error("Camera capability refresh requires a ready PPCS route");
      }
      await this.stopStream(serial);
      const session = new FirstPartyPpcsSession({
        stationSerial: peer.serial,
        p2pDid: peer.p2pDid,
        appConnection: peer.p2pConnection,
        localAddress: homeBaseLocalAddress(peer, this.config.homeBaseLocalAddresses ?? []),
        dskKey: dsk.key,
        channel: device.channel,
        cameraModel: device.model,
        accountId: device.adminUserId,
        homeBaseAttached: false,
        purpose: "control",
        maxSeconds: 40,
        resolveCipherKey: (cipherId: number) => this.#resolveCipherKey(cipherId, peer),
      });
      let params;
      try {
        await session.start();
        params = await session.readCameraInfo();
      } finally {
        session.close();
      }
      const merged = this.#mergeCameraInfo(device, params);
      const identity = this.#cameraIdentity(merged);
      this.#events?.camera(identity);
      logger.info(
        "camera_capability_refresh",
        `Camera capability refresh completed: model=${safeLogModel(device.model)} param_count=${merged.paramTypes.length} guard_mode=${merged.reads.guardMode === undefined ? "not-reported" : "reported"}`,
      );
      return identity;
    }).catch((error: unknown) => {
      logger.warn("camera_capability_refresh_failed", `Camera capability refresh failed: error=${safeError(error)}`);
      throw error;
    });
    this.#cameraCapabilityOperations.set(serial, current);
    void current.finally(() => {
      if (this.#cameraCapabilityOperations.get(serial) === current) this.#cameraCapabilityOperations.delete(serial);
    }).catch(() => undefined);
    return current;
  }

  /** Set a standalone camera guard mode and require fresh local readback. */
  setCameraGuardMode(serial: string, mode: number): Promise<CameraIdentity> {
    this.#assertRtcPreparationIdle();
    this.#assertLegacyCamera(serial);
    this.#assertNoModelTrial(serial);
    if (![0, 1, 63].includes(mode)) return Promise.reject(new Error("Unsupported standalone camera guard mode"));
    const previous = this.#guardModeOperations.get(serial) ?? Promise.resolve(this.#requireCameraIdentity(serial));
    const current = previous.catch(() => this.#requireCameraIdentity(serial)).then(async () => {
      const device = this.#devices.get(serial);
      if (!device || !isSupportedMegaCamera(device) || !supportsStandaloneGuardMode(device)) {
        throw new Error("Standalone camera guard mode is not supported for this camera");
      }
      const route = ppcsStreamRoute(device, this.#devices);
      const peer = route?.peer;
      const dsk = peer ? await this.#dskKey(peer.serial) : null;
      if (!route || route.homeBaseAttached || !peer?.p2pDid || !peer.p2pConnection || !dsk
        || device.channel !== 0 || !device.adminUserId || !device.userName) {
        throw new Error("Standalone camera guard mode requires a ready direct route and account identity");
      }
      await this.stopStream(serial);
      const session = new FirstPartyPpcsSession({
        stationSerial: peer.serial, p2pDid: peer.p2pDid, appConnection: peer.p2pConnection,
        localAddress: homeBaseLocalAddress(peer, this.config.homeBaseLocalAddresses ?? []), dskKey: dsk.key, channel: device.channel,
        cameraModel: device.model, accountId: device.adminUserId,
        homeBaseAttached: false, purpose: "control", maxSeconds: 40,
      });
      try {
        await session.start();
        await session.writeStandaloneGuardMode(mode, device.userName);
        for (let attempt = 0; attempt < 6; attempt += 1) {
          await delay(1_000);
          const params = await session.readCameraInfo();
          const refreshed = this.#mergeCameraInfo(device, params);

          // Inventory values from a new binding must not confirm a write made through the old one.
          if (inventoryBindingChanged(device, refreshed)) break;
          if (refreshed.reads.guardMode === mode) return this.#cameraIdentity(refreshed);
        }
      } finally {
        session.close();
      }
      throw new Error("Standalone camera guard mode write was not confirmed by local readback");
    }).catch((error: unknown) => {
      logger.warn("camera_guard_mode_failed", `Standalone camera guard mode failed: error=${safeError(error)}`);
      throw error;
    });
    this.#guardModeOperations.set(serial, current);
    void current.finally(() => {
      if (this.#guardModeOperations.get(serial) === current) this.#guardModeOperations.delete(serial);
    }).catch(() => undefined);
    return current;
  }

  /** Write the camera family's night-vision control and publish fresh confirmed state. */
  setCameraNightVision(serial: string, mode: number, signal?: AbortSignal): Promise<CameraIdentity> {
    this.#assertRtcPreparationIdle();
    this.#assertCameraControlsAdmitted(serial);
    this.#assertLegacyCamera(serial);
    const nvr = this.#devices.get(serial);
    if (nvr && this.#nvrLiveAdmitted(nvr, this.#devices.get(nvr.parentSerial))) return this.#runNvrLiveControl(serial, { kind: "night", value: mode }, signal);
    this.#assertNoModelTrial(serial);
    if (!Number.isSafeInteger(mode) || mode < 0 || mode > 3) {
      return Promise.reject(new Error("Night vision mode must be an integer from 0 through 3"));
    }
    const previous = this.#nightVisionOperations.get(serial) ?? Promise.resolve(this.#requireCameraIdentity(serial));
    const current = previous.catch(() => this.#requireCameraIdentity(serial)).then(async () => {
      const device = this.#devices.get(serial);
      if (!device || !isSupportedMegaCamera(device)) {
        throw new Error("Night vision control is not supported for this camera");
      }
      const autoNightVision = isAutoNightVisionDoorbell(device);
      const supportedModes = autoNightVision && device.reads.autoNightVisionEnabled !== undefined
        ? [0, 1]
        : nightVisionModes(device).map(({ value }) => value);
      if (!supportedModes.includes(mode)) {
        throw new Error("The selected night vision mode is not supported for this camera");
      }
      const route = ppcsStreamRoute(device, this.#devices);
      const peer = route?.peer;
      const dsk = peer ? await this.#dskKey(peer.serial) : null;
      const standaloneNightVisionSupported = supportsStandaloneNightVision(device, route,
        isPpcsRouteReady(device, this.#devices, new Set(dsk && peer ? [peer.serial] : [])));
      const attachedDoorbellNightVisionSupported = supportsAttachedDoorbellNightVision(device, route,
        isPpcsRouteReady(device, this.#devices, new Set(dsk && peer ? [peer.serial] : [])));
      if (device.model === "T8223" && !attachedDoorbellNightVisionSupported) {
        throw new Error("C31 night vision requires a known state and ready owned HomeBase route");
      }
      if ((!route?.homeBaseAttached && !standaloneNightVisionSupported) || !peer?.p2pDid || !peer.p2pConnection || !dsk || device.channel === null || !device.adminUserId) {
        throw new Error("Night vision control requires a ready HomeBase-attached camera route");
      }

      // Closing this camera's media frees its direct peer. Consumers request a new stream.
      if (standaloneNightVisionSupported) await this.stopStream(serial);
      const session = new FirstPartyPpcsSession({
        stationSerial: peer.serial, p2pDid: peer.p2pDid, appConnection: peer.p2pConnection,
        localAddress: homeBaseLocalAddress(peer, this.config.homeBaseLocalAddresses ?? []),
        dskKey: dsk.key, channel: device.channel, cameraModel: device.model,
        accountId: device.adminUserId, homeBaseAttached: route!.homeBaseAttached, purpose: "control", maxSeconds: 40,
        ...(standaloneNightVisionSupported ? { standaloneNightVisionSupported: true } : {}),
        resolveCipherKey: (cipherId: number) => this.#resolveCipherKey(cipherId, peer),
      });
      let acknowledgementTimedOut = false;
      try {
        await session.start();
        if (attachedDoorbellNightVisionSupported) this.#invalidateLiveReads(serial, ["nightVisionMode"]);
        try {
          if (autoNightVision) await session.writeAutoNightVision(mode === 1);
          else await session.writeNightVision(mode);
        } catch (error) {
          if (!(autoNightVision && error instanceof CameraControlAcknowledgementTimeoutError)) throw error;
          acknowledgementTimedOut = true;
        }
      } finally {
        session.close();
      }
      const wallLightS4 = device.model === "T86C1" && device.deviceType === 298;
      if (wallLightS4 || supportsStandaloneC31Presets(device, route, true)) {
        this.#invalidateLiveReads(serial, ["nightVisionMode", "autoNightVisionEnabled"]);
      }
      for (let attempt = 0; attempt < 12; attempt += 1) {
        if (wallLightS4) {
          const observed = await this.#refreshInventoryReads(true, false, "observed");
          const refreshed = this.#confirmedCameraInventoryRead(observed, device, peer, "nightVisionMode", mode);
          if (refreshed) return this.#cameraIdentity(refreshed);
          await delay(2_000);
          continue;
        }
        if (autoNightVision) await this.refreshStation(peer.serial);
        else await this.#refreshInventoryReads();
        const refreshed = this.#devices.get(serial);
        const confirmed = autoNightVision
          ? refreshed?.reads.autoNightVisionEnabled === (mode === 1)
          : refreshed?.reads.nightVisionMode === mode;
        if (confirmed && refreshed) {
          if (acknowledgementTimedOut) {
            logger.warn("camera_auto_night_vision_acknowledgement_missing", "Auto night vision was confirmed by local readback after its acknowledgement timed out");
          }
          return this.#cameraIdentity(refreshed);
        }
        await delay(2_000);
      }
      throw new Error("Night vision write was not confirmed by readback");
    }).catch((error: unknown) => {
      logger.warn("camera_night_vision_failed", `Night vision command failed: error=${safeError(error)}`);
      throw error;
    });
    this.#nightVisionOperations.set(serial, current);
    void current.finally(() => {
      if (this.#nightVisionOperations.get(serial) === current) this.#nightVisionOperations.delete(serial);
    }).catch(() => undefined);
    return current;
  }

  #finalizeStream(
    serial: string,
    stream: FirstPartyPpcsSession,
    device: MegaInventoryDevice,
    route: PpcsStreamRoute | null,
  ): void {
    if (this.#ppcsStreams.get(serial) !== stream) return;

    // Keep the retiring source discoverable so a reconnect waits for its END
    // send instead of opening a competing session during local UDP cleanup.
    void stream.waitUntilClosed().then(() => {
      if (this.#ppcsStreams.get(serial) !== stream) return;
      logger.info("camera_stream_closed", ppcsStreamLogSummary(device.model, route, stream.stats));
      this.#ppcsStreams.delete(serial);
      this.#events?.streamStopped(serial);
      const fresh = this.#devices.get(serial);
      if (fresh && device.model === "T8171" && route?.homeBaseAttached) this.#events?.camera(this.#cameraIdentity(fresh));
    });
  }

  async refreshStation(serial: string): Promise<HomeBaseState> {
    this.#assertRtcPreparationIdle();
    const identity = this.#devices.get(serial);
    if (!identity || !isDiscoveredHomeBase(identity)) {
      return Promise.reject(new Error("HomeBase state read is unavailable for this station"));
    }
    let rawRead: HomeBasePpcsState | null = null;
    const station = await this.#queueStationOperation(
      serial,
      false,
      async (session) => {
        rawRead = await session.readState(true);
        return rawRead;
      },
      "discovered",
    );
    if (rawRead !== null && !this.#stationReadConfirmed.has(serial)) {
      this.#stationReadConfirmed.add(serial);
      logger.info(
        "station_state_read_ready",
        homeBaseReadLogSummary(identity.model, rawRead),
      );
    }
    return station;
  }

  async setGuardMode(serial: string, mode: number): Promise<HomeBaseState> {
    this.#assertRtcPreparationIdle();
    this.#assertNoModelTrial(serial);
    if (![0, 1, 2, 3, 4, 5, 47, 63].includes(mode)) throw new Error("Unsupported HomeBase guard mode");
    return this.#writeStationValue(serial, "guardMode", mode, (session) => session.setGuardMode(mode), "guard-mode");
  }

  async setAlarmVolume(serial: string, value: number): Promise<HomeBaseState> {
    this.#assertRtcPreparationIdle();
    this.#assertNoModelTrial(serial);
    if (!Number.isInteger(value) || value < 1 || value > 26) throw new Error("HomeBase alarm volume must be from 1 to 26");
    const hb2 = this.#devices.get(serial)?.model === "T8010";
    if (hb2 && !this.#hb2VolumeTrialReady(serial, "alarmVolume")) throw new Error("HomeBase 2 alarm volume trial unavailable");
    return this.#writeStationValue(serial, "alarmVolume", value, (session) => session.setAlarmVolume(value), hb2 ? "volume" : "managed");
  }

  async setPromptVolume(serial: string, value: number): Promise<HomeBaseState> {
    this.#assertRtcPreparationIdle();
    this.#assertNoModelTrial(serial);
    if (!Number.isInteger(value) || value < 1 || value > 26) throw new Error("HomeBase prompt volume must be from 1 to 26");
    const hb2 = this.#devices.get(serial)?.model === "T8010";
    if (hb2 && !this.#hb2VolumeTrialReady(serial, "promptVolume")) throw new Error("HomeBase 2 prompt volume trial unavailable");
    return this.#writeStationValue(serial, "promptVolume", value, (session) => session.setPromptVolume(value), hb2 ? "volume" : "managed");
  }

  async setAlarmTone(serial: string, value: number): Promise<HomeBaseState> {
    this.#assertRtcPreparationIdle();
    this.#assertNoModelTrial(serial);
    if (value !== 1 && value !== 2) throw new Error("HomeBase alarm tone must be 1 or 2");
    return this.#writeStationValue(serial, "alarmTone", value, (session) => session.setAlarmTone(value));
  }

  /** Retire startup and push synchronously before cancelling shared cloud work. */
  async close(): Promise<void> {
    this.#rtcPreparation.retire();
    this.#rtcPreparationOwner = null;
    this.#recordingClosing = true;
    this.#parameterCheck?.abort();
    ++this.#startupGeneration;
    await this.#stopProviderResources();
    this.#events = null;
  }

  /** Stop resources for either shutdown or an owned preparation, preserving cleanup ordering. */
  async #stopProviderResources(current: () => void = () => undefined): Promise<void> {
    this.#retirePictureOwners();
    if (this.#nvrModeObserver.active || !this.#nvrModeObserver.settled) {
      await this.#nvrModeObserver.close().catch(() => {
        logger.warn("nvr_mode_observer_state", "state=cleanup_failed");
      });
      current();
    }
    this.#nvrModeInventoryAt = null;
    for (const controller of this.#motionAborters) controller.abort();
    for (const entry of this.#nvrGuardEntries.values()) {
      if (entry.attempted && !entry.warned) {
        entry.warned = true;
        logger.warn("nvr_guard_trial_failed", "stage=shutdown manual_restore_required=true");
      }
      entry.controller.abort();
    }
    for (const pending of this.#streamStarts.values()) pending.cancelled = true;
    this.#streamStarts.clear();
    this.#cipherFlights.clear();
    this.#originalCipherFlights.clear();
    this.#cipherKeys.clear();
    this.#originalCipherKeys.clear();
    for (const [peer, session] of this.#trialSessions) {
      if (!this.#trialSirenStops.has(peer)) session.close();
    }
    this.#locks?.close();
    this.#locks = null;
    this.#classicLocks = [];
    this.#retireInventoryRefresh();
    const push = this.#push;
    this.#push = null;
    const closingPush = push?.close();
    if (this.#events) this.#clearNvrEffectiveModes(this.#events);
    this.#nvrModePushTimes.clear();
    try { this.#events?.eventReceiverState("stopped"); } catch {}
    for (const value of this.#nvrSettings.values()) if (value.timer) clearTimeout(value.timer);
    this.#nvrSettings.clear(); this.#nvrViews.clear(); this.#nvrMultiViewLenses.clear(); this.#nvrMultiViewRefusals.clear(); this.#nvrExplicitOwners.clear();
    await Promise.allSettled([...this.#nvrTrials.values(), ...this.#nvrOwnCalls.values()].map(call => call.release())
      .concat([...this.#nvrIdleCalls.keys()].flatMap(station => this.#hangUpNvrIdleCalls(station)))); current();
    await Promise.allSettled([...this.#doorbellTrials.values()].map(trial => trial.release())); current();
    if (this.#generalRtcTrials.size) {
      await Promise.allSettled([...this.#generalRtcTrials.values()].map(entry => entry.trial.release("shutdown"))); current();
    }
    this.#client.cancelPendingRequests();
    for (const controller of this.#localMotionAborters.values()) controller.abort();
    for (const controller of this.#manualControlAborters.values()) controller.abort();
    for (const entry of this.#nvrPowerEntries.values()) entry.controller.abort();
    for (const controller of this.#lockStatusAborters.values()) controller.abort();
    if (this.#stationRefreshTimer) clearInterval(this.#stationRefreshTimer);
    this.#stationRefreshTimer = null;
    if (this.#inventoryRefreshTimer) clearInterval(this.#inventoryRefreshTimer);
    this.#inventoryRefreshTimer = null;
    let sirenDeadline: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        Promise.allSettled([...this.#trialSirenStops.values()].map(trial => trial.stop().finally(() => trial.finished))),
        new Promise<void>(resolve => { sirenDeadline = setTimeout(resolve, 7000); }),
      ]);
    } finally { if (sirenDeadline) clearTimeout(sirenDeadline); }
    current();
    for (const session of this.#trialSessions.values()) session.close();
    await closingPush; current();
    for (const stream of this.#ppcsStreams.values()) stream.close();
    this.#ppcsStreams.clear();
    for (const session of this.#recordingSessions.values()) session.close();
    this.#recordingSessions.clear();
    this.#recordingReferences.clear();
    await Promise.allSettled(this.#stationOperations.values()); current();
    this.#stationOperations.clear();
    for (const controller of this.#cameraSirenAborters.values()) controller.abort();
    await Promise.allSettled(this.#cameraSirenOperations.values()); current();
    this.#cameraSirenOperations.clear();
    this.#cameraSirenAborters.clear();
    await Promise.allSettled(this.#cameraOperations.values()); current();
    this.#cameraOperations.clear();
    await Promise.allSettled(this.#motionOperations.values()); current();
    this.#motionOperations.clear();
    this.#homeBaseMotionOperations.clear();
    this.#motionAborters.clear();
    await Promise.allSettled(this.#lightOperations.values()); current();
    this.#lightOperations.clear();
    await Promise.allSettled(this.#panControlOperations.values()); current();
    this.#panControlOperations.clear();
    this.#pendingSensorMotionCloudConfirmations.clear();
    this.#sensorMotionClocks.clear();
    this.#liveDeviceReads.clear();
    this.#liveDeviceParamTypes.clear();
  }

  getCaptchaChallenge(): CaptchaChallenge | null {
    return this.#captchaChallenge;
  }

  isVerificationRequired(): boolean {
    return this.#verificationRequired;
  }

  async submitCaptcha(answer: string): Promise<void> {
    if (this.#rtcPreparation.gated) return this.#submitRtcPreparationChallenge("captcha", answer);
    if (!this.#captchaChallenge || !this.#events) throw new Error("No Eufy CAPTCHA is waiting for an answer");
    const generation = this.#startupGeneration;
    let result;
    try { result = await this.#client.connect(undefined, answer); }
    catch (error) {
      if (generation !== this.#startupGeneration) return;
      if (this.#client.isLoginAttemptLimitError(error)) this.#retireRejectedLoginChallenge();
      throw error;
    }
    if (generation !== this.#startupGeneration || !this.#events) return;
    if (result.state === "captcha-required") {
      this.#captchaChallenge = result.captcha ?? null;
      throw new Error("Eufy did not accept the CAPTCHA answer");
    }
    if (result.state === "verification-required") {
      this.#captchaChallenge = null;
      this.#verificationRequired = true;
      this.#events.connection("authentication-required", "Eufy sent a six-digit verification code; enter it in the add-on web interface");
      return;
    }
    this.#captchaChallenge = null;
    this.#verificationRequired = false;
    await this.#completeStartup(this.#events);
  }

  async submitVerification(code: string): Promise<void> {
    if (this.#rtcPreparation.gated) return this.#submitRtcPreparationChallenge("verification", code);
    if (!this.#verificationRequired || !this.#events) throw new Error("No Eufy verification is waiting for a code");
    const generation = this.#startupGeneration;
    let result;
    try { result = await this.#client.connect(code); }
    catch (error) {
      if (generation !== this.#startupGeneration) return;
      if (this.#client.isLoginAttemptLimitError(error)) this.#retireRejectedLoginChallenge();

      // An expired, mistyped or replaced code (26051 or 26050) leaves the
      // prompt pending; the page pairs this plain refusal with the newest-email hint.
      if (this.#client.isVerificationCodeRefusedError(error)) {
        logger.info("verification_code_refused", `Eufy refused the verification code: error=${safeError(error)}`);
        throw new Error("Eufy did not accept the verification code");
      }
      throw error;
    }
    if (generation !== this.#startupGeneration || !this.#events) return;
    if (result.state !== "authenticated") throw new Error("Eufy did not accept the verification code");
    this.#verificationRequired = false;
    await this.#completeStartup(this.#events);
  }

  /**
   * Whole seconds until another code may be requested: 60 s after the last
   * request and after the last code email this process asked for. A restored
   * verification's email time is unknown, so only the request spacing applies.
   */
  verificationCodeRequestDelaySeconds(): number {
    const emailAge = this.#client.verificationEmailAgeMilliseconds();
    const remaining = Math.max(this.#verificationCodeRequestAllowedAt - performance.now(), emailAge === null ? 0 : 60_000 - emailAge);
    return Math.max(0, Math.ceil(remaining / 1_000));
  }

  /**
   * Ask Eufy to email a replacement code. Eufy sends a code only after a login
   * without one, and neither a pending verification restored at startup nor a
   * refused code logs in again. The forced login keeps the installed device
   * identity and replaces the old limited token with the new one.
   */
  async requestVerificationCode(): Promise<void> {
    this.#assertRtcPreparationIdle();
    if (!this.#verificationRequired || !this.#events) throw new Error("No Eufy verification is waiting for a code");
    const wait = this.verificationCodeRequestDelaySeconds();
    if (wait > 0) throw new VerificationCodeCooldownError(wait);
    this.#verificationCodeRequestAllowedAt = performance.now() + 60_000;
    const generation = this.#startupGeneration;
    logger.info("verification_code_requested", "Signing in again so Eufy emails a new code");
    let result;
    try { result = await this.#client.connect(undefined, undefined, true); }
    catch (error) {
      if (generation !== this.#startupGeneration) return;
      if (this.#client.isLoginAttemptLimitError(error)) this.#retireRejectedLoginChallenge();
      throw error;
    }
    if (generation !== this.#startupGeneration || !this.#events) return;
    this.#captchaChallenge = result.state === "captcha-required" ? result.captcha ?? null : null;
    this.#verificationRequired = result.state === "verification-required";
    if (result.state === "authenticated") {
      await this.#completeStartup(this.#events);
      return;
    }
    this.#events.connection("authentication-required", result.state === "captcha-required"
      ? "Open the add-on web interface to complete Eufy's CAPTCHA"
      : "Open the add-on web interface to enter Eufy's email verification code");
  }

  #retireRejectedLoginChallenge(): void {
    this.#captchaChallenge = null;
    this.#verificationRequired = false;
    try {
      this.#events?.connection("error", "Eufy rejected repeated login attempts. Stop retrying and check the saved account configuration privately.");
    } catch {

      // Presentation failures must not replace the original cloud rejection.
    }
  }

  /** Complete only the active challenge on its original epoch and startup generation. */
  async #submitRtcPreparationChallenge(kind: "captcha" | "verification", value: string): Promise<void> {
    const owner = this.#rtcPreparationOwner;
    if (!owner || this.generalRtcPrepareStatus() !== "authentication-required"
      || (kind === "captcha" ? !this.#captchaChallenge : !this.#verificationRequired)) throw new GeneralRtcPreparationError("preparing");
    this.#assertRtcPreparationOwner(owner);
    this.#rtcPreparation.resume(owner.epoch);
    try {
      const result = await this.#client.connect(kind === "verification" ? value : undefined, kind === "captcha" ? value : undefined);
      this.#assertRtcPreparationOwner(owner);
      this.#captchaChallenge = result.state === "captcha-required" ? result.captcha ?? null : null;
      this.#verificationRequired = result.state === "verification-required";
      if (result.state !== "authenticated") {
        this.#waitRtcPreparationChallenge(owner);
        return;
      }
      await this.#finishRtcPreparation(owner);
    } catch {
      this.#failRtcPreparation(owner.epoch, owner.stage);
      throw new GeneralRtcPreparationError("preparing");
    }
  }

  /**
   * Replace generation-owned polling before startup or sign-in recovery.
   * Repeated inventory refusals back off from one to five minutes without
   * replaying authentication. A replacement startup begins a fresh retry lifetime.
   */
  async #completeStartup(events: ProviderEvents, generation = ++this.#startupGeneration, allowLoginRecovery = true, inventoryRetryAttempt = 0): Promise<void> {
    this.#retirePictureOwners();
    if (this.#stationRefreshTimer) clearInterval(this.#stationRefreshTimer);
    this.#stationRefreshTimer = null;
    if (this.#inventoryRefreshTimer) clearInterval(this.#inventoryRefreshTimer);
    this.#inventoryRefreshTimer = null;
    this.#retireInventoryRefresh();
    try { await this.#runStartup(events, generation, allowLoginRecovery); }
    catch (error) {
      if (generation !== this.#startupGeneration || this.#recordingClosing) return;
      if (!this.#client.isInventoryTemporarilyUnavailable(error)) throw error;
      events.connection("disconnected", "Eufy inventory is temporarily unavailable. The gateway will retry automatically.");
      const delay = Math.min(300_000, 60_000 * 2 ** inventoryRetryAttempt);
      logger.warn("inventory_startup_retry", `Read-only startup inventory retry scheduled: delay_seconds=${delay / 1_000}`);
      this.#startupInventoryRetry = setTimeout(() => {
        this.#startupInventoryRetry = null;
        if (generation !== this.#startupGeneration || this.#recordingClosing) return;
        void this.#completeStartup(events, generation, false, Math.min(inventoryRetryAttempt + 1, 3)).catch((failure: unknown) => {
          if (generation !== this.#startupGeneration || this.#recordingClosing) return;
          events.connection("error", "Eufy inventory startup could not complete.");
          logger.warn("inventory_startup_failed", `Inventory startup failed: error=${safeError(failure)}`);
        });
      }, delay);
      this.#startupInventoryRetry.unref?.();
    }
  }

  async #runStartup(events: ProviderEvents, generation: number, allowLoginRecovery = true): Promise<void> {
    let inventory;
    try {
      inventory = await this.#client.inventory(undefined, { allowPartial: !this.#rtcPreparationOwner });
      if (generation !== this.#startupGeneration) return;
    } catch (error) {
      if (generation !== this.#startupGeneration) return;
      if (!allowLoginRecovery || !this.#client.isSessionInvalidError(error)) throw error;
      for (const serial of this.#nvrSettings.keys()) this.#clearNvrSettings(serial);
      this.#nvrViews.clear(); this.#nvrMultiViewLenses.clear();
      logger.warn("session_invalidated", "Mega session was invalidated; signing in again");
      const auth = await this.#client.connect(undefined, undefined, true);
      if (generation !== this.#startupGeneration) return;
      if (auth.state !== "authenticated") {
        this.#captchaChallenge = auth.captcha ?? null;
        this.#verificationRequired = auth.state === "verification-required";
        const detail = auth.state === "captcha-required"
          ? "Open the add-on web interface to complete Eufy's CAPTCHA"
          : "Open the add-on web interface to enter Eufy's email verification code";
        events.connection("authentication-required", detail);
        return;
      }
      inventory = await this.#client.inventory(undefined, { allowPartial: !this.#rtcPreparationOwner });
      if (generation !== this.#startupGeneration) return;
    }
    this.#nvrObserveOwners(inventory);
    const preparation = this.#rtcPreparationOwner;
    if (preparation) {
      this.#assertRtcPreparationOwner(preparation);
      const binding = generalRtcBinding(inventory, preparation.binding.child.serial,
        preparation.binding.child.administrator, parseMegaInventory);
      if (JSON.stringify(binding) !== JSON.stringify(preparation.binding)) throw new GeneralRtcPreparationError("admission");
    }
    this.#inventoryIncomplete = inventory.complete === false;
    const devices = parseMegaInventory(inventory);
    this.#updateT8203GuestPressMembership(events, inventory, devices);
    this.#observeE21Inventory(devices, generation, ++this.#e21FetchSequence);
    this.#observeLockInventory(inventory.devices, true);
    this.#devices.clear();
    this.#pendingSensorMotionCloudConfirmations.clear();
    this.#sensorMotionClocks.clear();
    this.#liveDeviceReads.clear();
    this.#liveDeviceParamTypes.clear();
    const sensorReceivedAt = Date.now();
    for (const [index, device] of devices.entries()) {
      const clock = this.#inventoryMotionClock(device, undefined, sensorReceivedAt);
      clock?.observe(device.reads.motionEventSeconds, false, sensorReceivedAt);
      const observed = clock ? this.#motionBaselineReads(device, clock) : device;
      devices[index] = observed;
      this.#devices.set(device.serial, observed);
    }
    this.#dskKeys.clear();
    this.#lockPublicKeys.clear();
    this.#cipherKeys.clear();
    this.#originalCipherKeys.clear();
    const peers = [...new Map(devices
      .filter((device) => (!device.parentSerial || device.parentSerial === device.serial) && device.p2pDid)
      .map((device) => [device.serial, device] as const)).values()];
    if (peers.length > 0) {
      try {
        const keys = await this.#client.dskKeys(peers.map((peer) => ({
          serial: peer.serial,
          category: peer.category === "eufy_care" ? "eufy_care" : "eufy_security",
        })));
        if (generation !== this.#startupGeneration) return;
        for (const [serial, key] of Object.entries(keys)) this.#dskKeys.set(serial, key);
      } catch (error) {
        if (generation !== this.#startupGeneration) return;
        logger.warn("dsk_lookup_unavailable", this.#rtcPreparation.gated ? "stage=startup" : `Mega DSK lookup unavailable: ${safeError(error)}`);
      }
    }
    const dskPeerSerials = new Set(this.#dskKeys.keys());
    const eventProfiles = new Map<string, ReturnType<typeof resolveCameraEventProfile>>();
    const e50MotionGroups = new Map<string, number>();
    for (const device of devices) {
      const normalNvr = this.#normalNvrIdentity(device);
      if (normalNvr) events.camera(normalNvr);
      else if (this.#t8203PressTrialAdmitted(device)) events.camera(this.#t8203PressIdentity(device));
      else if (isE50(device)) {
        events.camera(this.#e50Identity(device));
        const summary = this.#e50MotionBaselineSummary(device);
        e50MotionGroups.set(summary, (e50MotionGroups.get(summary) ?? 0) + 1);
      }
      else if (isSupportedMegaCamera(device)) {
        const eventProfile = resolveCameraEventProfile(device, ppcsStreamRoute(device, this.#devices)?.homeBaseAttached);
        eventProfiles.set(device.serial, eventProfile);
        const identity = this.#cameraIdentity(device, eventProfile);
        events.camera(identity);
        if (device.model === "T8170" && device.deviceType === 48) {
          const modeEvidence = identity.streamingQualityControlReason === "live_mode_unconfirmed"
            ? ` mode_evidence=${device.s340LiveModeEvidence ?? "missing"}` : "";
          logger.info("camera_s340_quality_admission", `model=T8170 reason=${identity.streamingQualityControlReason}${modeEvidence}`);
        }
      }
      else { const trial = this.#nvrTrialIdentity(device); if (trial) events.camera(trial); }
    }
    for (const [summary, count] of e50MotionGroups) {
      logger.info("e50_motion_baseline", `model=T8180 count=${count} ${summary}`);
    }
    for (const device of devices) {
      const sensor = securitySensorState(device);
      if (sensor) events.sensor(sensor);
    }
    const manifests = devices.map((device) => describeCameraCapabilities(device, {
      eventProfile: eventProfiles.get(device.serial) ?? null,
      e50EventPictures: this.#e50EventPicturesAdmitted(device),
      doorbellSupported: isDoorbellDevice(device),
      streamSupported: isPpcsStreamSupported(device, this.#devices, dskPeerSerials) || this.#doorbellRtcBinding(device),
      routeReady: isPpcsRouteReady(device, this.#devices, dskPeerSerials) || this.#doorbellRtcBinding(device),
      homeBaseAttached: ppcsStreamRoute(device, this.#devices)?.homeBaseAttached ?? false,
      standaloneNightVisionSupported: supportsStandaloneNightVision(device, ppcsStreamRoute(device, this.#devices),
        isPpcsRouteReady(device, this.#devices, dskPeerSerials)),
    }));
    events.cameraCapabilities(manifests);
    for (const { count, message } of cameraCapabilityLogSummaries(manifests)) {
      logger.info("camera_capability_group", `count=${count} ${message}`);
    }
    const deviceManifests = devices.flatMap((device) => describeDeviceCapabilities(device, {
      homeBaseSupported: isHomeBase3(device),
      homeBaseGuardModeSupported: supportsHomeBaseGuardMode(device),
      homeBaseRouteReady: Boolean(device.p2pDid && device.p2pConnection && this.#dskKeys.has(device.serial)),
      doorbellSupported: isDoorbellDevice(device),
      cameraStreamSupported: isPpcsStreamSupported(device, this.#devices, dskPeerSerials) || this.#doorbellRtcBinding(device),
    }));
    events.deviceCapabilities(deviceManifests);
    for (const { count, message } of deviceCapabilityLogSummaries(deviceManifests)) {
      logger.info("device_capability_group", `count=${count} ${message}`);
    }
    this.#stations.clear();
    for (const device of devices.filter(isInventoryStation)) {
      const station = initialHomeBaseState(
        device,
        this.#dskKeys.has(device.serial),
      );
      this.#stations.set(device.serial, station);
      events.station(this.#publishedStation(station));
      logger.info("guard_mode_names_observed", `Guard mode names observed: model=${safeLogModel(device.model)} ${device.guardModeMetadataShape ?? "missing"}`);
      if (device.guardModeMetadataStructure !== undefined) {
        logger.info("guard_mode_metadata_observed", `model=${safeLogModel(device.model)} structure=${device.guardModeMetadataStructure}`);
      }
    }
    this.#publishS1InventoryModes(events, devices);
    const diagnostics = inventoryDiagnostics(devices);
    const summaries = inventoryLogSummaries(devices, new Set(this.#dskKeys.keys()));
    logger.info(
      "inventory_loaded",
      `Mega inventory loaded: devices=${devices.length} accepted=${diagnostics.filter(({ acceptedAsCamera }) => acceptedAsCamera).length} groups=${summaries.length}`,
    );
    for (const summary of summaries) {
      logger.info(
        "inventory_group",
        [
          `count=${summary.count}`,
          `model=${JSON.stringify(summary.model)}`,
          `device_type=${summary.deviceType ?? "missing"}`,
          `category=${summary.category ?? "missing"}`,
          `accepted=${summary.acceptedAsCamera}`,
          `has_parent=${summary.hasParent}`,
          `has_channel=${summary.hasChannel}`,
          `station_present=${summary.stationPresent}`,
          `station_ppcs_ready=${summary.stationPpcsReady}`,
          `station_dsk_ready=${summary.stationDskReady}`,
          `stream_route=${summary.streamRoute}`,
          `peer_ppcs_ready=${summary.peerPpcsReady}`,
          `peer_dsk_ready=${summary.peerDskReady}`,
          `stream_supported=${summary.streamSupported}`,
          ...(summary.unboundS4RtcMetadata ? [
            `webrtc_sdk_version_present=${summary.unboundS4RtcMetadata.sdkVersionPresent}`,
            `signaling_servers_present=${summary.unboundS4RtcMetadata.signalingServersPresent}`,
          ] : []),
        ].join(" "),
      );
    }
    for (const device of devices) {
      const summary = privacyParameterLogSummary(device);
      if (summary) logger.info("camera_privacy_parameter_observed", summary);
    }
    try {
      for (const message of this.#t8417ReadShapes.observe(inventory.devices, generation, performance.now(), true)) {
        logger.info("camera_t8417_read_shape_observed", message);
      }
    } catch {}
    events.inventory(diagnostics);

    const previousPush = this.#push;
    this.#push = null;
    await previousPush?.close();
    if (generation !== this.#startupGeneration) return;
    const push = new MegaPushReceiver(
      this.#client,
      join(this.config.persistentDirectory, "mega-push.json"),
      (event) => { if (this.#push === push) this.#handlePush(events, event); },
      (state) => {
        if (this.#push !== push) return;
        if (["disconnected", "stopped", "degraded", "activation-unconfirmed"].includes(state)) this.#clearNvrEffectiveModes(events, true);
        events.eventReceiverState(state);
      },
      (outcome) => { if (this.#push === push) events.eventDelivery(outcome); },
    );
    this.#push = push;
    void push.start().catch(() => {
      if (this.#push !== push || generation !== this.#startupGeneration) return;
      events.eventReceiverState("degraded");
      logger.warn("push_start_unavailable", "Push startup unavailable. Camera startup remains independent.");
    });
    if (generation !== this.#startupGeneration) return;
    if (!this.#rtcPreparation.gated) events.connection("connected", this.#inventoryIncomplete
      ? "Fresh cameras are available from partial inventory. Complete cloud discovery is still unavailable."
      : "Cameras and snapshots are ready. Push event delivery is reported separately.");
    if (!this.#rtcPreparation.gated) await Promise.allSettled(
      [...this.#stations.values()]
        .filter(({ serial }) => {
          const identity = this.#devices.get(serial);
          return identity !== undefined && isDiscoveredHomeBase(identity);
        })
        .map(({ serial }) => this.refreshStation(serial).then(
        () => this.#recordStationRefreshSuccess(serial),
        (error: unknown) => this.#recordStationRefreshFailure(serial, error),
      )),
    );
    if (generation !== this.#startupGeneration) return;
    if (this.#stationRefreshTimer) clearInterval(this.#stationRefreshTimer);
    this.#stationRefreshTimer = setInterval(() => {
      if (generation !== this.#startupGeneration || this.#rtcPreparation.gated) return;
      for (const station of this.#stations.values()) {
        const identity = this.#devices.get(station.serial);
        if (!identity || !isDiscoveredHomeBase(identity)) continue;
        if (this.#stationOperations.has(station.serial)
          || this.#stationHasActiveMedia(station.serial)) continue;
        void this.refreshStation(station.serial).then(
          () => this.#recordStationRefreshSuccess(station.serial),
          (error: unknown) => this.#recordStationRefreshFailure(station.serial, error),
        );
      }
    }, 60_000);
    this.#stationRefreshTimer.unref();
    this.#inventoryReadyGeneration = generation;
    if (this.#inventoryRefreshTimer) clearInterval(this.#inventoryRefreshTimer);
    this.#inventoryRefreshTimer = setInterval(() => {
      if (generation !== this.#startupGeneration || this.#rtcPreparation.gated) return;
      void this.#refreshInventoryReads(false).catch((error: unknown) =>
        this.#handleInventoryRefreshFailure(events, generation, error));
    }, 60_000);
    this.#inventoryRefreshTimer.unref();
    this.#syncNvrModeObserver();
  }

  /**
   * Reuse one-shot startup recovery for a current inventory session rejection.
   * Advancing the generation before awaiting coalesces concurrent failed polls.
   * Challenges leave polling retired until user submission completes startup.
   * A failed recovery is surfaced rather than generating more sign-in attempts.
   */
  async #handleInventoryRefreshFailure(events: ProviderEvents, failedGeneration: number, error: unknown): Promise<void> {
    if (failedGeneration !== this.#startupGeneration) return;
    this.#publishS1InventoryModes(events, []);
    if (!this.#client.isSessionInvalidError(error)) {
      logger.warn("inventory_refresh_unavailable", `Mega read refresh unavailable: ${safeError(error)}`);
      return;
    }
    const replacement = ++this.#startupGeneration;
    try {
      events.connection("disconnected", "Restoring Eufy sign-in.");
      await this.#completeStartup(events, replacement);
    }
    catch (recoveryError) {
      if (replacement !== this.#startupGeneration) return;
      logger.warn("inventory_session_recovery_failed", `Mega sign-in recovery failed: ${safeError(recoveryError)}`);
      try { events.connection("error", "Eufy sign-in recovery failed. Check the app log before trying again."); }
      catch { }
    }
  }

  /** Detach generation-owned flights so replacement startup cannot join retired work. */
  #retireInventoryRefresh(): void {
    if (this.#startupInventoryRetry) clearTimeout(this.#startupInventoryRetry);
    this.#startupInventoryRetry = null;
    this.#t8417ReadShapes.reset();
    this.#inventoryReadyGeneration = null;
    if (this.#events) this.#updateT8203GuestPressMembership(this.#events, null, []);
    this.#e21Inventory.clear();
    this.#inventoryRefresh = null;
    this.#inventoryTrailingRefresh = null;
    this.#inventoryKeyFailures = 0;
    this.#dskRefreshes.clear();
  }

  /**
   * Join timer reads and queue fresh requests behind the previous flight.
   * Switch confirmation can consume the current camera row after reconciliation.
   * Other callers wait for discovery and publication as well.
   */
  async #refreshInventoryReads(
    requireFresh = true, includeChargingDays = !requireFresh, phase: keyof InventoryRefresh = "settled",
  ): Promise<readonly MegaInventoryDevice[]> {
    if (this.#rtcPreparation.gated) return [];
    const generation = this.#startupGeneration;
    const events = this.#events;
    if (this.#inventoryReadyGeneration !== generation || !events) return [];
    const pending = this.#inventoryRefresh;
    if (!pending) return this.#startInventoryRefresh(events, generation, includeChargingDays)[phase];
    if (!requireFresh) return pending[phase];
    if (!this.#inventoryTrailingRefresh) {
      const trailing = pending.settled.catch(() => undefined).then(() => {
        if (generation !== this.#startupGeneration) throw new Error("Inventory refresh cancelled");
        if (this.#inventoryTrailingRefresh === trailing) this.#inventoryTrailingRefresh = null;
        if (this.#rtcPreparation.gated || this.#inventoryReadyGeneration !== generation) return null;
        return this.#inventoryRefresh ?? this.#startInventoryRefresh(events, generation, includeChargingDays);
      }).finally(() => {
        if (this.#inventoryTrailingRefresh === trailing) this.#inventoryTrailingRefresh = null;
      });
      this.#inventoryTrailingRefresh = trailing;
    }
    const refresh = await this.#inventoryTrailingRefresh;
    return refresh ? refresh[phase] : [];
  }

  /** Own both milestones from a single inventory request in this provider generation. */
  #startInventoryRefresh(events: ProviderEvents, generation: number, includeChargingDays: boolean): InventoryRefresh {
    const observation = Promise.withResolvers<readonly MegaInventoryDevice[]>();
    const settled = this.#runInventoryRefresh(events, generation, includeChargingDays, observation.resolve).catch((error: unknown) => {
      observation.reject(error);
      if (generation === this.#startupGeneration) this.#updateT8203GuestPressMembership(events, null, []);
      throw error;
    }).finally(() => {
      if (this.#inventoryRefresh === refresh) this.#inventoryRefresh = null;
    });
    const refresh = { observed: observation.promise, settled };
    void refresh.observed.catch(() => undefined);
    void refresh.settled.catch(() => undefined);
    this.#inventoryRefresh = refresh;
    return refresh;
  }

  /**
   * Publish only the exact S1's configured mode from this inventory response.
   * A missing or ambiguous row clears a prior reading. Station commands and
   * effective-mode observations have independent admission and are never enabled here.
   */
  #publishS1InventoryModes(events: ProviderEvents, devices: readonly MegaInventoryDevice[]): void {
    if (!this.config.experimentalModelControls) return;
    const candidates = new Map<string, MegaInventoryDevice | null>();
    for (const device of devices) {
      if (candidates.has(device.serial)) candidates.set(device.serial, null);
      else candidates.set(device.serial, device);
    }

    const updated = new Set<string>();
    for (const device of candidates.values()) {
      if (!device || device.model !== "T9000" || device.deviceType !== 27 || device.category !== "eufy_security"
        || device.parentSerial && device.parentSerial !== device.serial || !validGuardMode(device.reads.guardMode ?? null)) continue;
      const station: HomeBaseState = {
        ...initialHomeBaseState(device, false), stateReadSupported: true, effectiveModeReadSupported: false, alarmVolume: null,
      };
      this.#stations.set(device.serial, station);
      events.station(station);
      updated.add(device.serial);
    }
    for (const [serial, station] of this.#stations) {
      if (station.model !== "T9000" || updated.has(serial)) continue;
      const device = candidates.get(serial);
      const rebound = device && (device.model !== "T9000" || device.deviceType !== 27 || device.category !== "eufy_security");
      if (rebound) this.#stations.delete(serial);
      if (station.guardMode === null) continue;
      const cleared = { ...station, guardMode: null, guardModeNames: {} };
      if (!rebound) this.#stations.set(serial, cleared);
      events.station(cleared);
    }
  }

  /** Reconcile current rows and publish discovery when newly found peers are ready. */
  async #runInventoryRefresh(
    events: ProviderEvents, generation: number, includeChargingDays: boolean,
    observe: (devices: readonly MegaInventoryDevice[]) => void,
  ): Promise<readonly MegaInventoryDevice[]> {
    const sequence = ++this.#e21FetchSequence;
    this.#e21Inventory.clear();
    for (const [serial, device] of this.#devices) {
      if (!isE21(device)) continue;
      const unknown = { ...device, reads: { e21: e21Readings([]) } };
      this.#devices.set(serial, unknown);
      events.camera(this.#cameraIdentity(unknown));
      const sensor = careMonitorSensorState(unknown);
      if (sensor) events.sensor(sensor);
    }
    const inventory = await this.#client.inventory(undefined, { includeChargingDays });
    const receivedAt = Date.now();
    const pushesAtReceipt = new Map(this.#pendingSensorMotionCloudConfirmations);
    const refreshed = parseMegaInventory(inventory);
    if (generation !== this.#startupGeneration) throw new Error("Inventory refresh cancelled");
    if (this.#inventoryIncomplete && inventory.complete !== false) {
      this.#inventoryIncomplete = false;
      events.connection("connected", "Cameras and snapshots are ready. Push event delivery is reported separately.");
    }
    this.#updateT8203GuestPressMembership(events, inventory, refreshed);
    this.#observeE21Inventory(refreshed, generation, sequence);
    this.#nvrObserveOwners(inventory);
    this.#observeLockInventory(inventory.devices);
    this.#publishS1InventoryModes(events, refreshed);
    if (refreshed.length === 0) {
      observe(refreshed);
      this.#syncNvrModeObserver();
      return refreshed;
    }
    try {
      for (const message of this.#t8417ReadShapes.observe(inventory.devices, generation, performance.now(), false)) {
        logger.info("camera_t8417_read_shape_observed", message);
      }
    } catch {}
    const previous = new Map(this.#devices);
    const motionOutcomes = new Map<string, InventoryMotionOutcome>();
    for (const device of refreshed) {
      const known = this.#devices.get(device.serial);
      const refreshedDevice = known && !isE21(device) ? mergeInventoryMetadata(known, device, !includeChargingDays) : device;
      if (known && isE21(known) && !isE21(device)) {
        const withdrawn = careMonitorSensorState(known);
        if (withdrawn) events.sensor({ ...withdrawn, available: false, capabilities: [] });
        events.camera({ ...this.#cameraIdentity(known), streamSupported: false, liveAudioSupported: false, preferenceControls: [], carePreferences: {} });
      }
      if (known && inventoryBindingChanged(known, refreshedDevice)) {
        const stream = this.#ppcsStreams.get(device.serial);
        if (stream) {
          stream.close("replaced");
          this.#finalizeStream(device.serial, stream, known, ppcsStreamRoute(known, previous));
        }
        this.#recordingSessions.get(device.serial)?.close();
        for (const [id, reference] of this.#recordingReferences) {
          if (reference.serial === device.serial) this.#recordingReferences.delete(id);
        }
        this.#liveDeviceReads.delete(device.serial);
        this.#liveDeviceParamTypes.delete(device.serial);
      }
      const clock = this.#inventoryMotionClock(device, known, receivedAt);
      const pendingAt = this.#pendingSensorMotionCloudConfirmations.get(device.serial);
      const recentPush = pendingAt !== undefined && receivedAt >= pendingAt.receivedAt && receivedAt - pendingAt.receivedAt <= 60_000;
      if (!recentPush) this.#pendingSensorMotionCloudConfirmations.delete(device.serial);
      const outcome = clock?.observe(device.reads.motionEventSeconds, false, receivedAt) ?? "none";
      motionOutcomes.set(device.serial, outcome);
      const observed = clock ? this.#motionBaselineReads(refreshedDevice, clock) : refreshedDevice;
      const liveReads = isE21(device) ? undefined : this.#liveDeviceReads.get(device.serial);
      const liveParamTypes = this.#liveDeviceParamTypes.get(device.serial) ?? [];
      const paramTypes = isStandaloneT8224InventoryDevice(observed) ? observed.paramTypes : device.paramTypes;
      this.#devices.set(device.serial, {
        ...observed,
        paramTypes: [...new Set([...paramTypes, ...liveParamTypes])].sort((left, right) => left - right),
        reads: liveReads ? { ...observed.reads, ...liveReads } : observed.reads,
      });
    }

    // A newly visible sibling can make an unchanged floodlight row ambiguous.
    for (const [serial, stream] of this.#ppcsStreams) {
      const before = previous.get(serial);
      const fresh = this.#devices.get(serial);
      if (!before || !fresh || before.model !== "T8420X") continue;
      const previousRoute = ppcsStreamRoute(before, previous);
      if (!usesT8420XHomeBase3Route(before, previousRoute) || ppcsStreamRoute(fresh, this.#devices)) continue;
      stream.close("replaced");
      this.#finalizeStream(serial, stream, before, previousRoute);
    }
    observe(refreshed);
    const missingPeers = [...this.#devices.values()].filter((device) =>
      (!device.parentSerial || device.parentSerial === device.serial)
      && device.p2pDid && device.p2pConnection && !this.#dskKeys.has(device.serial)
      && !(device.category === "eufy_security"
        && ((device.deviceType === 27 && device.model.startsWith("T9000"))
          || (device.deviceType === 300 && device.model.startsWith("T8N00")))));
    if (missingPeers.length > 0) {
      try {
        const keys = await this.#client.dskKeys(missingPeers.map((peer) => ({
          serial: peer.serial,
          category: peer.category === "eufy_care" ? "eufy_care" : "eufy_security",
        })));
        if (generation !== this.#startupGeneration) throw new Error("Inventory refresh cancelled");
        for (const peer of missingPeers) {
          const key = keys[peer.serial];
          if (key) this.#dskKeys.set(peer.serial, key);
        }
        if (missingPeers.some(({ serial }) => !this.#dskKeys.has(serial))) this.#recordInventoryKeyFailure();
        else this.#inventoryKeyFailures = 0;
      } catch (error) {
        if (generation !== this.#startupGeneration) throw new Error("Inventory refresh cancelled");
        this.#recordInventoryKeyFailure();
      }
    }
    const devices = [...this.#devices.values()];
    const dskPeers = new Set(this.#dskKeys.keys());
    const eventProfiles = new Map<string, ReturnType<typeof resolveCameraEventProfile>>();
    for (const device of devices) {
      const normalNvr = this.#normalNvrIdentity(device);
      if (normalNvr) events.camera(normalNvr);
      else if (this.#t8203PressTrialAdmitted(device)) events.camera(this.#t8203PressIdentity(device));
      else if (isE50(device)) events.camera(this.#e50Identity(device));
      else if (isSupportedMegaCamera(device)) {
        const eventProfile = resolveCameraEventProfile(device, ppcsStreamRoute(device, this.#devices)?.homeBaseAttached);
        eventProfiles.set(device.serial, eventProfile);
        events.camera(this.#cameraIdentity(device, eventProfile));
      }
      else { const trial = this.#nvrTrialIdentity(device); if (trial) events.camera(trial); }
    }
    for (const device of devices) {
      const sensor = securitySensorState(device);
      if (sensor) events.sensor(sensor);
    }
    for (const device of devices.filter(isInventoryStation)) {
      const known = this.#stations.get(device.serial);
      const station = known
        ? {
          ...refreshInventoryStationState(known, device, this.#nvrModeObservationOwners.has(device.serial)),
          cameraRouteReady: initialHomeBaseState(device, this.#dskKeys.has(device.serial)).cameraRouteReady,
        }
        : initialHomeBaseState(device, this.#dskKeys.has(device.serial));
      this.#stations.set(device.serial, station);
      events.station(this.#publishedStation(station));
    }
    events.inventory(inventoryDiagnostics(devices));
    this.#syncNvrModeObserver();
    events.cameraCapabilities(devices.map((device) => describeCameraCapabilities(device, {
      eventProfile: eventProfiles.get(device.serial) ?? null,
      e50EventPictures: this.#e50EventPicturesAdmitted(device),
      doorbellSupported: isDoorbellDevice(device),
      streamSupported: isPpcsStreamSupported(device, this.#devices, dskPeers) || this.#doorbellRtcBinding(device),
      routeReady: isPpcsRouteReady(device, this.#devices, dskPeers) || this.#doorbellRtcBinding(device),
      homeBaseAttached: ppcsStreamRoute(device, this.#devices)?.homeBaseAttached ?? false,
      standaloneNightVisionSupported: supportsStandaloneNightVision(device, ppcsStreamRoute(device, this.#devices),
        isPpcsRouteReady(device, this.#devices, dskPeers)),
    })));
    events.deviceCapabilities(devices.flatMap((device) => describeDeviceCapabilities(device, {
      homeBaseSupported: isHomeBase3(device),
      homeBaseGuardModeSupported: supportsHomeBaseGuardMode(device),
      homeBaseRouteReady: Boolean(device.p2pDid && device.p2pConnection && this.#dskKeys.has(device.serial)),
      doorbellSupported: isDoorbellDevice(device),
      cameraStreamSupported: isPpcsStreamSupported(device, this.#devices, dskPeers) || this.#doorbellRtcBinding(device),
    })));
    for (const device of refreshed) {
      const known = previous.get(device.serial);
      const merged = this.#devices.get(device.serial)!;
      if (known?.reads.privacy6250Value !== merged.reads.privacy6250Value) {
        const summary = privacyParameterLogSummary(merged, known?.reads.privacy6250Value);
        if (summary) logger.info("camera_privacy_parameter_observed", summary);
      }
      let motionOutcome = motionOutcomes.get(device.serial) ?? "none";
      if (motionOutcome === "none") continue;
      const publishedAt = Date.now(), timestamp = device.reads.motionEventSeconds;
      if (timestamp === undefined || publishedAt - Math.round(timestamp * 1_000) > 60_000
        || Math.round(timestamp * 1_000) - publishedAt > 2_000) continue;
      const pendingAt = this.#pendingSensorMotionCloudConfirmations.get(device.serial);
      if (pendingAt !== undefined && publishedAt >= pendingAt.receivedAt && publishedAt - pendingAt.receivedAt <= 60_000) {
        motionOutcome = "push-confirmed";
        if (pendingAt === pushesAtReceipt.get(device.serial)) this.#pendingSensorMotionCloudConfirmations.delete(device.serial);
      } else this.#pendingSensorMotionCloudConfirmations.delete(device.serial);
      logger.info("sensor_motion_cloud_observed",
        `model=${safeLogModel(device.model)} outcome=${motionOutcome}`);
      if (motionOutcome === "cloud-motion") events.sensorMotion(device.serial, true);
    }
    return refreshed;
  }

  /**
   * Confirm the setting from this response and publish the reconciled identity.
   * A retained camera row can outlive the response that last contained it.
   * A camera or parent rebinding ends confirmation for the original command.
   */
  #confirmedCameraInventoryRead(
    observed: readonly MegaInventoryDevice[], device: MegaInventoryDevice, peer: MegaInventoryDevice,
    field: "enabled" | "motionDetectionEnabled" | "nightVisionMode", value: boolean | number,
  ): MegaInventoryDevice | undefined {
    const current = this.#devices.get(device.serial);
    const currentPeer = this.#devices.get(peer.serial);
    if (!current || !currentPeer || inventoryBindingChanged(device, current) || inventoryBindingChanged(peer, currentPeer)) {
      throw new Error("Camera binding changed before setting confirmation");
    }
    const fresh = observed.find(item => item.serial === device.serial);
    return fresh && !inventoryBindingChanged(device, fresh) && fresh.reads[field] === value && current.reads[field] === value
      ? current : undefined;
  }

  #inventoryMotionClock(device: MegaInventoryDevice, previous: MegaInventoryDevice | undefined,
    receivedAt: number): InventoryMotionClock | null {
    if (device.deviceType !== 10 && device.deviceType !== 127) return null;
    const entry = this.#sensorMotionClocks.get(device.serial);
    if (entry && !inventoryBindingChanged(entry.device, device)) return entry.clock;
    const sameBinding = previous && !inventoryBindingChanged(previous, device);
    const clock = new InventoryMotionClock(sameBinding ? previous.reads.motionEventSeconds : undefined, receivedAt);
    this.#sensorMotionClocks.delete(device.serial);
    this.#sensorMotionClocks.set(device.serial, { device, clock });
    while (this.#sensorMotionClocks.size > 1_000) this.#sensorMotionClocks.delete(this.#sensorMotionClocks.keys().next().value!);
    return clock;
  }

  #motionBaselineReads(device: MegaInventoryDevice, clock: InventoryMotionClock): MegaInventoryDevice {
    const reads = { ...device.reads };
    delete reads.motionEventSeconds;
    const fromMotion = device.reads.motionEventSeconds !== undefined
      && device.reads.lastSeen === new Date(device.reads.motionEventSeconds * 1_000).toISOString();
    const replaceLastSeen = fromMotion || reads.lastSeen === undefined;
    if (replaceLastSeen) delete reads.lastSeen;
    const seconds = clock.baselineSeconds;
    if (seconds !== undefined) {
      reads.motionEventSeconds = seconds;
      if (replaceLastSeen) reads.lastSeen = new Date(seconds * 1_000).toISOString();
    }
    return { ...device, reads };
  }

  /** Limit repeated missing-key warnings while discovery remains available. */
  #recordInventoryKeyFailure(): void {
    const failures = ++this.#inventoryKeyFailures;
    if (failures === 1 || failures % 15 === 0) {
      logger.warn("inventory_dsk_unavailable", "Connection keys unavailable for discovered peers. Discovery continues and the next inventory refresh will retry.");
    }
  }

  #requireCameraIdentity(serial: string): CameraIdentity {
    const device = this.#devices.get(serial);
    if (!device || !isSupportedMegaCamera(device)) throw new Error(`Unknown Eufy camera: ${serial}`);
    return this.#cameraIdentity(device);
  }

  /** Drop only pre-write local values so an owned control must obtain fresh confirmation. */
  #invalidateLiveReads(serial: string, fields: readonly (keyof MegaInventoryReads)[]): void {
    const cached = this.#liveDeviceReads.get(serial);
    if (!cached) return;
    const remaining = { ...cached };
    for (const field of fields) delete remaining[field];
    this.#liveDeviceReads.set(serial, remaining);
  }

  /**
   * Merge a direct camera read, keeping values an inventory refresh published while it was open.
   * A read that outlived its camera's binding is discarded, and the current device is returned unchanged.
   */
  #mergeCameraInfo(
    device: MegaInventoryDevice,
    params: readonly { readonly param_type: number; readonly param_value: string | number | boolean }[],
  ): MegaInventoryDevice {
    const current = this.#devices.get(device.serial);
    if (!current || inventoryBindingChanged(device, current)) return current ?? device;
    const reads = safeInventoryReads(params, device.deviceType, device.model,
      (!device.parentSerial || device.parentSerial === device.serial) && device.channel === 0);
    const paramTypes = [...new Set(params.map(({ param_type }) => param_type))]
      .sort((left, right) => left - right);
    const merged = {
      ...current,
      paramTypes: [...new Set([...current.paramTypes, ...paramTypes])].sort((left, right) => left - right),
      reads: { ...current.reads, ...reads },
    };
    this.#liveDeviceReads.set(device.serial, reads);
    this.#liveDeviceParamTypes.set(device.serial, paramTypes);
    this.#devices.set(device.serial, merged);
    return merged;
  }

  /** Refuse care models at legacy camera operations before any device request. */
  #assertLegacyCamera(serial: string): void {
    const device = this.#devices.get(serial);
    if (device && isE21(device)) throw new E21ControlError("admission");
  }

  /** Admission is current permission to execute, independent of controller selection. */
  #panTiltAdmitted(device: MegaInventoryDevice, Controller: PanTiltDevice): boolean {
    const controlsEnabled = !this.#recordingClosing && this.config.experimentalModelControls === true
      && this.config.apiAuthenticationConfigured === true;
    const accountAllowed = !!device.adminUserId && this.#client.isAuthenticated
      && (!Controller.requiresOwnerAccount || this.#client.isAuthenticatedUser(device.adminUserId));
    const routeReady = isPpcsRouteReady(device, this.#devices, new Set(this.#dskKeys.keys()));
    if (!controlsEnabled || !accountAllowed || !routeReady) return false;
    const route = ppcsStreamRoute(device, this.#devices);
    return route?.homeBaseAttached !== true || ![...this.#devices.values()].some(other =>
      other.serial !== device.serial && other.serial !== route.peer.serial
      && other.parentSerial === route.peer.serial && other.channel === device.channel);
  }

  /** Require opt-in, API authentication and the current owner's exact direct C37 route. */
  #c37ControlRouteReady(device: MegaInventoryDevice): boolean {
    const route = ppcsStreamRoute(device, this.#devices);
    return !this.#recordingClosing && this.config.experimentalModelControls === true
      && this.config.apiAuthenticationConfigured === true
      && device.model === "T814X" && device.deviceType === 10_037 && device.category === "eufy_security"
      && device.channel === 0 && !!device.adminUserId && this.#client.isAuthenticatedUser(device.adminUserId)
      && route?.homeBaseAttached === false && route.peer.serial === device.serial
      && route.peer.adminUserId === device.adminUserId
      && isPpcsRouteReady(device, this.#devices, new Set(this.#dskKeys.keys()));
  }

  /** Admit the C35 manual-light trial only on its current owner's exact standalone route. */
  #c35LightRouteReady(device: MegaInventoryDevice): boolean {
    const route = ppcsStreamRoute(device, this.#devices);
    return !this.#recordingClosing && this.config.experimentalModelControls === true
      && this.config.apiAuthenticationConfigured === true
      && device.model === "T8110" && device.deviceType === 10035 && device.category === "eufy_security"
      && device.channel === 0 && !!device.adminUserId && this.#client.isAuthenticatedUser(device.adminUserId)
      && route?.homeBaseAttached === false && route.peer.serial === device.serial
      && route.peer.adminUserId === device.adminUserId
      && isPpcsRouteReady(device, this.#devices, new Set(this.#dskKeys.keys()));
  }

  /** Bind the attached C35 trial to its owner's unique positive HB3 child channel. */
  #attachedC35EnableAccount(device: MegaInventoryDevice, peer: MegaInventoryDevice | undefined): boolean {
    return device.model === "T8110" && device.deviceType === 10035 && device.category === "eufy_security"
      && peer?.model === "T8030" && peer.deviceType === 18 && device.parentSerial === peer.serial
      && device.serial !== peer.serial && device.channel !== null && device.channel >= 1 && device.channel <= 255
      && !!device.adminUserId && peer.adminUserId === device.adminUserId
      && this.#client.isAuthenticatedUser(device.adminUserId)
      && [...this.#devices.values()].filter(row => row.parentSerial === peer.serial && row.channel === device.channel).length === 1;
  }

  /** Admit tracking only after this model reports a strict current boolean preference. */
  #c37TrackingReady(device: MegaInventoryDevice): boolean {
    return this.#c37ControlRouteReady(device) && typeof device.reads.aiTrackingEnabled === "boolean";
  }

  /** Admit only the signed-in administrator's camera and HB3 membership, never a guest or inferred owner. */
  #manual2cLightMember(device: MegaInventoryDevice, peer: MegaInventoryDevice | undefined): boolean {
    return device.model === "T8113-Z" && device.deviceType === 8 && peer?.model === "T8030" && peer.deviceType === 18
      && device.parentSerial === peer.serial && device.serial !== peer.serial && !!device.adminUserId && peer.adminUserId === device.adminUserId
      && [device, peer].every(row => (row.memberType === 1 || row.memberType === 2)
        && !!row.memberUserId && this.#client.isAuthenticatedUser(row.memberUserId));
  }

  /** Bind the exact HB2 sensitivity trial to current administrator memberships on both devices. */
  #hb2SensitivityMember(device: MegaInventoryDevice, peer: MegaInventoryDevice | undefined): boolean {
    return device.model === "T8113-Z" && device.deviceType === 8 && peer?.model === "T8010" && peer.deviceType === 0
      && device.parentSerial === peer.serial && device.serial !== peer.serial && !!device.adminUserId && peer.adminUserId === device.adminUserId
      && [device, peer].every(row => (row.memberType === 1 || row.memberType === 2)
        && !!row.memberUserId && this.#client.isAuthenticatedUser(row.memberUserId));
  }

  /** Require the observed HB3 child profile and bound owner or explicit administrator memberships. */
  #attachedT8171SettingAccount(device: MegaInventoryDevice, peer: MegaInventoryDevice | undefined): boolean {
    return device.model === "T8171" && device.deviceType === 88 && device.channel === 1
      && device.reads.t8171OutdoorMode === false && peer?.model === "T8030" && peer.deviceType === 18
      && peer.serial === device.parentSerial && peer.serial !== device.serial
      && !!device.adminUserId && peer.adminUserId === device.adminUserId
      && (this.#client.isAuthenticatedUser(device.adminUserId) || [device, peer].every(row =>
        (row.memberType === 1 || row.memberType === 2) && !!row.memberUserId && this.#client.isAuthenticatedUser(row.memberUserId)))
      && [...this.#devices.values()].filter(row => row.parentSerial === peer.serial && row.channel === device.channel).length === 1;
  }

  /** Require the exact standalone E30 peer and an authenticated owner or shared administrator. */
  #standaloneT8417EnableAccount(device: MegaInventoryDevice, peer: MegaInventoryDevice | undefined): boolean {
    return device.model === "T8417" && device.deviceType === 105 && device.channel === 0
      && peer?.serial === device.serial && peer.model === "T8417" && peer.deviceType === 105
      && !!device.adminUserId && peer.adminUserId === device.adminUserId
      && (this.#client.isAuthenticatedUser(device.adminUserId)
        || ((device.memberType === 1 || device.memberType === 2) && !!device.memberUserId
          && this.#client.isAuthenticatedUser(device.memberUserId)));
  }

  /** Offer each opt-in setting only when its own strict current baseline is reported. */
  #attachedT8171SettingReady(device: MegaInventoryDevice, setting: "cameraEnabled" | "audioRecording" | "aiTracking"): boolean {
    const route = ppcsStreamRoute(device, this.#devices);
    const value = setting === "cameraEnabled" ? device.reads.enabled
      : setting === "audioRecording" ? device.reads.audioRecordingEnabled : device.reads.aiTrackingEnabled;
    return this.config.experimentalModelControls === true && this.config.apiAuthenticationConfigured === true
      && this.#client.authenticatedBinding() !== null && typeof value === "boolean"
      && this.#attachedT8171SettingAccount(device, route?.peer)
      && isPpcsRouteReady(device, this.#devices, new Set(this.#dskKeys.keys()));
  }

  /** Require this account's explicit owner or administrator authority on both recording endpoints. */
  #homeBaseRecordingTrialAccount(device: MegaInventoryDevice, peer: MegaInventoryDevice | undefined): boolean {
    return !!peer && supportsExperimentalHomeBaseStoredRecordings(device, { homeBaseAttached: true, peer }, true)
      && (this.#client.isAuthenticatedUser(device.adminUserId!) || [device, peer].every(row =>
        (row.memberType === 1 || row.memberType === 2) && !!row.memberUserId && this.#client.isAuthenticatedUser(row.memberUserId)))
      && [...this.#devices.values()].filter(row => row.parentSerial === peer.serial && row.channel === device.channel).length === 1;
  }

  /** Keep normal saved-playback trial admission separate from metadata-only history diagnostics. */
  #homeBaseRecordingTrialAdmitted(device: MegaInventoryDevice): boolean {
    const route = ppcsStreamRoute(device, this.#devices);
    return this.config.experimentalModelControls === true && this.config.apiAuthenticationConfigured === true
      && this.#client.authenticatedBinding() !== null && this.#homeBaseRecordingTrialAccount(device, route?.peer)
      && isPpcsRouteReady(device, this.#devices, new Set(this.#dskKeys.keys()));
  }

  /** Describe the reported switch field and account binding without logging device identifiers or state. */
  #e50MotionBaselineSummary(device: MegaInventoryDevice): string {
    const peer = this.#devices.get(device.parentSerial);
    const homeBase = peer?.serial !== device.serial && peer !== undefined && isHomeBase3(peer);
    const rows = homeBase ? [device, peer] : [device];
    const owner = device.adminUserId;
    const role = owner && rows.every(row => row.adminUserId === owner) && this.#client.isAuthenticatedUser(owner) ? "owner"
      : rows.every(row => (row.memberType === 1 || row.memberType === 2) && !!row.memberUserId
          && this.#client.isAuthenticatedUser(row.memberUserId)) ? "administrator"
        : rows.some(row => row.memberType === 0 && !!row.memberUserId && this.#client.isAuthenticatedUser(row.memberUserId)) ? "guest"
          : "unconfirmed";
    const route = homeBase ? "homebase3" : peer?.serial === device.serial ? "standalone" : "unconfirmed";
    const baseline = typeof device.reads.motionDetectionEnabled === "boolean" ? "reported"
      : device.paramTypes.includes(6040) ? "invalid" : "missing";
    return `route=${route} role=${role} readback=${baseline}`;
  }

  /** Admit picture links only for a standalone E50 with a current privileged account binding. */
  #e50EventPicturesAdmitted(device: MegaInventoryDevice): boolean {
    if (!this.config.experimentalE50EventPictures || !this.config.apiAuthenticationConfigured
      || !isE50(device) || device.parentSerial !== device.serial) return false;
    const memberUserId = (device.memberType === 1 || device.memberType === 2) ? device.memberUserId : null;
    return Boolean((device.adminUserId && this.#client.isAuthenticatedUser(device.adminUserId))
      || (memberUserId && this.#client.isAuthenticatedUser(memberUserId)));
  }

  /** Publish cloud inventory and the observed alert without opening camera media or control paths. */
  #e50Identity(device: MegaInventoryDevice): CameraIdentity {
    return {
      serial: device.serial,
      deviceType: device.deviceType,
      model: device.model,
      name: device.name,
      stationSerial: device.parentSerial,
      firmware: device.firmware,
      battery: batteryState(device),
      motionDetectionEnabled: device.reads.motionDetectionEnabled ?? null,
      motionDetectionControlSupported: false,
      supportedDetections: ["person"],
      streamSupported: false,
      startupSnapshotSupported: false,
      doorbellSupported: false,
    };
  }

  /** Check the signed-in guest against the device's explicit membership. */
  #t8203GuestMember(device: MegaInventoryDevice): boolean {
    return device.memberType === 0 && !!device.memberUserId
      && this.#client.isAuthenticatedUser(device.memberUserId);
  }

  /** Retain only current, unambiguous guest bindings from a complete inventory. */
  #updateT8203GuestPressMembership(
    events: ProviderEvents, inventory: MegaInventory | null, devices: readonly MegaInventoryDevice[],
  ): void {
    const current = new Set<string>();
    if (inventory && inventory.complete !== false) {
      for (const device of devices) {
        if (device.model !== "T8203" || !this.#t8203GuestMember(device)
          || !this.#t8203PressTrialAdmitted(device, true)
          || inventory.devices.filter(row => safeValue(row.device_sn, 128) === device.serial).length !== 1) continue;
        current.add(device.serial);
      }
    }
    const previous = this.#t8203GuestPressSerials;
    this.#t8203GuestPressSerials = current;
    for (const serial of previous) {
      const device = this.#devices.get(serial);
      if (current.has(serial) || !device || this.#t8203PressTrialAdmitted(device)) continue;
      events.doorbell(serial, false, null);
      events.camera(this.#t8203PressIdentity(device, false));
    }
  }

  /** Admit only the owner or a confirmed guest for this standalone press event. */
  #t8203PressTrialAdmitted(device: MegaInventoryDevice, currentGuest = this.#t8203GuestPressSerials.has(device.serial)): boolean {
    return this.config.experimentalModelControls === true && this.config.apiAuthenticationConfigured === true
      && device.model === "T8203" && device.deviceType === 93 && device.category === "eufy_security"
      && (!device.parentSerial || device.parentSerial === device.serial)
      && (device.channel === null || device.channel === 0)
      && !!device.adminUserId
      && (this.#client.isAuthenticatedUser(device.adminUserId) || currentGuest && this.#t8203GuestMember(device));
  }

  /** Publish only the device identity and passive doorbell event capability. */
  #t8203PressIdentity(device: MegaInventoryDevice, doorbellSupported = true): CameraIdentity {
    return {
      serial: device.serial, model: device.model, deviceType: device.deviceType, name: device.name,
      stationSerial: device.serial, firmware: device.firmware, doorbellSupported, streamSupported: false,
      startupSnapshotSupported: false, supportedDetections: [],
    };
  }

  #cameraIdentity(device: MegaInventoryDevice, eventProfile?: ReturnType<typeof resolveCameraEventProfile>): CameraIdentity {
    const dskPeerSerials = new Set(this.#dskKeys.keys());
    const route = ppcsStreamRoute(device, this.#devices);
    const PanTiltController = panTiltDevice(device, route);
    const settingRoute = route ? this.#modelTrialRoute(device, route) : null;
    const sensitivityProfile = settingRoute ? cameraSettingProfile(settingRoute, "motionSensitivity") : null;
    const manualLightProfile = settingRoute ? cameraSettingProfile(settingRoute, "manualFloodlight") : null;
    const chimeProfile = settingRoute ? cameraSettingProfile(settingRoute, "homebaseChime") : null;
    const settingRouteReady = Boolean(device.adminUserId) && isPpcsRouteReady(device, this.#devices, dskPeerSerials);
    const t817lControlsSupported = device.model.toUpperCase().startsWith("T817L")
      && route?.homeBaseAttached === true
      && device.channel !== null
      && device.adminUserId !== null
      && isPpcsRouteReady(device, this.#devices, dskPeerSerials);
    const soloCamPanControlsSupported = supportsSoloCamPresetControl(
      device, route, isPpcsRouteReady(device, this.#devices, dskPeerSerials),
    );
    const floodlight = device.model === "T8425" || device.model === "T8426";
    const nvrLive = this.#normalNvrLiveBinding(device, this.#devices.get(device.parentSerial));
    const experimentalSettingsReady = this.config.experimentalModelControls === true && !!device.adminUserId
      && this.#client.isAuthenticatedUser(device.adminUserId);
    const manualLightReason = manualLightProfile === null ? "route_unsupported"
      : this.config.experimentalModelControls !== true ? "trial_disabled"
      : !settingRouteReady ? "route_not_ready"
      : !device.adminUserId || !this.#client.isAuthenticatedUser(device.adminUserId)
        && !(manualLightProfile.experimental && this.#manual2cLightMember(device, route?.peer)) ? "owner_account_required"
      : manualLightProfile.experimental && this.config.apiAuthenticationConfigured !== true ? "api_authentication_required"
      : manualLightProfile.experimental && this.#client.authenticatedBinding() === null ? "account_binding_unavailable"
      : manualLightProfile.experimental && route?.peer.adminUserId !== device.adminUserId ? "parent_owner_mismatch"
      : device.reads.manualFloodlightEnabled === undefined ? "state_unavailable" : "ready";
    const attachedT8426 = device.model === "T8426" && device.deviceType === 87
      && !!device.parentSerial && device.parentSerial !== device.serial;
    const showT8426Override = attachedT8426 && device.reads.manualFloodlightEnabled !== undefined
      && this.config.experimentalModelControls === true
      && settingRoute?.homeBaseAttached === true && settingRoute.peerModel === "T8030" && settingRoute.peerDeviceType === 18
      && device.channel !== null && device.channel >= 0 && device.channel <= 31
      && [...this.#devices.values()].filter(row => row.parentSerial === device.parentSerial && row.channel === device.channel).length === 1;
    const supportedDetections = cameraDetectionKinds(device, route?.homeBaseAttached, eventProfile, route?.peer);
    const s220Quality = device.model === "T8134" && experimentalSettingsReady && settingRouteReady && this.config.apiAuthenticationConfigured === true
      && this.#client.authenticatedBinding() !== null && settingRoute !== null
      && cameraSettingProfile(settingRoute, "streamingQuality") !== null
      && device.reads.streamingQualityTier !== undefined;
    const s340QualityReason = this.config.experimentalModelControls !== true ? "trial_disabled"
      : !device.adminUserId || !this.#client.isAuthenticatedUser(device.adminUserId) ? "owner_account_required"
      : this.config.apiAuthenticationConfigured !== true ? "api_authentication_required"
      : this.#client.authenticatedBinding() === null ? "account_binding_unavailable"
      : !settingRouteReady || settingRoute === null ? "route_unavailable"
      : route?.peer.adminUserId !== device.adminUserId ? "parent_owner_mismatch"
      : device.reads.s340LiveViewMode === undefined ? "live_mode_unconfirmed"
      : cameraSettingProfile(settingRoute, "streamingQuality")?.form !== "attached-quality" ? "route_unsupported"
      : device.reads.streamingQualityTier === undefined ? "quality_unconfirmed" : "ready";
    const s340Quality = s340QualityReason === "ready";
    const attachedT8171 = settingRoute !== null && isT8171SessionQualityRoute(settingRoute);
    const attachedQuality = attachedT8171 && this.#attachedQualityAdmitted(device)
      && this.#ppcsStreams.get(device.serial)?.hasAttachedQualityBinding(route!.peer.serial, device.channel, device.adminUserId) === true;
    const standaloneQuality = s220Quality || supportsStandaloneStreamingQuality(device, route, isPpcsRouteReady(device, this.#devices, dskPeerSerials));
    const liveSpeakerProfile = this.#liveSpeakerProfile(device, route);
    const identity: CameraIdentity = {
      deviceType: device.deviceType,
      serial: device.serial,
      name: device.name,
      model: device.model,
      catalogueStatus: catalogueIntegrationStatus(device.model, device.deviceType),
      ...(supportedDetections ? { supportedDetections } : {}),
      firmware: device.firmware,
      hardwareVersion: device.hardwareVersion ?? null,
      firmwareSubVersion: device.firmwareSubVersion ?? null,
      firmwareUpdateAvailable: device.firmwareUpdateAvailable ?? null,
      rssi: cameraSignal(device.reads),
      audioSettings: {
        microphoneEnabled: device.reads.microphoneEnabled ?? null,
        speakerEnabled: device.reads.speakerEnabled ?? null,
        recordingEnabled: device.reads.audioRecordingEnabled ?? null,
        speakerVolume: device.reads.speakerVolume ?? null,
      },
      talkbackSupported: supportsStandaloneC31Presets(device, route, isPpcsRouteReady(device, this.#devices, dskPeerSerials)),
      liveTalkbackEnabled: liveSpeakerProfile !== null,
      liveTalkbackSupported: liveSpeakerProfile !== null && isPpcsRouteReady(device, this.#devices, dskPeerSerials)
        && device.reads.speakerEnabled === true,
      motionSensitivityControlSupported: settingRouteReady && sensitivityProfile !== null
        && (sensitivityProfile.experimental !== true || this.config.experimentalModelControls === true
          && (experimentalSettingsReady || this.#hb2SensitivityMember(device, route?.peer)) && this.config.apiAuthenticationConfigured === true
          && this.#client.authenticatedBinding() !== null && route?.peer.adminUserId === device.adminUserId)
        && (!["motion-control", "solo-sensitivity"].includes(sensitivityProfile.form) || experimentalSettingsReady)
        && (sensitivityProfile.form !== "solo-sensitivity" || this.config.apiAuthenticationConfigured === true && this.#client.authenticatedBinding() !== null)
        && device.reads.motionSensitivityStep !== undefined,
      motionSensitivitySteps: sensitivityProfile?.ladder?.length ?? null,
      motionSensitivityExperimental: sensitivityProfile?.experimental === true,
      manualFloodlightControlSupported: manualLightReason === "ready",
      manualFloodlightControlReason: manualLightReason,
      lightBrightnessControlSupported: this.config.experimentalModelControls === true && settingRouteReady
        && !!settingRoute && cameraSettingProfile(settingRoute, "lightBrightness") !== null
        && !!device.adminUserId && this.#client.isAuthenticatedUser(device.adminUserId) && device.reads.lightBrightness !== undefined,
      homebaseChimeControlSupported: settingRouteReady && chimeProfile !== null && device.reads.homebaseChimeEnabled !== undefined,
      preferenceControls: supportsStandaloneC31Presets(device, route, isPpcsRouteReady(device, this.#devices, dskPeerSerials))
        ? c31PreferenceNames.filter((name) => c31PreferenceValue(device.reads, name) !== undefined) : [],
      reportedSettings: {
        preRecordingEnabled: device.reads.preRecordingEnabled ?? null,
        ringtoneVolume: device.reads.ringtoneVolume ?? null,
        soundDetectionSensitivity: device.reads.soundDetectionSensitivity ?? null,
        soundDetectionType: device.reads.soundDetectionType ?? null,
        soundRoundLookEnabled: device.reads.soundRoundLookEnabled ?? null,
        enhanceLightingEnabled: device.reads.enhanceLightingEnabled ?? null,
        lightBrightness: device.reads.lightBrightness ?? null,
        manualFloodlightEnabled: !attachedT8426 || showT8426Override
          ? device.reads.manualFloodlightEnabled ?? null : null,
        notificationIntervalMinutes: device.reads.notificationIntervalMinutes ?? null,
        rtspPublicationEnabled: device.reads.rtspPublicationEnabled ?? null,
        continuousRecordingEnabled: device.reads.continuousRecordingEnabled ?? null,
        streamingQualityTier: attachedT8171
          ? attachedQuality ? this.#ppcsStreams.get(device.serial)!.attachedStreamingQuality : null
          : device.reads.streamingQualityTier ?? null,
        recordingQualityTier: device.reads.recordingQualityTier ?? null,
        solarIntensity: device.reads.solarIntensity ?? null,
        solarConnected24h: device.reads.solarConnected24h ?? null,
        notificationStyle: device.reads.notificationStyle ?? null,
        watermarkMode: device.reads.watermarkMode ?? null,
        antiTheftDetectionEnabled: device.reads.antiTheftDetectionEnabled ?? null,
        spotlightEnabled: device.reads.spotlightEnabled ?? null,
        motionSensitivityRaw: device.reads.motionSensitivityRaw ?? null,
        motionSensitivityStep: device.reads.motionSensitivityStep ?? null,
        imageFlipped: device.reads.imageFlipped ?? null,
        statusLedEnabled: device.reads.statusLedEnabled ?? null,
        soundDetectionEnabled: device.reads.soundDetectionEnabled ?? null,
        homebaseChimeEnabled: device.reads.homebaseChimeEnabled ?? null,
        mechanicalChimeEnabled: device.reads.mechanicalChimeEnabled ?? null,
        wideDynamicRangeEnabled: device.reads.wideDynamicRangeEnabled ?? null,
        chimeVolume: device.reads.chimeVolume ?? null,
        doorbellVideoQuality: device.reads.doorbellVideoQuality ?? null,
        highCompressionEncoding: device.reads.highCompressionEncoding ?? null,
        workingMode: device.reads.workingMode ?? null,
        recordingDurationSeconds: device.reads.recordingDurationSeconds ?? null,
        recordingIntervalSeconds: device.reads.recordingIntervalSeconds ?? null,
        recordingAutoStop: device.reads.recordingAutoStop ?? null,
      },
      stationSerial: device.parentSerial,
      doorbellSupported: isDoorbellDevice(device),
      streamSupported: nvrLive || isPpcsStreamSupported(device, this.#devices, dskPeerSerials) || this.#doorbellRtcBinding(device),
      hlsIdleHandoverSupported: nvrLive,
      mainLensViewSupported: this.mainLensViewAdmitted(device.serial),
      nvrLayoutLenses: this.#nvrLayoutLenses(device),
      ...(device.model === "T85V0" && device.deviceType === 203 || nvrLive || this.config.experimentalT8420Live && device.model === "T8420" && device.deviceType === 3
        && route?.homeBaseAttached === false ? { startupSnapshotSupported: false } : {}),
      liveAudioExperimental: nvrLive ? experimentalS1Audio(device, this.#devices.get(device.parentSerial))
        : supportsExperimentalHb2LiveAudio(device, route, isPpcsStreamSupported(device, this.#devices, dskPeerSerials)),
      liveAudioSupported: nvrLive ? nvrLiveAudioAdmitted(device, this.#devices.get(device.parentSerial), nvrLive)
        : supportsCameraLiveAudio(device, route, isPpcsStreamSupported(device, this.#devices, dskPeerSerials)),
      enabled: device.reads.enabled ?? null,
      enableControlSupported: device.model === "T8417" && device.deviceType === 105 && route?.homeBaseAttached === false
        ? this.config.experimentalModelControls === true && this.config.apiAuthenticationConfigured === true
          && this.#client.authenticatedBinding() !== null && settingRouteReady && settingRoute !== null
          && this.#standaloneT8417EnableAccount(device, route.peer)
          && cameraSettingProfile(settingRoute, "cameraEnabled") !== null && typeof device.reads.enabled === "boolean"
        : device.model === "T8171" && route?.homeBaseAttached
        ? this.#attachedT8171SettingReady(device, "cameraEnabled") : device.model === "T8110" && device.deviceType === 10035
        ? experimentalSettingsReady && this.config.apiAuthenticationConfigured === true
          && this.#client.authenticatedBinding() !== null && settingRouteReady && settingRoute !== null
          && (!route?.homeBaseAttached || this.#attachedC35EnableAccount(device, route.peer))
          && cameraSettingProfile(settingRoute, "cameraEnabled") !== null && typeof device.reads.enabled === "boolean"
        : supportsCameraEnablement(
        device,
        route,
        isPpcsRouteReady(device, this.#devices, dskPeerSerials),
      ),
      streamingQualityControlSupported: standaloneQuality || s340Quality || attachedQuality,
      ...(attachedT8171 ? { streamingQualityControlScope: "active_stream" as const } : {}),
      ...(attachedT8171 ? { streamingQualityControlReason: this.#attachedQualityAdmitted(device)
        ? attachedQuality ? "ready" as const : "live_view_required" as const : this.#attachedQualityAdmissionReason(device) }
        : device.model === "T8170" && device.deviceType === 48 ? { streamingQualityControlReason: s340QualityReason } : {}),
      streamingQualityModes: attachedQuality ? T8171_SESSION_QUALITY_MODES : s340Quality ? S340_LIVE_QUALITY_MODES : s220Quality ? [
        { value: 0, name: "Auto" }, { value: 1, name: "Low" }, { value: 2, name: "Medium" }, { value: 3, name: "High" },
      ] : standaloneQuality ? device.model === "T817L" ? [
        { value: 0, name: "Auto" }, { value: 2, name: "Medium" }, { value: 3, name: "High" },
      ] : [
        { value: 0, name: "Auto" }, { value: 1, name: "HD (720P)" },
        { value: 2, name: "Full HD (1080P)" }, { value: 3, name: "2K" },
      ] : [],
      audioRecordingControlSupported: this.#attachedT8171SettingReady(device, "audioRecording")
        || supportsStandaloneAudioRecording(device, route, isPpcsRouteReady(device, this.#devices, dskPeerSerials)),
      motionDetectionEnabled: device.reads.motionDetectionEnabled ?? null,
      motionDetectionControlSupported: floodlight ? experimentalSettingsReady && settingRouteReady && !!settingRoute
        && cameraSettingProfile(settingRoute, "motionDetection") !== null && device.reads.motionDetectionEnabled !== undefined
        : device.reads.motionDetectionEnabled !== undefined
        && ((device.deviceType === 88 && device.model === "T8171") || (device.deviceType === 10_031 && device.model === "T817L" && route?.homeBaseAttached === false)
          ? supportsStandaloneMotionDetection(device, route, isPpcsRouteReady(device, this.#devices, dskPeerSerials))
            || supportsAttachedT8171MotionDetection(device, route, isPpcsRouteReady(device, this.#devices, dskPeerSerials))
          : supportsMotionDetectionControlRoute(route))
        && device.channel !== null
        && device.adminUserId !== null
        && isPpcsRouteReady(device, this.#devices, dskPeerSerials),
      guardMode: device.reads.guardMode ?? null,
      guardModeReadOnlySupported: this.config.experimentalModelControls === true
        && device.model === "T81A0" && device.deviceType === 10005 && device.category === "eufy_security"
        && route?.homeBaseAttached === false && route.peer.serial === device.serial
        && (device.channel === null || device.channel === 0),
      guardModeControlSupported: device.reads.guardMode !== undefined
        && supportsStandaloneGuardMode(device)
        && route?.homeBaseAttached === false
        && device.channel === 0
        && device.adminUserId !== null
        && device.userName !== null
        && isPpcsRouteReady(device, this.#devices, dskPeerSerials),
      guardModeRefreshSupported: supportsStandaloneGuardMode(device)
        && route?.homeBaseAttached === false
        && device.channel === 0
        && device.adminUserId !== null
        && isPpcsRouteReady(device, this.#devices, dskPeerSerials),
      nightVisionMode: device.reads.nightVisionMode ?? null,
      nightVisionModes: nightVisionModes(device),
      nightVisionControlSupported: supportsAttachedDoorbellNightVision(device, route,
        isPpcsRouteReady(device, this.#devices, dskPeerSerials)) || supportsStandaloneNightVision(device, route,
        isPpcsRouteReady(device, this.#devices, dskPeerSerials)) || (device.reads.nightVisionMode !== undefined
        && !isDoorbellDevice(device)
        && device.channel !== null
        && device.adminUserId !== null
        && ppcsStreamRoute(device, this.#devices)?.homeBaseAttached === true
        && isPpcsRouteReady(device, this.#devices, dskPeerSerials)),
      autoNightVisionEnabled: isAutoNightVisionDoorbell(device) && device.reads.autoNightVisionEnabled !== undefined
        ? device.reads.autoNightVisionEnabled
        : null,
      autoNightVisionControlSupported: device.reads.autoNightVisionEnabled !== undefined
        && isAutoNightVisionDoorbell(device)
        && device.channel !== null
        && device.adminUserId !== null
        && ppcsStreamRoute(device, this.#devices)?.homeBaseAttached === true
        && isPpcsRouteReady(device, this.#devices, dskPeerSerials),
      directionalPanControlSupported: this.#c37ControlRouteReady(device)
        || PanTiltController !== null && this.#panTiltAdmitted(device, PanTiltController),
      experimentalQuickResponseSupported: this.config.experimentalModelControls === true
        && this.config.apiAuthenticationConfigured === true && this.#client.authenticatedBinding() !== null
        && route !== null && isQuickResponseRoute(this.#modelTrialRoute(device, route)) && isPpcsRouteReady(device, this.#devices, dskPeerSerials),
      experimentalLightControlSupported: this.#c35LightRouteReady(device) || this.#c37ControlRouteReady(device)
        || Boolean(this.config.apiAuthenticationConfigured && this.modelControlTrials(device.serial).includes("manualLight")
          && isPpcsRouteReady(device, this.#devices, dskPeerSerials)),
      cameraLightControlSupported: this.#c35LightRouteReady(device) || this.#c37ControlRouteReady(device) || cameraLightControlProtocol(device, route) !== null
        && (cameraLightControlProtocol(device, route) !== "c31-json"
          || supportsStandaloneC31Presets(device, route, isPpcsRouteReady(device, this.#devices, dskPeerSerials)))
        && ppcsStreamRoute(device, this.#devices)?.homeBaseAttached === false
        && device.channel !== null
        && isPpcsRouteReady(device, this.#devices, dskPeerSerials),
      timedLightControlSupported: supportsTimedCameraLight(device, route)
        && ppcsStreamRoute(device, this.#devices)?.homeBaseAttached === false
        && device.channel !== null
        && isPpcsRouteReady(device, this.#devices, dskPeerSerials),
      cameraSirenControlSupported: supportsCameraSiren(device, ppcsStreamRoute(device, this.#devices))
        && device.channel !== null
        && device.adminUserId !== null
        && isPpcsRouteReady(device, this.#devices, dskPeerSerials),
      presetPositionControlSupported: this.#c37ControlRouteReady(device) || t817lControlsSupported || soloCamPanControlsSupported
        || supportsStandaloneC31Presets(device, route, isPpcsRouteReady(device, this.#devices, dskPeerSerials)),
      storedRecordingsSupported: supportsSoloCamStoredRecordings(device, route, isPpcsRouteReady(device, this.#devices, dskPeerSerials))
        || this.#homeBaseRecordingTrialAdmitted(device),
      aiTrackingControlSupported: this.#attachedT8171SettingReady(device, "aiTracking") || this.#c37TrackingReady(device) || t817lControlsSupported || supportsStandaloneAiTracking(
        device, route, isPpcsRouteReady(device, this.#devices, dskPeerSerials),
      ),
      aiTrackingEnabled: device.reads.aiTrackingEnabled ?? null,
      autoCruiseControlSupported: t817lControlsSupported
        || supportsStandaloneC31Presets(device, route, isPpcsRouteReady(device, this.#devices, dskPeerSerials)),
      battery: batteryState(device),
    };
    if (isT8442Camera(device)) return { ...identity, startupSnapshotSupported: false,
      liveAudioExperimental: identity.liveAudioSupported === true, talkbackSupported: false,
      enableControlSupported: false, streamingQualityControlSupported: false, streamingQualityModes: [],
      audioRecordingControlSupported: false, motionDetectionControlSupported: false, guardModeControlSupported: false,
      guardModeRefreshSupported: false, nightVisionControlSupported: false, nightVisionModes: [], autoNightVisionControlSupported: false,
      cameraLightControlSupported: false, directionalPanControlSupported: false, timedLightControlSupported: false, cameraSirenControlSupported: false,
      presetPositionControlSupported: false, storedRecordingsSupported: false, aiTrackingControlSupported: false,
      autoCruiseControlSupported: false, motionSensitivityControlSupported: false, homebaseChimeControlSupported: false,
      lightBrightnessControlSupported: false, manualFloodlightControlSupported: false, manualFloodlightControlReason: "route_unsupported" };
    if (!isE21(device)) return identity;
    const reads = device.reads.e21 ?? e21Readings([]);
    const mediaReady = this.config.experimentalModelControls === true && route?.homeBaseAttached === false
      && route.peer.serial === device.serial && device.channel === 0 && this.#e21Inventory.has(device.serial) && isPpcsRouteReady(device, this.#devices, dskPeerSerials);
    const controlReady = mediaReady && this.config.apiAuthenticationConfigured === true
      && Boolean(device.adminUserId) && this.#client.isAuthenticatedUser(device.adminUserId!) && !this.#recordingClosing;
    return { ...identity, careMonitor: true, startupSnapshotSupported: false, supportedDetections: [], rssi: null,
      carePreferences: reads.preferences, preferenceControls: controlReady ? e21PreferenceNames.filter((name) => reads.preferences[name] !== undefined) : [],
      preferenceRanges: Object.fromEntries(e21PreferenceNames.map((name) => [name, { minimum: e21PreferenceContracts[name].minimum, maximum: e21PreferenceContracts[name].maximum }])),
      streamSupported: mediaReady, liveAudioSupported: mediaReady, talkbackSupported: false,
      enabled: null, enableControlSupported: false, streamingQualityControlSupported: false, streamingQualityModes: [],
      audioRecordingControlSupported: false, motionDetectionControlSupported: false, guardModeControlSupported: false,
      guardModeRefreshSupported: false, nightVisionControlSupported: false, nightVisionModes: [], autoNightVisionControlSupported: false,
      cameraLightControlSupported: false, directionalPanControlSupported: false, timedLightControlSupported: false, cameraSirenControlSupported: false,
      presetPositionControlSupported: false, storedRecordingsSupported: false, aiTrackingControlSupported: false,
      autoCruiseControlSupported: false, motionSensitivityControlSupported: false, homebaseChimeControlSupported: false, lightBrightnessControlSupported: false, manualFloodlightControlSupported: false, manualFloodlightControlReason: "route_unsupported",
      battery: { supported: [], level: null, backupLevel: null, charging: null, health: null, temperature: null, lastChargingDays: null },
      audioSettings: { microphoneEnabled: reads.preferences.microphone === undefined ? null : reads.preferences.microphone === 1,
        speakerEnabled: reads.preferences.speaker === undefined ? null : reads.preferences.speaker === 1,
        recordingEnabled: reads.preferences.audioRecording === undefined ? null : reads.preferences.audioRecording === 1,
        speakerVolume: reads.preferences.speakerVolume ?? null },
    };
  }

  /**
   * Send an admitted light action, requiring fresh C37 native readback.
   * Experimental manual-light failures retain unknown state and emit the same
   * fixed diagnostic as the separate trial endpoint after trial cleanup.
   */
  setCameraLight(serial: string, enabled: boolean): Promise<void> {
    this.#assertRtcPreparationIdle();
    this.#assertLegacyCamera(serial);
    this.#assertNoModelTrial(serial);
    const selected = this.#devices.get(serial);
    if (this.modelControlTrials(serial).includes("manualLight")) {
      if (!this.config.apiAuthenticationConfigured) return Promise.reject(new Error("Experimental light controls require API authentication"));
      return this.performModelControlTrial(serial, { action: "manualLight", enabled }).then(() => undefined, error => {
        logger.warn("model_control_trial_failed", `Model control trial failed: model=${safeLogModel(selected?.model ?? "unknown")} action=manualLight state=unknown ${s120LightFailureDiagnostic(error)}`);
        throw error;
      });
    }
    if ((selected?.model === "T814X" && selected.deviceType === 10_037)
      || (selected?.model === "T8110" && selected.deviceType === 10035)) {
      return this.performModelControlTrial(serial, { action: "spotlight", enabled }).then(() => undefined);
    }
    const previous = this.#lightOperations.get(serial) ?? Promise.resolve();
    const current = previous.catch(() => undefined).then(async () => {
      const device = this.#devices.get(serial);
      const route = device ? ppcsStreamRoute(device, this.#devices) : null;
      const protocol = device ? cameraLightControlProtocol(device, route) : null;
      if (!device || !isSupportedMegaCamera(device) || protocol === null) {
        throw new Error("Camera light control is not supported for this camera");
      }
      if (protocol === "c31-json" && !supportsStandaloneC31Presets(device, route, true)) {
        throw new Error("C31 light control requires its authorized direct channel-zero route");
      }
      const peer = route?.peer;
      const dsk = peer ? await this.#dskKey(peer.serial) : null;
      if (
        route?.homeBaseAttached !== false
        || !peer?.p2pDid
        || !peer.p2pConnection
        || !dsk
        || device.channel === null
      ) {
        throw new Error("Camera light control requires a ready standalone route");
      }
      const session = new FirstPartyPpcsSession({
        stationSerial: peer.serial,
        p2pDid: peer.p2pDid,
        appConnection: peer.p2pConnection,
        localAddress: homeBaseLocalAddress(peer, this.config.homeBaseLocalAddresses ?? []),
        dskKey: dsk.key,
        channel: device.channel,
        cameraModel: device.model,
        accountId: device.adminUserId,
        homeBaseAttached: false,
        purpose: "control",
        maxSeconds: 30,
        ...(protocol === "c31-json"
          ? { resolveCipherKey: (cipherId: number) => this.#resolveCipherKey(cipherId, peer) } : {}),
      });
      try {
        await session.start();
        if (protocol === "c31-json") await session.writeStandaloneC31Light(enabled);
        else if (protocol === "int-string") await session.writeStandaloneCameraLight(enabled);
        else await session.writeTimedCameraLight(enabled);
      } finally {
        session.close();
      }
    }).catch((error: unknown) => {
      logger.warn("camera_light_failed", `Timed camera light command failed: error=${safeError(error)}`);
      throw error;
    });
    this.#lightOperations.set(serial, current);
    void current.finally(() => {
      if (this.#lightOperations.get(serial) === current) this.#lightOperations.delete(serial);
    }).catch(() => undefined);
    return current;
  }

  /**
   * Trigger or stop a proven camera siren, interrupting an earlier owned C31 pulse.
   *
   * C31 pulses retain their connection until an explicit stop is sent, including
   * cancellation and shutdown. Their promise covers the pulse and stop attempt,
   * not readable alarm state. Attached cameras retain their native duration path.
   */
  setCameraSiren(serial: string, durationSeconds: number): Promise<void> {
    this.#assertRtcPreparationIdle();
    this.#assertCameraControlsAdmitted(serial);
    this.#assertLegacyCamera(serial);
    this.#assertNoModelTrial(serial);
    if (!Number.isSafeInteger(durationSeconds) || durationSeconds < 0 || durationSeconds > 900) {
      return Promise.reject(new Error("Camera siren duration must be a whole number from 0 to 900 seconds"));
    }
    if (this.#recordingClosing) return Promise.reject(new Error("Camera provider is closing"));
    const device = this.#devices.get(serial);
    const route = device ? ppcsStreamRoute(device, this.#devices) : null;
    if (device && supportsStandaloneC31Presets(device, route, true) && durationSeconds > 30) {
      return Promise.reject(new Error("Standalone C31 siren pulses support at most 30 seconds"));
    }
    this.#cameraSirenAborters.get(serial)?.abort();
    const controller = new AbortController();
    this.#cameraSirenAborters.set(serial, controller);
    const previous = this.#cameraSirenOperations.get(serial) ?? Promise.resolve();
    const current = previous.catch(() => undefined).then(async () => {
      if (!controller.signal.aborted) await this.#writeCameraSiren(serial, durationSeconds, controller.signal);
    });
    this.#cameraSirenOperations.set(serial, current);
    void current.finally(() => {
      if (this.#cameraSirenOperations.get(serial) === current) this.#cameraSirenOperations.delete(serial);
      if (this.#cameraSirenAborters.get(serial) === controller) this.#cameraSirenAborters.delete(serial);
    }).catch(() => undefined);
    return current;
  }

  /** Own one siren transport and ensure every attempted C31 start has an explicit stop. */
  async #writeCameraSiren(serial: string, durationSeconds: number, signal: AbortSignal): Promise<void> {
    if (!Number.isSafeInteger(durationSeconds) || durationSeconds < 0 || durationSeconds > 900) {
      throw new Error("Camera siren duration must be a whole number from 0 to 900 seconds");
    }
    const device = this.#devices.get(serial);
    const route = device ? ppcsStreamRoute(device, this.#devices) : null;
    if (!device || !route || !isSupportedMegaCamera(device) || !supportsCameraSiren(device, route)) {
      throw new Error("Camera siren control is not supported for this camera");
    }
    const peer = route?.peer;
    const dsk = peer ? await this.#dskKey(peer.serial) : null;
    if (!peer?.p2pDid || !peer.p2pConnection || !dsk || device.channel === null || !device.adminUserId) {
      throw new Error("Camera siren control requires a ready camera route");
    }
    const session = new FirstPartyPpcsSession({
      stationSerial: peer.serial, p2pDid: peer.p2pDid, appConnection: peer.p2pConnection,
      localAddress: homeBaseLocalAddress(peer, this.config.homeBaseLocalAddresses ?? []),
      dskKey: dsk.key, channel: device.channel, cameraModel: device.model,
      accountId: device.adminUserId, homeBaseAttached: route.homeBaseAttached, purpose: "control", maxSeconds: 50,
      resolveCipherKey: (cipherId: number) => this.#resolveCipherKey(cipherId, peer),
    });
    const c31 = supportsStandaloneC31Presets(device, route, true);
    if (c31 && durationSeconds > 30) throw new Error("Standalone C31 siren pulses support at most 30 seconds");
    let stopNeeded = false;
    try {
      await session.start();
      if (c31) {
        if (signal.aborted) return;
        stopNeeded = durationSeconds > 0;
        await session.writeStandaloneC31Siren(durationSeconds > 0);
        if (durationSeconds > 0) {
          try { await cancellableDelay(durationSeconds * 1_000, undefined, { signal }); }
          catch (error) { if (!signal.aborted) throw error; }
        }
      } else {
        await session.writeCameraSiren(durationSeconds);
      }
    } finally {
      try { if (stopNeeded) await session.writeStandaloneC31Siren(false); }
      finally { session.close(); }
    }
  }

  /** Movement must not overlap another operation on this peer or any child sharing it. */
  #assertNoPanTiltConflict(device: MegaInventoryDevice): void {
    const peer = ppcsStreamRoute(device, this.#devices)!.peer;
    const related = [...this.#devices.values()].filter(row => (row.parentSerial || row.serial) === peer.serial || row.serial === peer.serial);
    const controls = [this.#cameraOperations, this.#cameraCapabilityOperations, this.#streamingQualityOperations,
      this.#audioRecordingOperations, this.#motionOperations, this.#nightVisionOperations, this.#guardModeOperations,
      this.#lightOperations, this.#cameraSirenOperations];
    const peerBusy = this.#recordingPeerReserved(device.serial) || this.#stationOperations.has(peer.serial);
    const cameraBusy = related.some(row => this.#streamStarts.has(row.serial) || controls.some(map => map.has(row.serial))
      || this.#panControlOperations.has(row.serial));
    if (this.#localMotionAborters.size || peerBusy || cameraBusy) throw new Error("Wait for camera operations before moving the camera");
  }

  /** Select only: null means no open viewer; an unready viewer must not authorize another connection. */
  #viewerForPanTilt(device: MegaInventoryDevice) {
    const route = ppcsStreamRoute(device, this.#devices)!;
    const peer = route.peer;
    if (!route.homeBaseAttached) {
      if (device.model !== "T8417" || device.deviceType !== 105) return null;
      const session = this.#ppcsStreams.get(device.serial);
      if (!session || session.stats.closeReason !== "open") return null;
      const binding = { stationSerial: peer.serial, p2pDid: peer.p2pDid!, appConnection: peer.p2pConnection!,
        channel: device.channel!, accountId: device.adminUserId };
      if (!session.hasDirectViewerBinding(binding)) throw new Error("Wait for the camera viewer to become ready");
      return { source: device, session, binding, homeBaseAttached: false as const };
    }
    const related = [...this.#devices.values()].filter(row => (row.parentSerial || row.serial) === peer.serial || row.serial === peer.serial);
    const viewers = related.flatMap(source => {
      const session = this.#ppcsStreams.get(source.serial);
      if (!session || session.stats.closeReason !== "open") return [];
      const binding = { stationSerial: peer.serial, p2pDid: peer.p2pDid!, appConnection: peer.p2pConnection!,
        channel: source.channel!, accountId: source.adminUserId };
      return [{ source, session, binding, homeBaseAttached: true as const }];
    });
    if (!viewers.length) return null;
    const viewer = viewers.find(({ session, binding }) => session.hasHomeBaseViewerBinding(binding));
    if (!viewer) throw new Error("Wait for the HomeBase viewer to become ready");
    return viewer;
  }

  /** Borrow an eligible viewer or own an isolated control session on an idle peer. */
  #runRegisteredPanTilt(device: MegaInventoryDevice, direction: "left" | "right" | "up" | "down", Controller: PanTiltDevice): Promise<void> {
    const route = ppcsStreamRoute(device, this.#devices)!;
    const peer = route.peer;
    const generation = this.#startupGeneration, account = this.#client.authenticatedBinding();
    const checkRequest = (): void => {
      if (!account?.()) throw new Error("Pan request changed or retired");
      const live = this.#devices.get(device.serial), livePeer = this.#devices.get(peer.serial);
      if (!live || !livePeer || !this.#inventoryRouteCurrent(device, peer, generation)) throw new Error("Pan route changed or retired");
      const endpointUnchanged = peer.p2pDid === livePeer.p2pDid && peer.p2pConnection === livePeer.p2pConnection;
      const controllerUnchanged = panTiltDevice(live, ppcsStreamRoute(live, this.#devices)) === Controller;
      if (!endpointUnchanged || !controllerUnchanged || !this.#panTiltAdmitted(live, Controller)) throw new Error("Pan route changed or retired");
    };
    checkRequest();
    this.#assertNoPanTiltConflict(device);
    const release = this.#reserveTrialPeer(peer.serial);
    return (async () => {
      let ownedSession: FirstPartyPpcsSession | undefined;
      try {
        const viewer = this.#viewerForPanTilt(device);
        const activeViewer = [...this.#ppcsStreams.keys()].some(serial =>
          (this.#devices.get(serial)?.parentSerial || serial) === peer.serial);
        if (!viewer && activeViewer) throw new Error("Close live view before using pan controls");
        const current = (): void => {
          checkRequest();
          if (!viewer) return;
          const liveSource = this.#devices.get(viewer.source.serial);
          const sourceUnchanged = liveSource && !inventoryBindingChanged(viewer.source, liveSource);
          const viewerStillOwned = this.#ppcsStreams.get(viewer.source.serial) === viewer.session
            && (viewer.homeBaseAttached
              ? viewer.session.hasHomeBaseViewerBinding(viewer.binding)
              : viewer.session.hasDirectViewerBinding(viewer.binding));
          if (!sourceUnchanged || !viewerStillOwned) {
            throw new Error(viewer.homeBaseAttached ? "HomeBase viewer control route changed or retired" : "Camera viewer control route changed or retired");
          }
        };
        if (!viewer) {
          ownedSession = await this.#panControlSession(device);
          current();
          this.#trialSessions.set(peer.serial, ownedSession);
          await ownedSession.start();
        }
        const session = viewer?.session ?? ownedSession!;
        current();
        await session.movePanTilt(direction, current, transport => new Controller(transport, device.channel!), device.channel!);
        current();
      } finally {
        try { ownedSession?.close(); await ownedSession?.waitUntilClosed(); }
        finally {
          if (ownedSession && this.#trialSessions.get(peer.serial) === ownedSession) this.#trialSessions.delete(peer.serial);
          release();
        }
      }
    })();
  }

  /** Select a registered controller; legacy unregistered controls retain their original path. */
  panCamera(serial: string, direction: "left" | "right" | "up" | "down"): Promise<void> {
    this.#assertRtcPreparationIdle();
    this.#assertLegacyCamera(serial);
    this.#assertNoModelTrial(serial);
    const selected = this.#devices.get(serial);
    const Controller = selected && panTiltDevice(selected, ppcsStreamRoute(selected, this.#devices));
    if (selected && Controller && this.#panTiltAdmitted(selected, Controller) && ["left", "right", "up", "down"].includes(direction)) {
      return this.#runRegisteredPanTilt(selected, direction, Controller);
    }
    if (!["left", "right", "up", "down"].includes(direction) || !selected || !this.#c37ControlRouteReady(selected)) {
      return Promise.reject(new Error("Direct camera movement is unavailable"));
    }
    return this.#queuePanControl(serial, "pan", async (session, current, observe) => {
      const device = this.#devices.get(serial)!;
      const route = ppcsStreamRoute(device, this.#devices)!;
      current();
      observe("write");
      await session.writeModelControlTrial({ action: "ptz", direction }, this.#modelTrialRoute(device, route), current);
      current();
    });
  }

  /**
   * Read fresh preset slots on the admitted route, sharing a decoded viewer.
   * A read during live startup rejects instead of replacing its media owner.
   * Idle reads still own and retire their separate control connection.
   */
  async getCameraPresetPositions(serial: string): Promise<readonly CameraPresetPosition[]> {
    this.#assertRtcPreparationIdle();
    this.#assertLegacyCamera(serial);
    this.#assertNoModelTrial(serial);
    let positions: readonly CameraPresetPosition[] = [];
    await this.#queuePanControl(serial, "preset_query", async (session, current, observe) => {
      observe("query");
      positions = await session.queryPresetPositions(current);
    });
    return positions;
  }

  /** Move once to an enabled stored position after refreshing slot occupancy. */
  selectCameraPresetPosition(serial: string, index: number): Promise<void> {
    this.#assertRtcPreparationIdle();
    this.#assertLegacyCamera(serial);
    this.#assertNoModelTrial(serial);
    if (!Number.isSafeInteger(index) || index < 0 || index > 9) {
      return Promise.reject(new Error("Camera preset index must be between 0 and 9"));
    }
    return this.#queuePanControl(serial, "preset_position", async (session, current, observe) => {
      observe("query");
      const positions = await session.queryPresetPositions(current);
      if (!positions.some((position) => position.index === index && position.enabled)) {
        throw new Error("Camera preset position is not enabled");
      }
      current();
      observe("write");
      await session.selectPresetPosition(index, current);
    });
  }

  /** Write verified tracking and require fresh cloud confirmation on admitted standalone routes. */
  setCameraAiTracking(serial: string, enabled: boolean, signal?: AbortSignal): Promise<void> {
    const selected = this.#devices.get(serial);
    if (selected?.model === "T8171" && ppcsStreamRoute(selected, this.#devices)?.homeBaseAttached) {
      return this.#queueAttachedT8171Setting(serial, { setting: "aiTracking", value: enabled }, signal).then(() => undefined);
    }
    this.#assertRtcPreparationIdle();
    this.#assertLegacyCamera(serial);
    const nvr = this.#devices.get(serial);
    if (nvr && this.#nvrLiveAdmitted(nvr, this.#devices.get(nvr.parentSerial))) {
      return this.#runNvrLiveControl(serial, { kind: "tracking", value: enabled ? 1 : 0 }, signal).then(() => undefined);
    }
    this.#assertNoModelTrial(serial);
    return this.#queuePanControl(serial, "ai_tracking", async (session, current, observe) => {
      const device = this.#devices.get(serial);
      const confirmPreference = device && (this.#c37TrackingReady(device)
        || supportsStandaloneAiTracking(device, ppcsStreamRoute(device, this.#devices), true));
      current();
      observe("write");
      if (device && this.#c37TrackingReady(device)) {
        const route = ppcsStreamRoute(device, this.#devices)!;
        try {
          await session.writeModelControlTrial({ action: "aiTracking", enabled }, this.#modelTrialRoute(device, route), current);
        } catch (error) {

          // A lost receipt does not establish whether tracking changed. Keep
          // the single dispatch and let fresh inventory decide below.
          if (!(error instanceof CameraControlAcknowledgementTimeoutError)) throw error;
          current();
        }
      } else await session.writeAiTracking(enabled);
      current();
      if (!confirmPreference) return;

      // Pre-write device-info overrides must not satisfy a fresh cloud confirmation.
      const cached = this.#liveDeviceReads.get(serial);
      if (cached) {
        const { aiTrackingEnabled: _stale, ...remaining } = cached;
        this.#liveDeviceReads.set(serial, remaining);
      }
      const readDeadline = Date.now() + 65_000;
      observe("confirmation_read");
      for (let attempt = 0; attempt < 13 && Date.now() < readDeadline; attempt += 1) {
        current();
        await this.#refreshInventoryReads();
        current();
        if (this.#devices.get(serial)?.reads.aiTrackingEnabled === enabled) return;
        await delay(5_000);
      }
      throw new Error("Camera AI tracking write was not confirmed by readback");
    });
  }

  /** Send the reversible automatic-cruise action proven on local hardware. */
  setCameraAutoCruise(serial: string, enabled: boolean): Promise<void> {
    this.#assertRtcPreparationIdle();
    this.#assertLegacyCamera(serial);
    this.#assertNoModelTrial(serial);
    return this.#queuePanControl(serial, "auto_cruise", (session) => session.writeAutoCruise(enabled));
  }

  /**
   * Serialize pan actions on a decoded viewer or a separately owned control peer.
   * Separate peers retain their reservation through local disconnect completion,
   * including query failures, so a queued live lookup cannot overtake their END.
   */
  #queuePanControl(
    serial: string,
    action: string,
    operation: (session: FirstPartyPpcsSession, current: () => void,
      observe: (stage: "query" | "write" | "confirmation_read") => void) => Promise<void>,
  ): Promise<void> {
    const selected = this.#devices.get(serial);
    const c37Request = selected?.model === "T814X" && selected.deviceType === 10_037;
    const queuedGeneration = this.#startupGeneration;
    let c37Stage = "admission";
    const observe = (stage: "query" | "write" | "confirmation_read"): void => { c37Stage = stage; };
    const previous = this.#panControlOperations.get(serial) ?? Promise.resolve();
    const current = previous.catch(() => undefined).then(async () => {
      const device = this.#devices.get(serial);
      const c37 = device && this.#c37ControlRouteReady(device)
        && (action === "ai_tracking" ? this.#c37TrackingReady(device) : action === "pan" || action === "preset_query" || action === "preset_position");
      if (c37Request && (!c37 || !device || queuedGeneration !== this.#startupGeneration
        || inventoryBindingChanged(selected!, device) || selected!.p2pDid !== device.p2pDid
        || selected!.p2pConnection !== device.p2pConnection)) {
        throw new Error("Queued C37 control route changed or retired");
      }
      if (!device || !isSupportedMegaCamera(device) || (!supportsPresetPositions(device) && !c37)) {
        throw new Error("Pan and tracking controls are not supported for this camera");
      }
      const generation = this.#startupGeneration;
      const current = (): void => {
        if (!c37) return;
        const live = this.#devices.get(serial);
        if (generation !== this.#startupGeneration || !live || inventoryBindingChanged(device, live)
          || device.p2pDid !== live.p2pDid || device.p2pConnection !== live.p2pConnection
          || !this.#c37ControlRouteReady(live) || (action === "ai_tracking" && !this.#c37TrackingReady(live))) {
          c37Stage = "ownership";
          throw new Error("C37 control route changed or retired");
        }
      };
      if (this.#recordingPeerReserved(serial)) {
        throw new Error("Wait for this camera peer's recording retrieval before using pan controls");
      }
      if (action === "auto_cruise" && !device.model.toUpperCase().startsWith("T817L")) {
        throw new Error("Automatic cruise has not been verified for this camera");
      }
      if (action === "ai_tracking" && (device.model === "T8171"
        || ppcsStreamRoute(device, this.#devices)?.homeBaseAttached === false)
        && !c37 && !supportsStandaloneAiTracking(device, ppcsStreamRoute(device, this.#devices),
          isPpcsRouteReady(device, this.#devices, new Set(this.#dskKeys.keys())))) {
        throw new Error("Camera AI tracking requires a known preference and ready direct route");
      }
      if (c37) {
        c37Stage = "initial_read";
        await this.#refreshInventoryReads();
        current();
      }
      const active = this.#ppcsStreams.get(serial);
      const route = ppcsStreamRoute(device, this.#devices);
      if (c37 && (active?.stats.closeReason === "open" || this.#streamStarts.has(serial))) {
        throw new Error("Close live view before using C37 controls");
      }
      if (route?.homeBaseAttached === false && device.model === "T817L"
        && action !== "preset_query" && action !== "preset_position" && action !== "auto_cruise" && action !== "ai_tracking") {
        throw new Error("This standalone camera action has not been verified");
      }
      if (active && !(device.model === "T817L" && action === "ai_tracking")
        && (supportsSoloCamPresetControl(device, route, true)
        || supportsStandaloneC31Presets(device, route, true))
        && active.stats.closeReason === "open" && active.stats.camId > 0
        && active.stats.videoOutputFrames > 0) {

        // Admitted pan controls share the decoded viewer connection and its owner.
        // C31 tracking retains its separately verified owned control session.
        await operation(active, current, observe);
        return;
      }
      if (action === "preset_query" && (this.#streamStarts.has(serial)
        || active?.stats.closeReason === "open")) {
        throw new Error("Wait for live video to finish starting before reading presets");
      }
      await this.stopStream(serial);
      current();
      c37Stage = "session";
      const session = await this.#panControlSession(device);
      try {
        current();
        await session.start();
        current();
        await operation(session, current, observe);
        current();
      } finally {
        session.close();
        await session.waitUntilClosed();
      }
    }).catch((error: unknown) => {
      if (c37Request) logger.warn("camera_c37_control_failed", `action=${["pan", "ai_tracking", "preset_query", "preset_position"].includes(action) ? action : "unsupported"} stage=${c37Stage}`);
      else logger.warn("camera_t817l_control_failed", `Camera pan control failed: action=${action} error=${safeError(error)}`);
      throw error;
    });
    this.#panControlOperations.set(serial, current);
    void current.finally(() => {
      if (this.#panControlOperations.get(serial) === current) this.#panControlOperations.delete(serial);
    }).catch(() => undefined);
    return current;
  }

  /** Build an owned control session without broadening model-specific tracking eligibility. */
  async #panControlSession(device: MegaInventoryDevice): Promise<FirstPartyPpcsSession> {
    const route = ppcsStreamRoute(device, this.#devices);
    const peer = route?.peer;
    const dsk = peer ? await this.#dskKey(peer.serial) : null;
    const PanTiltController = panTiltDevice(device, route);
    if (!route || !peer?.p2pDid || !peer.p2pConnection || !dsk || device.channel === null || !device.adminUserId
      || (route.homeBaseAttached
        ? !device.model.toUpperCase().startsWith("T817L") && !supportsSoloCamPresetControl(device, route, true)
          && !(PanTiltController && this.#panTiltAdmitted(device, PanTiltController))
        : !supportsStandalonePanControl(device, route, true) && !supportsStandaloneC31Presets(device, route, true)
          && !this.#c37ControlRouteReady(device)
          && !(PanTiltController && this.#panTiltAdmitted(device, PanTiltController)))) {
      throw new Error("Camera pan controls require a verified ready route");
    }
    return new FirstPartyPpcsSession({
      stationSerial: peer.serial,
      p2pDid: peer.p2pDid,
      appConnection: peer.p2pConnection,
      localAddress: homeBaseLocalAddress(peer, this.config.homeBaseLocalAddresses ?? []),
      dskKey: dsk.key,
      channel: device.channel,
      cameraModel: device.model,
      cameraDeviceType: device.deviceType,
      stationModel: peer.model,
      stationDeviceType: peer.deviceType,
      accountId: device.adminUserId,
      homeBaseAttached: route.homeBaseAttached,
      purpose: "control",
      maxSeconds: device.model === "T8171" && device.deviceType === 88 ? 60 : 40,
      resolveCipherKey: (cipherId: number) => this.#resolveCipherKey(cipherId, peer),
    });
  }

  /** Trigger or stop a HomeBase siren through the station-side duration command. */
  async setHomeBaseSiren(serial: string, durationSeconds: number): Promise<HomeBaseState> {
    this.#assertRtcPreparationIdle();
    this.#assertNoModelTrial(serial);
    if (!Number.isSafeInteger(durationSeconds) || durationSeconds < 0 || durationSeconds > 900) {
      throw new Error("HomeBase siren duration must be a whole number from 0 to 900 seconds");
    }
    return this.#queueStationOperation(serial, true, async (session) => {
      await session.setSiren(durationSeconds);
      return session.readState(false);
    }, "discovered");
  }

  #recordStationRefreshFailure(serial: string, error: unknown): void {
    const failures = (this.#stationRefreshFailures.get(serial) ?? 0) + 1;
    this.#stationRefreshFailures.set(serial, failures);
    const station = this.#stations.get(serial);
    if (station) {
      const connected = stationConnectedAfterRefreshFailure(station.connected, failures);
      if (connected !== station.connected) {
        const updated = { ...station, connected };
        this.#stations.set(serial, updated);
        this.#events?.station(updated);
      }
    }
    if (failures === 1 || failures % 15 === 0) {
      logger.warn("station_refresh_unavailable", `HomeBase state refresh unavailable: failures=${failures} error=${safeError(error)}`);
    }
  }

  #recordStationRefreshSuccess(serial: string): void {
    const failures = this.#stationRefreshFailures.get(serial) ?? 0;
    this.#stationRefreshFailures.delete(serial);
    if (failures > 0) logger.info("station_refresh_recovered", `HomeBase state refresh recovered after failures=${failures}`);
  }

  #publishNvrMode(serial: string, source: NvrRtcSession, observation: NvrEffectiveModeObservation | null,
    current: () => boolean): void {
    const owners = this.#nvrModeObservationOwners.get(serial);
    if (observation === null) {
      if (!owners?.sources.delete(source) || owners.sources.size) return;
      this.#nvrModeObservationOwners.delete(serial);
    } else {
      if (!current()) return;

      // Repeated readings refresh their source without retiring another connection
      // that still confirms this mode. A changed mode replaces the old owners.
      if (owners && owners.mode === observation.mode) {
        const joining = !owners.sources.has(source);
        owners.sources.add(source);
        if (joining) return;
      } else {
        this.#nvrModeObservationOwners.set(serial, { mode: observation.mode, sources: new Set([source]) });
      }
      this.#nvrModePushTimes.set(serial, Math.max(this.#nvrModePushTimes.get(serial) ?? 0, Date.now()));
    }
    const identity = this.#devices.get(serial), previous = this.#stations.get(serial);
    if (!previous || observation !== null
      && (identity?.model !== "T8N00" || identity.deviceType !== 300 || identity.category !== "eufy_security")) return;
    const mode = observation?.mode ?? null;
    const updated = { ...previous, effectiveMode: mode, stateReadSupported: true,
      effectiveModeSource: mode === null ? null : "nvr_rtc" as const,
      effectiveModeReportedAt: mode === null ? null : new Date().toISOString() };
    this.#stations.set(serial, updated);
    try { this.#events?.station(updated); } catch {}
  }

  #modeObserverBinding(device: MegaInventoryDevice, parent: MegaInventoryDevice | undefined): parent is MegaInventoryDevice {
    return device.model === "T8E00" && device.deviceType === 301 && device.category === "eufy_security"
      && !!parent && parent.model === "T8N00" && parent.deviceType === 300 && parent.category === "eufy_security"
      && (!parent.parentSerial || parent.parentSerial === parent.serial) && device.serial !== parent.serial
      && Number.isInteger(device.channel) && device.channel !== null && device.channel >= 0 && device.channel <= 254
      && typeof parent.adminUserId === "string" && /^[A-Za-z0-9_-]{1,255}$/.test(parent.adminUserId)
      && device.adminUserId === parent.adminUserId
      && this.#nvrExplicitOwners.get(device.serial) === parent.adminUserId
      && this.#nvrExplicitOwners.get(parent.serial) === parent.adminUserId
      && [...this.#devices.values()].filter(row => row.parentSerial === parent.serial && row.serial !== parent.serial && row.channel === device.channel).length === 1;
  }

  #syncNvrModeObserver(): void {
    this.#nvrModeInventoryAt = performance.now();
    const admission = (result: "disabled" | "unavailable" | "eligible"): void => {
      if (this.#nvrModeAdmission === result) return;
      this.#nvrModeAdmission = result;
      if (result !== "disabled") logger.info("nvr_mode_observer_admission", `result=${result}`);
    };
    if (!this.config.experimentalNvrModeObserver) {
      admission("disabled"); this.#nvrModeObserver.setTarget(null); return;
    }
    if (!this.config.apiAuthenticationConfigured
      || this.#recordingClosing || this.#rtcPreparation.gated || !this.#client.isAuthenticated) {
      admission("unavailable"); this.#nvrModeObserver.setTarget(null); return;
    }
    const eligible = [...this.#devices.values()].filter(device => this.#modeObserverBinding(device, this.#devices.get(device.parentSerial)));
    if (new Set(eligible.map(device => device.parentSerial)).size !== 1) { admission("unavailable"); this.#nvrModeObserver.setTarget(null); return; }
    const device = eligible.sort((a, b) => a.channel! - b.channel!)[0]!, parent = this.#devices.get(device.parentSerial)!;

    // The foreground call can report modes itself. Resume the separate
    // observer only on a fresh inventory pass after the foreground lease ends.
    if ([...this.#nvrTrials.values(), ...this.#nvrOwnCalls.values()].some(entry => entry.station.serial === parent.serial)
      || this.#nvrIdleCallCount(parent.serial)) {
      admission("unavailable"); this.#nvrModeObserver.setTarget(null); return;
    }
    admission("eligible");
    const generation = this.#startupGeneration;
    const current = (): boolean => {
      const child = this.#devices.get(device.serial), station = this.#devices.get(parent.serial), now = performance.now();
      return !this.#recordingClosing && !this.#rtcPreparation.gated && generation === this.#startupGeneration
        && this.#client.isAuthenticated && this.#nvrModeInventoryAt !== null && now >= this.#nvrModeInventoryAt
        && now - this.#nvrModeInventoryAt <= 180_000 && !!child && !!station
        && !inventoryBindingChanged(device, child) && !inventoryBindingChanged(parent, station)
        && this.#modeObserverBinding(child, station) && !this.#nvrControlReserved(parent.serial);
    };
    this.#nvrModeObserver.setTarget({ key: JSON.stringify([generation, this.#nvrBindingKey(device)]), current,
      create: async (signal, active, report) => {
        let abort: (() => void) | undefined;
        try {
          if (!active()) throw new NvrTrialError("cancelled");
          const context = await Promise.race([
            this.#client.nvrSignallingContext(parent.serial, this.config.experimentalNvrRegion ?? "auto", signal),
            new Promise<never>((_, reject) => { abort = () => reject(new NvrTrialError("cancelled"));
              signal.addEventListener("abort", abort, { once: true }); if (signal.aborted) abort(); }),
          ]);
          if (!active()) throw new NvrTrialError("cancelled");
          return new NvrRtcSession({ station: parent.serial, camera: device.serial, channel: device.channel!, cameraType: 301,
            administrator: parent.adminUserId!, context, signal, current: active, onEffectiveMode: report,
            maximumLifetimeMilliseconds: null, modeObserver: true,
            ready: () => { throw new NvrTrialError("admission"); } });
        } catch (error) {
          if (this.#client.isSessionInvalidError(error)) throw new NvrTrialError("region_or_authorization_rejected");
          throw error;
        } finally { if (abort) signal.removeEventListener("abort", abort); }
      },
      report: (source, observation) => this.#publishNvrMode(parent.serial, source, observation, current),
    });
  }

  #clearNvrEffectiveModes(events: ProviderEvents, preserveRtc = false): void {
    for (const station of this.#stations.values()) {
      if (!station.effectiveModeReportedAt) continue;
      if (preserveRtc && station.effectiveModeSource === "nvr_rtc" && this.#nvrModeObservationOwners.has(station.serial)) continue;
      const updated = { ...station, effectiveMode: null, effectiveModeReportedAt: null, effectiveModeSource: null };
      this.#stations.set(station.serial, updated);
      try { events.station(this.#publishedStation(updated)); } catch {}
    }
    if (!preserveRtc) this.#nvrModeObservationOwners.clear();
  }

  #handlePush(events: ProviderEvents, event: MegaPushEvent): void {
    if (this.#rtcPreparation.gated) return;
    const station = this.#stations.get(event.stationSerial);
    const stationIdentity = this.#devices.get(event.stationSerial);
    const nvrState = station && stationIdentity ? applyNvrModePush(station, stationIdentity, event,
      this.#nvrModePushStartedAt, this.#nvrModePushTimes.get(station.serial) ?? null, Date.now()) : null;
    if (nvrState) {
      this.#nvrModeObservationOwners.delete(station!.serial);
      this.#nvrModePushTimes.set(station!.serial, event.transportSentAtMilliseconds!);
      this.#stations.set(station!.serial, nvrState); events.station(nvrState);
    } else if (station?.guardModeControlSupported && event.eventType === 9) {
      const updated = {
        ...station,
        guardMode: validGuardMode(event.guardMode) ? event.guardMode : station.guardMode,
        effectiveMode: validGuardMode(event.effectiveMode) ? event.effectiveMode : station.effectiveMode,
      };
      this.#stations.set(station.serial, updated);
      events.station(this.#publishedStation(updated));
    } else if (station?.controlsSupported && event.eventType === 10 && event.alarmType !== null) {
      const updated = { ...station, alarmActive: ![0, 1, 15, 16, 17].includes(event.alarmType) };
      this.#stations.set(station.serial, updated);
      events.station(this.#publishedStation(updated));
    }
    const device = this.#devices.get(event.cameraSerial);
    const e50 = device !== undefined && isE50(device);
    const t8203 = device?.model === "T8203" && device.deviceType === 93;
    const t8203PressAccepted = t8203 && this.#t8203PressTrialAdmitted(device)
      && event.stationSerial === device.serial && doorbellPushKind(event) === "press";
    const e50PersonAccepted = e50 && isE50PersonPush(event)
      && event.stationSerial === (device.parentSerial || device.serial)
      && stationIdentity?.category === "eufy_security";
    const radarMotion = isT8213HomeBase3RadarMotion(event, device, stationIdentity);
    const personName = e50 ? null : personNameFromPush(event);
    events.pushDiagnostic({
      receivedAt: new Date().toISOString(),
      cameraSerial: event.cameraSerial,
      cameraName: event.cameraName,
      type: null,
      eventType: event.eventType,
      messageType: event.messageType,
      notificationStyle: event.notificationStyle,
      personName,
      hasPersonName: personName !== null,
      hasPictureUrl: event.pictureUrl !== null,
      hasFilePath: event.filePath !== null,
      hasFetchId: event.fetchId !== null,
      hasSenseId: event.senseId !== null,
    });
    logger.info(
      "push_received",
      safePushLogSummary(
        event,
        device ?? null,
        stationIdentity !== undefined && !stationIdentity.parentSerial,
        station !== undefined,
        e50PersonAccepted,
        radarMotion,
        t8203PressAccepted,
      ) + ` visit_ref=${this.#visitLogReference(event)}`,
    );
    if (this.#locks?.acceptPushHint(event)) return;

    // A lock change, including auto-lock, is worth an early cloud read. It does not contact the lock.
    if (event.eventType !== null && isLockChangeEvent(event.eventType)
      && this.#classicLocks.some(lock => lock.serial === event.cameraSerial && lock.controlSupported)) {
      logger.info("lock_push_refresh", `event_type=${event.eventType}`);
      void this.#refreshInventoryReads().catch(() => undefined);
      return;
    }
    if (e50) {
      if (!e50PersonAccepted) return;
      const admitPicture = this.#e50EventPicturesAdmitted(device) && Boolean(event.eventId);
      const delivery = this.#pushDeduplicator.observe(event.cameraSerial, event.eventId, event.eventType,
        admitPicture && event.pictureUrl !== null);
      if (delivery.handleState) events.person(event.cameraSerial, true, null);
      if (admitPicture && delivery.handleState) this.#claimPushPicture(event, device, device, false);
      if (delivery.retainPicture) this.#queuePushSnapshot(events, event);
      return;
    }
    if (device && isT8442Camera(device) && event.stationSerial !== (device.parentSerial || device.serial)) return;
    if (!device) return;
    if (t8203) {
      if (t8203PressAccepted
        && this.#pushDeduplicator.observe(device.serial, event.eventId, event.eventType, false).handleState) {
        events.doorbell(device.serial, true, null);
      }
      return;
    }
    const doorbellPush = doorbellPushKind(event, device);
    const ringCarriesDetection = doorbellPush === "press" && doorbellPushKind(event) === "detection";

    // The wired T8200 can ring before its picture arrives. Let that visit own
    // the eventual image, and ignore another station before deduplicating it.
    const standaloneT8200Ring = doorbellPush === "press" && device.model === "T8200"
      && device.deviceType === 5 && device.category === "eufy_security"
      && (!device.parentSerial || device.parentSerial === device.serial);
    if (standaloneT8200Ring && event.stationSerial !== device.serial) return;
    const delivery = this.#pushDeduplicator.observe(
      event.cameraSerial,
      event.eventId,
      event.eventType,
      event.pictureUrl !== null,
    );
    const careKind = careMonitorPushKind(device, event.messageType, event.eventType);
    const historyOnlyPicture = delivery.handleState && this.config.experimentalHomeBaseEventImages
      && device.model === "T8214" && device.deviceType === 94 && event.pictureUrl === null;
    const pictureEventAccepted = !isE21(device)
      || careKind !== null && event.stationSerial === (device.parentSerial || device.serial);
    if (delivery.handleState && isSupportedMegaCamera(device) && pictureEventAccepted
      && (delivery.retainPicture || standaloneT8200Ring && event.eventId !== null
        || cameraDetectionKind(event.eventType) !== null
        || event.eventType === 1 && genericSecurityDetectionKinds(event).length > 0
        || (this.config.experimentalHomeBaseEventNames || historyOnlyPicture) && isDoorbellDevice(device) && doorbellPush === "press")) {
      const route = ppcsStreamRoute(device, this.#devices);
      const parent = route?.peer ?? this.#devices.get(device.parentSerial) ?? device;
      const historyEligible = supportsEventPictureHistory(device, route, true) && event.stationSerial === route!.peer.serial;
      this.#claimPushPicture(event, device, parent, historyEligible);
    }
    if (isE21(device)) {
      if (careKind !== null && event.stationSerial === (device.parentSerial || device.serial)) {
        if (delivery.handleState) events.sensorDetection(event.cameraSerial, careKind, true);
        if (delivery.retainPicture) this.#queuePushSnapshot(events, event);
      }
      return;
    }
    if ((delivery.retainPicture || historyOnlyPicture) && isSupportedMegaCamera(device)) this.#queuePushSnapshot(events, event);

    // A delivered station remains part of ownership if a camera binding changes.
    const detectionEventIdentity = event.eventId
      ? JSON.stringify([this.#startupGeneration, event.eventId, event.eventType, event.stationSerial]) : null;
    const personDelivery = cameraDetectionKind(event.eventType) === "person"
      || event.eventType === 1 && genericSecurityDetectionKinds(event).includes("person")
      || isDoorbellDevice(device) && (doorbellPush === "detection" || ringCarriesDetection);
    const pressDelivery = isDoorbellDevice(device) && doorbellPush === "press";
    const nameOwner = this.#pictureOwners.get(device.serial);
    if (personName !== null && nameOwner && event.eventId !== null && nameOwner.event.eventId === event.eventId
      && nameOwner.event.eventType === event.eventType && nameOwner.event.stationSerial === event.stationSerial) nameOwner.nameRecoveryStopped = true;
    if (nameOwner && event.eventId !== null && nameOwner.event.eventId === event.eventId
      && nameOwner.event.eventType === event.eventType && nameOwner.event.stationSerial === event.stationSerial
      && nameOwner.event.recording && event.recording && (nameOwner.event.recording.id !== event.recording.id
        || nameOwner.event.recording.storagePath !== event.recording.storagePath)) {
      nameOwner.nameRecoveryStopped = true; nameOwner.nameRecoveryReferenceChanged = true;
    }
    if (personName === null && detectionEventIdentity && (personDelivery || pressDelivery)) {
      this.#queueHistoryName(events, event, detectionEventIdentity, pressDelivery ? "doorbell" : "person");
    }
    if (!delivery.handleState) {
      if (isSupportedMegaCamera(device) && isDoorbellDevice(device) && doorbellPush === "press"
        && detectionEventIdentity && personName !== null) {
        events.doorbellName?.(event.cameraSerial, detectionEventIdentity, personName);
      }
      if (isSupportedMegaCamera(device) && personDelivery && detectionEventIdentity && personName !== null) {
        events.personName?.(event.cameraSerial, detectionEventIdentity, personName);
      }
      return;
    }
    if ((device.deviceType === 2 || device.deviceType === 126) && event.eventType === 3 && event.sensorOpen !== null) {
      events.sensorContact(event.cameraSerial, event.sensorOpen);
      return;
    }
    if ((device.deviceType === 10 || device.deviceType === 127) && event.eventType === 14) {
      this.#pendingSensorMotionCloudConfirmations.set(event.cameraSerial, { receivedAt: Date.now() });
      events.sensorMotion(event.cameraSerial, true);
      return;
    }
    if (doorbellPush !== null && isDoorbellDevice(device)) {
      if (doorbellPush === "press") {
        events.doorbell(event.cameraSerial, true, personName, detectionEventIdentity);
        if (!ringCarriesDetection) return;
      }
      const kinds = new Set(event.detectionEvidence);
      if (personName !== null) kinds.add("person");
      if (kinds.has("person")) events.person(event.cameraSerial, true, personName, detectionEventIdentity);
      events.motion(event.cameraSerial, true);
      for (const kind of kinds) {
        if (kind !== "person") events.detection(event.cameraSerial, kind, true);
      }
      return;
    }
    const detection = radarMotion ? "motion" : cameraDetectionKind(event.eventType);
    if (!detection) return;
    if (detection === "motion") {

      // Older HomeBase camera notifications use the generic security event.
      // A fetch id or structured AI result supplies the classification hidden
      // by that generic code. Motion remains true for every generic security
      // event, including those without more specific AI evidence.
      const kinds = event.eventType === 1 ? genericSecurityDetectionKinds(event) : ["motion"] as const;
      for (const kind of kinds) {
        if (kind === "motion") events.motion(event.cameraSerial, true);
        else if (kind === "person") events.person(event.cameraSerial, true, personName, detectionEventIdentity);
        else events.detection(event.cameraSerial, kind, true);
      }
    } else if (detection === "person") events.person(event.cameraSerial, true, personName, detectionEventIdentity);
    else events.detection(event.cameraSerial, detection, true);
  }

  /** Require the exact HB2 model and this account's current owner or administrator role. */
  #hb2VolumeTrialAccount(device: MegaInventoryDevice | undefined): boolean {
    return !!device && device.model === "T8010" && device.deviceType === 0 && device.category === "eufy_security"
      && (!device.parentSerial || device.parentSerial === device.serial) && !!device.adminUserId
      && (this.#client.isAuthenticatedUser(device.adminUserId) || (device.memberType === 1 || device.memberType === 2)
        && !!device.memberUserId && this.#client.isAuthenticatedUser(device.memberUserId));
  }

  /** Keep each volume independent, withholding writes while its local baseline is missing. */
  #hb2VolumeTrialReady(serial: string, field: "alarmVolume" | "promptVolume"): boolean {
    const station = this.#stations.get(serial), value = station?.[field];
    return this.config.experimentalModelControls === true && this.config.apiAuthenticationConfigured === true
      && this.#client.authenticatedBinding() !== null && this.#hb2VolumeTrialAccount(this.#devices.get(serial))
      && station?.connected === true && typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 26;
  }

  /** Publish trial capabilities without granting HB2 the unrelated managed station commands. */
  /**
   * Add the fields a station's exact model admits beyond its inventory state:
   * the T8N00's multi-view camera, and the HomeBase 2 volume trials.
   */
  #publishedStation(station: HomeBaseState): HomeBaseState {
    const device = this.#devices.get(station.serial);
    if (device?.model === "T8N00" && device.deviceType === 300) {
      const admitted = this.nvrMultiViewAdmitted(station.serial);
      return { ...station, nvrMultiViewSupported: admitted,
        nvrMultiViewDoorbellSupported: admitted && this.#nvrMultiViewCells(device, true).some(cell => isDoorbellDevice(cell)) };
    }
    if (device?.model !== "T8010" || device.deviceType !== 0 || !this.config.experimentalModelControls) return station;
    return { ...station, volumeControlsExperimental: true,
      alarmVolumeControlSupported: this.#hb2VolumeTrialReady(station.serial, "alarmVolume"),
      promptVolumeControlSupported: this.#hb2VolumeTrialReady(station.serial, "promptVolume") };
  }

  async #writeStationValue(
    serial: string,
    field: "guardMode" | "alarmVolume" | "promptVolume" | "alarmTone",
    expected: number,
    write: (session: HomeBasePpcsSession) => Promise<void>,
    access: StationAccess = "managed",
  ): Promise<HomeBaseState> {
    let attempted = false;
    try {
      return await this.#queueStationOperation(serial, true, async (session, current) => {
        if (access === "volume") {
          current?.();
          const baseline = (await session.readState(false))[field];
          current?.();
          if (typeof baseline !== "number" || !Number.isInteger(baseline) || baseline < 1 || baseline > 26) throw new Error("HomeBase volume baseline unavailable");
        }
        const result = await confirmStationWrite(
          field,
          expected,
          async () => { current?.(); attempted = true; await write(session); current?.(); },
          async () => { current?.(); const observed = await session.readState(false); current?.(); return observed; },
        );
        if (result.acknowledgementTimedOut) {
          logger.warn(
            "station_command_acknowledgement_missing",
            `HomeBase command was confirmed by readback after its acknowledgement timed out: command=${field}`,
          );
        }
        return result.observed;
      }, access);
    } catch (error) {
      if (access === "volume" && attempted) {
        const unknown = { ...this.#requireStation(serial), [field]: null, connected: false };
        this.#stations.set(serial, unknown);
        this.#events?.station(this.#publishedStation(unknown));
      }
      logger.warn(
        "station_command_failed",
        `HomeBase station command failed: command=${field} error=${safeError(error)}`,
      );
      throw error;
    }
  }

  #queueStationOperation(
    serial: string,
    interruptMedia: boolean,
    operation: (session: HomeBasePpcsSession, current?: () => void) => Promise<HomeBasePpcsState>,
    access: StationAccess = "managed",
  ): Promise<HomeBaseState> {
    const previous = this.#stationOperations.get(serial) ?? Promise.resolve(this.#requireStation(serial));
    const current = previous.catch(() => this.#requireStation(serial)).then(async () => {
      const identity = this.#devices.get(serial);
      const accessSupported = identity && (
        access === "managed" ? isHomeBase3(identity)
          : access === "guard-mode" ? supportsHomeBaseGuardMode(identity)
            : access === "volume" ? this.config.experimentalModelControls === true && this.config.apiAuthenticationConfigured === true
              && this.#client.authenticatedBinding() !== null && this.#hb2VolumeTrialAccount(identity)
            : isDiscoveredHomeBase(identity)
      );
      if (!identity || !accessSupported || !identity.p2pDid || !identity.adminUserId) {
        throw new Error("HomeBase local command identity is unavailable");
      }
      const generation = this.#startupGeneration, binding = access === "volume" ? this.#client.authenticatedBinding() : null;
      const currentVolume = (): void => {
        if (access !== "volume") return;
        const current = this.#devices.get(serial);
        if (this.#recordingClosing || generation !== this.#startupGeneration || !binding?.() || !current
          || inventoryBindingChanged(identity, current) || identity.p2pDid !== current.p2pDid || !this.#hb2VolumeTrialAccount(current)) throw new Error("HomeBase volume account changed");
      };
      const freshVolume = async (): Promise<void> => {
        if (access !== "volume") return;
        currentVolume();
        const inventory = await this.#client.inventory();
        if (inventory.devices.filter(row => row.device_sn === serial).length !== 1) throw new Error("HomeBase volume identity changed");
        const fresh = parseMegaInventory(inventory).find(row => row.serial === serial);
        if (!fresh || inventoryBindingChanged(identity, fresh) || identity.p2pDid !== fresh.p2pDid || !this.#hb2VolumeTrialAccount(fresh)) throw new Error("HomeBase volume permission unavailable");
        currentVolume();
      };
      try { await freshVolume(); }
      catch (error) {
        if (access === "volume") {
          const unavailable = { ...this.#requireStation(serial), connected: false };
          this.#stations.set(serial, unavailable);
          this.#events?.station(this.#publishedStation(unavailable));
        }
        throw error;
      }
      if (this.#stationHasRecordingReservation(serial)) {
        if (interruptMedia) throw new Error("Wait for HomeBase recording retrieval before changing station settings");
        return this.#requireStation(serial);
      }
      if (access === "volume" && this.#stationHasActiveMedia(serial)) throw new Error("Close HomeBase live views before changing trial volume");
      if (interruptMedia) await this.#stopStationMedia(serial);
      else if (this.#stationHasActiveMedia(serial)) return this.#requireStation(serial);
      const destination = homeBaseLocalAddressSelection(identity, this.config.homeBaseLocalAddresses ?? []);
      const session = new HomeBasePpcsSession({
        serial,
        p2pDid: identity.p2pDid,
        accountId: identity.adminUserId,
        userName: identity.userName ?? "Home Assistant",
        localAddress: destination.address,
        storageProtocol: isHomeBase3(identity) ? "homebase3" : "homebase2",
        firmware: identity.firmware,
      });
      try {
        await session.connect();
        currentVolume();
        const observed = await operation(session, access === "volume" ? currentVolume : undefined);
        await freshVolume();
        this.#applyHomeBaseChildParams(serial, observed.childParams);
        if (observed.storageDiagnostic && !this.#stationStorageDiagnosticLogged.has(serial)) {
          this.#stationStorageDiagnosticLogged.add(serial);
          const storageMedium = isHomeBase3(identity) ? "hdd" : "sd";
          logger.info(
            "homebase_storage_observed",
            homeBaseStorageLogSummary(
              identity.model,
              observed.storageDiagnostic,
              observed.storage?.[storageMedium] ?? null,
              storageMedium,
            ),
          );
        }
        const updated = mergeHomeBaseState(this.#requireStation(serial), observed);
        this.#stations.set(serial, updated);
        const published = this.#publishedStation(updated);
        this.#events?.station(published);
        return published;
      } catch (error) {
        logger.warn("homebase_session_failed", `model=${safeLogModel(identity.model)} local_lookup_source=${destination.source} ${session.diagnostics()}`);
        if (interruptMedia) {
          const updated = { ...this.#requireStation(serial), connected: false };
          this.#stations.set(serial, updated);
          this.#events?.station(this.#publishedStation(updated));
        }
        throw error;
      } finally {
        session.close();
        await session.waitUntilClosed();
      }
    });
    this.#stationOperations.set(serial, current);
    void current.finally(() => {
      if (this.#stationOperations.get(serial) === current) this.#stationOperations.delete(serial);
    }).catch(() => undefined);
    return current;
  }

  #applyHomeBaseChildParams(stationSerial: string, params: readonly HomeBaseChildParam[]): void {
    const byChannel = new Map<number, HomeBaseChildParam[]>();
    for (const param of params) {
      const rows = byChannel.get(param.channel) ?? [];
      rows.push(param);
      byChannel.set(param.channel, rows);
    }
    for (const device of this.#devices.values()) {
      if (device.parentSerial !== stationSerial || device.channel === null) continue;
      const rows = byChannel.get(device.channel);
      if (!rows) {
        this.#liveDeviceReads.delete(device.serial);
        this.#liveDeviceParamTypes.delete(device.serial);
        continue;
      }
      const reads = safeInventoryReads(
        rows.map(({ type, value }) => ({ param_type: type, param_value: value })),
        device.deviceType,
        device.model,
      );
      const paramTypes = [...new Set(rows.map(({ type }) => type))].sort((left, right) => left - right);
      const previous = this.#liveDeviceReads.get(device.serial);
      this.#liveDeviceReads.set(device.serial, reads);
      this.#liveDeviceParamTypes.set(device.serial, paramTypes);
      const merged = {
        ...device,
        paramTypes: [...new Set([...device.paramTypes, ...paramTypes])].sort((left, right) => left - right),
        reads: { ...device.reads, ...reads },
      };
      this.#devices.set(device.serial, merged);
      if (previous?.batteryLevel !== reads.batteryLevel && reads.batteryLevel !== undefined) {
        logger.info(
          "camera_live_battery_observed",
          [
            `model=${JSON.stringify(device.model)}`,
            `channel=${device.channel}`,
            `cloud_level=${device.reads.batteryLevel ?? "missing"}`,
            `live_level=${reads.batteryLevel}`,
          ].join(" "),
        );
      }
      if (isSupportedMegaCamera(merged)) this.#events?.camera(this.#cameraIdentity(merged));
      publishHomeBaseChildSensorObservation(merged, this.#events);
    }
  }

  #requireStation(serial: string): HomeBaseState {
    const station = this.#stations.get(serial);
    if (!station) throw new Error(`Unknown HomeBase: ${serial}`);
    return station;
  }

  #reserveTrialPeer(peer: string): () => void {
    if (this.#trialPeers.has(peer)) throw new Error("Wait for the model control trial to finish");
    const owner = Symbol();
    this.#trialPeers.set(peer, owner);
    return () => { if (this.#trialPeers.get(peer) === owner) this.#trialPeers.delete(peer); };
  }

  #generalRtcReserved(serial: string): boolean {
    const parent = this.#devices.get(serial)?.parentSerial || serial;
    return [...this.#generalRtcTrials.values()].some(entry => entry.parent === parent);
  }

  async #withGeneralRtcLockOperation<T>(serial: string, operation: () => Promise<T>): Promise<T> {
    this.#generalRtcLockOperations.set(serial, (this.#generalRtcLockOperations.get(serial) ?? 0) + 1);
    try { return await operation(); }
    finally {
      const remaining = (this.#generalRtcLockOperations.get(serial) ?? 1) - 1;
      if (remaining) this.#generalRtcLockOperations.set(serial, remaining);
      else this.#generalRtcLockOperations.delete(serial);
    }
  }

  #nvrControlReserved(peer: string): boolean {
    const now = performance.now();
    return this.#nvrGuardLatches.has(peer) || this.#nvrGuardEntries.has(peer) || this.#nvrPowerEntries.has(peer)
      || (this.#nvrGuardCooldowns.get(peer) ?? 0) > now || (this.#nvrPowerCooldowns.get(peer) ?? 0) > now;
  }

  #recordingPeerReserved(serial: string): boolean {
    const peer = this.#devices.get(serial)?.parentSerial || serial;
    if (this.#trialPeers.has(peer)) return true;
    return [...this.#recordingReservations].some((camera) => (this.#devices.get(camera)?.parentSerial || camera) === peer);
  }

  #stationHasRecordingReservation(stationSerial: string): boolean {
    if (this.#trialPeers.has(stationSerial)) return true;
    return [...this.#recordingReservations].some((serial) => this.#devices.get(serial)?.parentSerial === stationSerial);
  }

  #stationHasActiveMedia(stationSerial: string): boolean {
    return this.#stationHasRecordingReservation(stationSerial)
      || this.#homeBaseMotionOperations.has(stationSerial)
      || [...this.#ppcsStreams.keys()].some(serial => this.#devices.get(serial)?.parentSerial === stationSerial)
      || (["T8010", "T8030"].includes(this.#devices.get(stationSerial)?.model ?? "")
        && [...this.#streamStarts.entries()].some(([serial, ticket]) => !ticket.cancelled
          && this.#devices.get(serial)?.parentSerial === stationSerial));
  }

  async #stopStationMedia(stationSerial: string): Promise<void> {
    const owned = new Set([...this.#ppcsStreams.keys(), ...this.#streamStarts.keys()]);
    const serials = [...owned].filter(serial => this.#devices.get(serial)?.parentSerial === stationSerial);
    await Promise.all(serials.map(serial => this.stopStream(serial)));
  }

  /**
   * Retire picture and late-name work at a provider lifetime boundary. The client still owns
   * in-flight downloads, but their queues must not delay the replacement lifetime.
   * Generation checks discard any picture returned by those retired downloads.
   */
  #retirePictureOwners(): void {
    for (const owner of this.#pictureOwners.values()) owner.controller.abort();
    this.#pictureOwners.clear(); this.#pictureRecoveryCooldowns.clear();
    this.#pushSnapshotQueues.clear();
  }

  /** Assign image work to this visit and stop any image read it replaces. */
  #claimPushPicture(event: MegaPushEvent, device: MegaInventoryDevice, parent: MegaInventoryDevice, historyEligible: boolean): void {
    const previous = this.#pictureOwners.get(device.serial);
    if (previous && this.#pictureOwnerCurrent(previous) && previous.event.recording && event.recording
      && event.recording.triggerMilliseconds < previous.event.recording.triggerMilliseconds) return;
    previous?.controller.abort();
    this.#pictureOwners.delete(device.serial);
    this.#pictureOwners.set(device.serial, { event, controller: new AbortController(), generation: this.#startupGeneration,
      device, parent, historyEligible });
    if (this.#pictureOwners.size > 256) {
      const first = this.#pictureOwners.keys().next().value!;
      this.#pictureOwners.get(first)?.controller.abort();
      this.#pictureOwners.delete(first);
    }
  }

  /** Require the current accepted visit, original inventory binding and provider lifetime. */
  #pictureOwnerCurrent(owner: PushPictureOwner): boolean {
    return !owner.controller.signal.aborted && owner.generation === this.#startupGeneration
      && this.#pictureOwners.get(owner.device.serial) === owner && !this.#rtcPreparation.gated
      && !!this.#devices.get(owner.device.serial) && !!this.#devices.get(owner.parent.serial)
      && !inventoryBindingChanged(owner.device, this.#devices.get(owner.device.serial)!)
      && !inventoryBindingChanged(owner.parent, this.#devices.get(owner.parent.serial)!)
      && (!isE50(owner.device) || this.#e50EventPicturesAdmitted(this.#devices.get(owner.device.serial)!));
  }

  /**
   * Correlate one notification-owned visit within this provider lifetime only.
   * The keyed digest includes the camera, station and generation, so redeliveries
   * remain joinable while unrelated visits and replacement lifetimes differ.
   * A missing event identity stays unavailable rather than using arrival time.
   */
  #visitLogReference(event: MegaPushEvent): string {
    if (!event.eventId) return "unavailable";
    return createHmac("sha256", this.#visitLogSecret)
      .update(JSON.stringify([this.#startupGeneration, event.cameraSerial, event.stationSerial, event.eventId, event.eventType]))
      .digest("hex").slice(0, 16);
  }

  /**
   * Read visit-owned metadata on fixed event-relative deadlines. Busy media is
   * never displaced. Terminal categories explain skipped or retired work without
   * publishing notification references, names or device/account identities.
   */
  #queueHistoryName(events: ProviderEvents, event: MegaPushEvent, identity: string, kind: "person" | "doorbell"): void {
    const owner = this.#pictureOwners.get(event.cameraSerial), reference = event.recording;
    const visitReference = this.#visitLogReference(event);
    const device = this.#devices.get(event.cameraSerial), route = device ? ppcsStreamRoute(device, this.#devices) : null;
    if (!this.config.experimentalHomeBaseEventNames || !device || !supportsEventNameHistory(device, route, true)
      || owner?.nameRecoveryStarted || owner?.nameRecoveryStopped) return;
    const unavailable = (reason: "notification_reference_unavailable" | "api_authentication_required" | "visit_or_binding_changed"
      | "expired" | "peer_busy" | "query_failed" | "no_name" | "reference_changed", checks = 0, busySkips = 0,
      historyResult: EventNameRecoveryOutcome | "not_observed" | "selected_name_rejected" = "not_observed"): void => {
      logger.info("homebase_name_recovery_unavailable", `Late-name recovery ended reason=${reason} checks=${checks} busy_skips=${busySkips} history_result=${historyResult} visit_ref=${visitReference}`);
    };
    if (!this.config.apiAuthenticationConfigured) { unavailable("api_authentication_required"); return; }
    if (!owner || !event.eventId || !reference) {
      logger.info("homebase_name_recovery_unavailable", "Late-name recovery ended reason=notification_reference_unavailable checks=0 busy_skips=0"
        + ` reference=${event.recordingReferenceProblem ?? "unknown"} visit_identity_present=${Boolean(event.eventId)}`
        + (event.recordingReferenceShape ? ` path_shape=${event.recordingReferenceShape.pathShape} path_calendar=${event.recordingReferenceShape.calendar} trigger_clock=${event.recordingReferenceShape.clock}` : "")
        + ` visit_ref=${visitReference}`);
      return;
    }
    if (event.stationSerial !== route?.peer.serial
      || owner.event.eventId !== event.eventId || owner.event.eventType !== event.eventType
      || owner.event.recording?.id !== reference.id || owner.event.recording.storagePath !== reference.storagePath
      || !this.#pictureOwnerCurrent(owner)) { unavailable("visit_or_binding_changed"); return; }
    const current = (): boolean => this.#pictureOwnerCurrent(owner) && !owner.nameRecoveryStopped
      && Date.now() - reference.triggerMilliseconds >= -5_000 && Date.now() - reference.triggerMilliseconds <= 600_000;
    if (!current()) { unavailable("expired"); return; }
    owner.nameRecoveryStarted = true;
    void (async () => {
      let checks = 0, busySkips = 0;
      let historyResult: EventNameRecoveryOutcome | "not_observed" | "selected_name_rejected" = "not_observed";
      let reason: "no_name" | "peer_busy" | "query_failed" = "no_name";
      try {
        for (const offset of [10_000, 60_000, 540_000]) {
          await this.eventRecoveryWait(Math.max(0, reference.triggerMilliseconds + offset - Date.now()), owner.controller.signal);
          if (!current()) return;
          if (this.#recordingPeerReserved(event.cameraSerial) || this.#stationHasActiveMedia(owner.parent.serial)) {
            busySkips++; reason = "peer_busy"; continue;
          }
          const remaining = reference.triggerMilliseconds + 600_000 - Date.now();
          if (remaining <= 0) return;
          const signal = AbortSignal.any([owner.controller.signal, AbortSignal.timeout(Math.min(60_000, remaining))]);
          let name: string | null;
          checks++;
          historyResult = "not_observed";
          try {
            name = await this.#recordingOperation(event.cameraSerial, signal,
              session => session.recoverEventName(reference, signal, outcome => { historyResult = outcome; }), "event_names");
          } catch { reason = "query_failed"; continue; }
          if (!current()) return;
          const recognized = personNameFromPush({ eventType: event.eventType, personName: name, content: null });
          if (recognized !== null) {
            owner.nameRecoveryStopped = true;
            if (kind === "doorbell") events.doorbellName?.(event.cameraSerial, identity, recognized);
            else events.personName?.(event.cameraSerial, identity, recognized);
            logger.info("homebase_name_recovered", `An exact notification-owned history record supplied a familiar name visit_ref=${visitReference}`);
            return;
          }
          if (name !== null) historyResult = "selected_name_rejected";
          reason = "no_name";
        }
      } finally {
        if (owner.generation === this.#startupGeneration && !this.#recordingClosing && (!owner.nameRecoveryStopped || owner.nameRecoveryReferenceChanged)) {
          unavailable(owner.nameRecoveryReferenceChanged ? "reference_changed" : Date.now() - reference.triggerMilliseconds >= 600_000 ? "expired"
            : !this.#pictureOwnerCurrent(owner) ? "visit_or_binding_changed" : reason, checks, busySkips, historyResult);
        }
      }
    })().catch(() => undefined);
  }

  /** Recover once on an idle peer, returning bytes only while the same visit still owns the picture. */
  async #recoverPushPicture(event: MegaPushEvent, owner: PushPictureOwner): Promise<Buffer> {
    const reference = event.recording, age = reference ? Date.now() - reference.triggerMilliseconds : Infinity;
    if (!owner.historyEligible || !this.config.experimentalHomeBaseEventImages || !this.config.apiAuthenticationConfigured || !event.eventId
      || !reference || !recordingPathDate(reference.storagePath) || age < -5_000 || age > 300_000
      || !this.#pictureOwnerCurrent(owner) || this.#panControlOperations.has(event.cameraSerial)
      || this.#recordingPeerReserved(event.cameraSerial) || (this.#pictureRecoveryCooldowns.get(owner.parent.serial) ?? 0) > performance.now()) {
      throw new EventPictureUnavailableError("provider_preflight");
    }
    const now = performance.now();
    for (const [peer, until] of this.#pictureRecoveryCooldowns) if (until <= now) this.#pictureRecoveryCooldowns.delete(peer);
    this.#pictureRecoveryCooldowns.set(owner.parent.serial, now + 10_000);
    if (this.#pictureRecoveryCooldowns.size > 100) this.#pictureRecoveryCooldowns.delete(this.#pictureRecoveryCooldowns.keys().next().value!);
    let bytes: Buffer | undefined;
    let readerStarted = false;
    try {
      const signal = owner.controller.signal;
      const read = (): Promise<Buffer> => this.#recordingOperation(event.cameraSerial, signal, async session => {
        readerStarted = true;
        const data = await session.recoverEventPicture(reference, signal);
        bytes = data;
        if (!this.#pictureOwnerCurrent(owner)) throw new EventNameHistoryError("cancelled");
        return data;
      }, "event_picture");
      try {
        bytes = await read();
      } catch (error) {
        if (owner.device.model !== "T8214" || owner.device.deviceType !== 94
          || !(error instanceof EventPictureUnavailableError) || error.pictureStage !== "record_not_on_page") throw error;

        // The recording operation drains the first session and releases its reservation before rejecting.
        if (!this.#pictureOwnerCurrent(owner)) throw new EventNameHistoryError("cancelled");
        try {
          await this.eventRecoveryWait(5_000, signal);
        } catch (waitError) {
          if (signal.aborted) throw new EventNameHistoryError("cancelled");
          throw waitError;
        }
        if (!this.#pictureOwnerCurrent(owner)) throw new EventNameHistoryError("cancelled");
        const retryAge = Date.now() - reference.triggerMilliseconds;
        const device = this.#devices.get(event.cameraSerial);
        const route = device ? ppcsStreamRoute(device, this.#devices) : null;
        if (retryAge < -5_000 || retryAge > 300_000 || !route?.homeBaseAttached || route.peer.serial !== owner.parent.serial
          || this.#panControlOperations.has(event.cameraSerial) || this.#recordingPeerReserved(event.cameraSerial)
          || this.#stationHasActiveMedia(owner.parent.serial)) throw error;

        readerStarted = false;
        bytes = await read();
      }
      if (!this.#pictureOwnerCurrent(owner)) throw new EventNameHistoryError("cancelled");
      return bytes;
    } catch (error) {
      bytes?.fill(0);
      if (!readerStarted && (!owner.controller.signal.aborted && this.#pictureOwnerCurrent(owner))
        && (!(error instanceof EventNameHistoryError) || error.code === "unavailable")) {
        throw new EventPictureUnavailableError("session_setup");
      }
      throw error;
    }
  }

  #queuePushSnapshot(events: ProviderEvents, event: MegaPushEvent): void {
    if (this.#rtcPreparation.gated) return;
    const generation = this.#startupGeneration, owner = this.#pictureOwners.get(event.cameraSerial);
    if (owner && !(owner.event === event || event.eventId !== null && owner.event.eventId === event.eventId
      && owner.event.eventType === event.eventType && (!owner.event.recording
        || owner.event.recording.id === event.recording?.id && owner.event.recording.storagePath === event.recording.storagePath))) return;
    const device = this.#devices.get(event.cameraSerial);
    if (device && isE50(device) && !owner) return;
    const previous = this.#pushSnapshotQueues.get(event.cameraSerial) ?? Promise.resolve();
    const current = previous.then(async () => {
      if (generation !== this.#startupGeneration || owner && !this.#pictureOwnerCurrent(owner)) return;
      const camera = this.#devices.get(event.cameraSerial);
      const context: EventImageContext = camera ? {
        model: camera.model,
        ...(camera.deviceType !== null ? { deviceType: camera.deviceType } : {}),
        ...(camera.parentSerial ? { topology: camera.parentSerial !== camera.serial ? "attached" : "direct" } : {}),
      } : {};
      let picture: { data: Buffer } | null, recovered = false;

      /** Retain only closed failure categories, never exception messages or returned history. */
      const recoveryUnavailable = (error: unknown): void => {
        const codes = ["unavailable", "invalid_request", "invalid_response", "cancelled", "timeout", "busy"];
        const result = error instanceof EventNameHistoryError && codes.includes(error.code) ? error.code : "unknown";
        logger.info("push_snapshot_recovery_unavailable", `The matching recording thumbnail could not be recovered reason=${!event.eventId ? "visit_identity_unavailable" : !event.recording ? "notification_reference_unavailable" : "matching_thumbnail_unavailable"}${!event.recording ? pushRecordingReferenceDiagnostic(event.recordingReferenceProblem, event.recordingReferenceShape) : ""} recovery_result=${result} recovery_stage=${error instanceof EventPictureResponseError || error instanceof EventPictureUnavailableError ? error.pictureStage : "unknown"}${eventPicturePageDiagnostic(error)}`);
      };
      const recover = async (): Promise<{ data: Buffer }> => {
        if (!event.recording) {
          throw new EventNameHistoryError("unavailable");
        }
        const data = await this.#recoverPushPicture(event, owner!);
        recovered = true;
        logger.info("push_snapshot_recovered", "Recovered the matching recording thumbnail from HomeBase");
        return { data };
      };
      try { picture = await downloadPushSnapshot(this.#client, event, this.#devices, this.config.eventImageCapture, context, owner?.controller.signal); }
      catch (error) {
        if (!(error instanceof MediaHttpError) || error.failure.status !== 404 || !owner?.historyEligible
          || !this.config.experimentalHomeBaseEventImages) throw error;
        try {
          picture = await recover();
        } catch (recoveryError) {
          recoveryUnavailable(recoveryError);
          throw error;
        }
      }
      if (picture === null && owner?.historyEligible && this.config.experimentalHomeBaseEventImages) {
        try { picture = await recover(); }
        catch (error) {
          recoveryUnavailable(error);
          return;
        }
      }
      if (picture) {
        if (generation !== this.#startupGeneration || owner && !this.#pictureOwnerCurrent(owner)) {
          picture.data.fill(0);
          return;
        }
        events.snapshot(event.cameraSerial, picture.data, "image/jpeg");
        logger.info("push_snapshot_retained", `Eufy push snapshot retained request_style=${recovered ? "homebase_recording" : "authenticated"}`);
      }
      if (device && isE50(device)) logger.info("e50_event_picture", `result=${picture ? "retained" : "unavailable"}`);
    }).catch((error: unknown) => {
      if (generation !== this.#startupGeneration || owner && !this.#pictureOwnerCurrent(owner)) return;
      if (device && isE50(device)) logger.info("e50_event_picture", "result=fetch_failed");
      logger.warn("push_snapshot_unavailable", `Eufy push snapshot unavailable: ${safeError(error)} request_style=authenticated`);
    });
    this.#pushSnapshotQueues.set(event.cameraSerial, current);
    void current.finally(() => {
      if (this.#pushSnapshotQueues.get(event.cameraSerial) === current) this.#pushSnapshotQueues.delete(event.cameraSerial);
    });
  }
}

/**
 * Download and decode the image referenced by one normalized push event.
 * An opt-in process-owned collector retains failed decode inputs and typed HTTP receipts.
 * Download errors and last-good image ownership stay with their existing boundaries.
 * An optional picture-owner signal cancels only the obsolete cloud read.
 * Complete legacy/V2 headers select only the camera or station named by this
 * notification. Inventory owns the matching DID; unrelated identities are never tried.
 */
export async function downloadPushSnapshot(
  client: Pick<MegaClient, "download"> & Partial<Pick<MegaClient, "downloadWithMetadata" | "getEventImageKey">>,
  event: Pick<MegaPushEvent, "pictureUrl" | "stationSerial"> & EventImageReferences,
  devices: ReadonlyMap<string, Pick<MegaInventoryDevice, "p2pDid"> & Partial<Pick<MegaInventoryDevice, "adminUserId">>>,
  capture?: EventImageCapture,
  context: EventImageContext = {},
  signal?: AbortSignal,
): Promise<{ data: Buffer } | null> {
  const pictureUrl = eventPictureUrl(event.pictureUrl);
  if (!pictureUrl) return null;
  let response: Awaited<ReturnType<MegaClient["downloadWithMetadata"]>> | null;
  let encoded: Buffer;
  try {
    response = capture && client.downloadWithMetadata ? await client.downloadWithMetadata(pictureUrl, undefined, signal) : null;
    encoded = response?.data ?? await client.download(pictureUrl, undefined, signal);
  } catch (error) {
    try { capture?.captureDownloadFailure(error, context, event); } catch {
      logger.warn("event_image_capture_unavailable", "Failed event-image evidence could not be captured");
    }
    throw error;
  }
  if (isJpeg(encoded)) return { data: encoded };
  let original: Buffer | null = null;
  try { original = capture?.prepare(encoded) ?? null; } catch {
    logger.warn("event_image_capture_unavailable", "Failed event-image evidence could not be captured");
  }
  try {
    const v8 = parseV8EventImage(encoded);
    if (v8) {
      if (v8.stationSerial !== event.stationSerial) {
        throw new Error("event image decode failed: format=v8 result=station_mismatch");
      }
      const owner = devices.get(event.stationSerial)?.adminUserId;
      if (!owner || !client.getEventImageKey) {
        const reason = !owner ? "owner_missing" : "lookup_unavailable";
        throw new Error(`event image decode failed: format=v8 result=key_unavailable key_reason=${reason}`);
      }
      let privateKey: Buffer;
      try {
        privateKey = await client.getEventImageKey(v8.keyId, owner);
      } catch (error) {
        const result = error instanceof Error && error.message === "Event picture key unavailable"
          ? "key_unavailable" : error instanceof Error && error.message === "Event picture key session changed"
            ? "owner_changed" : "key_lookup_failed";
        const reason = error instanceof EventImageKeyUnavailableError || error instanceof EventImageKeyLookupError
          ? ` key_reason=${error.reason}` : "";
        throw new Error(`event image decode failed: format=v8 result=${result}${reason}`);
      }
      try {
        if (devices.get(event.stationSerial)?.adminUserId !== owner) {
          throw new Error("event image decode failed: format=v8 result=owner_changed");
        }
        return { data: decodeV8EventImage(v8, privateKey) };
      } finally {
        privateKey.fill(0);
      }
    }
    const headerIdentity = eventImageIdentity(encoded);
    if (headerIdentity !== null && headerIdentity !== event.stationSerial && headerIdentity !== event.cameraSerial) {
      throw new Error(`event image decode failed: format=${eventImageFormat(encoded)} result=header_mismatch`);
    }
    const p2pDid = devices.get(headerIdentity ?? event.stationSerial)?.p2pDid;
    if (headerIdentity !== null && !p2pDid && eventImageFormat(encoded) === "legacy") {
      throw new Error("event image decode failed: format=legacy result=key_unavailable key_reason=identity_missing");
    }
    if (!p2pDid && eventImageFormat(encoded) === "legacy") throw new Error("event image cannot be decoded without its HomeBase identity");
    const decoded = decodeEventImage(encoded, p2pDid ?? "");
    if (!isJpeg(decoded)) {
      throw new Error(
        `event image decode failed: format=${eventImageFormat(encoded)} size=${eventImageSize(encoded)} result=${jpegBoundaryResult(decoded)}`,
      );
    }
    return { data: decoded };
  } catch (error) {
    try {
      capture?.capture(original ?? encoded, context, response ?? undefined);
    } catch {
      logger.warn("event_image_capture_unavailable", "Failed event-image evidence could not be captured");
    }
    throw error;
  } finally {
    original?.fill(0);
  }
}

/** Classify an event-image body without retaining its contents or identity. */
function eventImageFormat(data: Buffer): "binary" | "empty" | "gzip" | "html" | "jpeg" | "json" | "legacy" | "png" | "v2" | "v8" | "webp" {
  if (data.length === 0) return "empty";
  if (data.length >= 2 && data[0] === 0xff && data[1] === 0xd8) return "jpeg";
  if (data.subarray(0, 16).toString("latin1") === "v2_eufysecurity:") return "v2";
  if (data.subarray(0, 16).toString("latin1") === "v8_eufysecurity:") return "v8";
  if (data.subarray(0, 12).toString("latin1") === "eufysecurity") return "legacy";
  if (data.length >= 8 && data.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "png";
  if (data.length >= 12 && data.subarray(0, 4).toString("latin1") === "RIFF" && data.subarray(8, 12).toString("latin1") === "WEBP") return "webp";
  if (data.length >= 2 && data[0] === 0x1f && data[1] === 0x8b) return "gzip";
  const prefix = data.subarray(0, 64);
  let index = prefix.length >= 3 && prefix[0] === 0xef && prefix[1] === 0xbb && prefix[2] === 0xbf ? 3 : 0;
  while (index < prefix.length && [0x20, 0x09, 0x0a, 0x0d].includes(prefix[index]!)) index += 1;
  if (prefix[index] === 0x7b || prefix[index] === 0x5b) return "json";
  if (prefix[index] === 0x3c) return "html";
  return "binary";
}

/** Bucket the downloaded event-image size without exposing its exact length. */
function eventImageSize(data: Buffer): "0" | "<1KiB" | "<64KiB" | "<1MiB" | ">=1MiB" {
  if (data.length === 0) return "0";
  if (data.length < 1_024) return "<1KiB";
  if (data.length < 65_536) return "<64KiB";
  if (data.length < 1_048_576) return "<1MiB";
  return ">=1MiB";
}

/** Describe only which JPEG boundary marker is absent after local decoding. */
function jpegBoundaryResult(data: Buffer): "missing_both" | "missing_end" | "missing_start" {
  const starts = data.length >= 2 && data[0] === 0xff && data[1] === 0xd8;
  const ends = data.length >= 2 && data.at(-2) === 0xff && data.at(-1) === 0xd9;
  if (starts) return "missing_end";
  if (ends) return "missing_start";
  return "missing_both";
}


function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

/**
 * Confirm one non-retried HomeBase write, using readback after an ambiguous timeout.
 *
 * A T8030 can apply a command even when its result frame does not reach the
 * gateway. Only that timeout is recoverable: explicit rejection still fails,
 * while a matching fresh read proves the requested state without resending.
 */
export async function confirmStationWrite(
  field: "guardMode" | "alarmVolume" | "promptVolume" | "alarmTone",
  expected: number,
  write: () => Promise<void>,
  read: () => Promise<HomeBasePpcsState>,
): Promise<{ readonly observed: HomeBasePpcsState; readonly acknowledgementTimedOut: boolean }> {
  let acknowledgementTimedOut = false;
  try {
    await write();
  } catch (error) {
    if (!(error instanceof HomeBaseCommandAcknowledgementTimeoutError)) throw error;
    acknowledgementTimedOut = true;
  }

  let observed: HomeBasePpcsState;
  try {
    observed = await read();
  } catch (error) {
    if (!acknowledgementTimedOut) throw error;
    throw new Error(`HomeBase command acknowledgement timed out; readback failed: ${safeError(error)}`);
  }
  if (observed[field] !== expected) {
    const prefix = acknowledgementTimedOut
      ? "HomeBase command acknowledgement timed out and readback did not confirm"
      : "HomeBase did not confirm";
    throw new Error(`${prefix} ${field}`);
  }
  return { observed, acknowledgementTimedOut };
}

function batteryState(device: MegaInventoryDevice): BatteryState | null {
  const backup = device.model === "T85V0" && device.deviceType === 203 && device.paramTypes.includes(6485);
  if ((!device.paramTypes.includes(1101) && !backup) || hasMainsBatterySentinel(device.model) || isT8442Camera(device)) return null;
  const supported: BatteryState["supported"] = [
    ...(device.paramTypes.includes(1101) ? ["level" as const] : []),
    ...(backup ? ["backupLevel" as const] : []),
    ...(device.paramTypes.includes(2111) ? ["charging" as const] : []),
    ...(device.paramTypes.includes(1198) ? ["health" as const] : []),
    ...(device.paramTypes.includes(1138) ? ["temperature" as const] : []),
    ...(device.reads.lastChargingDays !== undefined ? ["lastChargingDays" as const] : []),
  ];
  return {
    supported,
    level: device.reads.batteryLevel ?? null,
    charging: device.reads.batteryCharging ?? null,
    health: device.reads.batteryHealth ?? null,
    temperature: device.reads.batteryTemperature ?? null,
    lastChargingDays: device.reads.lastChargingDays ?? null,
    ...(backup ? { backupLevel: device.reads.backupBatteryLevel ?? null } : {}),
  };
}

/**
 * Publish validated child-sensor reads after an existing HomeBase state refresh.
 *
 * The caller owns channel-to-device matching and merging partial reads. The
 * gateway owns transient motion timers. This does not connect, request data or
 * infer a contact state from a missing value, and unsupported devices stay absent.
 */
export function publishHomeBaseChildSensorObservation(
  device: MegaInventoryDevice,
  events: Pick<ProviderEvents, "sensor"> | null | undefined,
): void {
  const sensor = securitySensorState(device);
  if (sensor) events?.sensor(sensor);
}

/** Match a passive contact value to exactly one known sensor behind its originating station. */
export function resolveHomeBaseContactObservation(
  devices: Iterable<MegaInventoryDevice>,
  stationSerial: string,
  observation: SensorContactObservation,
): MegaInventoryDevice | null {
  const matches = [...devices].filter((device) => device.parentSerial === stationSerial
    && device.channel === observation.channel && (device.deviceType === 2 || device.deviceType === 126));
  if (matches.length !== 1) return null;
  const device = matches[0]!;
  return {
    ...device,
    paramTypes: [...new Set([...device.paramTypes, 1550])],
    reads: { ...device.reads, contactOpen: observation.open },
  };
}

/** Prefer Wi-Fi for cameras, whichever source reported it. Fall back to 1141 for those that send nothing else. */
function cameraSignal(reads: MegaInventoryReads): number | null {
  return reads.wifiRssi ?? reads.rssi ?? null;
}

function securitySensorState(device: MegaInventoryDevice): SecuritySensorState | null {
  const careMonitor = careMonitorSensorState(device);
  if (careMonitor) return careMonitor;
  const contact = device.paramTypes.includes(1550);
  const motion = device.deviceType === 10 || device.deviceType === 127;
  const battery = device.paramTypes.includes(1101);
  const lastSeen = device.paramTypes.includes(1551)
    || (motion && device.paramTypes.includes(1605));
  const rssi = device.paramTypes.includes(1141);
  const entrySensor = device.model === "T8900" && device.deviceType === 2;
  const connected = entrySensor && device.paramTypes.includes(1131);
  const batteryLow = entrySensor && device.paramTypes.includes(1552);
  if (!contact && !motion && !battery && !lastSeen && !rssi && !connected && !batteryLow) return null;
  if (![2, 10, 20, 21, 22, 123, 126, 127].includes(device.deviceType ?? -1)) return null;
  return {
    serial: device.serial,
    name: device.name,
    model: device.model,
    deviceType: device.deviceType!,
    ...(device.parentSerial ? { stationSerial: device.parentSerial } : {}),
    firmware: device.firmware,
    available: true,
    capabilities: [
      ...(battery ? ["battery" as const] : []),
      ...(contact ? ["contact" as const] : []),
      ...(lastSeen ? ["lastSeen" as const] : []),
      ...(motion ? ["motion" as const] : []),
      ...(rssi ? ["rssi" as const] : []),
      ...(connected ? ["connected" as const] : []),
      ...(batteryLow ? ["batteryLow" as const] : []),
    ],
    ...(connected ? { connected: device.reads.entrySensorConnected ?? null } : {}),
    ...(batteryLow ? { batteryLow: device.reads.entrySensorBatteryLow ?? null } : {}),
    batteryLevel: device.reads.batteryLevel ?? null,
    contactOpen: device.reads.contactOpen ?? null,
    lastSeen: device.reads.lastSeen ?? null,
    motionDetected: false,
    rssi: device.reads.rssi ?? null,
  };
}

/** Return whether normalized inventory identifies the supported HomeBase 3. */
export function isHomeBase3(device: Pick<MegaInventoryDevice, "category" | "deviceType" | "model">): boolean {
  return device.category === "eufy_security" && device.deviceType === 18 && device.model.startsWith("T8030");
}

/** Return whether inventory identifies a HomeBase model safe for read-only discovery. */
export function isDiscoveredHomeBase(
  device: Pick<MegaInventoryDevice, "category" | "deviceType" | "model">,
): boolean {
  return device.category === "eufy_security"
    && (isHomeBase3(device) || (device.deviceType === 0 && device.model.startsWith("T8010")));
}

/** Return whether inventory identifies a station that Home Assistant may represent. */
export function isInventoryStation(
  device: Pick<MegaInventoryDevice, "category" | "deviceType" | "model">,
): boolean {
  return isDiscoveredHomeBase(device)
    || (device.category === "eufy_security" && device.deviceType === 300 && device.model.startsWith("T8N00"));
}

/**
 * Apply fresh native T8N00 mode observations without enabling any security writes.
 * The provider owns the transport clock and monotonic fence. Generic HomeBase
 * fields, other models, stale deliveries and policy values posing as actual modes
 * cannot cross this read-only boundary. An unrecognized fresh change invalidates
 * the prior effective mode rather than keeping an obsolete reading.
 */
export function applyNvrModePush(station: HomeBaseState,
  identity: Pick<MegaInventoryDevice, "category" | "deviceType" | "model" | "serial">,
  event: MegaPushEvent, startedAt: number, previousSent: number | null, now: number): HomeBaseState | null {
  const change = event.nvrModeChange, sent = event.transportSentAtMilliseconds;
  if (identity.model !== "T8N00" || identity.deviceType !== 300 || identity.category !== "eufy_security"
    || identity.serial !== station.serial || event.stationSerial !== station.serial || event.cameraSerial !== station.serial
    || event.eventType !== 9 || !Number.isSafeInteger(startedAt) || !Number.isSafeInteger(now)
    || !Number.isSafeInteger(sent) || typeof sent !== "number" || sent < startedAt - 5000
    || sent < now - 120_000 || sent > now + 60_000 || sent < Date.UTC(2000, 0, 1)
    || sent > Date.UTC(9999, 11, 31) || previousSent !== null && sent <= previousSent) return null;
  if (!change || !validGuardMode(change.configured) || ![0, 1, 3, 4, 5, 63].includes(change.effective)
    || ![0, 1, 3, 4, 5, 63].includes(change.previous)
    || event.guardMode !== null && event.guardMode !== change.configured
    || event.effectiveMode !== null && event.effectiveMode !== change.effective) {
    return { ...station, effectiveMode: null, effectiveModeReportedAt: null, effectiveModeSource: null };
  }
  return { ...station, stateReadSupported: true, guardMode: change.configured, effectiveMode: change.effective,
    effectiveModeReportedAt: new Date(sent).toISOString(), effectiveModeSource: "eufy_push" };
}

/** Return whether inventory proves support for the wrapped guard-mode command. */
export function supportsHomeBaseGuardMode(
  device: Pick<MegaInventoryDevice, "category" | "deviceType" | "model" | "firmware">,
): boolean {
  if (isHomeBase3(device)) return true;
  if (!isDiscoveredHomeBase(device) || !device.firmware) return false;
  return compareFirmware(device.firmware, [2, 0, 7, 9]) >= 0;
}

/** Return whether a route has the proven level-two key exchange required by motion writes. */
export function supportsMotionDetectionControlRoute(
  route: { readonly homeBaseAttached: boolean } | null,
): boolean {
  return route?.homeBaseAttached === true;
}

/** Build inventory-owned station state without inferring an unverified command protocol. */
export function initialHomeBaseState(device: MegaInventoryDevice, dskReady: boolean): HomeBaseState {
  const controlsSupported = isHomeBase3(device);
  const homeBase2 = device.category === "eufy_security"
    && device.deviceType === 0
    && device.model.startsWith("T8010");
  const inventoryGuardMode = device.reads.guardMode ?? null;
  return {
    serial: device.serial,
    name: device.name,
    model: device.model,
    firmware: device.firmware,
    available: true,
    cameraRouteReady: Boolean(device.p2pDid && device.p2pConnection && dskReady),
    controlsSupported,
    guardModeControlSupported: supportsHomeBaseGuardMode(device),
    stateReadSupported: controlsSupported || inventoryGuardMode !== null,
    homeBaseSirenControlSupported: isDiscoveredHomeBase(device),
    connected: false,
    guardMode: inventoryGuardMode,
    guardModeNames: device.guardModeNames ?? {},
    effectiveMode: null,
    alarmActive: null,
    alarmVolume: device.reads.alarmVolume ?? null,
    ...(device.reads.alarmVolume !== undefined ? { alarmVolumeSource: "inventory" as const } : {}),
    promptVolume: null,
    alarmTone: null,
    storageSupported: controlsSupported ? ["emmc", "hdd"] : homeBase2 ? ["sd"] : [],
    storage: { sd: null, emmc: null, hdd: null },
  };
}

/**
 * Apply inventory-owned station readings without claiming a live PPCS read.
 *
 * RTC-only stations such as T8N00 cannot use the legacy station refresh, but
 * the account inventory can still report a newer guard mode. Preserve live
 * connection and control state while publishing only values owned by that
 * periodic inventory response.
 */
export function refreshInventoryStationState(
  existing: HomeBaseState,
  device: MegaInventoryDevice,
  rtcConnected = false,
): HomeBaseState {

  // A configured change can leave the effective mode as it was, and the NVR
  // broadcasts only effective changes. A reading whose RTC source is still
  // connected has therefore seen any change; push readings cannot tell.
  const preserved = rtcConnected && existing.effectiveModeSource === "nvr_rtc";
  return {
    ...existing,
    firmware: device.firmware ?? existing.firmware,
    guardMode: device.reads.guardMode ?? existing.guardMode,
    ...(!preserved && existing.effectiveModeReportedAt && device.reads.guardMode !== undefined && device.reads.guardMode !== existing.guardMode
      ? { effectiveMode: null, effectiveModeReportedAt: null, effectiveModeSource: null } : {}),
    guardModeNames: device.guardModeNames ?? existing.guardModeNames,
    ...(device.reads.alarmVolume !== undefined && existing.alarmVolumeSource !== "local"
      ? { alarmVolume: device.reads.alarmVolume, alarmVolumeSource: "inventory" as const } : {}),
  };
}

/**
 * Apply one local station read to the published state.
 *
 * Some firmware, such as HomeBase 3 on recent releases, omits values from the
 * camera-info reply. A missing field means "not reported this time", not a
 * new value, so it must not erase a mode already known from the account
 * inventory or from a guard-mode notification.
 */
export function mergeHomeBaseState(existing: HomeBaseState, observed: HomeBasePpcsState): HomeBaseState {
  return {
    ...existing,
    firmware: observed.firmware ?? existing.firmware,
    stateReadSupported: true,
    connected: true,
    guardMode: observed.guardMode ?? existing.guardMode,
    effectiveMode: observed.effectiveMode ?? (observed.guardMode !== null && observed.guardMode !== existing.guardMode
      ? null
      : existing.effectiveMode),
    alarmVolume: observed.alarmVolume ?? existing.alarmVolume,
    ...(observed.alarmVolume != null ? { alarmVolumeSource: "local" as const } : {}),
    promptVolume: observed.promptVolume ?? existing.promptVolume,
    alarmTone: observed.alarmTone ?? existing.alarmTone,
    storage: observed.storage ?? existing.storage,
  };
}

/** Describe mode availability in a raw local read, independently of preserved inventory values. */
export function homeBaseReadLogSummary(model: string, observed: HomeBasePpcsState): string {
  return `HomeBase state read ready: model=${model} guard_mode=${observed.guardMode === null ? "missing" : "present"} effective_mode=${observed.effectiveMode === null ? "missing" : "present"} alarm_volume=${observed.alarmVolumeObservation}`;
}

/** Format one bounded station-storage field inventory without exposing raw text values. */
export function homeBaseStorageLogSummary(
  model: string,
  diagnostic: HomeBaseStorageDiagnostic,
  normalized: HomeBaseState["storage"]["hdd"],
  medium: "sd" | "hdd" = "hdd",
): string {
  const fields = (values: readonly string[]): string => values.length > 0 ? values.join(",") : "none";
  return [
    `HomeBase storage observed: model=${model}`,
    `${medium}_present=${diagnostic.present}`,
    `calculated_total_bytes=${normalized?.totalBytes ?? "missing"}`,
    `calculated_free_bytes=${normalized?.freeBytes ?? "missing"}`,
    `${medium}_numeric=${fields(diagnostic.numericFields)}`,
    `${medium}_boolean=${fields(diagnostic.booleanFields)}`,
    `${medium}_text_lengths=${fields(diagnostic.textFieldLengths)}`,
    `${medium}_structured=${fields(diagnostic.structuredFields)}`,
  ].join(" ");
}

function validGuardMode(value: number | null): value is number {
  return value !== null && [0, 1, 2, 3, 4, 5, 47, 63].includes(value);
}

type StationAccess = "discovered" | "guard-mode" | "managed" | "volume";

function compareFirmware(value: string, minimum: readonly number[]): number {
  const parts = value.match(/\d+/g)?.slice(0, minimum.length).map(Number) ?? [];
  if (parts.length < minimum.length) return -1;
  for (let index = 0; index < minimum.length; index++) {
    const difference = parts[index]! - minimum[index]!;
    if (difference !== 0) return difference;
  }
  return 0;
}

/** Explain camera filtering decisions without exposing raw cloud payloads. */
export function inventoryDiagnostics(devices: readonly MegaInventoryDevice[]): InventoryDiagnostic[] {
  const parents = new Map(devices.map(device => [device.serial, device]));
  return devices.map((device) => ({
    serial: device.serial,
    name: device.name,
    model: device.model,
    ...(device.sensorInventory ? { sensorInventory: device.sensorInventory } : {}),
    decisionTopology: !device.parentSerial ? "unknown" : device.parentSerial === device.serial ? "direct" : "attached",
    ...(device.parentSerial && device.parentSerial !== device.serial
      ? {
          decisionParentModel: safeCameraModel(parents.get(device.parentSerial)?.model ?? ""),
          decisionParentType: parents.get(device.parentSerial)?.deviceType ?? null,
        } : {}),
    ...(device.firmware && /^\d+(?:\.\d+){1,4}$/.test(device.firmware) ? { decisionFirmware: device.firmware } : {}),
    ...(device.referenceParentFirmware ? { decisionParentFirmware: device.referenceParentFirmware } : {}),
    ...(device.referenceStartRequest ? { referenceStartRequest: device.referenceStartRequest } : {}),
    ...(device.s340LiveModeEvidence ? { decisionViewMode: device.s340LiveModeEvidence } : {}),
    sources: ["mega"],
    upstreamIsCamera: false,
    acceptedAsCamera: isE50(device) || isSupportedMegaCamera(device),
    megaDeviceType: device.deviceType,
    category: device.category!,
    cameraSwitch1035: device.reads.cameraSwitch1035 ?? "missing",
  }));
}

/**
 * Group inventory classifications without exposing names or device serials.
 *
 * @param devices Normalized Mega inventory rows.
 * @param dskStationSerials Stations whose short-lived PPCS key was retrieved.
 * @returns Groups that explain camera acceptance and live-stream readiness.
 */
export function inventoryLogSummaries(
  devices: readonly MegaInventoryDevice[],
  dskStationSerials: ReadonlySet<string>,
): InventoryLogSummary[] {
  const bySerial = new Map(devices.map((device) => [device.serial, device]));
  const groups = new Map<string, InventoryLogSummary>();
  for (const device of devices) {
    const station = device.parentSerial ? bySerial.get(device.parentSerial) : undefined;
    const route = isSupportedMegaCamera(device) ? ppcsStreamRoute(device, bySerial) : null;
    const peer = route?.peer;
    const streamRoute: InventoryLogSummary["streamRoute"] = route
      ? route.homeBaseAttached ? "homebase" : "direct"
      : "unavailable";
    const values = {
      model: device.model,
      deviceType: device.deviceType,
      category: device.category!,
      hasParent: device.parentSerial.length > 0,
      hasChannel: device.channel !== null,
      acceptedAsCamera: isE50(device) || isSupportedMegaCamera(device),
      stationPresent: station !== undefined,
      stationPpcsReady: Boolean(station?.p2pDid && station.p2pConnection),
      stationDskReady: Boolean(station && dskStationSerials.has(station.serial)),
      streamRoute,
      peerPpcsReady: Boolean(peer?.p2pDid && peer.p2pConnection),
      peerDskReady: Boolean(peer && dskStationSerials.has(peer.serial)),
      streamSupported: isPpcsStreamSupported(device, bySerial, dskStationSerials),
      ...(device.unboundS4RtcMetadata ? { unboundS4RtcMetadata: device.unboundS4RtcMetadata } : {}),
    };
    const key = JSON.stringify(values);
    const existing = groups.get(key);
    groups.set(key, { count: (existing?.count ?? 0) + 1, ...values });
  }
  return [...groups.values()];
}

/** Return whether Mega metadata identifies a device as a supported camera. */
export function isSupportedMegaCamera(device: Pick<MegaInventoryDevice, "category" | "deviceType"> & Partial<Pick<MegaInventoryDevice, "model">>): boolean {
  return isE21({ ...device, model: device.model ?? "" }) || isSupportedCameraType({ ...device, model: device.model ?? "" });
}

/**
 * Identify the peer that provides PPCS connectivity for one camera.
 *
 * A HomeBase child uses its parent station. A parentless row or a row that
 * names itself as its station is a standalone camera and owns its own peer
 * connection. An unresolved parent leaves the route unavailable. The T8420X
 * cannot use a storage association as its live peer. Its HomeBase 3 route also
 * requires an uncontested channel, including claims from devices without streaming support.
 * The Wall Light Cam S4 also requires an uncontested child channel on HomeBase 3.
 */
export function ppcsStreamRoute(
  device: MegaInventoryDevice,
  devicesBySerial: ReadonlyMap<string, MegaInventoryDevice>,
): PpcsStreamRoute | null {
  if (device.parentFromStorageAssociation) return null;
  if (isE21(device) && (device.parentSerial !== device.serial || device.channel !== 0)) return null;
  const route = resolveDeviceRoute(device, devicesBySerial);
  if (usesT8420XHomeBase3Route(device, route) && hasOtherHomeBaseChannelClaim(device, devicesBySerial)) return null;
  if (device.model === "T86C1" && device.deviceType === 298 && (!route?.homeBaseAttached
    || route.peer.model !== "T8030" || route.peer.deviceType !== 18 || route.peer.category !== "eufy_security"
    || device.channel === null || !Number.isInteger(device.channel) || device.channel < 0 || device.channel > 31
    || hasOtherHomeBaseChannelClaim(device, devicesBySerial))) return null;
  if (isT8442Camera(device) && (!route?.homeBaseAttached || route.peer.model !== "T8030" || route.peer.deviceType !== 18
    || route.peer.category !== "eufy_security" || !device.adminUserId || route.peer.adminUserId !== device.adminUserId
    || device.channel === null || !Number.isInteger(device.channel) || device.channel < 0 || device.channel > 31)) return null;
  return route ? { peer: route.peer, homeBaseAttached: route.homeBaseAttached } : null;
}

/** Count claims in inventory even when the other device cannot stream in EMS. */
function hasOtherHomeBaseChannelClaim(device: MegaInventoryDevice, devicesBySerial: ReadonlyMap<string, MegaInventoryDevice>): boolean {
  if (device.channel === null) return false;
  for (const other of devicesBySerial.values()) {
    if (other.serial !== device.serial && other.serial !== device.parentSerial
      && other.parentSerial === device.parentSerial && other.channel === device.channel) return true;
  }
  return false;
}

/** Select the floodlight route whose camera identity depends on a HomeBase channel. */
function usesT8420XHomeBase3Route(device: MegaInventoryDevice, route: PpcsStreamRoute | null): boolean {
  return device.model === "T8420X" && device.deviceType === 3 && route?.homeBaseAttached === true
    && route.peer.model === "T8030" && route.peer.deviceType === 18;
}

/** Return whether the selected PPCS peer has every prerequisite to stream. */
export function isPpcsStreamSupported(
  device: MegaInventoryDevice,
  devicesBySerial: ReadonlyMap<string, MegaInventoryDevice>,
  dskPeerSerials: ReadonlySet<string>,
): boolean {
  return isSupportedMegaCamera(device) && isPpcsRouteReady(device, devicesBySerial, dskPeerSerials);
}

/** Recognize RTC stations even when their inventory also advertises legacy connection data. */
function isRtcOnlyStation(peer: Pick<MegaInventoryDevice, "category" | "deviceType" | "model">): boolean {
  return peer.category === "eufy_security"
    && ((peer.deviceType === 27 && peer.model.startsWith("T9000"))
      || (peer.deviceType === 300 && peer.model.startsWith("T8N00")));
}

/**
 * Check implemented peer transport prerequisites without admitting the row as a camera.
 *
 * RTC-only stations can retain legacy-looking credentials in inventory. Those
 * values do not establish a usable PPCS route for attached media or controls.
 */
export function isPpcsRouteReady(
  device: MegaInventoryDevice,
  devicesBySerial: ReadonlyMap<string, MegaInventoryDevice>,
  dskPeerSerials: ReadonlySet<string>,
): boolean {
  const route = ppcsStreamRoute(device, devicesBySerial);
  return Boolean(
    route && !isRtcOnlyStation(route.peer) && route.peer.p2pDid
    && route.peer.p2pConnection
    && device.channel !== null
    && dskPeerSerials.has(route.peer.serial),
  );
}

/** Build a privacy-safe PPCS outcome summary without peer identities or packet data. */
export function ppcsStreamLogSummary(
  model: string,
  route: PpcsStreamRoute | null,
  stats: Pick<FirstPartyPpcsSession["stats"], "camId" | "dataDatagrams" | "frameHeaders" | "videoFrames"> & Partial<Pick<FirstPartyPpcsSession["stats"], "audioFrames" | "audioClearFrames" | "audioAdtsFrames" | "audioProtectedFrames" | "foreignAudioFrames" | "alternateLookupCandidates" | "batteryHistory" | "closeReason" | "commands" | "directLookupCandidates" | "duplicateDatagrams" | "foreignVideoFrames" | "gatewayInfoAcknowledged" | "gatewayInfoRetransmitted" | "gatewayInfoExpired" | "frameShapes" | "incompleteAccessUnitBytes" | "incompleteAccessUnits" | "localLookupCandidates" | "mediaStartAttempts" | "mediaStartResult" | "mediaStartLowPower" | "mediaStartAcknowledged" | "mediaStartRetransmitted" | "mediaStartExpired" | "mediaStartProtocols" | "originalHomeBaseGatewaySign" | "originalHomeBaseKey" | "mediaStopAttempts" | "mediaStopProtocol" | "parserBlocked" | "parserResyncs" | "pendingBytes" | "sequenceGaps" | "sequenceRestarts" | "sequenceChannels" | "staleDatagrams" | "types" | "videoCodec" | "videoDecoderReady" | "videoNalTypes" | "videoOutputFrames" | "videoResults" | "videoTiming">>,
  error?: unknown,
): string {
  const videoTiming = stats.videoTiming;
  const stage = stats.camId === 0 ? "lookup" : stats.videoFrames === 0 ? "first_frame" : "media";
  const nalTypes = stats.videoNalTypes ?? [];
  const codec = stats.videoCodec ?? "unknown";
  const codecBootstrap = codec === "h265"
    ? nalTypes.includes(32) && nalTypes.includes(33) && nalTypes.includes(34)
      ? "ready"
      : "incomplete"
    : codec === "h264"
      ? nalTypes.includes(7) && nalTypes.includes(8)
        ? "ready"
        : nalTypes.includes(7) ? "missing-pps" : "missing-sps"
      : "unknown";
  return [
    `model=${safeLogModel(model)}`,
    `route=${route ? route.homeBaseAttached ? "homebase" : "direct" : "unavailable"}`,
    `stage=${stage}`,
    `cam_id=${stats.camId}`,
    `local_lookup_candidates=${stats.localLookupCandidates ?? 0}`,
    `direct_lookup_candidates=${stats.directLookupCandidates ?? 0}`,
    `alternate_lookup_candidates=${stats.alternateLookupCandidates ?? 0}`,
    `data_datagrams=${stats.dataDatagrams}`,
    `frame_headers=${stats.frameHeaders}`,
    `video_frames=${stats.videoFrames}`,
    `video_output_frames=${stats.videoOutputFrames ?? 0}`,
    `incomplete_access_units=${stats.incompleteAccessUnits ?? 0}`,
    `incomplete_access_unit_bytes=${stats.incompleteAccessUnitBytes ?? 0}`,
    `foreign_video_frames=${stats.foreignVideoFrames ?? 0}`,
    `data_types=${stats.types?.join(",") || "none"}`,
    `commands=${stats.commands?.join(",") || "none"}`,
    `frame_shapes=${stats.frameShapes?.join(",") || "none"}`,
    `sequence_gaps=${stats.sequenceGaps ?? 0}`,
    `sequence_restarts=${stats.sequenceRestarts ?? 0}`,
    `duplicate_datagrams=${stats.duplicateDatagrams ?? 0}`,
    `stale_datagrams=${stats.staleDatagrams ?? 0}`,
    `parser_resyncs=${stats.parserResyncs ?? 0}`,
    `parser_blocked=${stats.parserBlocked ?? false}`,
    `pending_bytes=${stats.pendingBytes ?? 0}`,
    `video_results=${stats.videoResults?.join(",") || "none"}`,
    `video_codec=${codec}`,
    `video_nal_types=${nalTypes.join(",") || "none"}`,
    `codec_bootstrap=${codecBootstrap}`,
    `decoder_ready=${stats.videoDecoderReady ?? false}`,
    `gateway_info_acked=${stats.gatewayInfoAcknowledged ?? 0}`,
    `gateway_info_retransmitted=${stats.gatewayInfoRetransmitted ?? 0}`,
    `gateway_info_expired=${stats.gatewayInfoExpired ?? 0}`,
    `media_start_attempts=${stats.mediaStartAttempts ?? 0}`,
    `media_start_protocols=${stats.mediaStartProtocols?.join(",") || "none"}`,
    `media_stop_attempts=${stats.mediaStopAttempts ?? 0}`,
    `media_stop_protocol=${stats.mediaStopProtocol ?? "none"}`,
    `media_start_acked=${stats.mediaStartAcknowledged ?? 0}`,
    `media_start_low_power=${stats.mediaStartLowPower ?? 0}`,
    `media_start_result=${stats.mediaStartResult ?? "unknown"}`,
    `media_start_retransmitted=${stats.mediaStartRetransmitted ?? 0}`,
    `media_start_expired=${stats.mediaStartExpired ?? 0}`,
    `close_reason=${stats.closeReason ?? "unknown"}`,
    `audio_frames=${stats.audioFrames ?? 0}`,
    `audio_clear_frames=${stats.audioClearFrames ?? 0}`,
    `audio_adts_frames=${stats.audioAdtsFrames ?? 0}`,
    `audio_protected_frames=${stats.audioProtectedFrames ?? 0}`,
    `foreign_audio_frames=${stats.foreignAudioFrames ?? 0}`,
    `battery_history=${stats.batteryHistory ?? "not-reported"}`,
    ...(videoTiming === undefined ? [] : [
      `video_command_gap_ms=${videoTiming.maximumCommandGapMs ?? "unknown"}`,
      `video_output_gap_ms=${videoTiming.outputGap?.milliseconds ?? "unknown"}`,
      `video_output_gap_start_ms=${videoTiming.outputGap?.startMs ?? "unknown"}`,
      `video_output_gap_end_ms=${videoTiming.outputGap?.endMs ?? "unknown"}`,
      `video_output_gap_commands=${videoTiming.outputGap?.commands ?? "unknown"}`,
    ]),
    ...(stats.originalHomeBaseGatewaySign === undefined ? [] : [
      `original_gateway_sign=${stats.originalHomeBaseGatewaySign}`,
      `original_key=${stats.originalHomeBaseKey ?? "pending"}`,
    ]),
    ...(stats.sequenceChannels === undefined ? [] : [`sequence_channels=${stats.sequenceChannels}`]),
    ...(error === undefined ? [] : [`error=${safeError(error)}`]),
  ].join(" ");
}

/**
 * Preserve the generic motion meaning of the reported T8213 radar alert.
 *
 * Android names this event radar detection. The observed HomeBase 3 alert
 * carries no person classification or image. Match the delivered envelope and
 * current inventory binding before projecting the press-independent motion bit.
 */
function isT8213HomeBase3RadarMotion(
  event: MegaPushEvent,
  device: MegaInventoryDevice | undefined,
  station: MegaInventoryDevice | undefined,
): boolean {
  return event.eventType === 3308 && event.messageType === null && event.notificationStyle === 1
    && event.pictureUrl === null && event.detectionEvidence.length === 0 && event.personName === null
    && device?.model === "T8213" && device.deviceType === 91 && device.category === "eufy_security"
    && station?.model === "T8030" && station.deviceType === 18 && station.category === "eufy_security"
    && device.parentSerial === station.serial && event.stationSerial === station.serial;
}

/**
 * Summarize push routing for copyable logs without private device or event fields.
 *
 * @param stationPresent Whether the station serial matched any Mega inventory row.
 * @param stationManaged Whether the station has a supported local control entity.
 * @param e50PersonAccepted Whether the exact E50 alert matched its current station.
 * @param radarMotion Whether the T8213 alert matched its inventoried HomeBase 3 route.
 * @param t8203PressAccepted Whether the passive T8203 press matched an admitted standalone account and route.
 */
export function safePushLogSummary(
  event: Pick<MegaPushEvent, "eventType" | "messageType" | "notificationStyle" | "pictureUrl" | "alarmType">
    & Partial<Pick<MegaPushEvent, "detectionEvidence" | "personName" | "effectiveModeField">>,
  device: Pick<MegaInventoryDevice, "model" | "category" | "deviceType"> | null,
  stationPresent: boolean,
  stationManaged: boolean,
  e50PersonAccepted = false,
  radarMotion = false,
  t8203PressAccepted = false,
): string {
  const deviceKnown = device !== null;
  const e50 = device !== null && isE50(device);
  const cameraAccepted = t8203PressAccepted || e50 || (device !== null && isSupportedMegaCamera(device));
  let handling = "unhandled";
  if (stationManaged && event.eventType === 9) handling = "station_guard";
  else if (stationManaged && event.eventType === 10 && event.alarmType !== null) handling = "station_alarm";
  else if (
    device !== null
    && (device.deviceType === 2 || device.deviceType === 126)
    && event.eventType === 3
  ) handling = "sensor_contact";
  else if (
    device !== null
    && (device.deviceType === 10 || device.deviceType === 127)
    && event.eventType === 14
  ) handling = "sensor_motion";
  else if (t8203PressAccepted) handling = "doorbell_press";
  else if (
    cameraAccepted
    && device !== null
    && isDoorbellDevice(device)
    && doorbellPushKind(event, device) !== null
  ) {
    const doorbellPush = doorbellPushKind(event, device);
    if (doorbellPush === "press") handling = "doorbell_press";
    else if (doorbellPush === "detection") handling = "doorbell_detection";
  }
  else if (device && isE21(device)) handling = careMonitorPushKind(device, event.messageType, event.eventType) ?? "unhandled";
  else if (e50) handling = e50PersonAccepted ? "person" : "unhandled";
  else if (cameraAccepted && radarMotion) handling = "motion";
  else if (cameraAccepted && isCameraDetection(event.eventType)) {
    handling = cameraDetectionKind(event.eventType) ?? "unhandled";
  }
  const model = device?.model && (knownPushModels.has(device.model)
    || /^T[0-9]{3,4}(?:[A-Z]{1,2}|-[A-Z]{1,2})?$/.test(device.model))
    ? device.model
    : "unknown";
  return [
    `model=${model}`,
    `device_known=${deviceKnown}`,
    `camera_accepted=${cameraAccepted}`,
    `station_present=${stationPresent}`,
    `station_managed=${stationManaged}`,
    `event_type=${safePushCode(event.eventType)}`,
    `message_type=${safePushCode(event.messageType)}`,
    `notification_style=${safePushCode(event.notificationStyle)}`,
    `handling=${handling}`,
    `picture_present=${event.pictureUrl !== null}`,
    ...(event.eventType === 9 ? [`effective_mode_field=${event.effectiveModeField ?? "none"}`] : []),
    `ai_evidence=${event.detectionEvidence?.join(",") || "none"}`,
  ].join(" ");
}

/**
 * Give the exact T8214/type-94 ring envelope priority over accompanying AI metadata.
 *
 * Its Android adapter preserves event 3103 as a ring, including message-18/style-3
 * pushes. Unknown identities and other models retain the legacy detection split.
 * The provider separately retains detection updates carried with a qualified ring.
 */
export function doorbellPushKind(
  event: Pick<MegaPushEvent, "eventType" | "notificationStyle">
    & Partial<Pick<MegaPushEvent, "messageType" | "detectionEvidence" | "personName">>,
  device?: Pick<MegaInventoryDevice, "model" | "category" | "deviceType"> | null,
): "press" | "detection" | null {
  if (event.eventType !== 3103) return null;
  if (device?.model === "T8214" && device.deviceType === 94 && device.category === "eufy_security"
    && event.messageType === 18 && event.notificationStyle === 3) return "press";
  if (event.notificationStyle !== 3) return "press";
  const hasStructuredDetection = (event.detectionEvidence?.length ?? 0) > 0
    || (typeof event.personName === "string" && event.personName.trim().length > 0);
  return hasStructuredDetection ? "detection" : "press";
}

function safePushCode(value: number | null): number | "missing" {
  return value !== null && Number.isSafeInteger(value) && value >= 0 && value <= 65_535 ? value : "missing";
}

/**
 * Return motion plus any AI classifications proven by a generic security event.
 *
 * Motion is deliberately the first result for every event type `1`, including
 * events that have no AI evidence. A fetch id is retained as the legacy person
 * signal, while structured evidence can additionally identify other AI
 * meanings supported by the provider. Non-generic event types keep using their
 * explicit numeric mapping and return no fallback classifications.
 */
export function genericSecurityDetectionKinds(
  event: Pick<MegaPushEvent, "eventType" | "fetchId" | "detectionEvidence">,
): readonly Exclude<DetectionKind, "doorbell">[] {
  if (event.eventType !== 1) return [];
  const evidence = new Set<Exclude<DetectionKind, "doorbell">>(["motion", ...event.detectionEvidence]);
  if (event.fetchId !== null) evidence.add("person");
  return [...evidence];
}

/** Extract a recognized name only from push events that represent a person. */
export function personNameFromPush(message: Pick<MegaPushEvent, "eventType" | "personName" | "content">): string | null {
  const structured = safeLabel(message.personName);
  if (structured) return isGenericPersonLabel(structured) ? null : structured;
  if (message.eventType !== 3102 && message.eventType !== 3111) return null;
  const content = message.content?.trim();
  if (!content || content.length > 300) return null;
  const match = /^(?:[^:]{1,100}:\s*)?(.{1,100}?)\s+(?:has been|was)\s+(?:spotted|detected)(?:\b|[.!])/i.exec(content);
  const candidate = safeLabel(match?.[1] ?? null);
  return candidate && !isGenericPersonLabel(candidate) ? candidate : null;
}

function isCameraDetection(eventType: number | null): boolean {
  return cameraDetectionKind(eventType) !== null;
}

/** Map Eufy's confirmed camera push ids into protocol-neutral detection kinds. */
export function cameraDetectionKind(eventType: number | null): "motion" | "person" | "stranger" | "pet" | "vehicle" | "dog" | "crying" | "sound" | "packageDelivered" | "packageTaken" | "packageStranded" | null {
  if (eventType === 1 || eventType === 3101) return "motion";
  if (eventType === 3102 || eventType === 3111) return "person";
  if (eventType === 3112) return "stranger";
  if (eventType === 3104) return "crying";
  if (eventType === 3105) return "sound";
  if (eventType === 3106) return "pet";
  if (eventType === 3107) return "vehicle";
  if (eventType === 3108 || eventType === 3109 || eventType === 3110) return "dog";
  if (eventType === 3301) return "packageDelivered";
  if (eventType === 3302) return "packageTaken";
  if (eventType === 3304) return "packageStranded";
  return null;
}

function isGenericPersonLabel(value: string): boolean {
  return /^(someone|stranger|unknown|unknown person|person)$/i.test(value);
}

function safeError(error: unknown): string {
  return error instanceof Error ? error.message || error.name : "Unknown error";
}

function safeLogModel(value: string): string {
  return /^T[0-9A-Z-]{3,12}$/.test(value) ? value : "unknown";
}

function safeLabel(value: string | null | undefined): string | null {
  return safeValue(value, 100);
}

/** Keep diagnostic counters independent of wire or account content. */
function nvrTrialCounters(session: NvrRtcSession): string {
  const counts = Object.entries(session.stats).map(([key, value]) => `${key}=${value}`).join(" ");
  const rejections = Object.entries(session.framingRejections).map(([key, value]) => `${key}:${value}`).join(",") || "none";
  return `${counts} framing_rejections=${rejections}`;
}

async function guardDelay(milliseconds: number, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  await new Promise<void>((resolve, reject) => {
    const done = (): void => { signal.removeEventListener("abort", abort); resolve(); };
    const timer = setTimeout(done, milliseconds);
    const abort = (): void => { clearTimeout(timer); signal.removeEventListener("abort", abort); reject(new NvrGuardError("inventory")); };
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
  });
}


/** Own the bounded diagnostic interval and retire its timer on cancellation. */
function waitForMotionListComparison(signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const finish = (): void => { signal.removeEventListener("abort", abort); resolve(); };
    const timer = setTimeout(finish, 10_000);
    const abort = (): void => {
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
      reject(new ParameterCheckError("cancelled"));
    };
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
  });
}
