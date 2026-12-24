/**
 * Covers the configuration boundary from environment strings to typed values.
 *
 * These tests protect defaults, numeric validation, path normalization, and
 * the rule that a non-loopback HTTP listener requires a strong API token.
 */
import assert from "node:assert/strict";
import test from "node:test";

import { loadConfig } from "../src/config.js";

for (const value of [" a b ", "\ta b\t", "\u00a0a b\u2003", "   ", "a b", "synthetic"]) {
  test(`preserves the opaque password string ${JSON.stringify(value)}`, () => {
    const config = loadConfig({
      EUFY_PASSWORD: value,
      EUFY_USERNAME: "  user  ",
      EUFY_VERIFY_CODE: " 123456 ",
      EUFY_GATEWAY_API_TOKEN: "x".repeat(32),
    });
    assert.equal(config.eufy.password, value);
    assert.equal(config.eufy.username, "user");
    assert.equal(config.eufy.verifyCode, "123456");
  });
}

test("missing and empty passwords remain unconfigured", () => {
  assert.equal(loadConfig({}).eufy.password, null);
  assert.equal(loadConfig({ EUFY_PASSWORD: "" }).eufy.password, null);
});

test("allows a token-free gateway only on loopback", () => {
  assert.equal(loadConfig({ EUFY_GATEWAY_PROVIDER: "simulated" }).host, "127.0.0.1");
  assert.throws(
    () => loadConfig({ EUFY_GATEWAY_PROVIDER: "simulated", EUFY_GATEWAY_HOST: "0.0.0.0" }),
    /API_TOKEN is required/,
  );
});

test("allows LAN binding when an API token is configured", () => {
  const config = loadConfig({
    EUFY_GATEWAY_PROVIDER: "simulated",
    EUFY_GATEWAY_HOST: "0.0.0.0",
    EUFY_GATEWAY_API_TOKEN: "a-long-random-token-with-32-chars!",
  });
  assert.equal(config.apiToken, "a-long-random-token-with-32-chars!");
});

test("rejects weak API tokens", () => {
  assert.throws(
    () => loadConfig({ EUFY_GATEWAY_PROVIDER: "simulated", EUFY_GATEWAY_API_TOKEN: "too-short" }),
    /at least 32 characters/,
  );
});

test("passes through a temporary Eufy email verification code", () => {
  const config = loadConfig({
    EUFY_GATEWAY_PROVIDER: "simulated",
    EUFY_VERIFY_CODE: " 123456 ",
  });
  assert.equal(config.eufy.verifyCode, "123456");
});

test("private image capture defaults off and accepts only explicit booleans with a token", () => {
  assert.equal(loadConfig({}).captureFailedEventImages, false);
  for (const value of ["true", " TRUE "]) {
    assert.throws(() => loadConfig({ EUFY_GATEWAY_CAPTURE_FAILED_EVENT_IMAGES: value }), /requires EUFY_GATEWAY_API_TOKEN/);
    assert.equal(loadConfig({ EUFY_GATEWAY_CAPTURE_FAILED_EVENT_IMAGES: value, EUFY_GATEWAY_API_TOKEN: "x".repeat(32) }).captureFailedEventImages, true);
  }
  for (const value of ["", "false", " FALSE "]) assert.equal(loadConfig({ EUFY_GATEWAY_CAPTURE_FAILED_EVENT_IMAGES: value }).captureFailedEventImages, false);
  for (const value of ["1", "yes", "invalid"]) assert.throws(() => loadConfig({ EUFY_GATEWAY_CAPTURE_FAILED_EVENT_IMAGES: value }), /must be true or false/);
});

