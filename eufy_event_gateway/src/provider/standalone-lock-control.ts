/**
 * Encodes one lock or unlock command for a standalone Wi-Fi lock and interprets
 * the lock's answers. The provider owns identity, admission and the before and
 * after readings. PPCS owns transport and sends each command once.
 *
 * The two formats use opposite values. A classic T8520 (command 1961) locks with
 * 1 under a fresh AES key sealed for that lock's public key. A framed T8502
 * (command 1940, opcode 35) locks with 0 in its encrypted lock frame. Each value
 * therefore exists only in its own builder. Nothing here is logged or kept.
 */
import { createCipheriv, createECDH, createHmac, randomBytes } from "node:crypto";
import { STANDALONE_LOCK_CHANNEL, type StandaloneLockFormat } from "./standalone-lock-status.js";
import {
  openLockFrame, replyTime, sealLockFrame, validT85V0StatusIdentity, type LockAccountRole, type T85V0StatusSummary,
} from "./t85v0-status.js";

/** The only two actions this trial can express. */
export type LockCommand = "lock" | "unlock";

const CLASSIC_ACTUATE = 1961;
const CLASSIC_STATUS = 1955;
const SEQUENCE_MARK = 1916;
const FRAMED_TRANSFER = 1940;
const FRAMED_ACTUATE = { opcode: 35, apiCommand: 6018 } as const;

/** Private membership and key facts for one command, taken from fresh inventory. */
export interface LockCommandIdentity {
  readonly format: StandaloneLockFormat;
  readonly serial: string;
  readonly accountId: string;
  readonly shortUserId: string;
  readonly userName: string;

  /** Classic only: uncompressed P-256 point as 128 hexadecimal digits, without its 04 prefix. */
  readonly publicKey: string;

  /** Framed only: unique seconds that select this command's key and mark the answer to it. */
  readonly keyTime: number;
}

/** What the lock said about one dispatched command, before the independent reading. */
export interface LockCommandAnswer {

  /** Zero means accepted. Null means the lock gave no result. */
  readonly resultCode: number | null;

  /** True only when the lock itself reported reaching the requested state. */
  readonly reported: boolean;
}

/**
 * Outcome of one command. "already" means nothing was sent. Only "confirmed" means
 * that an authenticated reading dated after the command showed the requested
 * state and the lock had not refused.
 */
export interface LockCommandResult {
  readonly command: LockCommand;
  readonly outcome: "already" | "confirmed" | "refused" | "unconfirmed";
  readonly before: T85V0StatusSummary["reportedState"];
  readonly after: T85V0StatusSummary["reportedState"];
  readonly batteryPercent: number | null;
  readonly resultCode: number | null;
  readonly accountRole?: LockAccountRole;

  /** Present only for "already" and "confirmed". */
  readonly confirmation?: LockConfirmation;
}

/** The state each command must reach, shared by admission and confirmation. */
export function lockCommandTarget(command: LockCommand): "locked" | "unlocked" {
  return command === "lock" ? "locked" : "unlocked";
}

/**
 * One reading offered as proof, from the lock itself or from Eufy's cloud. The
 * time must date the lock's own report. The time EMS received or fetched it is
 * not a substitute, because an old state can arrive late.
 */
export interface LockStateEvidence {
  readonly serial: string | null;
  readonly state: T85V0StatusSummary["reportedState"];
  readonly available: boolean;
  readonly authenticated: boolean;

  /** Whole Unix seconds, or null when the reading does not say. */
  readonly reportedAt: number | null;
}

/** Public proof returned with a successful action, so Home Assistant can check it again. */
export interface LockConfirmation {
  readonly serial: string;
  readonly state: "locked" | "unlocked";
  readonly authenticated: true;
  readonly reportedAt: number;

  /** Seconds when the command left, or when the action was requested if the lock was already there. */
  readonly requestedAt: number;
}

/** Turn a direct reading into evidence. No reading at all is unavailable evidence. */
export function lockReadingEvidence(reading: T85V0StatusSummary | null): LockStateEvidence {
  return { serial: reading?.serial ?? null, state: reading?.reportedState ?? "unknown", available: reading !== null,
    authenticated: reading?.authenticated === true, reportedAt: reading?.reportedAt ?? null };
}

