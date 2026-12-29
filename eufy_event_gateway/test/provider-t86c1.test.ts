/**
 * Pins the T86C1 / type 298 identity reported behind a HomeBase 3.
 * Rows and pushes are fixtures. No vendor connection or stream is opened.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { isSupportedCameraType } from "../src/provider/device-capabilities-core.js";
import { safePushLogSummary } from "../src/provider/eufy-provider.js";

const device = { model: "T86C1", deviceType: 298, category: "eufy_security" };

test("T86C1 is admitted only as the exact model and type", () => {
  assert.equal(isSupportedCameraType(device), true);
  for (const patch of [{ model: "T86C2" }, { deviceType: 299 }, { deviceType: null }, { category: "other" }]) {
    assert.equal(isSupportedCameraType({ ...device, ...patch }), false);
  }
});

test("T86C1 person and pet alerts reach the detection path", () => {
  for (const [eventType, kind] of [[3102, "person"], [3106, "pet"]] as const) {
    const line = safePushLogSummary({
      eventType, messageType: 18, notificationStyle: 3, pictureUrl: "https://example.invalid/p", alarmType: null,
    }, device, true, true);
    assert.match(line, /model=T86C1 .*camera_accepted=true/);
    assert.match(line, new RegExp(`handling=${kind} `));
  }
});
