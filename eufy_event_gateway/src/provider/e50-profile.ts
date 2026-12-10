/**
 * Identifies the SoloCam E50 read-only integration from inventory metadata.
 *
 * The gateway consumes this profile for discovery and passive notifications.
 * The profile carries no transport admission or device state.
 */

import type { MegaPushEvent } from "../mega/push.js";

/** Match the exact SoloCam E50 identity observed in shared-account inventory. */
export function isE50(device: { readonly category: string | null; readonly model: string; readonly deviceType: number | null }): boolean {
  return device.category === "eufy_security" && device.model.toUpperCase() === "T8180" && device.deviceType === 315;
}

/** Match the E50 notification shape observed for a person alert. */
export function isE50PersonPush(event: Pick<MegaPushEvent, "messageType" | "eventType">): boolean {
  return event.messageType === 18 && event.eventType === 3102;
}
