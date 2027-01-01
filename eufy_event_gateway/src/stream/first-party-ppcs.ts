/**
 * Implements one first-party Eufy PPCS UDP camera session.
 *
 * PPCS is Eufy's peer-to-peer camera transport, not RTSP and not a Home
 * Assistant protocol. This class performs LAN and cloud lookup, `CAM_CHECK`,
 * command-frame reassembly, HomeBase gateway-info decryption, level-two key
 * setup, heartbeat, video-key exchange, H.264 or H.265 Annex-B media output,
 * and bounded camera control writes. It consumes
 * DSK/cipher material prepared by `EufyProvider` and exposes a readable byte
 * stream plus safe counters, so the rest of the gateway never handles PPCS
 * packet layout or camera encryption directly.
 */
import { PpcsVideoTiming, type PpcsVideoTimingSnapshot } from "./ppcs-video-timing.js";
import { PpcsReceiveTimeline, type PpcsReceiveObservation } from "./ppcs-receive-timeline.js";
import { PpcsQueryTrace, type PpcsControlDecodeOutcome } from "./ppcs-query-trace.js";
import { PanTiltAcknowledgementTimeout, type PanTiltController, type PpcsControlTransport, type PanTiltDirection } from "./pan-tilt-controller.js";
import { mergeReplyProtection, PpcsControlReceiptTrace, type PpcsControlReceiptEvidence, type PpcsReplyProtection } from "./ppcs-reply-evidence.js";
import { s340LiveQualityValue } from "../provider/s340-live-quality.js";
import { T8171SessionQuality } from "../provider/t8171-session-quality.js";
import { QuickResponseListError, parseQuickResponseList, validQuickResponseId, type DoorbellQuickResponse } from "../provider/quick-responses.js";
import { t8420ClearLiveRoute, t8420ClearLiveStart } from "./t8420-live.js";
import { createRecordedCipheriv as createCipheriv } from "../diagnostics/raw-crypto.js";
import { createRecordedDecipheriv as createDecipheriv } from "../diagnostics/raw-crypto.js";
import { observeRawSocket, rawSocketConnection } from "../diagnostics/raw-network.js";
import { recordRaw } from "../diagnostics/raw-history.js";
import { e21PreferenceContracts, validateE21Preference, type E21Preference } from "../provider/e21-profile.js";

import { cameraSettingProfile, cameraSettingWireValue, type CameraSettingChange } from "../provider/camera-settings.js";
import { buildT85V0StatusQuery, decodeT85V0StatusReply, T85V0StatusError, type LockKeyReply, type LockStatusFailureDetail, type LockStatusProtection, type T85V0StatusIdentity, type T85V0StatusSummary } from "../provider/t85v0-status.js";
import { buildLockCommand, decodeLockCommandNotice, type LockCommandIdentity, type LockCommand, type LockCommandAnswer } from "../provider/standalone-lock-control.js";
import { buildStandaloneLockStatusQuery, decodeStandaloneLockReply, STANDALONE_LOCK_CHANNEL, type StandaloneLockQuery } from "../provider/standalone-lock-status.js";
import { C31IndexError, summarizeC31Index, validateC31IndexWindow, type C31IndexSummary } from "./c31-recording-index.js";
import { C31ContinuousReader, requireC31ContinuousInterval } from "./c31-continuous-recording.js";
import { CameraInfoReadError, cameraInfoTimeoutReason } from "./camera-info-failure.js";
import { buildS100SirenCommand } from "./s100-siren-command.js";
import { S100SirenTrialError, type S100SirenTrialTransport, type S100SirenFailureStage } from "../provider/s100-siren-trial.js";
import { createECDH, createHmac, generateKeyPairSync, privateDecrypt, randomBytes } from "node:crypto";
import { unwrapAuthenticatedMediaKey } from "../crypto/media-key.js";
import { isE330ManualLightTrialRoute, isL40ManualLightTrialRoute, isStandaloneS340ManualLightTrialRoute, modelControlTrialCommand, type ModelControlRoute, type ModelControlTrial, type AlarmStateTrialResult } from "../provider/model-control-trials.js";
import { validateC31Preference, type C31Preference } from "../provider/c31-preferences.js";
import { createSocket, type RemoteInfo, type Socket } from "node:dgram";
import { PassThrough } from "node:stream";
import { HomeBaseRecordingReader } from "./homebase-recordings.js";
import type { PushRecordingReference } from "../mega/push-recording-reference.js";
import { EventPictureReader, decodeEventPictureReply, decodeLegacyEventPictureReply, type EventPictureSummary } from "./homebase-event-picture.js";
import { EventNameHistoryError, EventNameHistoryReader, eventHistoryCursor, nextEventHistoryDate, type EventNameHistorySummary, type EventNameRecoveryOutcome } from "./homebase-event-names.js";
import { SoloCamRecordingReader, type CameraStoredRecord } from "./stored-recordings.js";
import type { CameraPresetPosition, VideoCodec } from "../domain/types.js";
import { markS340LiveFrameClock, markS340LiveSource } from "./live-frame-clock.js";
import { PpcsAccessUnitAssembler } from "./ppcs-access-unit-assembler.js";
import { C31TalkbackSender, c31TalkbackBody, type C31SpeakerSummary } from "./c31-talkback.js";
import { decodePpcsAac } from "./ppcs-audio.js";
import { ppcsCandidatePorts, ppcsLocalLookupTargets } from "./ppcs-lookup.js";
import { PpcsLookupSocketPool } from "./ppcs-lookup-sockets.js";
import { PpcsMediaStart } from "./ppcs-media-start.js";
import {
  buildOriginalHomeBaseStart, buildOriginalHomeBaseStop, decodeOriginalHomeBaseResult, originalHomeBaseStartCommand,
  selectOriginalHomeBaseSeal, usesOriginalHomeBaseLive, type OriginalHomeBaseKeyReason, type OriginalHomeBaseSeal,
} from "./original-homebase-live.js";
import { decodeSensorContactNotification, decodeSensorMotionNotification, type SensorContactObservation, type SensorMotionObservation } from "./sensor-status-notification.js";

// PPCS wraps command payloads in an XZYH header. The outer F1 D0 UDP envelope,
// the inner D1 data channel, and the XZYH command frame have separate sequence
// fields. Their numeric fields also use different byte orders.
const MAGIC = Buffer.from("XZYH", "ascii");

// An original HomeBase returns 503 when it could not accept a start request yet.
const ORIGINAL_HOMEBASE_BUSY = 503;
const ORIGINAL_HOMEBASE_START_RETRIES = 10;
const ORIGINAL_HOMEBASE_RETRY_MILLISECONDS = 1000;
const ORIGINAL_HOMEBASE_STOP_DRAIN_MILLISECONDS = 300;

// The shared cloud client spaces requests three seconds apart. This leaves time for
// two queued requests and still reserves half the first-frame deadline for the camera.
const ORIGINAL_HOMEBASE_LOOKUP_MILLISECONDS = 10_000;

// These request and response values are observed PPCS wire opcodes. Keeping
// them grouped by direction avoids confusing identical values that have
// different meanings depending on which peer sent them.
const REQ = {
  lookup: Buffer.from([0xf1, 0x26]),
  lookup2: Buffer.from([0xf1, 0x6a]),
  localLookup: Buffer.from([0xf1, 0x30]),
  check: Buffer.from([0xf1, 0x41]),
  ping: Buffer.from([0xf1, 0xe0]),
  pong: Buffer.from([0xf1, 0xe1]),
  data: Buffer.from([0xf1, 0xd0]),
  ack: Buffer.from([0xf1, 0xd1]),
  end: Buffer.from([0xf1, 0xf0]),
} as const;
const RESP = {
  lookupAddr: Buffer.from([0xf1, 0x40]),
  lookupAddr2: Buffer.from([0xf1, 0x82]),
  localLookup: Buffer.from([0xf1, 0x41]),
  camId: Buffer.from([0xf1, 0x42]),
  turnServerCamId: Buffer.from([0xf1, 0x84]),
  ping: Buffer.from([0xf1, 0xe0]),
  pong: Buffer.from([0xf1, 0xe1]),
  data: Buffer.from([0xf1, 0xd0]),
} as const;

// The byte after D1 separates command data from camera video while both travel
// inside the same outer F1 D0 PPCS transport packet.
const DATA = { data: Buffer.from([0xd1, 0]), video: Buffer.from([0xd1, 1]) } as const;
const ATTACHED_MEDIA_STALL_MILLISECONDS = 10_000;
const ATTACHED_MEDIA_RESTART_DELAY_MILLISECONDS = 250;
const FIRST_VIDEO_FRAME_TIMEOUT_MILLISECONDS = 20_000;
const CONTROL_TIMEOUT_MILLISECONDS = 10_000;

/** Standalone Wi-Fi locks put this int32 where a cipher identifier belongs when they offer no level-two key. */
const LEVEL_TWO_REFUSED = -103;

/** A framed lock holds a newer sequence than the query carried. */
const LOCK_SEQUENCE_REFUSED = -151;

/** Pause observed to separate an answered first query from an acknowledged but ignored one. */
const STANDALONE_LOCK_SETTLE_MILLISECONDS = 1_500;

/**
 * Wait this long for a classic lock's key answer before asking anyway. Working
 * clients of the T8520 give up on that answer after 1.45 to 5 seconds.
 */
const CLASSIC_LOCK_KEY_WAIT_MILLISECONDS = 5_000;

/** Allow a sleeping lock radio to answer while two attempts still fit the 45-second session. */
const STANDALONE_LOCK_REPLY_MILLISECONDS = 12_000;

/** Time for a bolt to finish moving and report its result. */
const LOCK_COMMAND_MILLISECONDS = 20_000;
const LOOKUP_RETRY_MILLISECONDS = 1_000;
const PPCS_RECEIVE_BUFFER_BYTES = 1024 * 1024;
const PPCS_SEQUENCE_LOOKBACK = 0x8000;
const PPCS_STALE_RETRANSMIT_DEPTH = 1024;
const ANNEX_B_START_CODE = Buffer.from([0, 0, 0, 1]);
const MAX_NAL_UNIT_BYTES = 16 * 1024 * 1024;

/** Stable terminal states retained for stream-close diagnostics. */
type PpcsStreamCloseReason = "client_stop" | "first_frame_timeout" | "media_stall" | "max_duration" | "replaced" | "start_failed";

/**
 * Decide whether a HomeBase-attached camera needs its full media start sent again.
 *
 * A HomeBase has no lightweight media keepalive for a child channel. Repeating
 * its start while normalized frames are still arriving resets that channel,
 * so a reassert is limited to startup without output and a genuine media stall.
 */
export function needsAttachedMediaReassert(
  lastDeliveredFrameAt: number | null,
  now: number,
): boolean {
  return lastDeliveredFrameAt === null || now - lastDeliveredFrameAt >= ATTACHED_MEDIA_STALL_MILLISECONDS;
}

/**
 * Choose one bounded recovery action after an attached stream has delivered media.
 *
 * Startup keeps its existing retries until the first-frame timeout owns the
 * failure. After real output, one stop/start reassert gets a full stall window
 * to recover. A second silent window ends the source so its viewer can decide
 * whether to open a fresh session.
 */
export function attachedMediaStallRecoveryAction(
  lastDeliveredFrameAt: number | null,
  lastReassertAt: number | null,
  now: number,
): "reassert" | "wait" | "close" | null {
  if (!needsAttachedMediaReassert(lastDeliveredFrameAt, now)) return null;
  if (lastDeliveredFrameAt === null) return "reassert";
  if (lastReassertAt === null || lastDeliveredFrameAt >= lastReassertAt) return "reassert";
  return now - lastReassertAt >= ATTACHED_MEDIA_STALL_MILLISECONDS ? "close" : "wait";
}

/** Return whether the stream has parameter sets and a viewer-supported random-access NAL. */
export function hasDecoderReadyKeyframe(
  codec: "h264" | "h265" | "unknown",
  nalTypes: readonly number[],
): boolean {
  if (codec === "h264") return nalTypes.includes(7) && nalTypes.includes(8) && nalTypes.includes(5);
  if (codec === "h265") {
    return nalTypes.includes(32)
      && nalTypes.includes(33)
      && nalTypes.includes(34)
      && nalTypes.some((type) => type >= 19 && type <= 21);
  }
  return false;
}

/** Reissue a standalone start during startup or after normalized media stalls. */
export function needsStandaloneMediaReassert(
  homeBaseAttached: boolean,
  lastDeliveredFrameAt: number | null,
  now: number,
): boolean {
  return !homeBaseAttached && needsAttachedMediaReassert(lastDeliveredFrameAt, now);
}

/**
 * Decide whether a decoded HomeBase media command belongs to the camera this session requested.
 *
 * A HomeBase can multiplex children over one peer route. Foreign video must not be sent to this
 * camera's consumer or settle its media-start retry: doing either leaves the requested channel
 * starved while another camera's frames continue to arrive.
 */
export function acceptsAttachedCameraMedia(command: number, frameChannel: number, requestedChannel: number): boolean {
  return command !== 1300 || frameChannel === requestedChannel;
}

/**
 * Limit clear AAC to admitted models, their requested channel and media lifecycle.
 * Attached SoloCam E30 (T8171) routes may use assigned channels. Direct routes use zero, and
 * S220 additionally requires its exact reported device type.
 * Indoor Cam E30 requires a direct channel-zero route with both camera and station reporting T8417/type 105.
 * T8210 requires type 7 and its HomeBase 3 parent, or the receive-only HB2 trial.
 * The HB2 trial also admits exact T8140-Z/type 14 through T8010/type 0.
 * T8113-Z requires type 8 and its observed HomeBase 2 or 3 parent.
 * Plain T8113 requires type 8, HomeBase 2/type 0 and child channel 0..31.
 * The E210 trial requires exact type 46, an HB3/type-18 parent and channel 0..31.
 * Payload validation and protection checks remain with the owning session.
 */
export function acceptsSoloCamAudio(cameraModel: string, homeBaseAttached: boolean, requestedChannel: number,
  frameChannel: number, purpose: string | undefined, cameraDeviceType?: number | null, stationModel?: string, stationDeviceType?: number | null): boolean {
  return (cameraModel === "T8171" || (["T817L", "T8354"].includes(cameraModel) && !homeBaseAttached)
    || (cameraModel === "T8134" && cameraDeviceType === 63 && !homeBaseAttached)
    || (cameraModel === "T8442" && cameraDeviceType === 46 && homeBaseAttached
      && stationModel === "T8030" && stationDeviceType === 18 && requestedChannel <= 31
      && (purpose === undefined || purpose === "media"))
    || (cameraModel === "T8210" && cameraDeviceType === 7 && homeBaseAttached && stationModel === "T8030")
    || (homeBaseAttached && stationModel === "T8010" && stationDeviceType === 0 && requestedChannel <= 31
      && ((cameraModel === "T8210" && cameraDeviceType === 7) || (cameraModel === "T8140-Z" && cameraDeviceType === 14))
      && (purpose === undefined || purpose === "media"))
    || ((cameraModel === "T8113-Z" || cameraModel === "T8113") && cameraDeviceType === 8 && homeBaseAttached
      && (cameraModel !== "T8113" || stationModel === "T8010" && stationDeviceType === 0 && requestedChannel <= 31)
      && (stationModel === "T8010" || stationModel === "T8030"))
    || (cameraModel === "T8417" && cameraDeviceType === 105 && !homeBaseAttached
      && stationModel === "T8417" && stationDeviceType === 105))
    && Number.isSafeInteger(requestedChannel) && requestedChannel >= 0
    && frameChannel === requestedChannel && (homeBaseAttached || requestedChannel === 0) && purpose !== "control" && purpose !== "passive";
}

/**
 * Build the JSON value encrypted inside a HomeBase media start or stop.
 *
 * Command 1003 starts a child camera and must advertise the session's RSA
 * modulus so the camera can wrap its media key. The app's attached live
 * selector is 2. The exact reported T8171/type-88 route through HomeBase 3
 * instead uses its app-observed single-camera descriptor and selector 0.
 * Its stop includes the child channel and a fresh transaction. Other stops
 * retain the empty payload. The caller owns route admission and applies
 * level-two encryption afterwards. Frame-level codec detection remains downstream.
 */
export function buildAttachedMediaControlValue(
  command: 1003 | 1004,
  channel: number,
  accountId: string,
  publicKey?: string,
  route?: AttachedMediaControlRoute,
): Buffer {
  if (command === 1003 && !publicKey) throw new Error("Attached media start requires an RSA public key");
  const nativeT8171 = usesT8171AttachedMediaProfile(channel, route);
  return Buffer.from(JSON.stringify({
    account_id: accountId,
    cmd: command,
    mChannel: channel,
    mValue3: nativeT8171 && command === 1004 ? 0 : command,
    payload: command === 1003
      ? nativeT8171 ? {
          streamtype: 0,
          camera_type: 0,
          entrytype: 0,
          accountId,
          chn_list: [{ cameraType: 0, chn: channel, index: 0, sensor: 0 }],
          view_mode: -1,
          extValue: 1000,
          ClientOS: "ANDROID",
          station_video_type: 0,
          audio_chn: channel,
          pip_cord: "",
          stitch_mode: 1,
          key: publicKey,
        } : {
          ClientOS: "Android",
          accountId,
          camera_type: 0,
          entrytype: 0,
          key: publicKey,
          streamtype: 2,
        }
      : nativeT8171 ? { channel, transaction: String(Date.now()) } : {},
  }));
}

/**
 * Reported identity and topology supplied by the owning provider for media framing.
 * These facts select only a qualified request shape. They do not discover a peer,
 * authorize a camera, or change persistent device settings.
 */
export interface AttachedMediaControlRoute {
  readonly cameraModel?: string;
  readonly cameraDeviceType?: number | null;
  readonly stationModel?: string;
  readonly homeBaseAttached?: boolean;
}

/** Select the current app's exact type-88 T8171 single-camera HomeBase 3 route. */
function usesT8171AttachedMediaProfile(channel: number, route?: AttachedMediaControlRoute): boolean {
  return channel === 1 && route?.homeBaseAttached === true && route.cameraModel === "T8171"
    && route.cameraDeviceType === 88 && route.stationModel === "T8030";
}

/** Select the app-observed type-7 T8210 station-heartbeat route on HomeBase 3. */
function usesT8210StationHeartbeatProfile(route: AttachedMediaControlRoute): boolean {
  return route.homeBaseAttached === true && route.cameraModel === "T8210"
    && route.cameraDeviceType === 7 && route.stationModel === "T8030";
}

/**
 * A T8420X behind HomeBase 3 uses the app's attached `single_no_ext` live open:
 * a 1700 sub-command 1000 body without extValue, sent on the station's session
 * with the camera's channel, level-two encrypted. Its stop is the app's `bare`
 * 1004 (channel only) instead of the default 1350 payload.
 */
export function usesT8420XAttachedMediaProfile(route: { readonly cameraModel?: string; readonly cameraDeviceType?: number | null; readonly stationModel?: string; readonly stationDeviceType?: number | null }): boolean {
  return route.cameraModel === "T8420X" && route.cameraDeviceType === 3
    && route.stationModel === "T8030" && route.stationDeviceType === 18;
}

/** Limit the independently authenticated direct stop to its observed child route. */
function usesT8210DirectMediaStop(channel: number, route: AttachedMediaControlRoute): boolean {
  return channel === 4 && usesT8210StationHeartbeatProfile(route);
}

/** Build the encrypted direct stop command required by a T8010 HomeBase 2. */
export function buildLegacyAttachedMediaStopPayload(channel: number, key: Buffer): Buffer {
  const value = Buffer.alloc(4);
  value.writeUInt32LE(channel, 0);
  return rawPayload(encryptLevel1(value, key), channel, 1, [1, 0], 0);
}

/** Read the camera channel from the current 16-byte PPCS command header. */
export function ppcsFrameChannel(frame: Buffer): number | null {
  return frame.length >= 16 && frame.subarray(0, 4).equals(MAGIC) ? (frame[12] ?? null) : null;
}

/** Return the bytes to retain when a command stream ends part-way through its next XZYH header. */
export function ppcsPartialCommandPrefix(data: Buffer): Buffer | undefined {
  if (data.length === 0 || data.length >= 16) return undefined;
  if (data.length >= MAGIC.length && data.subarray(0, MAGIC.length).equals(MAGIC)) {
    return Buffer.from(data);
  }
  const limit = Math.min(data.length, MAGIC.length);
  for (let length = limit; length > 0; length -= 1) {
    if (data.subarray(data.length - length).equals(MAGIC.subarray(0, length))) {
      return Buffer.from(data.subarray(data.length - length));
    }
  }
  return undefined;
}

/** Find a complete command header after discarded bytes in one PPCS data body. */
export function ppcsCommandMagicOffset(data: Buffer): number {
  return data.indexOf(MAGIC);
}

/** Classify a 16-bit PPCS datagram sequence relative to the last accepted value. */
export function ppcsSequenceDisposition(
  previous: number | null,
  current: number,
): "first" | "next" | "gap" | "duplicate" | "stale" | "restart" {
  if (previous === null) return "first";
  const advance = (current - previous) & 0xffff;
  if (advance === 0) return "duplicate";
  if (advance > PPCS_SEQUENCE_LOOKBACK) {
    return 0x10000 - advance > PPCS_STALE_RETRANSMIT_DEPTH ? "restart" : "stale";
  }
  return advance === 1 ? "next" : "gap";
}

/** Inbound datagrams retained while one independently sequenced channel waits for a hole. */
interface PpcsReorderChannel {
  last: number;
  held: Map<number, Buffer>;
  bytes: number;
  timer?: ReturnType<typeof setTimeout> | undefined;
}

/** Session-local numeric evidence; no packet bodies or peer identities are retained. */
interface PpcsSequenceEvidence {
  receivedFirst: number;
  receivedLast: number;
  receivedCount: number;
  acceptedFirst: number | null;
  acceptedLast: number | null;
  acceptedCount: number;
  staleFirst: number | null;
  staleLast: number | null;
  staleCount: number;
  staleBehindMin: number | null;
  staleBehindMax: number | null;
  previousBehind: number | null;
  advancingRun: number;
  contiguousRun: number;
  maxAdvancingRun: number;
  maxContiguousRun: number;
}

/**
 * Delivers PPCS datagrams in channel sequence order before command reassembly.
 *
 * One session owns this buffer and closes it before releasing its UDP socket.
 * Missing packets normally get 250 ms. The owning session may select a
 * longer video-channel wait for a qualified late-repair route. These
 * policies retain at most 128 packets or 2 MiB per channel. Expiry discards
 * the partial command through `onSkip` before delivering the earliest successor. Acknowledgements remain the
 * session's responsibility, including duplicates and retransmissions.
 */
export class PpcsDatagramReorderBuffer {
  readonly #channels = new Map<number, PpcsReorderChannel>();
  readonly #evidence = new Map<number, PpcsSequenceEvidence>();
  #closed = false;

  /**
   * Own callbacks and a fixed video repair policy until close.
   *
   * @param videoRepairWaitMilliseconds Select 1000 or 2000 only for a
   * source-qualified media route. Control channels always retain 250 ms.
   */
  constructor(
    private readonly deliver: (data: Buffer, type: number, sequence: number) => void,
    private readonly onSkip: (type: number, reason: "gap" | "restart") => void,
    private readonly onRepeat: (reason: "duplicate" | "stale") => void,
    private readonly videoRepairWaitMilliseconds: 250 | 1000 | 2000 = 250,
    private readonly startsAtZero = false,
  ) {}

  /** Accept an acknowledged packet, retaining successors until missing data arrives or expires. */
  push(data: Buffer, sequence: number, type: number): void {
    if (this.#closed) return;
    let channel = this.#channels.get(type);
    if (!channel && this.startsAtZero) {

      // Seeding just before zero holds an early successor until the first datagram arrives.
      channel = { last: 0xffff, held: new Map(), bytes: 0 };
      this.#channels.set(type, channel);
    }
    this.#recordArrival(type, sequence, channel?.last ?? null);
    if (!channel) {
      channel = { last: sequence, held: new Map(), bytes: 0 };
      this.#channels.set(type, channel);
      this.#deliver(data, sequence, type);
      return;
    }
    const disposition = ppcsSequenceDisposition(channel.last, sequence);
    if (disposition === "duplicate" || disposition === "stale") {
      this.onRepeat(disposition);
      return;
    }
    if (disposition === "restart") {
      this.#clearTimer(channel);
      channel.held.clear();
      channel.bytes = 0;
      this.onSkip(type, "restart");
      channel.last = sequence;
      this.#deliver(data, sequence, type);
      return;
    }
    if (disposition === "next") {
      channel.last = sequence;
      this.#deliver(data, sequence, type);
      this.#drain(type, channel);
      return;
    }
    if (channel.held.has(sequence)) {
      this.onRepeat("duplicate");
      return;
    }
    channel.held.set(sequence, Buffer.from(data));
    channel.bytes += data.length;
    if (channel.held.size >= 128 || channel.bytes >= 2 * 1024 * 1024) {
      this.#abandonHole(type, channel);
    } else {
      this.#arm(type, channel);
    }
  }

  /** Cancel all gap waits and release retained bytes, preventing delivery after session shutdown. */
  close(): void {
    this.#closed = true;
    for (const channel of this.#channels.values()) this.#clearTimer(channel);
    this.#channels.clear();
    this.#evidence.clear();
  }

  /**
   * Return at most eight sorted channels of arrival and delivery evidence.
   * Stale runs describe possible numbering resets, not proof of a reset.
   * Shutdown releases this evidence; the owning session freezes its last copy.
   */
  diagnostics(): string {
    const channels = [...this.#evidence.entries()].sort(([a], [b]) => a - b);
    const summaries = channels.slice(0, 8).map(([type, value]) => (
      `t${type}:rx=${value.receivedFirst}-${value.receivedLast}/${value.receivedCount}`
      + `,ac=${value.acceptedFirst ?? "-"}-${value.acceptedLast ?? "-"}/${value.acceptedCount}`
      + `,st=${value.staleFirst ?? "-"}-${value.staleLast ?? "-"}/${value.staleCount}`
      + `,behind=${value.staleBehindMin ?? "-"}-${value.staleBehindMax ?? "-"}`
      + `,run=${value.maxAdvancingRun}/${value.maxContiguousRun}`
    ));
    if (channels.length > 8) summaries.push(`omitted=${channels.length - 8}`);
    return summaries.join("|") || "none";
  }

  #validSequence(type: number, sequence: number): boolean {
    return Number.isInteger(type) && type >= 0 && type <= 255
      && Number.isInteger(sequence) && sequence >= 0 && sequence <= 65535;
  }

  #recordArrival(type: number, sequence: number, previous: number | null): void {
    if (!this.#validSequence(type, sequence)) return;
    let evidence = this.#evidence.get(type);
    if (!evidence) {
      evidence = {
        receivedFirst: sequence, receivedLast: sequence, receivedCount: 0,
        acceptedFirst: null, acceptedLast: null, acceptedCount: 0,
        staleFirst: null, staleLast: null, staleCount: 0,
        staleBehindMin: null, staleBehindMax: null, previousBehind: null,
        advancingRun: 0, contiguousRun: 0, maxAdvancingRun: 0, maxContiguousRun: 0,
      };
      this.#evidence.set(type, evidence);
    }
    evidence.receivedLast = sequence;
    evidence.receivedCount++;
    if (previous === null || !this.#validSequence(type, previous)
      || ppcsSequenceDisposition(previous, sequence) !== "stale") {
      evidence.previousBehind = null;
      evidence.advancingRun = evidence.contiguousRun = 0;
      return;
    }
    const behind = (previous - sequence) & 0xffff;
    evidence.staleFirst ??= sequence;
    evidence.staleLast = sequence;
    evidence.staleCount++;
    evidence.staleBehindMin = Math.min(evidence.staleBehindMin ?? behind, behind);
    evidence.staleBehindMax = Math.max(evidence.staleBehindMax ?? behind, behind);
    evidence.advancingRun = evidence.previousBehind !== null && behind < evidence.previousBehind
      ? evidence.advancingRun + 1 : 1;
    evidence.contiguousRun = evidence.previousBehind !== null && behind === evidence.previousBehind - 1
      ? evidence.contiguousRun + 1 : 1;
    evidence.maxAdvancingRun = Math.max(evidence.maxAdvancingRun, evidence.advancingRun);
    evidence.maxContiguousRun = Math.max(evidence.maxContiguousRun, evidence.contiguousRun);
    evidence.previousBehind = behind;
  }

  #deliver(data: Buffer, sequence: number, type: number): void {
    const evidence = this.#validSequence(type, sequence) ? this.#evidence.get(type) : undefined;
    if (evidence) {
      evidence.acceptedFirst ??= sequence;
      evidence.acceptedLast = sequence;
      evidence.acceptedCount++;
    }
    this.deliver(data, type, sequence);
  }

  #clearTimer(channel: PpcsReorderChannel): void {
    if (channel.timer) clearTimeout(channel.timer);
    channel.timer = undefined;
  }

  #arm(type: number, channel: PpcsReorderChannel): void {
    if (channel.timer || channel.held.size === 0) return;
    channel.timer = setTimeout(() => {
      channel.timer = undefined;
      this.#abandonHole(type, channel);
    }, type === 1 ? this.videoRepairWaitMilliseconds : 250);
    channel.timer.unref?.();
  }

  #drain(type: number, channel: PpcsReorderChannel): void {
    this.#clearTimer(channel);
    while (!this.#closed) {
      const next = (channel.last + 1) & 0xffff;
      const data = channel.held.get(next);
      if (!data) break;
      channel.held.delete(next);
      channel.bytes -= data.length;
      channel.last = next;
      this.#deliver(data, next, type);
    }
    if (!this.#closed) this.#arm(type, channel);
  }

  #abandonHole(type: number, channel: PpcsReorderChannel): void {
    this.#clearTimer(channel);
    const earliest = [...channel.held.keys()].sort(
      (a, b) => ((a - channel.last) & 0xffff) - ((b - channel.last) & 0xffff),
    )[0];
    if (earliest === undefined || this.#closed) return;
    this.onSkip(type, "gap");
    channel.last = (earliest - 1) & 0xffff;
    this.#drain(type, channel);
  }
}

/**
 * Decode one legacy PPCS video frame using only the key carried by that frame.
 *
 * Encrypted frames wrap a fresh AES key ahead of their media bytes. Plaintext
 * frames must never inherit that key: HomeBase streams can switch between the
 * two forms, and decrypting a later plaintext frame corrupts valid Annex-B.
 */
export function decodePpcsVideoFrame(
  frame: Buffer,
  signCode: number,
  unwrapKey: (wrapped: Buffer) => Buffer | undefined,
): Buffer | undefined {
  return decodeLegacyPpcsVideoFrame(frame, signCode, unwrapKey).data;
}

/** Privacy-safe structural reason a PPCS media frame could not be decoded. */
export type PpcsVideoFrameDecodeFailure =
  | "short-frame"
  | "clear-length"
  | "authenticated-short"
  | "legacy-length"
  | "legacy-key-unwrap"
  | "legacy-key-unavailable"
  | "legacy-key-size"
  | "legacy-decrypt";

interface LegacyPpcsVideoFrameDecodeResult {
  readonly data?: Buffer;
  readonly failure?: PpcsVideoFrameDecodeFailure;
}

/** Decode legacy media while retaining only a bounded structural failure reason. */
function decodeLegacyPpcsVideoFrame(
  frame: Buffer,
  signCode: number,
  unwrapKey: (wrapped: Buffer) => Buffer | undefined,
): LegacyPpcsVideoFrameDecodeResult {
  if (frame.length < 22) return { failure: "short-frame" };
  const length = frame.readUInt32LE(0);
  if (signCode <= 0 || length < 128) {
    if (frame.length < 22 + length) return { failure: "clear-length" };
    return { data: frame.subarray(22, 22 + length) };
  }

  // Direct cameras have reported declarations for media bytes, metadata plus
  // media, the complete signed frame, and values beyond the outer frame. The
  // XZYH transport boundary is authoritative when a declaration overruns it.
  if (frame.length < 151 + 128) return { failure: "legacy-length" };
  const legacyMediaEnd = 151 + length;
  const mediaEnd = frame.length >= legacyMediaEnd
    ? legacyMediaEnd
    : frame.length;
  let key: Buffer | undefined;
  try {
    key = unwrapKey(frame.subarray(22, 150));
  } catch {
    return { failure: "legacy-key-unwrap" };
  }
  if (!key) return { failure: "legacy-key-unavailable" };
  if (key.length !== 16 && key.length !== 32) return { failure: "legacy-key-size" };
  try {
    const encrypted = frame.subarray(151, 151 + 128);
    const clear = decryptEcb(encrypted, key);
    return { data: Buffer.concat([clear, frame.subarray(151 + 128, mediaEnd)]) };
  } catch {
    return { failure: "legacy-decrypt" };
  }
}

/** Result of decoding a video payload, including the wire protection that succeeded. */
export interface DecodedPpcsVideoFrame {
  readonly data: Buffer;
  readonly protection: "clear" | "rsa-ecb" | "ecc-gcm";
}

/**
 * Decode both legacy RSA-wrapped media and authenticated ECC-wrapped media.
 *
 * The session owns one instance for the life of a stream because authenticated
 * delta frames reuse the media key established by the most recent keyframe.
 * The ECC private key arrives during HomeBase level-two negotiation, before the
 * attached-camera media request is sent.
 */
export class PpcsVideoFrameDecoder {
  #eccPrivateKey: Buffer | null = null;
  #mediaKey: Buffer | null = null;
  #lastFailure: PpcsVideoFrameDecodeFailure | null = null;

  /** Create a decoder around the session's legacy RSA unwrap operation. */
  constructor(private readonly unwrapLegacyKey: (wrapped: Buffer) => Buffer | undefined) {}

  /** Return the structural reason the most recent decode failed, without media or key data. */
  get lastFailure(): PpcsVideoFrameDecodeFailure | null {
    return this.#lastFailure;
  }

  /** Replace the camera key used for authenticated media and forget any prior stream key. */
  setEccPrivateKey(value: string): void {
    const key = Buffer.from(value, "hex");
    this.#eccPrivateKey = key.length === 32 ? key : null;
    this.#mediaKey = null;
  }