test("the independent read-only NVR observer requires explicit consent and a gateway token", () => {
  assert.equal(loadConfig({}).experimentalNvrModeObserver, false);
  assert.throws(() => loadConfig({ EUFY_GATEWAY_EXPERIMENTAL_NVR_MODE_OBSERVER: "true" }), /requires EUFY_GATEWAY_API_TOKEN/);
  const value = loadConfig({ EUFY_GATEWAY_EXPERIMENTAL_NVR_MODE_OBSERVER: "true", EUFY_GATEWAY_API_TOKEN: "x".repeat(32) });
  assert.equal(value.experimentalNvrModeObserver, true);
  assert.equal(value.experimentalNvrLive, false);
  assert.equal(value.experimentalNvrControls, false);
  for (const input of ["yes", "1", "invalid"]) assert.throws(() => loadConfig({ EUFY_GATEWAY_EXPERIMENTAL_NVR_MODE_OBSERVER: input }));
});

test("fixed H.265 viewer resolution defaults off and accepts only explicit booleans", () => {
  assert.equal(loadConfig({}).experimentalFixedH265Resolution, false);
  for (const value of ["true", " TRUE "]) {
    assert.equal(loadConfig({ EUFY_GATEWAY_EXPERIMENTAL_FIXED_H265_RESOLUTION: value }).experimentalFixedH265Resolution, true);
  }
  for (const value of ["", "false", " FALSE "]) {
    assert.equal(loadConfig({ EUFY_GATEWAY_EXPERIMENTAL_FIXED_H265_RESOLUTION: value }).experimentalFixedH265Resolution, false);
  }
  for (const value of ["1", "yes", "invalid"]) {
    assert.throws(() => loadConfig({ EUFY_GATEWAY_EXPERIMENTAL_FIXED_H265_RESOLUTION: value }), /must be true or false/);
  }
});

test("low-CPU H.265 conversion defaults off and accepts only explicit booleans", () => {
  assert.equal(loadConfig({}).experimentalLowCpuH265Conversion, false);
  for (const value of ["true", " TRUE "]) {
    assert.equal(loadConfig({ EUFY_GATEWAY_EXPERIMENTAL_LOW_CPU_H265_CONVERSION: value }).experimentalLowCpuH265Conversion, true);
  }
  for (const value of ["", "false", " FALSE "]) {
    assert.equal(loadConfig({ EUFY_GATEWAY_EXPERIMENTAL_LOW_CPU_H265_CONVERSION: value }).experimentalLowCpuH265Conversion, false);
  }
  for (const value of ["1", "yes", "invalid"]) {
    assert.throws(() => loadConfig({ EUFY_GATEWAY_EXPERIMENTAL_LOW_CPU_H265_CONVERSION: value }), /must be true or false/);
  }
});

test("general camera trials default off and require explicit authenticated opt-in", () => {
  assert.equal(loadConfig({}).experimentalGeneralRtc, false);
  assert.throws(() => loadConfig({ EUFY_GATEWAY_EXPERIMENTAL_GENERAL_RTC: "true" }), /API_TOKEN/);
  assert.equal(loadConfig({ EUFY_GATEWAY_EXPERIMENTAL_GENERAL_RTC: "true", EUFY_GATEWAY_API_TOKEN: "x".repeat(32) }).experimentalGeneralRtc, true);
  for (const value of ["1", "yes", "invalid"]) assert.throws(() => loadConfig({ EUFY_GATEWAY_EXPERIMENTAL_GENERAL_RTC: value }), /must be true or false/);
});

test("standalone doorbell trials default off and require explicit authenticated opt-in", () => {
  assert.equal(loadConfig({}).experimentalDoorbellRtc, false);
  assert.throws(() => loadConfig({ EUFY_GATEWAY_EXPERIMENTAL_DOORBELL_RTC: "true" }), /API_TOKEN/);
  assert.equal(loadConfig({ EUFY_GATEWAY_EXPERIMENTAL_DOORBELL_RTC: "true", EUFY_GATEWAY_API_TOKEN: "x".repeat(32) }).experimentalDoorbellRtc, true);
  assert.throws(() => loadConfig({ EUFY_GATEWAY_EXPERIMENTAL_DOORBELL_RTC: "yes" }), /must be true or false/);
});

