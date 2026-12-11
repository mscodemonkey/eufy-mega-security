/**
 * Defines standalone T8417 movement for the provider's opt-in controller registry.
 * The owning PPCS session supplies transport and retires this controller. This
 * module owns receipt interpretation, never sockets or physical position state.
 */
import type { MegaInventoryDevice } from "../provider/inventory-normalization.js";
import type { PpcsStreamRoute } from "../provider/eufy-provider.js";
import { PanTiltController, type PpcsControlTransport, type PanTiltDirection } from "./pan-tilt-controller.js";

/**
 * Sends one directional step and accepts only the observed standalone E30 receipt.
 * The session owns this controller's lifetime and closes it on retirement. A
 * successful receipt acknowledges the command, without confirming position.
 */
export class T8417 extends PanTiltController {

  /** Camera access through the authenticated shared account is sufficient. */
  static readonly requiresOwnerAccount = false;
  constructor(transport: PpcsControlTransport, channel: number) { super("T8417", transport, channel); }

  /** Restrict registry admission to the camera's own direct channel-zero peer. */
  static supports(device: MegaInventoryDevice, route: PpcsStreamRoute | null): boolean {
    return device.model === "T8417" && device.deviceType === 105 && device.category === "eufy_security"
      && device.channel === 0 && !!device.adminUserId && route?.homeBaseAttached === false
      && route.peer.serial === device.serial && route.peer.model === "T8417"
      && route.peer.deviceType === 105 && route.peer.adminUserId === device.adminUserId;
  }

  protected commandValue(direction: PanTiltDirection): string {
    return JSON.stringify({
      commandType: 6030,
      data: {
        cmd_type: 1,
        rotate_type: { left: 1, right: 2, up: 3, down: 4 }[direction],
        zoom: 1,
        ivalue: -1,
        transaction: `${Date.now()}`,
      },
    });
  }

  protected movementResult(header: Buffer, payload: Buffer, type: number): number | null {
    if (!this.#isMovementReceipt(header, payload, type)) return null;

    // The 32-byte zero tail is not a position report; only the correlated result scalar is used.
    return payload.readInt32LE(0);
  }

  /**
   * XZYH: uint16LE command at 4; channel/protection/result/reserved at 12/13/14/15.
   * Standalone T8417 echoes protection 1 on CONTROL type 0 with result flag 1 and reserved byte 0,
   * carrying a clear int32LE scalar followed by 32 zero bytes (36 bytes total).
   */
  #isMovementReceipt(header: Buffer, payload: Buffer, type: number): boolean {
    if (header.length !== 16 || payload.length !== 36) return false;
    const movementCommand = header.readUInt16LE(4) === 1700 && header[12] === this.channel;
    const receiptHeader = type === 0 && header[13] === 1 && header[14] === 1 && header[15] === 0;
    return movementCommand && receiptHeader && payload.subarray(4).every(value => value === 0);
  }
}
