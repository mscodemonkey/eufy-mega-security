/**
 * Encodes one source-derived attached FamiLock status query and validates its
 * correlated reply. The provider owns identity and lifetime, and PPCS supplies
 * authenticated plaintext. This boundary neither actuates locks nor logs secrets.
 */
import { ppcsQueryEvidenceSummary, type PpcsQueryEvidence } from "../stream/ppcs-query-trace.js";
import { createRecordedCipheriv as createCipheriv } from "../diagnostics/raw-crypto.js";
import { createRecordedDecipheriv as createDecipheriv } from "../diagnostics/raw-crypto.js";

/** Closed diagnostic failure categories safe to expose without private context. */
export type T85V0StatusStage = "admission" | "busy" | "cancelled" | "timeout" | "session" | "malformed" | "rejected";

const ADMISSION_REASONS = [
  "api_authentication_required", "feature_disabled", "device_unavailable", "unsupported_model", "channel_unavailable",
  "owner_binding_unavailable", "owner_account_required", "station_route_unavailable",
  "identity_unavailable", "connection_key_unavailable", "ambiguous_inventory",
  "inventory_changed", "operation_unavailable", "query_counter_exhausted",
  "timezone_unavailable", "firmware_unsupported",
  "authenticated_reading_unavailable", "member_number_missing", "member_number_unusable", "lock_key_unavailable", "current_state_unknown",
] as const;

/** Finite, value-free explanations of an existing read-only admission check. */
export type T85V0AdmissionReason = typeof ADMISSION_REASONS[number];

/** Fixed operation boundaries distinguish a connection timeout from an unanswered status query. */
export type T85V0StatusBoundary = "inventory" | "connection_key" | "connect" | "protection" | "reply" | "confirmation" | "command";

/**
 * Describes one failed status read until its caller finishes reporting it.
 * The provider owns connection cleanup. Only fixed categories and allowlisted
 * reasons cross the reporting boundary, without identifiers or protocol payloads.
 */
export class T85V0StatusError extends Error {

  /** Available only for admission errors with an allowlisted explanation. */
  readonly reason?: T85V0AdmissionReason;

  /**
   * @param boundary The last active read step, distinct from the failure category.
   * @param query Fixed progress copied from the owned query at failure.
   * @param detail Closed standalone-lock facts that stay useful when no reading arrives.
   */
  constructor(readonly stage: T85V0StatusStage, reason?: T85V0AdmissionReason,
    readonly boundary?: T85V0StatusBoundary, readonly query?: PpcsQueryEvidence,
    readonly detail?: LockStatusFailureDetail) {
    super(stage);
    this.name = "T85V0StatusError";
    if (stage === "admission" && reason !== undefined && ADMISSION_REASONS.includes(reason)) this.reason = reason;
  }
}

/** Vendor membership of the signed-in account on one lock, never inferred from the owner's identity. */
export type LockAccountRole = "owner" | "admin" | "guest" | "unknown";

/** Protection the lock actually accepted for this connection, recorded because later work depends on it. */
export type LockStatusProtection = "clear" | "level1" | "level2";

/**
 * What a lock said when asked for a session key. "none" means no answer at all,
 * "no_cipher" an answer naming no key, and "unusable" any other shape.
 */
export type LockKeyReply = "none" | "refused" | "no_cipher" | "unusable";

/** Accept only the closed protection names before one reaches a response or log. */
export function isLockStatusProtection(value: unknown): value is LockStatusProtection {
  return value === "clear" || value === "level1" || value === "level2";
}

/** Accept only the closed key-reply names before one reaches a response or log. */
export function isLockKeyReply(value: unknown): value is LockKeyReply {
  return value === "none" || value === "refused" || value === "no_cipher" || value === "unusable";
}

/** Value-free context attached to a failed standalone read. */
export interface LockStatusFailureDetail {
  readonly accountRole?: LockAccountRole;
  readonly protection?: LockStatusProtection;
  readonly keyReply?: LockKeyReply;

  /** Signed result returned by the lock for the read itself. Zero never appears here. */
  readonly deviceCode?: number;

  /** Count of nonzero bytes after that result, showing whether it carried more, never their content. */
  readonly resultExtraBytes?: number;

  /** Present only for a lock or unlock trial. True means the bolt may have moved. */
  readonly commandSent?: boolean;
}

/** Accept only the closed role names before one reaches a response or log. */
export function isLockAccountRole(value: unknown): value is LockAccountRole {
  return value === "owner" || value === "admin" || value === "guest" || value === "unknown";
}

/** Keep the existing failure prefix and append only fixed read progress for support. */
export function t85v0StatusFailureSummary(failure: T85V0StatusError): string {
  const boundary = ["inventory", "connection_key", "connect", "protection", "reply", "confirmation", "command"].includes(failure.boundary ?? "")
    ? ` boundary=${failure.boundary}` : "";
  return `stage=${failure.stage}${failure.reason ? ` reason=${failure.reason}` : ""}${boundary}${detailSummary(failure.detail)}${ppcsQueryEvidenceSummary(failure.query)}`;
}