test("cloud recording trial is default-off and requires a token with strict flag parsing", () => {
  assert.equal(loadConfig({}).experimentalCloudRecordings, false);
  assert.throws(() => loadConfig({ EUFY_GATEWAY_EXPERIMENTAL_CLOUD_RECORDINGS: "true" }), /API_TOKEN/);
  assert.throws(() => loadConfig({ EUFY_GATEWAY_EXPERIMENTAL_CLOUD_RECORDINGS: "maybe" }), /must be true or false/);
  assert.equal(loadConfig({ EUFY_GATEWAY_EXPERIMENTAL_CLOUD_RECORDINGS: "true", EUFY_GATEWAY_API_TOKEN: "x".repeat(32) }).experimentalCloudRecordings, true);
});


test("NVR camera-power trials need a separate default-off authenticated option",()=>{
  assert.equal(loadConfig({}).experimentalNvrControls,false);
  assert.throws(()=>loadConfig({EUFY_GATEWAY_EXPERIMENTAL_NVR_CONTROLS:"true"}),/API_TOKEN/);
  assert.equal(loadConfig({EUFY_GATEWAY_EXPERIMENTAL_NVR_CONTROLS:"true",EUFY_GATEWAY_API_TOKEN:"x".repeat(32)}).experimentalNvrControls,true);
});

test("HomeBase event picture recovery is a separate authenticated opt-in", () => {
  assert.equal(loadConfig({}).experimentalHomeBaseEventImages, false);
  assert.throws(() => loadConfig({ EUFY_GATEWAY_EXPERIMENTAL_HOMEBASE_EVENT_IMAGES: "true" }), /API_TOKEN/);
  assert.equal(loadConfig({ EUFY_GATEWAY_API_TOKEN: "x".repeat(32), EUFY_GATEWAY_EXPERIMENTAL_HOMEBASE_EVENT_IMAGES: "true" }).experimentalHomeBaseEventImages, true);
  assert.throws(() => loadConfig({ EUFY_GATEWAY_EXPERIMENTAL_HOMEBASE_EVENT_IMAGES: "yes" }), /true or false/);
});

test("standalone E50 event pictures are a separate authenticated opt-in", () => {
  const enabled = { EUFY_GATEWAY_EXPERIMENTAL_E50_EVENT_PICTURES: "true" };
  assert.equal(loadConfig({}).experimentalE50EventPictures, false);
  assert.throws(() => loadConfig(enabled), /API_TOKEN/);
  assert.equal(loadConfig({ ...enabled, EUFY_GATEWAY_API_TOKEN: "x".repeat(32) }).experimentalE50EventPictures, true);
  assert.throws(() => loadConfig({ EUFY_GATEWAY_EXPERIMENTAL_E50_EVENT_PICTURES: "yes" }), /true or false/);
});

test("S340 smoothing is an explicit default-off authenticated playback option", () => {
  assert.equal(loadConfig({}).experimentalS340SmoothLive, false);
  assert.throws(() => loadConfig({ EUFY_GATEWAY_EXPERIMENTAL_S340_SMOOTH_LIVE: "true" }), /requires EUFY_GATEWAY_API_TOKEN/);
  assert.equal(loadConfig({ EUFY_GATEWAY_EXPERIMENTAL_S340_SMOOTH_LIVE: "true", EUFY_GATEWAY_API_TOKEN: "x".repeat(32) }).experimentalS340SmoothLive, true);
  assert.throws(() => loadConfig({ EUFY_GATEWAY_EXPERIMENTAL_S340_SMOOTH_LIVE: "yes" }), /must be true or false/);
});


test("HomeBase name recovery is a separate authenticated opt-in", () => {
  assert.equal(loadConfig({}).experimentalHomeBaseEventNames, false);
  assert.throws(() => loadConfig({ EUFY_GATEWAY_EXPERIMENTAL_HOMEBASE_EVENT_NAMES: "true" }), /API_TOKEN/);
  assert.equal(loadConfig({ EUFY_GATEWAY_API_TOKEN: "x".repeat(32), EUFY_GATEWAY_EXPERIMENTAL_HOMEBASE_EVENT_NAMES: "true" }).experimentalHomeBaseEventNames, true);
  assert.throws(() => loadConfig({ EUFY_GATEWAY_EXPERIMENTAL_HOMEBASE_EVENT_NAMES: "maybe" }), /HOMEBASE_EVENT_NAMES/);
});