  /** Authenticate the recording audio envelope using the most recently authenticated video media key. */
  decodeRecordingAudio(frame: Buffer): Buffer | null {
    if (!this.#mediaKey || frame.length < 44 || frame[5] !== 0 || frame.readUInt32LE(0) !== frame.length - 44) return null;
    try {
      const decipher = createDecipheriv("aes-256-gcm", this.#mediaKey, frame.subarray(32, 44));
      decipher.setAAD(Buffer.from("eufy security"));
      decipher.setAuthTag(frame.subarray(16, 32));
      const clear = Buffer.concat([decipher.update(frame.subarray(44)), decipher.final()]);
      return decodePpcsAac(Buffer.concat([frame.subarray(0, 16), clear]));
    } catch { return null; }
  }

  /**
   * Decode one command-1300 payload for access-unit reassembly.
   *
   * Successfully unwrapped legacy chunks may begin mid-NAL, so framing is
   * deliberately left to the assembler and stream normalizer. Short signed
   * frames remain authenticated-only because they cannot carry the legacy
   * 128-byte encrypted prefix.
   */
  decode(frame: Buffer, signCode: number, legacyOnly = false): DecodedPpcsVideoFrame | undefined {
    this.#lastFailure = null;
    if (legacyOnly) {

      // Original HomeBases have no GCM media. Their signed frames under 128 bytes are clear.
      const result = decodeLegacyPpcsVideoFrame(frame, signCode, this.unwrapLegacyKey);
      this.#lastFailure = result.failure ?? null;
      const clear = signCode <= 0 || frame.readUInt32LE(0) < 128;
      return result.data ? { data: result.data, protection: clear ? "clear" : "rsa-ecb" } : undefined;
    }
    if (signCode <= 0) {
      const result = decodeLegacyPpcsVideoFrame(frame, signCode, this.unwrapLegacyKey);
      this.#lastFailure = result.failure ?? null;
      return result.data ? { data: result.data, protection: "clear" } : undefined;
    }

    const authenticated = this.#decodeAuthenticated(frame);
    if (authenticated) return { data: authenticated, protection: "ecc-gcm" };

    // A short signed frame cannot carry the legacy 128-byte encrypted prefix.
    // Falling through after failed GCM authentication would emit its envelope as video.
    if (frame.length >= 4 && frame.readUInt32LE(0) < 128) {
      this.#lastFailure = "authenticated-short";
      return undefined;
    }
    const legacy = decodeLegacyPpcsVideoFrame(frame, signCode, this.unwrapLegacyKey);
    this.#lastFailure = legacy.failure ?? null;
    return legacy.data ? { data: legacy.data, protection: "rsa-ecb" } : undefined;
  }

  /**
   * Authenticate and decrypt the ECC-GCM media form used by newer HomeBases.
   *
   * Keyframes carry a fresh ECIES-wrapped media key. Delta frames omit that
   * envelope and reuse the last authenticated key, so the decoder owns it for
   * the session lifetime. A key from a keyframe is committed only after GCM
   * authentication succeeds, preventing a damaged frame from poisoning every
   * later delta frame.
   */
  #decodeAuthenticated(frame: Buffer): Buffer | undefined {
    if (!this.#eccPrivateKey || frame.length < 179) return undefined;
    const keyframe = ((frame[4] ?? 0) & 1) === 1;
    const candidateKey = keyframe
      ? unwrapAuthenticatedMediaKey(frame.subarray(22, 151), this.#eccPrivateKey)
      : this.#mediaKey;
    if (!candidateKey) return undefined;

    try {
      const decipher = createDecipheriv("aes-256-gcm", candidateKey, frame.subarray(167, 179));
      decipher.setAAD(Buffer.from("eufy security", "utf8"));
      decipher.setAuthTag(frame.subarray(151, 167));
      const data = Buffer.concat([decipher.update(frame.subarray(179)), decipher.final()]);
      if (keyframe) this.#mediaKey = candidateKey;
      return data.length > 0 ? data : undefined;
    } catch {
      return undefined;
    }
  }
}

/**
 * The T8420X hardware variant's app handler opens live with sub-command 1000
 * and no extValue field: an exact recipe match of the eufy app's
 * `openLiveStream1700` single open, verified against the app build's handler
 * table. Its body carries no extValue, streamtype 0, and none of the extra
 * msg_id/timestamp/transaction fields the generic standalone contract adds.
 */
export function buildT8420XLiveStartValue(channel: number, accountId: string, publicKey: string): string {
  if (accountId.length === 0 || publicKey.length === 0) throw new Error("T8420X live start requires account and key");
  return JSON.stringify({ commandType: 1000, data: {
    cmd: 1000, mChannel: channel, account_id: accountId, mValueStrSub: accountId,
    mValue3: 0, mValue5: 0, restore: 0, video_type: 12, encryptkey: publicKey,
    entrytype: 0, accountId, camera_type: 0, ivalue: 1, streamtype: 0,
  } });
}

/**
 * Serialize a standalone live request before the session applies encryption.
 *
 * The standalone T8422 and T8423 contracts omit the optional extension value.
 * T8422 inventory can report either casing for the same model.
 * Other models retain the existing extension until their own contract is
 * established. Attached-camera lifecycle commands use a separate builder.
 */
export function buildStandaloneLiveStartValue(
  model: string, channel: number, accountId: string, publicKey: string, timestamp: number,
): string {
  if (model === "T8420X") return buildT8420XLiveStartValue(channel, accountId, publicKey);
  return JSON.stringify({ commandType: 1000, data: {
    cmd: 1000, account_id: accountId, accountId,
    mValueStrSub: accountId, mChannel: channel, mValue3: 0, mValue5: 0,
    msg_id: 1, camera_type: 0, entrytype: 0,
    extValue: model.toUpperCase() === "T8422" || model === "T8423" ? undefined : 1000,
    ivalue: 1, restore: 0, streamtype: 2, video_type: 12,
    timestamp, transaction: `${timestamp}`, encryptkey: publicKey,
  } });
}

/**
 * Serialize the clear live-start request used by an exact standalone T8200.
 *
 * This deliberately excludes fields from newer standalone-camera contracts.
 * A working official-client exchange sent this minimal shape once and received
 * video immediately, without first negotiating a control-session key.
 */
export function buildT8200LiveStartValue(
  accountId: string,
  publicKey: string,
  timestamp: number,
): string {
  if (accountId.length === 0) throw new Error("T8200 live start requires an account identifier");
  if (publicKey.length === 0) throw new Error("T8200 live start requires a public key");
  if (!Number.isSafeInteger(timestamp) || timestamp < 0) {
    throw new Error("T8200 live-start timestamp must be a non-negative whole number");
  }
  return JSON.stringify({ commandType: 1000, data: {
    accountId,
    camera_type: 0,
    encryptkey: publicKey,
    entrytype: 0,
    msg_id: 3,
    streamtype: 1,
    timestamp,
  } });
}

/**
 * Wrap an exact T8200 live-start value in its observed clear command envelope.
 *
 * Channel zero, sign code zero, and stream identifier 13 are part of this
 * model-specific wire contract rather than generic PPCS defaults.
 */
export function buildT8200LiveStartPayload(value: string): Buffer {
  return rawPayload(Buffer.from(value), 0, 0, [1, 0], 13);
}

/**
 * Build the level-one control payload that starts a standalone camera stream.
 *
 * The encrypted JSON is labelled with sign code 1 and frame type 11 so the
 * camera decrypts it as its own-session START_LIVE command. A standalone peer
 * that later negotiates level two switches to the separate frame-type-10 form.
 */
export function buildStandaloneLiveStartPayload(value: string, channel: number, key: Buffer): Buffer {
  return buildStandaloneJsonControlPayload(value, channel, key, 11);
}

/**
 * Build the negotiated level-two START_LIVE payload used by a standalone peer.
 *
 * Direct cameras can advertise their session key after accepting an initial
 * level-one start. Reissuing this frame type lets the camera bind the stream to
 * that negotiated session instead of replaying the legacy start indefinitely.
 */
export function buildStandaloneLevel2LiveStartPayload(
  value: string,
  channel: number,
  key: Buffer,
  sequence: number,
): Buffer {
  return rawPayload(encryptLevel2(Buffer.from(value), key, sequence), channel, 8, [8, 0], 10);
}

/** Seal an admitted trial using its native JSON or binary payload family, with no key fallback. */
export function buildModelControlTrialPayload(
  request: ModelControlTrial, route: ModelControlRoute, accountId: string, legacyKey: Buffer,
  level2Key: Buffer | null, sequence: number, transaction: number,
): { readonly command: number; readonly payload: Buffer } {
  const frame = modelControlTrialCommand(request, route, accountId, transaction);
  if (request.action === "manualLight" && isE330ManualLightTrialRoute(route)) {
    return { command: frame.command, payload: buildStandaloneCameraLightBody(route.channel!, request.enabled, accountId, legacyKey) };
  }
  const standaloneS340Light = request.action === "manualLight" && isStandaloneS340ManualLightTrialRoute(route);
  if (frame.command === 1403 || frame.command === 1350 || route.homeBaseAttached || standaloneS340Light) {
    if (!level2Key || level2Key.length !== 32) throw new Error("Model control trial requires negotiated level-two encryption");
    const plain = typeof frame.value === "boolean" ? buildCameraEnableBody(route.channel!, frame.value ? 1 : 0, accountId) : Buffer.from(frame.value);
    return { command: frame.command, payload: rawPayload(encryptLevel2(plain, level2Key, sequence), route.channel!, 8, [8, 0], 0) };
  }
  return { command: frame.command, payload: buildStandaloneJsonControlPayload(String(frame.value), route.channel!, legacyKey) };
}

/** Encrypted, ephemeral command built only for the exact standalone S100 trial. */
export interface S100SirenTrialFrame {
  readonly command: 1201 | 1202;
  readonly wireChannel: 0 | 255;
  readonly stage: "start" | "primary_stop" | "secondary_stop";
  readonly payload: Buffer;
}

/**
 * Preflight and seal every frame before a send. Start reserves three distinct
 * low-byte counters, stop reserves two. This intentionally retains the existing
 * negotiated envelope and does not claim full native counter initialization parity.
 */
export function buildS100SirenTrialFrames(
  route: ModelControlRoute, enabled: boolean, key: Buffer | null, sequence: number,
): readonly S100SirenTrialFrame[] {
  let primary: ReturnType<typeof buildS100SirenCommand>;
  try { primary = buildS100SirenCommand(route, enabled); }
  catch (error) { throw error instanceof S100SirenTrialError ? error : new S100SirenTrialError(["session_identity"]); }
  if (!key || key.length !== 32) throw new S100SirenTrialError(["session_cipher"]);
  if (!Number.isInteger(sequence) || sequence < 0 || sequence > (enabled ? 253 : 254)) {
    throw new S100SirenTrialError(["session_counter"]);
  }
  const seal = (command: 1201 | 1202, wireChannel: 0 | 255, stage: S100SirenTrialFrame["stage"], body: Uint8Array): S100SirenTrialFrame =>
    ({ command, wireChannel, stage, payload: rawPayload(encryptLevel2(Buffer.from(body), key, sequence++), wireChannel, 8, [8, 0], 0) });
  return [
    ...(enabled ? [seal(1201, 255, "start", primary.body)] : []),
    seal(1201, 255, "primary_stop", buildS100SirenCommand(route, false).body),
    seal(1202, 0, "secondary_stop", Buffer.alloc(8)),
  ];
}

/** Attempt both stop stages in order, preserving fixed failures without replaying either. */
export async function dispatchS100SirenStops(
  frames: readonly S100SirenTrialFrame[], send: (frame: S100SirenTrialFrame) => Promise<void>,
): Promise<void> {
  const failures: S100SirenFailureStage[] = [];
  for (const frame of frames) {
    try { await send(frame); }
    catch { failures.push(frame.stage); }
  }
  if (failures.length) throw new S100SirenTrialError(failures);
}

/** Correlate a result frame by command and channel before interpreting its scalar. */
export function decodeModelControlTrialAcknowledgement(
  header: Buffer, payload: Buffer, command: number, channel: number, key: Buffer, level2Key: Buffer | null,
): number | null {
  if (ppcsFrameChannel(header) !== channel || header[14] !== 1 || header.readUInt16LE(4) !== command) return null;
  return decodeModelControlTrialResult(payload, header[13] ?? -1, key, level2Key);
}

/** Decode a scalar trial result without treating unsupported ciphertext as clear success. */
export function decodeModelControlTrialResult(payload: Buffer, signCode: number, key: Buffer, level2Key: Buffer | null): number | null {
  let clear: Buffer | undefined;
  if (signCode === 0 && payload.length === 4) clear = payload;
  else if ((signCode === 8 || signCode === 2) && level2Key) clear = decryptLevel2(payload, level2Key, signCode);
  else if (signCode === 1 && payload.length > 0 && payload.length % 16 === 0) {
    try { clear = decryptEcb(payload, key); } catch { return null; }
  }
  return clear && clear.length >= 4 ? clear.readInt32LE(0) : null;
}

/** Build the app-observed SoloCam motion status envelope, distinct from live-start frame type 10. */
export function buildSoloCamMotionDetectionPayload(enabled: boolean, key: Buffer, sequence: number, now: number): Buffer {
  if (!Number.isSafeInteger(now) || !/^\d{13}$/.test(`${now}`)) {
    throw new Error("SoloCam motion transaction requires epoch milliseconds");
  }
  const value = JSON.stringify({ commandType: 6040, data: { status: enabled ? 1 : 0, transaction: `${now}` } });
  return rawPayload(encryptLevel2(Buffer.from(value), key, sequence), 0, 8, [8, 0], 0);
}

/** Build the app-observed SoloCam audio-recording enable envelope, distinct from live-start frame type 10. */
export function buildSoloCamAudioRecordingPayload(enabled: boolean, key: Buffer, sequence: number, now: number): Buffer {
  if (!Number.isSafeInteger(now) || !/^\d{13}$/.test(`${now}`)) {
    throw new Error("SoloCam audio transaction requires epoch milliseconds");
  }
  const value = JSON.stringify({ commandType: 6012, data: { enable: enabled ? 1 : 0, transaction: `${now}` } });
  return rawPayload(encryptLevel2(Buffer.from(value), key, sequence), 0, 8, [8, 0], 0);
}

/** Encrypt the native SoloCam streaming-quality wrapper; quality zero restores adaptive streaming. */
export function buildSoloCamStreamingQualityPayload(
  quality: number, accountId: string, key: Buffer, sequence: number, now: number,
): Buffer {
  if (!Number.isInteger(quality) || quality < 0 || quality > 3) throw new Error("Unsupported SoloCam streaming quality");
  if (!accountId) throw new Error("Streaming quality requires the camera administrator identity");
  if (!Number.isSafeInteger(now) || !/^\d{13}$/.test(`${now}`)) throw new Error("Streaming quality requires epoch milliseconds");
  const value = JSON.stringify({ account_id: accountId, cmd: 2730, mChannel: 0, mValue3: 0,
    payload: { quality, mode: 0, primary_view: 0, channel: 0, transaction: `${now}` } });
  return rawPayload(encryptLevel2(Buffer.from(value), key, sequence), 0, 8, [8, 0], 0);
}

/** Encrypt the exact standalone C31 quality wrapper, preserving its automatic mode selection. */
export function buildStandaloneC31StreamingQualityPayload(
  quality: number, accountId: string, key: Buffer, sequence: number, now: number,
): Buffer {
  if (![0, 2, 3].includes(quality)) throw new Error("Unsupported C31 streaming quality");
  if (!accountId) throw new Error("Streaming quality requires the camera administrator identity");
  if (!Number.isSafeInteger(now) || !/^\d{13}$/.test(`${now}`)) throw new Error("Streaming quality requires epoch milliseconds");
  const value = JSON.stringify({ account_id: accountId, cmd: 2730, mChannel: 0, mValue3: 0,
    payload: { quality, mode: -1, primary_view: -1, transaction: `${now}` } });
  return rawPayload(encryptLevel2(Buffer.from(value), key, sequence), 0, 8, [8, 0], 0);
}

/** Encrypt the C31 night mode on its native authenticated channel-zero settings wrapper. */
export function buildStandaloneC31NightVisionPayload(
  mode: number, accountId: string, key: Buffer, sequence: number, now: number,
): Buffer {
  if (![0, 1, 2].includes(mode)) throw new Error("Unsupported C31 night vision mode");
  if (!accountId) throw new Error("Night vision requires the camera administrator identity");
  if (!Number.isSafeInteger(now) || !/^\d{13}$/.test(`${now}`)) throw new Error("Night vision requires epoch milliseconds");
  const value = JSON.stringify({ account_id: accountId, cmd: 1277, mChannel: 0, mValue3: 0,
    payload: { night_sion: mode, channel: 0, transaction: `${now}` } });
  return rawPayload(encryptLevel2(Buffer.from(value), key, sequence), 0, 8, [8, 0], 0);
}

/** Encrypt the native C31 privacy switch, where zero enables the standalone camera. */
export function buildStandaloneC31EnabledPayload(
  rawValue: number, accountId: string, key: Buffer, sequence: number, now: number,
): Buffer {
  if (rawValue !== 0 && rawValue !== 1) throw new Error("Unsupported C31 enablement value");
  if (!accountId) throw new Error("Enablement requires the camera administrator identity");
  if (!Number.isSafeInteger(now) || !/^\d{13}$/.test(`${now}`)) throw new Error("Enablement requires epoch milliseconds");
  const value = JSON.stringify({ account_id: accountId, cmd: 6250, mChannel: 0, mValue3: 0,
    payload: { switch: rawValue, transaction: `${now}` } });
  return rawPayload(encryptLevel2(Buffer.from(value), key, sequence), 0, 8, [8, 0], 0);
}

/** Build the native C31 sound-only start with its captured 30-second safety timeout. */
export function buildStandaloneC31SirenStartPayload(
  accountId: string, key: Buffer, sequence: number, now: number,
): Buffer {
  if (!accountId) throw new Error("C31 siren requires its owning administrator identity");
  if (!Number.isSafeInteger(now) || !/^\d{13}$/.test(`${now}`)) throw new Error("C31 siren requires epoch milliseconds");
  const clear = Buffer.from(JSON.stringify({ account_id: accountId, cmd: 1201, mChannel: 0, mValue3: 0,
    payload: { channel: 0, type: 10, time_out: 30, user_name: "", transaction: `${now}` } }));
  return rawPayload(encryptLevel2(clear, key, sequence), 0, 8, [8, 0], 0);
}

/** Build either ordered native early-stop step; neither binary command starts the siren. */
export function buildStandaloneC31SirenStopPayload(
  command: 1201 | 1202, key: Buffer, sequence: number,
): Buffer {
  if (command !== 1201 && command !== 1202) throw new Error("Unsupported C31 siren stop command");
  const clear = Buffer.alloc(8);
  clear.writeUInt32LE(command === 1201 ? 10 : 255, 0);
  return rawPayload(encryptLevel2(clear, key, sequence), 255, 8, [8, 0], 0);
}

/** Build a reviewed C31 preference with native binary or JSON framing and authenticated protection. */
export function buildC31PreferencePayload(name: C31Preference, value: number, accountId: string, key: Buffer, sequence: number, now: number): { command: number; payload: Buffer } {
  validateC31Preference(name, value);
  if (!accountId) throw new Error("Camera preference requires an owning account");
  if (!Number.isSafeInteger(now) || !/^\d{13}$/.test(`${now}`)) throw new Error("Camera preference requires epoch milliseconds");
  const commands = { microphone: 1240, speaker: 1241, speakerVolume: 1230, imageFlipped: 1207, watermark: 1214, lightBrightness: 1401 };
  let command: number;
  let clear: Buffer;
  if (name === "rtspPublication") {
    command = 1145;
    clear = buildCameraEnableBody(0, value, accountId);
  } else if (name === "continuousRecording") {
    command = 1700;
    clear = Buffer.from(JSON.stringify({ commandType: 6010, data: { enable: value, transaction: `${now}` } }));
  } else if (name === "notificationInterval") {
    command = 1250;
    clear = buildCameraEnableBody(0, value * 60, accountId).subarray(4);
  } else if (name === "preRecording") {
    command = 1350;
    clear = Buffer.from(JSON.stringify({ account_id: accountId, cmd: 6257, mChannel: 0, mValue3: 0, payload: { value, transaction: `${now}` } }));
  } else if (name === "recordingQuality") {
    command = 1350;
    clear = Buffer.from(JSON.stringify({ account_id: accountId, cmd: 2731, mChannel: 0, mValue3: 0, payload: { quality: value, mode: -1, primary_view: -1, transaction: `${now}` } }));
  } else if (name === "statusLed") {
    command = 1700;
    clear = Buffer.from(JSON.stringify({ commandType: 6014, data: { value, transaction: `${now}` } }));
  } else if (name === "soundRoundLook" || name === "enhanceLighting") {
    command = 1350;
    const payload = name === "soundRoundLook" ? { onoff: value, transaction: `${now}` } : { mode: 1 - value, transaction: `${now}` };
    clear = Buffer.from(JSON.stringify({ account_id: accountId, cmd: name === "soundRoundLook" ? 6208 : 6484, mChannel: 0, mValue3: 0, payload }));
  } else if (name === "soundSensitivity" || name === "soundType") {
    command = 1700;
    const data = name === "soundSensitivity" ? { index: value, transaction: `${now}` } : { type: value, transaction: `${now}` };
    clear = Buffer.from(JSON.stringify({ commandType: name === "soundSensitivity" ? 6044 : 6046, data }));
  } else if (name === "soundDetection") {
    command = 1700;
    clear = Buffer.from(JSON.stringify({ commandType: 6043, data: { status: value, transaction: `${now}` } }));
  } else {
    command = commands[name];
    clear = buildCameraEnableBody(0, value, accountId);
  }
  return { command, payload: rawPayload(encryptLevel2(clear, key, sequence), 0, 8, [8, 0], 0) };
}

/** Build an E21 absolute preference independently of the C31 ranges and envelope choices. */
export function buildE21PreferencePayload(
  name: E21Preference, value: number, accountId: string, key: Buffer, sequence: number, now: number, videoMode: 0 | 12 | null,
): { readonly command: number; readonly payload: Buffer } {
  validateE21Preference(name, value);
  if (!accountId || key.length !== 32 || !Number.isSafeInteger(now) || !/^\d{13}$/.test(`${now}`)) throw new Error("E21 preference identity unavailable");
  const contract = e21PreferenceContracts[name];
  let clear: Buffer;
  if (contract.outer === "binary") clear = buildCameraEnableBody(0, value, accountId);
  else {
    const fields: Record<string, number | string> = { [contract.field]: value, transaction: `${now}` };
    if (name === "motionSensitivity") Object.assign(fields, { index: value, channel: 0 });
    if (name === "recordingQuality") Object.assign(fields, { mode: -1, primary_view: -1 });
    if (name === "streamingQuality") {
      if (videoMode !== 0 && videoMode !== 12) throw new Error("E21 reported video mode required");
      Object.assign(fields, { mode: videoMode, primary_view: 0, channel: 0 });
    }
    clear = Buffer.from(JSON.stringify(contract.outer === 1700
      ? { commandType: contract.parameter, data: fields }
      : { account_id: accountId, cmd: contract.parameter, mChannel: 0, mValue3: 0, payload: fields }));
  }
  return { command: contract.outer === "binary" ? contract.parameter : contract.outer,
    payload: rawPayload(encryptLevel2(clear, key, sequence), 0, 8, [8, 0], 0) };
}

/**
 * Build one exact-profile encrypted setting frame with native ownership and child routing.
 * The 2C manual-light selector is always two, independently of its frame's child channel.
 */
export function buildReviewedCameraSettingPayload(
  change: CameraSettingChange, route: ModelControlRoute, accountId: string, key: Buffer, sequence: number, now: number,
): { readonly command: number; readonly payload: Buffer } {
  const profile = cameraSettingProfile(route, change.setting);
  if (!profile || !accountId || key.length !== 32 || !Number.isSafeInteger(now) || !/^\d{13}$/.test(`${now}`)) {
    throw new Error("Reviewed camera setting route unavailable");
  }
  if (profile.form === "manual-light" || profile.form === "motion-control" || profile.form === "solo-sensitivity" || profile.form === "solo-quality") throw new Error("Setting requires its native level-one envelope");
  const native = cameraSettingWireValue(profile, change);
  if (profile.form === "attached-privacy" || profile.form === "attached-audio") {
    const fields = profile.form === "attached-privacy" ? { switch: native } : { record_mute: native, channel: route.channel };
    const clear = Buffer.from(JSON.stringify({ account_id: accountId, cmd: profile.readParam, mChannel: route.channel, mValue3: 0, payload: fields }));
    return { command: 1350, payload: rawPayload(encryptLevel2(clear, key, sequence), route.channel!, 8, [8, 0], 0) };
  }
  if (profile.form === "attached-tracking") {
    const clear = Buffer.from(JSON.stringify({ commandType: 6016, data: { value: native } }));
    const roundedLength = (Math.ceil(clear.length / 4) * 4) & 0xff;
    return { command: 1700, payload: rawPayload(encryptLevel2(clear, key, sequence), route.channel!, 8, [8, roundedLength], 0) };
  }
  if (profile.form === "privacy") {
    const clear = Buffer.from(JSON.stringify({ account_id: accountId, cmd: 6250, mChannel: 0, mValue3: 0,
      payload: { switch: native } }));
    return { command: 1350, payload: rawPayload(encryptLevel2(clear, key, sequence), 0, 8, [8, 0], 0) };
  }
  if (profile.form === "attached-quality") {
    return { command: 1350, payload: rawPayload(encryptLevel2(Buffer.from(s340LiveQualityValue(route, native, accountId)), key, sequence), route.channel!, 8, [8, 0], 0) };
  }
  const clear = profile.form === "binary" || profile.form === "attached-light"
    ? buildCameraEnableBody(profile.form === "attached-light" ? 2 : route.channel!, native, accountId)
    : Buffer.from(JSON.stringify(profile.form === "payload"
      ? { account_id: accountId, cmd: profile.readParam, mChannel: route.channel, mValue3: 0,
        payload: { sensitivity: native, channel: route.channel } }
      : { commandType: profile.readParam, data: { value: native, index: native, channel: route.channel, transaction: `${now}` } }));
  return { command: profile.command, payload: rawPayload(encryptLevel2(clear, key, sequence), route.channel!, 8, [8, 0], 0) };
}

/** Encode the standalone S220 live preference without changing recorded-video quality. */
export function buildS220StreamingQualityControlValue(change: CameraSettingChange, route: ModelControlRoute): string {
  const profile = cameraSettingProfile(route, change.setting);
  if (!profile || profile.form !== "solo-quality" || change.setting !== "streamingQuality") throw new Error("S220 live quality unavailable");
  return JSON.stringify({ commandType: 1020, data: { quality: cameraSettingWireValue(profile, change) } });
}

/** Encode exact standalone floodlight motion settings without borrowing the attached-camera payload. */
export function buildFloodlightMotionControlValue(change: CameraSettingChange, route: ModelControlRoute): string {
  const profile = cameraSettingProfile(route, change.setting);
  if (!profile || profile.form !== "motion-control") throw new Error("Floodlight motion setting unavailable");
  const value = cameraSettingWireValue(profile, change);
  return JSON.stringify({ commandType: profile.readParam, data: change.setting === "motionDetection"
    ? { status: value } : { value, index: value, channel: route.channel } });
}

/** Protect a native SoloCam preset or tracking request on its channel-zero control envelope. */
export function buildSoloCamPanControlPayload(
  command: 6034 | 6035 | 6016,
  value: number | undefined,
  key: Buffer,
  sequence: number,
  transaction: number,
): Buffer {
  const body = buildCameraControlQueryValue(command, buildSoloCamPanControlData(command, value, transaction));
  return rawPayload(encryptLevel2(Buffer.from(body), key, sequence), 0, 8, [8, 0], 0);
}

/** Build the authenticated direct C31 control observed in native tracking, cruise and light captures. */
export function buildStandaloneC31ControlPayload(
  command: 6016 | 6031 | 1400,
  enabled: boolean,
  key: Buffer,
  sequence: number,
  transaction: number,
): Buffer {
  if (![6016, 6031, 1400].includes(command)) throw new Error("Unsupported standalone C31 control");
  const preference = buildSoloCamPanControlData(6016, enabled ? 1 : 0, transaction);
  const data = command === 1400
    ? { value: preference.value, open: preference.value, type: 2, transaction: preference.transaction }
    : preference;
  const body = buildCameraControlQueryValue(command, data);
  return rawPayload(encryptLevel2(Buffer.from(body), key, sequence), 0, 8, [8, 0], 0);
}

/**
 * Encrypt one standalone JSON control value in Eufy's level-one string envelope.
 *
 * The outer XZYH command is supplied by the caller. Live start and wall-light
 * controls both use this body under command 1700. Live start adds frame type
 * 11, while ordinary controls leave that byte clear.
 */
export function buildStandaloneJsonControlPayload(
  value: string,
  channel: number,
  key: Buffer,
  frameType = 0,
): Buffer {
  const bytes = Buffer.from(value);
  const plain = Buffer.alloc(Math.ceil(Math.max(bytes.length, 16) / 16) * 16);
  bytes.copy(plain);
  const cipher = createCipheriv("aes-128-ecb", key, null);
  cipher.setAutoPadding(false);
  const encrypted = Buffer.concat([cipher.update(plain), cipher.final()]);
  return rawPayload(encrypted, channel, 1, [1, 0], frameType);
}

/** Build T8426's manual override without borrowing timed or motion-light fields. */
export function buildManualFloodlightControlValue(enabled: boolean): string {
  if (typeof enabled !== "boolean") throw new Error("Manual floodlight requires a boolean");
  return JSON.stringify({ commandType: 1400, data: { value: enabled ? 1 : 0, open: enabled ? 1 : 0, type: 2 } });
}

/** Build the observed timed-light value carried by standalone command 1700. */
export function buildTimedCameraLightControlValue(enabled: boolean): string {
  return JSON.stringify({
    commandType: 1400,
    data: { time: 0, type: 2, value: enabled ? 1 : 0 },
  });
}

/**
 * Build one authenticated cloud lookup request for a PPCS peer.
 *
 * The lightweight variant is valid while the host address is still unknown.
 * Once available, the classic request includes the caller's routed address and
 * the app-compatible client version needed to obtain a direct peer candidate.
 */
export function buildPpcsCloudLookup(
  p2pDid: string,
  dskKey: string,
  selfAddress?: { readonly host: string; readonly port: number },
): { readonly type: Buffer; readonly payload: Buffer } {
  if (!selfAddress) {
    return {
      type: REQ.lookup2,
      payload: Buffer.concat([encodeDid(p2pDid), Buffer.from(dskKey), Buffer.alloc(4)]),
    };
  }
  const address = Buffer.alloc(16);
  address.writeUInt16BE(2, 0);
  address.writeUInt16LE(selfAddress.port, 2);
  const octets = selfAddress.host.split(".").map(Number);
  address.set([octets[3] ?? 0, octets[2] ?? 0, octets[1] ?? 0, octets[0] ?? 0], 4);
  return {
    type: REQ.lookup,
    payload: Buffer.concat([
      encodeDid(p2pDid),
      address,
      Buffer.from([2, 5, 1, 5]),
      Buffer.from(dskKey),
      Buffer.alloc(4),
    ]),
  };
}

/** Read an advertised peer candidate from a LAN or cloud lookup response. */
export function ppcsLookupCandidate(message: Buffer): { readonly host: string; readonly port: number } | null {
  if (
    (!has(message, RESP.lookupAddr) && !has(message, RESP.lookupAddr2) && !has(message, RESP.localLookup))
    || message.length < 12
  ) return null;
  return {
    port: message.readUInt16LE(6),
    host: `${message[11]}.${message[10]}.${message[9]}.${message[8]}`,
  };
}

/** Return whether a PPCS response completes either a direct or relay peer handshake. */
export function isPpcsCameraIdentity(message: Buffer): boolean {
  return has(message, RESP.camId) || has(message, RESP.turnServerCamId);
}

/**
 * Normalizes one camera's continuous video byte stream to Annex-B framing.
 *
 * Length prefixes and NAL bodies may cross PPCS frame boundaries, so one
 * instance owns the unfinished prefix and body length for the entire session.
 * Annex-B streams pass through without buffering or rewriting.
 */
export class PpcsVideoStreamNormalizer {

  // Framing is selected once per camera session. Switching after output has
  // begun would reinterpret bytes already handed to the downstream decoder.
  #mode: "unknown" | "annexb" | "length-prefixed" = "unknown";

  // Keep up to the initial length field and one header byte until framing is known.
  #prefix = Buffer.alloc(0);

  // Length-prefixed NAL bodies can span several PPCS frames. Once a prefix is
  // consumed, this counter prevents continuation bytes being mistaken for a
  // new length field.
  #nalBytesRemaining = 0;

  // The scanner needs a small overlap because an Annex-B start code may be
  // divided between consecutive output chunks. This never retains video
  // frames, only enough trailing bytes to recognise the next boundary.
  #nalScanTail = Buffer.alloc(0);

  // Only the first byte after each Annex-B start code is retained. That is
  // enough to derive the codec-specific NAL type without logging image data.
  readonly #nalHeaderBytes: number[] = [];
  #h264DecoderReady = false;
  #h265DecoderReady = false;

  // Access-unit metadata is a fallback only. Parameter-set NAL units observed
  // in emitted bytes take precedence because they prove the actual codec.
  #declaredCodec: VideoCodec | null = null;

  /** The framing selected from the first usable bytes in this session. */
  get framing(): "unknown" | "annexb" | "length-prefixed" {
    return this.#mode;
  }

  /** Return the codec proven by decoder setup, falling back to the PPCS frame marker. */
  get codec(): "h264" | "h265" | "unknown" {
    const h264Types = new Set(this.#nalHeaderBytes.map((byte) => byte & 0x1f));
    if (h264Types.has(7) && h264Types.has(8)) return "h264";
    if (this.#nalHeaderBytes.some((byte) => {
      const type = (byte >> 1) & 0x3f;

      // H.264 delta byte 0x41 resembles HEVC VPS, but its low bit excludes a single-layer HEVC header.
      return (byte & 1) === 0 && (type === 32 || type === 33 || type === 34);
    })) return "h265";
    if (this.#nalHeaderBytes.some((byte) => {
      const type = byte & 0x1f;
      return type === 7 || type === 8;
    })) return "h264";
    return this.#declaredCodec ?? "unknown";
  }

