/**
 * Implements the gateway's external HTTP contract.
 *
 * Home Assistant and diagnostic tools use this boundary for health, normalized
 * camera state, retained JPEGs, short-lived stream URLs, MP4 capture, SSE,
 * and safe diagnostics. The local authentication page is only a presentation
 * surface for an Eufy challenge already represented by the provider. This
 * module owns request authentication, response framing, and route selection;
 * it does not parse Mega payloads or open camera sockets.
 */
import { C31LiveRtc, C31LiveRtcError, c31LiveRtcOfferDiagnostic } from "./stream/c31-live-rtc.js";
import { validQuickResponseId } from "./provider/quick-responses.js";
import { SharedLensSnapshotCache, type SharedLens } from "./stream/shared-lens-views.js";
import { e340MainLensSnapshot } from "./stream/e340-main-lens.js";
import { rawHistoryStatus, rawHistoryFiles, rawHistoryPrivateFile } from "./diagnostics/raw-history.js";
import { ParameterCheckError, parameterCheckStages, validateParameterSummary } from "./provider/reported-parameter-check.js";
import { GeneralRtcPreparationError, VerificationCodeCooldownError } from "./provider/provider.js";
import { E21ControlError, validateE21Preference } from "./provider/e21-profile.js";

import { NvrLiveControlError, type NvrLiveControl } from "./provider/nvr-live-controls.js";
import { NvrPowerError, type NvrPowerRequest } from "./provider/nvr-power-trial.js";
import { NvrGuardError, type NvrGuardRequest } from "./provider/nvr-guard-trial.js";
import { nvrGuardTimeZone } from "./provider/nvr-guard-schedule.js";
import { isLockAccountRole, isLockKeyReply, isLockStatusProtection, T85V0StatusError, t85v0StatusFailureSummary } from "./provider/t85v0-status.js";
import { LocalMotionError } from "./stream/local-motion-trial.js";
import { C31IndexError, parseC31IndexRequest, type C31IndexWindow } from "./stream/c31-recording-index.js";
import { parseC31ContinuousRequest } from "./stream/c31-continuous-recording.js";
import { recordingPathDate } from "./mega/push-recording-reference.js";
import { projectEventPictureSummary } from "./stream/homebase-event-picture.js";
import { EventNameHistoryError, eventHistoryCursor, eventHistoryId, nextEventHistoryDate, projectEventNameHistorySummary } from "./stream/homebase-event-names.js";
import { CloudRecordingError } from "./stream/cloud-recordings.js";
import { DoorbellRtcError } from "./stream/doorbell-rtc-offer.js";
import { GeneralRtcError, generalRtcFailureDiagnostic, generalRtcSubmission } from "./stream/general-rtc-protocol.js";
import { recordGeneralRtcClip } from "./stream/general-rtc-recording.js";
import type { GeneralRtcTrialLease } from "./provider/general-rtc-trial.js";
import { validateStoredMedia } from "./stream/stored-recordings.js";
import { isE30LockSettingChange } from "./domain/types.js";
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { CameraControlDeadlineError } from "./provider/camera-control-deadline.js";
import { deviceDecisions } from "./diagnostics/device-decisions.js";
import { BundleCapture, diagnosticTargets, type DiagnosticMedia } from "./diagnostics/bundle-capture.js";
import { isSupervisorIngress, lockCheckPage } from "./diagnostics/lock-check-page.js";
import { diagnosticsPage } from "./diagnostics/page.js";
import type { EventImageCapture } from "./diagnostics/event-image-capture.js";
import { safeCameraModel } from "./domain/safe-camera-model.js";

import type { GatewayConfig } from "./config.js";
import { GatewayState, visibleSnapshot } from "./domain/gateway-state.js";
import type { GatewayEvent, SmartLockState } from "./domain/types.js";
import { createLogger, observeLogEvents } from "./logging.js";
import { S100SirenTrialError, type S100SirenFailureStage } from "./provider/s100-siren-trial.js";
import { parseModelControlTrial, closedAlarmStateResult, closedSpotlightStateResult } from "./provider/model-control-trials.js";
import { s120LightFailureDiagnostic } from "./provider/s120-light-diagnostic.js";
import { E30LockError } from "./provider/e30-lock-protocol.js";
import { ManualLightSource } from "./stream/manual-light-source.js";
import { CameraSettingError, parseCameraSettingChange } from "./provider/camera-settings.js";
import { validateC31Preference } from "./provider/c31-preferences.js";
import { SimulatedProvider } from "./provider/simulated-provider.js";
import type { CameraProvider, CaptchaProvider } from "./provider/provider.js";
import { SnapshotStore } from "./storage/snapshot-store.js";
import { RecordingCache, recordingByteRange } from "./storage/recording-cache.js";
import { nvrSavedEventPage } from "./stream/nvr-saved-event-history.js";
import { NvrTrialError } from "./stream/nvr-protocol.js";
import { NVR_LAYOUTS, type NvrLayoutAnswer, type NvrLayoutCallRefusal, type NvrLayoutName, type NvrLayoutRequest } from "./stream/nvr-protocol.js";
import { c31TalkbackFrames } from "./stream/c31-talkback.js";
import { validateRecordingDate } from "./stream/stored-recordings.js";
import { validateCloudHistoryQuery } from "./mega/cloud-history.js";
import { CloudCalendarError, validateCloudCalendarQuery, type CloudCalendarQuery } from "./mega/cloud-calendar.js";
import { waitingImage } from "./mega/waiting-image.js";
import { LiveStreamManager, type ViewerProfile } from "./stream/live-stream-manager.js";

const logger = createLogger("gateway");
const STREAM_TOKEN_LIFETIME_SECONDS = 10 * 60;
const STREAM_TOKEN_MAX_FUTURE_SECONDS = STREAM_TOKEN_LIFETIME_SECONDS + 60;

/**
 * Serves the gateway's public HTTP contract and optional local auth page.
 *
 * When an API token is configured, every `/api` request requires it except a
 * short-lived signed stream URL. `/health` remains readable so supervisors can
 * tell the difference between a process that is alive and one that is
 * connected to Eufy.
 */
export class GatewayServer {
  #rawHistoryExports = 0;
  #server: Server | null = null;
  #verificationSubmission: Promise<void> | null = null;
  #verificationCodeRequest: Promise<void> | null = null;

