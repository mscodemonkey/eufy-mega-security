/**
 * Defines the narrow adapter boundary between a camera provider and the
 * protocol-neutral gateway.
 *
 * Implementations own authentication, inventory, push decoding, image
 * retrieval, and stream startup. They report normalized facts through these
 * callbacks, while `GatewayState` and `GatewayServer` own presentation and
 * lifecycle policy. The simulated provider implements the same contract for
 * tests; the production provider is the only implementation allowed to know
 * Mega and PPCS details.
 */
import type { DoorbellQuickResponse } from "./quick-responses.js";
import type { ParameterCheckSummary } from "./reported-parameter-check.js";
import type { NvrLiveControl, NvrLiveControlResult } from "./nvr-live-controls.js";
import type { NvrPowerRequest, NvrPowerSummary } from "./nvr-power-trial.js";
import type { NvrGuardRequest, NvrGuardSummary } from "./nvr-guard-trial.js";
import type { T85V0StatusSummary } from "./t85v0-status.js";
import type { EventPictureSummary } from "../stream/homebase-event-picture.js";
import type { EventNameHistorySummary } from "../stream/homebase-event-names.js";
import type { LocalMotionSummary } from "../stream/local-motion-trial.js";
import type { C31IndexSummary, C31IndexWindow } from "../stream/c31-recording-index.js";
import type { NvrLensCall, NvrMultiViewOptions } from "../stream/native-lens-views.js";
import type { SharedLens } from "../stream/shared-lens-views.js";
import type { CameraSettingChange } from "./camera-settings.js";
import type { E30LockSettingChange } from "../domain/types.js";
import type { NvrSavedEventHistory, NvrSavedEventPage } from "../stream/nvr-saved-event-history.js";
import type { NvrStateSummary } from "../stream/nvr-protocol.js";
import type { SmartLockState } from "../domain/types.js";
import type { LockConfirmation } from "./standalone-lock-control.js";
import type { ModelControlTrial, ModelControlTrialAdmission, ModelControlTrialResult } from "./model-control-trials.js";
import type { CloudHistoryQuery, CloudHistoryRecord } from "../mega/cloud-history.js";
import type { CloudCalendarQuery, CloudCalendarResult } from "../mega/cloud-calendar.js";
import type { Readable } from "node:stream";
import type { StoredRecordingSummary } from "../stream/stored-recordings.js";
import type { NvrLayoutAnswer, NvrLayoutCallRefusal, NvrLayoutRequest } from "../stream/nvr-protocol.js";

import type { CameraCapabilityManifest, CameraIdentity, CameraPresetPosition, DetectionKind, DeviceCapabilityManifest, EventReceiverState, HomeBaseState, InventoryDiagnostic, PushDiagnostic, SecuritySensorState, StreamDiagnostic, VideoCodec } from "../domain/types.js";

/** Public preparation facts only. Ready means a bound video identity, not playable video. */
export type GeneralRtcPreparationState = "idle" | "signing-in" | "authentication-required" | "ready" | "identity-unavailable" | "failed";

/** Fixed lifecycle refusal shared by provider admission and HTTP without account or server details. */
export class GeneralRtcPreparationError extends Error {

  /** Retain only a closed refusal code for one rejected request. */
  constructor(readonly stage: "admission" | "busy" | "cooldown" | "preparing") {
    super(`Video sign-in preparation ${stage}`);
  }
}

/** A code was emailed or asked for too recently; carries only the whole seconds left to wait. */
export class VerificationCodeCooldownError extends Error {
  constructor(readonly retryAfterSeconds: number) {
    super(`Eufy sent a code less than a minute ago. Check your email, or try again in ${retryAfterSeconds} seconds.`);
  }
}

/** Result of one lock action. A standalone lock adds the proof, which is never kept with its cached state. */
export type LockActionResult = SmartLockState & { readonly confirmation?: LockConfirmation };

