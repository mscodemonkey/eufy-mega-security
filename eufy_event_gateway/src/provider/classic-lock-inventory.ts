/**
 * Projects opted-in T8520, C210 and C220 inventory into observations, and marks
 * the locks that this account may operate. The provider owns refresh timing,
 * publication and every command. This module owns no network or actuator.
 */
import type { MegaDevice } from "../mega/types.js";
import type { SmartLockState } from "../domain/types.js";
import {
  AUTHENTICATED_LOCK_FORMATS, framedLockFirmwareSupported, lockAccountMayOperate, standaloneLockFormat, type StandaloneLockFormat,
} from "./standalone-lock-status.js";

/** Eufy's cloud can take about two minutes to repeat a change that EMS has already read from the lock. */
const DIRECT_READING_HOLD_MILLISECONDS = 180_000;

const MODEL_TYPES: ReadonlyMap<string, number> = new Map([
  ["T8520", 51], ["T8520J11", 51], ["T8520S", 51], ["T8502", 180], ["T8506", 184],
]);

function integer(value: unknown): number | null {
  if (typeof value === "string" && /^(0|[1-9][0-9]{0,9})$/.test(value)) value = Number(value);
  return typeof value === "number" && Number.isSafeInteger(value) ? value : null;
}

/**
 * Admit exact model/type pairs on their direct route without opening a
 * connection. Unknown or duplicate state stays unknown. The observation time
 * records this inventory receipt, not a fresh physical query of the bolt.
 */
export function classicLockInventory(rows: readonly MegaDevice[], enabled: boolean, receivedAt: number): SmartLockState[] {
  if (!enabled || !Number.isSafeInteger(receivedAt) || receivedAt < 0 || receivedAt > 8_640_000_000_000_000) return [];
  const identities = new Map<string, number>();
  for (const row of rows) {
    if (row && typeof row === "object" && !Array.isArray(row)) identities.set(row.device_sn, (identities.get(row.device_sn) ?? 0) + 1);
  }
  const result: SmartLockState[] = [];
  for (const row of rows) {
    if (!row || typeof row !== "object" || Array.isArray(row)) continue;
    const expectedType = MODEL_TYPES.get(row.device_model ?? "");
    if (expectedType === undefined || row.device_type !== expectedType || row.category !== "eufy_security"
      || typeof row.device_sn !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(row.device_sn)
      || identities.get(row.device_sn) !== 1
      || (row.parent_sn && row.parent_sn !== row.device_sn) || (row.station_sn && row.station_sn !== row.device_sn)) continue;
    const selected = new Map<number, number | null>();
    const seen = new Set<number>();
    for (const parameter of Array.isArray(row.params) && row.params.length <= 4096 ? row.params : []) {
      if (!parameter || typeof parameter !== "object") continue;
      const id = integer(parameter.param_type);
      if (id === null || ![6000, 6001, 1101].includes(id)) continue;
      selected.set(id, seen.has(id) ? null : integer(parameter.param_value));
      seen.add(id);
    }
    const state = selected.get(6000);
    const battery = selected.has(6001) || row.device_model === "T8502" ? selected.get(6001) : selected.get(1101);
    const name = typeof row.device_name === "string" && row.device_name.trim() ? row.device_name.trim().slice(0, 100) : row.device_model!;
    result.push({ serial: row.device_sn, name, model: row.device_model as "T8520" | "T8520J11" | "T8520S" | "T8506" | "T8502",
      state: state === 4 ? "locked" : state === 3 ? "unlocked" : "unknown", available: true,
      batteryPercent: typeof battery === "number" && battery >= 0 && battery <= 100 ? battery : null,
      stateObservedAt: new Date(receivedAt).toISOString(), readOnly: true, observationSource: "cloud_inventory" });
  }
  return result;
}

/** Report whether the signed-in account may send this exact lock a command. Every command checks this again. */
export function standaloneLockControllable(row: MegaDevice, authenticated: (userId: string) => boolean,
  formats: ReadonlySet<StandaloneLockFormat> = AUTHENTICATED_LOCK_FORMATS): boolean {
  const format = standaloneLockFormat({ serial: row.device_sn, model: row.device_model ?? "", deviceType: row.device_type ?? null });
  if (!format || !formats.has(format) || format === "framed" && !framedLockFirmwareSupported(row.main_sw_version ?? null)) return false;
  return lockAccountMayOperate({ memberType: row.member?.member_type ?? null, memberUserId: row.member?.member_user_id ?? null,
    adminUserId: row.member?.admin_user_id ?? null }, authenticated);
}

/**
 * What EMS last learned from the lock itself, with the local time when it did.
 * "unknown" means that a command was sent but its result could not be read.
 */
export interface DirectLockReading {
  readonly state: "locked" | "unlocked" | "unknown";
  readonly batteryPercent: number | null;
  readonly readAt: number;
}

/**
 * Choose between a recent direct reading and the cloud value.
 *
 * Eufy stamps the lock state in whole seconds. A stamp after the reading is a
 * later change, such as auto-lock, so the cloud wins at once. An older or missing
 * stamp is a value that has not caught up, so the reading stands for a short
 * time. That limit also corrects a wrong clock. Null means use the cloud value.
 *
 * After an uncertain command the lock stays unknown under the same limit, even if
 * the old cloud value looks plausible. A stamp from the same second then proves
 * nothing, so only a strictly later one ends it.
 */
export function heldLockReading(cloud: SmartLockState, row: MegaDevice | undefined, reading: DirectLockReading | undefined, now: number): SmartLockState | null {
  if (!reading || now < reading.readAt || now - reading.readAt >= DIRECT_READING_HOLD_MILLISECONDS) return null;
  const uncertain = reading.state === "unknown";
  if (!uncertain && cloud.state === reading.state) return null;
  const stamps = (row?.params ?? []).filter(parameter => integer(parameter?.param_type) === 6000)
    .map(parameter => integer((parameter as { readonly update_time?: unknown }).update_time));
  if (stamps.length === 1 && stamps[0] !== null && (stamps[0]! + (uncertain ? 0 : 1)) * 1_000 > reading.readAt) return null;
  return withDirectReading(cloud, reading);
}

/** Replace only the facts that a direct reading supplies. An unknown state makes the lock unavailable and keeps its other facts. */
export function withDirectReading(lock: SmartLockState, reading: DirectLockReading): SmartLockState {
  if (reading.state === "unknown") return { ...lock, state: "unknown", available: false };
  return { ...lock, state: reading.state, available: true, batteryPercent: reading.batteryPercent ?? lock.batteryPercent,
    stateObservedAt: new Date(reading.readAt).toISOString() };
}