  /** Require the gateway's own sign-in form before requesting another email. */
  readonly #verificationResendFormToken = randomBytes(32).toString("base64url");
  readonly #captchaFormKey = randomBytes(32);
  #captchaSubmission: Promise<void> | null = null;
  #bundle: BundleCapture | null = null;
  #bundleCleanup: (() => void) | null = null;
  #sampleBundleTransport: (() => void) | null = null;
  readonly #recordings = new RecordingCache();
  readonly #lensSnapshotCache = new SharedLensSnapshotCache();
  readonly #mainLensSnapshotCache = new SharedLensSnapshotCache(data => e340MainLensSnapshot(data));
  readonly #recordingIndexJobs = new Set<AbortController>();
  readonly #cloudCalendarJobs = new Set<AbortController>();
  readonly #nvrTrialJobs = new Set<AbortController>();
  readonly #speakerJobs = new Map<string, AbortController>();
  readonly #liveRtc = new C31LiveRtc({
    admitted: serial => this.#liveTalkbackAdmitted(serial),
    microphoneReady: serial => this.state.hasCamera(serial) && this.state.getCamera(serial).audioSettings?.speakerEnabled === true,
    source: (serial, input) => this.streams.addTransportClient(serial, input, "compatible"),
    speaker: (serial, frames, signal) => this.provider.streamCameraAudio!(serial, frames, signal),
    finished: (summary, serial) => {
      const model = this.#liveTalkbackLogModel(serial);
      logger.info(model === "T8210" ? "hb2_live_talkback_finished" : "c31_live_talkback_finished", `model=${model} outcome=${summary.outcome}`
        + ` video_packets=${summary.videoPackets} audio_packets=${summary.audioPackets} microphone_packets=${summary.microphonePackets}`
        + ` ignored_microphone_packets=${summary.ignoredMicrophonePackets} encoded_frames=${summary.encodedFrames} segments=${summary.microphoneSegments} speaker_failures=${summary.speakerFailures}`);
    },
  });
  readonly #manualLightSources = new ManualLightSource(
    (serial, signal, ready) => this.streams.holdManualLightSource(serial, signal, ready),
    serial => this.provider.retireManualLightState?.(serial),
  );
  readonly #recordingJobs = new Map<string, { promise: Promise<Buffer | null>; controller: AbortController; users: Set<ServerResponse> }>();

  /**
   * Assemble shared dependencies without opening sockets or starting capture.
   * The optional private capture is owned and closed by the composition root.
   */
  constructor(
    private readonly config: GatewayConfig,
    private readonly state: GatewayState,
    private readonly snapshots: SnapshotStore,
    private readonly streams: LiveStreamManager,
    private readonly provider: CameraProvider,
    private readonly simulatedProvider: SimulatedProvider | null,
    private readonly captchaProvider: CaptchaProvider | null = null,
    private readonly eventImageCapture: EventImageCapture | null = null,
    private readonly nvrTrialDeadlineMilliseconds = 82_000,
    private readonly cloudCalendarDeadlineMilliseconds = 30_000,
    private readonly generalRtcRecorder: typeof recordGeneralRtcClip = recordGeneralRtcClip,
  ) {}

  /** Require the provider's current exact-mode admission before creating or retaining a browser peer. */
  #liveTalkbackAdmitted(serial: string): boolean {
    if (!this.config.apiToken || !this.provider.streamCameraAudio || !this.state.hasCamera(serial)) return false;
    const camera = this.state.getCamera(serial);
    const enabled = camera.model === "T817L" && camera.deviceType === 10031 ? this.config.experimentalC31LiveTalkback
      : camera.model === "T8210" && camera.deviceType === 7 && this.config.experimentalHb2LiveTalkback;
    return enabled === true && camera.liveTalkbackEnabled === true && camera.streamSupported && camera.liveAudioSupported === true;
  }

  /** Include only recognised models when reporting a retired or rejected peer. */
  #liveTalkbackLogModel(serial: string): string {
    const model = this.state.hasCamera(serial) ? this.state.getCamera(serial).model : undefined;
    return model === "T817L" || model === "T8210" ? model : "unknown";
  }

  /** Bind the configured host and port and begin accepting requests. */
  async listen(): Promise<void> {
    const server = createServer((request, response) => void this.#route(request, response));

    // Home Assistant's client keeps a connection for 15 seconds. Closing it first
    // would reset whichever request came next, such as a camera's stream URL.
    server.keepAliveTimeout = 20_000;
    this.#server = server;
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(this.config.port, this.config.host, resolve);
    });
  }

  /** Stop accepting requests, end open responses and wait for the HTTP server to close. */
  async close(): Promise<void> {
    this.#lensSnapshotCache.clear();
    this.#mainLensSnapshotCache.clear();
    await this.#manualLightSources.close();
    await this.#liveRtc.closeAll();
    for (const controller of this.#cloudCalendarJobs) controller.abort();
    for (const controller of this.#nvrTrialJobs) controller.abort();
    for (const controller of this.#recordingIndexJobs) controller.abort();
    this.#clearBundle();
    for (const controller of this.#speakerJobs.values()) controller.abort();
    for (const job of this.#recordingJobs.values()) job.controller.abort();
    this.#recordings.clear();
    const server = this.#server;
    if (!server) return;
    const closed = new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));

    // Home Assistant holds the event stream open with no timeout, and a live view
    // holds its video response. Waiting for them outlasted the Supervisor's stop
    // timeout, so the process was killed before the provider could hang up its
    // NVR calls, and the NVR kept them. Both clients reconnect to the next process.
    server.closeAllConnections();
    await closed;
    this.#server = null;
  }

  /** Return the actual bound port, including ephemeral test listeners, or null while stopped. */
  get port(): number | null {
    const address = this.#server?.address();
    return address && typeof address !== "string" ? address.port : null;
  }

  #clearBundle(): void {
    this.#bundleCleanup?.();
    this.#bundleCleanup = null;
    this.#sampleBundleTransport = null;
    this.#bundle?.clear();
    this.#bundle = null;
  }

  async #diagnosticBundle(request: IncomingMessage, response: ServerResponse, path: string): Promise<void> {
    if (path === "/api/diagnostics/bundle/device-decisions" && request.method === "POST") {
      const body = await readJson(request);
      const serial = typeof body.target === "string" ? body.target : "";
      const report = deviceDecisions(this.state, serial);
      if (!report) return json(response, 404, { error: "Select a discovered device" });
      return json(response, 200, { ...report, views: [
        ...(report.streamAvailable ? ["default"] : []),
        ...(this.provider.mainLensViewAdmitted?.(serial) ? ["main"] : []),
        ...(this.provider.nvrSharedLensViewsAdmitted?.(serial) ? ["fixed", "movable"] : []),
      ] });
    }
    if (path === "/api/diagnostics/bundle/targets" && request.method === "GET") {
      return json(response, 200, { devices: diagnosticTargets(this.state) });
    }
    if (path === "/api/diagnostics/summary" && request.method === "GET") {
      const projection = new BundleCapture({ target: null, seconds: 30, media: false });
      try { return json(response, 200, projection.summary(this.state)); }
      finally { projection.clear(); }
    }
    if (path === "/api/diagnostics/bundle" && request.method === "POST") {
      const body: unknown = JSON.parse(await readBody(request));
      if (!body || typeof body !== "object" || Array.isArray(body)) throw new SyntaxError("Invalid diagnostic selection");
      const value = body as Record<string, unknown>;
      if (Object.keys(value).some((key) => !["target", "seconds", "media", "consentPrivateMedia"].includes(key))) throw new SyntaxError("Unknown diagnostic option");
      if (value.seconds !== 30 && value.seconds !== 60) throw new SyntaxError("Choose 30 or 60 seconds");
      if (typeof value.media !== "boolean") throw new SyntaxError("Choose whether to include media");
      if (value.media && value.consentPrivateMedia !== true) throw new SyntaxError("Private media consent required");
      if (value.target !== null && typeof value.target !== "string") throw new SyntaxError("Choose a device or all devices");
      const target = value.target as string | null;
      if (target !== null && !diagnosticTargets(this.state).some((row) => row.serial === target)) return json(response, 404, { error: "Device not found" });
      if (this.#bundle?.status().state === "active") return json(response, 409, { error: "A diagnostic session is already active" });
      this.#clearBundle();
      const capture = new BundleCapture({ target, seconds: value.seconds, media: value.media });
      this.#bundle = capture;
      if (target !== null) {
        capture.select(target);
        const selectedCamera = this.state.listCameras().find((camera) => camera.serial === target);
        if (selectedCamera?.stationSerial) capture.select(selectedCamera.stationSerial);
        for (const camera of this.state.listCameras()) if (camera.stationSerial === target) capture.select(camera.serial);
      }
      capture.summary(this.state);
      const images = async (serial: string): Promise<void> => {
        if (!capture.options.media || !capture.includes(serial) || capture.status().state !== "active") return;
        for (const kind of ["snapshot", "event-image"] as const) {
          try {
            const sample = kind === "snapshot" ? await this.snapshots.read(serial) : await this.snapshots.readEvent(serial);
            if (sample?.info.contentType === "image/jpeg") capture.media({ serial, kind, codec: "jpeg", data: sample.data });
          } catch { capture.record("retained-image-unavailable", serial); }
        }
      };
      const events = (event: GatewayEvent): void => {
        capture.event(event);
        if (event.type === "snapshot-updated" || event.type === "event-image-updated") void images(event.cameraSerial);
      };
      const media = (sample: DiagnosticMedia): void => capture.media(sample);
      this.state.on("event", events);
      if (value.media) this.streams.on("diagnostic-media", media);
      const transport = (): void => {
        if (!this.provider.streamDiagnostic || capture.status().state !== "active") return;
        for (const camera of this.state.listCameras()) {
          if (!capture.includes(camera.serial)) continue;
          const diagnostic = this.provider.streamDiagnostic(camera.serial);
          if (diagnostic) capture.transport(camera.serial, diagnostic);
        }
      };
      const unsubscribe = observeLogEvents((component, event, level) => {
        capture.record(`log:${component}:${event}`, undefined, level);

        // Observe the retiring source before the provider removes or replaces it.
        if (component === "provider" && ["camera_stream_closed", "camera_stream_start_failed", "camera_stream_peer_recovery"].includes(event)) transport();
      });
      this.#sampleBundleTransport = transport;
      transport();
      const transportTimer = setInterval(() => {
        if (capture.status().state !== "active") {
          this.#bundleCleanup?.();
          this.#bundleCleanup = null;
          this.#sampleBundleTransport = null;
          return;
        }
        transport();
      }, 1000);
      transportTimer.unref();
      this.#bundleCleanup = () => {
        clearInterval(transportTimer);
        this.state.off("event", events);
        if (value.media) this.streams.off("diagnostic-media", media);
        unsubscribe();
      };
      for (const camera of this.state.listCameras()) void images(camera.serial);
      return json(response, 201, capture.status());
    }
    if (path === "/api/diagnostics/bundle" && request.method === "GET") {
      return json(response, 200, this.#bundle?.status() ?? { state: "absent" });
    }
    if (path === "/api/diagnostics/bundle" && request.method === "DELETE") {
      this.#clearBundle();
      return json(response, 200, { state: "cleared" });
    }
    if (path === "/api/diagnostics/bundle/stop" && request.method === "POST") {
      this.#sampleBundleTransport?.();
      this.#bundle?.stop();
      this.#bundleCleanup?.();
      this.#bundleCleanup = null;
      return json(response, 200, this.#bundle?.status() ?? { state: "absent" });
    }
    if (path === "/api/diagnostics/bundle/export" && request.method === "POST") {
      this.#sampleBundleTransport?.();
      const data = this.#bundle?.archive(this.state);
      this.#bundleCleanup?.();
      this.#bundleCleanup = null;
      if (!data) return json(response, 410, { error: "No diagnostic session remains" });
      response.writeHead(200, { "content-type": "application/gzip", "content-length": data.length,
        "content-disposition": 'attachment; filename="eufy-diagnostics.json.gz"',
        "x-eufy-share-method": data.length > 20_000_000 ? "private-cloud-link" : "email-or-private-cloud-link" });
      response.end(data);
      return;
    }
    return json(response, 404, { error: "Not found" });
  }

  /**
   * Run one consented read-only lock check and project closed results.
   * The caller authenticates first. With summarize, a failure also returns the
   * value-free log text so nobody has to search the app log for it.
   */
  async #lockStatusTrial(request: IncomingMessage, response: ServerResponse, url: URL, serial: string, summarize = false): Promise<void> {
    response.setHeader("cache-control", "no-store");
    const rejectAdmission = (reason: "api_authentication_required" | "feature_disabled" | "operation_unavailable"): void => {
      logger.warn("lock_status_trial_failed", `stage=admission reason=${reason}`);
      json(response, 409, { stage: "admission", reason });
    };
    if (!this.config.apiToken) return rejectAdmission("api_authentication_required");
    if (!this.config.experimentalModelControls) return rejectAdmission("feature_disabled");
    if (!this.provider.readT85V0StatusTrial) return rejectAdmission("operation_unavailable");
    if (url.search) return json(response, 400, { stage: "admission" });
    if ((request.headers["content-type"] ?? "").split(";")[0]!.trim().toLowerCase() !== "application/json") return json(response, 415, { stage: "admission" });
    let body: Record<string, unknown>;
    try { body = await readJson(request); } catch { return json(response, 400, { stage: "admission" }); }
    if (Object.keys(body).length !== 1 || body.consent !== true) return json(response, 400, { stage: "admission" });
    if (this.#recordingIndexJobs.size || this.#nvrTrialJobs.size) return json(response, 409, { stage: "busy" });
    const controller = new AbortController(); this.#recordingIndexJobs.add(controller);
    const deadline = setTimeout(() => controller.abort(), 65_000);
    const abort = (): void => { if (!response.writableEnded) controller.abort(); };
    response.once("close", abort); request.once("aborted", abort);
    if (request.aborted || response.destroyed) controller.abort();
    try {
      const result = await this.provider.readT85V0StatusTrial(serial, controller.signal);
      if (controller.signal.aborted) throw new T85V0StatusError("cancelled");
      json(response, 200, { reportedState: result.reportedState, batteryPercent: result.batteryPercent, physicalConfirmationRequired: true,
        ...(isLockAccountRole(result.accountRole) ? { accountRole: result.accountRole } : {}),
        ...(isLockStatusProtection(result.protection) ? { protection: result.protection } : {}),
        ...(isLockKeyReply(result.keyReply) ? { keyReply: result.keyReply } : {}) });
    } catch (error) {
      const failure = error instanceof T85V0StatusError ? error : new T85V0StatusError(controller.signal.aborted ? "cancelled" : "session");
      logger.warn("lock_status_trial_failed", t85v0StatusFailureSummary(failure));
      if (!response.destroyed) json(response, 409, { stage: failure.stage, ...(failure.reason ? { reason: failure.reason } : {}),
        ...(isLockAccountRole(failure.detail?.accountRole) ? { accountRole: failure.detail.accountRole } : {}),
        ...(summarize ? { summary: t85v0StatusFailureSummary(failure) } : {}) });
    } finally {
      controller.abort(); clearTimeout(deadline); response.removeListener("close", abort);
      request.removeListener("aborted", abort); this.#recordingIndexJobs.delete(controller);
    }
  }

  /**
   * Serve the lock check to people who opened the app through Home Assistant.
   *
   * Home Assistant signs the person in and forwards the request from the
   * Supervisor's fixed address, so no gateway token has to be revealed. Any other
   * source is refused, because this port also listens on the local network. It
   * offers only the read, because that sign-in does not establish who may operate a lock.
   */
  async #lockCheck(request: IncomingMessage, response: ServerResponse, url: URL): Promise<void> {
    response.setHeader("cache-control", "no-store");
    if (!isSupervisorIngress(request.socket.remoteAddress)) {
      logger.warn("lock_check_refused", "source=outside_home_assistant");
      return html(response, 403, "<!doctype html><title>Lock check</title><p>Open this page from the app's Open Web UI button in Home Assistant.</p>");
    }
    const locks = this.state.listLocks().filter(lock => lock.readOnly && ["T8520", "T8520J11", "T8520S", "T8502"].includes(lock.model));
    if (url.pathname === "/lock-check" && request.method === "GET") return html(response, 200, lockCheckPage(locks));
    const serial = url.pathname.startsWith("/lock-check/run/") ? decodeURIComponent(url.pathname.slice("/lock-check/run/".length)) : "";
    if (request.method !== "POST" || !locks.some(lock => lock.serial === serial)) return json(response, 404, { stage: "admission" });
    return await this.#lockStatusTrial(request, response, url, serial, true);
  }

  async #route(request: IncomingMessage, response: ServerResponse): Promise<void> {
    try {
      const url = new URL(request.url ?? "/", `http://${request.headers.host ?? "localhost"}`);
      const supervisorIngress = this.config.supervisorIngress === true && isSupervisorIngress(request);
      const guidedIngress = supervisorIngress && request.headers["x-ems-guided-diagnostics"] === "1" && !url.search;
      if (url.pathname === "/api/diagnostics/parameter-check") {
        response.setHeader("cache-control", "no-store");
        if (!this.config.apiToken || !isBearerAuthorized(request.headers.authorization, this.config.apiToken)) return json(response, 401, { stage: "unauthorized" });
        if (request.method !== "POST" || url.search || request.headers["content-type"]?.split(";")[0]?.trim().toLowerCase() !== "application/json") return json(response, 400, { stage: "invalid_request" });
        if (!this.provider.readReportedParameters) return json(response, 409, { stage: "disabled" });
        const controller = new AbortController();
        let timeout = false, dispatched = false;
        const close = (): void => { if (!response.writableFinished) controller.abort(); };
        response.once("close", close);
        const timer = setTimeout(() => { timeout = true; controller.abort(); }, 30_000);
        try {
          const bytes = await readGeneralRtcBody(request, 1024, controller.signal);
          let value: unknown;
          try { value = bytes ? JSON.parse(bytes.toString("utf8")) : null; } catch { throw new ParameterCheckError("invalid_request"); }
          if (!value || typeof value !== "object" || Array.isArray(value)) throw new ParameterCheckError("invalid_request");
          const body = value as Record<string, unknown>;
          if (Object.keys(body).sort().join() !== (body.source === "device_list" ? "consent,serial,source" : "consent,serial") || body.consent !== true || typeof body.serial !== "string"
            || !/^[A-Za-z0-9_-]{1,128}$/.test(body.serial)) throw new ParameterCheckError("invalid_request");
          controller.signal.throwIfAborted();
          let abort!: () => void;
          const cancelled = new Promise<never>((_resolve, reject) => {
            abort = () => reject(new ParameterCheckError(timeout ? "timeout" : "cancelled"));
            controller.signal.addEventListener("abort", abort, { once: true });
            if (controller.signal.aborted) abort();
          });
          try {
            dispatched = true;
            const result = await Promise.race([this.provider.readReportedParameters(body.serial, controller.signal, body.source === "device_list" ? "device_list" : undefined), cancelled]);
            controller.signal.throwIfAborted();
            const summary = validateParameterSummary(result);
            if ((body.source === "device_list") !== (summary.source === "device_list")) throw new ParameterCheckError("invalid_response");
            return json(response, 200, summary);
          } finally { controller.signal.removeEventListener("abort", abort); }
        } catch (error) {
          const stage = controller.signal.aborted ? (timeout ? "timeout" : "cancelled")
            : error instanceof ParameterCheckError && parameterCheckStages.includes(error.stage) ? error.stage : dispatched ? "request" : "invalid_request";
          if (!response.destroyed) return json(response, stage === "invalid_request" ? 400 : 409, { stage });
          return;
        } finally { clearTimeout(timer); response.removeListener("close", close); }
      }
      const preparationState = this.config.experimentalGeneralRtc ? this.provider.generalRtcPrepareStatus?.() : undefined;
      if (["signing-in", "authentication-required", "failed"].includes(preparationState ?? "")) {
        const path = url.pathname;
        const cacheReads = new Set(["/", "/health", "/live", "/diagnostics", "/api/cameras", "/api/stations", "/api/sensors",
          "/api/locks", "/api/camera-capabilities", "/api/device-capabilities", "/api/events", "/api/diagnostics/push",
          "/api/diagnostics/event-delivery", "/api/diagnostics/inventory", "/api/diagnostics/catalogue-evidence",
          "/api/diagnostics/summary", "/api/diagnostics/bundle", "/api/diagnostics/bundle/targets", "/api/diagnostics/event-images"]);
        const prepare = /^\/api\/cameras\/[^/]+\/general-rtc-prepare$/.test(path);
        const allowed = request.method === "GET" && (cacheReads.has(path) || /^\/api\/cameras\/[^/]+$/.test(path) || /^\/api\/cameras\/[^/]+\/(snapshot|event-image)$/.test(path) || prepare)
          || request.method === "POST" && (["/", "/auth/captcha", "/auth/verification"].includes(path) || prepare);
        if (!allowed) {
          response.setHeader("cache-control", "no-store");
          return json(response, 409, { stage: "preparing" });
        }
      }
      if (url.pathname === "/lock-check" || url.pathname.startsWith("/lock-check/")) return await this.#lockCheck(request, response, url);
      if (url.pathname === "/diagnostics" && request.method === "GET") {
        return html(response, 200, diagnosticsPage(supervisorIngress));
      }
      if (["/api/diagnostics/raw-history/files", "/api/diagnostics/raw-history/export"].includes(url.pathname)) {
        response.setHeader("cache-control", "no-store");
        if (!this.config.apiToken || !isBearerAuthorized(request.headers.authorization, this.config.apiToken)) {
          return json(response, 401, { error: "Unauthorized" });
        }
        if (url.pathname.endsWith("/files") && request.method === "GET") {
          return json(response, 200, { files: await rawHistoryFiles() });
        }
        if (url.pathname.endsWith("/export") && request.method === "POST") {
          const body = await readJson(request);
          if (body.consentPrivateRaw !== true || typeof body.file !== "string"
            || Object.keys(body).some(key => !["consentPrivateRaw", "file"].includes(key))
            || body.file !== "key" && !/^\d+-[a-f0-9-]+\.raw$/.test(body.file)) {
            return json(response, 400, { error: "A journal file and explicit private-raw consent are required" });
          }
          if (this.#rawHistoryExports >= 2) return json(response, 429, { error: "Private exports busy" });
          this.#rawHistoryExports++;
          let bytes: Buffer | undefined;
          let released = false;
          const release = (): void => {
            if (released) return;
            released = true; clearTimeout(deadline); this.#rawHistoryExports--;
            if (body.file === "key") bytes?.fill(0);
          };
          const deadline = setTimeout(() => { response.destroy(); release(); }, 30_000);
          response.once("finish", release); response.once("close", release);
          try { bytes = await rawHistoryPrivateFile(body.file); }
          catch { release(); return json(response, 404, { error: "Private file unavailable or evicted" }); }
          if (!bytes) { release(); return json(response, 404, { error: "Private recording unavailable" }); }
          if (response.destroyed) { if (body.file === "key") bytes.fill(0); release(); return; }
          response.writeHead(200, { "Content-Type": "application/octet-stream", "Content-Length": bytes.length });
          response.end(bytes);
          return;
        }
        return json(response, 405, { error: "Method not allowed" });
      }
      if (url.pathname === "/api/diagnostics/raw-history" && request.method === "GET") {
        response.setHeader("cache-control", "no-store");
        if (!this.config.apiToken || !isBearerAuthorized(request.headers.authorization, this.config.apiToken)) {
          return json(response, 401, { error: "Unauthorized" });
        }
        return json(response, 200, rawHistoryStatus());
      }
      if (url.pathname.startsWith("/api/diagnostics/bundle") || url.pathname === "/api/diagnostics/summary") {
        response.setHeader("cache-control", "no-store");
        const guidedRead = guidedIngress && (
          request.method === "GET" && url.pathname === "/api/diagnostics/bundle/targets"
          || request.method === "POST" && url.pathname === "/api/diagnostics/bundle/device-decisions"
        );
        if (!this.config.apiToken || !guidedRead && !isBearerAuthorized(request.headers.authorization, this.config.apiToken)) {
          return json(response, 401, { error: "Unauthorized" });
        }
        return await this.#diagnosticBundle(request, response, url.pathname);
      }
      response.once("finish", () => {
        const parts = url.pathname.split("/").filter(Boolean);
        if (parts[0] !== "api" || parts[1] === "diagnostics") return;
        const serial = parts[1] === "cameras" || parts[1] === "stations" || parts[1] === "sensors" ? parts[2] : undefined;

        // Never retain URLs, opaque recording IDs, body values or error text.
        const operation = parts[1] === "cameras" ? "camera-request" : parts[1] === "stations" ? "station-request" : "gateway-request";
        this.#bundle?.record(operation, serial, response.statusCode);
      });
      const capturePath = url.pathname === "/api/diagnostics/event-images" || url.pathname === "/api/diagnostics/event-images/export";
      if (capturePath) {
        response.setHeader("cache-control", "no-store");
        if (!this.config.apiToken || !isBearerAuthorized(request.headers.authorization, this.config.apiToken)) {
          return json(response, 401, { error: "Unauthorized" });
        }
        if (!this.config.captureFailedEventImages || !this.eventImageCapture) return json(response, 404, { error: "Not found" });
        if (url.pathname.endsWith("/export")) {
          if (request.method !== "POST") {
            response.setHeader("allow", "POST");
            return json(response, 405, { error: "Method not allowed" });
          }
          try { await readBody(request); } catch {
            return json(response, 413, { error: "Request body too large" });
          }
          const archive = this.eventImageCapture.archive();
          if (!archive) {
            const status = this.eventImageCapture.status();
            return json(response, status.state === "active" ? 409 : 410, { error: status.state === "active" ? "No failed image samples captured" : "Capture session ended" });
          }
          const body = JSON.stringify(archive);
          response.setHeader("content-disposition", 'attachment; filename="eufy-event-image-evidence.json"');
          response.writeHead(200, { "content-type": "application/json", "content-length": Buffer.byteLength(body) });
          response.end(body);
          return;
        }
        if (request.method === "DELETE") this.eventImageCapture.close();
        else if (request.method !== "GET") {
          response.setHeader("allow", "GET, DELETE");
          return json(response, 405, { error: "Method not allowed" });
        }
        return json(response, 200, this.eventImageCapture.status());
      }
      const segments = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
      const guidedPreview = guidedIngress && request.method === "POST"
        && /^\/api\/cameras\/[^/]+\/record\.mp4$/.test(url.pathname);
      const calendarRoute = request.method === "GET" && segments[0] === "api" && segments[1] === "cameras"
        && segments[3] === "cloud-calendar" && segments.length === 4;
      const cloudHistoryRoute = request.method === "GET" && segments[0] === "api" && segments[1] === "cameras"
        && segments[3] === "cloud-history" && segments.length === 4;
      if (calendarRoute || cloudHistoryRoute) response.setHeader("cache-control", "no-store");

      const generalTrial = request.method === "POST" && segments.length === 4 && segments[0] === "api"
        && segments[1] === "cameras" && segments[3] === "general-rtc-trial";
      const generalPreparation = segments.length === 4 && segments[0] === "api" && segments[1] === "cameras"
        && segments[3] === "general-rtc-prepare";
      if (generalTrial || generalPreparation) response.setHeader("Cache-Control", "no-store");
      if (segments[0] === "api" && this.config.apiToken) {
        const layoutAuthorized = request.method === "GET" && segments[1] === "stations"
          && segments[3] === "live-layout-native.annexb" && segments.length === 4
          && url.searchParams.getAll(STREAM_TOKEN_QUERY).length === 1
          && validateNativeStreamToken(layoutTokenSubject(segments[2]!, url.searchParams), url.searchParams.get(STREAM_TOKEN_QUERY), this.config.apiToken);

        const multiViewAuthorized = request.method === "GET" && segments[1] === "stations"
          && (segments[3] === "live-multiview-native.annexb" || segments[3] === "live-multiview-doorbell-native.annexb") && segments.length === 4
          && url.searchParams.getAll(STREAM_TOKEN_QUERY).length === 1
          && validateNativeStreamToken(segments[2]!, url.searchParams.get(STREAM_TOKEN_QUERY), this.config.apiToken);
        const streamAuthorized = multiViewAuthorized || layoutAuthorized ||
          request.method === "GET" &&
          segments[1] === "cameras" &&
          (segments[3] === "live.h264" || segments[3] === "live.ts" || segments[3] === "live-main.h264" || segments[3] === "live-fixed.h264" || segments[3] === "live-movable.h264" || segments[3] === "live-native.annexb" || segments[3] === "live-native.ts"
            || segments[3] === "live-fixed-native.annexb" || segments[3] === "live-movable-native.annexb") &&
          segments.length === 4 &&
          (segments[3] === "live-native.annexb" || segments[3] === "live-native.ts" || segments[3] === "live-fixed-native.annexb" || segments[3] === "live-movable-native.annexb"
            ? url.searchParams.getAll(STREAM_TOKEN_QUERY).length === 1
              && validateNativeStreamToken(segments[2]!, url.searchParams.get(STREAM_TOKEN_QUERY), this.config.apiToken)
            : validateStreamToken(segments[2]!, url.searchParams.get(STREAM_TOKEN_QUERY), this.config.apiToken));
        if (!guidedPreview && !streamAuthorized && !isBearerAuthorized(request.headers.authorization, this.config.apiToken)) {
          return json(response, 401, generalTrial || generalPreparation ? { stage: "admission" } : { error: "Unauthorized" });
        }
      }

      if (generalPreparation) {
        if (!this.config.apiToken || !isBearerAuthorized(request.headers.authorization, this.config.apiToken)) return json(response, 401, { stage: "admission" });
        if (!this.config.experimentalGeneralRtc || !this.provider.prepareGeneralRtc || !this.provider.generalRtcPrepareStatus) return json(response, 409, { stage: "admission" });
        const serial = segments[2]!;
        if (!this.state.hasCamera(serial)) return json(response, 404, { stage: "admission" });
        if (request.url?.includes("?")) return json(response, 400, { stage: "admission" });
        if (request.method === "GET") return json(response, 200, { state: this.provider.generalRtcPrepareStatus() });
        if (request.method !== "POST") return json(response, 405, { stage: "admission" });
        if (request.headers["content-type"]?.split(";", 1)[0]?.trim().toLowerCase() !== "application/json") return json(response, 415, { stage: "admission" });
        try {
          const body = await readGeneralRtcBody(request, 256);
          if (body === null) return json(response, 413, { stage: "admission" });

          // The single literal key grammar rejects duplicate and escaped aliases before JSON parsing.
          if (!/^[\x20\t\r\n]*\{[\x20\t\r\n]*"consent"[\x20\t\r\n]*:[\x20\t\r\n]*true[\x20\t\r\n]*\}[\x20\t\r\n]*$/.test(body.toString("utf8"))) return json(response, 400, { stage: "admission" });
        } catch { return json(response, 400, { stage: "admission" }); }
        const joining = ["signing-in", "authentication-required"].includes(this.provider.generalRtcPrepareStatus());
        if (!joining && (this.#recordingIndexJobs.size || this.#cloudCalendarJobs.size || this.#nvrTrialJobs.size
          || this.#speakerJobs.size || this.#recordingJobs.size || this.#bundle?.status().state === "active"
          || this.state.listCameras().some(camera => this.streams.hasActiveSession(camera.serial)))) return json(response, 409, { stage: "busy" });
        const state = this.provider.prepareGeneralRtc(serial);
        return json(response, state === "ready" ? 200 : 202, { state });
      }
      if (generalTrial) {
        try {
          if (!this.config.experimentalGeneralRtc || !this.config.apiToken || !this.provider.reserveGeneralRtcTrial) return json(response, 409, { stage: "admission" });
          const serial = segments[2]!;
          if (!this.state.hasCamera(serial)) return json(response, 404, { stage: "admission" });
          if (request.url?.includes("?")) return json(response, 400, { stage: "admission" });
          if (request.headers["content-type"]?.split(";", 1)[0]?.trim().toLowerCase() !== "application/json") return json(response, 415, { stage: "admission" });
          let submission;
          try {
            const bytes = await readGeneralRtcBody(request);
            if (bytes === null) return json(response, 413, { stage: "admission" });
            submission = generalRtcSubmission(bytes);
          } catch { return json(response, 400, { stage: "admission" }); }
          if (this.#nvrTrialJobs.size || this.#recordingIndexJobs.size || this.streams.hasActiveSession(serial)) return json(response, 409, { stage: "busy" });
          const controller = new AbortController(); this.#nvrTrialJobs.add(controller);
          const deadline = setTimeout(() => controller.abort(new GeneralRtcError("deadline")), 170_000);
          const abort = (): void => { if (!response.writableEnded) controller.abort(new GeneralRtcError("cancelled")); };
          response.once("close", abort); request.once("aborted", abort);
          let lease: GeneralRtcTrialLease | undefined;
          try {
            lease = this.provider.reserveGeneralRtcTrial(serial, controller.signal);
            const clip = await this.generalRtcRecorder(lease, submission.pin, controller.signal);
            if (controller.signal.aborted) throw controller.signal.reason;
            if (clip.length > 32 * 1024 * 1024) throw new GeneralRtcError("video", "media");
            response.writeHead(200, { "Content-Type": "video/mp4", "Content-Length": clip.length, "Cache-Control": "no-store" });
            response.end(clip);
            logger.info("general_rtc_trial_completed", "completed");
          } catch (error) {
            const failure = controller.signal.aborted && controller.signal.reason instanceof GeneralRtcError ? controller.signal.reason
              : error instanceof GeneralRtcError ? error : new GeneralRtcError("video", "media");
            logger.warn("general_rtc_trial_failed", generalRtcFailureDiagnostic(failure));
            if (!response.destroyed) json(response, 409, { stage: failure.stage });
          } finally {
            submission = undefined;
            controller.abort(); clearTimeout(deadline);
            try { await lease?.release(); } catch { logger.warn("general_rtc_trial_failed", "stage=cancelled reason=unspecified"); }
            finally { response.removeListener("close", abort); request.removeListener("aborted", abort); this.#nvrTrialJobs.delete(controller); }
          }
          return;
        } catch {
          if (!response.destroyed) json(response, 409, { stage: "admission" });
          return;
        }
      }
      if (request.method === "GET" && url.pathname === "/live") {
        return json(response, 200, { status: "ok" });
      }
      if (request.method === "GET" && url.pathname === "/") return this.#authenticationPage(response);
      if (request.method === "POST" && url.pathname === "/") {
        const body = await readBody(request);
        const values = new URLSearchParams(body);
        if (values.has("answer")) return await this.#submitCaptchaValues(values, response);
        if (values.has("code")) return await this.#submitVerificationValues(values, response);
        if (values.has("resend")) {
          if (values.get("resend") !== "1" || !equalSecret(values.get("resend_version") ?? "", this.#verificationResendFormToken)) {
            return this.#authenticationPage(response, "Open the current sign-in page before requesting a new code.");
          }
          return await this.#requestVerificationCode(response);
        }
        return this.#authenticationPage(response, "The submitted authentication response was incomplete.");
      }
      if (request.method === "POST" && url.pathname === "/auth/captcha") {
        return await this.#submitCaptcha(request, response);
      }
      if (request.method === "POST" && url.pathname === "/auth/verification") {
        return await this.#submitVerification(request, response);
      }
      if (request.method === "GET" && url.pathname === "/health") {
        const connection = this.state.getConnection();
        return json(response, connection.state === "connected" ? 200 : 503, {
          status: connection.state === "connected" ? "ok" : "degraded",
          connection,
          cameraCount: this.state.listCameras().length,
          sensorCount: this.state.listSensors().length,
        });
      }
      if (request.method === "GET" && url.pathname === "/api/cameras") {
        return json(response, 200, { cameras: this.state.listCameras(), liveViewHandoverSupported: true, hlsViewIdleSupported: true, plannedHlsHandoverSupported: Boolean(this.config.apiToken) });
      }
      if (request.method === "GET" && url.pathname === "/api/locks") {
        return json(response, 200, { locks: this.#visibleLocks() });
      }
      if (request.method === "POST" && segments[0] === "api" && segments[1] === "locks"
        && segments.length === 4 && (segments[3] === "refresh" || segments[3] === "state" || segments[3] === "settings")) {
        response.setHeader("cache-control", "no-store");
        const target = this.state.listLocks().find(lock => lock.serial === segments[2]);
        const standalone = segments[3] === "state" && target?.controlSupported === true
          && this.config.experimentalModelControls && this.config.experimentalLockControl === true;
        if (!this.config.apiToken || !this.config.experimentalE30Locks && !standalone) return json(response, 409, { error: "Experimental E30 locks are disabled", code: "disabled" });
        if (!target) return json(response, 404, { error: "Lock not found" });
        if (target.readOnly === true && !standalone) return json(response, 409, { error: "This lock profile is read-only", code: "read_only" });
        if (request.headers["content-type"]?.split(";", 1)[0]?.trim() !== "application/json") return json(response, 415, { error: "Lock operations require application/json" });
        const body = await readJson(request);
        const writing = segments[3] === "state";
        const settings = segments[3] === "settings";
        if (settings ? !isE30LockSettingChange(body) : writing ? Object.keys(body).length !== 1 || typeof body.locked !== "boolean" : Object.keys(body).length !== 0) throw new SyntaxError("Invalid lock request");
        const controller = new AbortController();
        let dispatched = false;
        const abort = (): void => { if (!dispatched) controller.abort(); };
        request.once("aborted", abort); response.once("close", abort);
        try {
          const lock = settings && isE30LockSettingChange(body)
            ? await this.provider.setLockSetting?.(segments[2]!, body, controller.signal, () => { dispatched = true; })
            : writing
            ? await this.provider.setLockState?.(segments[2]!, body.locked as boolean, controller.signal, () => { dispatched = true; })
            : await this.provider.refreshLock?.(segments[2]!, controller.signal);
          if (!lock) throw new E30LockError("unavailable");
          if (!response.destroyed) json(response, 200, { lock });
        } catch (error) {
          const failure = error instanceof E30LockError ? error : new E30LockError(dispatched ? "outcome_unknown" : "unavailable");
          if (!response.destroyed) json(response, failure.code === "rate_limited" ? 429 : failure.code === "unavailable" ? 503 : 409,
            { error: failure.message, code: failure.code });
        } finally {
          request.removeListener("aborted", abort); response.removeListener("close", abort);
        }
        return;
      }
      if (request.method === "GET" && url.pathname === "/api/stations") {
        return json(response, 200, { stations: this.state.listStations() });
      }
      if (request.method === "GET" && url.pathname === "/api/sensors") {
        return json(response, 200, { sensors: this.state.listSensors() });
      }
      if (request.method === "GET" && url.pathname === "/api/diagnostics/push") {
        return json(response, 200, { events: this.state.listPushDiagnostics() });
      }
      if (request.method === "GET" && url.pathname === "/api/diagnostics/event-delivery") {
        return json(response, 200, this.state.eventDeliveryDiagnostic());
      }
      if (request.method === "GET" && url.pathname === "/api/diagnostics/inventory") {
        return json(response, 200, { devices: this.state.listInventoryDiagnostics() });
      }
      if (request.method === "GET" && url.pathname === "/api/diagnostics/catalogue-evidence") {
        return json(response, 200, this.state.catalogueEvidence());
      }
      if (request.method === "GET" && url.pathname === "/api/camera-capabilities") {
        return json(response, 200, { devices: this.state.listCameraCapabilities() });
      }
      if (request.method === "GET" && url.pathname === "/api/device-capabilities") {
        return json(response, 200, { devices: this.state.listDeviceCapabilities() });
      }
      if (request.method === "POST" && segments.length === 5 && segments[0] === "api"
        && segments[1] === "cameras" && segments[3] === "diagnostics" && segments[4] === "event-names") {
        if (url.search) throw new SyntaxError("Invalid history check request");
        response.setHeader("cache-control", "no-store");
        if (!this.config.apiToken || !this.provider.diagnoseEventNames) return json(response, 409, { error: "Event name history check unavailable", code: "unavailable" });
        if (!this.state.hasCamera(segments[2]!)) return json(response, 404, { error: "Camera not found" });
        if (request.headers["content-type"]?.split(";", 1)[0]?.trim() !== "application/json") return json(response, 415, { error: "History check requires application/json" });
        const body = await readJson(request);
        if (Object.keys(body).some(key => key !== "date" && key !== "startId") || typeof body.date !== "string"
          || body.startId !== undefined && typeof body.startId !== "string") throw new SyntaxError("Invalid history check request");
        try { nextEventHistoryDate(body.date); eventHistoryCursor(body.startId ?? "0"); }
        catch { throw new SyntaxError("Invalid history check request"); }
        const controller = new AbortController(), abort = (): void => controller.abort();
        const timeout = setTimeout(abort, 60_000);
        request.once("aborted", abort); response.once("close", abort);
        try {
          const result = await this.provider.diagnoseEventNames(segments[2]!, body.date, (body.startId as string | undefined) ?? "0", controller.signal);
          if (!response.destroyed) json(response, 200, projectEventNameHistorySummary(result));
        } catch (error) {
          const failure = error instanceof EventNameHistoryError ? error : new EventNameHistoryError(controller.signal.aborted ? "cancelled" : "unavailable");
          if (!response.destroyed) json(response, failure.code === "invalid_request" ? 400 : failure.code === "timeout" ? 504
            : failure.code === "invalid_response" ? 502 : 409, { error: failure.message, code: failure.code, stage: failure.stage });
        } finally {
          clearTimeout(timeout); request.removeListener("aborted", abort); response.removeListener("close", abort);
        }
        return;
      }
      if (request.method === "POST" && segments.length === 5 && segments[0] === "api"
        && segments[1] === "cameras" && segments[3] === "diagnostics" && segments[4] === "event-picture") {
        if (url.search) throw new SyntaxError("Invalid history check request");
        response.setHeader("cache-control", "no-store");
        if (!this.config.apiToken || !this.provider.diagnoseEventPicture) return json(response, 409, { error: "Recording picture check unavailable", code: "unavailable" });
        if (!this.state.hasCamera(segments[2]!)) return json(response, 404, { error: "Camera not found" });
        if (request.headers["content-type"]?.split(";", 1)[0]?.trim() !== "application/json") return json(response, 415, { error: "History check requires application/json" });
        const body = await readJson(request);
        if (Object.keys(body).some(key => key !== "date" && key !== "startId" && key !== "recordId" && key !== "recordingPath") || typeof body.date !== "string"
          || body.startId !== undefined && typeof body.startId !== "string"
          || body.recordId !== undefined && typeof body.recordId !== "string"
          || body.recordingPath !== undefined && (typeof body.recordingPath !== "string" || body.recordId === undefined || recordingPathDate(body.recordingPath) !== body.date)) throw new SyntaxError("Invalid history check request");
        try { nextEventHistoryDate(body.date); eventHistoryCursor(body.startId ?? "0"); if (body.recordId !== undefined) eventHistoryId(body.recordId); }
        catch { throw new SyntaxError("Invalid history check request"); }
        const controller = new AbortController(), abort = (): void => controller.abort();
        const timeout = setTimeout(abort, 60_000);
        request.once("aborted", abort); response.once("close", abort);
        try {
          const result = await this.provider.diagnoseEventPicture(segments[2]!, body.date, (body.startId as string | undefined) ?? "0", body.recordId as string | undefined, controller.signal, body.recordingPath as string | undefined);
          if (!response.destroyed) json(response, 200, projectEventPictureSummary(result));
        } catch (error) {
          const failure = error instanceof EventNameHistoryError ? error : new EventNameHistoryError(controller.signal.aborted ? "cancelled" : "unavailable");
          if (!response.destroyed) json(response, failure.code === "invalid_request" ? 400 : failure.code === "timeout" ? 504
            : failure.code === "invalid_response" ? 502 : 409, { error: "Recording picture check failed", code: failure.code });
        } finally {
          clearTimeout(timeout); request.removeListener("aborted", abort); response.removeListener("close", abort);
        }
        return;
      }
      if (segments[0] === "api" && segments[1] === "cameras" && segments[3] === "live-talkback") {
        const serial = segments[2]!;
        if (request.method === "POST" && segments.length === 4) {
          if (!this.#liveTalkbackAdmitted(serial)) return json(response, 409, { error: "Live talkback unavailable" });
          if (this.#speakerJobs.has(serial) || this.#liveRtc.has(serial)) return json(response, 409, { error: "Camera speaker is busy" });
          let body: Record<string, unknown>;
          try { body = await readJson(request, 96 * 1024); }
          catch { throw new SyntaxError("Invalid live offer"); }
          if (Object.keys(body).length !== 1 || typeof body.sdp !== "string") throw new SyntaxError("Invalid live offer");
          let owner: { sessionId: string; sdp: string } | undefined;
          const disconnected = (): void => {
            if (owner && !response.writableEnded) void this.#liveRtc.close(serial, owner.sessionId).catch(() => undefined);
          };
          response.once("close", disconnected);
          try {
            owner = await this.#liveRtc.offer(serial, body.sdp);
            if (response.destroyed) { await this.#liveRtc.close(serial, owner.sessionId); return; }
            return json(response, 200, owner);
          } catch (error) {
            const stage = error instanceof C31LiveRtcError ? error.code : "negotiation";
            const detail = error instanceof C31LiveRtcError ? error.detail : undefined;
            const model = this.#liveTalkbackLogModel(serial);
            logger.warn(model === "T8210" ? "hb2_live_talkback_failed" : "c31_live_talkback_failed",
              `model=${model} stage=${stage} detail=${detail ?? "none"}`
              + (stage === "offer" ? ` ${c31LiveRtcOfferDiagnostic(body.sdp as string)}` : ""));
            return json(response, 409, { error: "Live talkback unavailable", code: stage });
          }
          finally { response.off("close", disconnected); }
        }
        const id = segments[4];
        if (segments.length !== 5 || typeof id !== "string" || !/^[a-f0-9]{32}$/.test(id)) throw new SyntaxError("Invalid live session");
        try {
          if (request.method === "DELETE") await this.#liveRtc.close(serial, id);
          else if (request.method === "PATCH") {
            const body = await readJson(request);
            if (Object.keys(body).length !== 1 || !("candidate" in body)) throw new SyntaxError("Invalid live candidate");
            const candidate = body.candidate;
            if (candidate !== null) {
              if (typeof candidate !== "object" || candidate === null || Array.isArray(candidate)) throw new SyntaxError("Invalid live candidate");
              const fields = candidate as Record<string, unknown>;
              if (typeof fields.candidate !== "string" || fields.candidate.length > 2048
                || Object.keys(fields).some(key => !["candidate", "sdpMid", "sdpMLineIndex", "usernameFragment"].includes(key))
                || fields.sdpMid !== undefined && fields.sdpMid !== null && (typeof fields.sdpMid !== "string" || fields.sdpMid.length > 16)
                || fields.sdpMLineIndex !== undefined && fields.sdpMLineIndex !== null
                  && (!Number.isInteger(fields.sdpMLineIndex) || (fields.sdpMLineIndex as number) < 0 || (fields.sdpMLineIndex as number) > 1)) {
                throw new SyntaxError("Invalid live candidate");
              }
            }
            await this.#liveRtc.candidate(serial, id, candidate as import("werift").RTCIceCandidateInit | null);
          } else return json(response, 405, { error: "Method not allowed" });
          return json(response, 200, { ok: true });
        } catch (error) {
          if (error instanceof SyntaxError) throw error;
          return json(response, 409, { error: "Live talkback session unavailable" });
        }
      }
      if (request.method === "POST" && segments.length === 4 && segments[0] === "api"
        && segments[1] === "cameras" && segments[3] === "speaker-audio") {
        const serial = segments[2]!;
        if (!this.state.hasCamera(serial)) return json(response, 404, { error: "Camera not found" });
        if (!this.state.getCamera(serial).talkbackSupported || !this.provider.playCameraAudio) return json(response, 409, { error: "Speaker playback unavailable" });
        if (this.#speakerJobs.has(serial) || this.#liveRtc.has(serial)) return json(response, 409, { error: "Camera speaker is busy" });
        if (request.headers["content-type"]?.split(";", 1)[0] !== "audio/aac") throw new SyntaxError("Speaker audio requires audio/aac");
        const controller = new AbortController();
        this.#speakerJobs.set(serial, controller);
        const cancel = (): void => { if (!response.writableEnded) controller.abort(); };
        response.once("close", cancel);
        const cancelUpload = (): void => { request.destroy(); };
        controller.signal.addEventListener("abort", cancelUpload, { once: true });
        const uploadTimeout = setTimeout(() => controller.abort(), 30_000);
        try {
          const chunks: Buffer[] = [];
          let length = 0;
          for await (const chunk of request) {
            const bytes = Buffer.from(chunk);
            length += bytes.length;
            if (length > 320_000) throw new SyntaxError("Speaker audio exceeds its size limit");
            chunks.push(bytes);
          }
          clearTimeout(uploadTimeout);
          controller.signal.removeEventListener("abort", cancelUpload);
          const audio = Buffer.concat(chunks);
          c31TalkbackFrames(audio);
          await this.streams.withLiveSource(serial, async () => {
            await this.provider.playCameraAudio!(serial, audio, controller.signal);
          });
          return json(response, 200, { ok: true });
        } finally {
          clearTimeout(uploadTimeout);
          controller.signal.removeEventListener("abort", cancelUpload);
          response.off("close", cancel);
          controller.abort();
          this.#speakerJobs.delete(serial);
        }
      }
      if (segments[0] === "api" && segments[1] === "cameras" && segments[3] === "recordings") {
        return await this.#storedRecordings(request, response, segments, url);
      }
      if (request.method === "POST" && segments[0] === "api" && segments[1] === "cameras"
        && segments[3] === "cloud-recording-trial" && segments.length === 4) {
        response.setHeader("cache-control", "no-store");
        if (!this.config.apiToken || !this.config.experimentalCloudRecordings || !this.provider.cloudRecordingTrial) {
          return json(response, 409, { error: "Experimental cloud recording tests are disabled" });
        }
        if (!this.state.hasCamera(segments[2]!)) return json(response, 404, { error: "Camera not found" });
        if ((request.headers["content-type"] ?? "").split(";")[0]!.trim().toLowerCase() !== "application/json") {
          return json(response, 400, { error: "JSON private-media consent is required" });
        }
        const body = await readJson(request);
        if (body.consentPrivateMedia !== true || typeof body.recordId !== "string" || !body.recordId.length || body.recordId.length > 128
          || Object.keys(body).some(key => !["consentPrivateMedia", "recordId", "startTime", "endTime", "timezoneOffset"].includes(key))) {
          return json(response, 400, { error: "A selected recording and explicit private-media consent are required" });
        }
        const query = { startTime: body.startTime as number, endTime: body.endTime as number,
          timezoneOffset: body.timezoneOffset as number, count: 1000 };
        validateCloudHistoryQuery(query);
        if (this.#nvrTrialJobs.size) return json(response, 409, { error: "A private media test is already running" });
        const controller = new AbortController(); this.#nvrTrialJobs.add(controller);
        const deadline = setTimeout(() => controller.abort(), 95_000);
        const abort = (): void => { controller.abort(); };
        response.once("close", abort); request.once("aborted", abort);
        try {
          const clip = await this.provider.cloudRecordingTrial(segments[2]!, body.recordId, query, controller.signal);
          if (controller.signal.aborted) { clip.fill(0); throw new CloudRecordingError("cancelled"); }
          response.writeHead(200, { "Content-Type": "video/mp4", "Content-Length": clip.length, "Cache-Control": "no-store" });
          response.end(clip);
        } catch (error) {
          const failure = error instanceof CloudRecordingError ? error : new CloudRecordingError(controller.signal.aborted ? "cancelled" : "video");
          logger.warn("cloud_recording_trial_failed", `stage=${failure.stage}`);
          if (!response.destroyed) json(response, 409, { error: failure.message, stage: failure.stage });
        } finally {
          controller.abort(); clearTimeout(deadline);
          response.removeListener("close", abort); request.removeListener("aborted", abort); this.#nvrTrialJobs.delete(controller);
        }
        return;
      }
      if (calendarRoute) {
        if (!this.provider.cloudCalendar) return json(response, 501, { error: "Cloud calendar unavailable" });
        if (!this.config.apiToken || !this.config.experimentalCloudRecordings) return json(response, 409, { error: "Cloud calendar unavailable" });
        if (!this.state.hasCamera(segments[2]!)) return json(response, 404, { error: "Camera not found" });
        let query: CloudCalendarQuery;
        try {
          const month = url.searchParams.get("month"), offset = url.searchParams.get("offset") ?? "0";
          if (url.searchParams.getAll("month").length !== 1 || url.searchParams.getAll("offset").length > 1
            || [...url.searchParams.keys()].some(key => key !== "month" && key !== "offset")
            || month === null || !/^(0|-?[1-9]\d{0,4})$/.test(offset)) throw new SyntaxError();
          query = { month, timezoneOffset: Number(offset) };
          validateCloudCalendarQuery(query);
        } catch { return json(response, 400, { error: "Invalid cloud calendar query" }); }
        if (this.#cloudCalendarJobs.size >= 2) return json(response, 502, { error: "Cloud calendar unavailable", stage: "admission" });
        const controller = new AbortController(); this.#cloudCalendarJobs.add(controller);
        let timedOut = false;
        const deadline = setTimeout(() => { timedOut = true; controller.abort(); }, Math.min(30_000, Math.max(1, this.cloudCalendarDeadlineMilliseconds)));
        const abort = (): void => { if (!response.writableEnded) controller.abort(); };
        response.once("close", abort);
        let rejectAbort: () => void = () => undefined;
        const cancelled = new Promise<never>((_resolve, reject) => {
          rejectAbort = () => reject(new CloudCalendarError(timedOut ? "request" : "cancelled"));
          controller.signal.addEventListener("abort", rejectAbort, { once: true });
        });
        try {
          const result = await Promise.race([this.provider.cloudCalendar(segments[2]!, query, controller.signal), cancelled]);
          if (!response.destroyed) json(response, 200, { month: result.month, days: result.days });
        } catch (error) {
          const stage = error instanceof CloudCalendarError ? error.stage : "request";
          logger.warn("cloud_calendar_failed", `stage=${stage}`);
          if (!response.destroyed) json(response, 502, { error: "Cloud calendar unavailable", stage });
        } finally {
          clearTimeout(deadline); response.removeListener("close", abort);
          controller.signal.removeEventListener("abort", rejectAbort); this.#cloudCalendarJobs.delete(controller);
        }
        return;
      }
      if (cloudHistoryRoute) {
        if (!this.config.apiToken) return json(response, 409, { error: "Cloud history requires a gateway API token" });
        if (!this.provider.cloudHistory) return json(response, 501, { error: "Cloud history is unavailable" });
        const start = url.searchParams.get("start");
        const end = url.searchParams.get("end");
        if (start === null || end === null) return json(response, 400, { error: "Cloud history requires start and end" });
        const query = {
          startTime: Number(start), endTime: Number(end),
          timezoneOffset: Number(url.searchParams.get("timezone_offset") ?? 0),
          cursor: Number(url.searchParams.get("cursor") ?? 0), count: Number(url.searchParams.get("count") ?? 100),
        };
        validateCloudHistoryQuery(query);
        const records = await this.provider.cloudHistory(segments[2]!, query);
        return json(response, 200, { records, mediaPlaybackAvailable: false });
      }
      if (request.method === "GET" && segments[0] === "api" && segments[1] === "cameras" && segments.length === 3) {
        return this.#cameraJson(segments[2]!, response);
      }
      if (
        request.method === "POST" &&
        segments[0] === "api" && segments[1] === "cameras" && segments[3] === "enabled" && segments.length === 4
      ) {
        return await this.#cameraEnabled(request, segments[2]!, response);
      }
      if (
        request.method === "POST" &&
        segments[0] === "api" && segments[1] === "cameras" && segments[3] === "motion-detection" && segments.length === 4
      ) {
        return await this.#cameraMotionDetection(request, segments[2]!, response);
      }
      if (request.method === "POST" && segments[0] === "api" && segments[1] === "locks"
        && segments[3] === "status-trial" && segments.length === 4) {
        return await this.#lockStatusTrial(request, response, url, segments[2]!);
      }
      if (request.method === "POST" && segments[0] === "api" && segments[1] === "sensors"
        && segments[3] === "local-motion-trial" && segments.length === 4) {
        response.setHeader("cache-control", "no-store");
        if (!this.config.apiToken || !this.config.experimentalModelControls || !this.provider.readLocalMotionTrial) return json(response, 409, { stage: "admission" });
        if (!this.state.hasSensor(segments[2]!)) return json(response, 404, { stage: "admission" });
        if (url.search || (request.headers["content-type"] ?? "").split(";")[0]!.trim().toLowerCase() !== "application/json") return json(response, 400, { stage: "admission" });
        let body: Record<string, unknown>;
        try { body = await readJson(request); } catch { return json(response, 400, { stage: "admission" }); }
        if (Object.keys(body).length !== 1 || body.consent !== true) return json(response, 400, { stage: "admission" });
        if (this.#recordingIndexJobs.size || this.#nvrTrialJobs.size) return json(response, 409, { stage: "busy" });
        const controller = new AbortController(); this.#recordingIndexJobs.add(controller);
        const deadline = setTimeout(() => controller.abort(), 95_000);
        const abort = (): void => { if (!response.writableEnded) controller.abort(); };
        response.once("close", abort); request.once("aborted", abort);
        try {
          const result = await this.provider.readLocalMotionTrial(segments[2]!, controller.signal);
          if (controller.signal.aborted) throw new LocalMotionError("cancelled");
          json(response, 200, { outcome: result.outcome, candidates: result.candidates });
        } catch (error) {
          const failure = error instanceof LocalMotionError ? error : new LocalMotionError(controller.signal.aborted ? "cancelled" : "session");
          logger.warn("local_motion_trial_failed", `stage=${failure.stage}`);
          if (!response.destroyed) json(response, 409, { stage: failure.stage });
        } finally {
          controller.abort(); clearTimeout(deadline); response.removeListener("close", abort);
          request.removeListener("aborted", abort); this.#recordingIndexJobs.delete(controller);
        }
        return;
      }
      if (request.method === "POST" && segments[0] === "api" && segments[1] === "cameras"
        && segments[3] === "continuous-recording-trial" && segments.length === 4) {
        response.setHeader("cache-control", "no-store");
        if (!this.config.apiToken || !this.config.experimentalModelControls || !this.provider.readC31ContinuousTrial) return json(response, 409, { stage: "admission" });
        if (!this.state.hasCamera(segments[2]!)) return json(response, 404, { stage: "admission" });
        if ((request.headers["content-type"] ?? "").split(";")[0]!.trim().toLowerCase() !== "application/json") return json(response, 400, { stage: "admission" });
        let begin: number;
        try { begin = parseC31ContinuousRequest(await readJson(request), Math.floor(Date.now() / 1000)).beginTime; }
        catch { return json(response, 400, { stage: "admission" }); }
        if (this.#recordingIndexJobs.size || this.#nvrTrialJobs.size || this.streams.hasActiveSession(segments[2]!)) return json(response, 409, { stage: "busy" });
        const controller = new AbortController(); this.#recordingIndexJobs.add(controller);
        const deadline = setTimeout(() => controller.abort(), 90_000);
        const abort = (): void => { if (!response.writableEnded) controller.abort(); };
        response.once("close", abort); request.once("aborted", abort);
        try {
          const media = await this.provider.readC31ContinuousTrial(segments[2]!, begin, controller.signal);
          if (controller.signal.aborted || response.destroyed) { media.fill(0); return; }
          response.setHeader("content-type", "video/mp4"); response.setHeader("content-length", media.length);
          response.end(media, () => media.fill(0));
        } catch (error) {
          const failure = error instanceof C31IndexError ? error : new C31IndexError(controller.signal.aborted ? "cancelled" : "session");
          logger.warn("continuous_recording_trial_failed", `stage=${failure.stage}`);
          if (!response.destroyed) json(response, 409, { stage: failure.stage });
        } finally {
          controller.abort(); clearTimeout(deadline); response.removeListener("close", abort);
          request.removeListener("aborted", abort); this.#recordingIndexJobs.delete(controller);
        }
        return;
      }
      if (request.method === "POST" && segments[0] === "api" && segments[1] === "cameras"
        && segments[3] === "recording-index-trial" && segments.length === 4) {
        response.setHeader("cache-control", "no-store");
        if (!this.config.apiToken || !this.config.experimentalModelControls || !this.provider.readRecordingIndexTrial) return json(response, 409, { stage: "admission" });
        if (!this.state.hasCamera(segments[2]!)) return json(response, 404, { stage: "admission" });
        if ((request.headers["content-type"] ?? "").split(";")[0]!.trim().toLowerCase() !== "application/json") return json(response, 400, { stage: "admission" });
        const body = await readJson(request);
        let window: C31IndexWindow | undefined;
        try { window = parseC31IndexRequest(body, Math.floor(Date.now() / 1000)); }
        catch { return json(response, 400, { stage: "admission" }); }
        if (this.#recordingIndexJobs.size || this.#nvrTrialJobs.size || this.streams.hasActiveSession(segments[2]!)) return json(response, 409, { stage: "busy" });
        const controller = new AbortController(); this.#recordingIndexJobs.add(controller);
        const deadline = setTimeout(() => controller.abort(), Math.min(45_000, this.nvrTrialDeadlineMilliseconds));
        const abort = (): void => { if (!response.writableEnded) controller.abort(); };
        response.once("close", abort); request.once("aborted", abort);
        try {
          const result = await this.provider.readRecordingIndexTrial(segments[2]!, controller.signal, window);
          if (controller.signal.aborted) throw new C31IndexError("cancelled");
          json(response, 200, { outcome: result.outcome, windowMatches: result.windowMatches,
            ownerMatches: result.ownerMatches, valid: result.valid, invalid: result.invalid, overlapping: result.overlapping });
        } catch (error) {
          const failure = error instanceof C31IndexError ? error : new C31IndexError(controller.signal.aborted ? "cancelled" : "session");
          logger.warn("recording_index_trial_failed", `stage=${failure.stage}`);
          if (!response.destroyed) json(response, 409, { stage: failure.stage });
        } finally {
          controller.abort(); clearTimeout(deadline); response.removeListener("close", abort);
          request.removeListener("aborted", abort); this.#recordingIndexJobs.delete(controller);
        }
        return;
      }
      if (request.method === "POST" && segments[0] === "api" && segments[1] === "cameras"
        && segments[3] === "nvr-power-trial" && segments.length === 4) {
        response.setHeader("cache-control", "no-store");
        if (!this.config.apiToken || !this.config.experimentalNvrControls || !this.config.experimentalNvrLive
          || !this.config.experimentalModelControls || !this.provider.testNvrCameraPower) return json(response, 409, { stage: "admission", manualRestoreRequired: false });
        if (!this.state.hasCamera(segments[2]!)) return json(response, 404, { stage: "admission", manualRestoreRequired: false });
        if (url.search) return json(response, 400, { stage: "admission", manualRestoreRequired: false });
        if ((request.headers["content-type"] ?? "").split(";")[0]!.trim().toLowerCase() !== "application/json") return json(response, 415, { stage: "admission", manualRestoreRequired: false });
        let body: NvrPowerRequest;
        try { body = await readNvrPowerBody(request); } catch { return json(response, 400, { stage: "admission", manualRestoreRequired: false }); }
        if (this.#nvrTrialJobs.size || this.#recordingIndexJobs.size || this.streams.hasActiveSession(segments[2]!)) return json(response, 409, { stage: "busy", manualRestoreRequired: false });
        const controller = new AbortController(); this.#nvrTrialJobs.add(controller);
        const deadline = setTimeout(() => controller.abort(), 45_000);
        const abort = (): void => { if (!response.writableEnded) controller.abort(); };
        response.once("close", abort); request.once("aborted", abort);
        if (request.aborted || response.destroyed) controller.abort();
        try {
          const result = await this.provider.testNvrCameraPower(segments[2]!, body, controller.signal);
          if (!response.destroyed) json(response, 200, { outcome: result.outcome, restored: result.restored, physicalConfirmationRequired: true });
        } catch (error) {
          const failure = error instanceof NvrPowerError ? error : new NvrPowerError("restore", true);
          if (!response.destroyed) json(response, 409, { stage: failure.stage, manualRestoreRequired: failure.manualRestoreRequired });
        } finally {
          clearTimeout(deadline); controller.abort(); response.removeListener("close", abort);
          request.removeListener("aborted", abort); this.#nvrTrialJobs.delete(controller);
        }
        return;
      }
      if (request.method === "POST" && segments[0] === "api" && segments[1] === "cameras"
        && segments[3] === "nvr-guard-trial" && segments.length === 4) {
        response.setHeader("cache-control", "no-store");
        if (!this.config.apiToken || !this.config.experimentalNvrControls || !this.config.experimentalNvrLive
          || !this.config.experimentalModelControls || !this.provider.testNvrGuardMode) {
          return json(response, 409, { stage: "admission", manualRestoreRequired: false });
        }
        if (!this.state.hasCamera(segments[2]!)) return json(response, 404, { stage: "admission", manualRestoreRequired: false });
        if (url.search) return json(response, 400, { stage: "admission", manualRestoreRequired: false });
        if ((request.headers["content-type"] ?? "").split(";")[0]!.trim().toLowerCase() !== "application/json") {
          return json(response, 415, { stage: "admission", manualRestoreRequired: false });
        }
        let body: NvrGuardRequest;
        try { body = await readNvrGuardBody(request); }
        catch { return json(response, 400, { stage: "admission", manualRestoreRequired: false }); }
        if (this.#nvrTrialJobs.size || this.#recordingIndexJobs.size || this.streams.hasActiveSession(segments[2]!)) {
          return json(response, 409, { stage: "busy", manualRestoreRequired: false });
        }
        const controller = new AbortController(); this.#nvrTrialJobs.add(controller);
        const deadline = setTimeout(() => controller.abort(), 185_000);
        const abort = (): void => { if (!response.writableEnded) controller.abort(); };
        response.once("close", abort); request.once("aborted", abort);
        if (request.aborted || response.destroyed) controller.abort();
        try {
          const result = await this.provider.testNvrGuardMode(segments[2]!, body, controller.signal);
          if (!response.destroyed) json(response, 200, { outcome: result.outcome, restored: result.restored,
            scheduleUnchanged: result.scheduleUnchanged, physicalConfirmationRequired: true });
        } catch (error) {
          const failure = error instanceof NvrGuardError ? error : new NvrGuardError("restore", true);
          if (!response.destroyed) json(response, 409, { stage: failure.stage,
            manualRestoreRequired: failure.manualRestoreRequired });
        } finally {
          clearTimeout(deadline); controller.abort(); response.removeListener("close", abort);
          request.removeListener("aborted", abort); this.#nvrTrialJobs.delete(controller);
        }
        return;
      }
      if (request.method === "POST" && segments[0] === "api" && segments[1] === "cameras"
        && segments[3] === "saved-event-history" && segments.length === 4) {
        response.setHeader("cache-control", "no-store");
        if (!this.config.apiToken || !this.config.experimentalNvrLive || !this.provider.readNvrSavedEventHistory) {
          return json(response, 409, { error: "Saved event history requires experimental NVR live and gateway authentication" });
        }
        const serial = segments[2]!;
        if (!this.state.hasCamera(serial)) return json(response, 404, { error: "Camera not found" });
        let paging;
        try { paging = nvrSavedEventPage(url.searchParams); }
        catch { return json(response, 400, { error: "Invalid saved history page" }); }
        if (this.#nvrTrialJobs.size || this.streams.hasActiveSession(serial)) {
          return json(response, 409, { error: "Saved event history is unavailable while video or another NVR request is active" });
        }
        const controller = new AbortController(); this.#nvrTrialJobs.add(controller);
        const deadline = setTimeout(() => controller.abort(), Math.min(60_000, this.nvrTrialDeadlineMilliseconds));
        const abort = (): void => { if (!response.writableEnded) controller.abort(); };
        response.once("close", abort); request.once("aborted", abort);
        try {
          const result = await this.provider.readNvrSavedEventHistory(serial, controller.signal, paging);
          controller.signal.throwIfAborted();
          json(response, 200, result);
        } catch (error) {
          const stage = error instanceof NvrTrialError ? error.stage : controller.signal.aborted ? "cancelled" : "history";
          logger.warn("nvr_saved_event_history_failed", `stage=${stage}`);
          if (!response.destroyed) json(response, 409, { error: "Saved event history is unavailable", stage });
        } finally {
          controller.abort(); clearTimeout(deadline);
          response.removeListener("close", abort); request.removeListener("aborted", abort); this.#nvrTrialJobs.delete(controller);
        }
        return;
      }
      if (request.method === "POST" && segments[0] === "api" && segments[1] === "cameras"
        && segments[3] === "nvr-state-trial" && segments.length === 4) {
        response.setHeader("cache-control", "no-store");
        if (!this.config.apiToken || !this.config.experimentalNvrLive || !this.provider.readNvrStateTrial) return json(response, 409, { error: "Experimental NVR state tests are disabled" });
        if (!this.state.hasCamera(segments[2]!)) return json(response, 404, { error: "Camera not found" });
        if ((request.headers["content-type"] ?? "").split(";")[0]!.trim().toLowerCase() !== "application/json") return json(response, 400, { error: "JSON read-state consent is required" });
        const body = await readJson(request);
        if (Object.keys(body).length !== 1 || body.consentReadState !== true) throw new SyntaxError("Confirm read-state consent without other options");
        if (this.#nvrTrialJobs.size || this.streams.hasActiveSession(segments[2]!)) return json(response, 409, { error: "Stop other video activity before this test" });
        const controller = new AbortController(); this.#nvrTrialJobs.add(controller);
        const deadline = setTimeout(() => controller.abort(), Math.min(45_000, this.nvrTrialDeadlineMilliseconds));
        const abort = (): void => { if (!response.writableEnded) controller.abort(); };
        response.once("close", abort); request.once("aborted", abort);
        try {
          const result = await this.provider.readNvrStateTrial(segments[2]!, controller.signal);
          controller.signal.throwIfAborted();
          json(response, 200, result);
        } catch (error) {
          const failure = error instanceof NvrTrialError ? error : new NvrTrialError(controller.signal.aborted ? "cancelled" : "state");
          logger.warn("nvr_state_trial_failed", `stage=${failure.stage}`);
          if (!response.destroyed) json(response, 409, { error: "NVR state test failed", stage: failure.stage });
        } finally {
          controller.abort(); clearTimeout(deadline);
          response.removeListener("close", abort); request.removeListener("aborted", abort); this.#nvrTrialJobs.delete(controller);
        }
        return;
      }
      if (request.method === "POST" && segments[0] === "api" && segments[1] === "cameras"
        && ["nvr-live-trial", "doorbell-video-trial"].includes(segments[3]!) && segments.length === 4) {
        response.setHeader("cache-control", "no-store");
        const doorbell = segments[3] === "doorbell-video-trial";
        const reserve = doorbell ? this.provider.reserveDoorbellRtcTrial : this.provider.reserveNvrLiveTrial;
        if (!this.config.apiToken || !(doorbell ? this.config.experimentalDoorbellRtc : this.config.experimentalNvrLive) || !reserve) {
          return json(response, 409, { error: doorbell ? "Experimental standalone doorbell video tests are disabled" : "Experimental NVR video tests are disabled" });
        }
        if (!this.state.hasCamera(segments[2]!)) return json(response, 404, { error: "Camera not found" });
        if ((request.headers["content-type"] ?? "").split(";")[0]!.trim().toLowerCase() !== "application/json") return json(response, 400, { error: "JSON private-media consent is required" });
        const body = await readJson(request);
        if (Object.keys(body).length !== 1 || body.consentPrivateMedia !== true) throw new SyntaxError("Confirm private-media consent without other options");
        if (this.#nvrTrialJobs.size || this.streams.hasActiveSession(segments[2]!)) return json(response, 409, { error: "Stop other video activity before this test" });
        const controller = new AbortController(); this.#nvrTrialJobs.add(controller);
        const deadline = setTimeout(() => controller.abort(), this.nvrTrialDeadlineMilliseconds);
        const abort = (): void => { if (!response.writableEnded) controller.abort(); };
        response.once("close", abort); request.once("aborted", abort);
        let release: (() => Promise<void>) | undefined;
        try {
          release = reserve.call(this.provider, segments[2]!, controller.signal);
          const clip = await this.streams.recordClip(segments[2]!, 10, 75_000, true, controller.signal);
          if (doorbell) await validateStoredMedia(clip, controller.signal, 4096 * 2160);
          controller.signal.throwIfAborted();
          response.writeHead(200, { "Content-Type": "video/mp4", "Content-Length": clip.length, "Cache-Control": "no-store" }); response.end(clip);
        } catch (error) {
          const failure = doorbell
            ? error instanceof DoorbellRtcError ? error : new DoorbellRtcError(controller.signal.aborted ? "cancelled" : "video")
            : error instanceof NvrTrialError ? error : new NvrTrialError(controller.signal.aborted ? "cancelled" : "video");
          logger.warn(doorbell ? "doorbell_rtc_trial_failed" : "nvr_live_trial_failed",
            `stage=${failure.stage}${failure instanceof NvrTrialError || failure instanceof DoorbellRtcError ? ` reason=${failure.reason}` : ""}`);
          if (!response.destroyed) json(response, 409, { error: failure.message, stage: failure.stage });
        } finally {
          controller.abort(); clearTimeout(deadline);
          try { await release?.(); }
          catch { logger.warn(doorbell ? "doorbell_rtc_trial_failed" : "nvr_live_trial_failed", "stage=stop"); }
          finally { response.removeListener("close", abort); request.removeListener("aborted", abort); this.#nvrTrialJobs.delete(controller); }
        }
        return;
      }
      if ((request.method === "GET" || request.method === "POST") && segments[0] === "api"
        && segments[1] === "cameras" && segments[3] === "model-control-trial" && segments.length === 4) {
        if (!this.config.apiToken || !this.config.experimentalModelControls) return json(response, 409, { error: "Experimental model controls are disabled" });
        if (!this.state.hasCamera(segments[2]!)) return json(response, 404, { error: "Camera not found" });
        response.setHeader("cache-control", "no-store");
        const admission = this.provider.modelControlTrialAdmission?.(segments[2]!);
        const actions = admission?.actions ?? this.provider.modelControlTrials?.(segments[2]!) ?? [];
        if (request.method === "GET") return json(response, 200, { actions, experimental: true,
          ...(actions.length === 0 && admission?.unavailableReason ? { unavailableReason: admission.unavailableReason } : {}) });
        const trial = parseModelControlTrial(await readJson(request));
        if (!actions.includes(trial.action) || !this.provider.performModelControlTrial) return json(response, 409,
          trial.action === "alarmState" ? closedAlarmStateResult(null) : { error: "Model control trial unavailable" });
        if (trial.action === "spotlightState") {
          if (this.#recordingIndexJobs.size || this.#nvrTrialJobs.size || this.streams.hasActiveSession(segments[2]!)) {
            return json(response, 409, { error: "Wait for other device operations before the state read" });
          }
          const controller = new AbortController(); this.#recordingIndexJobs.add(controller);
          const deadline = setTimeout(() => controller.abort(), 45_000);
          const abort = (): void => { if (!response.writableEnded) controller.abort(); };
          response.once("close", abort); request.once("aborted", abort);
          try {
            const result = await this.provider.performModelControlTrial(segments[2]!, trial, controller.signal);
            if (!response.destroyed) return json(response, 200, closedSpotlightStateResult(result));
          } catch {
            if (!response.destroyed) return json(response, 200, closedSpotlightStateResult(null));
          } finally {
            controller.abort(); clearTimeout(deadline); this.#recordingIndexJobs.delete(controller);
            response.removeListener("close", abort); request.removeListener("aborted", abort);
          }
          return;
        }
        if (trial.action === "manualLight") {
          const model = safeCameraModel(this.state.getCamera(segments[2]!).model);
          const controller = new AbortController();
          const abort = (): void => { if (!response.writableEnded) controller.abort(); };
          response.once("close", abort); request.once("aborted", abort);
          try {
            const result = await this.provider.performModelControlTrial(segments[2]!, trial, controller.signal);
            if (controller.signal.aborted || result.outcome !== "acknowledged") throw new Error("Manual light state unknown");
            return json(response, 200, { outcome: "acknowledged", physicalConfirmationRequired: true });
          }
          catch (error) {
            logger.warn("model_control_trial_failed", `Model control trial failed: model=${model} action=manualLight state=unknown ${s120LightFailureDiagnostic(error)}`);
            if (!response.destroyed) return json(response, 409, { error: "Manual light test did not confirm the light state. Check the light and restore it before trying again." });
          }
          finally { controller.abort(); response.removeListener("close", abort); request.removeListener("aborted", abort); }
          return;
        }
        if (trial.action === "alarmState") {
          try { return json(response, 200, closedAlarmStateResult(await this.provider.performModelControlTrial(segments[2]!, trial))); }
          catch { return json(response, 409, closedAlarmStateResult(null)); }
        }
        const result = await this.provider.performModelControlTrial(segments[2]!, trial);
        return json(response, 200, result);
      }
      if (request.method === "POST" && segments[0] === "api" && segments[1] === "cameras"
        && segments[3] === "settings" && segments.length === 4) {
        if (!this.config.apiToken) return json(response, 401, { code: "unavailable", error: "An API token is required" });
        if (!this.state.hasCamera(segments[2]!)) return json(response, 404, { error: "Camera not found" });
        if (request.headers["content-type"]?.split(";", 1)[0]?.trim().toLowerCase() !== "application/json") throw new SyntaxError("JSON content type is required");
        const change = parseCameraSettingChange(await readJson(request));
        if (!this.provider.setCameraSetting) return json(response, 409, { code: "unavailable", error: "Camera setting unavailable" });
        const controller = new AbortController();
        const abort = (): void => { if (!response.writableEnded) controller.abort(); };
        response.once("close", abort);
        try {
          const serial = segments[2]!, camera = this.state.getCamera(serial);
          const wakeLight = change.setting === "manualFloodlight" && camera.model === "T8113-Z" && camera.deviceType === 8
            && (camera.manualFloodlightControlReason === "ready" || camera.manualFloodlightControlReason === "state_unavailable");
          let submitted = false;
          const write = () => { submitted = true; return this.provider.setCameraSetting!(serial, change, controller.signal); };
          const identity = wakeLight
            ? await this.#manualLightSources.run(serial, change.value === true, write, controller.signal).catch(error => {
                throw error instanceof CameraSettingError ? error : new CameraSettingError(submitted ? "outcome_unknown" : "unavailable");
              })
            : await write();
          return json(response, 200, this.state.registerCamera(identity));
        } catch (error) {
          if (error instanceof CameraSettingError) return json(response, error.code === "outcome_unknown" ? 503 : 409, { code: error.code, error: error.message });
          throw error;
        } finally { response.off("close", abort); }
      }
      if (request.method === "POST" && segments[0] === "api" && segments[1] === "cameras"
        && segments[3] === "preferences" && segments.length === 4) {
        if (!this.state.hasCamera(segments[2]!)) return json(response, 404, { error: "Camera not found" });
        const body = await readJson(request);
        if (typeof body.preference !== "string") throw new SyntaxError("Missing camera preference");
        const value = requiredInteger(body.value);
        if (this.state.getCamera(segments[2]!).careMonitor === true) {
          if (!this.config.apiToken || !isBearerAuthorized(request.headers.authorization, this.config.apiToken)) return json(response, 401, { error: "Unauthorized" });
          try {
            validateE21Preference(body.preference, value);
            if (!this.config.experimentalModelControls || !this.provider.setE21Preference) throw new E21ControlError("admission");
            const identity = await this.provider.setE21Preference(segments[2]!, body.preference, value);
            return json(response, 200, this.state.registerCamera(identity));
          } catch (error) {
            if (error instanceof E21ControlError) return json(response, error.stage === "outcome_unknown" ? 503 : 409, { stage: error.stage });
            throw error;
          }
        }
        validateC31Preference(body.preference, value);
        if (!this.provider.setCameraPreference) return json(response, 409, { error: "Camera preference unavailable" });
        const identity = await this.provider.setCameraPreference(segments[2]!, body.preference, value);
        return json(response, 200, this.state.registerCamera(identity));
      }
      if (
        request.method === "POST" &&
        segments[0] === "api" && segments[1] === "cameras" && segments[3] === "audio-recording" && segments.length === 4
      ) {
        return await this.#cameraAudioRecording(request, segments[2]!, response);
      }
      if (request.method === "POST" && segments[0] === "api" && segments[1] === "cameras" && segments.length === 4
        && segments[3] === "nvr-multiview-lens") {
        if (!this.config.apiToken || !isBearerAuthorized(request.headers.authorization, this.config.apiToken)) return json(response, 401, { error: "Unauthorized" });
        if (!this.state.hasCamera(segments[2]!)) return json(response, 404, { error: "Camera not found" });
        const body = await readClosedNvrBody(request);
        if (Object.keys(body).length !== 1 || (body.lens !== 0 && body.lens !== 1)) throw new SyntaxError("Invalid multi-view lens");
        if (!this.provider.setNvrMultiViewLens) throw new NvrLiveControlError("disabled");
        return json(response, 200, this.state.registerCamera(await this.provider.setNvrMultiViewLens(segments[2]!, body.lens as number)));
      }
      if (request.method === "POST" && segments[0] === "api" && segments[1] === "cameras" && segments.length === 4
        && ["nvr-live-control", "nvr-view"].includes(segments[3]!)) {
        if (!this.config.apiToken || !isBearerAuthorized(request.headers.authorization, this.config.apiToken)) return json(response, 401, { error: "Unauthorized" });
        return await this.#nvrLiveAction(request, segments[2]!, segments[3] === "nvr-view", response);
      }
      if (
        request.method === "POST" &&
        segments[0] === "api" && segments[1] === "cameras" && segments[3] === "streaming-quality" && segments.length === 4
      ) {
        return await this.#cameraStreamingQuality(request, segments[2]!, response);
      }
      if (
        request.method === "POST" &&
        segments[0] === "api" && segments[1] === "cameras" && segments[3] === "refresh-capabilities" && segments.length === 4
      ) {
        return await this.#cameraCapabilityRefresh(segments[2]!, response);
      }
      if (
        request.method === "POST" &&
        segments[0] === "api" && segments[1] === "cameras" && segments[3] === "guard-mode" && segments.length === 4
      ) {
        return await this.#cameraGuardMode(request, segments[2]!, response);
      }
      if (
        request.method === "POST" &&
        segments[0] === "api" && segments[1] === "cameras" && segments[3] === "night-vision" && segments.length === 4
      ) {
        return await this.#cameraNightVision(request, segments[2]!, response);
      }
      if (
        request.method === "POST" &&
        segments[0] === "api" && segments[1] === "cameras" && segments[3] === "siren" && segments.length === 4
      ) {
        return await this.#cameraSiren(request, segments[2]!, response);
      }
      if (
        request.method === "POST" &&
        segments[0] === "api" && segments[1] === "cameras" && segments[3] === "light" && segments.length === 4
      ) {
        return await this.#cameraLight(request, segments[2]!, response);
      }
      if (
        request.method === "POST" &&
        segments[0] === "api" && segments[1] === "cameras" && segments[3] === "pan" && segments.length === 4
      ) {
        return await this.#cameraPan(request, segments[2]!, response);
      }
      if (segments[0] === "api" && segments[1] === "cameras" && segments[3] === "quick-responses"
        && segments.length === 4 && (request.method === "GET" || request.method === "POST")) {
        if (!this.state.hasCamera(segments[2]!)) return json(response, 404, { error: "Camera not found" });
        if (!this.config.apiToken || !this.state.getCamera(segments[2]!).experimentalQuickResponseSupported
          || !this.provider.getQuickResponses || !this.provider.playQuickResponse) {
          return json(response, 409, { error: "Experimental quick responses unavailable" });
        }
        if (request.method === "GET") return json(response, 200, { replies: await this.provider.getQuickResponses(segments[2]!) });
        const text = await readBody(request);
        if (text.length > 512 || !/^\s*\{\s*"id"\s*:\s*\d+\s*\}\s*$/.test(text)) {
          return json(response, 400, { error: "Choose one saved reply" });
        }
        const body = JSON.parse(text) as { id: unknown };
        if (!validQuickResponseId(body.id)) return json(response, 400, { error: "Choose one saved reply" });
        await this.provider.playQuickResponse(segments[2]!, body.id);
        return json(response, 200, { outcome: "acknowledged", physicalConfirmationRequired: true });
      }
      if (
        request.method === "GET" &&
        segments[0] === "api" && segments[1] === "cameras" && segments[3] === "preset-positions" && segments.length === 4
      ) {
        return await this.#cameraPresetPositions(segments[2]!, response);
      }
      if (
        request.method === "POST" &&
        segments[0] === "api" && segments[1] === "cameras" && segments[3] === "preset-position" && segments.length === 4
      ) {
        return await this.#cameraPresetPosition(request, segments[2]!, response);
      }
      if (
        request.method === "POST" &&
        segments[0] === "api" && segments[1] === "cameras" && segments[3] === "ai-tracking" && segments.length === 4
      ) {
        return await this.#cameraAiTracking(request, segments[2]!, response);
      }
      if (
        request.method === "POST" &&
        segments[0] === "api" && segments[1] === "cameras" && segments[3] === "auto-cruise" && segments.length === 4
      ) {
        return await this.#cameraAutoCruise(request, segments[2]!, response);
      }
      if (request.method === "GET" && segments[0] === "api" && segments[1] === "stations" && segments.length === 3) {
        return this.#stationJson(segments[2]!, response);
      }
      if (request.method === "POST" && segments[0] === "api" && segments[1] === "stations" && segments[3] === "layout-stream-token" && segments.length === 4) {
        return await this.#layoutStreamToken(request, segments[2]!, response);
      }
      if (request.method === "GET" && segments[0] === "api" && segments[1] === "stations" && segments[3] === "live-layout-native.annexb" && segments.length === 4) {
        return await this.#layoutStream(segments[2]!, url.searchParams, response);
      }

      if (request.method === "POST" && segments[0] === "api" && segments[1] === "stations" && segments[3] === "stream-token" && segments.length === 4) {
        return await this.#multiViewStreamToken(request, segments[2]!, response);
      }
      if (request.method === "GET" && segments[0] === "api" && segments[1] === "stations" && segments.length === 4
        && (segments[3] === "live-multiview-native.annexb" || segments[3] === "live-multiview-doorbell-native.annexb")) {
        const serial = segments[2]!, doorbell = segments[3] === "live-multiview-doorbell-native.annexb";
        if (!this.state.hasStation(serial)) return json(response, 404, { error: "HomeBase not found" });
        if (this.state.getStation(serial).nvrMultiViewSupported !== true || !this.provider.nvrMultiViewAdmitted?.(serial)
          || doorbell && this.state.getStation(serial).nvrMultiViewDoorbellSupported !== true) {
          return json(response, 409, { error: "The multi-view is unavailable" });
        }
        logger.info("camera_media_request", `model=${safeCameraModel(this.state.getStation(serial).model)} operation=${doorbell ? "multiview_doorbell_native" : "multiview_native"}`);
        return await this.streams.addNativeMultiViewClient(serial, response, { doorbell });
      }
      if (request.method === "POST" && segments[0] === "api" && segments[1] === "stations" && segments.length === 4) {
        return await this.#stationCommand(request, segments[2]!, segments[3]!, response);
      }
      if (
        request.method === "POST" &&
        segments[0] === "api" && segments[1] === "cameras" && segments[3] === "stream-token" && segments.length === 4
      ) {
        return await this.#streamToken(request, segments[2]!, response);
      }
      if (
        request.method === "POST" &&
        segments[0] === "api" && segments[1] === "cameras" && segments[3] === "capture-snapshot" && segments.length === 4
      ) {
        return await this.#captureSnapshot(segments[2]!, response);
      }
      if (
        request.method === "POST" &&
        segments[0] === "api" && segments[1] === "cameras" && segments[3] === "record.mp4" && segments.length === 4
      ) {
        return await this.#recordClip(request, segments[2]!, response, guidedPreview);
      }
      if (
        request.method === "GET" &&
        segments[0] === "api" && segments[1] === "cameras" && segments[3] === "snapshot" && segments.length === 4
      ) {
        return await this.#snapshot(segments[2]!, response, url.searchParams.get("live_revision"));
      }
      if (
        request.method === "GET" &&
        segments[0] === "api" && segments[1] === "cameras" && segments[3] === "event-image" && segments.length === 4
      ) {
        return await this.#eventImage(segments[2]!, response);
      }
      if (request.method === "POST" && segments[0] === "api" && segments[1] === "cameras" && segments[3] === "planned-hls" && segments.length === 4) {
        return await this.#preparePlannedHls(request, segments[2]!, response);
      }
      if (request.method === "POST" && segments[0] === "api" && segments[1] === "cameras" && segments[3] === "live-view-hold" && segments.length === 4) {
        return await this.#holdLiveView(request, segments[2]!, response);
      }
      if (
        request.method === "GET" &&
        segments[0] === "api" && segments[1] === "cameras"
        && (segments[3] === "live.h264" || segments[3] === "live.ts" || segments[3] === "live-native.annexb" || segments[3] === "live-native.ts") && segments.length === 4
      ) {
        return await this.#live(segments[2]!, response, segments[3] === "live.ts" || segments[3] === "live-native.ts",
          segments[3].startsWith("live-native.") ? "native" : "compatible", liveViewMark(url),
          url.searchParams.getAll("handover").length === 1 ? url.searchParams.get("handover") ?? undefined : undefined);
      }
      if (request.method === "GET" && segments[0] === "api" && segments[1] === "cameras" && segments.length === 4
        && ["live-main.h264", "snapshot-main"].includes(segments[3]!)) {
        const serial = segments[2]!;
        if (!this.state.hasCamera(serial)) return json(response, 404, { error: "Camera not found" });
        if (!this.provider.mainLensViewAdmitted?.(serial)) return json(response, 409, { error: "Main lens view is unavailable" });
        if (segments[3] === "snapshot-main") {
          const snapshot = await this.snapshots.read(serial);
          const image = snapshot?.info.contentType === "image/jpeg" ? await this.#mainLensSnapshotCache.read(serial,
            JSON.stringify([snapshot.info.revision, snapshot.info.capturedAt]), snapshot.data, "fixed") : null;
          if (response.destroyed) return;
          if (!this.provider.mainLensViewAdmitted?.(serial)) return json(response, 409, { error: "Main lens view is unavailable" });
          if (!image) return this.#waitingImage(response);
          response.writeHead(200, { "Content-Type": "image/jpeg", "Content-Length": image.length, "Cache-Control": "no-store" });
          response.end(image); return;
        }
        return await this.streams.addMainLensClient(serial, response);
      }
      if (request.method === "GET" && segments[0] === "api" && segments[1] === "cameras" && segments.length === 4
        && ["live-fixed.h264", "live-movable.h264", "live-fixed-native.annexb", "live-movable-native.annexb", "snapshot-fixed", "snapshot-movable"].includes(segments[3]!)) {
        const lens: SharedLens = segments[3]!.includes("fixed") ? "fixed" : "movable";
        if (!this.state.hasCamera(segments[2]!)) return json(response, 404, { error: "Camera not found" });
        if (!this.provider.nvrSharedLensViewsAdmitted?.(segments[2]!)) return json(response, 409, { error: "Select the admitted NVR Both view before opening a lens" });
        if (segments[3]!.startsWith("snapshot-")) {
          const snapshot = await this.snapshots.read(segments[2]!);
          const liveRevision = url.searchParams.get("live_revision");
          if (liveRevision !== null && (snapshot?.info.source !== "live" || String(snapshot.info.revision) !== liveRevision)) {
            return json(response, 409, { error: "The captured camera frame is no longer available" });
          }
          const image = snapshot?.info.contentType === "image/jpeg" ? await this.#lensSnapshotCache.read(segments[2]!, JSON.stringify([snapshot.info.revision, snapshot.info.capturedAt]), snapshot.data, lens) : null;
          if (response.destroyed) return;
          if (!this.provider.nvrSharedLensViewsAdmitted?.(segments[2]!)) return json(response, 409, { error: "Shared lens views are unavailable" });
          if (liveRevision !== null && !image) return json(response, 409, { error: "The captured camera frame has no usable lens image" });
          if (!image) return this.#waitingImage(response);
          response.writeHead(200, { "Content-Type": "image/jpeg", "Content-Length": image.length, "Cache-Control": "no-store",
            ...(liveRevision === null ? {} : { ETag: `"${liveRevision}"` }) });
          response.end(image); return;
        }
        if (segments[3]!.endsWith("-native.annexb")) {
          logger.info("camera_media_request", `model=${safeCameraModel(this.state.getCamera(segments[2]!).model)} operation=lens_view_native lens=${lens}`);
          return await this.streams.addNativeLensClient(segments[2]!, lens, response);
        }
        return await this.streams.addLensClient(segments[2]!, lens, response);
      }
      if (request.method === "GET" && url.pathname === "/api/events") return this.#events(request, response);
      if (request.method === "POST" && url.pathname === "/api/simulate/detection" && this.simulatedProvider) {
        const body = await readJson(request);
        this.simulatedProvider.detectMotion(typeof body.personName === "string" ? body.personName : null);
        return json(response, 202, { accepted: true });
      }
      return json(response, 404, { error: "Not found" });
    } catch (error) {
      if (error instanceof CameraControlDeadlineError) {
        return json(response, error.code === "outcome_unknown" ? 503 : 409, { code: error.code, error: error.message });
      }
      if (error instanceof S100SirenTrialError) {
        const allowed: readonly S100SirenFailureStage[] = ["start", "primary_stop", "secondary_stop", "ownership", "session_key",
          "session_connect", "session_prepare", "session_identity", "session_gateway", "session_cipher", "session_counter", "legacy_read",
          "gateway_decrypt", "cipher_lookup_error", "cipher_missing_key", "cipher_unwrap_failed"];
        let stages: readonly S100SirenFailureStage[] = ["session_prepare"], connectionOnly = false;
        try {
          if (Array.isArray(error.stages) && error.stages.length > 0 && error.stages.length <= 16
            && error.stages.every(stage => allowed.includes(stage))) stages = [...error.stages];
          connectionOnly = error.connectionOnly === true;
        } catch {}
        const safe = new S100SirenTrialError(stages, connectionOnly);
        response.setHeader("cache-control", "no-store");
        return json(response, 409, { error: safe.message, stages: safe.stages });
      }
      if (error instanceof GeneralRtcPreparationError) return json(response, 409, { stage: error.stage });
      if (error instanceof NvrLiveControlError) return json(response, 409, { error: error.code, code: error.code, stage: error.stage });
      const status = error instanceof SyntaxError ? 400 : 500;
      return json(response, status, { error: safeError(error) });
    }
  }

  /** Bind the form to the displayed image without sending the upstream challenge ID. */
  #captchaFormVersion(challenge: { id: string; image: string }): string {
    return createHmac("sha256", this.#captchaFormKey)
      .update(JSON.stringify([challenge.id, challenge.image]))
      .digest("base64url");
  }

  #authenticationPage(response: ServerResponse, message = ""): void {
    const challenge = this.captchaProvider?.getCaptchaChallenge() ?? null;
    const connection = this.state.getConnection();
    const content = challenge
      ? `<p>Eufy needs you to solve this one-time challenge.</p><img src="${captchaDataUri(challenge.image)}" alt="Eufy CAPTCHA"><form method="post" action=""><input type="hidden" name="challenge_version" value="${this.#captchaFormVersion(challenge)}"><label for="answer">Characters shown</label><input id="answer" name="answer" required maxlength="32" autocomplete="off" autocapitalize="none"><button type="submit">Connect to Eufy</button></form>`
      : this.captchaProvider?.isVerificationRequired()
        ? `<p>Eufy sent a six-digit verification code to your account email.</p><form id="verification-form" method="post" action=""><label for="code">Verification code</label><input id="code" name="code" required minlength="6" maxlength="6" inputmode="numeric" pattern="[0-9]{6}" autocomplete="one-time-code"><button id="verification-submit" type="submit">Verify and connect</button></form><script>document.getElementById("verification-form").addEventListener("submit",()=>{const button=document.getElementById("verification-submit");button.disabled=true;button.textContent="Checking code...";});</script>${this.captchaProvider?.requestVerificationCode ? this.#newCodeForm(this.captchaProvider) : ""}`
      : connection.state === "connected"
        ? `<p><strong>Connected to Eufy.</strong></p><p>The gateway is ready. Return to Home Assistant to review your cameras and entities.</p><a class="button" href="/config/integrations/integration/eufy_event_gateway" target="_top">View Eufy integration</a> <a class="button" href="lock-check">Read-only lock check</a>`
        : `<p>No authentication challenge is waiting.</p><p>Current connection: <strong>${escapeHtml(connection.state)}</strong>${connection.detail ? `; ${escapeHtml(connection.detail)}` : ""}.</p>`;
    return html(response, 200, `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Eufy Mega Security</title><style>body{font:16px system-ui,sans-serif;max-width:34rem;margin:4rem auto;padding:0 1.25rem;color:#202124}main{border:1px solid #ddd;border-radius:12px;padding:1.5rem}img{display:block;max-width:100%;margin:1rem 0;border:1px solid #ddd}label,input,button{display:block;width:100%;box-sizing:border-box}input,button,.button{font:inherit;padding:.75rem;margin:.4rem 0 1rem}.button{display:inline-block;width:auto;border-radius:999px;background:#03a9f4;color:#fff;text-decoration:none}button{cursor:pointer}</style><main><h1>Eufy Mega Security</h1>${message ? `<p role="status">${escapeHtml(message)}</p>` : ""}${content}<p><a href="diagnostics">Open diagnostics</a></p></main></html>`);
  }

  /** Grey out Send a new code until the provider's spacing allows it, and count down to that on the page. */
  #newCodeForm(provider: CaptchaProvider): string {
    const reported = Math.ceil(Number(provider.verificationCodeRequestDelaySeconds?.() ?? 0));
    const wait = Number.isFinite(reported) ? Math.min(3_600, Math.max(0, reported)) : 0;
    const button = wait > 0
      ? `<button id="resend-submit" type="submit" data-wait="${wait}" disabled>Send a new code in ${wait} s</button>`
      : `<button id="resend-submit" type="submit">Send a new code</button>`;
    return `<p>If the code has expired or no email arrived, ask Eufy for a new one. Each new code replaces the one before.</p><form id="resend-form" method="post" action=""><input type="hidden" name="resend" value="1"><input type="hidden" name="resend_version" value="${this.#verificationResendFormToken}">${button}</form><script>{const form=document.getElementById("resend-form"),button=document.getElementById("resend-submit"),until=Date.now()+Number(button.dataset.wait||0)*1000;const tick=()=>{const left=Math.ceil((until-Date.now())/1000);if(left>0){button.textContent="Send a new code in "+left+" s";setTimeout(tick,500);}else{button.disabled=false;button.textContent="Send a new code";}};if(button.disabled)tick();form.addEventListener("submit",()=>{button.disabled=true;button.textContent="Requesting code...";});}</script>`;
  }

  async #submitCaptcha(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const body = await readBody(request);
    return this.#submitCaptchaValues(new URLSearchParams(body), response);
  }

  async #submitCaptchaValues(values: URLSearchParams, response: ServerResponse): Promise<void> {
    if (!this.captchaProvider) return this.#authenticationPage(response, "CAPTCHA authentication is unavailable.");
    const answer = values.get("answer")?.trim() ?? "";
    if (!answer || answer.length > 32) return this.#authenticationPage(response, "Enter the characters shown in the image.");
    const current = this.captchaProvider.getCaptchaChallenge();
    if (!current || values.get("challenge_version") !== this.#captchaFormVersion(current)) {
      return this.#authenticationPage(response, "The sign-in challenge changed. Use the current image if one is shown.");
    }
    if (this.#captchaSubmission) return this.#authenticationPage(response, "A CAPTCHA answer is already being checked.");
    try {
      this.#captchaSubmission = this.captchaProvider.submitCaptcha(answer);
      await this.#captchaSubmission;
      const nextChallenge = this.captchaProvider.getCaptchaChallenge();
      return this.#authenticationPage(
        response,
        captchaResultMessage(nextChallenge !== null),
      );
    } catch (error) {
      return this.#authenticationPage(response, `Eufy could not complete sign-in: ${safeError(error)}`);
    } finally {
      this.#captchaSubmission = null;
    }
  }

  async #submitVerification(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const body = await readBody(request);
    return this.#submitVerificationValues(new URLSearchParams(body), response);
  }

  async #submitVerificationValues(values: URLSearchParams, response: ServerResponse): Promise<void> {
    if (!this.captchaProvider) return this.#authenticationPage(response, "Verification is unavailable.");
    const code = values.get("code")?.trim() ?? "";
    if (!/^\d{6}$/.test(code)) return this.#authenticationPage(response, "Enter the six-digit code Eufy sent you.");
    if (this.#verificationCodeRequest) {
      return this.#authenticationPage(response, "A new code is being requested. Enter the code from the newest Eufy email once it arrives.");
    }
    const submission = this.#verificationSubmission ??= this.captchaProvider.submitVerification(code);
    try {
      await submission;
      return this.#authenticationPage(response, "Verification accepted.");
    } catch (error) {

      // A refused code leaves the same verification pending, and Eufy retires
      // an older code once a new one is sent, so point to the newest email and
      // to the only step that can replace it instead of leaving a dead prompt.
      const detail = safeError(error).replace(/\.$/, "");
      const refused = detail === "Eufy did not accept the verification code" ? `${detail}.` : `Eufy did not accept the verification code: ${detail}.`;
      const next = this.captchaProvider.requestVerificationCode && this.captchaProvider.isVerificationRequired()
        ? " Only the code in the newest Eufy email works. If it has expired or was mistyped, select Send a new code." : "";
      return this.#authenticationPage(response, refused + next);
    } finally {
      if (this.#verificationSubmission === submission) this.#verificationSubmission = null;
    }
  }

  /** Join duplicate presses to one request, and never overlap a code check. */
  async #requestVerificationCode(response: ServerResponse): Promise<void> {
    const provider = this.captchaProvider;
    if (!provider?.requestVerificationCode) return this.#authenticationPage(response, "A new code cannot be requested here.");
    if (this.#verificationSubmission) return this.#authenticationPage(response, "A verification code is already being checked.");
    const request = this.#verificationCodeRequest ??= provider.requestVerificationCode();
    try {
      await request;
      return this.#authenticationPage(response, provider.getCaptchaChallenge()
        ? "Eufy asked for a CAPTCHA before it sends a new code. Solve it below."
        : provider.isVerificationRequired() ? "A new code was requested. It replaces the earlier code, so enter the code from the newest Eufy email." : "");
    } catch (error) {
      return this.#authenticationPage(response, error instanceof VerificationCodeCooldownError ? error.message
        : error instanceof GeneralRtcPreparationError ? "Video sign-in preparation is waiting for this code. Restart the app to ask for a new one."
          : `Eufy could not send a new code: ${safeError(error)}`);
    } finally {
      if (this.#verificationCodeRequest === request) this.#verificationCodeRequest = null;
    }
  }

  #cameraJson(serial: string, response: ServerResponse): void {
    if (!this.state.hasCamera(serial)) return json(response, 404, { error: "Camera not found" });
    return json(response, 200, this.state.getCamera(serial));
  }

  async #storedRecordings(request: IncomingMessage, response: ServerResponse, segments: string[], url: URL): Promise<void> {
    const serial = segments[2]!;
    if (!this.state.hasCamera(serial)) return json(response, 404, { error: "Camera not found" });
    if (this.state.getCamera(serial).storedRecordingsSupported !== true ||
      !this.provider.listStoredRecordings || !this.provider.downloadStoredRecording) {
      return json(response, 501, { error: "Stored recordings are not supported on this camera connection" });
    }
    if (request.method === "GET" && segments.length === 4) {
      const date = url.searchParams.get("date") ?? "";
      validateRecordingDate(date);
      const controller = new AbortController();
      const abort = (): void => { if (!response.writableEnded) controller.abort(); };
      response.once("close", abort);
      try {
        const records = await this.provider.listStoredRecordings(serial, date, controller.signal);
        if (!response.destroyed) return json(response, 200, { records });
      } finally { response.off("close", abort); }
      return;
    }
    const id = segments[4] ?? "";
    if (!/^[a-f0-9]{64}$/.test(id)) return json(response, 404, { error: "Recording not found" });
    const key = `${serial}\0${id}`;
    if (request.method === "POST" && segments.length === 6 && segments[5] === "prepare") {
      const cached = this.#recordings.get(key);
      if (cached) { this.#recordings.put(key, cached); return json(response, 200, { ready: true }); }
      let job = this.#recordingJobs.get(key);
      if (!job) {
        if (this.#recordingJobs.size >= 2) return json(response, 409, { error: "Recording retrieval is busy. Please try again shortly" });
        const controller = new AbortController();
        const promise = this.provider.downloadStoredRecording(serial, id, controller.signal);
        job = { promise, controller, users: new Set() };
        this.#recordingJobs.set(key, job);
        void promise.finally(() => this.#recordingJobs.delete(key)).catch(() => undefined);
      }
      const ownedJob = job;
      ownedJob.users.add(response);
      const detach = (): void => {
        ownedJob.users.delete(response);
        if (!ownedJob.users.size && !response.writableEnded) ownedJob.controller.abort();
      };
      response.once("close", detach);
      try {
        const media = await ownedJob.promise;
        if (response.destroyed) return;
        if (!media) return json(response, 404, { error: "Recording reference expired. Refresh the recording list" });
        this.#recordings.put(key, media);
        return json(response, 200, { ready: true });
      } finally { response.off("close", detach); ownedJob.users.delete(response); }
    }
    if (["GET", "HEAD"].includes(request.method ?? "") && segments.length === 6 && segments[5] === "video") {
      const media = this.#recordings.get(key);
      if (!media) return json(response, 404, { error: "Prepared recording expired. Open the clip again" });
      response.setHeader("Content-Type", "video/mp4");
      response.setHeader("Cache-Control", "no-store");
      response.setHeader("Accept-Ranges", "bytes");
      const range = request.headers.range;
      if (range) {
        const bytes = recordingByteRange(range, media.length);
        if (!bytes) { response.statusCode = 416; response.setHeader("Content-Range", `bytes */${media.length}`); response.end(); return; }
        response.statusCode = 206;
        response.setHeader("Content-Range", `bytes ${bytes.start}-${bytes.end}/${media.length}`);
        response.setHeader("Content-Length", bytes.end - bytes.start + 1);
        response.end(request.method === "HEAD" ? undefined : media.subarray(bytes.start, bytes.end + 1));
      } else {
        response.setHeader("Content-Length", media.length);
        response.end(request.method === "HEAD" ? undefined : media);
      }
      return;
    }
    return json(response, 404, { error: "Not found" });
  }

  async #withNvrSettingSource<T>(request: IncomingMessage, response: ServerResponse, serial: string, operation: (signal: AbortSignal) => Promise<T>): Promise<T> {
    if (!this.config.apiToken || !isBearerAuthorized(request.headers.authorization, this.config.apiToken)) throw new NvrLiveControlError("disabled");
    if (this.streams.hasActiveRecording(serial)) throw new NvrLiveControlError("busy");
    const controller = new AbortController(); const cancel = (): void => controller.abort();
    response.once("close", cancel);
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(90000)]);
    const action = (): Promise<T> => { signal.throwIfAborted(); return operation(signal); };
    try {
      return this.streams.hasActiveViewer(serial) ? await this.streams.withActiveViewer(serial, action)
        : await this.streams.withLiveSource(serial, action);
    } catch (error) { throw error instanceof NvrLiveControlError ? error : new NvrLiveControlError("unavailable"); }
  }

  async #nvrLiveAction(request: IncomingMessage, serial: string, view: boolean, response: ServerResponse): Promise<void> {
    if (!this.state.hasCamera(serial)) return json(response, 404, { error: "Camera not found" });
    const body = await readClosedNvrBody(request);
    if (view) {
      if (Object.keys(body).length !== 1 || !Number.isInteger(body.view) || ![0, 1, 2].includes(Number(body.view))) throw new SyntaxError("Invalid camera view");
      if (!this.provider.setNvrView) throw new NvrLiveControlError("disabled");
      if (this.streams.hasActiveSession(serial) || this.streams.hasActiveRecording(serial)) throw new NvrLiveControlError("busy");
      const identity = await this.provider.setNvrView(serial, body.view as number);
      return json(response, 200, this.state.registerCamera(identity));
    }
    let action: NvrLiveControl;
    if (Object.keys(body).length === 2 && body.kind === "pan" && typeof body.direction === "string" && ["left", "right", "up", "down"].includes(body.direction)) {
      action = { kind: "pan", direction: body.direction as "left" | "right" | "up" | "down" };
    } else if (Object.keys(body).length === 2 && body.kind === "zoom" && typeof body.level === "number" && [1, 2, 3].includes(body.level)) {
      action = { kind: "zoom", level: body.level as 1 | 2 | 3 };
    } else throw new SyntaxError("Invalid NVR control");
    if (!this.provider.performNvrLiveControl) throw new NvrLiveControlError("disabled");
    if (!this.streams.hasActiveViewer(serial) || this.streams.hasActiveRecording(serial)) throw new NvrLiveControlError("busy");
    const abort = new AbortController(); const cancel = (): void => abort.abort(); response.once("close", cancel);
    try {
      const result = await this.streams.withActiveViewer(serial, () => this.provider.performNvrLiveControl!(serial, action, AbortSignal.any([abort.signal, AbortSignal.timeout(90000)])));
      return json(response, 200, result);
    } finally { response.removeListener("close", cancel); }
  }

  async #cameraEnabled(request: IncomingMessage, serial: string, response: ServerResponse): Promise<void> {
    if (!this.state.hasCamera(serial)) return json(response, 404, { error: "Camera not found" });
    const body = await readJson(request);
    const identity = await this.provider.setCameraEnabled(serial, requiredBoolean(body.enabled));
    return json(response, 200, this.state.registerCamera(identity));
  }

  async #cameraMotionDetection(request: IncomingMessage, serial: string, response: ServerResponse): Promise<void> {
    if (!this.state.hasCamera(serial)) return json(response, 404, { error: "Camera not found" });
    const body = await readJson(request);
    const identity = await this.provider.setCameraMotionDetection(serial, requiredBoolean(body.enabled));
    return json(response, 200, this.state.registerCamera(identity));
  }

  async #cameraAudioRecording(request: IncomingMessage, serial: string, response: ServerResponse): Promise<void> {
    if (!this.state.hasCamera(serial)) return json(response, 404, { error: "Camera not found" });
    const body = await readJson(request);
    const enabled = requiredBoolean(body.enabled);
    if (!this.provider.setCameraAudioRecording) return json(response, 409, { error: "Audio recording control unavailable" });
    const identity = await this.provider.setCameraAudioRecording(serial, enabled);
    return json(response, 200, this.state.registerCamera(identity));
  }

  async #cameraStreamingQuality(request: IncomingMessage, serial: string, response: ServerResponse): Promise<void> {
    if (!this.state.hasCamera(serial)) return json(response, 404, { error: "Camera not found" });
    const body = await readJson(request);
    const quality = requiredInteger(body.quality);
    const nvr = this.provider.nvrLiveSettingAdmitted?.(serial) === true;
    if (!nvr && this.state.getCamera(serial).nvrLiveControlsSupported) throw new NvrLiveControlError("disabled");
    if (quality < 0 || quality > 4 || quality === 4 && !this.provider.nvrLiveSettingAdmitted?.(serial, quality)
      || nvr && !this.provider.nvrLiveSettingAdmitted?.(serial, quality)) throw new SyntaxError("Unsupported streaming quality");
    if (!this.provider.setCameraStreamingQuality) return json(response, 409, { error: "Streaming quality control unavailable" });
    const operation = (signal?: AbortSignal) => this.provider.setCameraStreamingQuality!(serial, quality, signal);
    const identity = nvr ? await this.#withNvrSettingSource(request, response, serial, operation) : await operation();
    return json(response, 200, this.state.registerCamera(identity));
  }

  async #cameraCapabilityRefresh(serial: string, response: ServerResponse): Promise<void> {
    if (!this.state.hasCamera(serial)) return json(response, 404, { error: "Camera not found" });
    const identity = await this.provider.refreshCameraCapabilities(serial);
    return json(response, 200, this.state.registerCamera(identity));
  }

  async #cameraGuardMode(request: IncomingMessage, serial: string, response: ServerResponse): Promise<void> {
    if (!this.state.hasCamera(serial)) return json(response, 404, { error: "Camera not found" });
    const body = await readJson(request);
    const identity = await this.provider.setCameraGuardMode(serial, requiredInteger(body.mode));
    return json(response, 200, this.state.registerCamera(identity));
  }

  async #cameraNightVision(request: IncomingMessage, serial: string, response: ServerResponse): Promise<void> {
    if (!this.state.hasCamera(serial)) return json(response, 404, { error: "Camera not found" });
    const body = await readJson(request);
    const mode = requiredInteger(body.mode);
    const nvr = this.provider.nvrLiveSettingAdmitted?.(serial) === true;
    if (!nvr && this.state.getCamera(serial).nvrLiveControlsSupported) throw new NvrLiveControlError("disabled");
    const operation = (signal?: AbortSignal) => this.provider.setCameraNightVision(serial, mode, signal);
    const identity = nvr ? await this.#withNvrSettingSource(request, response, serial, operation) : await operation();
    return json(response, 200, this.state.registerCamera(identity));
  }

  async #cameraSiren(request: IncomingMessage, serial: string, response: ServerResponse): Promise<void> {
    if (!this.state.hasCamera(serial)) return json(response, 404, { error: "Camera not found" });
    const body = await readJson(request);
    await this.provider.setCameraSiren(serial, requiredInteger(body.duration));
    return json(response, 200, { ok: true });
  }

  /** Route one state-free manual light action to a supported camera family. */
  async #cameraLight(request: IncomingMessage, serial: string, response: ServerResponse): Promise<void> {
    if (!this.state.hasCamera(serial)) return json(response, 404, { error: "Camera not found" });
    const body = await readJson(request);
    await this.provider.setCameraLight(serial, requiredBoolean(body.enabled));
    return json(response, 200, { ok: true });
  }

  /** Accept one direct click only, never a hold, repeat count or NVR command. */
  async #cameraPan(request: IncomingMessage, serial: string, response: ServerResponse): Promise<void> {
    if (!this.state.hasCamera(serial)) return json(response, 404, { error: "Camera not found" });
    const body = await readClosedNvrBody(request);
    if (Object.keys(body).length !== 1 || typeof body.direction !== "string"
      || !["left", "right", "up", "down"].includes(body.direction)) return json(response, 400, { error: "Choose one camera direction" });
    if (!this.state.getCamera(serial).directionalPanControlSupported || !this.provider.panCamera) {
      return json(response, 409, { error: "Direct camera movement is unavailable" });
    }
    await this.provider.panCamera(serial, body.direction as "left" | "right" | "up" | "down");
    return json(response, 200, { outcome: "acknowledged", physicalConfirmationRequired: true });
  }

  /** Return only preset indexes, occupancy, and the default marker. */
  async #cameraPresetPositions(serial: string, response: ServerResponse): Promise<void> {
    if (!this.state.hasCamera(serial)) return json(response, 404, { error: "Camera not found" });
    const positions = await this.provider.getCameraPresetPositions(serial);
    return json(response, 200, { positions });
  }

  /** Move once to an enabled stored camera position. */
  async #cameraPresetPosition(request: IncomingMessage, serial: string, response: ServerResponse): Promise<void> {
    if (!this.state.hasCamera(serial)) return json(response, 404, { error: "Camera not found" });
    const body = await readJson(request);
    const index = requiredInteger(body.index);
    if (index < 0 || index > 9) throw new SyntaxError("Camera preset index must be between 0 and 9");
    const camera = this.state.getCamera(serial);
    const move = () => this.provider.selectCameraPresetPosition(serial, index);
    if (camera.model === "T817L" && camera.presetPositionControlSupported
      && (!camera.stationSerial || camera.stationSerial === serial)) {
      await this.streams.withLiveSource(serial, move);
    } else {
      await move();
    }
    return json(response, 200, { ok: true });
  }

  /** Send one physically verified AI-tracking action without claiming state. */
  async #cameraAiTracking(request: IncomingMessage, serial: string, response: ServerResponse): Promise<void> {
    if (!this.state.hasCamera(serial)) return json(response, 404, { error: "Camera not found" });
    const body = await readJson(request);
    const enabled = requiredBoolean(body.enabled);
    const nvr = this.provider.nvrLiveSettingAdmitted?.(serial) === true;
    if (!nvr && this.state.getCamera(serial).nvrLiveControlsSupported) throw new NvrLiveControlError("disabled");
    if (nvr) await this.#withNvrSettingSource(request, response, serial, signal => this.provider.setCameraAiTracking(serial, enabled, signal));
    else await this.provider.setCameraAiTracking(serial, enabled);
    return json(response, 200, { ok: true });
  }

  /** Send one physically verified automatic-cruise action without claiming state. */
  async #cameraAutoCruise(request: IncomingMessage, serial: string, response: ServerResponse): Promise<void> {
    if (!this.state.hasCamera(serial)) return json(response, 404, { error: "Camera not found" });
    const body = await readJson(request);
    await this.provider.setCameraAutoCruise(serial, requiredBoolean(body.enabled));
    return json(response, 200, { ok: true });
  }

  #stationJson(serial: string, response: ServerResponse): void {
    if (!this.state.hasStation(serial)) return json(response, 404, { error: "HomeBase not found" });
    return json(response, 200, this.state.getStation(serial));
  }

  async #stationCommand(
    request: IncomingMessage,
    serial: string,
    command: string,
    response: ServerResponse,
  ): Promise<void> {
    if (!this.state.hasStation(serial)) return json(response, 404, { error: "HomeBase not found" });
    const body = await readJson(request);
    let station;
    if (command === "refresh") station = await this.provider.refreshStation(serial);
    else if (command === "guard-mode") station = await this.provider.setGuardMode(serial, requiredInteger(body.mode));
    else if (command === "alarm-volume") station = await this.provider.setAlarmVolume(serial, requiredInteger(body.value));
    else if (command === "prompt-volume") station = await this.provider.setPromptVolume(serial, requiredInteger(body.value));
    else if (command === "alarm-tone") station = await this.provider.setAlarmTone(serial, requiredInteger(body.value));
    else if (command === "siren") station = await this.provider.setHomeBaseSiren(serial, requiredInteger(body.duration));
    else return json(response, 404, { error: "Not found" });
    this.state.registerStation(station);
    return json(response, 200, station);
  }

  /** Serve a retained still, or require the live revision captured by an explicit save. */
  async #snapshot(serial: string, response: ServerResponse, liveRevision: string | null): Promise<void> {
    if (!this.state.hasCamera(serial)) return json(response, 404, { error: "Camera not found" });
    const retained = await this.snapshots.read(serial);
    const visible = retained && visibleSnapshot(this.state.getCamera(serial), retained.info) ? retained : null;
    if (liveRevision !== null && (visible?.info.source !== "live" || String(visible.info.revision) !== liveRevision)) {
      return json(response, 409, { error: "The captured camera frame is no longer available" });
    }
    const snapshot = visible ?? await this.snapshots.readEvent(serial);
    if (!snapshot) return this.#waitingImage(response);
    response.writeHead(200, {
      "Content-Type": snapshot.info.contentType,
      "Content-Length": snapshot.data.length,
      "Cache-Control": "no-cache",
      ETag: `\"${snapshot.info.revision}\"`,
      "Last-Modified": new Date(snapshot.info.capturedAt).toUTCString(),
    });
    response.end(snapshot.data);
  }

  async #eventImage(serial: string, response: ServerResponse): Promise<void> {
    if (!this.state.hasCamera(serial)) return json(response, 404, { error: "Camera not found" });
    const eventImage = await this.snapshots.readEvent(serial) ?? await this.snapshots.read(serial);
    if (!eventImage || !visibleSnapshot(this.state.getCamera(serial), eventImage.info)) return this.#waitingImage(response);
    response.writeHead(200, {
      "Content-Type": eventImage.info.contentType,
      "Content-Length": eventImage.data.length,
      "Cache-Control": "no-cache",
      ETag: `"${eventImage.info.revision}"`,
      "Last-Modified": new Date(eventImage.info.capturedAt).toUTCString(),
    });
    response.end(eventImage.data);
  }

  #waitingImage(response: ServerResponse): void {
    const image = waitingImage();
    response.writeHead(200, {
      "Content-Type": "image/jpeg", "Content-Length": image.length,
      "Cache-Control": "no-store", "X-Eufy-Image-Source": "waiting",
    });
    response.end(image);
  }

  async #live(serial: string, response: ServerResponse, transport = false, profile: ViewerProfile = "compatible", view?: string,
    handover?: string): Promise<void> {
    if (!this.state.hasCamera(serial)) return json(response, 404, { error: "Camera not found" });
    if (!this.state.getCamera(serial).streamSupported) {
      return json(response, 409, { error: "This camera was discovered through push events only; livestream control is unavailable" });
    }
    if (transport && !this.state.getCamera(serial).liveAudioSupported) {
      return json(response, 409, { error: "Live audio transport is unavailable for this camera" });
    }
    logger.info("camera_media_request", `model=${safeCameraModel(this.state.getCamera(serial).model)} operation=${profile === "native" ? "live_view_native" : "live_view"}`);
    if (view && handover && !response.destroyed && !await this.streams.retirePlannedHls(serial, view, handover)) {
      if (!response.destroyed) return json(response, 503, { error: "Previous camera stream is still retiring" });
      return;
    }
    if (transport) await this.streams.addTransportClient(serial, response, profile, view);
    else await this.streams.addClient(serial, response, profile, view);
  }

  /** Prepare a single-use replacement for a live HA viewer. A media URL alone cannot issue one. */
  async #preparePlannedHls(request: IncomingMessage, serial: string, response: ServerResponse): Promise<void> {
    response.setHeader("Cache-Control", "no-store");
    if (!this.config.apiToken) return json(response, 401, { error: "Unauthorized" });
    if (!this.state.hasCamera(serial)) return json(response, 404, { error: "Camera not found" });
    let body: Record<string, unknown>;
    try { body = await readJson(request); }
    catch { return json(response, 400, { error: "Invalid planned HLS request" }); }
    if (typeof body.view !== "string" || !LIVE_VIEW_PATTERN.test(body.view)) {
      return json(response, 400, { error: "Invalid planned HLS request" });
    }
    return json(response, 200, { handover: this.streams.preparePlannedHls(serial, body.view) });
  }

  /** Keep an NVR call with a marked view that Home Assistant has started recording from. */
  async #holdLiveView(request: IncomingMessage, serial: string, response: ServerResponse): Promise<void> {
    let body: Record<string, unknown>;
    try { body = await readJson(request); }
    catch { return json(response, 400, { error: "Invalid live view hold request" }); }
    const view = typeof body.view === "string" && LIVE_VIEW_PATTERN.test(body.view) ? body.view : undefined;
    if (!view) return json(response, 400, { error: "Invalid live view hold request" });
    if (!this.state.hasCamera(serial)) return json(response, 404, { error: "Camera not found" });
    return json(response, 200, { held: this.streams.holdView(serial, view) });
  }

  async #streamToken(request: IncomingMessage, serial: string, response: ServerResponse): Promise<void> {
    let profile: ViewerProfile | undefined, requestedAudio: "on" | "off" | undefined, lens: SharedLens | "main" | undefined;
    let doorbell: "on" | "off" | undefined;
    try { ({ profile, audio: requestedAudio, lens, doorbell } = await readStreamProfile(request)); }
    catch { return json(response, 400, { error: "Invalid stream profile request" }); }
    if (doorbell) return json(response, 400, { error: "Only an NVR's multi-view takes a doorbell choice" });
    if (!this.state.hasCamera(serial)) return json(response, 404, { error: "Camera not found" });
    if (!this.state.getCamera(serial).streamSupported) {
      return json(response, 409, { error: "Livestream control is unavailable for this camera" });
    }
    if (lens && !(lens === "main" ? this.provider.mainLensViewAdmitted?.(serial) : this.provider.nvrSharedLensViewsAdmitted?.(serial))) return json(response, 409, { error: "Shared lens views are unavailable" });
    const expiresAt = Math.floor(Date.now() / 1_000) + STREAM_TOKEN_LIFETIME_SECONDS;
    const token = this.config.apiToken
      ? profile === "native" ? createNativeStreamToken(serial, expiresAt, this.config.apiToken)
        : createStreamToken(serial, expiresAt, this.config.apiToken)
      : null;
    const camera = this.state.getCamera(serial);
    const audio = camera.liveAudioSupported === true
      && (requestedAudio === "on" || requestedAudio === undefined && profile !== "native"
        && camera.liveAudioExperimental !== true);
    const media = lens ? profile === "native" ? `live-${lens}-native.annexb` : `live-${lens}.h264` : profile === "native" ? audio ? "live-native.ts" : "live-native.annexb" : audio ? "live.ts" : "live.h264";
    const path = `/api/cameras/${encodeURIComponent(serial)}/${media}${token ? `?${STREAM_TOKEN_QUERY}=${encodeURIComponent(token)}` : ""}`;
    if (profile === "native" || lens) response.setHeader("Cache-Control", "no-store");
    return json(response, 200, { path, expiresAt, ...(profile ? { profile } : {}), ...(lens ? { lens } : {}) });
  }

  /**
   * Sign one NVR's multi-view route. The multi-view is native only: the NVR
   * stitches one H.265 picture, which is passed through unconverted. With
   * `"doorbell": "on"` the route is the one that wakes and shows its doorbells,
   * as the audio choice picks a camera's route; off, doorbells are left out.
   */
  async #multiViewStreamToken(request: IncomingMessage, serial: string, response: ServerResponse): Promise<void> {
    let profile: ViewerProfile | undefined, audio: "on" | "off" | undefined, lens: SharedLens | "main" | undefined;
    let doorbell: "on" | "off" | undefined;
    try { ({ profile, audio, lens, doorbell } = await readStreamProfile(request)); }
    catch { return json(response, 400, { error: "Invalid stream profile request" }); }
    if (profile !== "native" || audio === "on" || lens) return json(response, 400, { error: "The multi-view is native video only" });
    if (!this.state.hasStation(serial)) return json(response, 404, { error: "HomeBase not found" });
    if (this.state.getStation(serial).nvrMultiViewSupported !== true || !this.provider.nvrMultiViewAdmitted?.(serial)) {
      return json(response, 409, { error: "The multi-view is unavailable" });
    }
    if (doorbell === "on" && this.state.getStation(serial).nvrMultiViewDoorbellSupported !== true) {
      return json(response, 409, { error: "This multi-view has no doorbell to show" });
    }
    const expiresAt = Math.floor(Date.now() / 1_000) + STREAM_TOKEN_LIFETIME_SECONDS;
    const token = this.config.apiToken ? createNativeStreamToken(serial, expiresAt, this.config.apiToken) : null;
    const media = doorbell === "on" ? "live-multiview-doorbell-native.annexb" : "live-multiview-native.annexb";
    const path = `/api/stations/${encodeURIComponent(serial)}/${media}${token ? `?${STREAM_TOKEN_QUERY}=${encodeURIComponent(token)}` : ""}`;
    response.setHeader("Cache-Control", "no-store");
    return json(response, 200, { path, expiresAt, profile: "native", view: "multiview", ...doorbell === "on" ? { doorbell: "on" } : {} });
  }

  /**
   * Place a layout of an NVR's cameras and sign its route. Nothing is placed on
   * the NVR here: the call starts when the route is opened. The answer carries
   * the cell map, so the caller knows which camera is in which cell. A refusal
   * names its reason and opens nothing.
   */
  async #layoutStreamToken(request: IncomingMessage, serial: string, response: ServerResponse): Promise<void> {
    let asked: NvrLayoutRequest;
    try { asked = layoutRequestBody(await readJson(request)); }
    catch { return json(response, 400, { error: "Invalid layout request" }); }
    if (!this.state.hasStation(serial)) return json(response, 404, { error: "HomeBase not found" });
    const answer = this.provider.nvrLayout?.(serial, asked) ?? { refusal: "unavailable" as const };
    if ("refusal" in answer) return json(response, 409, { error: LAYOUT_REFUSALS[answer.refusal], reason: answer.refusal });
    const query = layoutQuery(answer);
    const expiresAt = Math.floor(Date.now() / 1_000) + STREAM_TOKEN_LIFETIME_SECONDS;
    const token = this.config.apiToken ? createNativeStreamToken(layoutTokenSubject(serial, query), expiresAt, this.config.apiToken) : null;
    if (token) query.set(STREAM_TOKEN_QUERY, token);
    const { plan } = answer;
    response.setHeader("Cache-Control", "no-store");
    return json(response, 200, {
      path: `/api/stations/${encodeURIComponent(serial)}/live-layout-native.annexb?${query.toString()}`, expiresAt, profile: "native", view: "layout",
      layout: plan.layout, width: plan.width, height: plan.height, rows: plan.rows, columns: plan.columns,
      cells: plan.cells.map((cell, index) => {
        const camera = answer.cameras[index]!;
        const lens = this.state.hasCamera(camera) && this.state.getCamera(camera).nvrLayoutLenses === 2 ? (cell.sensor ? "movable" : "fixed") : null;
        return { camera, lens, row: cell.row, column: cell.column, x: cell.x, y: cell.y, width: cell.width, height: cell.height };
      }),
    });
  }

  /**
   * Serve one NVR's layout from its signed route. Viewers of the same layout
   * share one call; a different layout replaces it. A layout that can't be
   * placed or admitted now is refused before any call.
   */
  async #layoutStream(serial: string, params: URLSearchParams, response: ServerResponse): Promise<void> {
    let asked: NvrLayoutRequest;
    try { asked = layoutRequestQuery(params); }
    catch { return json(response, 400, { error: "Invalid layout route" }); }
    if (!this.state.hasStation(serial)) return json(response, 404, { error: "HomeBase not found" });
    const answer = this.provider.nvrLayout?.(serial, asked) ?? { refusal: "unavailable" as const };
    if ("refusal" in answer) return json(response, 409, { error: LAYOUT_REFUSALS[answer.refusal], reason: answer.refusal });
    logger.info("camera_media_request", `model=${safeCameraModel(this.state.getStation(serial).model)} operation=layout_native layout=${answer.plan.layout} cells=${answer.plan.cells.length}`);
    return await this.streams.addNativeLayoutClient(serial, asked, layoutQuery(answer).toString(), response);
  }

  async #captureSnapshot(serial: string, response: ServerResponse): Promise<void> {
    if (!this.state.hasCamera(serial)) return json(response, 404, { error: "Camera not found" });
    if (!this.state.getCamera(serial).streamSupported) {
      return json(response, 409, { error: "Fresh snapshot capture is unavailable for this camera" });
    }
    logger.info("camera_media_request", `model=${safeCameraModel(this.state.getCamera(serial).model)} operation=capture_snapshot`);
    try {
      const snapshot = await this.streams.captureSnapshot(serial);
      return json(response, 200, { snapshot });
    } catch (error) {
      logger.warn("snapshot_capture_failed", `Fresh snapshot capture failed: ${safeError(error)}`);
      throw error;
    }
  }

  async #recordClip(request: IncomingMessage, cameraKey: string, response: ServerResponse, guidedIngress: boolean): Promise<void> {
    if (!this.state.hasCamera(cameraKey)) return json(response, 404, { error: "Camera not found" });
    if (!this.state.getCamera(cameraKey).streamSupported) {
      return json(response, 409, { error: "Clip recording is unavailable for this camera" });
    }
    const body = await readJson(request);
    const duration = body.duration;
    if (!Number.isInteger(duration) || (duration as number) < 1 || (duration as number) > 120) {
      return json(response, 400, { error: "Recording duration must be between 1 and 120 seconds" });
    }
    const guided = body.diagnostic === true;
    const bearer = this.config.apiToken && isBearerAuthorized(request.headers.authorization, this.config.apiToken);
    if ((guided || guidedIngress) && !bearer && !(this.config.apiToken && guided && guidedIngress)) {
      return json(response, 401, { error: "Unauthorized" });
    }
    if (guided) {
      if (duration !== 3 || Object.keys(body).length !== 2) {
        return json(response, 400, { error: "Guided previews last three seconds" });
      }
    }
    const controller = new AbortController();
    const close = (): void => { if (!response.writableFinished) controller.abort(); };
    if (guided) response.on("close", close);
    const timeout = guided ? setTimeout(() => controller.abort(), 30_000) : undefined;
    let startup: string | undefined;
    let stopObserving: (() => void) | undefined;
    const sample = (): void => {
      try {
        const evidence = this.provider.streamDiagnostic?.(cameraKey);
        if (!evidence?.startupBoundary) return;
        startup = evidence.stationWaitTimedOut && evidence.startupBoundary === "start-acknowledged-no-video"
          ? "station-wait-timeout" : evidence.startupBoundary;
      } catch {
        // Reporting a local observation cannot change preview execution or teardown.
      }
    };
    const onPrivateTrial = (active: boolean): void => {
      if (active) {
        stopObserving = observeLogEvents((component, event) => {
          if (component === "provider" && ["camera_stream_start_failed", "camera_stream_closed", "camera_stream_peer_recovery"].includes(event)) {
            sample();
          }
        });
      } else {
        sample();
        stopObserving?.();
        stopObserving = undefined;
      }
    };
    try {
      const clip = guided
        ? await this.streams.recordClip(cameraKey, 3, 20_000, true, controller.signal, {
          maximumRecordingBytes: 8_000_000, onPrivateTrial,
        })
        : await this.streams.recordClip(cameraKey, duration as number);
      if (response.destroyed) return;
      response.writeHead(200, {
        "Content-Type": "video/mp4",
        "Content-Length": clip.length,
        "Cache-Control": "no-store",
        ...(startup ? { "X-EMS-Startup-Boundary": startup } : {}),
      });
      response.end(clip);
    } catch (error) {
      if (guided) {
        if (response.destroyed) return;
        const stage = controller.signal.aborted ? "timeout" : "preview_unavailable";
        logger.warn("guided_picture_check_failed", `stage=${stage}`);
        if (startup) response.setHeader("X-EMS-Startup-Boundary", startup);
        return json(response, stage === "timeout" ? 504 : 409, { stage });
      }
      logger.warn("clip_recording_failed", `Camera clip recording failed: ${safeError(error)}`);
      throw error;
    } finally {
      clearTimeout(timeout);
      stopObserving?.();
      if (guided) response.removeListener("close", close);
    }
  }

  /** Select the opt-in that owns each observation without granting write authority. */
  #lockVisible(lock: SmartLockState): boolean {
    return lock.model === "T85L0" && lock.readOnly === true && lock.observationSource === "device_query"
      ? this.config.experimentalE30Locks === true
      : lock.readOnly === true ? this.config.experimentalModelControls === true : this.config.experimentalE30Locks === true;
  }

  /** Apply identical profile visibility to HTTP snapshots and SSE inventories. */
  #visibleLocks() {
    return this.state.listLocks().filter(lock => this.#lockVisible(lock));
  }

  #events(request: IncomingMessage, response: ServerResponse): void {
    response.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
    });
    response.write(`event: ready\ndata: ${JSON.stringify({
      cameras: this.state.listCameras(),
      stations: this.state.listStations(),
      sensors: this.state.listSensors(),
      locks: this.#visibleLocks(),
    })}\n\n`);
    const listener = (event: GatewayEvent): void => {
      if (event.type === "lock" && !this.#lockVisible(event.lock)) return;
      const visible = event.type === "locks" ? { ...event, locks: this.#visibleLocks() } : event;
      response.write(`event: ${event.type}\ndata: ${JSON.stringify(visible)}\n\n`);
    };
    this.state.on("event", listener);
    const heartbeat = setInterval(() => response.write(": heartbeat\n\n"), 15_000);
    request.once("close", () => {
      clearInterval(heartbeat);
      this.state.off("event", listener);
    });
  }
}

