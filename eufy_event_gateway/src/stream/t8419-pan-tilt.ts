/** Build standalone C210 movement commands for the PPCS controller registry. */
import type { MegaInventoryDevice } from "../provider/inventory-normalization.js";
import type { PpcsStreamRoute } from "../provider/eufy-provider.js";
import { PanTiltController, type PanTiltDirection, type PpcsControlTransport } from "./pan-tilt-controller.js";

/** One directional step on an owned standalone T8419 over a control-only session. */
export class T8419 extends PanTiltController {
  /** Shared accounts have no qualified movement permission for this route. */
  static readonly requiresOwnerAccount = true;

  constructor(transport: PpcsControlTransport, channel: number) {
    super("T8419", transport, channel);
  }

  /** Admit the exact C210 variant on its own channel-zero peer. */
  static supports(device: MegaInventoryDevice, route: PpcsStreamRoute | null): boolean {
    return device.model === "T8419" && device.deviceType === 10009 && device.category === "eufy_security"
      && device.channel === 0 && !!device.adminUserId
      && route?.homeBaseAttached === false && route.peer.serial === device.serial
      && route.peer.adminUserId === device.adminUserId;
  }

  protected commandValue(direction: PanTiltDirection): string {
    return JSON.stringify({
      commandType: 6030,
      data: { cmd_type: 1, rotate_type: { left: 1, right: 2, up: 3, down: 4 }[direction], zoom: 1 },
    });
  }

  protected movementResult(header: Buffer, payload: Buffer, type: number): number | null {
    return type === 0 ? this.transport.decodeResult(header, payload, 1700, this.channel) : null;
  }
}
