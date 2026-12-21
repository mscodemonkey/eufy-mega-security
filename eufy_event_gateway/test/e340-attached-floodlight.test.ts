/**
 * Verify the E340 floodlight trial's exact child route and button payload.
 * Synthetic station context supplies all transport inputs. The device still
 * needs a physical test to confirm that it acts on a positive receipt.
 */
import assert from "node:assert/strict";
import test from "node:test";

import { modelControlTrialActions, modelControlTrialCommand, type ModelControlRoute } from "../src/provider/model-control-trials.js";
import { buildModelControlTrialPayload } from "../src/stream/first-party-ppcs.js";

const route: ModelControlRoute = { model: "T8425", deviceType: 47, peerModel: "T8030", peerDeviceType: 18,
  homeBaseAttached: true, selfPeer: false, channel: 3 };

test("E340 manual floodlight requires the exact HomeBase 3 child route", () => {
  assert.deepEqual(modelControlTrialActions(route), ["manualLight"]);
  for (const patch of [{ model: "T8425121" }, { model: "T8214" }, { deviceType: 87 }, { peerModel: "T9000" },
    { peerDeviceType: 27 }, { homeBaseAttached: false }, { selfPeer: true }, { channel: null }, { channel: 32 }]) {
    assert.equal(modelControlTrialActions({ ...route, ...patch }).includes("manualLight"), false);
  }
});

test("E340 manual light sends the observed on and off value on the reported channel", () => {
  const legacy = Buffer.alloc(16, 3);
  const negotiated = Buffer.alloc(32, 7);
  for (const enabled of [false, true]) {
    const request = { action: "manualLight" as const, enabled };
    const now = 1_800_000_000_000;
    const command = modelControlTrialCommand(request, route, "synthetic-account", now);
    assert.equal(command.command, 1700);
    assert.deepEqual(JSON.parse(String(command.value)),
      { commandType: 1400, data: { time: 0, type: 2, value: Number(enabled) } });
    assert.throws(() => buildModelControlTrialPayload(request, route, "synthetic-account", legacy, null, 1, now));
    const frame = buildModelControlTrialPayload(request, route, "synthetic-account", legacy, negotiated, 1, now);
    assert.equal(frame.command, 1700);
    assert.equal(frame.payload[6], 3);
  }
});