function json(response: ServerResponse, status: number, body: unknown): void {
  const data = Buffer.from(JSON.stringify(body));
  response.writeHead(status, { "Content-Type": "application/json", "Content-Length": data.length });
  response.end(data);
}

function html(response: ServerResponse, status: number, body: string): void {
  const data = Buffer.from(body);
  response.writeHead(status, { "Content-Type": "text/html; charset=utf-8", "Content-Length": data.length, "Cache-Control": "no-store" });
  response.end(data);
}

async function readBody(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    length += buffer.length;
    if (length > 16_384) throw new Error("Request body is too large");
    chunks.push(buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function readGeneralRtcBody(request: IncomingMessage, maximumBytes = 16_384, signal?: AbortSignal): Promise<Buffer | null> {
  return await new Promise<Buffer | null>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0, finished = false;
    const finish = (value: Buffer | null, failed = false): void => {
      if (finished) return;
      finished = true;
      request.removeListener("data", data); request.removeListener("end", end); request.removeListener("error", error);
      request.removeListener("aborted", error);
      signal?.removeEventListener("abort", abort);
      request.once("error", () => undefined);
      if (failed) reject(new SyntaxError("Invalid trial input"));
      else resolve(value);
    };
    const data = (chunk: Buffer): void => {
      size += chunk.length;
      if (size > maximumBytes) { chunks.length = 0; finish(null); request.resume(); }
      else chunks.push(Buffer.from(chunk));
    };
    const end = (): void => { finish(Buffer.concat(chunks)); };
    const error = (): void => { finish(null, true); };
    const abort = (): void => { finish(null, true); request.resume(); };
    request.on("data", data); request.once("end", end); request.once("error", error); request.once("aborted", error);
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) abort();
  });
}

