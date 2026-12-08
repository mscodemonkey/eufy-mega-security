/**
 * Validates the experimental NVR wire boundary without owning a connection.
 * The RTC session owns request identity and buffers. These helpers accept only
 * the documented short-video trial, never arbitrary device commands.
 */
import { isIP } from "node:net";
import type { VideoCodec } from "../domain/types.js";
import { decodePpcsAac } from "./ppcs-audio.js";

/** Fixed diagnostic stages contain no vendor messages or private connection data. */
export type NvrTrialStage = "admission" | "region_or_authorization_rejected" | "sign" | "join" | "call" | "busy"
  | "negotiation" | "offer_compact" | "channel" | "inventory" | "identity_field_missing" | "identity_unmatched"
  | "start" | "wake" | "video" | "stop" | "cancelled" | "deadline" | "framing" | "timing" | "state" | "history";

const nvrTrialReasons = [
  "call_timeout", "call_unexpected_action",
  "sign_queue_timeout", "sign_region_timeout", "sign_request_timeout", "sign_body_timeout",
  "sign_queue_failed", "sign_region_failed", "sign_request_failed", "sign_body_failed",
  "unspecified", "signalling_queue_limit", "signalling_closed", "signalling_error", "signalling_hangup", "session_mismatch",
  "station_mismatch", "channel_mismatch", "relay_count", "relay_shape", "relay_fields", "candidate_limit",
  "candidate_shape", "candidate_component", "candidate_transport", "candidate_priority", "candidate_host",
  "candidate_port", "candidate_type", "candidate_extension", "candidate_related_address", "candidate_related_port",
  "offer_e10_h264_data_section", "offer_e10_h264_no_data_section", "offer_e10_h265_declared", "offer_e10_tracks_unqualified",
  "e10_signal_outer_size", "e10_signal_outer_json", "e10_signal_outer_shape",
  "e10_signal_inner_size", "e10_signal_inner_json", "e10_signal_inner_shape",
  "e10_signal_payload_size", "e10_signal_payload_json", "e10_signal_payload_shape",
  "offer_order", "offer_media", "offer_size", "offer_media_count", "offer_media_tracks", "offer_fingerprint", "offer_mid", "offer_ice",
  "offer_setup", "offer_sctp", "offer_message_size", "offer_duplicate", "peer_setup", "peer_failed",
  "peer_disconnected", "local_candidate_limit", "remote_description", "remote_candidate", "create_answer",
  "local_description", "send_answer", "unexpected_negotiation_error",
  "ptcs_packet_geometry", "ptcs_magic", "ptcs_type", "ptcs_flags", "ptcs_length", "ptcs_index",
  "ptcs_final_marker", "ptcs_channel", "ptcs_frame_too_large", "ptcs_metadata_conflict",
  "ptcs_duplicate_conflict", "ptcs_decompression", "ptcs_replay", "ptcs_capacity", "ptcs_poisoned",
  "video_progress_timeout", "start_receipt_timeout", "frame_sequence_gap", "frame_reorder_limit", "frame_reorder_timeout", "clock_reversed", "state_binding_changed", "state_inventory_expired", "switch_no_picture",
] as const;

/**
 * Fixed failure reasons distinguish setup failures without retaining received values.
 * A call_timeout means an explicit vendor 408, separate from the local deadline
 * and from a response whose action does not belong to the authenticated call.
 */
export type NvrTrialReason = typeof nvrTrialReasons[number];

/**
 * Carries only fixed diagnostic labels from a trial to provider logs and HTTP errors.
 * The originating session owns cleanup. Vendor messages and causes are excluded.
 */
export class NvrTrialError extends Error {

  /** Fixed reason safe to include in a reporter's single failure line. */
  readonly reason: NvrTrialReason;

  /** HTTP response status from signing only, without a vendor body or token. */
  readonly httpStatus: number | undefined;

  constructor(readonly stage: NvrTrialStage, reason: NvrTrialReason = "unspecified", httpStatus?: number) {
    super(stage === "region_or_authorization_rejected"
      ? "NVR region or authorization rejected. Check the experimental NVR service region, including ie for GB-style accounts."
      : `NVR video test failed at ${stage}`);
    this.reason = nvrTrialReasons.includes(reason) ? reason : "unspecified";
    this.httpStatus = Number.isInteger(httpStatus) && httpStatus! >= 100 && httpStatus! <= 599 ? httpStatus : undefined;
  }
}

/** Reject arrays and null before consuming an untrusted JSON object. */
export function nvrRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** E10 signalling layer whose rejected shape may be reported without received values. */
export type E10SignallingJsonBoundary = "outer" | "inner" | "payload";