/** Format only closed names and one bounded integer. */
function detailSummary(detail: LockStatusFailureDetail | undefined): string {
  if (!detail) return "";
  return `${isLockAccountRole(detail.accountRole) ? ` account_role=${detail.accountRole}` : ""}`
    + `${isLockStatusProtection(detail.protection) ? ` protection=${detail.protection}` : ""}`
    + `${isLockKeyReply(detail.keyReply) ? ` key_reply=${detail.keyReply}` : ""}`
    + `${Number.isInteger(detail.deviceCode) && Math.abs(detail.deviceCode!) <= 0x7fffffff ? ` device_code=${detail.deviceCode}` : ""}`
    + `${Number.isInteger(detail.resultExtraBytes) && detail.resultExtraBytes! >= 0 ? ` result_extra_bytes=${Math.min(detail.resultExtraBytes!, 65_535)}` : ""}`
    + `${typeof detail.commandSent === "boolean" ? ` command_sent=${detail.commandSent}` : ""}`;
}

/** Private, provider-validated child and account binding for this one query. */
export interface T85V0StatusIdentity {
  readonly serial: string;
  readonly accountId: string;
  readonly channel: number;
}

/** Source-derived readings require comparison with the existing physical state. */
export interface T85V0StatusSummary {
  readonly reportedState: "locked" | "unlocked" | "unknown";
  readonly batteryPercent: number | null;
  readonly physicalConfirmationRequired: true;

  /** Reported only for standalone locks, whose access rules are still being established. */
  readonly accountRole?: LockAccountRole;
  readonly protection?: LockStatusProtection;
  readonly keyReply?: LockKeyReply;

  /** Present only when this answer itself arrived under the connection's session key. Only such a reading can confirm a command. */
  readonly authenticated?: true;

  /** The lock whose session delivered an authenticated answer. */
  readonly serial?: string;

  /**
   * Whole seconds that date an authenticated answer, taken from the unique query
   * time that the lock repeated. Absent when the answer carries no time, because
   * the time it arrived would not show when the lock was asked.
   */
  readonly reportedAt?: number;
}

/** Reject identities outside the native ASCII derivation before any connection. */
export function validT85V0StatusIdentity(identity: T85V0StatusIdentity): boolean {
  return /^[A-Za-z0-9]{16}$/.test(identity.serial) && /^[\x21-\x7e]{12,255}$/.test(identity.accountId)
    && Number.isInteger(identity.channel) && identity.channel >= 0 && identity.channel <= 254;
}

/**
 * Build only opcode 34, with a caller-owned unique key time and sequence.
 *
 * The FamiLock app adds a zero A3 field. Working standalone clients send only
 * the time and account fields, so those callers omit it.
 */
export function buildT85V0StatusQuery(identity: T85V0StatusIdentity, keyTime: number, sequence: number, unixTime: number,
  includeA3 = true): Buffer {
  if (!validT85V0StatusIdentity(identity) || !uint32(keyTime) || !uint32(sequence) || !uint32(unixTime)) throw new T85V0StatusError("admission");
  return sealLockFrame(identity, { opcode: 34, apiCommand: 6012, fields: includeA3 ? [Buffer.from([0])] : [] }, keyTime, sequence, unixTime);
}

/**
 * Seal one framed request. The time and account fields always come first, and
 * the caller owns the opcode, its paired API command and any later fields.
 */
export function sealLockFrame(identity: T85V0StatusIdentity, request: { readonly opcode: number; readonly apiCommand: number; readonly fields: readonly Buffer[] },
  keyTime: number, sequence: number, unixTime: number): Buffer {
  const timestamp = Buffer.alloc(4); timestamp.writeUInt32LE(unixTime);
  const owner = Buffer.from(identity.accountId, "ascii");
  const tlv = Buffer.concat([timestamp, owner, ...request.fields].flatMap((field, index) => [Buffer.from([0xa1 + index, field.length]), field]));
  const aligned = Buffer.alloc(Math.ceil(tlv.length / 16) * 16); tlv.copy(aligned);
  const key = statusKey(identity, keyTime);
  let encrypted: Buffer;
  try {
    const cipher = createCipheriv("aes-128-cbc", key, Buffer.from(identity.serial, "ascii"));
    encrypted = Buffer.concat([cipher.update(aligned), cipher.final()]);
  } finally { key.fill(0); aligned.fill(0); tlv.fill(0); owner.fill(0); }
  const frame = Buffer.alloc(encrypted.length + 10);
  frame.set([0xff, 9]); frame.writeUInt16LE(frame.length, 2); frame.set([3, 0, 2], 4);
  frame.writeUInt16BE(0x4000 | request.opcode, 7); encrypted.copy(frame, 9); frame[frame.length - 1] = checksum(frame.subarray(0, -1));
  const result = Buffer.from(JSON.stringify({ account_id: identity.accountId, cmd: 1940, mChannel: identity.channel, mValue3: 0,
    payload: { apiCommand: request.apiCommand, lock_payload: frame.toString("hex"), seq_num: sequence, time: keyTime } }));
  encrypted.fill(0); frame.fill(0);
  return result;
}