/** Convert a Mega CAPTCHA payload into an image URI safe for the auth page. */
export function captchaDataUri(image: string): string {
  if (image.startsWith("data:image/")) return escapeHtml(image);
  return `data:image/jpeg;base64,${escapeHtml(image)}`;
}

/** Build the human-readable result shown after a CAPTCHA submission. */
export function captchaResultMessage(hasNextChallenge: boolean): string {
  return hasNextChallenge
    ? "Eufy did not accept that answer. Try the new challenge below."
    : "CAPTCHA accepted.";
}

function escapeHtml(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

async function readNvrPowerBody(request: IncomingMessage): Promise<NvrPowerRequest> {
  const text = await readBody(request);
  const body: unknown = JSON.parse(text);
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new SyntaxError("Invalid power consent");
  const value = body as Record<string, unknown>;
  if (Object.keys(value).length !== 3 || value.consent !== true || typeof value.originalPower !== "string" || !["on", "off"].includes(value.originalPower)
    || typeof value.target !== "string" || !["on", "off"].includes(value.target)) throw new SyntaxError("Invalid power consent");

  // Accepted values are flat strings/true, so every property token must be one unique allowed key.
  const keys = [...text.matchAll(/"(?:\\.|[^"\\])*"\s*:/g)].map(match => JSON.parse(match[0].slice(0, match[0].lastIndexOf(":"))));
  if (keys.length !== 3 || new Set(keys).size !== 3 || !keys.every(key => ["consent", "originalPower", "target"].includes(key))) throw new SyntaxError("Duplicate or unknown power key");
  return { originalPower: value.originalPower as "on" | "off", target: value.target as "on" | "off" };
}

async function readNvrGuardBody(request: IncomingMessage): Promise<NvrGuardRequest> {
  const text = await readBody(request);
  const body: unknown = JSON.parse(text);
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new SyntaxError("Invalid guard consent");
  const value = body as Record<string, unknown>;
  if (Object.keys(value).length !== 3 || value.consent !== true || value.target !== "home" || typeof value.timeZone !== "string") {
    throw new SyntaxError("Invalid guard consent");
  }

  // Accepted values are flat, so every property token must be one unique allowed key.
  const keys = [...text.matchAll(/"(?:\\.|[^"\\])*"\s*:/g)].map(match => JSON.parse(match[0].slice(0, match[0].lastIndexOf(":"))));
  if (keys.length !== 3 || new Set(keys).size !== 3 || !keys.every(key => ["consent", "target", "timeZone"].includes(key))) {
    throw new SyntaxError("Duplicate or unknown guard key");
  }
  return { target: "home", timeZone: nvrGuardTimeZone(value.timeZone) };
}

/** Parse a finite flat NVR action, rejecting duplicate and unknown property names. */
async function readClosedNvrBody(request: IncomingMessage): Promise<Record<string, unknown>> {
  const text = await readBody(request);
  if (Buffer.byteLength(text) > 16384) throw new SyntaxError("Request too large");
  const value: unknown = JSON.parse(text);
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new SyntaxError("Expected an object");
  const keys = [...text.matchAll(/"(?:\\.|[^"\\])*"\s*:/g)].map(match => JSON.parse(match[0].slice(0, match[0].lastIndexOf(":"))));
  if (new Set(keys).size !== keys.length || keys.some(key => !["kind", "direction", "level", "view", "lens"].includes(key))) throw new SyntaxError("Invalid keys");
  return value as Record<string, unknown>;
}

async function readJson(request: IncomingMessage, maximumBytes = 16_384): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    length += buffer.length;
    if (length > maximumBytes) throw new Error("Request body is too large");
    chunks.push(buffer);
  }
  if (chunks.length === 0) return {};
  const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new SyntaxError("Expected a JSON object");
  return parsed as Record<string, unknown>;
}