/**
 * Parse one bounded object, allowing the portal's nested JSON-string envelope.
 * The optional boundary refines an E10 RTP call's existing rejection only.
 * Accepted values, size limits and other callers' failure reasons stay unchanged.
 */
export function nvrJson(value: unknown, e10Boundary?: E10SignallingJsonBoundary): Record<string, unknown> {
  const failure = (kind: "size" | "json" | "shape"): NvrTrialError => new NvrTrialError("framing",
    e10Boundary === undefined ? "unspecified" : `e10_signal_${e10Boundary}_${kind}`);
  if (typeof value === "string") {
    if (Buffer.byteLength(value) > 65536) throw failure("size");
    try { value = JSON.parse(value.replace(/\0+$/, "")); } catch { throw failure("json"); }
  }
  if (!nvrRecord(value)) throw failure("shape");
  return value;
}

/**
 * Select an exact reported camera profile for the opt-in trial only.
 * Additional cameras use their first lens, including the fixed T8P10 source,
 * the T8416 wide lens and the T8214 doorbell.
 * T8E00 retains the original trial's sensor selection. The provider separately
 * restricts each station pairing. T8404/type 314 is manual-clip-only on an
 * owned standalone channel-zero route. This does not establish hardware playback.
 */
export function nvrTrialSensor(model: string, deviceType: number | null): 0 | 1 | null {
  const cameras = [["T8404", 314], ["T8P10", 303], ["T8416", 104], ["T8214", 94], ["T8140", 14], ["T8140-Z", 14], ["T8113-V", 8], ["T8172", 89], ["T8215", 97], ["T8210", 7],
    ["T8162", 26], ["T8170", 48], ["T81A0", 10005], ["T8425", 47]] as const;
  if (model === "T8E00" && deviceType === 301) return 1;
  return cameras.some(([name, type]) => name === model && type === deviceType) ? 0 : null;
}

/**
 * Layouts the recorder stitches several channels into, numbered as eufy's media
 * kit numbers them, with the most cells each holds. The cells fill in list
 * order and any left over stay blank. 2 is a 2x2 grid and 3 a 3x3 grid; 5
 * stacks two pictures and 6 three, top to bottom. 4 (a 4x4 grid) is left out:
 * a ten-channel NVR repeats its first cell in the six it cannot fill, and each
 * cell is smaller than a 3x3's for the same one call (measured on a T8N00).
 */
export const NVR_STITCH_CELLS = { 2: 4, 3: 9, 5: 2, 6: 3 } as const;

/** A stitched layout, by eufy's number. */
export type NvrStitchMode = keyof typeof NVR_STITCH_CELLS;

/** One cell of a stitched picture: a channel and the lens shown in it. */
export interface NvrStitchCell {
  readonly channel: number;
  readonly sensor: 0 | 1;
}

/**
 * Several channels the recorder stitches into one picture of the given size,
 * cells in order. The NVR encodes it as a single stream on one call.
 */
export interface NvrStitch {
  readonly mode: NvrStitchMode;
  readonly cells: readonly NvrStitchCell[];
  readonly width: number;
  readonly height: number;
}

/**
 * Largest picture a stitched start may ask for: H.265 level 5.1's 8,912,896
 * luma samples, the level browsers, phones and TV boxes generally decode.
 * 3840x2160 fits, and 5760x3240, which the NVR also accepts, needs level 6.
 */
const NVR_STITCH_MAX_SAMPLES = 8_912_896;

/** True for a layout the recorder can stitch, within its cells and the decodable size. */
export function nvrStitchValid(stitch: unknown): stitch is NvrStitch {
  if (!nvrRecord(stitch) || typeof stitch.mode !== "number" || !Object.hasOwn(NVR_STITCH_CELLS, String(stitch.mode)) || !Array.isArray(stitch.cells)) return false;
  const { width, height, cells } = stitch as { width: unknown; height: unknown; cells: unknown[] };
  const most = NVR_STITCH_CELLS[stitch.mode as NvrStitchMode];
  if (!cells.length || cells.length > most || !Number.isInteger(width) || !Number.isInteger(height)) return false;

  // Sizes in eighths keep each cell's edges on whole pixels for every layout here.
  const w = width as number, h = height as number;
  if (w % 8 || h % 8 || w < 16 || h < 16 || w > 8192 || h > 8192 || w * h > NVR_STITCH_MAX_SAMPLES) return false;
  const seen = new Set<string>();
  return cells.every(cell => nvrRecord(cell) && Number.isInteger(cell.channel) && (cell.channel as number) >= 0
    && (cell.channel as number) <= 254 && (cell.sensor === 0 || cell.sensor === 1)
    && !seen.has(`${cell.channel}:${cell.sensor}`) && !!seen.add(`${cell.channel}:${cell.sensor}`));
}