/** Callbacks through which a provider reports normalized observations. */
export interface ProviderEvents {

  /** Replace the separately owned lock inventory; optional for older/simulated adapters. */
  locks?(locks: readonly SmartLockState[]): void;
  camera(identity: CameraIdentity): void;
  station(state: HomeBaseState): void;
  sensor(state: SecuritySensorState): void;
  connection(state: "connected" | "disconnected" | "authentication-required" | "error", detail: string | null): void;
  motion(serial: string, detected: boolean): void;

  /** Retain an optional private source identity so a later name can enrich this detection. */
  person(serial: string, detected: boolean, personName: string | null, eventIdentity?: string | null): void;

  /** Enrich an already published person event without emitting another detection or refreshing its hold timer. */
  personName?(serial: string, eventIdentity: string, personName: string): void;
  detection(serial: string, kind: Exclude<DetectionKind, "motion" | "person" | "doorbell">, detected: boolean): void;

  /** Retain recognition supplied by this button press without inventing a person pulse. */
  doorbell(serial: string, pressed: boolean, personName?: string | null, eventIdentity?: string | null): void;

  /** Add a name only to the same already-published press, without ringing again. */
  doorbellName?(serial: string, eventIdentity: string, personName: string): void;
  sensorContact(serial: string, open: boolean): void;
  sensorMotion(serial: string, detected: boolean): void;

  /** Report one passive care-monitor notification without opening a media path. */
  sensorDetection(serial: string, kind: import("./e21-profile.js").E21DetectionKind, detected: boolean): void;
  snapshot(serial: string, data: Buffer, contentType: string): void;
  pushDiagnostic(diagnostic: PushDiagnostic): void;
  eventReceiverState(state: EventReceiverState): void;
  eventDelivery(outcome: "parsed" | "empty" | "unparsed"): void;
  inventory(diagnostics: InventoryDiagnostic[]): void;
  cameraCapabilities(manifests: readonly CameraCapabilityManifest[]): void;
  deviceCapabilities(manifests: readonly DeviceCapabilityManifest[]): void;

  /** Attach video and optional verified AAC, owned and ended by the same session. */
  streamStarted(serial: string, video: Readable, codecHint: () => VideoCodec | null, audio?: Readable): void;
  streamStopped(serial: string): void;
}

/** Lifecycle and stream operations required by the gateway server. */
export interface CameraProvider {

  /** Read cached candidate shapes without updating state. The T8910 list source compares two fresh lists. */
  readReportedParameters?(serial: string, signal: AbortSignal, source?: "device_list"): Promise<ParameterCheckSummary>;

  /** Read current NVR admission without opening media. Optional quality checks the exact profile. */
  nvrLiveSettingAdmitted?(serial: string, quality?: number): boolean;

  /** Exact owned T8E00/T8N00 Both source admission for derived video-only lens views. */
  nvrSharedLensViewsAdmitted?(serial: string): boolean;

  /** Read current exact E340/HB3 derived-view admission without opening media. */
  mainLensViewAdmitted?(serial: string): boolean;

  /** Read whether one T8N00 offers layouts on request, without opening media. */
  nvrLayoutsAdmitted?(stationSerial: string): boolean;

  /** Place a requested layout and say whether a call for it could be admitted now, without placing one. */
  nvrLayout?(stationSerial: string, request: NvrLayoutRequest): NvrLayoutAnswer | { readonly refusal: NvrLayoutCallRefusal };

  /** Open one T8N00's layout on its own native call, within its call budget, replacing the NVR's open layout. */
  openNvrLayoutCall?(stationSerial: string, request: NvrLayoutRequest): Promise<NvrLensCall>;

  /** Open one lens on its own native NVR call for a pane, within the NVR's call budget. */
  openNvrLensCall?(serial: string, lens: SharedLens): Promise<NvrLensCall>;

  /** Read whether one T8N00 offers its multi-view camera, without opening media. */
  nvrMultiViewAdmitted?(stationSerial: string): boolean;