/**
 * A stream request's profile and live audio choice. An absent audio choice keeps
 * an older integration's default: compatible video carries audio where the camera
 * has it, native video does not.
 */
interface StreamRequest {
  readonly profile: ViewerProfile | undefined;
  readonly audio: "on" | "off" | undefined;
  readonly lens?: SharedLens | "main";

  /** An NVR multi-view's choice to wake and show its doorbells; refused for a camera. */
  readonly doorbell?: "on" | "off";
}

async function readStreamProfile(request: IncomingMessage): Promise<StreamRequest> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += bytes.length;
    if (size > 16_384) throw new SyntaxError("Invalid stream profile");
    chunks.push(bytes);
  }
  if (size === 0) return { profile: undefined, audio: undefined };
  const text = Buffer.concat(chunks).toString("utf8");

  // This endpoint accepts only a flat string map. Decode keys before checking
  // duplicates so escaped spellings cannot override the selected profile.
  const string = '"(?:[^"\\\\\\u0000-\\u001f]|\\\\(?:["\\\\/bfnrt]|u[0-9a-fA-F]{4}))*"';
  const item = new RegExp(`\\s*(${string})\\s*:\\s*(${string})\\s*`, "y");
  const trimmed = text.trim();
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) throw new SyntaxError("Invalid stream profile");
  const body = trimmed.slice(1, -1);
  if (!body.trim()) return { profile: undefined, audio: undefined };
  const fields = new Map<string, string>();
  let offset = 0;
  for (;;) {
    item.lastIndex = offset;
    const match = item.exec(body);
    if (!match) throw new SyntaxError("Invalid stream profile");
    const key = JSON.parse(match[1]!) as string;
    if (fields.has(key)) throw new SyntaxError("Invalid stream profile");
    fields.set(key, JSON.parse(match[2]!) as string);
    offset = item.lastIndex;
    if (offset === body.length) break;
    if (body[offset++] !== "," || offset === body.length) throw new SyntaxError("Invalid stream profile");
  }
  if ([...fields.keys()].some(key => key !== "profile" && key !== "audio" && key !== "lens" && key !== "doorbell")) throw new SyntaxError("Invalid stream profile");
  const profile = fields.get("profile"), audio = fields.get("audio");
  if (profile !== undefined && profile !== "native" && profile !== "compatible") throw new SyntaxError("Invalid stream profile");
  if (audio !== undefined && audio !== "on" && audio !== "off") throw new SyntaxError("Invalid stream profile");
  const lens = fields.get("lens");
  if (lens !== undefined && lens !== "fixed" && lens !== "movable" && lens !== "main") throw new SyntaxError("Invalid lens");
  if (lens && audio === "on") throw new SyntaxError("Lens views are video only");
  if (lens === "main" && profile === "native") throw new SyntaxError("Main lens views require the checked crop");
  const doorbell = fields.get("doorbell");
  if (doorbell !== undefined && doorbell !== "on" && doorbell !== "off") throw new SyntaxError("Invalid stream profile");
  return { profile, audio, ...(lens ? { lens } : {}), ...(doorbell ? { doorbell } : {}) };
}