/**
 * The lenses a camera can show in a stitched cell, first lens first, or none
 * for a model the recorder's stitcher cannot carry. The S4 can show its Fixed
 * (0) or Movable (1) lens; every other camera shows its only lens. The T8214
 * (E340) doorbell, on battery, shows its top lens only once it is awake: left
 * to the stitcher it stays on "Please wait…" in every grid and stack, but
 * started alone first on the same call it fills its cell (measured on a T8N00).
 * So the provider leaves doorbells out of a stitch unless asked to wake them.
 */
export function nvrStitchLenses(model: string, deviceType: number | null): readonly (0 | 1)[] {
  if (nvrTrialSensor(model, deviceType) === null) return [];
  return model === "T8E00" && deviceType === 301 ? [0, 1] : [0];
}

/**
 * One lens, "both" for the two lenses of one channel stacked by the recorder
 * into a single picture (lens 0 above lens 1, each 1280x720), or a stitch of
 * several channels.
 */
export type NvrSource = 0 | 1 | "both" | NvrStitch;

/** The start fields for a stitched picture: its layout, the cells in order, and its size. */
function nvrStitchStart(stitch: NvrStitch): Record<string, unknown> {
  return { stitch_mode: stitch.mode, chn_list: stitch.cells.map((cell, index) => ({ index, chn: cell.channel, sensor: cell.sensor })),
    stitch_resolution: { width: stitch.width, height: stitch.height } };
}

/**
 * Layouts a caller may choose for a set of cameras on one NVR, each a single
 * call. `single` is one camera's own picture: a plain start, no stitch, at the
 * size the camera sends. Each other layout is a stitch at the size that keeps
 * every cell 16:9 on whole pixels within H.265 level 5.1: two or three 1080p
 * pictures stacked (`stitch_mode` 5 and 6), four 1080p cells in a 2x2 grid (2)
 * and nine 720p cells in a 3x3 grid (3). On a T8N00 the 3x3 and 2x2 at
 * 3840x2160 and three stacked at 1920x3240 ran in real time at 20 fps; two
 * stacked has been measured only as the S4's two lenses at 1280x1440.
 */
export const NVR_LAYOUTS = {
  single: { rows: 1, columns: 1, picture: null },
  stacked_2: { rows: 2, columns: 1, picture: { mode: 5, width: 1920, height: 2160 } },
  stacked_3: { rows: 3, columns: 1, picture: { mode: 6, width: 1920, height: 3240 } },
  grid_2x2: { rows: 2, columns: 2, picture: { mode: 2, width: 3840, height: 2160 } },
  grid_3x3: { rows: 3, columns: 3, picture: { mode: 3, width: 3840, height: 2160 } },
} as const satisfies Record<string, { rows: number; columns: number; picture: Omit<NvrStitch, "cells"> | null }>;

/** A layout by name. */
export type NvrLayoutName = keyof typeof NVR_LAYOUTS;

/** A layout asked for: its name or "auto", and each camera with its lens (null for its first, an S4's Fixed). */
export interface NvrLayoutRequest {
  readonly layout: NvrLayoutName | "auto";
  readonly cells: readonly { readonly camera: string; readonly lens: 0 | 1 | null }[];
}

/** A request placed on one NVR: the plan, each cell's camera serial in order, and a key for the picture and its bindings. */
export interface NvrLayoutAnswer {
  readonly plan: NvrLayoutPlan;
  readonly cameras: readonly string[];
  readonly key: string;
}

/**
 * Why a layout is refused before any call: the placement's own reasons, no
 * layouts on this NVR, a camera on another NVR or none, one it can't stitch
 * or a lens it hasn't, no free call in the budget, or the NVR busy with
 * controls or other media.
 */
export type NvrLayoutCallRefusal = NvrLayoutRefusal | "unavailable" | "not_on_nvr" | "not_stitchable" | "call_budget" | "busy";

/** Why a set of cells can't be placed: none, more than one call holds, too many for the layout, or one lens twice. */
export type NvrLayoutRefusal = "no_cameras" | "too_many_cameras" | "layout_too_small" | "duplicate_camera";

/**
 * One placed cell: its channel and lens, its row and column counted from 0,
 * and its rectangle in the picture. A `single` picture's size is the camera's
 * own, unknown until it arrives, so its one cell has no pixel size.
 */
export interface NvrLayoutCell extends NvrStitchCell {
  readonly row: number;
  readonly column: number;
  readonly x: number;
  readonly y: number;
  readonly width: number | null;
  readonly height: number | null;
}