/**
 * Accept evidence only from this lock, authenticated and dated strictly after the
 * request, but not after its receipt. Times are whole seconds, so the same second
 * as the request cannot show which came first.
 */
export function lockEvidenceIsFresh(evidence: LockStateEvidence, serial: string, requestedAt: number, receivedAt: number): boolean {
  return evidence.serial === serial && evidence.available === true && evidence.authenticated === true
    && uint32(requestedAt) && evidence.reportedAt !== null && uint32(evidence.reportedAt) && evidence.reportedAt > requestedAt
    && uint32(receivedAt) && evidence.reportedAt <= receivedAt;
}

/** Return proof that this lock reached the state after the request, or null for anything less. */
export function confirmLockState(evidence: LockStateEvidence, serial: string, state: "locked" | "unlocked", requestedAt: number,
  receivedAt: number): LockConfirmation | null {
  return lockEvidenceIsFresh(evidence, serial, requestedAt, receivedAt) && evidence.state === state
    ? { serial, state, authenticated: true, reportedAt: evidence.reportedAt!, requestedAt } : null;
}

/**
 * Judge one sent command. A refusal always wins, because auto-lock or a person
 * can bring the lock to the requested state afterwards. Without a refusal, only
 * proof of the requested state confirms the command.
 */
export function lockCommandOutcome(answer: LockCommandAnswer, confirmation: LockConfirmation | null): "confirmed" | "refused" | "unconfirmed" {
  if (answer.resultCode !== null && answer.resultCode < 0) return "refused";
  return (answer.resultCode === null || answer.resultCode === 0) && confirmation ? "confirmed" : "unconfirmed";
}

/** Accept only a complete identity for its own format. A classic public key must be a point on the curve. */
export function validLockCommandIdentity(identity: LockCommandIdentity): boolean {
  if (!validT85V0StatusIdentity({ serial: identity.serial, accountId: identity.accountId, channel: STANDALONE_LOCK_CHANNEL })
    || !/^[a-fA-F0-9]{4}$/.test(identity.shortUserId) || !identity.userName || Buffer.byteLength(identity.userName) > 255) return false;
  if (identity.format === "framed") return /^T8502/i.test(identity.serial) && uint32(identity.keyTime);
  if (identity.format !== "classic" || !/^T8520/i.test(identity.serial) || !/^[a-fA-F0-9]{128}$/.test(identity.publicKey)) return false;
  try {
    const probe = createECDH("prime256v1"); probe.generateKeys();
    probe.computeSecret(Buffer.from(`04${identity.publicKey}`, "hex"));
    return true;
  } catch { return false; }
}

/** Build one command. A classic lock gets new key material every time. */
export function buildLockCommand(identity: LockCommandIdentity, command: LockCommand, sequence: number): Buffer {
  if (!validLockCommandIdentity(identity) || command !== "lock" && command !== "unlock"
    || !uint32(sequence)) throw new Error("Lock command is unavailable");
  return identity.format === "framed" ? framedCommand(identity, command, sequence) : classicCommand(identity, command, sequence);
}

/** Opcode 35 locks with 0 and unlocks with 1, then names the member who acted. */
function framedCommand(identity: LockCommandIdentity, command: LockCommand, sequence: number): Buffer {
  const fields = [Buffer.from([command === "lock" ? 0 : 1]), Buffer.from(identity.userName), Buffer.from(identity.shortUserId, "hex")];
  return sealLockFrame({ serial: identity.serial, accountId: identity.accountId, channel: STANDALONE_LOCK_CHANNEL },
    { ...FRAMED_ACTUATE, fields }, identity.keyTime, sequence, Math.floor(Date.now() / 1000));
}

/** Command 1961 locks with 1 and unlocks with 0. */
function classicCommand(identity: LockCommandIdentity, command: LockCommand, sequence: number): Buffer {

  // Eufy seals the key's uppercase hexadecimal spelling, not its raw bytes.
  const key = randomBytes(16), spelling = Buffer.from(key.toString("hex").toUpperCase(), "ascii");
  const iv = Buffer.alloc(16); iv.write(identity.serial, "ascii");
  const inner = Buffer.from(JSON.stringify({ shortUserId: identity.shortUserId, slOperation: command === "lock" ? 1 : 0,
    userId: identity.accountId, userName: identity.userName, seq_num: sequence }));
  try {
    const cipher = createCipheriv("aes-128-cbc", key, iv);
    const payload = Buffer.concat([cipher.update(inner), cipher.final()]).toString("base64");
    const value = JSON.stringify({ key: sealForLock(spelling, identity.publicKey).toString("hex"), account_id: identity.accountId,
      cmd: CLASSIC_ACTUATE, mChannel: 0, mValue3: 0, payload });

    // Match the escaped base64 padding in the request accepted by this lock family.
    return Buffer.from(value.replaceAll("=", "\\u003d"));
  } finally { key.fill(0); spelling.fill(0); inner.fill(0); }
}