const STREAM_TOKEN_QUERY = "access_token";
const LIVE_VIEW_QUERY = "view";
const LIVE_VIEW_PATTERN = /^[A-Za-z0-9_-]{16,64}$/;

/** Sign a native-only camera URL with a key separated from compatible tokens. */
export function createNativeStreamToken(serial: string, expiresAt: number, apiToken: string): string {
  const key = createHmac("sha256", apiToken).update("eufy-stream-native-v1").digest();
  const signature = createHmac("sha256", key).update(JSON.stringify([serial, expiresAt])).digest("base64url");
  return `native.${expiresAt}.${signature}`;
}

/** Reject malformed, expired or cross-profile native signatures using a testable clock. */
export function validateNativeStreamToken(serial: string, token: string | null, apiToken: string,
  nowSeconds = Math.floor(Date.now() / 1000)): boolean {
  const match = token?.match(/^native\.(0|[1-9][0-9]{0,15})\.([A-Za-z0-9_-]{43})$/);
  if (!match) return false;
  const expiry = Number(match[1]);
  return Number.isSafeInteger(expiry) && expiry >= nowSeconds && expiry <= nowSeconds + STREAM_TOKEN_MAX_FUTURE_SECONDS
    && equalSecret(token!, createNativeStreamToken(serial, expiry, apiToken));
}