/** A set of cells placed in a layout, and what its one call starts: one lens, or the stitch. */
export interface NvrLayoutPlan {
  readonly layout: NvrLayoutName;
  readonly rows: number;
  readonly columns: number;
  readonly width: number | null;
  readonly height: number | null;
  readonly cells: readonly NvrLayoutCell[];
  readonly source: 0 | 1 | NvrStitch;
}

/** The layout with the fewest cells that holds this many cameras, or null when no one call holds them. */
export function nvrAutoLayout(count: number): NvrLayoutName | null {
  return count === 1 ? "single" : count === 2 ? "stacked_2" : count === 3 ? "stacked_3" : count === 4 ? "grid_2x2"
    : count >= 5 && count <= 9 ? "grid_3x3" : null;
}

/**
 * Place cells in a layout ("auto" picks the cheapest for the count). Cells go
 * in channel order, a camera's lens 0 before its lens 1, so one set always
 * gives one picture. The NVR fills a stitch row by row in list order. A
 * layout with more cells than cameras is allowed: the cameras take the first
 * cells, and the NVR draws what it likes in the rest (in a 4x4 it repeated
 * the first cell). Too few cells is refused, never truncated.
 */
export function nvrLayoutPlan(layout: NvrLayoutName | "auto", cells: readonly NvrStitchCell[]): NvrLayoutPlan | { readonly refusal: NvrLayoutRefusal } {
  if (!cells.length) return { refusal: "no_cameras" };
  if (cells.length > NVR_STITCH_CELLS[3]) return { refusal: "too_many_cameras" };
  if (new Set(cells.map(cell => `${cell.channel}:${cell.sensor}`)).size !== cells.length) return { refusal: "duplicate_camera" };
  const name = layout === "auto" ? nvrAutoLayout(cells.length)! : layout;
  const { rows, columns, picture } = NVR_LAYOUTS[name];
  if (cells.length > rows * columns) return { refusal: "layout_too_small" };
  const ordered = [...cells].sort((a, b) => a.channel - b.channel || a.sensor - b.sensor).map(cell => ({ channel: cell.channel, sensor: cell.sensor }));
  const cellWidth = picture ? picture.width / columns : null, cellHeight = picture ? picture.height / rows : null;
  const placed = ordered.map((cell, index) => {
    const row = Math.floor(index / columns), column = index % columns;
    return { ...cell, row, column, x: column * (cellWidth ?? 0), y: row * (cellHeight ?? 0), width: cellWidth, height: cellHeight };
  });
  const source = picture ? { ...picture, cells: ordered } : ordered[0]!.sensor;
  if (typeof source === "object" && !nvrStitchValid(source)) return { refusal: "layout_too_small" };
  return { layout: name, rows, columns, width: picture?.width ?? null, height: picture?.height ?? null, cells: placed, source };
}

/**
 * Encode only fixed trial operations, keeping the chosen lens separate from its channel.
 * A start asks for no audio unless an audio channel is given.
 */
export function nvrCommand(account: string, command: 9100 | 1003 | 1004 | 1103, segment: number, channel: number, sensor: NvrSource = 1,
  audioChannel = -1): Buffer {
  if (![9100, 1003, 1004, 1103].includes(command)) throw new NvrTrialError("framing");
  if (!Number.isInteger(segment) || segment < 1 || segment > 254 || !Number.isInteger(channel) || channel < 0 || channel > 254
    || !Number.isInteger(audioChannel) || audioChannel < -1 || audioChannel > 254) {
    throw new NvrTrialError("framing");
  }
  if (sensor !== 0 && sensor !== 1 && sensor !== "both" && !nvrStitchValid(sensor)) throw new NvrTrialError("framing");
  const start = sensor === "both"
    ? nvrStitchStart({ mode: 5, cells: [{ channel, sensor: 0 }, { channel, sensor: 1 }], width: 1280, height: 1440 })
    : typeof sensor === "object" ? nvrStitchStart(sensor) : { stitch_mode: 1, chn_list: [{ index: 0, chn: channel, sensor }] };
  const payload = command === 1003 ? { ClientOS: "WEB", entrytype: 1, camera_type: 0, streamtype: 2,
    key: "", msg_id: "", audio_chn: audioChannel, ...start }
    : command === 1103 ? { channel_info: { array_size: 2, channel_array: [255, channel] } } : {};
  const body = Buffer.from(JSON.stringify({ account_id: account, cmd: command, payload }));
  const header = Buffer.alloc(16);
  header.write("XZYH"); header.writeUInt16LE(1350, 4); header.writeUInt32LE(body.length, 6);
  header[11] = segment; header[12] = 255; header[14] = command === 1003 ? 1 : 0; header[15] = 2;
  return Buffer.concat([header, body]);
}