  /**
   * Open one T8N00's stitched multi-view on its own native call, within its
   * call budget. With `doorbell`, its doorbells take their cells and are woken first.
   */
  openNvrMultiViewCall?(stationSerial: string, options?: NvrMultiViewOptions): Promise<NvrLensCall>;


  /**
   * Inject media checks and guarded retirement while the manager retains source and lease ownership.
   * The optional retiring check reports existing cleanup only and never grants takeover.
   */
  setNvrLiveMediaChecks?(checks: { viewer: (serial: string) => boolean; active: (serial: string) => boolean; recording: (serial: string) => boolean; yieldable: (serial: string) => boolean; settling: (serial: string) => boolean; retiring?: (serial: string) => boolean; retireYieldable?: (serial: string, onlyIfUnused?: boolean) => Promise<boolean> }): void;

  /** Change the idle camera's next-stream view, with no device write. */
  setNvrView?(serial: string, view: number): Promise<CameraIdentity>;

  /** Choose the lens a camera shows in its NVR's multi-view cell, while the multi-view is closed, with no device write. */
  setNvrMultiViewLens?(serial: string, lens: number): Promise<CameraIdentity>;

  /** Submit one finite experimental movement, requiring physical confirmation. */
  performNvrLiveControl?(serial: string, request: NvrLiveControl, signal?: AbortSignal): Promise<NvrLiveControlResult>;


  /** Submit one reviewed absolute camera setting and return fresh confirmed state. */
  setCameraSetting?(serial: string, change: CameraSettingChange, signal?: AbortSignal): Promise<CameraIdentity>;

  /** Discard an exact 2C light's retained reply after its owned live source expires, without a device write. */
  retireManualLightState?(serial: string): void;

  /** Refresh one admitted experimental lock without actuating it. */
  refreshLock?(serial: string, signal?: AbortSignal): Promise<SmartLockState>;

  /** Submit one absolute lock state and return only fresh confirmed readback, with its proof for a standalone lock. */
  setLockState?(serial: string, locked: boolean, signal?: AbortSignal, onDispatch?: () => void): Promise<LockActionResult>;

  /** Write one closed E30 setting and return independently confirmed facts. */
  setLockSetting?(serial: string, change: E30LockSettingChange, signal?: AbortSignal, onDispatch?: () => void): Promise<SmartLockState>;

  /** Reserve one owner-account clip whose preparation never changes normal routing. */
  reserveGeneralRtcTrial?(serial: string, signal: AbortSignal): import("./general-rtc-trial.js").GeneralRtcTrialLease;

  /** Reserve one consented native doorbell clip without enabling normal streaming. */
  reserveDoorbellRtcTrial?(serial: string, signal: AbortSignal): () => Promise<void>;

  /** Reserve one explicit NVR video trial until its awaited cleanup completes. */
  reserveNvrLiveTrial?(serial: string, signal: AbortSignal): () => Promise<void>;

  /** Query one exact FamiLock, T8520 or T8502 without registering or operating a lock. */
  readT85V0StatusTrial?(serial: string, signal: AbortSignal): Promise<T85V0StatusSummary>;

  /** Passively observe one consented T8910 channel without publishing motion events. */
  readLocalMotionTrial?(serial: string, signal: AbortSignal): Promise<LocalMotionSummary>;

  /** Read one consented recent or selected historical C31 interval, returning structural counts only. */
  readRecordingIndexTrial?(serial: string, signal: AbortSignal, window?: C31IndexWindow): Promise<C31IndexSummary>;

  /** Retrieve a fixed ten-second, index-owned C31 preview without changing recording settings. */
  readC31ContinuousTrial?(serial: string, beginTime: number, signal: AbortSignal): Promise<Buffer>;

  /** Run one separately consented NVR camera-power test, retaining its lease through restoration. */
  testNvrCameraPower?(serial: string, request: NvrPowerRequest, signal: AbortSignal): Promise<NvrPowerSummary>;