/** Home Assistant marks an ordinary view so it may move an NVR's call, and may yield it. */
function liveViewMark(url: URL): string | undefined {
  const marks = url.searchParams.getAll(LIVE_VIEW_QUERY);
  return marks.length === 1 && LIVE_VIEW_PATTERN.test(marks[0]!) ? marks[0] : undefined;
}

function safeError(error: unknown): string {
  return error instanceof Error ? error.message : "Unexpected gateway error";
}

function requiredInteger(value: unknown): number {
  if (!Number.isSafeInteger(value)) throw new SyntaxError("Expected an integer value");
  return value as number;
}

function requiredBoolean(value: unknown): boolean {
  if (typeof value !== "boolean") throw new SyntaxError("Expected a boolean value");
  return value;
}

/** Recognize Supervisor by its transport peer and ingress routing marker. */
export function isSupervisorIngress(request: Pick<IncomingMessage, "socket" | "headers">): boolean {
  const address = request.socket.remoteAddress;
  const path = request.headers["x-ingress-path"];
  return (address === "172.30.32.2" || address === "::ffff:172.30.32.2")
    && typeof path === "string" && /^\/api\/hassio_ingress\/[A-Za-z0-9_-]+\/?$/.test(path);
}

/** Validate a bearer header without leaking token material in an error path. */
export function isBearerAuthorized(header: string | undefined, expectedToken: string): boolean {
  if (!header?.startsWith("Bearer ")) return false;
  return equalSecret(header.slice(7), expectedToken);
}