/** Encode only the consented camera-power value on its selected child channel. */
export function nvrCameraPowerCommand(account: string, segment: number, channel: number, value: 0 | 1): Buffer {
  if (typeof account !== "string" || !/^[A-Za-z0-9_-]{1,255}$/.test(account)
    || !Number.isInteger(segment) || segment < 1 || segment > 254
    || !Number.isInteger(channel) || channel < 0 || channel > 254 || (value !== 0 && value !== 1)) throw new NvrTrialError("framing");
  const body = Buffer.from(JSON.stringify({ account_id: account, cmd: 6250, payload: { switch: value } }));
  const header = Buffer.alloc(16);
  header.write("XZYH"); header.writeUInt16LE(1350, 4); header.writeUInt32LE(body.length, 6);
  header[11] = segment; header[12] = channel; header[15] = 2;
  return Buffer.concat([header, body]);
}

/** Encode only the restricted station guard values used by the recovery trial. */
export function nvrGuardModeCommand(account: string, userName: string, segment: number, mode: 1 | 2): Buffer {
  if (typeof account !== "string" || !/^[A-Za-z0-9_-]{1,255}$/.test(account)
    || typeof userName !== "string" || userName.length > 128 || /[\u0000-\u001f\u007f]/.test(userName)
    || !Number.isInteger(segment) || segment < 1 || segment > 254 || (mode !== 1 && mode !== 2)) {
    throw new NvrTrialError("framing");
  }
  const body = Buffer.from(JSON.stringify({ account_id: account, cmd: 1224, mValue3: 0,
    payload: { mode_type: mode, user_name: userName } }));
  const header = Buffer.alloc(16);
  header.write("XZYH"); header.writeUInt16LE(1350, 4); header.writeUInt32LE(body.length, 6);
  header[11] = segment; header[12] = 255; header[15] = 2;
  return Buffer.concat([header, body]);
}

/**
 * A single explicit query result, separate from inventory or confirmed controls.
 * Missing or unsupported settings stay unknown. No identity or received text
 * escapes the private session through this projection.
 */
export interface NvrStateSummary {
  readonly configuredGuardMode: number | null;
  readonly effectiveGuardMode: number | null;
  readonly cameraPower: "on" | "off" | null;
  readonly parameterCount: number;

  /** Configured policy comes from a new cloud inventory read, separate from local settings. */
  readonly configuredGuardModeSource?: "inventory" | "query" | null;

  /** Receipt time of the inventory used by this explicit diagnostic operation. */
  readonly inventoryQueriedAt?: string;

  /** Camera power is reported only by the correlated, selected-channel local query. */
  readonly cameraPowerSource?: "query" | null;

  /** Gateway receipt time, not proof that the appliance refreshed its own cache. */
  readonly queriedAt: string;
}

/** Project only explicitly scoped state, rejecting ambiguous parameter ownership. */
export function nvrStateSummary(response: Record<string, unknown>, channel: number): NvrStateSummary {
  if (!Number.isInteger(channel) || channel < 0 || channel > 254) throw new NvrTrialError("state");
  const payload = nvrRecord(response.payload) ? response.payload : response;
  if (!Array.isArray(payload.params) || payload.params.length > 1024
    || payload.db_bypass_str !== undefined && (!Array.isArray(payload.db_bypass_str) || payload.db_bypass_str.length > 1024)) {
    throw new NvrTrialError("state");
  }
  const rows: unknown[] = [...payload.params, ...(Array.isArray(payload.db_bypass_str) ? payload.db_bypass_str : [])];
  if (rows.length > 1024) throw new NvrTrialError("state");
  const read = (scope: number, parameter: number, encoded = false): number | null => {
    const matches = rows.filter(row => nvrRecord(row) && row.param_type === parameter
      && (row.dev_type === scope || row.channel === scope));
    if (matches.length > 1) throw new NvrTrialError("state");
    const row = matches[0];
    if (!nvrRecord(row)) return null;
    if (row.dev_type !== undefined && !Number.isInteger(row.dev_type)
      || row.channel !== undefined && !Number.isInteger(row.channel)
      || row.dev_type !== undefined && row.channel !== undefined && row.dev_type !== row.channel) throw new NvrTrialError("state");
    let value = row.param_value;
    if (typeof value === "string") {
      if (value.length > 256) throw new NvrTrialError("state");
      if (encoded && !/^(0|[1-9]\d*)$/.test(value) && /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)) {
        const bytes = Buffer.from(value, "base64");
        if (bytes.toString("base64") === value) value = bytes.toString("utf8");
      }
      if (typeof value !== "string" || !/^(0|[1-9]\d*)$/.test(value)) return null;
      value = Number(value);
    }
    return typeof value === "number" && Number.isSafeInteger(value) ? value : null;
  };
  const guard = (parameter: number): number | null => {
    const value = read(255, parameter);
    return value !== null && [0, 1, 2, 3, 4, 5, 47, 63].includes(value) ? value : null;
  };
  const power = read(channel, 6250, true);
  return { configuredGuardMode: guard(1224), effectiveGuardMode: guard(1151),
    cameraPower: power === 0 ? "on" : power === 1 ? "off" : null,
    parameterCount: rows.length, queriedAt: new Date().toISOString() };
}