test("the separate T8420 live trial defaults off and requires explicit authenticated opt-in", () => {
  assert.equal(loadConfig({}).experimentalT8420Live, false);
  assert.throws(() => loadConfig({ EUFY_GATEWAY_EXPERIMENTAL_T8420_LIVE: "true" }), /requires EUFY_GATEWAY_API_TOKEN/);
  const value = loadConfig({ EUFY_GATEWAY_EXPERIMENTAL_T8420_LIVE: "true", EUFY_GATEWAY_API_TOKEN: "x".repeat(32) });
  assert.equal(value.experimentalT8420Live, true);
  assert.equal(value.experimentalNvrLive, false);
  assert.equal(value.experimentalModelControls, false);
  assert.throws(() => loadConfig({ EUFY_GATEWAY_EXPERIMENTAL_T8420_LIVE: "yes" }), /must be true or false/);
});


test("HB2 startup recovery is a separate authenticated default-off opt-in", () => {
  assert.equal(loadConfig({}).experimentalHb2StartupRecovery, false);
  assert.throws(() => loadConfig({ EUFY_GATEWAY_EXPERIMENTAL_HB2_STARTUP_RECOVERY: "true" }), /requires EUFY_GATEWAY_API_TOKEN/);
  assert.equal(loadConfig({ EUFY_GATEWAY_EXPERIMENTAL_HB2_STARTUP_RECOVERY: "true", EUFY_GATEWAY_API_TOKEN: "x".repeat(32) }).experimentalHb2StartupRecovery, true);
  assert.throws(() => loadConfig({ EUFY_GATEWAY_EXPERIMENTAL_HB2_STARTUP_RECOVERY: "yes" }), /must be true or false/);
});

test("HomeBase 2 talkback is separate from the C31 opt-in and requires authentication", () => {
  assert.equal(loadConfig({}).experimentalHb2LiveTalkback, false);
  assert.throws(() => loadConfig({ EUFY_GATEWAY_EXPERIMENTAL_HB2_LIVE_TALKBACK: "true" }), /requires EUFY_GATEWAY_API_TOKEN/);
  const value = loadConfig({ EUFY_GATEWAY_EXPERIMENTAL_HB2_LIVE_TALKBACK: "true", EUFY_GATEWAY_API_TOKEN: "x".repeat(32) });
  assert.equal(value.experimentalHb2LiveTalkback, true);
  assert.equal(value.experimentalC31LiveTalkback, false);
});

test("T8171 startup recovery is off by default and requires a protected gateway", () => {
  assert.equal(loadConfig({}).experimentalT8171StartupRecovery, false);
  assert.throws(() => loadConfig({ EUFY_GATEWAY_EXPERIMENTAL_T8171_STARTUP_RECOVERY: "true" }), /requires EUFY_GATEWAY_API_TOKEN/);
  assert.equal(loadConfig({ EUFY_GATEWAY_EXPERIMENTAL_T8171_STARTUP_RECOVERY: "true",
    EUFY_GATEWAY_API_TOKEN: "x".repeat(32) }).experimentalT8171StartupRecovery, true);
});


test("T8210 HomeBase 3 startup recovery requires opt-in and API authentication", () => {
  assert.equal(loadConfig({}).experimentalT8210Hb3StartupRecovery, false);
  const option = { EUFY_GATEWAY_EXPERIMENTAL_T8210_HB3_STARTUP_RECOVERY: "true" };
  assert.throws(() => loadConfig(option), /requires EUFY_GATEWAY_API_TOKEN/);
  assert.equal(loadConfig({ ...option, EUFY_GATEWAY_API_TOKEN: "x".repeat(32) }).experimentalT8210Hb3StartupRecovery, true);
});