/** Create a signed, camera-scoped token for the unauthenticated media URL. */
export function createStreamToken(serial: string, expiresAt: number, apiToken: string): string {
  const signature = createHmac("sha256", apiToken).update(`${serial}.${expiresAt}`).digest("base64url");
  return `${expiresAt}.${signature}`;
}

/** Check a stream token's camera, expiry, and HMAC signature. */
export function validateStreamToken(
  serial: string,
  token: string | null,
  apiToken: string,
  nowSeconds = Math.floor(Date.now() / 1_000),
): boolean {
  if (!token) return false;
  const separator = token.indexOf(".");
  if (separator < 1) return false;
  const expiresAt = Number.parseInt(token.slice(0, separator), 10);
  if (!Number.isSafeInteger(expiresAt)
    || expiresAt < nowSeconds
    || expiresAt > nowSeconds + STREAM_TOKEN_MAX_FUTURE_SECONDS) return false;
  return equalSecret(token, createStreamToken(serial, expiresAt, apiToken));
}

function equalSecret(actual: string, expected: string): boolean {
  const actualBytes = Buffer.from(actual);
  const expectedBytes = Buffer.from(expected);
  return actualBytes.length === expectedBytes.length && timingSafeEqual(actualBytes, expectedBytes);
}

/** What each layout refusal tells the caller, without camera names. */
const LAYOUT_REFUSALS: Readonly<Record<NvrLayoutCallRefusal, string>> = {
  no_cameras: "Choose at least one camera",
  too_many_cameras: "One layout holds up to nine cameras",
  layout_too_small: "The chosen layout has fewer cells than cameras",
  duplicate_camera: "Each camera and lens can appear only once",
  unavailable: "Layouts are unavailable on this NVR",
  not_on_nvr: "A chosen camera is not on this NVR",
  not_stitchable: "A chosen camera or lens can't be shown in a layout",
  call_budget: "The NVR has no free call for the layout",
  busy: "The NVR is busy with controls or other media",
};

const LAYOUT_LENSES = { fixed: 0, movable: 1 } as const;

/** Read a layout request body: a layout name or "auto", and up to nine cameras, each with an optional lens. */
function layoutRequestBody(body: Record<string, unknown>): NvrLayoutRequest {
  const { layout, cells } = body;
  if (Object.keys(body).some(key => key !== "layout" && key !== "cells")) throw new SyntaxError("Unexpected layout field");
  if (layout !== "auto" && (typeof layout !== "string" || !Object.hasOwn(NVR_LAYOUTS, layout))) throw new SyntaxError("Invalid layout");
  if (!Array.isArray(cells) || cells.length > 16) throw new SyntaxError("Invalid layout cells");
  return { layout: layout as NvrLayoutName | "auto", cells: cells.map(cell => {
    if (typeof cell !== "object" || cell === null || Array.isArray(cell)) throw new SyntaxError("Invalid layout cell");
    const { camera, lens } = cell as Record<string, unknown>;
    if (Object.keys(cell).some(key => key !== "camera" && key !== "lens")) throw new SyntaxError("Unexpected layout cell field");
    if (typeof camera !== "string" || !camera || camera.length > 64) throw new SyntaxError("Invalid layout camera");
    if (lens !== undefined && lens !== null && lens !== "fixed" && lens !== "movable") throw new SyntaxError("Invalid layout lens");
    return { camera, lens: lens === "fixed" || lens === "movable" ? LAYOUT_LENSES[lens] : null };
  }) };
}

/** The route's query for a placed layout: its resolved layout and each cell's camera and lens, in cell order. */
function layoutQuery(answer: NvrLayoutAnswer): URLSearchParams {
  return new URLSearchParams({ layout: answer.plan.layout,
    cells: answer.plan.cells.map((cell, index) => `${answer.cameras[index]!}.${cell.sensor}`).join(",") });
}

/** Read a layout route's query back into the request it was signed for. */
function layoutRequestQuery(params: URLSearchParams): NvrLayoutRequest {
  const layout = params.get("layout"), cells = params.get("cells");
  if (params.getAll("layout").length !== 1 || params.getAll("cells").length !== 1 || !layout || !cells
    || !Object.hasOwn(NVR_LAYOUTS, layout)) throw new SyntaxError("Invalid layout route");
  return { layout: layout as NvrLayoutName, cells: cells.split(",").map(cell => {
    const dot = cell.lastIndexOf("."), camera = cell.slice(0, dot), lens = cell.slice(dot + 1);
    if (dot < 1 || (lens !== "0" && lens !== "1")) throw new SyntaxError("Invalid layout route");
    return { camera, lens: lens === "1" ? 1 : 0 };
  }) };
}

/** What a layout route's signature covers: the NVR, and the layout and cells it shows. A plain serial never matches. */
function layoutTokenSubject(serial: string, params: URLSearchParams): string {
  return JSON.stringify([serial, "layout", params.get("layout"), params.get("cells")]);
}