/**
 * Ignore unrelated replies. Matching malformed replies fail closed. Trust comes
 * from the caller's authenticated GCM session and channel, never CBC/checksum.
 */
export function decodeT85V0StatusReply(bytes: Buffer, identity: T85V0StatusIdentity, keyTime: number, sequence: number): T85V0StatusSummary | null {
  if (!validT85V0StatusIdentity(identity) || !uint32(keyTime) || !uint32(sequence)) throw new T85V0StatusError("admission");
  if (bytes.length > 16_384) throw new T85V0StatusError("malformed");
  let outer: Record<string, unknown> | null;
  try { outer = record(JSON.parse(bytes.toString("utf8"))); } catch { return null; }
  const payload = record(outer?.payload);
  if (outer?.cmd !== 1940 || !payload || replyTime(payload.time) !== keyTime || payload.seq_num !== sequence) return null;
  if (payload.apiCommand !== 6012 || (payload.dev_sn !== undefined && payload.dev_sn !== identity.serial)
    || typeof payload.lock_payload !== "string" || payload.lock_payload.length > 8192
    || !/^(?:[a-fA-F0-9]{2})+$/.test(payload.lock_payload)) throw new T85V0StatusError("malformed");
  return decodeLockStatusFrame(payload.lock_payload, identity, keyTime);
}

/** Decode one already correlated opcode-34 answer. Any other opcode or a damaged frame fails closed. */
export function decodeLockStatusFrame(hex: string, identity: T85V0StatusIdentity, keyTime: number): T85V0StatusSummary {
  const plain = openLockFrame(hex, identity, keyTime, 34);
  try {
    if (plain[0] !== 0) throw new T85V0StatusError("rejected", undefined, undefined, undefined, { deviceCode: plain.readInt8(0) });
    const fields = new Map<number, Buffer>();
    let offset = 1;
    while (offset < plain.length && plain[offset] !== 0) {
      const tag = plain[offset]!, length = plain[offset + 1];
      if (tag < 0xa1 || !length || offset + length + 2 > plain.length || fields.has(tag)) throw new T85V0StatusError("malformed");
      fields.set(tag, plain.subarray(offset + 2, offset + 2 + length)); offset += length + 2;
    }
    if (plain.length - offset > 15 || plain.subarray(offset).some(byte => byte !== 0)
      || fields.get(0xa1)?.length !== 1 || fields.get(0xa2)?.length !== 1 || fields.get(0xa1)![0]! > 100) throw new T85V0StatusError("malformed");
    const state = fields.get(0xa2)![0]!;
    return { reportedState: state === 4 ? "locked" : state === 3 ? "unlocked" : "unknown",
      batteryPercent: fields.get(0xa1)![0]!, physicalConfirmationRequired: true };
  } finally { plain.fill(0); }
}

/** Open one correlated answer to the given opcode. The caller owns and clears the nonempty plaintext. */
export function openLockFrame(hex: string, identity: T85V0StatusIdentity, keyTime: number, opcode: number): Buffer {
  const frame = Buffer.from(hex, "hex");
  if (frame.length < 26 || frame.length > 4096 || frame.readUInt16LE(2) !== frame.length
    || frame[0] !== 0xff || frame[1] !== 9 || frame[4] !== 3 || frame[5] !== 0 || frame[6] !== 2
    || frame.readUInt16BE(7) !== (0x4800 | opcode) || (frame.length - 10) % 16 !== 0
    || checksum(frame.subarray(0, -1)) !== frame[frame.length - 1]) throw new T85V0StatusError("malformed");
  const key = statusKey(identity, keyTime);
  let plain: Buffer;
  try {
    const decipher = createDecipheriv("aes-128-cbc", key, Buffer.from(identity.serial, "ascii"));
    plain = Buffer.concat([decipher.update(frame.subarray(9, -1)), decipher.final()]);
  } catch { throw new T85V0StatusError("malformed"); }
  finally { key.fill(0); frame.fill(0); }
  if (!plain.length) throw new T85V0StatusError("malformed");
  return plain;
}

function statusKey(identity: T85V0StatusIdentity, time: number): Buffer {
  const suffix = Buffer.alloc(4); suffix.writeUInt32BE(time);
  return Buffer.concat([Buffer.from(identity.accountId.slice(-12), "ascii"), suffix]);
}

function checksum(bytes: Buffer): number { return bytes.reduce((value, byte) => value ^ byte, 0); }
function uint32(value: unknown): value is number { return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 0xffffffff; }
/** Read the key time a reply repeats, as a number or eight hexadecimal digits. */
export function replyTime(value: unknown): number | null { return uint32(value) ? value : typeof value === "string" && /^[a-fA-F0-9]{8}$/.test(value) ? Number.parseInt(value, 16) : null; }
function record(value: unknown): Record<string, unknown> | null { return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null; }
