/**
 * Encodes one read-only status query for standalone Wi-Fi locks and validates
 * its answer. The T8520 takes a plain JSON query (command 1955). The T8502 takes
 * the same encrypted opcode-34 frame as the FamiLock. The provider owns identity
 * and lifetime, and PPCS owns transport.
 *
 * This module can express only those two reads. It deliberately contains no
 * lock, unlock or settings command. Lock and unlock use opposite values in the
 * two formats, so control must never be added here by reusing one for the other.
 */
import {
  buildT85V0StatusQuery, decodeLockStatusFrame, replyTime, T85V0StatusError, validT85V0StatusIdentity,
  type LockAccountRole, type T85V0StatusSummary,
} from "./t85v0-status.js";

/** Inner command answered by a classic T8520 with its bolt state and battery. */
const CLASSIC_STATUS = 1955;

/** Inner command that carries an encrypted lock frame. */
const FRAMED_TRANSFER = 1940;

/** Notification in which a framed lock states the sequence number it currently holds. */
const SEQUENCE_MARK = 1916;

/** Eufy addresses a lock that is its own station on channel zero, whatever inventory reports. */
export const STANDALONE_LOCK_CHANNEL = 0;

/** Wire format selected from exact model, type and hardware variant. */
export type StandaloneLockFormat = "classic" | "framed";

/** Inventory facts needed to choose a format, kept separate from account identity. */
export interface StandaloneLockModel {
  readonly serial: string;
  readonly model: string;
  readonly deviceType: number | null;
}

/** One provider-admitted query. Identities never leave the PPCS connection. */
export interface StandaloneLockQuery {
  readonly format: StandaloneLockFormat;
  readonly serial: string;
  readonly accountId: string;

  /** Eufy's own stored zone for this lock. Classic locks receive it with the query. */
  readonly timezone: string | null;

  /** Seconds used for both the framed key time and its first sequence number. */
  readonly keyTime: number;
}

/**
 * Select a format only for an exact standalone model.
 *
 * Eufy reports several locks as T8520 type 51. A seventh serial character of 8
 * or 9 marks the later T8510P and T8520P hardware, which uses the framed format
 * and is not admitted by this test.
 */
export function standaloneLockFormat(device: StandaloneLockModel): StandaloneLockFormat | null {
  if (["T8520", "T8520J11", "T8520S"].includes(device.model) && device.deviceType === 51) {
    return ["8", "9"].includes(device.serial[6] ?? "") ? null : "classic";
  }
  return device.model === "T8502" && device.deviceType === 180 ? "framed" : null;
}

/**
 * Refuse framed firmware from 2.2.0.0, where a different key derivation is
 * reported. Asking with the older key would look like an unreachable lock.
 * An absent version is allowed because a wrong key can only lose the answer.
 */
export function framedLockFirmwareSupported(firmware: string | null): boolean {
  const match = /^(\d{1,5})\.(\d{1,5})(?:\.|$)/.exec(firmware ?? "");
  return !match || Number(match[1]) < 2 || Number(match[1]) === 2 && Number(match[2]) < 2;
}

/** Accept a bounded single-line zone value and never substitute the gateway's own zone. */
export function lockTimezone(value: unknown): string | null {
  return typeof value === "string" && /^[\x20-\x7e]{1,128}$/.test(value) && value.trim() ? value : null;
}

/**
 * Name the account's membership on a lock. Another member's row stays unknown,
 * because its type says nothing about the signed-in account.
 */
export function lockAccountRole(device: { readonly memberType?: number | null; readonly memberUserId?: string | null },
  authenticated: (userId: string) => boolean): LockAccountRole {
  if (!device.memberUserId || !authenticated(device.memberUserId)) return "unknown";
  return device.memberType === 2 ? "owner" : device.memberType === 1 ? "admin" : device.memberType === 0 ? "guest" : "unknown";
}

/**
 * Decide whether the signed-in account may operate a lock. This is the only
 * place that holds the rule. It must be the lock's owner by both its membership
 * and the owner identity that Eufy names. Admins, guests and others are refused.
 */
export function lockAccountMayOperate(device: { readonly memberType?: number | null; readonly memberUserId?: string | null;
  readonly adminUserId?: string | null }, authenticated: (userId: string) => boolean): boolean {
  return lockAccountRole(device, authenticated) === "owner" && Boolean(device.adminUserId) && authenticated(device.adminUserId!);
}