  /** Run one consented Schedule-to-Home NVR test, retaining its lease through restoration. */
  testNvrGuardMode?(serial: string, request: NvrGuardRequest, signal: AbortSignal): Promise<NvrGuardSummary>;

  /** Query private NVR settings once, retiring the exclusive session before returning. */
  readNvrStateTrial?(serial: string, signal: AbortSignal): Promise<NvrStateSummary>;

  /** Read the station's current-day saved timestamps for one camera, without media. */
  readNvrSavedEventHistory?(serial: string, signal: AbortSignal, paging?: NvrSavedEventPage): Promise<NvrSavedEventHistory>;

  /** List default-off exact-model trials, independently of verified capabilities. */
  modelControlTrials?(serial: string): readonly ModelControlTrial["action"][];

  /** Explain trial admission through a fixed, privacy-safe reason vocabulary. */
  modelControlTrialAdmission?(serial: string): ModelControlTrialAdmission;

  /** Submit one experimental command with fresh state confirmation for settings. */
  performModelControlTrial?(serial: string, request: ModelControlTrial, signal?: AbortSignal): Promise<ModelControlTrialResult>;

  /** Project active source counters synchronously, without opening a connection. */
  streamDiagnostic?(serial: string): StreamDiagnostic | null;

  /** Read local completed event clips without exposing card paths or recording keys. */
  listStoredRecordings?(serial: string, date: string, signal?: AbortSignal): Promise<readonly StoredRecordingSummary[]>;

  /** Manually check one history page for names without changing detection state. */
  diagnoseEventNames?(serial: string, date: string, startId: string, signal: AbortSignal): Promise<EventNameHistorySummary>;

  /** Run one manual history-owned thumbnail check without publishing the image. */
  diagnoseEventPicture?(serial: string, date: string, startId: string, recordId: string | undefined, signal: AbortSignal, recordingPath?: string): Promise<EventPictureSummary>;

  /** Retrieve a previously listed opaque ID; null means the reference expired or is unknown. */
  downloadStoredRecording?(serial: string, id: string, signal?: AbortSignal): Promise<Buffer | null>;
  /** Optional read-only cloud metadata, independent of local station storage. */
  cloudHistory?(serial: string, query: CloudHistoryQuery): Promise<readonly CloudHistoryRecord[]>;

  /** Read unconfirmed calendar hints under fresh camera binding without media or key access. */
  cloudCalendar?(serial: string, query: CloudCalendarQuery, signal: AbortSignal): Promise<CloudCalendarResult>;

  /** Prepare one consented private cloud recording, without any camera or account writes. */
  cloudRecordingTrial?(serial: string, id: string, query: CloudHistoryQuery, signal: AbortSignal): Promise<Buffer>;
  /** Admit one explicitly consented account reauthentication and start a detached owned flight. */
  prepareGeneralRtc?(serial: string): GeneralRtcPreparationState;

  /** Return fixed preparation state from memory without authentication or network effects. */
  generalRtcPrepareStatus?(): GeneralRtcPreparationState;

  start(events: ProviderEvents): Promise<void>;
  /** Read the current opt-in saved-reply list without playing or downloading audio. */
  getQuickResponses?(serial: string): Promise<readonly DoorbellQuickResponse[]>;

  /** Play one current saved reply on an exclusive finite session, with no automatic retry. */
  playQuickResponse?(serial: string, id: number): Promise<void>;

  startStream(serial: string): Promise<void>;
  stopStream(serial: string): Promise<void>;

  /** Play bounded native AAC on the leased live source, stopping on cancellation or failure. */
  playCameraAudio?(serial: string, audio: Buffer, signal?: AbortSignal): Promise<void>;

  /** Borrow one ready C31 source for bounded transient AAC, never a saved upload. */
  streamCameraAudio?(serial: string, frames: AsyncIterable<Buffer>, signal: AbortSignal): Promise<void>;