/** Encode a caller-owned application frame using the independent sender layout. */
export function nvrPackets(frame: Buffer, sequence: number, timestamp: number, channel = 0): Buffer[] {
  if (frame.length > 4 * 1024 * 1024 + 64 || !Number.isInteger(sequence) || sequence < 0 || sequence > 65535
    || !Number.isInteger(channel) || channel < 0 || channel > 5 || !Number.isSafeInteger(timestamp) || timestamp < 0) {
    throw new NvrTrialError("framing");
  }
  const result: Buffer[] = [];
  const count = Math.max(1, Math.ceil(frame.length / 1000));
  for (let index = 0; index < count; index++) {
    const part = frame.subarray(index * 1000, (index + 1) * 1000), packet = Buffer.alloc(1028);
    packet.write("PTCS"); packet[4] = 3; packet[5] = channel;
    packet.writeUInt16LE(sequence, 6); packet.writeUInt32LE(timestamp >>> 0, 8);
    packet.writeUInt32LE(frame.length, 12); packet.writeUInt16LE(index, 16);
    packet.writeUInt16LE(0x4000 | (index === count - 1 ? 0x400 : 0) | part.length, 18);
    part.copy(packet, 28); result.push(packet);
  }
  return result;
}

/** Heartbeats bypass PTCS and carry no account or device identifier. */
export function nvrHeartbeat(): Buffer {
  const frame = Buffer.alloc(36);
  frame[1] = 9; frame.writeUInt16LE(16, 4); frame[12] = 99;
  frame.write("XZYH", 20); frame.writeUInt16LE(1139, 24); frame[35] = 2;
  return frame;
}

/** Checked application envelope, retaining its payload only for the owning session. */
export interface NvrApplicationFrame {
  readonly command: number;
  readonly segment: number;
  readonly channel: number;

  /** Byte 14 is the response flag for control frames and the stream ID for media. */
  readonly stream: number;
  readonly payload: Buffer;
}

/**
 * Reject inconsistent lengths before interpreting command or media bytes.
 * Byte 10 is 0 or 1 on control and video frames; live audio (1301) uses 2.
 */
export function nvrApplication(frame: Buffer): NvrApplicationFrame {
  if (frame.length < 16 || !frame.subarray(0, 4).equals(Buffer.from("XZYH"))
    || frame.readUInt32LE(6) !== frame.length - 16 || frame[13] !== 0
    || !([0, 1].includes(frame[10]!) || frame[10] === 2 && frame.readUInt16LE(4) === 1301)) throw new NvrTrialError("framing");
  return { command: frame.readUInt16LE(4), segment: frame[11]!, channel: frame[12]!, stream: frame[14]!, payload: frame.subarray(16) };
}

/** Validated video with its original integer timestamp and owned Annex-B bytes. */
export interface NvrVideoFrame {
  readonly codec: VideoCodec;
  readonly sequence: number;
  readonly timestamp: bigint;
  readonly bytes: Buffer;
}

/**
 * Validate 1300 video for the owning single-camera session. Header channel 101
 * is an observed media-envelope value with unknown meaning, not a camera ID.
 * The session binds camera selection through fresh discovery and its start request.
 */
export function nvrVideo(frame: NvrApplicationFrame, channel: number): NvrVideoFrame {
  const body = frame.payload;
  if (frame.command !== 1300 || body.length < 23 || body.length > 4 * 1024 * 1024 + 22
    || ![channel, 255, 101].includes(frame.channel) || frame.stream !== 1 || body.readUInt32LE(0) !== body.length - 22
    || ![0, 1].includes(body[5]!) || body.readUInt16LE(10) < 16 || body.readUInt16LE(10) > 8192
    || body.readUInt16LE(12) < 16 || body.readUInt16LE(12) > 8192) throw new NvrTrialError("video");
  const bytes = body.subarray(22);
  if (bytes.length < 4 || !(bytes[0] === 0 && bytes[1] === 0 && (bytes[2] === 1 || bytes[2] === 0 && bytes[3] === 1))) {
    throw new NvrTrialError("video");
  }
  return { codec: body[5] === 1 ? "h265" : "h264", sequence: body.readUInt16LE(6), timestamp: body.readBigUInt64LE(14), bytes };
}

