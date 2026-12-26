/**
 * Encodes one lock or unlock command for the classic T8520 (command 1961) and
 * interprets the lock's answers. The provider owns identity, admission and the
 * before and after readings. PPCS owns transport and sends each command once.
 *
 * Each command carries a fresh AES key, sealed for the public key that Eufy
 * publishes for that lock. Nothing here is logged or kept after sending. The
 * T8502 uses the opposite lock and unlock values, so it must never use this module.
 */
import { createCipheriv, createECDH, createHmac, randomBytes } from "node:crypto";
import type { LockAccountRole, T85V0StatusSummary } from "./t85v0-status.js";

/** The only two actions this trial can express. */
export type LockCommand = "lock" | "unlock";

const CLASSIC_ACTUATE = 1961;
const CLASSIC_STATUS = 1955;
const SEQUENCE_MARK = 1916;

/** Private membership and key facts for one command, taken from fresh inventory. */
export interface ClassicLockCommandIdentity {
  readonly serial: string;
  readonly accountId: string;
  readonly shortUserId: string;
  readonly userName: string;

  /** Uncompressed P-256 point as 128 hexadecimal digits, without its 04 prefix. */
  readonly publicKey: string;
}

/** What the lock said about one dispatched command, before the independent reading. */
export interface LockCommandAnswer {

  /** Zero means accepted. Null means the lock gave no result. */
  readonly resultCode: number | null;

  /** True only when the lock itself reported reaching the requested state. */
  readonly reported: boolean;
}

/**
 * Outcome of one trial. "already" means nothing was sent. Only "confirmed" means
 * a separate reading afterwards showed the requested state.
 */
export interface LockCommandResult {
  readonly command: LockCommand;
  readonly outcome: "already" | "confirmed" | "refused" | "unconfirmed";
  readonly before: T85V0StatusSummary["reportedState"];
  readonly after: T85V0StatusSummary["reportedState"];
  readonly resultCode: number | null;
  readonly accountRole?: LockAccountRole;
}

/** The state each command must reach, shared by admission and confirmation. */
export function lockCommandTarget(command: LockCommand): "locked" | "unlocked" {
  return command === "lock" ? "locked" : "unlocked";
}

/** Accept only a complete identity whose public key is a point on the curve. */
export function validClassicLockCommandIdentity(identity: ClassicLockCommandIdentity): boolean {
  if (!/^T8520[A-Z0-9][A-Z0-9]{10}$/i.test(identity.serial) || !/^[\x21-\x7e]{12,255}$/.test(identity.accountId)
    || !/^[a-fA-F0-9]{4}$/.test(identity.shortUserId) || !identity.userName || identity.userName.length > 128
    || !/^[a-fA-F0-9]{128}$/.test(identity.publicKey)) return false;
  try {
    const probe = createECDH("prime256v1"); probe.generateKeys();
    probe.computeSecret(Buffer.from(`04${identity.publicKey}`, "hex"));
    return true;
  } catch { return false; }
}

/** Build one command. Calling this again always uses new key material. */
export function buildClassicLockCommand(identity: ClassicLockCommandIdentity, command: LockCommand, sequence: number): Buffer {
  if (!validClassicLockCommandIdentity(identity) || command !== "lock" && command !== "unlock"
    || !Number.isInteger(sequence) || sequence < 0 || sequence > 0xffffffff) throw new Error("Lock command is unavailable");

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
export type ClassicLockCommandNotice =
  | { readonly kind: "result"; readonly code: number }
  | { readonly kind: "sequence"; readonly next: number };

/**
 * Read a notification while one command is active. A successful report of the
 * other state may belong to an earlier action, so it is not an answer.
 */
export function decodeClassicLockCommandNotice(record: Record<string, unknown>, command: LockCommand): ClassicLockCommandNotice | null {
  let payload: unknown = record.payload;
  if (typeof payload === "string") { try { payload = JSON.parse(payload); } catch { return null; } }
  if (payload === null || typeof payload !== "object" || Array.isArray(payload)) return null;
  const { code, slState, seq_num: mark } = payload as Record<string, unknown>;
  if (record.cmd === SEQUENCE_MARK) {
    return typeof mark === "number" && Number.isInteger(mark) && mark >= 0 && mark < 0xffffffff ? { kind: "sequence", next: mark + 1 } : null;
  }
  if (record.cmd !== CLASSIC_STATUS || typeof code !== "number" || !Number.isInteger(code)) return null;
  if (code !== 0) return { kind: "result", code };
  return `${slState}` === (command === "lock" ? "4" : "3") ? { kind: "result", code } : null;
}