  /** Write camera enablement and return only state confirmed by fresh readback. */
  setCameraEnabled(serial: string, enabled: boolean): Promise<CameraIdentity>;

  /** Write camera motion detection and return fresh inventory-backed state. */
  setCameraMotionDetection(serial: string, enabled: boolean): Promise<CameraIdentity>;

  /** Write one admitted model-specific preference and return fresh confirmed state. */
  setCameraPreference?(serial: string, name: string, value: number): Promise<CameraIdentity>;

  /** Write one exact E21 preference through its authenticated experimental queue and fresh raw confirmation. */
  setE21Preference?(serial: string, name: string, value: number): Promise<CameraIdentity>;

  /** Write recorded audio separately from microphone enablement, returning fresh confirmed state. */
  setCameraAudioRecording?(serial: string, enabled: boolean): Promise<CameraIdentity>;

  /** Write a model-reported live quality preference and return fresh confirmed inventory. */
  setCameraStreamingQuality?(serial: string, quality: number, signal?: AbortSignal): Promise<CameraIdentity>;

  /** Refresh one direct camera's safe reads from its on-device parameter table. */
  refreshCameraCapabilities(serial: string): Promise<CameraIdentity>;

  /** Set one standalone camera guard mode and require fresh inventory readback. */
  setCameraGuardMode(serial: string, mode: number): Promise<CameraIdentity>;

  /** Write a reported night-vision mode and return fresh inventory-backed state. */
  setCameraNightVision(serial: string, mode: number, signal?: AbortSignal): Promise<CameraIdentity>;

  /** Send the camera family's momentary manual-light command. */
  setCameraLight(serial: string, enabled: boolean): Promise<void>;

  /** Send one admitted direct movement click, with physical position unconfirmed. */
  panCamera?(serial: string, direction: "left" | "right" | "up" | "down"): Promise<void>;

  /** Trigger or stop the camera siren using its device-side duration. */
  setCameraSiren(serial: string, durationSeconds: number): Promise<void>;

  /** Query stored camera positions without returning names, images, or coordinates. */
  getCameraPresetPositions(serial: string): Promise<readonly CameraPresetPosition[]>;

  /** Move a camera once to an enabled stored position. */
  selectCameraPresetPosition(serial: string, index: number): Promise<void>;

  /** Send admitted tracking and require the model's independent setting confirmation. */
  setCameraAiTracking(serial: string, enabled: boolean, signal?: AbortSignal): Promise<void>;

  /** Send the camera's physically verified automatic-cruise action. */
  setCameraAutoCruise(serial: string, enabled: boolean): Promise<void>;

  /** Trigger or stop a HomeBase siren using its station-side duration command. */
  setHomeBaseSiren(serial: string, durationSeconds: number): Promise<HomeBaseState>;
  refreshStation(serial: string): Promise<HomeBaseState>;
  setGuardMode(serial: string, mode: number): Promise<HomeBaseState>;
  setAlarmVolume(serial: string, value: number): Promise<HomeBaseState>;
  setPromptVolume(serial: string, value: number): Promise<HomeBaseState>;
  setAlarmTone(serial: string, value: number): Promise<HomeBaseState>;
  close(): Promise<void>;
}

/** Image challenge that the local authentication page can display. */
export interface CaptchaChallenge {
  readonly id: string;
  readonly image: string;
}

/** Optional authentication challenge operations exposed by a provider. */
export interface CaptchaProvider {
  getCaptchaChallenge(): CaptchaChallenge | null;
  isVerificationRequired(): boolean;
  submitCaptcha(answer: string): Promise<void>;
  submitVerification(code: string): Promise<void>;

  /** Ask Eufy to email a replacement code while a verification is pending. */
  requestVerificationCode?(): Promise<void>;

  /** Whole seconds until a replacement code may be requested; 0 when it may be requested now. */
  verificationCodeRequestDelaySeconds?(): number;
}