  /** Return distinct codec-specific NAL types without retaining their payloads. */
  get nalTypes(): readonly number[] {
    const codec = this.codec;
    return [...new Set(this.#nalHeaderBytes.map((byte) => (
      codec === "h265" ? (byte >> 1) & 0x3f : byte & 0x1f
    )))];
  }

  /** Require codec setup before the first slice of a random-access picture. */
  get decoderReady(): boolean {
    const codec = this.codec;
    return codec === "h264" ? this.#h264DecoderReady : codec === "h265" && this.#h265DecoderReady;
  }

  /**
   * Convert the next ordered media bytes into an Annex-B byte-stream chunk.
   *
   * The caller must provide bytes in transport order and must keep one
   * normalizer for the complete camera session. The first usable bytes select
   * Annex-B pass-through or four-byte big-endian length-prefix conversion.
   * Incomplete prefixes and NAL bodies are retained across calls, so an empty
   * return value means "buffered until more bytes arrive", not "invalid".
   *
   * `declaredCodec` is supporting evidence from the PPCS access-unit header.
   * Parameter-set NAL units take precedence because they prove what the
   * emitted byte stream actually contains.
   */
  push(payload: Buffer, declaredCodec?: VideoCodec): Buffer {
    if (declaredCodec && this.#declaredCodec === null) this.#declaredCodec = declaredCodec;
    let data = this.#prefix.length > 0 ? Buffer.concat([this.#prefix, payload]) : payload;
    this.#prefix = Buffer.alloc(0);
    if (this.#mode === "unknown") {
      if (data.length < 4) {
        this.#prefix = Buffer.from(data);
        return Buffer.alloc(0);
      }
      if (beginsWithAnnexB(data)) {
        this.#mode = "annexb";
        return this.#recordNalTypes(data);
      }
      const length = data.readUInt32BE(0);
      const nalHeader = data[4];
      const plausibleLength = length > 0 && length <= MAX_NAL_UNIT_BYTES;

      // A HEVC VPS, and a TRAIL_N slice when the frame declares HEVC, both
      // have a zero H.264 NAL type. Use the second header byte to qualify them.
      const needsHevcHeader = length >= 2
        && (nalHeader === 0x40 || nalHeader === 0 && this.#declaredCodec === "h265");
      const temporalHeader = data[5];
      if (plausibleLength && (nalHeader === undefined || needsHevcHeader && temporalHeader === undefined)) {
        this.#prefix = Buffer.from(data);
        return Buffer.alloc(0);
      }
      const singleLayerHevc = needsHevcHeader && temporalHeader !== undefined
        && temporalHeader >= 1 && temporalHeader <= 7;
      if (
        !plausibleLength
        || nalHeader === undefined
        || (nalHeader & 0x80) !== 0
        || (nalHeader & 0x1f) === 0 && !singleLayerHevc
      ) {
        this.#mode = "annexb";
        return this.#recordNalTypes(data);
      }
      this.#mode = "length-prefixed";
    }
    if (this.#mode === "annexb") return this.#recordNalTypes(data);

    const output: Buffer[] = [];
    while (data.length > 0) {
      if (this.#nalBytesRemaining > 0) {
        const carried = Math.min(this.#nalBytesRemaining, data.length);
        output.push(data.subarray(0, carried));
        data = data.subarray(carried);
        this.#nalBytesRemaining -= carried;
        continue;
      }
      if (data.length < 4) {
        this.#prefix = Buffer.from(data);
        break;
      }
      const length = data.readUInt32BE(0);
      if (length === 0 || length > MAX_NAL_UNIT_BYTES) {
        output.push(data);
        break;
      }
      output.push(ANNEX_B_START_CODE);
      this.#nalBytesRemaining = length;
      data = data.subarray(4);
    }
    return output.length > 0 ? this.#recordNalTypes(Buffer.concat(output)) : Buffer.alloc(0);
  }

  /**
   * Observe NAL headers in an outgoing Annex-B chunk and return it unchanged.
   *
   * This method is deliberately a side-effecting pass-through. Every path
   * that emits bytes calls it, which keeps codec diagnostics aligned with the
   * exact stream delivered to consumers without making a second copy of that
   * stream. It recognises both legal Annex-B start-code lengths (`00 00 01`
   * and `00 00 00 01`) and records only the first payload byte after each
   * start code. H.264 and H.265 interpret that byte differently, so conversion
   * to public NAL type numbers is deferred to {@link nalTypes} after the codec
   * has been identified.
   *
   * The tail also lets a later push complete the slice header when it spans
   * output chunks. The diagnostic set remains capped at 16 distinct headers.
   */
  #recordNalTypes(output: Buffer): Buffer {
    const overlapLength = this.#nalScanTail.length;
    const data = overlapLength > 0
      ? Buffer.concat([this.#nalScanTail, output])
      : output;

    // Advance to the byte immediately after each start code. Scanning from
    // there avoids treating zero bytes inside the start code as a new match.
    for (let offset = 0; offset + 3 < data.length;) {
      if (data[offset] !== 0 || data[offset + 1] !== 0) {
        offset++;
        continue;
      }
      const startLength = data[offset + 2] === 1
        ? 3
        : data[offset + 2] === 0 && data[offset + 3] === 1 ? 4 : 0;
      if (startLength === 0) {
        offset++;
        continue;
      }
      const payloadOffset = offset + startLength;

      // The start code is complete but its NAL header belongs to the next
      // output chunk. The overlap retained below lets that later call finish
      // the observation without delaying bytes sent to the decoder.
      if (payloadOffset >= data.length) break;
      const headerByte = data[payloadOffset]!;
      if (!this.#nalHeaderBytes.includes(headerByte) && this.#nalHeaderBytes.length < 16) {
        this.#nalHeaderBytes.push(headerByte);
      }
      // A previous slice can reappear in the overlap after parameters were
      // seen. Qualify it only when its first slice-header byte is new.
      const h264Slice = payloadOffset + 1;
      if (!this.#h264DecoderReady && (headerByte & 0x1f) === 5
          && h264Slice >= overlapLength && ((data[h264Slice] ?? 0) & 0x80) !== 0) {
        this.#h264DecoderReady = hasDecoderReadyKeyframe("h264", this.#nalHeaderBytes.map(byte => byte & 0x1f));
      }
      const h265Type = (headerByte >> 1) & 0x3f;
      const h265Slice = payloadOffset + 2;
      if (!this.#h265DecoderReady && h265Type >= 19 && h265Type <= 21
          && h265Slice >= overlapLength && ((data[h265Slice] ?? 0) & 0x80) !== 0) {
        this.#h265DecoderReady = hasDecoderReadyKeyframe("h265", this.#nalHeaderBytes.map(byte => (byte >> 1) & 0x3f));
      }
      offset = payloadOffset + 1;
    }

    // Keep at most a start code and the two HEVC NAL-header bytes.
    this.#nalScanTail = Buffer.from(data.subarray(Math.max(0, data.length - 6)));
    return output;
  }
}

/** Return whether a chunk starts with a three-byte or four-byte Annex-B marker. */
function beginsWithAnnexB(payload: Buffer): boolean {
  return payload.length >= 4
    && payload[0] === 0
    && payload[1] === 0
    && (payload[2] === 1 || (payload[2] === 0 && payload[3] === 1));
}

/** Incomplete XZYH command state owned separately for each PPCS data type. */
interface PendingPpcsFrame {

  /** Complete command header, present only while waiting for its declared body. */
  readonly header?: Buffer;

  /** Partial command body, or a possible prefix of the next XZYH magic value. */
  readonly payload: Buffer;
}

/** Closed private lookup facts shared with the provider, excluding raw errors and key identifiers. */
export type PpcsCipherKeyOutcome = { readonly kind: "key"; readonly value: string }
  | { readonly kind: "lookup_failed" | "retired" }
  | { readonly kind: "missing_key";

    /** True only for a successful empty key collection, excluding malformed or ambiguous entries. */
    readonly confirmedAbsent?: boolean;
  };

/**
 * Peer, camera, and lifetime values required by one media or control session.
 *
 * `EufyProvider` owns discovery and credential acquisition. A session receives
 * only the values needed for one bounded peer connection and never refreshes
 * account inventory or persists cryptographic material itself.
 */
export interface PpcsCameraOptions {

  /** Internal bounded lookup deadline. Media and control lifetimes remain separate. */
  readonly lookupTimeoutMs?: number;

  /** Serial used only to derive the observed legacy level-one command key. */
  readonly stationSerial: string;

  /** PPCS device identifier encoded into lookup and CAM_CHECK requests. */
  readonly p2pDid: string;

  /** Obfuscated cloud rendezvous list returned by Eufy's inventory service. */
  readonly appConnection: string;

  /** Most recent private peer address, used alongside LAN broadcast lookup. */
  readonly localAddress?: string | null;

  /** DSK authentication material included in cloud rendezvous requests. */
  readonly dskKey: string;

  /** Child-camera channel, or the standalone camera's own channel. */
  readonly channel: number;

  /** Reported model used by qualified media profiles and higher-level diagnostics. */
  readonly cameraModel: string;

  /** Reported numeric identity. Missing types retain the generic media shape. */
  readonly cameraDeviceType?: number | null;

  /** Explicit default-off media trial, selected only after a fresh missing-key gateway response. */
  readonly experimentalT8420Live?: boolean;

  /** Parent peer model used only where HomeBase generations have different media lifecycle commands. */
  readonly stationModel?: string;

  /** Parent firmware, used only to choose an original HomeBase's start generation. */
  readonly stationFirmware?: string | null;

  /** Resolve RSA candidates for an original HomeBase. Failure selects its derived command key. */
  readonly resolveOriginalHomeBaseKeys?: (cipherId: number) => Promise<readonly string[]>;

  /** Exact parent type required by attached live-session quality control. */
  readonly stationDeviceType?: number | null;

  /** Current inventory child identity used only to project HomeBase recording ownership. */
  readonly recordingCameraSerial?: string;

  /** Provider-owned opt-in admission for exact 2C and T8210 HomeBase 3 recording routes. */
  readonly experimentalHomeBaseRecordings?: boolean;

  /** Revalidate the provider's account and route before each recording command. */
  readonly recordingCurrent?: () => void;

  /** Provider-admitted read-only status check on a lock that is its own station. */
  readonly standaloneLockStatus?: boolean;

  /** Also allow one owned lock or unlock command on an admitted standalone lock. */
  readonly standaloneLockControl?: boolean;

  /** Eufy account identity required inside camera control payloads. */
  readonly accountId: string | null;

  /** Select the HomeBase child-channel handshake instead of direct camera media. */
  readonly homeBaseAttached?: boolean;

  /** Provider-validated eligibility for the standalone E30 night-vision command. */
  readonly standaloneNightVisionSupported?: boolean;

  /** Previously observed HomeBase cipher identifier for safe diagnostics. */
  readonly cipherId?: number | null;

  /** Optional cached ECC key that can authenticate media before gateway-info arrives. */
  readonly initialEccPrivateKey?: string;

  /** Resolve the private ECC key selected by a HomeBase gateway-info frame. */
  readonly resolveCipherKey?: (cipherId: number) => Promise<string | undefined>;

  /** Supply classified lookup outcomes for exact trials; ordinary media retains its string adapter. */
  readonly resolveCipherKeyOutcome?: (cipherId: number) => Promise<PpcsCipherKeyOutcome>;

  /** Monotonic performance.now() deadline shared by replacement lookup and first-frame waits. */
  readonly startupDeadlineMilliseconds?: number;

  /** Hard session lifetime, defaulting to 30 seconds when omitted. */
  readonly maxSeconds?: number;

  /** Select media, explicit controls, or a handshake-only passive notification watch. */
  readonly purpose?: "media" | "control" | "passive";

  /** Require direct parameter replies on the exact experimental trial channel. */
  readonly modelControlTrial?: boolean;

  /** Passive child-contact observations while an already requested HomeBase session is open. */
  readonly onSensorContact?: (observation: SensorContactObservation) => void;

  /** Passive motion candidates, consumed only by an explicitly reserved diagnostic. */
  readonly onSensorMotion?: (observation: SensorMotionObservation) => void;
}

/** Own one post-dispatch scalar observation until confirmation, timeout or session closure. */
interface Pending2CLightState {
  readonly expected: boolean;
  dispatched: boolean;
  readonly timer: ReturnType<typeof setTimeout>;
  readonly resolve: (state: boolean) => void;
  readonly reject: (error: Error) => void;
}

/** One in-flight control command and the promise settled by its result frame. */
interface PendingControl {
  readonly trace?: PpcsControlReceiptTrace;
  readonly command: number;
  readonly strictChannel?: number;

  /** Require an authenticated level-two reply for new momentary light trials. */
  readonly authenticatedOnly?: boolean;

  /** Exclude clear replies when the exact trial uses the encrypted legacy envelope. */
  readonly encryptedOnly?: boolean;

  /** Permit only the observed zero-padded clear result for the exact E330 light write. */
  readonly e330LightResult?: boolean;
  readonly resolve: () => void;
  readonly reject: (error: Error) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

/** One in-flight JSON control query correlated by its inner command type. */
interface PendingControlQuery {
  readonly trace?: PpcsQueryTrace;
  readonly command: number;
  readonly resolve: (payload: Record<string, unknown>) => void;
  readonly reject: (error: Error) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

/** One validated camera-info row returned by the read-only PPCS query. */
export interface PpcsCameraInfoParam {
  readonly param_type: number;
  readonly param_value: string | number | boolean;
}

interface AlarmReadOwner {
  readonly resolve: (result: AlarmStateTrialResult) => void;
  dispatched: boolean;
  keyWaitSucceeded: boolean;
  frames: number;
  parseStage: "none" | "invalid_json" | "invalid_schema" | "parsed";
}

interface PendingCameraInfo {
  readonly protectedReply?: boolean;

  /** Keep transport acknowledgement separate from the observed parameter reply. */
  readonly s100Read?: { readonly sequence: number; acknowledged: boolean; observed: boolean };
  protectionObserved?: PpcsReplyProtection;

  /** Latest protection failure observed during this exact protected read, never reply bytes. */
  protectionFailure?: "protection_mismatch" | "authentication_failed";
  readonly resolve: (params: readonly PpcsCameraInfoParam[]) => void;
  readonly reject: (error: Error) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

/** Build the JSON carried by a command-1700 camera control query. */
export function buildCameraControlQueryValue(
  commandType: number,
  data: Readonly<Record<string, unknown>>,
): string {
  if (!Number.isSafeInteger(commandType) || commandType <= 0) {
    throw new Error("Camera control query command must be a positive integer");
  }
  return JSON.stringify({ commandType, data });
}

/** Build native SoloCam pan-control data, keeping query, slot and tracking meanings distinct. */
export function buildSoloCamPanControlData(
  command: 6034 | 6035 | 6016,
  value?: number,
  transaction = Date.now(),
): Readonly<Record<string, unknown>> {
  if (!Number.isSafeInteger(transaction) || !/^\d{13}$/.test(`${transaction}`)) {
    throw new Error("SoloCam pan-control transaction requires epoch milliseconds");
  }
  if (command === 6034) {
    if (value !== undefined) throw new Error("Preset query does not accept a slot");
    return { transaction: `${transaction}` };
  }
  if (command !== 6035 && command !== 6016) throw new Error("Unsupported SoloCam pan control");
  if (!Number.isSafeInteger(value) || value! < 0 || value! > (command === 6016 ? 1 : 9)) {
    throw new Error("Invalid SoloCam pan-control value");
  }
  return { value, transaction: `${transaction}` };
}

/** Build the complete T817L AI-tracking payload observed in the official app. */
export function buildAiTrackingControlData(
  enabled: boolean,
  transaction = Date.now(),
): Readonly<Record<string, unknown>> {
  if (!Number.isSafeInteger(transaction) || transaction < 0) {
    throw new Error("AI-tracking transaction must be a non-negative whole number");
  }
  return {
    enable: 0,
    index: 0,
    status: 0,
    type: 0,
    value: enabled ? 1 : 0,
    voiceID: 0,
    zonecount: 0,
    transaction: `${transaction}`,
  };
}

/**
 * Reduce a preset query reply to slot indexes, occupancy, and default state.
 *
 * Names, thumbnails, coordinates, and other camera-specific fields are
 * intentionally discarded so diagnostic probes retain no scene information.
 */
export function parseCameraPresetPositions(payload: unknown): CameraPresetPosition[] {
  if (!isRecord(payload) || !Array.isArray(payload.points)) return [];
  const positions: CameraPresetPosition[] = [];
  for (const point of payload.points) {
    if (!isRecord(point)) continue;
    const index = integerValue(point.index ?? point.id ?? point.value);
    if (index === null || index < 0 || index > 255) continue;
    positions.push({
      index,
      enabled: booleanFlag(point.enable ?? point.enabled),
      isDefault: booleanFlag(point.isdefault ?? point.isDefault),
    });
  }
  return positions;
}

/**
 * Read the C37's native slot array without inventing occupancy or a default.
 * Its app indexes this array by slot. Explicit indexes must agree with that
 * position, and an unrecognised response fails instead of becoming an empty list.
 * Scene names, coordinates and image references are discarded.
 */
export function parseC37PresetPositions(payload: unknown): CameraPresetPosition[] {
  if (!isRecord(payload) || !Array.isArray(payload.points) || payload.points.length > 10) {
    throw new Error("C37 preset response is unrecognised");
  }
  return payload.points.map((point: unknown, index: number) => {
    if (!isRecord(point) || (point.index !== undefined && point.index !== index)
      || (point.enable !== 0 && point.enable !== 1) || (point.isdefault !== 0 && point.isdefault !== 1)) {
      throw new Error("C37 preset occupancy is unrecognised");
    }
    return { index, enabled: point.enable === 1, isDefault: point.isdefault === 1 };
  });
}

/**
 * Identifies a lookup that ended before any peer was selected.
 * The session has already retired its sockets. Only a media-start owner may
 * use this result to attempt a fresh connection, never replay a device write.
 */
export class PpcsLookupTimeoutError extends Error {

  /** Create a content-free failure distinct from later media or control timeouts. */
  constructor() {
    super("PPCS camera lookup timed out");
    this.name = "PpcsLookupTimeoutError";
  }
}

/** Identify a write that may have applied even though its result frame was lost. */
export class CameraControlAcknowledgementTimeoutError extends Error {

  /** Create the stable timeout type used by provider readback recovery. */
  constructor() {
    super("Camera enablement acknowledgement timed out");
    this.name = "CameraControlAcknowledgementTimeoutError";
  }
}

/**
 * One bounded, first-party PPCS camera session for media or a control operation.
 *
 * It handles HomeBase-attached and direct camera paths: DSK lookup,
 * CAM_CHECK, the attached-camera gateway-info and level-two media sequence
 * when required, and Annex-B H.264 or H.265 output. It has no dependency on
 * eufy-security-client or the expiring Web Portal PIN.
 *
 * Media sessions emit Annex-B bytes on `output` and optional validated AAC on
 * `audioOutput` for admitted E30, attached 2C/T8210 and direct C31, E21 and S220 consumers.
 * Control sessions suppress
 * media startup and expose the closed command set below, including explicitly
 * admitted experimental controls. Some writes
 * wait for a result frame, while the observed fire-and-repeat forms return
 * after their bounded UDP transmissions.
 * `start` resolves after the peer answers the lookup, not after the first video
 * frame. A camera can therefore be reachable while still failing later during
 * key unwrap or media start. The public stats object makes that distinction
 * visible in diagnostics.
 */
export class FirstPartyPpcsSession {

  /** Ordered Annex-B video bytes; the session ends this stream when it closes. */
  readonly output = new PassThrough();

  /** Optional checked AAC for admitted media routes, ended with the video session. */
  readonly audioOutput = new PassThrough();

  /**
   * Bounded, privacy-safe observations collected over this session.
   *
   * Arrays retain only distinct shapes or a small leading sample. The two hex
   * fields contain bounded wire prefixes used for protocol-shape diagnosis,
   * while decoded media, account values, keys, and full payloads are excluded.
   * The provider reads this object when it builds stream-close diagnostics.
   */
  readonly stats = {
    camId: 0,
    localLookupCandidates: 0,
    localLookupSendErrors: 0,
    directLookupCandidates: 0,
    alternateLookupCandidates: 0,

    /** Detached source-local observations, enabled only for exact standalone S330 media. */
    receiveTimeline: undefined as readonly PpcsReceiveObservation[] | undefined,
    dataDatagrams: 0,
    frameHeaders: 0,
    gatewayInfo: 0,
    level2: 0,
    videoFrames: 0,
    videoOutputFrames: 0,

    /** Monotonic video intervals, copied for stream-close diagnosis without media bytes. */
    videoTiming: undefined as PpcsVideoTimingSnapshot | undefined,

    /** Complete audio frames across channels. The format counts below exclude foreign channels. */
    audioFrames: 0,
    audioClearFrames: 0,
    audioAdtsFrames: 0,
    audioProtectedFrames: 0,
    foreignAudioFrames: 0,
    incompleteAccessUnits: 0,
    incompleteAccessUnitBytes: 0,
    foreignVideoFrames: 0,
    batteryHistory: "not-reported",
    cameraInfoParamTypes: [] as number[],
    cameraInfoFrames: 0,
    cameraInfoParseStage: "none",
    cameraInfoSign: -1,
    cameraInfoJsonOffset: -1,
    cameraInfoDecoded: false,
    standaloneGuardMode: null as number | null,
    firstDataHex: "",
    cipherId: 0,
    level2Error: "",
    commands: [] as number[],
    frameShapes: [] as string[],
    responseLengths: [] as number[],
    sequenceGaps: 0,
    sequenceRestarts: 0,
    duplicateDatagrams: 0,
    staleDatagrams: 0,
    sequenceChannels: "none",
    parserResyncs: 0,
    parserBlocked: false,
    pendingBytes: 0,
    startHex: "",
    types: [] as number[],
    videoResults: [] as string[],
    videoCodec: "unknown" as "h264" | "h265" | "unknown",
    videoNalTypes: [] as number[],
    videoDecoderReady: false,
    gatewayInfoAcknowledged: 0,
    gatewayInfoRetransmitted: 0,
    gatewayInfoExpired: 0,
    mediaStartAttempts: 0,
    mediaStartAcknowledged: 0,

    /** Exact type-7 first-start replies reporting SDK POWER_LOW, never transport ACKs. */
    mediaStartLowPower: 0,

    /** First strict T8442 startup response scalar, separate from the transport ACK. */
    mediaStartResult: null as number | null,
    mediaStartRetransmitted: 0,
    mediaStartExpired: 0,
    mediaStartProtocols: [] as ("level1" | "level2" | "t8200-clear" | "t8420-clear"
      | "original-1003-clear" | "original-1350-clear" | "original-1350-level1" | "original-1350-rsa" | "level2-1700-single-no-ext")[],
    mediaStopAttempts: 0,
    mediaStopProtocol: "none" as "none" | "level1-direct" | "level2-direct" | "level2-payload" | "clear-direct" | "rsa-direct" | "level2-bare-channel",

    /** Original HomeBase negotiation outcome. Neither field contains key material. */
    originalHomeBaseKey: undefined as OriginalHomeBaseKeyReason | undefined,
    originalHomeBaseGatewaySign: undefined as number | undefined,
    closeReason: "open" as PpcsStreamCloseReason | "open",
  };
  readonly #options: PpcsCameraOptions;
  readonly #mediaStart: PpcsMediaStart;
  readonly #gatewayInfoRequest: PpcsMediaStart;
  #socket: Socket = createSocket("udp4");
  #lookupSockets: PpcsLookupSocketPool | null = null;

  // Eufy's observed video-key frame is exactly 128 bytes, which binds this
  // ephemeral per-stream key pair to RSA-1024 until compatible hardware proves
  // a larger modulus is accepted. This is a protocol constraint, not a stored key.
  readonly #rsa = generateKeyPairSync("rsa", { modulusLength: 1024 });
  readonly #videoDecoder = new PpcsVideoFrameDecoder((wrapped) => (
    privateDecrypt({ key: this.#rsa.privateKey, padding: 1 }, wrapped)
  ));

  // `#remote` is set only after a CAM_ID response wins the lookup race. All
  // later command and heartbeat traffic stays pinned to that responding peer.
  #remote: { host: string; port: number } | null = null;
  #seq = 0;
  #speakerSequence = 0;
  #speaker: C31TalkbackSender | null = null;
  #closed = false;
  #closeCompletion: Promise<void> = Promise.resolve();
  #lookupCancel: (() => void) | null = null;
  #closedSequenceChannels: string | null = null;
  #t8200MediaStartSent = false;
  #t8420ClearEligible = false;
  #t8420ClearSent = false;
  readonly #originalHomeBase: boolean;
  #originalSeal: OriginalHomeBaseSeal | null = null;
  #originalStart: { readonly command: 1003 | 1350; readonly payload: Buffer; retries: number; settled: boolean } | null = null;
  #originalNegotiating = false;
  #originalLookupTimer: ReturnType<typeof setTimeout> | null = null;
  #originalRetryTimer: ReturnType<typeof setTimeout> | null = null;
  #originalVideoBegun = false;
  #originalStopRepeats: ReturnType<typeof setTimeout>[] = [];
  #lastPingReplyAt = Number.NEGATIVE_INFINITY;
  readonly #pingReply: PpcsMediaStart;
  #maximumDurationTimer: ReturnType<typeof setTimeout> | null = null;
  #firstFrameTimer: ReturnType<typeof setTimeout> | null = null;
  #pendingByType = new Map<number, PendingPpcsFrame>();
  #s100GatewayFrames = 0;
  #lastControlReceipt: PpcsControlReceiptTrace | undefined;
  #level2Failure: "gateway_decrypt" | "cipher_lookup_error" | "cipher_missing_key" | "cipher_unwrap_failed" | "retired" | null = null;
  #level2Key: Buffer | null = null;
  #level2Seq = 0;
  #gatewayPromise: Promise<void> | null = null;

  // PPCS sequences are independent for each inner data type. Combining them
  // would manufacture false gaps when command and video datagrams interleave.
  readonly #datagramOrder: PpcsDatagramReorderBuffer;
  readonly #receiveTimeline: PpcsReceiveTimeline;

  /** Session-owned passive counters, independent of optional raw recording. */
  readonly #videoTiming = new PpcsVideoTiming();
  readonly #videoNormalizer = new PpcsVideoStreamNormalizer();
  readonly #videoAssembler: PpcsAccessUnitAssembler;
  readonly #videoClockEpoch = Symbol();
  #videoClockFormat: { width: number; height: number } | undefined;
  #lastDeliveredMediaFrameAt: number | null = null;
  #lastAttachedMediaReassertAt: number | null = null;
  #lookupBroadcastEnabled = false;
  #heartbeat: ReturnType<typeof setInterval> | null = null;
  #attachedMediaRestartTimer: ReturnType<typeof setTimeout> | null = null;
  #lookupTimer: ReturnType<typeof setInterval> | null = null;
  #selfAddress: { host: string; port: number } | null = null;
  #pendingControl: PendingControl | null = null;
  #panTiltController: PanTiltController | null = null;
  readonly #unconfirmedPanTiltChannels = new Set<number>();

  /** A second write could confuse a delayed notification from the first command. */
  #twoCLightWriteAttempted = false;
  #pending2cLightState: Pending2CLightState | null = null;
  #pendingControlQuery: PendingControlQuery | null = null;

  /** Accepted live-quality context belongs exclusively to this connection. */
  readonly #attachedQuality = new T8171SessionQuality();
  #c31IndexBody: unknown;
  #continuous: C31ContinuousReader | undefined;
  #c31Index: { readonly begin: number; readonly end: number; readonly owner: string; readonly transaction: string;
    readonly resolve: (value: C31IndexSummary) => void; readonly reject: (error: C31IndexError) => void;
    readonly timer: NodeJS.Timeout } | null = null;
  #pendingCameraInfo: PendingCameraInfo | null = null;
  #alarmRead: AlarmReadOwner | null = null;
  #alarmReadUsed = false;
  #sessionDeadline = Number.POSITIVE_INFINITY;
  #liveDeadline: number | null = null;
  #lockStatus: { readonly identity: T85V0StatusIdentity; readonly keyTime: number; readonly sequence: number;
    readonly resolve: (value: T85V0StatusSummary) => void; readonly reject: (error: T85V0StatusError) => void;
    readonly timer: NodeJS.Timeout; readonly trace: PpcsQueryTrace } | null = null;

  /** Own one standalone lock read from dispatch until its answer, refusal, timeout or session closure. */
  #standaloneLock: { readonly query: StandaloneLockQuery; protection: LockStatusProtection;
    readonly resolve: (value: T85V0StatusSummary) => void; readonly reject: (error: T85V0StatusError) => void;
    readonly trace: PpcsQueryTrace; readonly send: (sequence: number) => void;
    timer: NodeJS.Timeout; sends: number; resultCode?: number; resultExtraBytes?: number } | null = null;

  /** Own the single command this connection may send, until its answer, timeout or closure. */
  #standaloneCommand: { readonly command: LockCommand; readonly identity: LockCommandIdentity; readonly resolve: (value: LockCommandAnswer) => void;
    readonly resend: (sequence: number) => void; readonly timer: NodeJS.Timeout;
    resultCode: number | null; sequenceRefused: boolean; resent: boolean } | null = null;
  #standaloneCommandUsed = false;

  /** A lock needs the settling delay once per connection, not before every read. */
  #standaloneLockSettled = false;

  /** Set only when an admitted lock explicitly declines the level-two key. */
  #standaloneLockKeyRefused = false;

  /** Last key answer seen on this connection, kept only as a fixed name for the report. */
  #standaloneLockKeyReply: LockKeyReply = "none";

  /** Own correlated card reads separately from live media and camera-setting requests. */
  #recordings: SoloCamRecordingReader | HomeBaseRecordingReader | null = null;

  /** Own one manually requested history-name check independently of saved media. */
  #eventNames: EventNameHistoryReader | null = null;

  /** Own one manual thumbnail read without routing it through the live media decoder. */
  #eventPicture: EventPictureReader | null = null;

  /** Report the remaining enforced lifetime on the monotonic clock, or null before start or after close. */
  remainingLiveMilliseconds(): number | null {
    return this.#closed || this.#liveDeadline === null ? null : Math.max(0, this.#liveDeadline - performance.now());
  }

  /** Return the codec proven by emitted NAL headers, or frame metadata as a fallback. */
  get videoCodec(): VideoCodec | null {
    const codec = this.#videoNormalizer.codec;
    return codec === "unknown" ? null : codec;
  }

  /** Whether the observed attached route has emitted usable media on this connection. */
  get attachedQualityReady(): boolean {
    return !this.#closed && !!this.#remote && !!this.#level2Key && this.stats.videoOutputFrames > 0
      && (this.#options.purpose ?? "media") === "media" && this.#options.cameraModel === "T8171"
      && this.#options.cameraDeviceType === 88 && this.#options.homeBaseAttached === true
      && this.#options.stationModel === "T8030" && this.#options.stationDeviceType === 18
      && Number.isInteger(this.#options.channel) && this.#options.channel >= 0 && this.#options.channel <= 31;
  }

  /**
   * Identify the existing decoded 2C viewer that can keep its child awake.
   * This grants no light-write authority and never starts or replaces media.
   * The provider separately owns membership and each single-write control peer.
   */
  hasAttached2CLightWakeBinding(stationSerial: string, channel: number | null, account: string | null): boolean {
    return !this.#closed && !!this.#remote && this.stats.videoOutputFrames > 0
      && (this.#options.purpose ?? "media") === "media" && this.#options.cameraModel === "T8113-Z"
      && this.#options.cameraDeviceType === 8 && this.#options.homeBaseAttached === true
      && this.#options.stationModel === "T8030" && this.#options.stationDeviceType === 18
      && this.#options.stationSerial === stationSerial && this.#options.channel === channel
      && this.#options.accountId === account;
  }

  /** Last correlated live-quality reply, never a saved or cloud preference. */
  get attachedStreamingQuality(): number | null {
    return this.attachedQualityReady ? this.#attachedQuality.value : null;
  }

  /** Refuse quality authority after inventory replaces this connection's parent, child or owner. */
  hasAttachedQualityBinding(stationSerial: string, channel: number | null, account: string | null): boolean {
    return this.attachedQualityReady && this.#options.stationSerial === stationSerial
      && this.#options.channel === channel && this.#options.accountId === account;
  }

  /** Change quality on the existing viewer without replacing it or claiming persistent readback. */
  async writeAttachedStreamingQuality(quality: number, signal: AbortSignal): Promise<void> {
    if (this.#alarmRead) throw new Error("Alarm state read owns this session");
    if (!this.attachedQualityReady || !this.#options.accountId || this.#pendingControl || this.#pendingControlQuery
      || this.#pendingCameraInfo || this.#speaker || this.#recordings || this.#alarmRead) {
      throw new Error("Open this camera's live view before changing its quality");
    }
    await this.#attachedQuality.change(this.#options.channel, quality, this.#options.accountId, signal, value => {
      if (!this.attachedQualityReady || signal.aborted) throw new Error("Live quality session changed");
      this.#sendCommand(1350, rawPayload(encryptLevel2(Buffer.from(value), this.#level2Key!, this.#level2Seq++),
        this.#options.channel, 8, [8, 0], 0));
    });
  }

  /** Create a session; no socket is bound until {@link start} runs. */
  constructor(options: PpcsCameraOptions) {
    if (!Number.isSafeInteger(options.lookupTimeoutMs ?? 20_000)
      || (options.lookupTimeoutMs ?? 20_000) < 1 || (options.lookupTimeoutMs ?? 20_000) > 20_000) {
      throw new RangeError("Invalid PPCS lookup deadline");
    }
    this.#options = options;
    const receiveTimeline = options.cameraModel === "T86P2" && options.cameraDeviceType === 111
      && options.homeBaseAttached !== true && (options.purpose ?? "media") === "media";
    this.#receiveTimeline = new PpcsReceiveTimeline(receiveTimeline);
    Object.defineProperty(this.stats, "videoTiming", { enumerable: true,
      get: () => this.#videoTiming.snapshot() });
    Object.defineProperty(this.stats, "receiveTimeline", { enumerable: true,
      get: () => receiveTimeline ? this.#receiveTimeline.snapshot() : undefined });
    this.#datagramOrder = new PpcsDatagramReorderBuffer(
      (data, type, sequence) => {
        this.#receiveTimeline.record("ordered", type, data.length, { sequence });
        this.#consumeData(data, type);
      },
      (type, reason) => {
        this.#receiveTimeline.record(reason, type, this.#pendingByType.get(type)?.payload.length ?? 0);
        if (reason === "restart") this.stats.sequenceRestarts++;
        else this.stats.sequenceGaps++;
        this.#pendingByType.delete(type);
        this.#updatePendingBytes();
      },
      (reason) => {
        if (reason === "duplicate") this.stats.duplicateDatagrams++;
        else this.stats.staleDatagrams++;
      },
      usesOriginalHomeBaseLive(options) || usesT8171AttachedMediaProfile(options.channel, options)
        && options.purpose !== "control" && options.purpose !== "passive" ? 2000 : 250,
      usesOriginalHomeBaseLive(options),
    );
    const transmitStartup = (packet: Buffer): void => {
      if (!this.#closed && this.#remote) this.#socket.send(packet, this.#remote.port, this.#remote.host);
    };
    this.#mediaStart = new PpcsMediaStart(transmitStartup, undefined,
      usesOriginalHomeBaseLive(options) ? FIRST_VIDEO_FRAME_TIMEOUT_MILLISECONDS : undefined);
    this.#pingReply = new PpcsMediaStart(transmitStartup);
    this.#gatewayInfoRequest = new PpcsMediaStart(transmitStartup);
    for (const [field, counter] of [
      ["mediaStartAcknowledged", "acknowledged"],
      ["mediaStartRetransmitted", "retransmitted"],
      ["mediaStartExpired", "expired"],
    ] as const) {
      Object.defineProperty(this.stats, field, { enumerable: true, get: () => this.#mediaStart.stats[counter] });
    }
    for (const [field, counter] of [
      ["gatewayInfoAcknowledged", "acknowledged"],
      ["gatewayInfoRetransmitted", "retransmitted"],
      ["gatewayInfoExpired", "expired"],
    ] as const) {
      Object.defineProperty(this.stats, field, { enumerable: true, get: () => this.#gatewayInfoRequest.stats[counter] });
    }
    this.#originalHomeBase = usesOriginalHomeBaseLive(options);
    this.#videoAssembler = new PpcsAccessUnitAssembler((drop) => {
      this.stats.incompleteAccessUnits++;
      this.stats.incompleteAccessUnitBytes += drop.carriedBytes;
      this.#recordVideoResult("incomplete-access-unit-dropped");
    }, {

      // Original HomeBases send an Annex-B byte stream whose chunks need not be 64,000 bytes.
      emitChunks: this.#originalHomeBase || options.cameraModel === "T8200" && options.homeBaseAttached !== true && options.purpose !== "control" && options.purpose !== "passive",
    });

    // Capture the session rather than the stats object's receiver. Failure
    // logs read this before close, while close logs need the frozen copy.
    Object.defineProperty(this.stats, "sequenceChannels", {
      enumerable: true,
      get: () => this.#closedSequenceChannels ?? this.#datagramOrder.diagnostics(),
    });
    if (options.cipherId !== undefined && options.cipherId !== null) this.stats.cipherId = options.cipherId;
    if (options.initialEccPrivateKey) this.#videoDecoder.setEccPrivateKey(options.initialEccPrivateKey);
  }

  /**
   * Bind UDP, find the requested peer, and start the bounded session lifetime.
   *
   * Resolution means a direct or relay CAM_ID response established `#remote`.
   * It does not mean media decryption, decoder setup, or first-frame delivery
   * succeeded. Media sessions therefore retain a separate first-frame timer,
   * while every session gets a maximum-duration timer and heartbeat loop.
   */
  async start(): Promise<void> {
    if (this.#closed) throw new Error("PPCS camera lookup cancelled");

    // Bind an ephemeral UDP port, then try LAN and cloud lookup addresses. A
    // successful CAM_ID response means the peer is reachable, not that video
    // has started yet.
    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.#lookupCancel = null;
        this.close("start_failed");
        reject(new PpcsLookupTimeoutError());
      }, Math.min(this.#options.lookupTimeoutMs ?? 20_000,
        this.#options.startupDeadlineMilliseconds === undefined ? 20_000
          : Math.max(0, this.#options.startupDeadlineMilliseconds - performance.now())));
      this.#lookupCancel = () => {
        clearTimeout(timeout);
        reject(new Error("PPCS camera lookup cancelled"));
      };
      this.#socket.once("error", (error) => {
        clearTimeout(timeout);
        this.#lookupCancel = null;
        this.close("start_failed");
        reject(error);
      });
      const onMessage = (message: Buffer, info: RemoteInfo, socket: Socket): void => {
        try {
          if (this.#handle(message, info, socket)) { clearTimeout(timeout); this.#lookupCancel = null; resolve(); }
        } catch (error) { clearTimeout(timeout); this.#lookupCancel = null; reject(error); }
      };
      observeRawSocket(this.#socket, "ppcs", "udp");
      this.#socket.on("message", (message, info) => onMessage(message, info, this.#socket));
      this.#socket.bind(0, async () => {
        if (this.#closed) return;
        try {
          this.#socket.setRecvBufferSize(PPCS_RECEIVE_BUFFER_BYTES);
        } catch {

          // Some hosts cap the UDP receive buffer below the requested size.
        }
        try {
          this.#socket.setBroadcast(true);
          this.#lookupBroadcastEnabled = true;
        } catch {
          this.stats.localLookupSendErrors++;
        }
        const port = this.#socket.address().port;
        void detectLocalIpv4().then((host) => {
          if (host && !this.#closed) this.#selfAddress = { host, port };
        });
        this.#lookupSockets = new PpcsLookupSocketPool(this.#socket, onMessage, (error) => {
          clearTimeout(timeout);
          this.#lookupCancel = null;
          this.close("start_failed");
          reject(error);
        });
        if (decodeCloudAddresses(this.#options.appConnection).length > 0) await this.#lookupSockets.bindProbes();
        if (this.#closed) return;
        this.#lookup();
        this.#lookupTimer = setInterval(() => this.#lookup(), LOOKUP_RETRY_MILLISECONDS);
        this.#lookupTimer.unref?.();
      });
    });

    // Lookup can resolve just before the owning viewer closes this session.
    if (this.#closed) throw new Error("PPCS camera lookup cancelled");
    const maximumLifetime = (this.#options.maxSeconds ?? 30) * 1_000;
    this.#sessionDeadline = Date.now() + maximumLifetime;
    this.#liveDeadline = performance.now() + maximumLifetime;
    this.#maximumDurationTimer = setTimeout(() => this.close("max_duration"), maximumLifetime);
    if (this.#options.purpose !== "control" && this.#options.purpose !== "passive") {
      this.#firstFrameTimer = setTimeout(
        () => this.close("first_frame_timeout"),
        Math.min(FIRST_VIDEO_FRAME_TIMEOUT_MILLISECONDS, this.#options.startupDeadlineMilliseconds === undefined
          ? FIRST_VIDEO_FRAME_TIMEOUT_MILLISECONDS : Math.max(0, this.#options.startupDeadlineMilliseconds - performance.now())),
      );
    }
    this.#heartbeat = setInterval(() => {
      if (!this.#remote) return;
      this.#send(REQ.ping, Buffer.alloc(0), this.#remote);
      if ((this.#options.purpose === "control" || this.#options.purpose === "passive") && this.stats.mediaStartAttempts === 0) return;
      if (usesT8210StationHeartbeatProfile(this.#options)) {

        // The official app keeps this exact attached route alive with a
        // station-channel nudge while child-channel media continues flowing.
        this.#sendCommand(1139, voidPayload(255));
      }
      const now = performance.now();
      if (this.#originalHomeBase) {

        // v4 never restarts this encoder in place. End a stalled source after the
        // reassert and recovery windows that newer attached routes receive.
        if (this.#lastDeliveredMediaFrameAt !== null
          && now - this.#lastDeliveredMediaFrameAt >= ATTACHED_MEDIA_STALL_MILLISECONDS * 2) this.close("media_stall");
        return;
      }
      if (this.#options.homeBaseAttached && this.#level2Key) {

        // Delta frames can arrive before a viewer can start decoding. Leave
        // an acknowledged first start alone while its decoder deadline is armed.
        const awaitingAcknowledgedStartup = this.#firstFrameTimer !== null
          && this.stats.mediaStartAttempts === 1 && this.stats.mediaStartAcknowledged === 1;
        const recovery = awaitingAcknowledgedStartup ? null : attachedMediaStallRecoveryAction(
          this.#lastDeliveredMediaFrameAt,
          this.#lastAttachedMediaReassertAt,
          now,
        );
        if (recovery === "close") {
          this.close("media_stall");
          return;
        }
        if (recovery === "reassert") this.#startAttachedMedia();
      }
      else if (needsStandaloneMediaReassert(
        Boolean(this.#options.homeBaseAttached),
        this.#lastDeliveredMediaFrameAt,
        now,
      )) {
        this.#startOwnMedia();
      }
      else if (!this.#options.homeBaseAttached) this.#sendCommand(1139, voidPayload(this.#options.channel));
    }, 5_000);
    this.#heartbeat.unref?.();
  }

  /**
   * Send camera enablement value 0 or 1 and await its command-result frame.
   *
   * A missing result rejects with {@link CameraControlAcknowledgementTimeoutError}
   * because the UDP write may still have reached the camera. The provider can
   * then perform a fresh readback instead of sending the command twice. The
   * standalone C31 uses its native privacy wrapper without a result frame and
   * always requires the provider to confirm its state independently.
   */
  async writeCameraEnabled(rawValue: number): Promise<void> {
    if (this.#alarmRead) throw new Error("Alarm state read owns this session");
    if (this.#options.purpose !== "control") throw new Error("Camera control requires a control session");
    if (!this.#remote) throw new Error("Camera control session is not connected");
    const accountId = this.#options.accountId;
    if (!accountId) throw new Error("Camera control account identity is unavailable");
    if (rawValue !== 0 && rawValue !== 1) throw new Error("Camera enablement value must be 0 or 1");
    if (this.#options.homeBaseAttached) await this.#waitForLevel2Key();
    if (this.#options.cameraModel === "T817L" && this.#options.homeBaseAttached === false && this.#options.channel === 0) {
      await this.#waitForLevel2Key();
      const transaction = Date.now();
      for (let index = 0; index < 3; index += 1) {
        this.#sendCommand(1350, buildStandaloneC31EnabledPayload(rawValue, accountId, this.#level2Key!, this.#level2Seq++, transaction));
        await delay(200);
      }
      return;
    }
    const body = buildCameraEnableBody(this.#options.channel, rawValue, accountId);
    const acknowledgement = this.#waitForControlResult(1035);
    if (this.#options.homeBaseAttached) {
      const sequence = this.#level2Seq++;
      const encrypted = encryptLevel2(body, this.#level2Key!, sequence);
      const header = commandHeader(this.#seq++, 1035);
      this.#send(
        REQ.data,
        Buffer.concat([header, rawPayload(encrypted, this.#options.channel, 8, [8, 0], 0)]),
        this.#remote,
      );
    } else {
      const encrypted = encryptLevel1(body, commandKey(this.#options.stationSerial, this.#options.p2pDid));
      this.#sendCommand(1035, rawPayload(encrypted, this.#options.channel, 1, [1, 0], 0));
    }
    await acknowledgement;
  }

  /** Send the standalone 1224 mode command over the camera's direct route. */
  async writeStandaloneGuardMode(mode: number, userName: string): Promise<void> {
    if (this.#alarmRead) throw new Error("Alarm state read owns this session");
    if (this.#options.purpose !== "control") throw new Error("Guard-mode control requires a control session");
    if (!this.#remote) throw new Error("Guard-mode control session is not connected");
    if (this.#options.homeBaseAttached) throw new Error("Standalone guard-mode control requires a direct camera route");
    if (![0, 1, 63].includes(mode)) throw new Error("Unsupported standalone camera guard mode");
    const accountId = this.#options.accountId;
    if (!accountId || !userName) throw new Error("Standalone guard-mode account identity is unavailable");
    const value = buildStandaloneGuardModeValue(
      accountId,
      userName,
      mode,
    );
    const encrypted = encryptLevel1(
      Buffer.from(value),
      commandKey(this.#options.stationSerial, this.#options.p2pDid),
    );
    this.#sendCommand(1350, rawPayload(encrypted, 0, 1, [1, 0], 0));
  }

  /**
   * Read camera-owned settings without changing preferences or stored media.
   *
   * Exact standalone C31 sessions use the SDK integer query on station channel
   * 255. Other routes retain their direct camera-channel query. Decoded replies
   * must satisfy the parameter-table schema and belong to this owned session.
   * The C35 profile requires authenticated protection. The S100 diagnostic
   * sends one direct query and checks for a transport acknowledgement and a
   * legacy-protected parameter table on the same peer. It returns no values,
   * never negotiates a fallback for a write, and makes no siren claim.
   */
  async readCameraInfo(profile?: "c35-spotlight-state" | "s100-legacy"): Promise<readonly PpcsCameraInfoParam[]> {
    const c35 = profile === "c35-spotlight-state";
    const s100 = profile === "s100-legacy";
    if (profile !== undefined && (this.#options.channel !== 0 || this.#options.homeBaseAttached !== false
      || this.#options.purpose !== "control" || !this.#options.modelControlTrial
      || (c35 ? this.#options.cameraModel !== "T8110" || this.#options.cameraDeviceType !== 10035
        : !s100 || this.#options.cameraModel !== "T84A1" || this.#options.cameraDeviceType !== 151
          || !this.#options.accountId || !!this.#pendingControl || !!this.#pendingControlQuery
          || !!this.#pending2cLightState || !!this.#recordings || !!this.#alarmRead))) {
      throw new CameraInfoReadError("unavailable");
    }
    if (this.#options.purpose !== "control" && !this.#allowsViewerPanControl()) {
      return Promise.reject(new Error("Camera-info refresh requires a control session"));
    }
    if (this.#closed || !this.#remote) return Promise.reject(new CameraInfoReadError("unavailable"));
    if (this.#options.homeBaseAttached) {
      return Promise.reject(new Error("Direct camera-info refresh does not support a HomeBase route"));
    }
    if (this.#pendingCameraInfo) {
      return Promise.reject(new Error("Camera-info refresh is already in progress"));
    }
    const standaloneT8417 = this.#options.cameraModel === "T8417" && this.#options.cameraDeviceType === 105
      && this.#options.stationModel === "T8417" && this.#options.homeBaseAttached === false && this.#options.channel === 0;
    if (c35 || standaloneT8417 || this.#options.cameraModel === "T8171"
      || (this.#options.cameraModel === "T817L" && this.#options.channel === 0)) {
      try { await this.#waitForLevel2Key(); } catch (error) {
        if (c35) throw new CameraInfoReadError("unavailable");
        throw error;
      }
    }
    if (this.#closed || !this.#remote) throw new CameraInfoReadError("unavailable");
    if (this.#pendingCameraInfo) throw new Error("Camera-info refresh is already in progress");
    const query = c35 ? buildC35CameraInfoQueryPayload(this.#level2Key!, this.#level2Seq++)
      : standaloneT8417 || (this.#options.cameraModel === "T817L" && this.#options.channel === 0)
        ? buildC31CameraInfoQueryPayload() : voidPayload(this.#options.channel);
    const initialFrames = this.stats.cameraInfoFrames;
    return new Promise<readonly PpcsCameraInfoParam[]>((resolve, reject) => {
      const timer = setTimeout(() => {
        const pending = this.#pendingCameraInfo;
        this.#pendingCameraInfo = null;
        reject(new CameraInfoReadError(pending?.s100Read?.observed && !pending.s100Read.acknowledged
          ? "request_unacknowledged" : pending?.protectionFailure ?? cameraInfoTimeoutReason(
          this.stats.cameraInfoFrames > initialFrames, this.stats.cameraInfoDecoded, this.stats.cameraInfoParseStage,
        ), pending?.protectionObserved));
      }, CONTROL_TIMEOUT_MILLISECONDS);
      this.#pendingCameraInfo = { resolve, reject, timer, protectedReply: c35,
        ...(s100 ? { s100Read: { sequence: this.#seq & 0xffff, acknowledged: false, observed: false } } : {}) };
      try { this.#sendCommand(1103, query); } catch {
        clearTimeout(timer);
        this.#pendingCameraInfo = null;
        reject(new CameraInfoReadError("unavailable"));
      }
    });
  }

  /**
   * Own one experimental T8170 read slot through key negotiation and response.
   * Only the clear read query is dispatched. The result is uncorrelated evidence,
   * and close retires it without changing ordinary camera-info statistics.
   */
  async readT8170AlarmState(): Promise<AlarmStateTrialResult> {
    const unavailable: AlarmStateTrialResult = { outcome: "unavailable", frames: 0, parseStage: "none", keyReady: false };
    if (this.#closed || !this.#remote || this.#options.purpose !== "control" || !this.#options.modelControlTrial
      || this.#options.cameraModel !== "T8170" || this.#options.channel !== 0 || this.#options.homeBaseAttached
      || this.#pendingCameraInfo || this.#pendingControl || this.#pending2cLightState || this.#pendingControlQuery || this.#alarmReadUsed) return unavailable;
    let resolve!: (value: AlarmStateTrialResult) => void;
    const result = new Promise<AlarmStateTrialResult>(done => { resolve = done; });
    const owner: AlarmReadOwner = { resolve, dispatched: false, keyWaitSucceeded: false, frames: 0, parseStage: "none" };
    this.#alarmRead = owner; this.#alarmReadUsed = true;
    const timer = setTimeout(() => this.#finishAlarmRead("unavailable"), CONTROL_TIMEOUT_MILLISECONDS + 1);
    this.#pendingCameraInfo = { resolve: () => undefined, reject: () => this.#finishAlarmRead("unavailable"), timer };
    try {
      await this.#waitForLevel2Key();
      if (this.#alarmRead !== owner) return await result;
      owner.keyWaitSucceeded = true;
      if (this.#closed || !this.#remote || !this.#pendingCameraInfo) {
        this.#finishAlarmRead("unavailable"); return await result;
      }
      clearTimeout(this.#pendingCameraInfo.timer);
      const remaining = this.#sessionDeadline - Date.now();
      if (remaining <= 0) { this.#finishAlarmRead("unavailable"); return await result; }
      const responseTimer = setTimeout(() => this.#finishAlarmRead("timeout"), Math.min(CONTROL_TIMEOUT_MILLISECONDS, remaining));
      this.#pendingCameraInfo = { ...this.#pendingCameraInfo, timer: responseTimer };
      owner.dispatched = true; owner.frames = 0; owner.parseStage = "none";
      this.#sendCommand(1103, buildC31CameraInfoQueryPayload());
    } catch { this.#finishAlarmRead("unavailable"); }
    return await result;
  }

  #finishAlarmRead(outcome: "timeout" | "unavailable", decoded?: AlarmStateTrialResult): void {
    const owner = this.#alarmRead;
    if (!owner) return;
    if (this.#pendingCameraInfo) clearTimeout(this.#pendingCameraInfo.timer);
    this.#pendingCameraInfo = null; this.#alarmRead = null;
    owner.resolve(decoded ?? { outcome, frames: owner.dispatched ? owner.frames : 0,
      parseStage: owner.dispatched ? owner.parseStage : "none", keyReady: owner.keyWaitSucceeded && this.#level2Key !== null });
  }

  #inspectAlarmRead(payload: Buffer, signCode: number): void {
    const owner = this.#alarmRead;
    if (!owner?.dispatched) return;
    owner.frames = Math.min(65535, owner.frames + 1);
    const oversize = (): void => { owner.parseStage = "invalid_schema"; this.#finishAlarmRead("unavailable"); };
    if (payload.length > 262144 + 32) { oversize(); return; }
    let clear = payload;
    if (signCode === 2 || signCode === 8) {
      if (!this.#level2Key) return;
      const value = decryptLevel2(payload, this.#level2Key, signCode);
      if (!value) return;
      clear = value;
    } else if (signCode === 1 && payload.length > 0 && payload.length % 16 === 0) {
      try { clear = decryptEcb(payload, commandKey(this.#options.stationSerial, this.#options.p2pDid)); } catch { return; }
    } else if (signCode !== 0) return;
    if (clear.length > 262144) { oversize(); return; }
    owner.parseStage = "invalid_json";
    try {
      const row: unknown = JSON.parse(cameraInfoDocumentText(clear));
      owner.parseStage = "invalid_schema";
      if (!isRecord(row) || !Array.isArray(row.params)) return;
      if (row.params.length > 65535) { oversize(); return; }
      const types = new Set<number>();
      const modeRows = new Map<number, number | undefined>();
      for (const param of row.params) {
        if (!isRecord(param) || !Number.isSafeInteger(param.param_type)) continue;
        types.add(param.param_type as number);
        const type = param.param_type as number;
        if (type !== 1224 && type !== 1151) continue;
        const value = param.param_value;
        const parsed = typeof value === "number" ? value : typeof value === "string" && /^(?:[0-6]|47|63)$/.test(value) ? Number(value) : NaN;

        // A duplicate invalidates only its own observation, even if both values agree.
        const valid = !modeRows.has(type) && !Object.is(parsed, -0) && [0,1,2,3,4,5,6,47,63].includes(parsed);
        modeRows.set(type, valid ? parsed : undefined);
      }

      // The app treats 1224 as the selected mode and 1151 as the mode in effect.
      const guardMode = modeRows.get(1224), workingMode = modeRows.get(1151);
      owner.parseStage = "parsed";
      this.#finishAlarmRead("unavailable", { outcome: "decoded", parameterCount: types.size,
        ...(guardMode === undefined ? {} : { guardMode }),
        ...(workingMode === undefined ? {} : { workingMode }) });
    } catch { return; }
  }

  /**
   * Send motion detection through an owned control connection.
   *
   * Attached results must match this camera's channel. Retirement before the
   * first send is a hard no-dispatch failure; retirement after a send is
   * ambiguous and requires provider readback. The optional dispatch callback
   * marks that boundary for the provider's total deadline.
   *
   * @param confirmation Use the shorter receipt wait only when the caller will
   * retire this connection and independently confirm fresh inventory afterwards.
   */
  async writeMotionDetection(enabled: boolean, onDispatched?: () => void, confirmation?: "fresh-inventory"): Promise<void> {
    if (this.#alarmRead) throw new Error("Alarm state read owns this session");
    if (confirmation !== undefined && confirmation !== "fresh-inventory") throw new Error("Invalid motion confirmation profile");
    if (this.#options.purpose !== "control") throw new Error("Motion control requires a control session");
    if (this.#closed) throw new Error("Camera motion session closed before dispatch");
    if (this.#pendingControl || this.#pending2cLightState) throw new Error("Camera already has a control command in flight");
    if (!this.#remote) throw new Error("Motion control session is not connected");
    const accountId = this.#options.accountId;
    if (!accountId) throw new Error("Motion control account identity is unavailable");
    const attachedT8171 = this.#options.cameraModel === "T8171" && this.#options.homeBaseAttached === true;
    if (attachedT8171 && (this.#options.stationModel !== "T8030" || this.#options.cameraDeviceType !== 88
      || !Number.isInteger(this.#options.channel) || this.#options.channel < 0 || this.#options.channel > 31)) {
      throw new Error("Attached T8171 motion control requires the qualified HomeBase 3 route");
    }
    await this.#waitForLevel2Key();
    if (this.#closed) throw new Error("Camera motion session closed before dispatch");
    let sent = false;
    const dispatch = (): void => {
      if (this.#closed) {
        if (sent) throw new CameraControlAcknowledgementTimeoutError();
        throw new Error("Camera motion session closed before dispatch");
      }
      if (!sent) onDispatched?.();
      sent = true;
    };
    try {
      if ((this.#options.cameraModel === "T8171" && this.#options.homeBaseAttached !== true)
        || (this.#options.cameraModel === "T817L" && this.#options.homeBaseAttached === false)) {
        if (this.#options.homeBaseAttached || this.#options.channel !== 0) {
          throw new Error("SoloCam motion control requires a standalone channel-zero route");
        }
        const transaction = Date.now();
        for (let index = 0; index < 3; index += 1) {
          dispatch();
          this.#sendCommand(1700, buildSoloCamMotionDetectionPayload(enabled, this.#level2Key!, this.#level2Seq++, transaction));
          await delay(200);
        }
        return;
      }
      const body = buildCameraEnableBody(this.#options.channel, enabled ? 1 : 0, accountId);
      const acknowledgement = this.#waitForControlResult(1011, this.#options.homeBaseAttached ? this.#options.channel : undefined,
        confirmation === "fresh-inventory" ? 2_000 : CONTROL_TIMEOUT_MILLISECONDS);

      // Observe closure rejection even while a redundant transmission is waiting.
      void acknowledgement.catch(() => undefined);
      for (let index = 0; index < (attachedT8171 ? 1 : 3); index += 1) {
        dispatch();
        const sequence = this.#level2Seq++;
        const encrypted = encryptLevel2(body, this.#level2Key!, sequence);
        const header = commandHeader(this.#seq++, 1011);
        this.#send(REQ.data, Buffer.concat([header, rawPayload(encrypted, this.#options.channel, 8, [8, 0], 0)]), this.#remote);
        if (!attachedT8171 && index < 2) await delay(200);
      }
      await acknowledgement;
    } catch (error) {
      if (sent && this.#closed) throw new CameraControlAcknowledgementTimeoutError();
      throw error;
    }
  }

  /**
   * Prepare one owned S100 pulse and its stop pair before any command is sent.
   * Cleanup is idempotent, waits for an in-flight start and remains available on
   * this original session after provider cancellation or inventory replacement.
   */
  async prepareS100SirenTrial(route: ModelControlRoute, enabled: boolean): Promise<S100SirenTrialTransport> {
    if (this.#closed || !this.#remote || this.#pendingCameraInfo || this.#pendingControl || this.#pending2cLightState || this.#pendingControlQuery) {
      throw new S100SirenTrialError(["session_prepare"]);
    }
    if (this.#options.purpose !== "control" || !this.#options.accountId
      || !this.#options.modelControlTrial || this.#options.cameraModel !== route.model
      || this.#options.channel !== route.channel || this.#options.homeBaseAttached !== route.homeBaseAttached) {
      throw new S100SirenTrialError(["session_identity"]);
    }
    try { await this.#waitForLevel2Key(); }
    catch {
      const stages: S100SirenFailureStage[] = this.#closed || this.#level2Failure === "retired" ? ["session_prepare"]
        : this.#s100GatewayFrames === 0 ? ["session_gateway"] : ["session_cipher"];
      if (stages[0] === "session_cipher" && this.#level2Failure && this.#level2Failure !== "retired") stages.push(this.#level2Failure);
      throw new S100SirenTrialError(stages);
    }
    if (this.#closed) throw new S100SirenTrialError(["session_prepare"]);
    const frames = buildS100SirenTrialFrames(route, enabled, this.#level2Key, this.#level2Seq);
    this.#level2Seq += frames.length;
    let attempted = false, cancelled = false, ambiguous = false;
    let starting: Promise<void> | null = null, stopping: Promise<void> | null = null;
    const send = async (frame: S100SirenTrialFrame): Promise<void> => {
      if (this.#closed || !this.#remote || this.#pendingControl) throw new S100SirenTrialError([frame.stage]);
      if (frame.stage === "primary_stop" && ambiguous) {
        this.#sendCommand(frame.command, frame.payload);
        throw new S100SirenTrialError(["primary_stop"]);
      }
      const acknowledgement = this.#waitForControlResult(frame.command, frame.wireChannel, 2000);
      try {
        if (frame.stage === "start") attempted = true;
        this.#sendCommand(frame.command, frame.payload);
      }
      catch (error) {
        const pending = this.#pendingControl as PendingControl | null;
        if (pending) { clearTimeout(pending.timer); this.#pendingControl = null; pending.reject(new S100SirenTrialError([frame.stage])); }
      }
      try { await acknowledgement; }
      catch { throw new S100SirenTrialError([frame.stage]); }
    };
    return {
      start: () => {
        if (!enabled || cancelled || starting) return Promise.reject(new S100SirenTrialError(["start"]));
        starting = send(frames[0]!).catch(() => { ambiguous = true; throw new S100SirenTrialError(["start"]); });
        return starting;
      },
      stop: () => {
        cancelled = true;
        stopping ??= (async () => {
          if (starting) await starting.catch(() => undefined);
          if (enabled && !attempted) return;
          await dispatchS100SirenStops(frames.filter(frame => frame.stage !== "start"), send);
        })();
        return stopping;
      },
    };
  }

  /**
   * Submit one exact-model experimental command, with no application-level replay.
   * The caller can recheck ownership after key negotiation and before dispatch.
   * The optional dispatch observer runs immediately before the send attempt,
   * after frame construction. It does not establish delivery or acknowledgement.
   */
  async writeModelControlTrial(request: ModelControlTrial, route: ModelControlRoute, current: () => void = () => undefined,
    onDispatch: () => void = () => undefined): Promise<void> {
    if (request.action === "spotlightState") throw new Error("Spotlight state read cannot dispatch controls");
    if (request.action === "alarmState" || this.#alarmRead) throw new Error("Alarm state read cannot dispatch controls");
    if (this.#closed || this.#options.purpose !== "control" || !this.#remote || !this.#options.accountId
      || this.#options.cameraModel !== route.model || this.#options.channel !== route.channel
      || this.#options.homeBaseAttached !== route.homeBaseAttached) throw new Error("Invalid model trial session");

    // The standalone C35 manual switch uses its pinned level-one JSON path.
    // Its master-enable setting remains outside this profile.
    const e330Light = request.action === "manualLight" && isE330ManualLightTrialRoute(route);
    const legacyLight = e330Light || request.action === "manualLight" && isL40ManualLightTrialRoute(route);
    const standaloneS340Light = request.action === "manualLight" && isStandaloneS340ManualLightTrialRoute(route);
    if (!e330Light && ((request.action === "spotlight" && !(route.model === "T8110" && route.deviceType === 10035))
      || request.action === "ptz" || route.homeBaseAttached || standaloneS340Light)) await this.#waitForLevel2Key();
    current();
    const frame = buildModelControlTrialPayload(request, route, this.#options.accountId,
      commandKey(this.#options.stationSerial, this.#options.p2pDid), this.#level2Key, this.#level2Seq++, Date.now());
    const acknowledgement = this.#waitForControlResult(frame.command, this.#options.channel, CONTROL_TIMEOUT_MILLISECONDS,
      request.action === "manualLight" && !legacyLight, legacyLight && !e330Light, legacyLight, e330Light);
    try { onDispatch(); this.#sendCommand(frame.command, frame.payload); }
    catch (error) { void acknowledgement.catch(() => undefined); throw error; }
    await acknowledgement;
  }

  /** Only a current decoded HB3 viewer can lend its negotiated transport to a child control. */
  hasHomeBaseViewerBinding(binding: Pick<PpcsCameraOptions, "stationSerial" | "p2pDid" | "appConnection" | "channel" | "accountId">): boolean {
    return this.#homeBaseViewerReady() && this.#matchesViewerBinding(binding);
  }

  /** Only a current decoded direct T8417 viewer can lend its negotiated transport to its own control. */
  hasDirectViewerBinding(binding: Pick<PpcsCameraOptions, "stationSerial" | "p2pDid" | "appConnection" | "channel" | "accountId">): boolean {
    return this.#directViewerReady() && this.#matchesViewerBinding(binding);
  }

  #homeBaseViewerReady(): boolean {
    if (this.#closed || !this.#remote || this.#options.homeBaseAttached !== true || (this.#options.purpose ?? "media") !== "media") return false;
    if (this.#options.stationModel !== "T8030" || this.#options.stationDeviceType !== 18) return false;
    return this.#level2Key !== null && this.stats.videoOutputFrames > 0;
  }

  #directViewerReady(): boolean {
    if (this.#closed || !this.#remote || this.#options.homeBaseAttached !== false || (this.#options.purpose ?? "media") !== "media") return false;
    if (this.#options.cameraModel !== "T8417" || this.#options.cameraDeviceType !== 105 || this.#options.channel !== 0) return false;
    if (this.#options.stationModel !== "T8417" || this.#options.stationDeviceType !== 105) return false;
    return this.#level2Key !== null && this.stats.videoOutputFrames > 0;
  }

  #matchesViewerBinding(binding: Pick<PpcsCameraOptions, "stationSerial" | "p2pDid" | "appConnection" | "channel" | "accountId">): boolean {
    return this.#options.stationSerial === binding.stationSerial && this.#options.p2pDid === binding.p2pDid
      && this.#options.appConnection === binding.appConnection && this.#options.channel === binding.channel
      && this.#options.accountId === binding.accountId;
  }

  /** A ready viewer can address its permitted channel(s); an isolated control session can address only its own channel. */
  #canRoutePanTiltTo(targetChannel: number): boolean {
    if (!Number.isInteger(targetChannel) || targetChannel < 0 || targetChannel > 254) return false;
    if (this.#homeBaseViewerReady()) return true;
    if (this.#directViewerReady()) return targetChannel === this.#options.channel;
    if (this.#options.purpose !== "control" || targetChannel !== this.#options.channel) return false;
    return true;
  }

  #hasConflictingPanTiltOperation(): boolean {
    return !!(this.#panTiltController || this.#pendingControl || this.#pendingControlQuery || this.#pending2cLightState || this.#alarmRead);
  }

  /** Own one registered controller without replacing a borrowed viewer or its media channel. */
  async movePanTilt(direction: PanTiltDirection, current: () => void,
    createController: (transport: PpcsControlTransport) => PanTiltController, targetChannel = this.#options.channel): Promise<void> {
    if (this.#closed || !this.#remote || !this.#canRoutePanTiltTo(targetChannel)
      || this.#hasConflictingPanTiltOperation() || this.#unconfirmedPanTiltChannels.has(targetChannel)) {
      throw new Error("Pan control unavailable");
    }
    let dispatched = false;
    const controller = createController({
      isConnected: () => !this.#closed && this.#remote !== null,
      decodeResult: (header, payload, command, channel) => {
        if (header.length !== 16 || channel !== targetChannel) return null;
        return decodeModelControlTrialAcknowledgement(header, payload, command, channel,
          commandKey(this.#options.stationSerial, this.#options.p2pDid), this.#level2Key);
      },
      sendJson: async (command, value, channel, check) => {
        if (this.#options.homeBaseAttached) await this.#waitForLevel2Key();
        check();
        if (this.#closed || this.#panTiltController !== controller || channel !== targetChannel) throw new Error("Pan control session retired");
        const payload = this.#options.homeBaseAttached
          ? rawPayload(encryptLevel2(Buffer.from(value), this.#level2Key!, this.#level2Seq++), channel, 8, [8, 0], 0)
          : buildStandaloneJsonControlPayload(value, channel, commandKey(this.#options.stationSerial, this.#options.p2pDid));
        this.#sendCommand(command, payload);
        dispatched = true;
      },
    });
    this.#panTiltController = controller;
    try { await controller.movePanTilt(direction, current); }
    catch (error) {
      // The receipt has no movement ID. A late result must not complete a later move on this connection.
      if (dispatched && error instanceof PanTiltAcknowledgementTimeout) this.#unconfirmedPanTiltChannels.add(targetChannel);
      throw error;
    }
    finally { controller.close(); if (this.#panTiltController === controller) this.#panTiltController = null; }
  }

  /** Return the last observed manual-light receipt window, including after session retirement. */
  controlReceiptEvidence(): PpcsControlReceiptEvidence | undefined {
    return this.#lastControlReceipt?.snapshot();
  }

  /**
   * Send one reviewed setting. The exact 2C light returns its encrypted
   * post-dispatch state notification, while other profiles require provider readback.
   */
  async writeReviewedCameraSetting(change: CameraSettingChange, route: ModelControlRoute, onDispatch: () => void): Promise<boolean | void> {
    if (this.#alarmRead) throw new Error("Alarm state read owns this session");
    const profile = cameraSettingProfile(route, change.setting);
    if (!profile || this.#closed || this.#options.purpose !== "control" || !this.#remote || !this.#options.accountId
      || this.#options.cameraModel !== route.model || this.#options.channel !== route.channel
      || this.#options.homeBaseAttached !== route.homeBaseAttached) throw new Error("Reviewed camera setting session unavailable");
    if (profile.experimental && (this.#options.stationModel !== route.peerModel || this.#options.cameraDeviceType !== route.deviceType)) {
      throw new Error("Experimental setting session unavailable");
    }
    if (profile.form === "attached-quality" && (this.#options.cameraDeviceType !== 48 || this.#options.stationModel !== "T8030")) {
      throw new Error("S340 live quality session unavailable");
    }
    if (profile.form === "privacy" && !((this.#options.cameraModel === "T8110"
      && this.#options.cameraDeviceType === 10035 && this.#options.stationModel === "T8110")
      || (this.#options.cameraModel === "T8417" && this.#options.cameraDeviceType === 105
        && this.#options.stationModel === "T8417" && this.#options.homeBaseAttached === false && this.#options.channel === 0))) {
      throw new Error("Camera enablement session unavailable");
    }
    cameraSettingWireValue(profile, change);
    if (profile.form === "solo-quality") {
      const payload = buildStandaloneJsonControlPayload(buildS220StreamingQualityControlValue(change, route), route.channel!,
        commandKey(this.#options.stationSerial, this.#options.p2pDid));
      onDispatch();
      this.#sendCommand(1700, payload);
      return;
    }
    if (profile.form === "solo-sensitivity") {
      const value = cameraSettingWireValue(profile, change);
      const payload = buildStandaloneJsonControlPayload(JSON.stringify({ commandType: 6070, data: { value } }), route.channel!,
        commandKey(this.#options.stationSerial, this.#options.p2pDid));
      onDispatch();
      this.#sendCommand(1700, payload);
      return;
    }
    if (profile.form === "motion-control") {
      const payload = buildStandaloneJsonControlPayload(buildFloodlightMotionControlValue(change, route), route.channel!,
        commandKey(this.#options.stationSerial, this.#options.p2pDid));
      onDispatch();
      this.#sendCommand(1700, payload);
      return;
    }
    if (change.setting === "manualFloodlight" && profile.form === "manual-light") {
      const payload = buildStandaloneJsonControlPayload(buildManualFloodlightControlValue(change.value), route.channel!,
        commandKey(this.#options.stationSerial, this.#options.p2pDid));
      onDispatch();
      this.#sendCommand(1700, payload);
      return;
    }
    await this.#waitForLevel2Key();
    const frame = buildReviewedCameraSettingPayload(change, route, this.#options.accountId, this.#level2Key!, this.#level2Seq++, Date.now());
    if (profile.form === "attached-light") {
      if (change.setting !== "manualFloodlight" || this.#twoCLightWriteAttempted || this.#pendingControl || this.#pending2cLightState) {
        throw new Error("2C light requires its own unused control session");
      }
      let pending!: Pending2CLightState;
      const state = new Promise<boolean>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("2C light state notification timed out")), 20_000);
        pending = { expected: change.value, dispatched: false, timer, resolve, reject };
        this.#pending2cLightState = pending;
      });
      void state.catch(() => undefined);
      try {
        onDispatch();
        pending.dispatched = true; this.#twoCLightWriteAttempted = true;
        this.#sendCommand(frame.command, frame.payload);
        return await state;
      } catch (error) {
        pending.reject(error instanceof Error ? error : new Error("2C light dispatch failed"));
        throw error;
      } finally {
        clearTimeout(pending.timer);
        if (this.#pending2cLightState === pending) this.#pending2cLightState = null;
      }
    }
    const acknowledgement = this.#waitForControlResult(frame.command, route.channel!);
    try {
      onDispatch();
      this.#sendCommand(frame.command, frame.payload);
    } catch (error) { void acknowledgement.catch(() => undefined); throw error; }
    try { await acknowledgement; }
    catch (error) {

      // Some firmware omits the acknowledgement. Keep the session alive for
      // delivery, then let fresh provider readback decide without resending.
      if (!(error instanceof CameraControlAcknowledgementTimeoutError)) throw error;
    }
  }

  /** Send only reviewed exact-C31 preferences; the provider must independently confirm inventory. */
  async writeC31Preference(name: C31Preference, value: number): Promise<void> {
    if (this.#alarmRead) throw new Error("Alarm state read owns this session");
    validateC31Preference(name, value);
    if (this.#options.purpose !== "control" || !this.#remote || !this.#options.accountId
      || this.#options.cameraModel !== "T817L" || this.#options.homeBaseAttached !== false || this.#options.channel !== 0) {
      throw new Error("Camera preference requires an owned standalone C31 control session");
    }
    await this.#waitForLevel2Key();
    const now = Date.now();
    for (let index = 0; index < 3; index += 1) {
      const frame = buildC31PreferencePayload(name, value, this.#options.accountId, this.#level2Key!, this.#level2Seq++, now);
      this.#sendCommand(frame.command, frame.payload);
      await delay(200);
    }
  }

  /** Send one E21 absolute operation on the provider-owned control session without opening live media. */
  async writeE21Preference(name: E21Preference, value: number, videoMode: 0 | 12 | null): Promise<void> {
    if (this.#alarmRead) throw new Error("Alarm state read owns this session");
    validateE21Preference(name, value);
    if (this.#options.purpose !== "control" || !this.#remote || !this.#options.accountId
      || this.#options.cameraModel !== "T8354" || this.#options.homeBaseAttached !== false || this.#options.channel !== 0) {
      throw new Error("E21 preference requires its owned direct control session");
    }
    await this.#waitForLevel2Key();
    const now = Date.now();
    for (let index = 0; index < 3; index += 1) {
      const frame = buildE21PreferencePayload(name, value, this.#options.accountId, this.#level2Key!, this.#level2Seq++, now, videoMode);
      this.#sendCommand(frame.command, frame.payload);
      await delay(200);
    }
  }

  /** Send the native standalone audio setting; callers must confirm fresh inventory readback. */
  async writeAudioRecording(enabled: boolean): Promise<void> {
    if (this.#alarmRead) throw new Error("Alarm state read owns this session");
    if (this.#options.purpose !== "control" || !this.#remote || !this.#options.accountId) {
      throw new Error("Audio recording requires a connected account-owned control session");
    }
    if (!["T8171", "T817L"].includes(this.#options.cameraModel ?? "") || this.#options.homeBaseAttached || this.#options.channel !== 0) {
      throw new Error("Audio recording requires a standalone SoloCam channel-zero route");
    }
    await this.#waitForLevel2Key();
    const transaction = Date.now();
    for (let index = 0; index < 3; index += 1) {
      this.#sendCommand(1700, buildSoloCamAudioRecordingPayload(enabled, this.#level2Key!, this.#level2Seq++, transaction));
      await delay(200);
    }
  }

  /** Send a native quality preference; fresh cloud confirmation remains the caller's responsibility. */
  async writeStreamingQuality(quality: number): Promise<void> {
    if (this.#alarmRead) throw new Error("Alarm state read owns this session");
    if (this.#options.purpose !== "control" || !this.#remote || !this.#options.accountId) {
      throw new Error("Streaming quality requires a connected account-owned control session");
    }
    if (!["T8171", "T817L"].includes(this.#options.cameraModel ?? "") || this.#options.homeBaseAttached || this.#options.channel !== 0) {
      throw new Error("Streaming quality requires a standalone SoloCam channel-zero route");
    }
    const builder = this.#options.cameraModel === "T817L"
      ? buildStandaloneC31StreamingQualityPayload : buildSoloCamStreamingQualityPayload;

    // Reject invalid preferences before opening authenticated command state.
    if (this.#options.cameraModel === "T817L" && ![0, 2, 3].includes(quality)) throw new Error("Unsupported C31 streaming quality");
    await this.#waitForLevel2Key();
    const transaction = Date.now();
    for (let index = 0; index < 3; index += 1) {
      this.#sendCommand(1350, builder(quality, this.#options.accountId, this.#level2Key!, this.#level2Seq++, transaction));
      await delay(200);
    }
  }

  /**
   * Send the T8210-family command-1013 Auto night-vision switch.
   *
   * This observed command uses the legacy direct binary envelope even for an
   * attached camera. It is retransmitted three times and waits for one result.
   */
  async writeAutoNightVision(enabled: boolean): Promise<void> {
    if (this.#alarmRead) throw new Error("Alarm state read owns this session");
    if (this.#options.purpose !== "control") throw new Error("Auto night vision control requires a control session");
    if (!this.#remote) throw new Error("Auto night vision control session is not connected");
    if (!this.#options.homeBaseAttached) throw new Error("Auto night vision control requires a HomeBase-attached camera");
    const accountId = this.#options.accountId;
    if (!accountId) throw new Error("Auto night vision control account identity is unavailable");
    const body = buildAutoNightVisionCommandBody(
      this.#options.channel,
      enabled,
      accountId,
      commandKey(this.#options.stationSerial, this.#options.p2pDid),
    );
    const acknowledgement = this.#waitForControlResult(1013);
    for (let index = 0; index < 3; index += 1) {
      this.#sendCommand(1013, body);
      if (index < 2) await delay(200);
    }
    await acknowledgement;
  }

  /**
   * Send the night-vision mode command using the provider-approved peer route.
   *
   * Model-approved modes are wrapped in command 1350 and sent three times through
   * the negotiated level-two channel for attached cameras. An eligible standalone
   * C31 uses its authenticated native wrapper. The E30 uses level one and drains
   * its final transmission before closure. These paths do not await a result
   * frame, so the provider must confirm each preference through fresh readback.
   */
  async writeNightVision(mode: number): Promise<void> {
    if (this.#alarmRead) throw new Error("Alarm state read owns this session");
    if (this.#options.purpose !== "control") throw new Error("Night vision control requires a control session");
    if (!this.#remote) throw new Error("Night vision control session is not connected");
    const standalone = this.#options.homeBaseAttached === false
      && this.#options.standaloneNightVisionSupported === true
      && ["T8171", "T817L", "T8425"].includes(this.#options.cameraModel ?? "") && this.#options.channel === 0;
    if (!this.#options.homeBaseAttached && !standalone) throw new Error("Night vision control requires a HomeBase-attached camera");
    const accountId = this.#options.accountId;
    if (!accountId) throw new Error("Night vision control account identity is unavailable");
    const maximumMode = this.#options.cameraModel === "T8171" ? 3 : 2;
    if (!Number.isSafeInteger(mode) || mode < 0 || mode > maximumMode
      || (this.#options.cameraModel === "T8171" && mode === 2)
      || (this.#options.cameraModel === "T8223" && ![0, 1].includes(mode))) {
      throw new Error("Night vision mode is not supported for this camera model");
    }
    if (standalone && this.#options.cameraModel === "T817L") {
      if (![0, 1, 2].includes(mode)) throw new Error("Unsupported C31 night vision mode");
      await this.#waitForLevel2Key();
      const transaction = Date.now();
      for (let index = 0; index < 3; index += 1) {
        this.#sendCommand(1350, buildStandaloneC31NightVisionPayload(mode, accountId, this.#level2Key!, this.#level2Seq++, transaction));
        await delay(200);
      }
      return;
    }
    if (standalone) {
      const body = encryptLevel1(buildNightVisionBody(0, mode, accountId), commandKey(this.#options.stationSerial, this.#options.p2pDid));
      for (let index = 0; index < 3; index += 1) {
        this.#sendCommand(1350, rawPayload(body, 0, 1, [1, 0], 0));
        await delay(200);
      }
      return;
    }
    await this.#waitForLevel2Key();

    // Replay this idempotent write so the HomeBase radio hop can tolerate a lost UDP frame.
    for (let index = 0; index < 3; index += 1) {
      const level2Sequence = this.#level2Seq++;
      const body = encryptLevel2(buildNightVisionBody(this.#options.channel, mode, accountId), this.#level2Key!, level2Sequence);
      const header = commandHeader(this.#seq++, 1350);
      this.#send(REQ.data, Buffer.concat([header, rawPayload(body, 0, 8, [8, 0], 0)]), this.#remote);
      if (index < 2) await delay(200);
    }
  }

  /**
   * Send the observed command-1202 camera siren duration three times.
   *
   * This low-level method validates only that the duration is a non-negative
   * whole number. The provider owns the supported upper limit and any readback
   * or stop policy. Resolution confirms transmission, not siren activation.
   */
  async writeCameraSiren(durationSeconds: number): Promise<void> {
    if (this.#alarmRead) throw new Error("Alarm state read owns this session");
    if (this.#options.purpose !== "control") throw new Error("Camera siren control requires a control session");
    if (!this.#remote) throw new Error("Camera siren control session is not connected");
    const accountId = this.#options.accountId;
    if (!accountId) throw new Error("Camera siren control account identity is unavailable");
    if (!Number.isSafeInteger(durationSeconds) || durationSeconds < 0) throw new Error("Camera siren duration must be a non-negative whole number");
    const body = buildIntStringCommandBody(durationSeconds, this.#options.channel, accountId, commandKey(this.#options.stationSerial, this.#options.p2pDid));
    for (let index = 0; index < 3; index += 1) {
      this.#sendCommand(1202, body);
      if (index < 2) await delay(200);
    }
  }

  /** Play admitted AAC on this existing C31 media session and always close its speaker path. */
  async playC31Audio(audio: Buffer, signal?: AbortSignal): Promise<void> {
    if (this.#closed || !this.#remote || this.#speaker || (this.#options.purpose === "control" || this.#options.purpose === "passive")
      || this.#options.cameraModel !== "T817L" || this.#options.homeBaseAttached || this.#options.channel !== 0) {
      throw new Error("Speaker playback requires an idle owned standalone C31 media session");
    }
    await this.#waitForLevel2Key();
    const sender = this.#createC31Speaker();
    try { await sender.play(audio, signal); }
    catch (error) { this.close("client_stop"); throw error; }
    finally { sender.close(); if (this.#speaker === sender) this.#speaker = null; }
  }

  /**
   * Stream transient native AAC through this original C31 connection.
   * The caller owns input cancellation and source retention. Input failures stop
   * only the speaker, while a failed stop retires the original transport.
   */
  async playC31AudioStream(frames: AsyncIterable<Buffer>, signal?: AbortSignal, finished?: (summary: C31SpeakerSummary) => void): Promise<void> {
    if (this.#closed || !this.#remote || this.#speaker || this.#options.purpose === "control" || this.#options.purpose === "passive"
      || this.#options.cameraModel !== "T817L" || this.#options.cameraDeviceType !== 10031
      || this.#options.homeBaseAttached || this.#options.channel !== 0) {
      throw new Error("Live speaker requires the owned standalone C31 media session");
    }
    await this.#playSharedSpeaker(frames, false, signal, finished);
  }

  /** Borrow the existing T8210 viewer for attached-camera microphone audio. */
  async playHb2DoorbellAudioStream(frames: AsyncIterable<Buffer>, signal?: AbortSignal, finished?: (summary: C31SpeakerSummary) => void): Promise<void> {
    if (this.#speaker || !this.#hb2TalkbackViewerReady()) {
      throw new Error("Live speaker requires a playing T8210 on HomeBase 2");
    }
    await this.#playSharedSpeaker(frames, true, signal, finished);
  }

  /** Check that the active speaker still belongs to the selected doorbell and peer. */
  hasHb2TalkbackViewerBinding(binding: Pick<PpcsCameraOptions, "stationSerial" | "p2pDid" | "appConnection" | "channel" | "accountId">): boolean {
    return this.#hb2TalkbackViewerReady() && this.#matchesViewerBinding(binding);
  }

  /** Require an original media owner that has already delivered video. */
  #hb2TalkbackViewerReady(): boolean {
    return !this.#closed && this.#remote !== null && (this.#options.purpose ?? "media") === "media"
      && this.#options.cameraModel === "T8210" && this.#options.cameraDeviceType === 7
      && this.#options.homeBaseAttached === true && this.#options.stationModel === "T8010"
      && this.#options.stationDeviceType === 0 && Number.isInteger(this.#options.channel)
      && this.#options.channel >= 0 && this.#options.channel <= 31 && this.stats.videoOutputFrames > 0;
  }

  /** Keep the original viewer until the bounded microphone sender has stopped. */
  async #playSharedSpeaker(frames: AsyncIterable<Buffer>, attached: boolean, signal?: AbortSignal,
    finished?: (summary: C31SpeakerSummary) => void): Promise<void> {
    await this.#waitForLevel2Key();
    const sender = this.#createC31Speaker(attached);
    try { await sender.stream(frames, signal); }
    finally {
      try { sender.close(); }
      catch (error) { this.close("client_stop"); throw error; }
      finally { if (this.#speaker === sender) this.#speaker = null; finished?.(sender.summary); }
    }
  }

  /** Reserve this original session's one speaker after its key has settled. */
  #createC31Speaker(attached = false): C31TalkbackSender {
    if (this.#closed || !this.#remote || this.#speaker || !this.#level2Key) throw new Error("Speaker connection unavailable");
    const channel = attached ? this.#options.channel : 0;
    const control = (commandType: 1001 | 1002): void => {
      if (attached) {
        const body = Buffer.alloc(4);
        body.writeUInt32LE(channel);
        const command = commandType === 1001 ? 1005 : 1006;
        this.#sendCommand(command, rawPayload(encryptLevel2(body, this.#level2Key!, this.#level2Seq++), channel, 8, [8, 0], 0));
        return;
      }
      const value = JSON.stringify({ commandType, data: { transaction: `${Date.now()}` } });
      this.#sendCommand(1700, rawPayload(encryptLevel2(Buffer.from(value), this.#level2Key!, this.#level2Seq++), 0, 8, [8, 0], 0));
    };
    const sender = new C31TalkbackSender({ start: () => control(1001), stop: () => {
      try { control(1002); }
      catch (error) { this.close("client_stop"); throw error; }
    },
      send: (frame, retrySequence) => {
        if (this.#closed || !this.#remote) throw new Error("Speaker connection closed");
        const sequence = retrySequence ?? (this.#speakerSequence++ & 0xffff);
        const packet = Buffer.concat([DATA.video, u16(sequence), MAGIC, u16le(1301),
          rawPayload(c31TalkbackBody(frame, channel), channel, 0, [1, 0], 0)]);
        this.#send(REQ.data, packet, this.#remote);
        return sequence;
      } });
    this.#speaker = sender;
    return sender;
  }

  /** Transmit a native C31 alarm action; the provider owns pulse timing, cancellation and stop. */
  async writeStandaloneC31Siren(enabled: boolean): Promise<void> {
    if (this.#alarmRead) throw new Error("Alarm state read owns this session");
    if (this.#options.purpose !== "control" || !this.#remote
      || this.#options.cameraModel !== "T817L" || this.#options.homeBaseAttached || this.#options.channel !== 0) {
      throw new Error("C31 siren requires its connected direct channel-zero control session");
    }
    const accountId = this.#options.accountId;
    if (!accountId) throw new Error("C31 siren requires its owning administrator identity");
    await this.#waitForLevel2Key();
    if (typeof enabled !== "boolean") throw new Error("C31 siren requires an absolute boolean action");
    const now = Date.now();
    const commands = enabled ? [1350] : [1201, 1202];
    for (const command of commands) {
      for (let index = 0; index < 3; index += 1) {
        const payload = enabled
          ? buildStandaloneC31SirenStartPayload(accountId, this.#level2Key!, this.#level2Seq++, now)
          : buildStandaloneC31SirenStopPayload(command as 1201 | 1202, this.#level2Key!, this.#level2Seq++);
        this.#sendCommand(command, payload);
        if (index < 2) await delay(200);
      }
      if (command === 1201) await delay(200);
    }
  }

  /** Send the native manual light action on a provider-authorized standalone C31. */
  async writeStandaloneC31Light(enabled: boolean): Promise<void> {
    if (this.#alarmRead) throw new Error("Alarm state read owns this session");
    if (this.#options.cameraModel !== "T817L" || this.#options.homeBaseAttached || this.#options.channel !== 0) {
      throw new Error("C31 manual light requires its direct channel-zero route");
    }
    await this.#sendControlPayload(1400, { value: enabled ? 1 : 0, transaction: `${Date.now()}` });
  }

  /** Send a provider-admitted standalone timed-light on or off command. */
  async writeTimedCameraLight(enabled: boolean): Promise<void> {
    if (this.#alarmRead) throw new Error("Alarm state read owns this session");
    if (this.#options.purpose !== "control") throw new Error("Camera light control requires a control session");
    if (!this.#remote) throw new Error("Camera light control session is not connected");
    if (this.#options.homeBaseAttached) throw new Error("Timed camera light control requires a standalone camera");
    const payload = buildStandaloneJsonControlPayload(
      buildTimedCameraLightControlValue(enabled),
      this.#options.channel,
      commandKey(this.#options.stationSerial, this.#options.p2pDid),
    );

    // The vendor path is fire-and-forget and reports no durable light state.
    // Repeat the idempotent frame so one lost UDP datagram does not lose the action.
    for (let index = 0; index < 3; index += 1) {
      this.#sendCommand(1700, payload);
      if (index < 2) await delay(200);
    }
  }

  /** Send command 1400 using the direct spotlight family's integer and account envelope. */
  async writeStandaloneCameraLight(enabled: boolean): Promise<void> {
    if (this.#alarmRead) throw new Error("Alarm state read owns this session");
    if (this.#options.purpose !== "control") throw new Error("Camera light control requires a control session");
    if (!this.#remote) throw new Error("Camera light control session is not connected");
    if (this.#options.homeBaseAttached) throw new Error("Standalone camera light control requires a direct camera");
    const accountId = this.#options.accountId;
    if (!accountId) throw new Error("Camera light control account identity is unavailable");
    const body = buildStandaloneCameraLightBody(
      this.#options.channel,
      enabled,
      accountId,
      commandKey(this.#options.stationSerial, this.#options.p2pDid),
    );

    // The vendor path is fire-and-forget and reports no durable light state.
    // Repeat the idempotent frame so one lost UDP datagram does not lose the action.
    for (let index = 0; index < 3; index += 1) {
      this.#sendCommand(1400, body);
      if (index < 2) await delay(200);
    }
  }

  /** Read saved reply metadata on an exclusive attached-doorbell control session. */
  async queryQuickResponses(): Promise<readonly DoorbellQuickResponse[]> {
    this.#assertQuickResponseSession();
    return parseQuickResponseList(await this.#queryControlPayload(6237, {}));
  }

  /** Wake video, dispatch one saved reply, and retain this owned connection for its audio. */
  async playQuickResponse(id: number, current: () => void): Promise<void> {
    this.#assertQuickResponseSession();
    if (!validQuickResponseId(id)) throw new Error("Saved reply is unavailable");
    await this.#preparePanMotorView();
    current();
    const payload = rawPayload(encryptLevel2(buildCameraEnableBody(this.#options.channel, id,
      this.#options.accountId!), this.#level2Key!, this.#level2Seq++), this.#options.channel, 8, [8, 0], 0);
    const acknowledged = this.#waitForControlResult(1706, this.#options.channel, CONTROL_TIMEOUT_MILLISECONDS);
    try { this.#sendCommand(1706, payload); }
    catch (error) { void acknowledged.catch(() => undefined); throw error; }
    await acknowledged;
    current();

    // Saved replies have no completion event. Keep the connection alive without
    // retransmitting the action, then let the provider await normal teardown.
    await delay(15_000);
    current();
  }

  /** Keep this write outside normal viewers and unrelated control sessions. */
  #assertQuickResponseSession(): void {
    if (this.#closed || !this.#remote || this.#options.purpose !== "control" || !this.#options.homeBaseAttached
      || !["T8210", "T8214"].includes(this.#options.cameraModel) || this.#options.stationModel !== "T8030"
      || !this.#options.accountId || this.#options.channel < 0 || this.#options.channel > 254) {
      throw new Error("Saved reply session unavailable");
    }
  }

  /**
   * Query the camera's preset slots without fetching names or thumbnails.
   *
   * The command-1700 request receives a command-1351 notification whose inner
   * command identifies the preset query. A timeout means no readable preset
   * contract was observed and does not imply that the camera has no presets.
   */
  async queryPresetPositions(current: () => void = () => undefined): Promise<readonly CameraPresetPosition[]> {
    if (this.#options.cameraModel === "T8171" && this.#options.homeBaseAttached) await this.#preparePanMotorView();
    current();
    const payload = await this.#queryControlPayload(6034, this.#options.cameraModel === "T8171"
      ? buildSoloCamPanControlData(6034) : { value: 0 });
    current();
    if (this.#options.cameraModel === "T814X") return parseC37PresetPositions(payload);
    return parseCameraPresetPositions(payload);
  }

  /**
   * Move to a stored position using the model's native absolute command.
   * Direct C31 and SoloCam movement require decoded live video. An owned control
   * connection drains temporary video; an existing viewer retains its output.
   * C37 sends once on its exclusive control session and requires a matching
   * acknowledgement. That result does not establish physical position.
   */
  async selectPresetPosition(index: number, current: () => void = () => undefined): Promise<void> {
    if (!Number.isSafeInteger(index) || index < 0 || index > 9) {
      throw new Error("Camera preset index must be between 0 and 9");
    }
    if (this.#options.cameraModel === "T814X") {
      if (this.#closed || !this.#remote || this.#options.purpose !== "control"
        || this.#options.homeBaseAttached || this.#options.channel !== 0) throw new Error("C37 preset route unavailable");
      current();
      const acknowledgement = this.#waitForControlResult(1700, 0, CONTROL_TIMEOUT_MILLISECONDS);
      try { await this.#sendControlPayload(6035, { value: index, transaction: `${Date.now()}` }); }
      catch (error) { void acknowledgement.catch(() => undefined); throw error; }
      await acknowledgement;
      current();
      return;
    }
    const soloCam = this.#options.cameraModel === "T8171";
    const standaloneC31 = this.#options.cameraModel === "T817L" && !this.#options.homeBaseAttached
      && this.#options.channel === 0;
    if (soloCam || standaloneC31) await this.#preparePanMotorView();
    await this.#sendControlPayload(6035,
      soloCam ? buildSoloCamPanControlData(6035, index) : { value: index });

    // Keep standalone pan travel inside the connection that owns the command.
    await delay(soloCam || standaloneC31 ? 12_000 : 500);
    if (this.#closed) throw new Error("Camera connection closed during preset movement");
  }

  /** Enable or disable AI tracking using this model's app-confirmed command shape. */
  async writeAiTracking(enabled: boolean): Promise<void> {
    if (this.#alarmRead) throw new Error("Alarm state read owns this session");
    await this.#sendControlPayload(6016, (this.#usesSoloCamPanControl()
      || (this.#options.cameraModel === "T817L" && !this.#options.homeBaseAttached && this.#options.channel === 0))
      ? buildSoloCamPanControlData(6016, enabled ? 1 : 0) : buildAiTrackingControlData(enabled));
    await delay(500);
  }

  /**
   * Send the app-observed standalone C31 index query once on this exclusive control session.
   * The owner rechecks binding after key negotiation. Hardware effects remain
   * unconfirmed, and a timeout never establishes an empty recording list.
   */
  async readC31RecordingIndex(begin: number, end: number, current: () => void): Promise<C31IndexSummary> {
    validateC31IndexWindow(begin, end, Math.floor(Date.now() / 1000));
    this.#c31IndexBody = undefined;
    if (this.#options.purpose !== "control" || this.#closed || !this.#remote
      || this.#options.cameraModel !== "T817L" || this.#options.homeBaseAttached !== false
      || this.#options.channel !== 0 || !this.#options.accountId || this.#c31Index || this.#continuous
      || this.#pendingControl || this.#pending2cLightState || this.#pendingControlQuery || this.#pendingCameraInfo || this.#recordings) {
      throw new C31IndexError("admission");
    }
    await this.#waitForLevel2Key();
    current();
    if (this.#closed || !this.#level2Key) throw new C31IndexError("cancelled");
    if (this.#c31Index || this.#pendingControl || this.#pending2cLightState || this.#pendingControlQuery || this.#pendingCameraInfo || this.#recordings) {
      throw new C31IndexError("busy");
    }
    const transaction = `${Date.now()}`;

    // The app sends an explicit sensor and no wire transaction. Keep the local
    // owner nonce private instead of adding an unobserved request field.
    const value = buildCameraControlQueryValue(6000, { begin_time: begin, end_time: end,
      device_sn: this.#options.stationSerial, sensor_id: 0 });
    return new Promise<C31IndexSummary>((resolve, reject) => {
      const timer = setTimeout(() => this.#finishC31Index(new C31IndexError("timeout")), 15_000);
      this.#c31Index = { begin, end, owner: this.#options.accountId!, transaction, resolve, reject, timer };
      try {
        current();
        const encrypted = encryptLevel2(Buffer.from(value), this.#level2Key!, this.#level2Seq++);
        this.#sendCommand(1700, rawPayload(encrypted, 0, 8, [8, 0], 0));
      } catch (error) { this.#finishC31Index(error instanceof C31IndexError ? error : new C31IndexError(this.#closed ? "cancelled" : "session")); }
    });
  }

  /** Retrieve one index-owned ten-second continuous preview without changing recording settings. */
  async readC31ContinuousClip(begin: number, playbackAccount: string, signal: AbortSignal, current: () => void): Promise<Buffer> {
    if (this.#continuous || !playbackAccount || signal.aborted) throw new C31IndexError("admission");
    await this.readC31RecordingIndex(begin, begin + 10, current);
    requireC31ContinuousInterval(this.#c31IndexBody, begin, this.#options.accountId!);
    this.#c31IndexBody = undefined;
    current();
    const send = (data: Record<string, unknown>): void => {
      if (this.#closed || !this.#level2Key) throw new C31IndexError("cancelled");
      const value = buildCameraControlQueryValue(6001, data);
      this.#sendCommand(1700, rawPayload(encryptLevel2(Buffer.from(value), this.#level2Key, this.#level2Seq++), 0, 8, [8, 0], 0));
    };
    const reader = new C31ContinuousReader({ serial: this.#options.stationSerial, did: this.#options.p2pDid,
      start: () => { current(); send({ account_id: playbackAccount, begin_time: begin, cmd: 0,
        device_sn: this.#options.stationSerial, index: 0, play_speed: 1, play_type: 0, record_id: 0, sensor_id: 0, session_id: 125 }); },
      stop: () => send({ begin_time: 0, cmd: 3, device_sn: this.#options.stationSerial, file_path: "",
        index: 0, play_speed: 1, play_type: 0, record_id: 0, sensor_id: 0, session_id: 123 }),
      decodeReply: (payload, sign) => {
        if (sign === 1 && payload.length === 128) {
          try { return decryptEcb(payload, commandKey(this.#options.stationSerial, this.#options.p2pDid)); }
          catch { return null; }
        }
        return this.#level2Key && [2, 8].includes(sign) ? decryptLevel2(payload, this.#level2Key, sign) ?? null : null;
      },
    });
    this.#continuous = reader;
    try { return await reader.read(signal); }
    finally { reader.close(); if (this.#continuous === reader) this.#continuous = undefined; }
  }

  #finishC31Index(result: C31IndexSummary | C31IndexError): void {
    const pending = this.#c31Index;
    if (!pending) return;
    this.#c31Index = null;
    clearTimeout(pending.timer);
    if (result instanceof C31IndexError) pending.reject(result); else pending.resolve(result);
  }

  /** Query an admitted attached FamiLock once, requiring a correlated authenticated reply. */
  async readT85V0Status(identity: T85V0StatusIdentity, keyTime: number, sequence: number, current: () => void, observeBoundary: (boundary: "protection" | "reply") => void = () => undefined): Promise<T85V0StatusSummary> {
    if (this.#options.purpose !== "control" || this.#closed || !this.#remote || this.#options.cameraModel !== "T85V0"
      || this.#options.stationModel !== "T8030" || !this.#options.homeBaseAttached || identity.channel !== this.#options.channel
      || identity.accountId !== this.#options.accountId || this.#lockStatus || this.#c31Index || this.#pendingControl
      || this.#pendingControlQuery || this.#pendingCameraInfo || this.#recordings) throw new T85V0StatusError("admission");
    observeBoundary("protection");
    await this.#waitForLevel2Key(); current();
    if (this.#closed || !this.#level2Key) throw new T85V0StatusError("cancelled");
    const query = buildT85V0StatusQuery(identity, keyTime, sequence, Math.floor(Date.now() / 1000));
    return new Promise<T85V0StatusSummary>((resolve, reject) => {
      const trace = new PpcsQueryTrace(identity.channel);
      const timer = setTimeout(() => this.#finishLockStatus(new T85V0StatusError("timeout", undefined, "reply", trace.snapshot())), 15_000);
      this.#lockStatus = { identity, keyTime, sequence, resolve, reject, timer, trace };
      try {
        current();
        const encrypted = encryptLevel2(query, this.#level2Key!, this.#level2Seq++);
        observeBoundary("reply"); trace.sent(this.#seq);
        this.#sendCommand(1350, rawPayload(encrypted, identity.channel, 8, [8, 0], 0));
      } catch (error) { this.#finishLockStatus(error instanceof T85V0StatusError ? error : new T85V0StatusError("session")); }
      finally { query.fill(0); }
    });
  }

  /**
   * Ask one admitted standalone lock for its state and battery.
   *
   * These locks usually decline the level-two key and then expect the outer
   * frame in clear. A framed lock is asked only after that explicit refusal. A
   * classic lock may give no usable key answer at all, so it is asked in clear
   * and, if silent, once more under the level-one key. Control must not copy
   * that fallback without its own evidence. A known failed key exchange always
   * ends the read. The query is sent at most twice, which is safe because it can
   * only read.
   */
  async readStandaloneLockStatus(query: StandaloneLockQuery, current: () => void,
    observeBoundary: (boundary: "protection" | "reply") => void = () => undefined): Promise<T85V0StatusSummary> {
    if (this.#options.standaloneLockStatus !== true || this.#options.purpose !== "control" || this.#closed || !this.#remote
      || this.#options.homeBaseAttached || query.serial !== this.#options.stationSerial || query.accountId !== this.#options.accountId
      || this.#options.channel !== STANDALONE_LOCK_CHANNEL || this.#standaloneLock) throw new T85V0StatusError("admission");
    observeBoundary("protection");
    const classic = query.format === "classic";
    const deadline = Date.now() + (classic ? CLASSIC_LOCK_KEY_WAIT_MILLISECONDS : CONTROL_TIMEOUT_MILLISECONDS);
    const noCipher = (): boolean => classic && this.#standaloneLockKeyReply === "no_cipher";
    while (!this.#closed && !this.#level2Key && !this.#standaloneLockKeyRefused && !noCipher() && !this.stats.level2Error && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    if (this.#closed) throw new T85V0StatusError("cancelled");
    const negotiated = this.#level2Key !== null || this.#standaloneLockKeyRefused;
    if (!negotiated && (this.stats.level2Error || !classic)) {
      throw new T85V0StatusError(this.stats.level2Error ? "session" : "timeout", undefined, undefined, undefined,
        { keyReply: this.#standaloneLockKeyReply });
    }
    const protection: LockStatusProtection = this.#level2Key ? "level2" : "clear";

    // A lock asked immediately after the handshake acknowledges the datagram but never answers it.
    if (!this.#standaloneLockSettled) await new Promise(resolve => setTimeout(resolve, STANDALONE_LOCK_SETTLE_MILLISECONDS));
    this.#standaloneLockSettled = true;
    if (this.#closed) throw new T85V0StatusError("cancelled");
    current(); observeBoundary("reply");
    return new Promise<T85V0StatusSummary>((resolve, reject) => {
      const trace = new PpcsQueryTrace(STANDALONE_LOCK_CHANNEL);
      const send = (sequence: number): void => {
        const pending = this.#standaloneLock;
        if (!pending) return;
        clearTimeout(pending.timer);
        pending.sends++;
        pending.timer = setTimeout(() => {
          if (pending.sends < 2 && pending.resultCode === undefined) send(sequence + 1);
          else this.#finishStandaloneLock(new T85V0StatusError("timeout"));
        }, STANDALONE_LOCK_REPLY_MILLISECONDS);
        let body: Buffer | undefined;
        try {
          current();
          body = buildStandaloneLockStatusQuery(query, sequence, Math.floor(Date.now() / 1000));
          trace.sent(this.#seq);
          if (!negotiated && pending.sends === 2) pending.protection = "level1";
          this.#sendCommand(1350, pending.protection === "clear" ? rawPayload(body, STANDALONE_LOCK_CHANNEL, 0, [1, 0], 0)
            : pending.protection === "level1"
              ? rawPayload(encryptLevel1(body, commandKey(this.#options.stationSerial, this.#options.p2pDid)), STANDALONE_LOCK_CHANNEL, 1, [1, 0], 0)
            : rawPayload(encryptLevel2(body, this.#level2Key!, this.#level2Seq++), STANDALONE_LOCK_CHANNEL, 8, [8, 0], 0));
        } catch (error) { this.#finishStandaloneLock(error instanceof T85V0StatusError ? error : new T85V0StatusError("session")); }
        finally { body?.fill(0); }
      };
      this.#standaloneLock = { query, protection, resolve, reject, trace, send, sends: 0, timer: setTimeout(() => undefined, 0) };
      send(query.keyTime);
    });
  }

  /**
   * Send one lock or unlock command, after the caller has read the current state
   * on this same connection. A connection can do this once. The command uses the
   * session key when there is one, and then only answers under that key count.
   *
   * Silence never causes a repeat, because the bolt may already be moving. The
   * only second dispatch follows result -151, which means the lock rejected the
   * sequence without acting, together with the sequence that it then states.
   * observeSent runs just before the first datagram leaves.
   */
  async commandStandaloneLock(identity: LockCommandIdentity, command: LockCommand, sequence: number, current: () => void,
    observeSent: () => void): Promise<LockCommandAnswer> {
    if (this.#options.standaloneLockControl !== true || this.#options.standaloneLockStatus !== true || this.#options.purpose !== "control"
      || this.#closed || !this.#remote || this.#options.homeBaseAttached || this.#options.channel !== STANDALONE_LOCK_CHANNEL
      || identity.serial !== this.#options.stationSerial || identity.accountId !== this.#options.accountId
      || identity.format === "framed" && !this.#level2Key && !this.#standaloneLockKeyRefused
      || this.#standaloneLock || this.#standaloneCommandUsed) throw new T85V0StatusError("admission");
    const dispatch = (next: number): void => {
      const body = buildLockCommand(identity, command, next);
      try {
        current(); observeSent();
        this.#sendCommand(1350, this.#level2Key ? rawPayload(encryptLevel2(body, this.#level2Key, this.#level2Seq++), STANDALONE_LOCK_CHANNEL, 8, [8, 0], 0)
          : rawPayload(body, STANDALONE_LOCK_CHANNEL, 0, [1, 0], 0));
      }
      finally { body.fill(0); }
    };
    this.#standaloneCommandUsed = true;
    return new Promise<LockCommandAnswer>((resolve, reject) => {
      this.#standaloneCommand = { command, identity, resolve, resultCode: null, sequenceRefused: false, resent: false, resend: dispatch,
        timer: setTimeout(() => this.#finishStandaloneCommand(false), LOCK_COMMAND_MILLISECONDS) };
      try { dispatch(sequence); }
      catch (error) {
        clearTimeout(this.#standaloneCommand.timer); this.#standaloneCommand = null;
        reject(error instanceof T85V0StatusError ? error : new T85V0StatusError("session"));
      }
    });
  }

  /** Settle the owned command once. The caller must still confirm it with a new reading. */
  #finishStandaloneCommand(reported: boolean): void {
    const pending = this.#standaloneCommand;
    if (!pending) return;
    this.#standaloneCommand = null; clearTimeout(pending.timer);

    // A rejected sequence that was never corrected is a refusal, not silence.
    pending.resolve({ resultCode: pending.sequenceRefused ? LOCK_SEQUENCE_REFUSED : pending.resultCode, reported });
  }

  /** Apply one immediate result or notification to the owned command. */
  #handleStandaloneCommandFrame(command: number, signCode: number, payload: Buffer): void {
    const pending = this.#standaloneCommand!;
    if (this.#level2Key) {
      const clear = signCode === 2 || signCode === 8 ? decryptLevel2(payload, this.#level2Key, signCode) : undefined;
      if (!clear) return;
      payload = clear;
    } else if (signCode !== 0) return;
    if (command === 1350) {
      if (payload.length < 4) return;
      const code = payload.readInt32LE(0);
      if (code === LOCK_SEQUENCE_REFUSED && !pending.resent) { pending.sequenceRefused = true; return; }
      pending.resultCode = code;
      if (code < 0) this.#finishStandaloneCommand(false);
      return;
    }
    const record = parsePpcsControlRecord(payload);
    const notice = record ? decodeLockCommandNotice(record, pending.command, pending.identity) : null;
    if (notice?.kind === "result") { pending.resultCode = notice.code; this.#finishStandaloneCommand(notice.code === 0 && pending.identity.format === "classic"); }
    else if (notice?.kind === "sequence" && pending.sequenceRefused && !pending.resent) {
      pending.resent = true; pending.sequenceRefused = false;
      try { pending.resend(notice.next); } catch { this.#finishStandaloneCommand(false); }
    }
  }

  /** Settle once, attaching fixed progress so a silent lock differs from an unreadable answer. */
  #finishStandaloneLock(result: T85V0StatusSummary | T85V0StatusError): void {
    const pending = this.#standaloneLock;
    if (!pending) return;
    this.#standaloneLock = null; clearTimeout(pending.timer);
    const context: LockStatusFailureDetail = { protection: pending.protection,
      ...(this.#level2Key || this.#standaloneLockKeyRefused ? {} : { keyReply: this.#standaloneLockKeyReply }),
      ...(pending.resultCode === undefined ? {} : { deviceCode: pending.resultCode, resultExtraBytes: pending.resultExtraBytes ?? 0 }) };
    if (result instanceof T85V0StatusError) {
      pending.reject(new T85V0StatusError(result.stage, result.reason, "reply", pending.trace.snapshot(),
        { ...result.detail, ...context }));
    } else {
      const { keyReply } = context;
      pending.resolve({ ...result, protection: pending.protection, ...(keyReply ? { keyReply } : {}) });
    }
  }

  /**
   * Consume frames for an admitted standalone lock read.
   *
   * Returns true when ordinary camera handling must not see the frame. The lock
   * declines level two with int32 -103 in place of a cipher identifier. It does
   * so in a short frame that the camera key exchange ignores.
   */
  #handleStandaloneLockFrame(command: number, frameChannel: number | null, signCode: number, payload: Buffer): boolean {
    if (this.#options.standaloneLockStatus !== true) return false;
    if (command === 1100) {
      const named = (value: Buffer): number | null => value.length >= 4 ? value.readInt32LE(0) : null;
      let cipher = named(payload);
      if (cipher !== LEVEL_TWO_REFUSED && signCode === 1 && payload.length >= 16) {
        try { cipher = named(decryptEcb(payload.subarray(0, 16), commandKey(this.#options.stationSerial, this.#options.p2pDid))); }
        catch { cipher = null; }
      }
      this.#standaloneLockKeyReply = cipher === LEVEL_TWO_REFUSED ? "refused" : cipher === 0 ? "no_cipher" : "unusable";
      if (cipher === 0) { this.#gatewayInfoRequest.close(); return true; }
      if (cipher !== LEVEL_TWO_REFUSED) return false;
      this.#gatewayInfoRequest.close();
      if (!this.#level2Key) this.#standaloneLockKeyRefused = true;
      return true;
    }
    const pending = this.#standaloneLock;
    if (command !== 1350 && command !== 1351) return false;
    if (this.#standaloneCommand && payload.length <= 16_384 + 32) { this.#handleStandaloneCommandFrame(command, signCode, payload); return true; }
    if (!pending || payload.length > 16_384 + 32) return true;
    let clear: Buffer | undefined;
    if (signCode === 0 && pending.protection !== "level2") clear = Buffer.from(payload);
    else if (signCode === 1 && payload.length > 0 && payload.length % 16 === 0) {
      try { clear = decryptEcb(payload, commandKey(this.#options.stationSerial, this.#options.p2pDid)); } catch { clear = undefined; }
    } else if ((signCode === 2 || signCode === 8) && this.#level2Key) clear = decryptLevel2(payload, this.#level2Key, signCode);
    try {
      if (command === 1350) {

        // Zero means accepted, not answered. A framed lock answers -151 when it
        // wants another sequence, then states that number in a notification.
        const code = clear && clear.length >= 4 ? clear.readInt32LE(0) : 0;

        // Eufy's known errors are negative. A T8520 answered this read with 3,
        // whose meaning is unconfirmed, so keep listening for the full status and
        // report the value without treating it as a state.
        if (clear && code > 0 && pending.query.format === "classic") {
          pending.resultCode = code;
          pending.resultExtraBytes = clear.subarray(4).filter(byte => byte !== 0).length;
          return true;
        }
        if (code !== 0 && !(code === LOCK_SEQUENCE_REFUSED && pending.query.format === "framed")) {
          this.#finishStandaloneLock(new T85V0StatusError("rejected", undefined, undefined, undefined, { deviceCode: code }));
        }
        return true;
      }
      const record = clear ? parsePpcsControlRecord(clear) : undefined;
      const reply = record ? decodeStandaloneLockReply(record, pending.query) : null;
      pending.trace.notification(frameChannel, Boolean(record) && signCode !== 0 && signCode !== 1, reply !== null);

      // Name the protection of this answer, not of the request, because a peer may answer under weaker protection.
      const authenticated = signCode === 2 || signCode === 8;
      if (reply?.kind === "status") this.#finishStandaloneLock({ ...reply.summary, ...(authenticated ? { authenticated: true as const, serial: pending.query.serial,
        ...(pending.query.format === "framed" ? { reportedAt: pending.query.keyTime } : {}) } : {}) });
      else if (reply?.kind === "sequence" && pending.sends < 2) pending.send(reply.next);
    } catch (error) { this.#finishStandaloneLock(error instanceof T85V0StatusError ? error : new T85V0StatusError("malformed")); }
    finally { clear?.fill(0); }
    return true;
  }

  #finishLockStatus(result: T85V0StatusSummary | T85V0StatusError): void {
    const pending = this.#lockStatus;
    if (!pending) return;
    this.#lockStatus = null; clearTimeout(pending.timer);
    if (result instanceof T85V0StatusError) pending.reject(result); else pending.resolve(result);
  }

  /** Read completed SoloCam event clips through the provider-validated standalone or HomeBase route. */
  async listStoredRecordings(date: string, signal?: AbortSignal): Promise<readonly CameraStoredRecord[]> {
    const reader = this.#recordingReader();
    await this.#waitForLevel2Key();
    return await reader.list(date, signal);
  }

  /** Read one observed history page on the exact T8210/HomeBase 3 control route. */
  async readEventNameHistory(date: string, startId: string, signal?: AbortSignal): Promise<EventNameHistorySummary> {
    nextEventHistoryDate(date); eventHistoryCursor(startId);
    return await (await this.#eventNameReader(signal)).read(date, startId, signal);
  }

  /** Read one exact visit name without starting media. The optional observer receives only a closed outcome. */
  async recoverEventName(reference: PushRecordingReference, signal: AbortSignal,
    onOutcome?: (outcome: EventNameRecoveryOutcome) => void): Promise<string | null> {
    return await (await this.#eventNameReader(signal)).readName(reference, signal, onOutcome);
  }

  async #eventNameReader(signal?: AbortSignal): Promise<EventNameHistoryReader> {
    if (this.#closed || !this.#options.homeBaseAttached || this.#options.cameraModel !== "T8210"
      || this.#options.stationModel !== "T8030" || !this.#options.recordingCameraSerial
      || this.#options.purpose !== "control" || !this.#options.accountId || this.#recordings || this.#eventPicture
      || this.#pendingControl || this.#pending2cLightState || this.#pendingControlQuery || this.#pendingCameraInfo || this.#alarmRead || this.#lockStatus) {
      throw new EventNameHistoryError("unavailable");
    }
    await this.#waitForLevel2Key();
    if (this.#closed || signal?.aborted) throw new EventNameHistoryError("cancelled");
    this.#eventNames ??= new EventNameHistoryReader({
      serial: this.#options.recordingCameraSerial, stationSerial: this.#options.stationSerial,
      query: (transaction, day, cursor) => {
        const value = { account_id: this.#options.accountId, cmd: 1306, mChannel: 255, mValue3: 0,
          payload: { cmd: 10011, table: "history_record_info", transaction, payload: {
            count: 50, start_date: day.replaceAll("-", ""), end_date: nextEventHistoryDate(day),
            start_id: Number(cursor), end_id: 1, flag: 0, need_ai: 1, res_unzip: 1,
            update_time: "0", start_time: "0", alarm_id: "",
          } } };
        this.#sendCommand(1350, rawPayload(encryptLevel2(Buffer.from(JSON.stringify(value)), this.#level2Key!, this.#level2Seq++), 255, 8, [8, 0], 0));
      },
      decodeReply: (payload, sign) => {
        if ((sign === 8 || sign === 2) && this.#level2Key) return decryptLevel2(payload, this.#level2Key, sign) ?? null;
        if (sign === 1 && payload.length > 0 && payload.length % 16 === 0) {
          try {
            const clear = decryptEcb(payload, commandKey(this.#options.stationSerial, this.#options.p2pDid));
            const end = clear.indexOf(0);

            // The captured legacy reply ends with NUL and unused bytes in its final AES block.
            if (end < 0 || clear.length - end > 16) return null;
            return clear.subarray(0, end);
          } catch { return null; }
        }
        return null;
      },
    });
    return this.#eventNames;
  }

  /** Read one history-bound thumbnail on the verified camera or opt-in E340 HomeBase 3 route. */
  async readEventPicture(date: string, startId: string, recordId?: string, signal?: AbortSignal, expectedPath?: string): Promise<EventPictureSummary> {
    nextEventHistoryDate(date); eventHistoryCursor(startId);
    return await (await this.#eventPictureReader(signal)).read(date, startId, recordId, signal, expectedPath);
  }

  /** Retrieve only a notification-owned thumbnail. The provider owns returned bytes and stale-result rejection. */
  async recoverEventPicture(reference: PushRecordingReference, signal: AbortSignal): Promise<Buffer> {
    return await (await this.#eventPictureReader(signal)).recover(reference, signal);
  }

  async #eventPictureReader(signal?: AbortSignal): Promise<EventPictureReader> {
    if (this.#closed || !this.#options.homeBaseAttached || !["T8113-Z", "T8214"].includes(this.#options.cameraModel ?? "")
      || this.#options.stationModel !== "T8030" || !this.#options.recordingCameraSerial
      || this.#options.purpose !== "control" || !this.#options.accountId || this.#recordings || this.#eventNames
      || this.#pendingControl || this.#pending2cLightState || this.#pendingControlQuery || this.#pendingCameraInfo || this.#alarmRead || this.#lockStatus) {
      throw new EventNameHistoryError("unavailable");
    }
    await this.#waitForLevel2Key();
    if (this.#closed || signal?.aborted) throw new EventNameHistoryError("cancelled");
    this.#eventPicture ??= new EventPictureReader({
      serial: this.#options.recordingCameraSerial, stationSerial: this.#options.stationSerial,
      query: (transaction, day, cursor) => {
        const value = { account_id: this.#options.accountId, cmd: 1306, mChannel: 255, mValue3: 0,
          payload: { cmd: 10011, table: "history_record_info", transaction, payload: {
            count: 50, start_date: day.replaceAll("-", ""), end_date: nextEventHistoryDate(day),
            start_id: Number(cursor), end_id: 1, flag: 0, need_ai: 1, res_unzip: 1,
            update_time: "0", start_time: "0", alarm_id: "",
          } } };
        this.#sendCommand(1350, rawPayload(encryptLevel2(Buffer.from(JSON.stringify(value)), this.#level2Key!, this.#level2Seq++), 255, 8, [8, 0], 0));
      },
      image: file => {
        const value = { account_id: this.#options.accountId, cmd: 1308, mChannel: 0, mValue3: 0, payload: [{ file }] };
        this.#sendCommand(1350, rawPayload(encryptLevel2(Buffer.from(JSON.stringify(value)), this.#level2Key!, this.#level2Seq++), 0, 8, [8, 0], 0));
      },
      decodeHistory: (payload, sign) => {
        if ((sign === 8 || sign === 2) && this.#level2Key) return decryptLevel2(payload, this.#level2Key, sign) ?? null;
        return decodeEventPictureReply(payload, sign, this.#options.accountId!, this.#options.stationSerial)
          ?? decodeLegacyEventPictureReply(payload, sign, commandKey(this.#options.stationSerial, this.#options.p2pDid));
      },
      decodeImage: (payload, sign) => {
        if (sign === 2) return this.#level2Key ? decryptLevel2(payload, this.#level2Key, sign) ?? null : null;
        return decodeEventPictureReply(payload, sign, this.#options.accountId!, this.#options.stationSerial)
          ?? decodeLegacyEventPictureReply(payload, sign, commandKey(this.#options.stationSerial, this.#options.p2pDid));
      },
    }, this.#options.cameraModel === "T8214" ? 94 : 8);
    return this.#eventPicture;
  }

  /** Retrieve a provider-owned recording reference and verify all returned media tracks. */
  async downloadStoredRecording(record: CameraStoredRecord, signal?: AbortSignal): Promise<Buffer> {
    const reader = this.#recordingReader();
    await this.#waitForLevel2Key();
    return await reader.download(record, signal);
  }

  #recordingReader(): SoloCamRecordingReader | HomeBaseRecordingReader {
    if (this.#options.homeBaseAttached) {
      const trialType = this.#options.experimentalHomeBaseRecordings === true
        && this.#options.stationDeviceType === 18
        && Number.isInteger(this.#options.channel) && this.#options.channel >= 0 && this.#options.channel <= 31
        && (this.#options.cameraModel === "T8113-Z" && this.#options.cameraDeviceType === 8
          || this.#options.cameraModel === "T8210" && this.#options.cameraDeviceType === 7) ? this.#options.cameraDeviceType : null;
      const e30 = this.#options.cameraModel === "T8171" && this.#options.channel === 1;
      if ((!e30 && trialType === null) || this.#options.stationModel !== "T8030" ||
        !this.#options.recordingCameraSerial || this.#options.purpose !== "control" || !this.#options.accountId) {
        throw new Error("Stored recordings require an admitted HomeBase 3 child route");
      }
      this.#recordings ??= new HomeBaseRecordingReader({
        serial: this.#options.recordingCameraSerial, stationSerial: this.#options.stationSerial, channel: this.#options.channel,
        deviceType: trialType ?? 88,
        query: (transaction, date) => {
          this.#options.recordingCurrent?.();
          const value = { account_id: this.#options.accountId, cmd: 1306, mChannel: 255, mValue3: 0,
            payload: { cmd: 10011, table: "history_record_info", transaction, payload: {
              count: 100, start_date: date, end_date: date, start_id: 0, end_id: 1, flag: 0, need_ai: 1,
              res_unzip: 1, update_time: "0", start_time: "0", alarm_id: "",
            } } };
          this.#sendCommand(1350, rawPayload(encryptLevel2(Buffer.from(JSON.stringify(value)), this.#level2Key!, this.#level2Seq++), 255, 8, [8, 0], 0));
        },
        download: (filepath, key) => {
          this.#options.recordingCurrent?.();
          const value = { account_id: this.#options.accountId, cmd: 1024, mChannel: this.#options.channel, mValue3: 1024,
            payload: { key, filepath, ...(trialType !== null ? { channel: this.#options.channel } : {}) } };
          this.#sendCommand(1350, rawPayload(encryptLevel2(Buffer.from(JSON.stringify(value)), this.#level2Key!, this.#level2Seq++), this.#options.channel, 8, [8, 0], 25));
        },
        decodeReply: (payload, sign) => {
          if (sign === 0) return payload;
          if ((sign === 8 || sign === 2) && this.#level2Key) return decryptLevel2(payload, this.#level2Key, sign) ?? null;
          if (sign === 1 && payload.length % 16 === 0) {
            try { return decryptEcb(payload, commandKey(this.#options.stationSerial, this.#options.p2pDid)); } catch { return null; }
          }
          return null;
        },
        decoder: (key) => {
          const decoder = new PpcsVideoFrameDecoder(() => undefined);
          decoder.setEccPrivateKey(key);
          return { video: (payload, sign) => decoder.decode(payload, sign), audio: (payload) => decoder.decodeRecordingAudio(payload),
            close: () => decoder.setEccPrivateKey("") };
        },
      });
      return this.#recordings;
    }
    if (!["T8171", "T817L"].includes(this.#options.cameraModel ?? "") || this.#options.homeBaseAttached ||
      this.#options.channel !== 0 || this.#options.purpose !== "control" || !this.#options.accountId) {
      throw new Error("Stored recordings require the verified standalone SoloCam route");
    }
    this.#recordings ??= new SoloCamRecordingReader({
      serial: this.#options.stationSerial, p2pDid: this.#options.p2pDid,
      deviceType: this.#options.cameraModel === "T817L" ? 10_031 : 88,
      query: (transaction, date) => {
        const value = { account_id: this.#options.accountId, cmd: 1306, mChannel: 0, mValue3: 0,
          payload: { cmd: 10017, table: "history_record_info", transaction, payload: {
            count: 100, detection_type: 0, device_info: [{ device_sn: this.#options.stationSerial }],
            start_date: date, end_date: date, start_time: "0", event_type: 0, flag: 0,
            res_unzip: 1, storage_cloud: -1, ai_type: 0,
          } } };
        this.#sendCommand(1350, rawPayload(encryptLevel2(Buffer.from(JSON.stringify(value)), this.#level2Key!, this.#level2Seq++), 0, 8, [8, 0], 0));
      },
      download: (storagePath) => {
        const body = Buffer.alloc(261);
        Buffer.from(storagePath).copy(body, 5, 0, 127);
        Buffer.from(this.#options.accountId!).copy(body, 133, 0, 127);
        this.#sendCommand(1024, rawPayload(encryptLevel2(body, this.#level2Key!, this.#level2Seq++), 255, 8, [8, 0], 0));
      },
      decodeReply: (payload, sign) => sign === 0 ? payload : sign === 8 && this.#level2Key
        ? decryptLevel2(payload, this.#level2Key, sign) ?? null : null,
    });
    return this.#recordings;
  }

  /** Enable or disable T817L automatic cruise using the app-confirmed action. */
  async writeAutoCruise(enabled: boolean): Promise<void> {
    if (this.#alarmRead) throw new Error("Alarm state read owns this session");
    await this.#sendControlPayload(6031, { value: enabled ? 1 : 0,
      ...(!this.#options.homeBaseAttached && this.#options.cameraModel === "T817L" && this.#options.channel === 0
        ? { transaction: `${Date.now()}` } : {}),
    });
    await delay(500);
  }

  /**
   * End the peer session and retain its terminal reason for diagnostics.
   *
   * Closing is idempotent. It clears every timer, rejects an outstanding
   * control wait, drops incomplete access-unit state, sends the appropriate
   * attached-media stop before PPCS END, and ends `output` immediately. It
   * drains the queued END before closing UDP. Call `waitUntilClosed` before
   * handing the peer to a new session.
   */
  close(reason: PpcsStreamCloseReason = "client_stop"): void {
    if (this.#closed) return;
    this.#mediaStart.close();
    this.#pingReply.close();
    if (this.#originalLookupTimer) clearTimeout(this.#originalLookupTimer);
    if (this.#originalRetryTimer) clearTimeout(this.#originalRetryTimer);
    this.#gatewayInfoRequest.close();
    this.#attachedQuality.close();
    this.#speaker?.close();
    this.#continuous?.close();
    this.#c31IndexBody = undefined;
    this.#closed = true;
    this.#panTiltController?.close();
    this.#level2Failure = null;
    this.#lookupCancel?.();
    this.#lookupCancel = null;
    this.stats.closeReason = reason;
    this.#recordS340MediaStage("closed");
    this.#finishC31Index(new C31IndexError("cancelled"));
    this.#finishLockStatus(new T85V0StatusError("cancelled"));
    this.#finishStandaloneLock(new T85V0StatusError("cancelled"));
    this.#finishStandaloneCommand(false);
    this.#recordings?.close();
    this.#eventNames?.close();
    this.#eventPicture?.close();
    if (this.#maximumDurationTimer) clearTimeout(this.#maximumDurationTimer);
    if (this.#firstFrameTimer) clearTimeout(this.#firstFrameTimer);
    if (this.#heartbeat) clearInterval(this.#heartbeat);
    if (this.#attachedMediaRestartTimer) clearTimeout(this.#attachedMediaRestartTimer);
    if (this.#lookupTimer) clearInterval(this.#lookupTimer);
    if (this.#pending2cLightState) {
      clearTimeout(this.#pending2cLightState.timer);
      this.#pending2cLightState.reject(new Error("2C light session closed before its state notification"));
      this.#pending2cLightState = null;
    }
    if (this.#pendingControl) {
      clearTimeout(this.#pendingControl.timer);
      this.#pendingControl.reject(new Error("Camera control session closed before acknowledgement"));
      this.#pendingControl = null;
    }
    if (this.#pendingControlQuery) {
      clearTimeout(this.#pendingControlQuery.timer);
      this.#pendingControlQuery.reject(this.#pendingControlQuery.command === 6237
        ? new QuickResponseListError("session_closed", this.#pendingControlQuery.trace?.snapshot()) : new Error("Camera control session closed before query response"));
      this.#pendingControlQuery = null;
    }
    this.#finishAlarmRead("unavailable");
    if (this.#pendingCameraInfo) {
      clearTimeout(this.#pendingCameraInfo.timer);
      this.#pendingCameraInfo.reject(new CameraInfoReadError("unavailable"));
      this.#pendingCameraInfo = null;
    }
    this.#videoAssembler.reset();
    this.#closedSequenceChannels = this.#datagramOrder.diagnostics();
    this.#datagramOrder.close();
    this.#receiveTimeline.close();
    this.#pendingByType.clear();
    this.#updatePendingBytes();
    if (this.#options.homeBaseAttached && this.stats.mediaStartAttempts > 0) {
      if (this.#originalHomeBase) this.#stopOriginalHomeBaseMedia();
      else this.#stopAttachedMedia();
    }
    if (this.#t8420ClearSent && !this.#level2Key) {

      // The captured stop is a channel-zero uint32, sent before the owned END drain.
      this.stats.mediaStopAttempts++;
      this.stats.mediaStopProtocol = "clear-direct";
      this.#sendCommand(1004, rawPayload(Buffer.alloc(4), 0, 0, [1, 0], 0));
    }
    this.#closeCompletion = new Promise<void>((resolve) => {
      let finished = false;
      let deadline: ReturnType<typeof setTimeout> | undefined;
      const finish = (): void => {
        if (finished) return;
        finished = true;
        if (deadline) clearTimeout(deadline);
        for (const repeat of this.#originalStopRepeats) clearTimeout(repeat);
        try {
          if (this.#lookupSockets) this.#lookupSockets.close();
          else this.#socket.close();
        } catch {

          // Failed lookup or socket errors can already have closed this port.
        }
        resolve();
      };
      if (!this.#remote) { finish(); return; }

      // dgram.close discards queued sends. Completing the final END send also
      // drains the preceding stop command, without claiming a peer acknowledgement.
      const remote = this.#remote;
      const sendEnd = (): void => {
        try { this.#socket.send(Buffer.concat([REQ.end, u16(0)]), remote.port, remote.host, finish); }
        catch { finish(); }
      };
      deadline = setTimeout(finish, 500);
      deadline.unref?.();

      // An original HomeBase's repeated stop needs a short drain before its peer is ended.
      if (this.#originalStopRepeats.length > 0) setTimeout(sendEnd, ORIGINAL_HOMEBASE_STOP_DRAIN_MILLISECONDS);
      else sendEnd();
    });
    this.output.end();
    this.audioOutput.end();
  }

  /** Wait for local disconnect-send completion after close, bounded to 500ms even on socket failure. */
  waitUntilClosed(): Promise<void> {
    return this.#closeCompletion;
  }

  /** Send LAN lookup to broadcast and known private targets, then query cloud rendezvous peers. */
  #lookup(): void {
    if (this.#remote) return;
    const local = Buffer.from([0, 0]);
    for (const address of ppcsLocalLookupTargets(this.#options.localAddress, this.#lookupBroadcastEnabled)) {

      // A failed discovery destination must not retire the shared lookup socket.
      try {
        this.#send(REQ.localLookup, local, address, this.#socket, error => {
          if (error) this.stats.localLookupSendErrors++;
        });
      } catch {
        this.stats.localLookupSendErrors++;
      }
    }
    for (const socket of this.#lookupSockets?.sockets ?? [this.#socket]) {
      const lookup = buildPpcsCloudLookup(
        this.#options.p2pDid,
        this.#options.dskKey,
        this.#selfAddress ? { host: this.#selfAddress.host, port: socket.address().port } : undefined,
      );
      for (const address of decodeCloudAddresses(this.#options.appConnection)) {
        this.#send(lookup.type, lookup.payload, address, socket);
      }
    }
  }

  /** Probe the base and adjacent ports on one lookup candidate for CAM_ID. */
  #checkCandidate(address: { host: string; port: number }, socket: Socket): void {
    for (const port of ppcsCandidatePorts(address.port)) this.#check({ host: address.host, port }, socket);
  }

  /**
   * Route one outer PPCS UDP response and acknowledge accepted data packets.
   *
   * Returns `true` only for the first camera identity response. `start` uses
   * that signal to resolve peer discovery, while media and control frames keep
   * flowing through this same socket listener for the rest of the session.
   */
  #handle(message: Buffer, info: RemoteInfo, socket: Socket): boolean {
    if (this.#closed || (this.#remote && socket !== this.#socket)) return false;
    if (this.#options.purpose === "passive" && this.#remote
      && (info.address !== this.#remote.host || info.port !== this.#remote.port)) return false;
    if (has(message, RESP.localLookup)) {
      this.stats.localLookupCandidates++;
      const source = { host: info.address, port: info.port };
      this.#checkCandidate(source, socket);
      const advertised = ppcsLookupCandidate(message);
      if (
        advertised
        && advertised.host !== "0.0.0.0"
        && (advertised.host !== source.host || advertised.port !== source.port)
      ) this.#checkCandidate(advertised, socket);
      return false;
    }
    const candidate = ppcsLookupCandidate(message);
    if (candidate) {
      if (has(message, RESP.lookupAddr2)) this.stats.alternateLookupCandidates++;
      else this.stats.directLookupCandidates++;
      if (candidate.host !== "0.0.0.0") this.#checkCandidate(candidate, socket);
      return false;
    }
    if (isPpcsCameraIdentity(message)) {
      if (this.#remote) return false;
      if (this.#lookupSockets && !this.#lookupSockets.adopt(socket)) return false;
      this.#socket = socket;
      if (this.#lookupTimer) clearInterval(this.#lookupTimer);
      this.stats.camId++;
      this.#remote = { host: info.address, port: info.port };
      this.#recordS340MediaStage("peer_selected");
      this.#recordC31ReplayKey();
      this.#send(REQ.ping, Buffer.alloc(0), this.#remote);
      const repairAttachedSetup = this.#options.homeBaseAttached
        && (this.#options.purpose !== "control" && this.#options.purpose !== "passive"
          || this.#options.stationModel === "T8010" && this.#options.cameraModel === "T8113-Z")
        || this.#options.standaloneLockStatus === true;
      if (repairAttachedSetup) {
        const sequence = this.#seq++;
        const payload = Buffer.concat([commandHeader(sequence, 1100), voidPayload(255)]);
        this.#gatewayInfoRequest.start(sequence, Buffer.concat([REQ.data, u16(payload.length), payload]));
      } else this.#sendCommand(1100, voidPayload(255));
      if (!this.#options.homeBaseAttached && this.#options.purpose !== "control" && this.#options.purpose !== "passive") this.#startOwnMedia();
      return true;
    }
    if (has(message, RESP.ping)) {

      // The selected peer also probes our side of the connection. Answer only
      // its observed empty heartbeat, without resetting media or its deadlines.
      if (this.#remote?.host === info.address && this.#remote.port === info.port
        && (this.#originalHomeBase || message.length === 4 && message.readUInt16BE(2) === 0)) {
        this.#send(REQ.pong, Buffer.alloc(0), this.#remote);
      }
      return false;
    }
    if (has(message, RESP.pong)) return false;
    if (has(message, REQ.ack) && this.#remote?.host === info.address && this.#remote.port === info.port
      && message.length >= 10 && message.readUInt16BE(2) === message.length - 4
      && message.subarray(4, 6).equals(DATA.data)) {
      const count = message.readUInt16BE(6);
      if (count >= 1 && count <= 64 && message.length === 8 + count * 2) {
        for (let index = 0; index < count; index++) {
          const sequence = message.readUInt16BE(8 + index * 2);
          this.#mediaStart.acknowledge(sequence);
          this.#pingReply.acknowledge(sequence);
          this.#gatewayInfoRequest.acknowledge(sequence);
          this.#pendingControlQuery?.trace?.acknowledge(sequence);
          this.#lockStatus?.trace.acknowledge(sequence);
          this.#standaloneLock?.trace.acknowledge(sequence);
          const s100 = this.#pendingCameraInfo?.s100Read;
          if (s100?.sequence === sequence) {
            s100.acknowledged = true;
            this.#finishS100LegacyRead();
          }
        }
      }
      return false;
    }
    if (has(message, REQ.ack) && this.#remote?.host === info.address && this.#remote.port === info.port
      && message.length >= 8 && message.subarray(4, 6).equals(DATA.video)) {
      const count = message.readUInt16BE(6);
      if (count <= 64 && message.length === 8 + count * 2) {
        for (let index = 0; index < count; index += 1) this.#speaker?.acknowledge(message.readUInt16BE(8 + index * 2));
      }
      return false;
    }
    if (has(message, RESP.data) && this.#remote) {

      // This opt-in trial answers account-bound device requests. Only the
      // selected peer may contribute frames to that request's reassembly.
      if ((this.#originalHomeBase
        || this.#options.standaloneLockStatus === true
        || this.#options.experimentalT8420Live === true && this.#options.cameraModel === "T8420")
        && (info.address !== this.#remote.host || info.port !== this.#remote.port)) return false;
      this.stats.dataDatagrams++;
      if (!this.stats.firstDataHex) this.stats.firstDataHex = message.subarray(0, Math.min(message.length, 48)).toString("hex");
      const type = message.subarray(4, 6); const seq = message.readUInt16BE(6);
      if (!this.stats.types.includes(type[1] ?? -1)) this.stats.types.push(type[1] ?? -1);
      this.#send(REQ.ack, Buffer.concat([type, u16(1), u16(seq)]), this.#remote);
      const dataType = type[1] ?? 0;
      this.#receiveTimeline.record("arrival", dataType, message.length - 8, { sequence: seq,
        samePeer: info.address === this.#remote.host && info.port === this.#remote.port });
      if (type.equals(DATA.video) || type.equals(DATA.data) || dataType === 2 ||
        (dataType === 3 && this.#recordings?.downloading)) this.#datagramOrder.push(message.subarray(8), seq, dataType);
    }
    return false;
  }

  /**
   * Reassemble the XZYH command byte stream carried by one PPCS data type.
   *
   * UDP datagrams may split a command header, split its declared payload, or
   * contain several commands. Partial state is keyed by data type because Eufy
   * interleaves independently sequenced command and video streams. A sequence
   * gap that cannot be recovered discards only that type's partial command. Keeping it would join bytes
   * from opposite sides of a missing datagram and produce a plausible but
   * corrupt frame.
   *
   * When unexpected bytes precede a complete XZYH marker, the parser makes one
   * recovery attempt within the current datagram. A second blockage is kept as
   * a diagnostic instead of repeatedly scanning arbitrary media bytes.
   */
  #consumeData(data: Buffer, type: number): void {
    const carried = this.#pendingByType.get(type);
    this.#pendingByType.delete(type);
    let body = data;
    if (carried) {
      if (carried.header) {
        const size = carried.header.readUInt32LE(6);
        const payload = Buffer.concat([carried.payload, body]);
        if (payload.length < size) {
          this.#pendingByType.set(type, { header: carried.header, payload });
          this.#updatePendingBytes();
          return;
        }
        this.#handleFrame(carried.header, payload.subarray(0, size), type);
        body = payload.subarray(size);
      } else {
        body = Buffer.concat([carried.payload, body]);
      }
    }
    let resynced = false;
    while (true) {
      while (body.length >= 16 && body.subarray(0, 4).equals(MAGIC)) {
        const header = body.subarray(0, 16);
        const command = header.readUInt16LE(4);
        if (this.stats.commands.length < 20) this.stats.commands.push(command);
        const size = header.readUInt32LE(6);
        if (command === 1350 && this.stats.responseLengths.length < 5) this.stats.responseLengths.push(size);
        if (size > 16 * 1024 * 1024) {
          this.#pendingByType.delete(type);
          this.#updatePendingBytes();
          return;
        }
        const payload = body.subarray(16);
        if (payload.length < size) {
          this.#pendingByType.set(type, { header: Buffer.from(header), payload: Buffer.from(payload) });
          this.#updatePendingBytes();
          return;
        }
        this.#handleFrame(header, payload.subarray(0, size), type);
        body = body.subarray(16 + size);
      }
      if (body.length === 0) break;
      const offset = ppcsCommandMagicOffset(body);
      if (offset > 0 && !resynced) {
        this.stats.parserResyncs++;
        this.#receiveTimeline.record("resync", type, offset);
        resynced = true;
        body = body.subarray(offset);
        continue;
      }
      const prefix = ppcsPartialCommandPrefix(body);
      if (prefix) this.#pendingByType.set(type, { payload: prefix });
      else {
        this.stats.parserBlocked = true;
        this.stats.parserResyncs++;
        this.#receiveTimeline.record("resync", type, body.length);
      }
      break;
    }
    this.#updatePendingBytes();
  }

  /**
   * Dispatch one complete XZYH command after transport reassembly.
   *
   * Result frames settle the single pending control promise. Gateway-info
   * frames establish HomeBase level-two encryption, camera-info frames supply
   * privacy-safe structural diagnostics, and command 1300 carries media. For a
   * HomeBase peer, media is accepted only from the requested child channel.
   */
  #handleFrame(header: Buffer, payload: Buffer, type: number): void {
    if (this.#continuous?.handleFrame(header, payload, type)) return;
    if (this.#eventPicture?.handleFrame(header, payload)) return;
    if (this.#eventNames?.handleFrame(header, payload)) return;
    if (this.#recordings?.handleFrame(header, payload, type)) return;
    const command = header.readUInt16LE(4);
    if (this.#options.purpose === "passive" && command === 1300) { this.close("client_stop"); return; }
    const size = header.readUInt32LE(6);
    const frameChannel = ppcsFrameChannel(header);
    const signCode = header[13] ?? 0;
    this.stats.frameHeaders++;
    this.#receiveTimeline.record("frame", type, size, { command });
    const shape = `${command}:${signCode}:${size}:${type}`;
    if (!this.stats.frameShapes.includes(shape) && this.stats.frameShapes.length < 20) {
      this.stats.frameShapes.push(shape);
    }

    if (this.#handleStandaloneLockFrame(command, frameChannel, signCode, payload)) return;
    if (this.#panTiltController?.handleFrame(header, payload, type)) return;
    if (this.#originalHomeBase && this.#handleOriginalHomeBaseFrame(header, payload, type)) return;

    // The original standalone T8420 asks for this account-bound response during
    // setup. Keep it inside the existing opt-in route and the observed channel
    // zero clear CONTROL shape. It starts no media and changes no deadline.
    if (command === 1152 && type === 2 && size === 8 && payload.length === 8
      && header.subarray(10).equals(Buffer.from([1, 0, 0, 0, 0, 0]))
      && payload.every(value => value === 0)
      && t8420ClearLiveRoute({ enabled: this.#options.experimentalT8420Live, model: this.#options.cameraModel,
        deviceType: this.#options.cameraDeviceType, stationModel: this.#options.stationModel,
        channel: this.#options.channel, attached: this.#options.homeBaseAttached,
        purpose: this.#options.purpose, accountId: this.#options.accountId })
      && /^[\x21-\x7e]{1,128}$/.test(this.#options.accountId!)) {
      const reply = Buffer.alloc(136);
      reply.write(this.#options.accountId!, 8, 128, "ascii");
      this.#sendCommand(1152, rawPayload(reply, 0, 0, [1, 0], 0));
    }

    // The exact HB3 doorbell returns a four-byte result with 128 zero padding
    // bytes. Preserve its first scalar as evidence, including the observed -108
    // wait timeout. This does not authorize another start or change acceptance.
    if (usesT8210DirectMediaStop(this.#options.channel, this.#options)
      && this.#options.purpose !== "control" && this.#options.purpose !== "passive"
      && this.stats.mediaStartAttempts === 1 && this.stats.mediaStopAttempts === 0
      && this.stats.videoFrames === 0 && type === 0 && command === 1350 && frameChannel === this.#options.channel
      && signCode === 0 && header[14] === 1 && header[15] === 0 && payload.length === 132
      && payload.subarray(4).every(value => value === 0)) {
      const result = payload.readInt32LE(0);
      if (result === -117) this.stats.mediaStartLowPower = 1;
      if (this.#options.stationDeviceType === 18 && this.stats.mediaStartResult === null) {
        this.stats.mediaStartResult = result;
      }
    }

    // The reported T8442 failure carries this clear, zero-padded result shape.
    // Retain its scalar only during the first selected-channel media start.
    // It is distinct from the DATA acknowledgement and never changes retries.
    if (this.#options.homeBaseAttached === true && this.#options.stationModel === "T8030"
      && this.#options.cameraModel === "T8442" && this.#options.cameraDeviceType === 46
      && this.#options.purpose !== "control" && this.#options.purpose !== "passive"
      && this.stats.mediaStartAttempts === 1 && this.stats.mediaStopAttempts === 0
      && this.stats.videoFrames === 0 && this.stats.mediaStartResult === null
      && command === 1350 && frameChannel === this.#options.channel
      && signCode === 0 && header[14] === 1 && header[15] === 0 && payload.length === 132
      && payload.subarray(4).every(value => value === 0)) {
      this.stats.mediaStartResult = payload.readInt32LE(0);
      if (this.stats.mediaStartResult === -117) this.stats.mediaStartLowPower = 1;
    }

    const light = this.#pending2cLightState;
    if (light?.dispatched && type === 2 && command === 1400 && frameChannel === this.#options.channel
      && header[14] === 0) {
      let clear: Buffer | undefined;
      if (signCode === 2 && payload.length === 32 && this.#level2Key) {
        clear = decryptLevel2(payload, this.#level2Key, signCode);
      } else if (signCode === 1 && payload.length === 16) {

        // The physically observed HB3 cycle returned one legacy block on this
        // control peer. Its scalar occupies four bytes, with opaque trailing
        // bytes rather than zero or PKCS7 padding. ECB provides no message MAC.
        try { clear = decryptEcb(payload, commandKey(this.#options.stationSerial, this.#options.p2pDid)); }
        catch { clear = undefined; }
      }
      if (clear) {
        try {
          if (signCode === 2 && clear.length === 4 || signCode === 1 && clear.length === 16) {
            const value = clear.readUInt32LE(0);
            if ((value === 0 || value === 1) && Boolean(value) === light.expected) {
              clearTimeout(light.timer); this.#pending2cLightState = null; light.resolve(Boolean(value));
            }
          }
        } finally { clear.fill(0); }
      }
    }

    this.#pendingControl?.trace?.frame(command, frameChannel, signCode, header[14] === 1, payload);
    if (header[14] === 1 && this.#pendingControl?.command === command) {
      if (this.#pendingControl.authenticatedOnly && signCode !== 8) return;
      if (this.#pendingControl.encryptedOnly && ![1, 2, 8].includes(signCode)) return;
      if (this.#pendingControl.strictChannel !== undefined) {

        // The attached E30 returns a clear 132-byte receipt with an opaque tail.
        // Its scalar is acknowledgement only. Provider inventory confirms state.
        const attachedMotion = command === 1011 && this.#options.cameraModel === "T8171"
          && this.#options.cameraDeviceType === 88 && this.#options.homeBaseAttached === true
          && this.#options.stationModel === "T8030";
        const e330Light = this.#pendingControl.e330LightResult === true && command === 1400;
        const standaloneE30Receipt = command === 1700 && this.#options.cameraModel === "T8417"
          && this.#options.cameraDeviceType === 105 && this.#options.homeBaseAttached === false
          && type === 0 && signCode === 1 && payload.length === 36;
        const result = e330Light && signCode === 0
          ? frameChannel === this.#pendingControl.strictChannel && header[15] === 0
            && payload.length === 132 && payload.subarray(4).every(value => value === 0) ? payload.readInt32LE(0) : null
          : standaloneE30Receipt
          ? frameChannel === this.#pendingControl.strictChannel && header[15] === 0
            && payload.subarray(4).every(value => value === 0) ? payload.readInt32LE(0) : null
          : attachedMotion
          ? frameChannel === this.#pendingControl.strictChannel && signCode === 0 && header[15] === 0
            && payload.length === 132 ? payload.readInt32LE(0) : null
          : command === 1706
          ? frameChannel === this.#pendingControl.strictChannel && signCode === 0 && header[15] === 0
            && payload.length === 132 && payload.subarray(4).every(value => value === 0) ? payload.readInt32LE(0) : null
          : decodeModelControlTrialAcknowledgement(header, payload, this.#pendingControl.command, this.#pendingControl.strictChannel,
            commandKey(this.#options.stationSerial, this.#options.p2pDid), this.#level2Key);
        if (result === null) return;
        const pending = this.#pendingControl;
        pending.trace?.decoded();
        this.#pendingControl = null;
        clearTimeout(pending.timer);
        result === 0 ? pending.resolve() : pending.reject(new Error(`Camera rejected model control trial (${result})`));
        return;
      }
      let clear = payload;
      if (signCode === 8 && this.#level2Key) clear = decryptLevel2(payload, this.#level2Key, signCode) ?? payload;
      else if (signCode > 0 && payload.length % 16 === 0) {
        try { clear = decryptEcb(payload, commandKey(this.#options.stationSerial, this.#options.p2pDid)); } catch { clear = payload; }
      }
      if (clear.length >= 4) {
        const pending = this.#pendingControl;
        this.#pendingControl = null;
        clearTimeout(pending.timer);
        const result = clear.readInt32LE(0);
        result === 0 ? pending.resolve() : pending.reject(new Error(`Camera rejected enablement command (${result})`));
      }
      return;
    }

    if (command === 1351 && this.#attachedQuality.busy && frameChannel === this.#options.channel
      && payload.length <= 4096) {
      const reply = decodeAttachedT8171QualityReply(payload, signCode,
        commandKey(this.#options.stationSerial, this.#options.p2pDid), this.#level2Key);
      if (reply && this.#attachedQuality.accept(reply, frameChannel)) return;
    }

    if (command === 1351 && payload.length <= 65_536 && this.#options.homeBaseAttached
      && (this.#options.onSensorContact || this.#options.onSensorMotion)) {
      let clear: Buffer | undefined;
      if (signCode === 0) clear = payload;
      else if ((signCode === 2 || signCode === 8) && this.#level2Key) {
        clear = decryptLevel2(payload, this.#level2Key, signCode);
      } else if (signCode === 1 && payload.length > 0 && payload.length % 16 === 0) {
        try { clear = decryptEcb(payload, commandKey(this.#options.stationSerial, this.#options.p2pDid)); } catch { clear = undefined; }
      }
      if (clear) {
        try {
          if (this.#options.onSensorContact) for (const observation of decodeSensorContactNotification(clear)) this.#options.onSensorContact(observation);
          if (this.#options.onSensorMotion) for (const observation of decodeSensorMotionNotification(clear)) this.#options.onSensorMotion(observation);
        } finally { if (clear !== payload) clear.fill(0); }
      }
    }

    if (this.#lockStatus && command === 1300) {
      this.#finishLockStatus(new T85V0StatusError("malformed")); this.close("client_stop"); return;
    }
    if (this.#lockStatus && command === 1351) {
      const pending = this.#lockStatus;
      let clear: Buffer | undefined;
      if (frameChannel === pending.identity.channel && (signCode === 2 || signCode === 8)
        && this.#level2Key && payload.length <= 16_384 + 32) clear = decryptLevel2(payload, this.#level2Key, signCode);
      try {
        const record = clear ? parsePpcsControlRecord(clear) : undefined;
        pending.trace.notification(frameChannel, Boolean(record), record?.cmd === 1940);
        if (frameChannel !== pending.identity.channel || (signCode !== 2 && signCode !== 8) || !this.#level2Key) return;
        if (payload.length > 16_384 + 32) { this.#finishLockStatus(new T85V0StatusError("malformed")); return; }
        if (!clear) return;
        const result = decodeT85V0StatusReply(clear, pending.identity, pending.keyTime, pending.sequence);
        if (result) this.#finishLockStatus(result);
      } catch (error) { this.#finishLockStatus(error instanceof T85V0StatusError ? error : new T85V0StatusError("malformed")); }
      finally { clear?.fill(0); }
      return;
    }

    if (this.#c31Index && command === 1300) {
      this.#finishC31Index(new C31IndexError("malformed"));
      return;
    }
    if (this.#c31Index && command === 1351) {
      if (payload.length > 256 * 1024) {
        this.#finishC31Index(new C31IndexError("malformed")); return;
      }
      const decoded = decodePpcsControlRecord(payload, signCode,
        commandKey(this.#options.stationSerial, this.#options.p2pDid), this.#level2Key);
      if (decoded?.cmd === 6000) {
        const pending = this.#c31Index, body = jsonRecord(decoded.payload);
        if ((decoded.transaction !== undefined && decoded.transaction !== pending.transaction)
          || (body?.transaction !== undefined && body.transaction !== pending.transaction)) return;
        if (!body || !["begin_time", "beginTime", "end_time", "endTime", "videos"].some(key => Object.hasOwn(body, key))) return;
        try { const summary = summarizeC31Index(body, pending.begin, pending.end, pending.owner);
          this.#c31IndexBody = body; this.#finishC31Index(summary); }
        catch { this.#finishC31Index(new C31IndexError("malformed")); }
        finally { payload.fill(0); }
        return;
      }
    }

    if (command === 1351 && this.#pendingControlQuery) {
      const pending = this.#pendingControlQuery;
      let decodeOutcome: PpcsControlDecodeOutcome | undefined;
      const decoded = decodePpcsControlRecord(payload, signCode,
        commandKey(this.#options.stationSerial, this.#options.p2pDid), this.#level2Key,
        outcome => { decodeOutcome = outcome; });
      pending.trace?.notification(frameChannel, Boolean(decoded) && (signCode === 2 || signCode === 8),
        decoded?.cmd === pending.command, decodeOutcome);
      if (this.#options.cameraModel !== "T814X" && pending.command !== 6237 || frameChannel === this.#options.channel) {
        const responsePayload = decoded?.cmd === pending.command ? jsonRecord(decoded.payload) : undefined;
        if (responsePayload) {
          this.#pendingControlQuery = null;
          clearTimeout(pending.timer);
          pending.resolve(responsePayload);
          return;
        }
      }
    }

    // 1100 carries the encrypted HomeBase gateway details. 1300 carries
    // media frames after the level-2 request has been accepted.
    if (command === 1100) this.#s100GatewayFrames++;
    if (command === 1100 && signCode === 1) {
      this.#gatewayInfoRequest.close();
      this.stats.gatewayInfo++;
      void this.#handleGatewayInfo(payload);
    }
    else if (command === 1103 && this.#alarmReadUsed) {
      if (frameChannel === 0 || frameChannel === 255) this.#inspectAlarmRead(payload, signCode);
    }
    else if (command === 1103 && (!this.#options.modelControlTrial || frameChannel === this.#options.channel)) {
      this.#inspectCameraInfo(payload, signCode);
    }
    else if (command === 1300 && (!this.#options.homeBaseAttached || acceptsAttachedCameraMedia(command, frameChannel ?? -1, this.#options.channel))) {
      this.stats.videoFrames++;
      this.#videoTiming.command();
      this.#recordS340MediaStage("video_command");
      if (this.#writeVideo(payload, signCode)) {
        this.#mediaStart.mediaReceived();
        this.#lastDeliveredMediaFrameAt = performance.now();
        const requiresDecoderReady = this.#options.homeBaseAttached
          || (this.#options.cameraModel === "T8123" && this.#options.channel === 0);
        if ((!requiresDecoderReady || this.stats.videoDecoderReady) && this.#firstFrameTimer) {
          clearTimeout(this.#firstFrameTimer);
          this.#firstFrameTimer = null;
        }
      }
    } else if (command === 1301) {
      this.stats.audioFrames++;
      if (frameChannel !== this.#options.channel) {
        this.stats.foreignAudioFrames++;
      } else if (signCode !== 0) {
        this.stats.audioProtectedFrames++;
      } else {
        this.stats.audioClearFrames++;
        const audio = decodePpcsAac(payload);
        if (audio) this.stats.audioAdtsFrames++;

        // Observe unsupported routes without admitting their audio to playback.
        // Discard bytes without consumers instead of retaining an unbounded stream.
        if (audio && acceptsSoloCamAudio(this.#options.cameraModel, this.#options.homeBaseAttached === true,
          this.#options.channel, frameChannel ?? -1, this.#options.purpose, this.#options.cameraDeviceType, this.#options.stationModel, this.#options.stationDeviceType)
          && this.audioOutput.listenerCount("data") > 0) this.audioOutput.write(audio);
      }
    } else if (command === 1300 && this.#options.homeBaseAttached) {
      this.stats.foreignVideoFrames++;
    }
  }

  /**
   * Decode, assemble, normalize, and publish one command-1300 media payload.
   *
   * The layers are intentionally separate. The decoder removes the frame's
   * cryptographic envelope, the access-unit assembler joins HomeBase chunks,
   * the access-unit assembler joins PPCS chunks, and the stream normalizer
   * converts codec framing to Annex-B. Only bytes
   * that survive all three stages reach {@link output}. The return value means
   * at least one normalized chunk was written, so callers must not treat a
   * decrypted continuation or buffered length prefix as visible video.
   */
  #writeVideo(frame: Buffer, signCode: number): boolean {
    if (frame.length < 22) {
      this.#recordVideoResult("short");
      return false;
    }
    let decoded: DecodedPpcsVideoFrame | undefined;
    const units = this.#videoAssembler.push(frame, (payload) => {
      decoded = this.#videoDecoder.decode(payload, signCode, this.#originalHomeBase);
      return decoded?.data;
    });
    if (!decoded?.data.length) {
      const failure = this.#videoDecoder.lastFailure ?? "unknown";
      this.#recordVideoResult(signCode > 0 ? `encrypted-frame-rejected-${failure}` : `plaintext-frame-rejected-${failure}`);
      return false;
    }
    let wrote = false;
    for (const unit of units) {
      if (this.#originalHomeBase && !this.#originalVideoBegun) {

        // Joining mid-NAL must not select length-prefixed framing for the whole session.
        if (!beginsWithAnnexB(unit.data)) {
          this.#recordVideoResult("awaiting-start-code");
          continue;
        }
        this.#originalVideoBegun = true;
      }
      const declaredCodec = ppcsVideoCodec(unit.streamType);
      const normalized = this.#videoNormalizer.push(unit.data, declaredCodec ?? undefined);
      this.stats.videoCodec = this.#videoNormalizer.codec;
      this.stats.videoNalTypes = [...this.#videoNormalizer.nalTypes];
      this.stats.videoDecoderReady = this.#videoNormalizer.decoderReady;
      if (normalized.length === 0) {
        this.#recordVideoResult("framing-prefix-buffered");
        continue;
      }
      if (this.stats.videoCodec === "h264" && usesT8171AttachedMediaProfile(this.#options.channel, this.#options)
          && (this.#options.purpose === undefined || this.#options.purpose === "media")) {
        markS340LiveSource(this.output);
        const format = this.#videoClockFormat;
        const validFormat = unit.width > 0 && unit.height > 0;
        const formatChanged = validFormat && unit.keyframe && format !== undefined
          && (format.width !== unit.width || format.height !== unit.height);
        if (validFormat) this.#videoClockFormat = { width: unit.width, height: unit.height };
        markS340LiveFrameClock(normalized, unit.timestamp, this.#videoClockEpoch, formatChanged);
      }
      this.output.write(normalized);
      this.#videoTiming.output();
      this.stats.videoOutputFrames++;
      this.#recordS340MediaStage("video_output");
      const framing = this.#videoNormalizer.framing;
      const result = decoded.protection === "clear" ? "written-clear" : `written-${decoded.protection}`;
      this.#recordVideoResult(`${result}-${framing}`);
      wrote = true;
    }
    return wrote;
  }

  /**
   * Link selected-socket arrivals to accepted commands and normalized output.
   * This exact-route probe is inert without the opt-in encrypted journal. It
   * copies counters only, never media, and does not assert decoding or display.
   */
  #recordS340MediaStage(event: "peer_selected" | "video_command" | "video_output" | "closed"): void {
    if (!usesT8171AttachedMediaProfile(this.#options.channel, this.#options)
      || this.#options.purpose !== undefined && this.#options.purpose !== "media") return;
    const connection = rawSocketConnection(this.#socket);
    if (!connection) return;
    recordRaw({ boundary: "ppcs_media_stage", connection, direction: "state", metadata: {
      profile: "t8171-hb3-media-stages-v1", event,
      model: "T8171", deviceType: 88, stationModel: "T8030", channel: 1,
      videoCommands: this.stats.videoFrames, normalizedVideoUnits: this.stats.videoOutputFrames,
      closeReason: this.stats.closeReason,
    } });
  }

  /**
   * Retain the selected C31 media session's ephemeral key in its encrypted journal.
   * Offline replay can then unwrap frames the live parser never reached. The
   * socket association and advertised public modulus bind this to one session.
   * Other routes and control sessions never export a key, even with recording on.
   */
  #recordC31ReplayKey(): void {
    if (this.#options.cameraModel !== "T817L" || this.#options.cameraDeviceType !== 10031
      || this.#options.homeBaseAttached !== false || this.#options.channel !== 0
      || this.#options.purpose !== undefined && this.#options.purpose !== "media") return;
    const connection = rawSocketConnection(this.#socket);
    if (!connection) return;
    let key: Buffer | undefined;
    try {
      key = this.#rsa.privateKey.export({ type: "pkcs8", format: "der" });
      recordRaw({ boundary: "ppcs_media_replay_key", connection, direction: "state", metadata: {
        profile: "c31-session-rsa-v1", model: "T817L", deviceType: 10031, channel: 0,
        format: "pkcs8-der", publicModulus: publicModulus(this.#rsa.publicKey),
      } }, key);
    } catch {

      // Optional evidence must never prevent the selected media session starting.
    } finally { key?.fill(0); }
  }

  /** Retain a bounded set of distinct pipeline outcomes for close diagnostics. */
  #recordVideoResult(result: string): void {
    if (!this.stats.videoResults.includes(result) && this.stats.videoResults.length < 8) {
      this.stats.videoResults.push(result);
    }
  }

  /** Recalculate how many command-stream bytes are retained between datagrams. */
  #updatePendingBytes(): void {
    this.stats.pendingBytes = [...this.#pendingByType.values()]
      .reduce((total, value) => total + (value.header?.length ?? 0) + value.payload.length, 0);
  }

  /**
   * Inspect command 1103 for reusable capability and battery-history evidence.
   *
   * The payload may use level-one or negotiated level-two protection. Once
   * decoded, only parameter identifiers, the bounded guard-mode enum, and the
   * schema of parameter 3100 are recorded. Other values never enter diagnostics.
   */
  #inspectCameraInfo(payload: Buffer, signCode: number): void {
    this.stats.cameraInfoFrames++;
    this.stats.cameraInfoSign = signCode;
    this.stats.cameraInfoDecoded = false;
    this.stats.cameraInfoJsonOffset = -1;
    let clear = payload;
    if (this.#pendingCameraInfo?.protectedReply || this.#pendingCameraInfo?.s100Read) {
      this.#pendingCameraInfo.protectionObserved = mergeReplyProtection(this.#pendingCameraInfo.protectionObserved, signCode);
    }
    if (this.#pendingCameraInfo?.s100Read && signCode !== 1) {
      this.#pendingCameraInfo.protectionFailure = "protection_mismatch";
      return;
    }
    if (this.#pendingCameraInfo?.protectedReply && signCode !== 8) {
      this.#pendingCameraInfo.protectionFailure = "protection_mismatch";
      return;
    }
    if (signCode === 2 || signCode === 8) {
      if (!this.#level2Key) return;
      const authenticated = decryptLevel2(payload, this.#level2Key, signCode);
      if (!authenticated) {
        if (this.#pendingCameraInfo?.protectedReply) this.#pendingCameraInfo.protectionFailure = "authentication_failed";
        return;
      }
      clear = authenticated;
    } else if (signCode === 1 && payload.length > 0 && payload.length % 16 === 0) {
      try { clear = decryptEcb(payload, commandKey(this.#options.stationSerial, this.#options.p2pDid)); } catch { return; }
    } else if (signCode !== 0) return;
    this.stats.cameraInfoDecoded = signCode === 0 || clear !== payload;
    this.stats.cameraInfoJsonOffset = clear.indexOf(0x7b);
    const text = cameraInfoDocumentText(clear);
    if (this.#pendingCameraInfo?.s100Read && clear !== payload) clear.fill(0);
    this.stats.cameraInfoParseStage = "invalid_json";
    if (!text.startsWith("{")) return;
    try {
      const decoded: unknown = JSON.parse(text);
      this.stats.cameraInfoParseStage = "invalid_schema";
      if (!isRecord(decoded) || !Array.isArray(decoded.params)) return;
      this.stats.cameraInfoParseStage = "parsed";
      const params = decoded.params.flatMap((candidate): PpcsCameraInfoParam[] => (
        isRecord(candidate)
        && Number.isSafeInteger(candidate.param_type)
        && (typeof candidate.param_value === "string"
          || typeof candidate.param_value === "number"
          || typeof candidate.param_value === "boolean")
          ? [{
            param_type: candidate.param_type as number,
            param_value: candidate.param_value as string | number | boolean,
          }]
          : []
      ));
      const s100 = this.#pendingCameraInfo?.s100Read;
      if (s100) {
        if (params.length === 0) {
          this.stats.cameraInfoParseStage = "invalid_schema";
          return;
        }
        s100.observed = true;
        this.#finishS100LegacyRead();
        return;
      }
      this.stats.cameraInfoParamTypes = [...new Set(params.map(({ param_type }) => param_type))]
        .sort((left, right) => left - right)
        .slice(0, 256);
      const guardMode = params.find(({ param_type }) => param_type === 1224);
      if (guardMode) {
        const parsed = Number(guardMode.param_value);
        if ([0, 1, 2, 3, 4, 5, 6, 47, 63].includes(parsed)) {
          this.stats.standaloneGuardMode = parsed;
        }
      }
      if (this.#pendingCameraInfo) {
        const pending = this.#pendingCameraInfo;
        this.#pendingCameraInfo = null;
        clearTimeout(pending.timer);
        pending.resolve(params);
      }
      const entry = decoded.params.find((candidate) => isRecord(candidate) && candidate.param_type === 3100);
      if (!isRecord(entry) || typeof entry.param_value !== "string") return;
      this.stats.batteryHistory = batteryHistoryProbeSummary(entry.param_value);
    } catch {
      return;
    }
  }

  /** Complete the S100 observation after both events arrive, in either order. */
  #finishS100LegacyRead(): void {
    const pending = this.#pendingCameraInfo;
    if (!pending?.s100Read?.acknowledged || !pending.s100Read.observed) return;
    this.#pendingCameraInfo = null;
    clearTimeout(pending.timer);
    pending.resolve([]);
  }

  /**
   * Serialize gateway-info handling while an ECC key is being found.
   *
   * A peer may retransmit command 1100. Sharing the active promise prevents
   * duplicate asynchronous key resolution and competing media starts.
   */
  async #handleGatewayInfo(payload: Buffer): Promise<void> {
    if (this.#closed) return;
    if (this.#gatewayPromise) return this.#gatewayPromise;
    if (this.#level2Key || !this.#options.resolveCipherKey || payload.length < 133) return;
    this.#gatewayPromise = this.#deriveLevel2(payload);
    try { await this.#gatewayPromise; } finally { this.#gatewayPromise = null; }
  }

  /**
   * Latch fixed failure facts for key waiters. Only an explicitly confirmed
   * empty key lookup can select the opted-in exact T8420 media alternative.
   */
  #failLevel2(phase: "gateway_decrypt" | "cipher_lookup_error" | "cipher_missing_key" | "cipher_unwrap_failed" | "retired",
    confirmedAbsent = false): void {
    if (this.#closed) return;
    this.#level2Failure = phase;
    this.stats.level2Error = `Key negotiation unavailable: ${phase}`;
    if (phase === "cipher_missing_key" && confirmedAbsent && this.stats.cipherId === 65433 && !this.#level2Key
      && t8420ClearLiveRoute({ enabled: this.#options.experimentalT8420Live, model: this.#options.cameraModel,
        deviceType: this.#options.cameraDeviceType, stationModel: this.#options.stationModel,
        channel: this.#options.channel, attached: this.#options.homeBaseAttached,
        purpose: this.#options.purpose, accountId: this.#options.accountId })) {
      this.#t8420ClearEligible = true;
      this.#startOwnMedia(true);
    }
  }

  /**
   * Derive the peer's level-two control key from command 1100.
   *
   * The outer envelope uses the deterministic level-one command key. Its
   * cipher identifier selects an ECC private key supplied by the provider,
   * which unwraps the per-session AES key. Attached-camera media startup waits
   * for this chain because its lifecycle commands require level two. A
   * standalone media session starts with its level-one fallback, then reissues
   * START_LIVE at level two as soon as the negotiated key becomes available.
   */
  async #deriveLevel2(payload: Buffer): Promise<void> {
    if (this.#closed) return;
    let plainPayload: Buffer;
    try { plainPayload = decryptEcb(payload, commandKey(this.#options.stationSerial, this.#options.p2pDid)); }
    catch { this.#failLevel2("gateway_decrypt"); return; }
    const cipherId = plainPayload.readUInt16LE(0);
    this.stats.cipherId = cipherId;
    let key: unknown;
    try {
      if (this.#options.resolveCipherKeyOutcome) {
        const outcome = await this.#options.resolveCipherKeyOutcome(cipherId);
        if (this.#closed) return;
        if (!outcome || typeof outcome !== "object") { this.#failLevel2("cipher_lookup_error"); return; }
        if (outcome.kind === "retired") { this.#failLevel2("retired"); return; }
        if (outcome.kind === "lookup_failed") { this.#failLevel2("cipher_lookup_error"); return; }
        if (outcome.kind === "missing_key") { this.#failLevel2("cipher_missing_key", outcome.confirmedAbsent === true); return; }
        if (outcome.kind !== "key") { this.#failLevel2("cipher_lookup_error"); return; }
        key = outcome.value;
      } else key = await this.#options.resolveCipherKey!(cipherId);
    } catch { this.#failLevel2("cipher_lookup_error"); return; }
    if (this.#closed) return;
    if (typeof key !== "string" || !key) { this.#failLevel2("cipher_missing_key"); return; }
    let plain: Buffer | undefined;
    try {
      this.#videoDecoder.setEccPrivateKey(key);
      plain = unwrapGatewayInfo(plainPayload.subarray(4, 133), key);
    } catch { this.#failLevel2("cipher_unwrap_failed"); return; }
    if (!plain || plain.length < 32) { this.#failLevel2("cipher_unwrap_failed"); return; }
    this.#level2Key = plain.subarray(0, 32);
    this.#level2Failure = null;
    this.stats.level2++;
    if (this.#options.purpose !== "control" && this.#options.purpose !== "passive") {
      if (this.#options.homeBaseAttached) this.#startAttachedMedia();
      else this.#startOwnMedia(true);
    }
  }

  /** Wait for in-progress gateway negotiation before a level-two control write. */
  async #waitForLevel2Key(): Promise<void> {
    const deadline = Date.now() + CONTROL_TIMEOUT_MILLISECONDS;
    while (!this.#closed && !this.#level2Key && !this.stats.level2Error && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    if (this.#closed) throw new Error("Camera session closed during key negotiation");
    if (!this.#level2Key) {
      throw new Error(this.stats.level2Error || "Camera level-two control key timed out");
    }
  }

  /**
   * Reserve the session's single acknowledgement slot for a control command.
   *
   * A timeout is deliberately ambiguous: UDP loss means the camera may have
   * applied the write even though its result frame did not arrive. The typed
   * error lets the provider choose a readback rather than blindly retrying a
   * potentially non-idempotent operation.
   */
  #waitForControlResult(command: number, strictChannel?: number, timeoutMilliseconds = CONTROL_TIMEOUT_MILLISECONDS,
    authenticatedOnly = false, encryptedOnly = false, observeReceipt = false, e330LightResult = false): Promise<void> {
    if (this.#alarmRead) throw new Error("Alarm state read owns this session");
    if (this.#pendingControl || this.#pending2cLightState) return Promise.reject(new Error("Camera already has a control command in flight"));
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pendingControl = null;
        reject(new CameraControlAcknowledgementTimeoutError());
      }, timeoutMilliseconds);
      const trace = observeReceipt && strictChannel !== undefined ? new PpcsControlReceiptTrace(command, strictChannel) : undefined;
      if (trace) this.#lastControlReceipt = trace;
      this.#pendingControl = { command, resolve, reject, timer, authenticatedOnly, encryptedOnly, e330LightResult, ...(trace ? { trace } : {}),
        ...(strictChannel === undefined ? {} : { strictChannel }) };
    });
  }

  /** Send one correlated JSON control query over the negotiated camera route. */
  async #queryControlPayload(
    command: number,
    data: Readonly<Record<string, unknown>>,
  ): Promise<Record<string, unknown>> {
    if (this.#options.purpose !== "control" && !this.#allowsViewerPanControl(command)) throw new Error("Camera query requires a control session");
    if (!this.#remote) throw new Error("Camera control session is not connected");
    if (this.#alarmRead || this.#pendingControlQuery || this.#pendingControl || this.#pending2cLightState) {
      throw new Error("Camera already has a control operation in flight");
    }
    if (this.#options.homeBaseAttached || this.#usesSoloCamPanControl()
      || (this.#options.cameraModel === "T817L" && this.#options.channel === 0)) {
      try { await this.#waitForLevel2Key(); }
      catch (error) {
        if (command === 6237) throw new QuickResponseListError("protection_unavailable");
        throw error;
      }
    }
    let pendingQuery: PendingControlQuery | undefined;
    const response = new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pendingControlQuery = null;
        reject(command === 6237 ? new QuickResponseListError("response_timeout", pendingQuery?.trace?.snapshot())
          : new Error(`Camera control query ${command} timed out`));
      }, CONTROL_TIMEOUT_MILLISECONDS);
      pendingQuery = { command, resolve, reject, timer, ...(command === 6237 ? { trace: new PpcsQueryTrace(this.#options.channel) } : {}) };
      this.#pendingControlQuery = pendingQuery;
    });

    // A peer can reject or close while the asynchronous send is still draining.
    // Observe that early rejection now and propagate it through the awaited response.
    void response.catch(() => undefined);
    try {
      if (command === 6237) {
        this.#assertQuickResponseSession();
        const value = JSON.stringify({ account_id: this.#options.accountId, cmd: 6237,
          mChannel: this.#options.channel, mValue3: 0 });
        pendingQuery?.trace?.sent(this.#seq);
        this.#sendCommand(1350, rawPayload(encryptLevel2(Buffer.from(value), this.#level2Key!, this.#level2Seq++),
          this.#options.channel, 8, [8, 0], 0));
      } else await this.#sendControlPayload(command, data);
    } catch (error) {
      this.#pendingControlQuery = null;
      if (pendingQuery) {
        clearTimeout(pendingQuery.timer);
        pendingQuery.reject(error instanceof Error ? error : new Error("Camera control query send failed"));
      }
      await response.catch(() => undefined);
      throw error;
    }
    return response;
  }

  /** Preserve provider-validated viewer ownership only for the model's admitted commands. */
  #allowsViewerPanControl(command?: number): boolean {
    return supportsViewerPanControl(this.#options.cameraModel, Boolean(this.#options.homeBaseAttached), this.#options.channel, command);
  }

  /** Reject untested SoloCam topologies before selecting its native pan-control framing. */
  #usesSoloCamPanControl(): boolean {
    if (this.#options.cameraModel !== "T8171") return false;
    if (this.#options.homeBaseAttached && this.#options.channel === 1) return false;
    if (this.#options.homeBaseAttached || this.#options.channel !== 0) {
      throw new Error("SoloCam pan control requires its verified standalone channel-zero route");
    }
    return true;
  }

  /** Establish decoded video on the owned connection before pan travel. */
  async #preparePanMotorView(): Promise<void> {
    if (!this.#remote || this.#closed) {
      throw new Error("Camera preset wake requires a connected session");
    }
    await this.#waitForLevel2Key();
    if (this.#options.purpose !== "control" && this.#options.purpose !== "passive") {
      if (this.stats.videoOutputFrames === 0) throw new Error("Camera viewer has not confirmed a live camera wake");
      return;
    }
    this.output.resume();
    if (this.#options.homeBaseAttached) this.#startAttachedMedia();
    else this.#startOwnMedia();
    const deadline = Date.now() + CONTROL_TIMEOUT_MILLISECONDS;
    while (!this.#closed && this.stats.videoOutputFrames === 0 && Date.now() < deadline) {
      await delay(50);
    }
    if (this.#closed || this.stats.videoOutputFrames === 0) {
      throw new Error("Camera preset movement could not confirm a live camera wake");
    }
  }

  /** Send one JSON control payload after the model's negotiated camera route is ready. */
  async #sendControlPayload(
    command: number,
    data: Readonly<Record<string, unknown>>,
  ): Promise<void> {
    if (this.#alarmRead) throw new Error("Alarm state read owns this session");
    if (this.#options.purpose !== "control" && !this.#allowsViewerPanControl(command)) throw new Error("Camera control requires a control session");
    if (!this.#remote) throw new Error("Camera control session is not connected");
    const soloCam = this.#usesSoloCamPanControl();
    const standaloneC31Control = this.#options.cameraModel === "T817L"
      && !this.#options.homeBaseAttached && this.#options.channel === 0 && [6016, 6031, 1400].includes(command);
    if (this.#options.homeBaseAttached || soloCam || standaloneC31Control) await this.#waitForLevel2Key();
    if (standaloneC31Control) {
      if (data.value !== 0 && data.value !== 1) throw new Error("C31 control requires an absolute boolean value");
      for (let transmission = 0; transmission < 3; transmission += 1) {
        this.#sendCommand(1700, buildStandaloneC31ControlPayload(
          command as 6016 | 6031 | 1400, data.value === 1,
          this.#level2Key!, this.#level2Seq++, Number(data.transaction),
        ));
        await delay(200);
      }
      return;
    }
    if (soloCam) {

      // Native absolute writes tolerate retransmission. Drain the last packet
      // before the owning control session closes, as with the verified motion switch.
      for (let transmission = 0; transmission < 3; transmission += 1) {
        this.#sendCommand(1700, buildSoloCamPanControlPayload(
          command as 6034 | 6035 | 6016,
          typeof data.value === "number" ? data.value : undefined,
          this.#level2Key!, this.#level2Seq++, Number(data.transaction),
        ));
        await delay(200);
      }
      return;
    }
    const value = buildCameraControlQueryValue(command, data);
    if (this.#options.cameraModel === "T8171" && this.#options.homeBaseAttached && this.#options.channel === 1) {

      // Native attached SoloCam envelopes carry the rounded cleartext size in byte 11.
      const roundedLength = (Math.ceil(Buffer.byteLength(value) / 4) * 4) & 0xff;
      for (let transmission = 0; transmission < 3; transmission += 1) {
        this.#sendCommand(1700, rawPayload(encryptLevel2(Buffer.from(value), this.#level2Key!, this.#level2Seq++), this.#options.channel, 8, [8, roundedLength], 0));
        await delay(200);
      }
      return;
    }
    if (this.#options.homeBaseAttached) {
      const sequence = this.#level2Seq++;
      const encrypted = encryptLevel2(Buffer.from(value), this.#level2Key!, sequence);
      const header = commandHeader(this.#seq++, 1700);
      this.#send(
        REQ.data,
        Buffer.concat([header, rawPayload(encrypted, this.#options.channel, 8, [8, 0], 0)]),
        this.#remote,
      );
    } else {
      this.#sendCommand(1700, buildStandaloneJsonControlPayload(
        value,
        this.#options.channel,
        commandKey(this.#options.stationSerial, this.#options.p2pDid),
      ));
    }
  }

  /**
   * Consume setup, ping and start-result frames that differ on an original HomeBase.
   * Media and notifications return false so the ordinary handlers retain ownership.
   */
  #handleOriginalHomeBaseFrame(header: Buffer, payload: Buffer, type: number): boolean {
    const command = header.readUInt16LE(4);
    const signCode = header[13] ?? 0;
    if (command === 1100) {

      // Only CONTROL carries gateway info. A DATA frame with this command is a result.
      // Sign zero is clear, and sign one uses the derived level-one key.
      if (type !== 2 || signCode > 1 || payload.length < 4 || signCode === 1 && payload.length % 16 !== 0) return true;
      this.#gatewayInfoRequest.close();
      this.stats.gatewayInfo++;
      if (!this.#originalNegotiating) {
        this.#originalNegotiating = true;
        this.stats.originalHomeBaseGatewaySign = signCode;
        this.#startOriginalHomeBaseMedia(Buffer.from(payload), signCode).catch(() => {

          // Malformed inventory or key facts must fail this camera, not the gateway process.
          this.stats.level2Error = "Original HomeBase live start could not be built";
          this.close("start_failed");
        });
      }
      return true;
    }
    if (command === 1152 && type === 2) {
      const now = Date.now();

      // One tracked echo per second repairs loss without amplifying repeated or forged pings.
      if (this.#remote && !this.#pingReply.pending && now - this.#lastPingReplyAt >= 1000) {
        this.#lastPingReplyAt = now;
        const sequence = this.#seq++ & 0xffff;
        const body = Buffer.concat([DATA.data, u16(sequence), MAGIC, u16le(1152), voidPayload(header[12] ?? 255)]);
        this.#pingReply.start(sequence, Buffer.concat([REQ.data, u16(body.length), body]));
      }
      return true;
    }
    const start = this.#originalStart;
    const seal = this.#originalSeal;
    if (!start || !seal || type !== 0 || header[14] !== 1 || command !== start.command) return false;
    if (header[12] !== this.#options.channel || start.settled) return true;
    const result = decodeOriginalHomeBaseResult(payload, signCode, seal);
    if (result === null) return true;
    this.stats.mediaStartResult = result;

    // An application result supersedes datagram retry tracking. A terminal
    // result also retires a previously queued busy retry before video arrives.
    this.#mediaStart.mediaReceived();
    if (result !== ORIGINAL_HOMEBASE_BUSY) {
      start.settled = true;
      if (this.#originalRetryTimer) clearTimeout(this.#originalRetryTimer);
      this.#originalRetryTimer = null;
    }

    // v4 repeats this one explicit busy result with a fresh sequence. Spacing the bounded
    // attempts gives another camera's stream time to stop.
    if (result === ORIGINAL_HOMEBASE_BUSY && !this.#originalRetryTimer
      && start.retries < ORIGINAL_HOMEBASE_START_RETRIES && this.stats.videoFrames === 0) {
      this.#originalRetryTimer = setTimeout(() => {
        this.#originalRetryTimer = null;
        if (this.#closed || start.settled || this.stats.videoFrames > 0) return;
        start.retries++;
        this.stats.mediaStartAttempts++;
        this.#sendCommand(start.command, start.payload, true);
      }, ORIGINAL_HOMEBASE_RETRY_MILLISECONDS);
    }
    return true;
  }

  /** Select the older command key, then send one firmware-selected media start. */
  async #startOriginalHomeBaseMedia(payload: Buffer, signCode: number): Promise<void> {
    const derived = commandKey(this.#options.stationSerial, this.#options.p2pDid);
    let info = payload;
    if (signCode === 1) {
      try {
        info = decryptEcb(payload, derived);
      } catch {
        this.stats.level2Error = "Original HomeBase gateway information could not be decoded";
        return;
      }
    }
    const cipherId = info.readUInt16LE(0);
    this.stats.cipherId = cipherId;
    const resolveKeys = this.#options.resolveOriginalHomeBaseKeys;
    const keys = resolveKeys ? await new Promise<readonly string[] | null>((resolve) => {
      this.#originalLookupTimer = setTimeout(() => resolve(null), ORIGINAL_HOMEBASE_LOOKUP_MILLISECONDS);

      // Lookup failure is recoverable here because the derived key needs no cloud request.
      void resolveKeys(cipherId).then(resolve, () => resolve(null));
    }) : null;
    if (this.#originalLookupTimer) clearTimeout(this.#originalLookupTimer);
    if (this.#closed) return;
    const seal = selectOriginalHomeBaseSeal(info, keys, derived);
    const command = originalHomeBaseStartCommand(this.#options.stationFirmware);
    const body = buildOriginalHomeBaseStart(command, this.#options.channel, this.#options.accountId ?? "",
      publicModulus(this.#rsa.publicKey), seal);
    this.#originalSeal = seal;
    this.#originalStart = { command, payload: body, retries: 0, settled: false };
    this.stats.originalHomeBaseKey = seal.reason;
    this.stats.mediaStartAttempts++;
    this.stats.mediaStartProtocols.push(command === 1003 ? "original-1003-clear"
      : seal.signCode === 2 ? "original-1350-rsa" : seal.signCode === 1 ? "original-1350-level1" : "original-1350-clear");
    this.#sendCommand(command, body, true);
  }

  /** Stop only a channel this original-HomeBase session started. */
  #stopOriginalHomeBaseMedia(): void {
    this.#mediaStart.stop();
    const seal = this.#originalSeal;
    if (!this.#remote || !seal) return;
    this.stats.mediaStopAttempts++;
    this.stats.mediaStopProtocol = seal.signCode === 2 ? "rsa-direct" : seal.signCode === 1 ? "level1-direct" : "clear-direct";
    const body = buildOriginalHomeBaseStop(this.#options.channel, seal);
    const packet = Buffer.concat([DATA.data, u16(this.#seq++ & 0xffff), MAGIC, u16le(1004), body]);
    const remote = this.#remote;
    const transmit = (): void => {
      try {
        this.#send(REQ.data, packet, remote);
      } catch {

        // A failed stop must not interrupt socket, timer and output cleanup.
      }
    };
    transmit();
    this.#originalStopRepeats = [100, 200].map((milliseconds) => setTimeout(transmit, milliseconds));
  }

  /** Start an attached channel, or restart it after output has genuinely stalled. */
  #startAttachedMedia(): void {
    if (!this.#remote || !this.#level2Key) return;
    if (this.#mediaStart.pending) return;
    if (this.stats.mediaStartAttempts > 0) {
      this.#restartAttachedMedia();
      return;
    }
    this.#sendAttachedMediaControl(1003);
  }

  /** Break a stale HomeBase encoder run before requesting a new decoder bootstrap. */
  #restartAttachedMedia(): void {
    if (this.#attachedMediaRestartTimer || this.#mediaStart.pending) return;
    this.#stopAttachedMedia();
    this.#attachedMediaRestartTimer = setTimeout(() => {
      this.#attachedMediaRestartTimer = null;
      if (!this.#closed && !this.#mediaStart.pending) {
        this.#lastAttachedMediaReassertAt = performance.now();
        this.#sendAttachedMediaControl(1003);
      }
    }, ATTACHED_MEDIA_RESTART_DELAY_MILLISECONDS);
    this.#attachedMediaRestartTimer.unref?.();
  }

  /** Release this camera channel without ending the HomeBase peer session first. */
  #stopAttachedMedia(): void {
    this.#mediaStart.stop();
    if (!this.#remote || !this.#level2Key || this.stats.mediaStartAttempts === 0) return;
    if (usesT8210DirectMediaStop(this.#options.channel, this.#options)) {

      // This doorbell stops with an authenticated integer on command 1004,
      // rather than another command 1350 JSON request. The peer remains open.
      const value = Buffer.alloc(4);
      value.writeUInt32LE(this.#options.channel);
      this.stats.mediaStopAttempts++;
      this.stats.mediaStopProtocol = "level2-direct";
      this.#sendCommand(1004, rawPayload(
        encryptLevel2(value, this.#level2Key, this.#level2Seq++), this.#options.channel, 8, [8, 0], 0,
      ));
      return;
    }
    if (this.#options.stationModel === "T8010") {
      this.stats.mediaStopAttempts++;
      this.stats.mediaStopProtocol = "level1-direct";
      this.#sendCommand(1004, buildLegacyAttachedMediaStopPayload(
        this.#options.channel,
        commandKey(this.#options.stationSerial, this.#options.p2pDid),
      ));
      return;
    }
    if (usesT8420XAttachedMediaProfile(this.#options)) {

      // The app's T8420X HomeBase stop is a bare 1004 frame whose body is the
      // camera's channel (u32le), level-two encrypted.
      const value = Buffer.alloc(4);
      value.writeUInt32LE(this.#options.channel);
      this.stats.mediaStopAttempts++;
      this.stats.mediaStopProtocol = "level2-bare-channel";
      this.#sendCommand(1004, rawPayload(
        encryptLevel2(value, this.#level2Key!, this.#level2Seq++), this.#options.channel, 8, [8, 0], 0,
      ));
      return;
    }
    this.#sendAttachedMediaControl(1004);
  }

  /** Encrypt and send one HomeBase media lifecycle command on the negotiated level-two channel. */
  #sendAttachedMediaControl(command: 1003 | 1004): void {
    if (!this.#remote || !this.#level2Key) return;
    if (command === 1003) {
      if (usesT8420XAttachedMediaProfile(this.#options)) {

        // The app opens a T8420X behind a HomeBase with the standalone 1700
        // sub-command 1000 body (no extValue) on the station's session.
        const value = buildT8420XLiveStartValue(this.#options.channel, this.#options.accountId ?? "", publicModulus(this.#rsa.publicKey));
        const body = encryptLevel2(Buffer.from(value), this.#level2Key, this.#level2Seq++);
        this.stats.mediaStartAttempts++;
        if (!this.stats.mediaStartProtocols.includes("level2-1700-single-no-ext")) this.stats.mediaStartProtocols.push("level2-1700-single-no-ext");
        const header = commandHeader(this.#seq++, 1700);
        const packet = Buffer.concat([header, rawPayload(body, this.#options.channel, 8, [8, 0], this.#options.channel === 0 ? 0 : 10 + (this.#level2Seq & 127))]);
        if (!this.stats.startHex) this.stats.startHex = packet.subarray(0, 32).toString("hex");
        this.#sendMediaStart(packet);
        return;
      }
      this.stats.mediaStartAttempts++;
      if (!this.stats.mediaStartProtocols.includes("level2")) this.stats.mediaStartProtocols.push("level2");
    } else {
      this.stats.mediaStopAttempts++;
      this.stats.mediaStopProtocol = "level2-payload";
    }
    const value = buildAttachedMediaControlValue(
      command,
      this.#options.channel,
      this.#options.accountId ?? "",
      command === 1003 ? publicModulus(this.#rsa.publicKey) : undefined,
      this.#options,
    );

    // The level-2 body is AES-GCM encrypted. The RSA modulus inside the JSON
    // lets the camera establish the per-stream video key for frame payloads.
    const level2Sequence = this.#level2Seq++;
    const body = encryptLevel2(value, this.#level2Key, level2Sequence);
    const streamId = usesT8171AttachedMediaProfile(this.#options.channel, this.#options)
      ? command === 1003 ? 10 : 0
      : this.#options.channel === 0 || this.#options.channel === 255 ? 0 : 10 + (this.#level2Seq & 127);
    const header = commandHeader(this.#seq++, 1350);
    const packet = Buffer.concat([header, rawPayload(body, this.#options.channel, 8, [8, 0], streamId)]);
    if (!this.stats.startHex) this.stats.startHex = packet.subarray(0, 32).toString("hex");
    if (command === 1003) this.#sendMediaStart(packet);
    else this.#send(REQ.data, packet, this.#remote);
  }

  /** Send START_LIVE using the exact model contract or strongest negotiated protection. */
  #startOwnMedia(upgrade = false): void {
    if (this.#closed || !this.#remote) return;
    if (!upgrade && this.#mediaStart.pending) return;
    if (this.#t8420ClearEligible && !this.#level2Key) {
      if (this.#t8420ClearSent) return;
      const value = t8420ClearLiveStart(this.#options.accountId!, publicModulus(this.#rsa.publicKey), Date.now());
      this.#t8420ClearSent = true;
      this.stats.mediaStartAttempts++;
      this.stats.mediaStartProtocols.push("t8420-clear");
      this.#sendCommand(1350, rawPayload(Buffer.from(value), 0, 0, [1, 0], 11), true);
      return;
    }
    if (this.#options.cameraModel === "T8200") {
      if (this.#t8200MediaStartSent) return;
      const accountId = this.#options.accountId ?? "";
      if (accountId.length === 0) {
        this.stats.level2Error = "T8200 live start requires an account identifier";
        return;
      }
      const value = buildT8200LiveStartValue(accountId, publicModulus(this.#rsa.publicKey), Date.now());
      this.#t8200MediaStartSent = true;
      this.stats.mediaStartAttempts++;
      this.stats.mediaStartProtocols.push("t8200-clear");
      this.#sendCommand(1700, buildT8200LiveStartPayload(value), true);
      return;
    }
    this.stats.mediaStartAttempts++;
    const value = buildStandaloneLiveStartValue(
      this.#options.cameraModel,
      this.#options.channel,
      this.#options.accountId ?? "",
      publicModulus(this.#rsa.publicKey),
      Date.now(),
    );
    if (this.#level2Key) {
      if (!this.stats.mediaStartProtocols.includes("level2")) this.stats.mediaStartProtocols.push("level2");
      this.#sendCommand(1700, buildStandaloneLevel2LiveStartPayload(
        value,
        this.#options.channel,
        this.#level2Key,
        this.#level2Seq++,
      ), true);
      return;
    }
    if (!this.stats.mediaStartProtocols.includes("level1")) this.stats.mediaStartProtocols.push("level1");
    this.#sendCommand(1700, buildStandaloneLiveStartPayload(
      value,
      this.#options.channel,
      commandKey(this.#options.stationSerial, this.#options.p2pDid),
    ), true);
  }

  /** Retain the fully framed start so retries consume neither sequence counter. */
  #sendMediaStart(payload: Buffer): void {
    const packet = Buffer.concat([REQ.data, u16(payload.length), payload]);
    this.#mediaStart.start(payload.readUInt16BE(2), packet);
  }

  /** Ask one candidate endpoint to prove it owns the requested camera DID. */
  #check(address: { host: string; port: number }, socket: Socket): void {
    this.#send(REQ.check, Buffer.concat([encodeDid(this.#options.p2pDid), Buffer.alloc(3)]), address, socket);
  }

  /** Wrap and send one inner XZYH command over the established data channel. */
  #sendCommand(command: number, payload: Buffer, mediaStart = false): void {
    if (this.#alarmRead && (command !== 1103 || !this.#alarmRead.dispatched)) throw new Error("Alarm state read owns this session");
    if (!this.#remote) return;
    const header = Buffer.concat([DATA.data, u16(this.#seq++ & 0xffff), MAGIC, u16le(command)]);
    if (mediaStart) this.#sendMediaStart(Buffer.concat([header, payload]));
    else this.#send(REQ.data, Buffer.concat([header, payload]), this.#remote);
  }

  /** Add the outer PPCS type and length header, then write one UDP datagram. */
  #send(type: Buffer, payload: Buffer, address: { host: string; port: number }, socket: Socket = this.#socket,
    callback?: (error: Error | null) => void): void {
    socket.send(Buffer.concat([type, u16(payload.length), payload]), address.port, address.host, callback);
  }
}

/** Translate a PPCS access-unit stream marker into the domain codec name. */
function ppcsVideoCodec(streamType: number): VideoCodec | null {
  if (streamType === 1) return "h264";
  if (streamType === 2) return "h265";
  return null;
}

/**
 * Read a camera-info JSON document up to its protocol NUL terminator.
 * Legacy encrypted frames may contain unspecified padding after that boundary.
 * Callers must validate protection before invoking this text-only helper.
 */
export function cameraInfoDocumentText(clear: Buffer): string {
  const end = clear.indexOf(0);
  return clear.subarray(0, end < 0 ? clear.length : end).toString("utf8").trim();
}

/**
 * Build the SDK station-wide integer camera-info query for direct C31 sessions.
 * The 32-byte negotiated key does not meet the SDK's legacy 16-byte integer
 * encryption condition, so the read-only request carries a clear integer 255.
 * Response protection is negotiated independently and must still be verified.
 */
export function buildC31CameraInfoQueryPayload(): Buffer {
  const value = Buffer.alloc(4);
  value.writeUInt32LE(255);
  return rawPayload(value, 255, 0, [1, 0], 0);
}

/**
 * Encode the app-observed two-integer read query for the standalone C35 trial.
 * This qualifies request encoding only. A C35 hardware reply is still required.
 */
function buildC35CameraInfoQueryPayload(key: Buffer, sequence: number): Buffer {
  if (key.length !== 32 || !Number.isInteger(sequence) || sequence < 0 || sequence > 255) {
    throw new CameraInfoReadError("unavailable");
  }
  const value = Buffer.alloc(8);
  value.writeUInt32LE(255);
  value.writeUInt32LE(903, 4);
  return rawPayload(encryptLevel2(value, key, sequence), 0, 8, [8, 0], 0);
}

/** Build the minimal unencrypted body used by commands without a value payload. */
function voidPayload(channel: number): Buffer {
  const result = Buffer.alloc(10);
  result.writeUInt16LE(1, 4);
  result[6] = channel;
  return result;
}

/** Build the D1 data-channel and XZYH prefix shared by inner camera commands. */
function commandHeader(sequence: number, command: number): Buffer {
  const result = Buffer.concat([DATA.data, u16(sequence), MAGIC, Buffer.alloc(2)]);
  result.writeUInt16LE(command, 8);
  return result;
}

/**
 * Wrap command bytes in Eufy's ten-byte value envelope.
 *
 * `signCode` identifies the protection scheme, `magic` identifies its payload
 * family, and `streamId` routes a HomeBase child stream. This is the inner
 * command value envelope, not the outer UDP or XZYH header.
 */
function rawPayload(data: Buffer, channel: number, signCode: number, magic: readonly [number, number], streamId: number): Buffer {
  const result = Buffer.alloc(10 + data.length);
  result.writeUInt16LE(data.length, 0); result[4] = magic[0]; result[5] = magic[1];
  result[6] = channel & 0xff; result[7] = signCode & 0xff; result[8] = streamId & 0xff;
  data.copy(result, 10); return result;
}

/** Build and level-one encrypt the fixed-width integer/account command form. */
function buildIntStringCommandBody(value: number, valueSub: number, accountId: string, key: Buffer): Buffer {
  const valueSubBuffer = Buffer.alloc(4);
  valueSubBuffer.writeUInt32LE(valueSub >>> 0, 0);
  const valueBuffer = Buffer.alloc(4);
  valueBuffer.writeUInt32LE(value >>> 0, 0);
  const accountBuffer = Buffer.alloc(128);
  Buffer.from(accountId).copy(accountBuffer);
  const plain = Buffer.concat([valueSubBuffer, valueBuffer, accountBuffer]);
  return rawPayload(encryptLevel1(plain, key), valueSub, 1, [1, 0], 0);
}

/** Build the wrapped standalone-camera security-mode command value. */
export function buildStandaloneGuardModeValue(
  accountId: string,
  userName: string,
  mode: number,
): string {
  if (!accountId || !userName) throw new Error("Standalone guard mode requires account identity");
  if (![0, 1, 63].includes(mode)) throw new Error("Unsupported standalone camera guard mode");
  return JSON.stringify({
    account_id: accountId,
    cmd: 1224,
    mChannel: 0,
    mValue3: 0,
    payload: { mode_type: mode, user_name: userName },
  });
}

/**
 * Build the verified command-1013 body used by T8210-family Auto night vision.
 *
 * The account identity occupies the protocol's fixed 128-byte field. The
 * resulting value uses the legacy level-one key even when the target camera is
 * reached through a HomeBase.
 */
export function buildAutoNightVisionCommandBody(channel: number, enabled: boolean, accountId: string, key: Buffer): Buffer {
  if (!accountId) throw new Error("Auto night vision control requires a non-empty account identity");
  if (!Number.isSafeInteger(channel) || channel < 0 || channel > 255) throw new Error("Auto night vision control requires a valid camera channel");
  if (key.length !== 16) throw new Error("Auto night vision control requires a 16-byte command key");
  return buildIntStringCommandBody(enabled ? 1 : 0, channel, accountId, key);
}

/** Build the integer/account light envelope. Callers enforce each model's direct or attached route. */
export function buildStandaloneCameraLightBody(
  channel: number,
  enabled: boolean,
  accountId: string,
  key: Buffer,
): Buffer {
  if (!accountId) throw new Error("Camera light control requires a non-empty account identity");
  if (!Number.isSafeInteger(channel) || channel < 0 || channel > 255) {
    throw new Error("Camera light control requires a valid camera channel");
  }
  if (key.length !== 16) throw new Error("Camera light control requires a 16-byte command key");
  return buildIntStringCommandBody(enabled ? 1 : 0, channel, accountId, key);
}

/**
 * Build the fixed-width channel, value, and account body for camera writes.
 *
 * Callers validate the command-specific meaning of `value`. This helper owns
 * only the binary layout shared by enablement and motion-detection commands.
 */
export function buildCameraEnableBody(channel: number, value: number, accountId: string): Buffer {
  if (!accountId) throw new Error("Camera control requires a non-empty account identity");
  const body = Buffer.alloc(8 + 128);
  body.writeUInt32LE(channel, 0);
  body.writeUInt32LE(value, 4);
  body.write(accountId.slice(0, 128), 8, "ascii");
  return body;
}

/**
 * Build SET_PAYLOAD JSON for the model-approved night-vision value.
 *
 * The outer control channel and nested camera channel also serve direct channel
 * zero. T8171 alone uses value 3 for forced infrared; the session enforces that
 * model restriction. `night_sion` retains Eufy's observed field spelling.
 */
export function buildNightVisionBody(channel: number, mode: number, accountId: string): Buffer {
  if (!accountId) throw new Error("Night vision control requires a non-empty account identity");
  if (!Number.isSafeInteger(channel) || channel < 0 || channel > 255) throw new Error("Night vision control requires a valid camera channel");
  if (!Number.isSafeInteger(mode) || mode < 0 || mode > 3) throw new Error("Night vision mode must be an integer from 0 through 3");
  return Buffer.from(JSON.stringify({
    account_id: accountId,
    cmd: 1277,
    mChannel: 0,
    mValue3: 0,
    payload: { channel, night_sion: mode },
  }));
}

/** Pad and encrypt a legacy control value with AES-128-ECB. */
function encryptLevel1(plaintext: Buffer, key: Buffer): Buffer {
  const padded = Buffer.alloc(Math.ceil(Math.max(plaintext.length, 16) / 16) * 16);
  plaintext.copy(padded);
  const cipher = createCipheriv("aes-128-ecb", key, null);
  cipher.setAutoPadding(false);
  return Buffer.concat([cipher.update(padded), cipher.final()]);
}

/**
 * Encrypt a negotiated level-two command with AES-256-GCM.
 *
 * The four bytes after the nonce are envelope metadata expected by the peer.
 * Only the low sequence byte is carried there; XZYH owns the independent
 * transport sequence used for ordering and acknowledgement.
 */
function encryptLevel2(plaintext: Buffer, key: Buffer, sequence: number): Buffer {
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  cipher.setAAD(Buffer.from("eufy security", "utf8"));
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return Buffer.concat([cipher.getAuthTag(), nonce, Buffer.from([sequence & 0xff, 3, 2, 1]), ciphertext]);
}

/** Authenticate and decrypt either observed level-two response envelope form. */
function decryptLevel2(payload: Buffer, key: Buffer, signCode: number): Buffer | undefined {
  const ciphertextOffset = signCode === 8 ? 32 : 28;
  if (payload.length < ciphertextOffset) return undefined;
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, payload.subarray(16, 28));
    decipher.setAAD(Buffer.from("eufy security", "utf8"));
    decipher.setAuthTag(payload.subarray(0, 16));
    return Buffer.concat([decipher.update(payload.subarray(ciphertextOffset)), decipher.final()]);
  } catch { return undefined; }
}

/**
 * Describe battery-history JSON without retaining its values.
 *
 * The diagnostic intentionally reports only bounded field names and structural
 * types. A reporter can compare that schema with the Eufy app while account,
 * device, timestamp, and usage values stay out of logs.
 */
export function batteryHistoryProbeSummary(value: string): string {
  if (value.length === 0 || value.length > 65_536) return "invalid-size";
  try {
    return describeProbeValue(JSON.parse(value), 0);
  } catch {
    return "invalid-json";
  }
}

/** Recursively reduce an unknown JSON value to a bounded, value-free schema. */
function describeProbeValue(value: unknown, depth: number): string {
  if (value === null) return "null";
  if (Array.isArray(value)) {
    if (depth >= 2) return "array";
    const kinds = [...new Set(value.slice(0, 8).map((item) => describeProbeValue(item, depth + 1)))].slice(0, 4);
    return `array[${kinds.join("|") || "empty"}]`;
  }
  if (isRecord(value)) {
    if (depth >= 2) return "object";
    const fields = Object.keys(value)
      .filter((key) => /^[A-Za-z][A-Za-z0-9_]{0,31}$/.test(key))
      .sort()
      .slice(0, 16)
      .map((key) => `${key}:${describeProbeValue(value[key], depth + 1)}`);
    return `object{${fields.join(",") || "empty"}}`;
  }
  if (typeof value === "number") return Number.isFinite(value) ? "number" : "invalid-number";
  if (typeof value === "string") return "string";
  if (typeof value === "boolean") return "boolean";
  return "unknown";
}

/** Narrow an unknown JSON value to a non-null object with string keys. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Parse one bounded integer carried as either a JSON number or numeric text. */
function integerValue(value: unknown): number | null {
  const parsed = typeof value === "number" ? value : typeof value === "string" ? Number(value) : Number.NaN;
  return Number.isSafeInteger(parsed) ? parsed : null;
}

/** Interpret the camera's observed boolean flag forms without truthy coercion. */
function booleanFlag(value: unknown): boolean {
  return value === true || value === 1 || value === "1";
}

/**
 * Allow model-specific controls to share a provider-owned decoded viewer.
 * The provider separately validates device type, account ownership and decoded video.
 * C31 viewers admit saved-position queries, movement and schedule-backed cruise actions.
 * Tracking and unrelated writes require separate validation.
 */
export function supportsViewerPanControl(model: string | undefined, attached: boolean, channel: number, command?: number): boolean {
  return (model === "T8171" && channel === (attached ? 1 : 0))
    || (model === "T817L" && !attached && channel === 0 && (command === 6034 || command === 6035 || command === 6031));
}

/**
 * Decode a control notification using its declared protection before parsing JSON.
 *
 * Both observed level-two signatures require authenticated decryption. Missing
 * keys, unknown signatures and authentication failures never fall back to
 * treating ciphertext as a clear or level-one reply.
 * The optional observer receives one fixed decode stage, separately from command
 * matching. Observer failures cannot affect response acceptance.
 */
export function decodePpcsControlRecord(
  payload: Buffer,
  signCode: number,
  level1Key: Buffer,
  level2Key: Buffer | null,
  observe?: (outcome: PpcsControlDecodeOutcome) => void,
): Record<string, unknown> | undefined {
  let clear: Buffer | undefined;
  let outcome: PpcsControlDecodeOutcome = signCode === 0 ? "clear" : signCode === 1 ? "legacy" : "unsupported";
  if (signCode === 0) clear = payload;
  else if (signCode === 2 || signCode === 8) {
    if (level2Key) clear = decryptLevel2(payload, level2Key, signCode);
    outcome = !level2Key ? "key_unavailable" : clear ? "authenticated_unreadable" : "authentication_failed";
  } else if (signCode === 1 && payload.length > 0 && payload.length % 16 === 0) {
    try { clear = decryptEcb(payload, level1Key); } catch {}
  }
  try {
    const decoded = clear ? parsePpcsControlRecord(clear) : undefined;
    if (decoded && (signCode === 2 || signCode === 8)) outcome = "authenticated_json";
    return decoded;
  } finally {
    if (clear && clear !== payload) clear.fill(0);
    try { observe?.(outcome); } catch {}
  }
}

/**
 * Decode the exact attached T8171's observed encrypted quality reply schemes.
 * The owning session supplies peer/channel admission and the controller checks
 * its pending transaction. Legacy ECB provides no authentication and is never
 * used as a fallback for failed GCM. Its observed C-string terminator excludes
 * unspecified block padding. Clear or unknown schemes are rejected.
 */
export function decodeAttachedT8171QualityReply(
  payload: Buffer, signCode: number, level1Key: Buffer, level2Key: Buffer | null,
): Record<string, unknown> | undefined {
  if (payload.length > 4096 || ![1, 2, 8].includes(signCode)) return undefined;
  let value: Record<string, unknown> | undefined;
  if (signCode === 1) {
    if (payload.length === 0 || payload.length % 16 !== 0) return undefined;
    let clear: Buffer | undefined;
    try {
      clear = decryptEcb(payload, level1Key);
      const terminator = clear.indexOf(0);
      value = parsePpcsControlRecord(terminator < 0 ? clear : clear.subarray(0, terminator));
    } catch { return undefined; }
    finally { clear?.fill(0); }
  } else value = decodePpcsControlRecord(payload, signCode, level1Key, level2Key);
  return value?.cmd === 2730 ? value : undefined;
}

/** Parse one decrypted control reply, accepting only complete JSON with validated NUL or PKCS7 padding. */
export function parsePpcsControlRecord(value: Buffer): Record<string, unknown> | undefined {
  let end = value.length;
  while (end > 0 && value[end - 1] === 0) end--;
  const padding = value[end - 1] ?? 0;
  if (padding > 0 && padding <= 16 && padding <= end && value.subarray(end - padding, end).every((byte) => byte === padding)) end -= padding;
  const text = value.subarray(0, end).toString("utf8").trim();
  if (!text.startsWith("{")) return undefined;
  try {
    const decoded: unknown = JSON.parse(text);
    return isRecord(decoded) ? decoded : undefined;
  } catch {
    return undefined;
  }
}

/** Accept a reply payload that is already an object or contains JSON text. */
function jsonRecord(value: unknown): Record<string, unknown> | undefined {
  if (isRecord(value)) return value;
  if (typeof value !== "string" || !value.trimStart().startsWith("{")) return undefined;
  try {
    const decoded: unknown = JSON.parse(value);
    return isRecord(decoded) ? decoded : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Unwrap the level-two AES key from a HomeBase gateway-info ECIES envelope.
 *
 * This observed path decrypts the envelope's fixed ciphertext region without
 * interpreting padding. Callers therefore validate the resulting length
 * before accepting its first 32 bytes as key material.
 */
function unwrapGatewayInfo(envelope: Buffer, privateKeyHex: string): Buffer | undefined {
  try {
    if (envelope.length < 129) return undefined;
    const ephemeral = envelope.subarray(0, 33);
    const iv = envelope.subarray(33, 49);
    const ciphertext = envelope.subarray(49, 97);
    const ecdh = createECDH("prime256v1"); ecdh.setPrivateKey(Buffer.from(privateKeyHex, "hex"));
    const shared = ecdh.computeSecret(ephemeral);
    const hmac = (key: Buffer, data: Buffer) => createHmac("sha256", key).update(data).digest();
    const label = Buffer.from("ECIES"); let t = label; let output = Buffer.alloc(0);
    while (output.length < 48) { t = hmac(shared, t); output = Buffer.concat([output, hmac(shared, Buffer.concat([t, label]))]); }
    const decrypt = createDecipheriv("aes-128-cbc", output.subarray(0, 16), iv); decrypt.setAutoPadding(false);
    return Buffer.concat([decrypt.update(ciphertext), decrypt.final()]);
  } catch { return undefined; }
}

/** Export the session RSA public modulus in the camera's unprefixed hex form. */
function publicModulus(key: ReturnType<typeof generateKeyPairSync>["publicKey"]): string {
  const jwk = key.export({ format: "jwk" }) as { n: string };
  return Buffer.from(jwk.n, "base64url").toString("hex").replace(/^00/, "");
}

/** Encode a 16-bit PPCS transport value in network byte order. */
function u16(value: number): Buffer {
  const result = Buffer.alloc(2);
  result.writeUInt16BE(value);
  return result;
}

/** Encode a 16-bit XZYH command value in little-endian order. */
function u16le(value: number): Buffer {
  const result = Buffer.alloc(2);
  result.writeUInt16LE(value);
  return result;
}

/** Return whether a datagram starts with the requested two-byte PPCS type. */
function has(value: Buffer, header: Buffer): boolean {
  return value.subarray(0, 2).equals(header);
}

/** Derive the observed 16-byte legacy command key from peer identity fields. */
function commandKey(serial: string, did: string): Buffer {
  return Buffer.from(`${serial.slice(-7)}${did.substring(did.indexOf("-"), did.indexOf("-") + 9)}`);
}

/** Decrypt a block-aligned value without interpreting protocol padding. */
function decryptEcb(value: Buffer, key: Buffer): Buffer {
  const decipher = createDecipheriv(`aes-${key.length * 8}-ecb`, key, null);
  decipher.setAutoPadding(false);
  return Buffer.concat([decipher.update(value), decipher.final()]);
}

/** Encode the three textual DID components in PPCS's fixed 20-byte layout. */
function encodeDid(value: string): Buffer {
  const [prefix, number, suffix] = value.split("-");
  const result = Buffer.alloc(20);
  Buffer.from(prefix ?? "").copy(result);
  result.writeUInt32BE(Number(number ?? 0), 8);
  Buffer.from(suffix ?? "").copy(result, 12);
  return result;
}

/**
 * Decode Eufy's obfuscated comma-separated cloud rendezvous host list.
 *
 * The decoded portion used here yields only hostnames. PPCS cloud lookup uses
 * the fixed 32100 port, and actual camera candidates arrive in the lookup
 * responses sent by those rendezvous servers.
 */
function decodeCloudAddresses(value: string): { host: string; port: number }[] {
  const table = Buffer.from("4959433db5bf6da347534f6165e371e9677f02030badb3892b2f35c16b8b959711e5a70deff1050783fb9d3bc5c713171d1f2529d3df", "hex");
  const encoded = value.split(":", 1)[0] ?? ""; const out = Buffer.alloc(Math.floor(encoded.length / 2));
  for (let i = 0; i < out.length; i++) { let z = 57; for (let j = 0; j < i; j++) z ^= out[j]!; out[i] = z ^ table[i % table.length]! ^ ((encoded.charCodeAt(i * 2) - 65) * 16 + encoded.charCodeAt(i * 2 + 1) - 65); }
  return out.toString().split(",").filter(Boolean).map((host) => ({ host, port: 32100 }));
}

/**
 * Discover the local IPv4 address selected by the host's routing table.
 *
 * Connecting an unbound UDP socket does not send application data. It lets the
 * operating system choose the interface it would route toward the public DNS
 * address. Cloud lookup then advertises that interface address with the main
 * PPCS socket's bound port. Failure is non-fatal because the alternate lookup
 * form does not require a caller address.
 */
function detectLocalIpv4(): Promise<string | null> {
  return new Promise((resolve) => {
    const probe = createSocket("udp4");
    let settled = false;
    const finish = (host: string | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      try { probe.close(); } catch { /* The probe may already have closed after an error. */ }
      resolve(host);
    };
    const timeout = setTimeout(() => finish(null), 2_000);
    timeout.unref?.();
    probe.once("error", () => finish(null));
    probe.connect(53, "8.8.8.8", () => {
      try { finish(probe.address().address); } catch { finish(null); }
    });
  });
}

/** Pause between bounded retransmissions of the same observed control request. */
function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}