/** The start request's audio channel for a single-camera view of this channel. */
export function nvrAudioChannel(channel: number): number {
  return channel;
}

/** Checked AAC from one 1301 frame, with its capture time on the camera's clock. */
export interface NvrAudioFrame {
  readonly bytes: Buffer;
  readonly timestamp: number;
}

/**
 * Return complete ADTS AAC from a 1301 frame for the owning single-camera session,
 * or null. The sixteen-byte media header is a length, 101, a codec byte (0 for
 * AAC), a sequence number and a 64-bit millisecond capture time, as PPCS audio.
 * Anything that is not complete ADTS is refused.
 */
export function nvrAudio(frame: NvrApplicationFrame, channel: number): NvrAudioFrame | null {
  const body = frame.payload;
  if (frame.command !== 1301 || ![channel, 255, 101].includes(frame.channel) || body.length < 23 || body[5] !== 0) return null;
  const bytes = decodePpcsAac(body);
  if (!bytes) return null;
  const timestamp = Number(body.readBigUInt64LE(8));
  return Number.isSafeInteger(timestamp) ? { bytes, timestamp } : null;
}

/** Fresh discovery must bind the selected serial, channel and exact camera type. */
export function nvrMatchCamera(response: Record<string, unknown>, serial: string, channel: number, deviceType = 301): void {
  const payload = nvrRecord(response.payload) ? response.payload : null;
  if (!payload || !Array.isArray(payload.dev_list) || payload.dev_list.length > 256) throw new NvrTrialError("identity_field_missing");
  let fields = false;
  const matches = payload.dev_list.filter(row => {
    if (!nvrRecord(row) || typeof row.sn !== "string" || !Number.isInteger(row.ch)) return false;
    fields = true;
    return row.sn === serial || row.ch === channel;
  });
  if (matches.length !== 1) throw new NvrTrialError(fields ? "identity_unmatched" : "identity_field_missing");
  const row = matches[0]!;
  if (!nvrRecord(row) || row.sn !== serial || row.ch !== channel || !Number.isInteger(deviceType)
    || (row.dev_type ?? row.type) !== deviceType
    || row.dev_type !== undefined && row.type !== undefined && row.dev_type !== row.type) {
    throw new NvrTrialError("identity_unmatched");
  }
}

/** Reject local-only or non-unicast endpoints supplied by signalling. */
export function nvrNetworkHost(host: string): boolean {
  let value = host.toLowerCase().replace(/^\[|\]$/g, "");
  if (isIP(value) === 4) {
    const parts = value.split(".").map(Number), first = parts[0]!, second = parts[1]!;
    return first !== 0 && first !== 127 && first < 224 && !(first === 169 && second === 254);
  }
  if (isIP(value) === 6) {
    value = new URL(`http://[${value}]/`).hostname.slice(1, -1);
    return value !== "::" && value !== "::1" && !value.startsWith("ff") && !/^fe[89ab]/.test(value)
      && !value.includes(".") && !value.startsWith("::ffff:");
  }
  return /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(value)
    && !value.endsWith(".localhost") && !value.endsWith(".local");
}

/**
 * Validate a single data-channel offer and return its actual ICE mid.
 * Rejections identify only fixed shape categories, never received SDP. A track
 * category does not qualify that offer for another transport or relax parsing.
 */