/** Seal bytes for one P-256 key as point, IV, ciphertext and HMAC. */
function sealForLock(plaintext: Buffer, publicKey: string): Buffer {
  const ephemeral = createECDH("prime256v1"); ephemeral.generateKeys();
  const shared = ephemeral.computeSecret(Buffer.from(`04${publicKey}`, "hex"));
  const mac = (...parts: Buffer[]): Buffer => createHmac("sha256", shared).update(Buffer.concat(parts)).digest();
  const label = Buffer.from("ECIES"), first = mac(label), second = mac(first);
  const derived = Buffer.concat([mac(first, label), mac(second, label)]);
  try {
    const iv = randomBytes(16), cipher = createCipheriv("aes-128-cbc", derived.subarray(0, 16), iv);
    const sealed = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    const tag = createHmac("sha256", derived.subarray(16, 48)).update(iv).update(sealed).digest();
    return Buffer.concat([ephemeral.getPublicKey(undefined, "compressed"), iv, sealed, tag]);
  } finally { shared.fill(0); derived.fill(0); }
}

/** One relevant notification, or null for anything that does not answer this command. */
export type LockCommandNotice =
  | { readonly kind: "result"; readonly code: number }
  | { readonly kind: "sequence"; readonly next: number };

/**
 * Read a notification while one command is active. For a classic lock, a
 * successful report of the other state may belong to an earlier action, so it is
 * not an answer. A framed lock repeats the key time, which ties its answer to the
 * command, but zero there means accepted and does not state where the bolt is.
 */
export function decodeLockCommandNotice(record: Record<string, unknown>, command: LockCommand, identity: LockCommandIdentity): LockCommandNotice | null {
  let payload: unknown = record.payload;
  if (typeof payload === "string") { try { payload = JSON.parse(payload); } catch { return null; } }
  if (payload === null || typeof payload !== "object" || Array.isArray(payload)) return null;
  const { code, slState, seq_num: mark } = payload as Record<string, unknown>;
  if (record.cmd === SEQUENCE_MARK) {
    if (identity.format === "framed" && (payload as Record<string, unknown>).lock_cmd !== FRAMED_ACTUATE.opcode) return null;
    return typeof mark === "number" && Number.isInteger(mark) && mark >= 0 && mark < 0xffffffff ? { kind: "sequence", next: mark + 1 } : null;
  }
  if (identity.format === "framed") return record.cmd === FRAMED_TRANSFER ? framedResult(payload as Record<string, unknown>, identity) : null;
  if (record.cmd !== CLASSIC_STATUS || typeof code !== "number" || !Number.isInteger(code)) return null;
  if (code !== 0) return { kind: "result", code };
  return `${slState}` === (command === "lock" ? "4" : "3") ? { kind: "result", code } : null;
}

/** Read the signed result of this exact command. Anything that cannot be tied to it is ignored. */
function framedResult(payload: Record<string, unknown>, identity: LockCommandIdentity): LockCommandNotice | null {
  const { time, dev_sn: serial, lock_payload: frame } = payload;
  if (replyTime(time) !== identity.keyTime || serial !== undefined && serial !== identity.serial
    || typeof frame !== "string" || frame.length > 8192 || !/^(?:[a-fA-F0-9]{2})+$/.test(frame)) return null;
  try {
    const plain = openLockFrame(frame, { serial: identity.serial, accountId: identity.accountId, channel: STANDALONE_LOCK_CHANNEL },
      identity.keyTime, FRAMED_ACTUATE.opcode);
    try { return { kind: "result", code: plain.readInt8(0) }; } finally { plain.fill(0); }
  } catch { return null; }
}

function uint32(value: number): boolean { return Number.isInteger(value) && value >= 0 && value <= 0xffffffff; }