/**
 * Lock formats whose readings EMS can authenticate, so that a command can be
 * confirmed. It is empty: both tested locks decline the session key, and nothing
 * else in their answers proves who sent them. Control therefore stays off.
 *
 * Before adding a format, show on hardware that its command and status work
 * under the session key, and that a status answer belongs to its own request.
 */
export const AUTHENTICATED_LOCK_FORMATS: ReadonlySet<StandaloneLockFormat> = new Set();

/** Build the single read this query describes. The framed sequence may be corrected once by the lock. */
export function buildStandaloneLockStatusQuery(query: StandaloneLockQuery, sequence: number, unixTime: number): Buffer {
  if (!validT85V0StatusIdentity(identity(query))) throw new T85V0StatusError("admission");
  if (query.format === "framed") return buildT85V0StatusQuery(identity(query), query.keyTime, sequence, unixTime, false);
  const timezone = lockTimezone(query.timezone);
  if (!timezone) throw new T85V0StatusError("admission", "timezone_unavailable");
  return Buffer.from(JSON.stringify({ account_id: query.accountId, cmd: CLASSIC_STATUS,
    mChannel: STANDALONE_LOCK_CHANNEL, mValue3: 0, payload: { timezone } }));
}

/** A decoded notification, or null when it does not concern this query. */
export type StandaloneLockReply =
  | { readonly kind: "status"; readonly summary: T85V0StatusSummary }
  | { readonly kind: "sequence"; readonly next: number };

/**
 * Interpret one notification for the active query. Unrelated content returns
 * null so the caller keeps waiting. A matching but damaged answer fails closed.
 *
 * Classic answers carry no request identity. The caller must therefore accept
 * them only on the connection, and only while the query is active.
 */
export function decodeStandaloneLockReply(record: Record<string, unknown>, query: StandaloneLockQuery): StandaloneLockReply | null {
  const payload = objectValue(record.payload);
  if (!payload) return null;
  if (query.format === "classic") return record.cmd === CLASSIC_STATUS ? { kind: "status", summary: classicSummary(payload) } : null;
  if (record.cmd === SEQUENCE_MARK) {
    const mark = payload.seq_num;
    return typeof payload.lock_cmd === "number" && payload.lock_cmd > 0
      && typeof mark === "number" && Number.isInteger(mark) && mark >= 0 && mark < 0xffffffff
      ? { kind: "sequence", next: mark + 1 } : null;
  }

  // The lock also pushes opcode 0x4a when somebody uses it. Only an answer to
  // opcode 34 under this query's key time proves the read itself worked.
  if (record.cmd !== FRAMED_TRANSFER || replyTime(payload.time) !== query.keyTime
    || typeof payload.lock_payload !== "string" || payload.lock_payload.length > 8192
    || !/^(?:[a-fA-F0-9]{2})+$/.test(payload.lock_payload)
    || payload.lock_payload.slice(14, 18).toLowerCase() !== "4822") return null;
  if (payload.dev_sn !== undefined && payload.dev_sn !== query.serial) throw new T85V0StatusError("malformed");
  return { kind: "status", summary: decodeLockStatusFrame(payload.lock_payload, identity(query), query.keyTime) };
}

/** Eufy encodes the classic scalars as decimal text. A missing battery stays unknown. */
function classicSummary(payload: Record<string, unknown>): T85V0StatusSummary {
  const code = scalar(payload.code);
  if (code === null) throw new T85V0StatusError("malformed");
  if (code !== 0) throw new T85V0StatusError("rejected", undefined, undefined, undefined, { deviceCode: code });
  const state = scalar(payload.slState), battery = scalar(payload.slBattery);
  return { reportedState: state === 4 ? "locked" : state === 3 ? "unlocked" : "unknown",
    batteryPercent: battery !== null && battery >= 0 && battery <= 100 ? battery : null, physicalConfirmationRequired: true };
}

function identity(query: StandaloneLockQuery) {
  return { serial: query.serial, accountId: query.accountId, channel: STANDALONE_LOCK_CHANNEL };
}

function scalar(value: unknown): number | null {
  if (typeof value === "string" && /^-?\d{1,9}$/.test(value)) value = Number(value);
  return typeof value === "number" && Number.isInteger(value) && Math.abs(value) <= 0x7fffffff ? value : null;
}

/** Some Eufy firmware wraps the inner object in another JSON string. */
function objectValue(value: unknown): Record<string, unknown> | null {
  if (typeof value === "string" && value.length <= 16_384) {
    try { value = JSON.parse(value); } catch { return null; }
  }
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}