export function nvrOffer(value: unknown): { sdp: string; mid: string } {
  if (typeof value !== "string" || value.trimStart().startsWith("{")) throw new NvrTrialError("offer_compact");
  const lines = value.split(/\r?\n/), media = lines.filter(line => line.startsWith("m="));
  const fingerprints = lines.filter(line => line.startsWith("a=fingerprint:"));
  const mids = lines.filter(line => line.startsWith("a=mid:"));
  if (Buffer.byteLength(value) > 65536) throw new NvrTrialError("negotiation", "offer_size");
  if (media.some(line => /^m=(audio|video) /.test(line))) throw new NvrTrialError("negotiation", "offer_media_tracks");
  if (media.length !== 1) throw new NvrTrialError("negotiation", "offer_media_count");
  if (!/^m=application \d+ UDP\/DTLS\/SCTP webrtc-datachannel(?: \d+)?$/.test(media[0]!)) throw new NvrTrialError("negotiation", "offer_media");
  if (fingerprints.length !== 1 || !/^a=fingerprint:sha-256 (?:[0-9A-Fa-f]{2}:){31}[0-9A-Fa-f]{2}$/.test(fingerprints[0]!)) throw new NvrTrialError("negotiation", "offer_fingerprint");
  if (mids.length !== 1 || !/^a=mid:[A-Za-z0-9_-]{1,32}$/.test(mids[0]!)) throw new NvrTrialError("negotiation", "offer_mid");
  if (!lines.some(line => /^a=ice-ufrag:[A-Za-z0-9+/]{4,256}$/.test(line))
    || !lines.some(line => /^a=ice-pwd:[A-Za-z0-9+/]{22,256}$/.test(line))) throw new NvrTrialError("negotiation", "offer_ice");
  if (!lines.some(line => /^a=setup:(actpass|passive)$/.test(line))) throw new NvrTrialError("negotiation", "offer_setup");
  if (!lines.some(line => /^a=sctp-port:5000$/.test(line))) throw new NvrTrialError("negotiation", "offer_sctp");
  if (!lines.some(line => /^a=max-message-size:\d+$/.test(line) && Number(line.slice(19)) >= 1028 && Number(line.slice(19)) <= 4 * 1024 * 1024)) throw new NvrTrialError("negotiation", "offer_message_size");
  const candidates = lines.filter(line => line.startsWith("a=candidate:"));
  if (candidates.length > 64) throw new NvrTrialError("negotiation", "candidate_limit");
  for (const key of ["ice-ufrag", "ice-pwd", "setup", "sctp-port", "max-message-size"]) {
    if (lines.filter(line => line.startsWith(`a=${key}:`)).length !== 1) throw new NvrTrialError("negotiation", "offer_duplicate");
  }
  for (const line of candidates) nvrCandidate(line);
  return { sdp: value, mid: mids[0]!.slice(6) };
}

/**
 * Validate destinations before passing a candidate to the ICE library.
 * Non-host candidates may conceal paired related metadata, as in RFC 8829
 * section 7.3 and RFC 8839 section 5.1. Those fields are never destinations.
 */
export function nvrCandidate(value: unknown): string {
  if (typeof value !== "string" || Buffer.byteLength(value) > 8192 || /[\r\n]/.test(value)) throw new NvrTrialError("negotiation", "candidate_shape");
  const text = value.replace(/^a=/, ""), parts = text.trim().split(/\s+/);
  if (parts.length < 8 || parts.length % 2 !== 0 || !/^candidate:[A-Za-z0-9+/._-]+$/.test(parts[0] ?? "")
    || parts[6] !== "typ") throw new NvrTrialError("negotiation", "candidate_shape");
  if (parts[1] !== "1") throw new NvrTrialError("negotiation", "candidate_component");
  if (parts[2]?.toLowerCase() !== "udp") throw new NvrTrialError("negotiation", "candidate_transport");
  if (!/^\d+$/.test(parts[3] ?? "") || Number(parts[3]) > 0xffffffff) throw new NvrTrialError("negotiation", "candidate_priority");
  if (!nvrNetworkHost(parts[4] ?? "")) throw new NvrTrialError("negotiation", "candidate_host");
  if (!/^\d+$/.test(parts[5] ?? "") || Number(parts[5]) < 1 || Number(parts[5]) > 65535) throw new NvrTrialError("negotiation", "candidate_port");
  if (!["host", "srflx", "relay", "prflx"].includes(parts[7] ?? "")) throw new NvrTrialError("negotiation", "candidate_type");
  let relatedAddress: string | undefined, relatedPort: string | undefined;
  for (let i = 8; i < parts.length; i += 2) {
    if (parts[i] === "raddr") {
      if (relatedAddress !== undefined) throw new NvrTrialError("negotiation", "candidate_related_address");
      relatedAddress = parts[i + 1]!;
    }
    if (parts[i] === "rport") {
      if (relatedPort !== undefined) throw new NvrTrialError("negotiation", "candidate_related_port");
      relatedPort = parts[i + 1]!;
    }
  }
  const concealed = parts[7] !== "host" && (relatedAddress === "0.0.0.0" || relatedAddress === "::")
    && (relatedPort === "0" || relatedPort === "9");
  if (!concealed) {
    if (relatedPort !== undefined && (!/^\d+$/.test(relatedPort) || Number(relatedPort) < 1 || Number(relatedPort) > 65535)) {
      throw new NvrTrialError("negotiation", "candidate_related_port");
    }
    if (relatedAddress !== undefined && !nvrNetworkHost(relatedAddress)) {
      throw new NvrTrialError("negotiation", "candidate_related_address");
    }
  }
  return text;
}
