/**
 * Selects qualified directional controllers for the provider's movement path.
 * The registry is immutable. The provider owns admission and each session owns
 * controller lifetime, while legacy C37 movement and preset paths stay separate.
 */
import type { MegaInventoryDevice } from "./inventory-normalization.js";
import type { PpcsStreamRoute } from "./eufy-provider.js";
import type { PanTiltController, PpcsControlTransport } from "../stream/pan-tilt-controller.js";
import { T8410, T8419HomeBase } from "../stream/t8410-pan-tilt.js";
import { T8417 } from "../stream/t8417-pan-tilt.js";
import { T8419 } from "../stream/t8419-pan-tilt.js";

/** Constructor and admission policy used before a provider opens or borrows a session. */
export interface PanTiltDevice {
  readonly requiresOwnerAccount: boolean;
  supports(device: MegaInventoryDevice, route: PpcsStreamRoute | null): boolean;
  new(transport: PpcsControlTransport, channel: number): PanTiltController;
}

const PAN_TILT_DEVICES: readonly PanTiltDevice[] = [T8410, T8417, T8419, T8419HomeBase];

/** Return an exact route match, or null to preserve the provider's legacy path. */
export function panTiltDevice(device: MegaInventoryDevice, route: PpcsStreamRoute | null): PanTiltDevice | null {
  return PAN_TILT_DEVICES.find(Device => Device.supports(device, route)) ?? null;
}
