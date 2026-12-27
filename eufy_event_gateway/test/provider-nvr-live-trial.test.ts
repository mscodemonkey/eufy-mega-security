/**
 * Verifies provider admission and awaited NVR lease retirement using synthetic
 * inventory. Mocked transports never contact Eufy or report hardware support. GatewayState
 * consumes the resulting capabilities while the provider owns lease cleanup.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MegaClient } from '../src/mega/client.js';
import { MegaPushReceiver } from '../src/mega/push.js';
import { observeLogEvents } from '../src/logging.js';
import { EufyProvider, nvrLiveAudioAdmitted } from '../src/provider/eufy-provider.js';
import type { ProviderEvents } from '../src/provider/provider.js';
import { NvrTrialError } from '../src/stream/nvr-protocol.js';
import { FirstPartyPpcsSession } from '../src/stream/first-party-ppcs.js';
import { NvrRtcSession } from '../src/stream/nvr-rtc-session.js';
import { GatewayState } from '../src/domain/gateway-state.js';

const additional = new Map<string, number>([['T8140', 14], ['T8140-Z', 14], ['T8113-V', 8], ['T8172', 89], ['T8215', 97], ['T8214', 94], ['T8210', 7], ['T8162', 26], ['T8170', 48], ['T81A0', 10005], ['T8425', 47]]);

for (const mode of [...additional.keys(), 'state-read', 'state-read-failure', 'state-read-reason', 'live-reason', 'completed-log', 'cancelled-log', 'valid', 'pending-sign', 'binding-change', 'valid-t9000', 'channel-zero', 'channel-last', 'equal-owner', 'close-failure', 'disabled', 'unauthenticated', 'wrong-camera', 'wrong-type', 'wrong-station', 'missing-channel', 'missing-owner', 'wrong-parent-type', 't9000-cross-type', 'suffix-parent', 'case-parent', 'child-owner-mismatch', 'channel-negative', 'channel-over', 'channel-fraction']) test(`NVR provider ${mode} admits only an explicit exact-model lease`, async context => {
  const logLines: string[] = [];
  const logEvents: string[] = [];
  const stopObserving = mode.endsWith('-log') ? observeLogEvents((_component, event) => logEvents.push(event)) : () => {};
  if (mode.endsWith('-reason') || mode.endsWith('-log')) {
    context.mock.method(process.stderr, 'write', (chunk: unknown) => { logLines.push(String(chunk)); return true; });
  }
  const directory = await mkdtemp(join(tmpdir(), 'nvr-provider-'));
  context.mock.method(globalThis, 'fetch', async () => { assert.fail('Network forbidden'); });
  context.mock.method(MegaClient.prototype, 'connect', async () => ({ state: 'authenticated' }));
  context.mock.getter(MegaClient.prototype, 'isAuthenticated', () => mode !== 'unauthenticated');
  const valid = ['live-reason', 'completed-log', 'cancelled-log', 'valid', 'pending-sign', 'binding-change', 'valid-t9000', 'channel-zero', 'channel-last', 'equal-owner', 'close-failure'].includes(mode) || additional.has(mode) || mode.startsWith('state-read');
  const parentModel = mode === 'wrong-station' ? 'T8030' : (['valid-t9000', 't9000-cross-type'].includes(mode) || additional.has(mode)) ? 'T9000' : mode === 'suffix-parent' ? 'T9000121' : mode === 'case-parent' ? 't9000' : 'T8N00';
  let parentType = (['valid-t9000', 'wrong-parent-type', 'suffix-parent', 'case-parent'].includes(mode) || additional.has(mode)) ? 27 : 300;
  const channels: Record<string, number | undefined> = { 'missing-channel': undefined, 'channel-zero': 0, 'channel-last': 254, 'channel-negative': -1, 'channel-over': 255, 'channel-fraction': 1.5 };
  const channel = Object.hasOwn(channels, mode) ? channels[mode] : 3;
  context.mock.method(MegaClient.prototype, 'inventory', async () => ({ devices: [
    { device_sn: 'synthetic-station', device_model: parentModel, device_type: parentType,
      category: 'eufy_security', p2p_did: 'TEST-12345678-TEST', p2p_conn: 'synthetic', member: mode === 'missing-owner' ? {} : { admin_user_id: 'synthetic-owner' } },
    { device_sn: 'synthetic-camera', device_model: additional.has(mode) ? mode : mode === 'wrong-camera' ? 'T8416' : 'T8E00', device_type: additional.get(mode) ?? (mode === 'wrong-type' ? 105 : 301),
      category: 'eufy_security', parent_sn: 'synthetic-station', device_channel: channel, member: mode === 'child-owner-mismatch' ? { admin_user_id: 'synthetic-other-owner' } : mode === 'equal-owner' ? { admin_user_id: 'synthetic-owner' } : {} },
  ] }));
  context.mock.method(MegaPushReceiver.prototype, 'start', async () => {});
  context.mock.method(MegaClient.prototype, 'dskKeys', async () => ({
    'synthetic-station': { key: 'synthetic', expiresAt: null },
  }));
  const legacyStart = context.mock.method(FirstPartyPpcsSession.prototype, 'start', async () => {});
  const refreshes: (() => void)[] = [];
  context.mock.method(globalThis, 'setInterval', (callback: () => void) => { refreshes.push(callback); return { unref() {} } as unknown as NodeJS.Timeout; });
  let finishSign!: () => void, enterSign!: () => void;
  const signEntered = new Promise<void>(resolve => { enterSign = resolve; });
  const signDone = new Promise<void>(resolve => { finishSign = resolve; });
  let contexts = 0, starts = 0, closes = 0, finishClose!: () => void;
  const closing = new Promise<void>(resolve => { finishClose = resolve; });
  context.mock.method(MegaClient.prototype, 'nvrSignallingContext', async () => { contexts++; if (mode === 'pending-sign') { enterSign(); await signDone; } if (mode === 'binding-change') { parentType = 27; refreshes.at(-1)!(); await new Promise<void>(resolve => setImmediate(resolve)); await new Promise<void>(resolve => setImmediate(resolve)); } return { host: 'security-smart-ie.eufylife.com', region: 'IE', authToken: 'synthetic', gtoken: 'synthetic', sign: 'synthetic' }; });
  let reads = 0, enterRead!: () => void, finishRead!: () => void;
  const reading = new Promise<void>(resolve => { enterRead = resolve; }), readDone = new Promise<void>(resolve => { finishRead = resolve; });
  context.mock.method(NvrRtcSession.prototype, 'readState', async () => { reads++; enterRead(); await readDone; if (mode === 'state-read-failure') throw Error('Synthetic private error'); if (mode === 'state-read-reason') throw new NvrTrialError('negotiation', 'offer_media'); return { configuredGuardMode: 2, effectiveGuardMode: 1, cameraPower: 'on', parameterCount: 3, queriedAt: new Date().toISOString() }; });
  context.mock.method(NvrRtcSession.prototype, 'start', async function(this: NvrRtcSession) {
    starts++;
    if (mode === 'live-reason') throw new NvrTrialError('negotiation', 'relay_fields');
    if (mode === 'completed-log' || mode === 'cancelled-log') {
      this.stats.video = mode === 'completed-log' ? 1 : 0;
      this.output.emit('error', new NvrTrialError('cancelled'));
    }
  });
  context.mock.method(NvrRtcSession.prototype, 'close', async () => { closes++; await closing; if (mode === 'close-failure') throw Error('Synthetic close failure'); });
  const state = new GatewayState();
  const events = new Proxy({ camera: (value: Parameters<ProviderEvents['camera']>[0]) => state.registerCamera(value) }, { get: (target, key) => Reflect.get(target, key) ?? (() => {}) }) as unknown as ProviderEvents;
  const provider = new EufyProvider({ username: 'fixture', password: 'redacted', country: 'AU', persistentDirectory: directory, maxStreamSeconds: 120, experimentalNvrLive: mode !== 'disabled' });
  try {
    await provider.start(events);
    const controller = new AbortController();
    if (!valid) {
      assert.throws(() => provider.reserveNvrLiveTrial('synthetic-camera', controller.signal)); assert.equal(contexts, 0); assert.equal(starts, 0); return;
    }
    if (mode.startsWith('state-read')) {
      let settled = false;
      const result = provider.readNvrStateTrial('synthetic-camera', controller.signal);
      void result.then(() => { settled = true; }, () => { settled = true; });
      await reading;
      await assert.rejects(provider.startStream('synthetic-camera'));
      assert.equal(starts, 0); assert.equal(reads, 1);
      assert.throws(() => provider.reserveNvrLiveTrial('synthetic-camera', new AbortController().signal));
      finishRead(); await new Promise<void>(resolve => setImmediate(resolve));
      assert.equal(settled, false); assert.ok(closes >= 1);
      finishClose();
      if (mode === 'state-read-reason') {
        await assert.rejects(result, /NVR video test failed at negotiation/);
        assert.ok(logLines.some(line => line.includes('event=nvr_state_trial_failed stage=negotiation reason=offer_media')));
        assert.ok(logLines.every(line => !line.includes('synthetic-station') && !line.includes('synthetic-camera')));
      }
      else if (mode === 'state-read-failure') await assert.rejects(result, /NVR video test failed at state/);
      else assert.equal((await result).cameraPower, 'on');
      const retry = provider.reserveNvrLiveTrial('synthetic-camera', new AbortController().signal); await retry();
      return;
    }
    assert.equal(state.getCamera('synthetic-camera').streamSupported, false);
    if (!additional.has(mode)) assert.ok(Object.entries(state.getCamera('synthetic-camera')).filter(([key]) => key.endsWith('Supported')).every(([, value]) => value === false));
    if (additional.has(mode)) {
      await assert.rejects(provider.startStream('synthetic-camera'), { message: 'NVR video test failed at admission' });
    } else {
      await assert.rejects(provider.startStream('synthetic-camera'));
    }
    assert.equal(contexts, 0);
    assert.equal(legacyStart.mock.callCount(), 0);
    const release = provider.reserveNvrLiveTrial('synthetic-camera', controller.signal);
    assert.equal(contexts, 0);
    if (mode === 'pending-sign') {
      const failed = assert.rejects(provider.startStream('synthetic-camera'), /cancelled/);
      await signEntered; await provider.stopStream('synthetic-camera');
      const next = provider.reserveNvrLiveTrial('synthetic-camera', new AbortController().signal);
      finishSign(); await failed; await release(); assert.equal(starts, 0);
      assert.throws(() => provider.reserveNvrLiveTrial('synthetic-camera', new AbortController().signal));
      await next(); return;
    }
    if (mode === 'binding-change') { await assert.rejects(provider.startStream('synthetic-camera')); assert.equal(starts, 0); assert.throws(() => provider.reserveNvrLiveTrial('synthetic-camera', new AbortController().signal)); return; }
    if (mode === 'live-reason') {
      finishClose(); await assert.rejects(provider.startStream('synthetic-camera'), /NVR video test failed at negotiation/);
      assert.ok(logLines.some(line => line.includes('event=nvr_live_trial_failed stage=negotiation reason=relay_fields')));
      assert.ok(logLines.every(line => !line.includes('synthetic-station') && !line.includes('synthetic-camera')));
      const retry = provider.reserveNvrLiveTrial('synthetic-camera', new AbortController().signal); await retry(); return;
    }
    if (mode === 'completed-log' || mode === 'cancelled-log') {
      await provider.startStream('synthetic-camera');
      assert.ok(logEvents.includes(mode === 'completed-log' ? 'nvr_live_trial_completed' : 'nvr_live_trial_failed'));
      assert.ok(logLines.every(line => !line.includes('synthetic-station') && !line.includes('synthetic-camera')));
    }
    else await provider.startStream('synthetic-camera');
    assert.equal(contexts, 1); assert.equal(starts, 1);
    let released = false; const cleanup = release().then(() => { released = true; }); void cleanup.catch(() => {});
    await Promise.resolve(); assert.equal(released, false); assert.ok(closes >= 1);
    assert.throws(() => provider.reserveNvrLiveTrial('synthetic-camera', new AbortController().signal));
    finishClose(); if (mode === 'close-failure') await assert.rejects(cleanup); else await cleanup;
    const retry = provider.reserveNvrLiveTrial('synthetic-camera', new AbortController().signal); await retry();
  } finally { stopObserving(); finishSign(); finishRead(); finishClose(); await provider.close(); await rm(directory, { recursive: true, force: true }); }
});

test('S1 listening requires normal admission and both exact hardware identities', () => {
  const camera = { model: 'T8214', deviceType: 94 };
  const station = { model: 'T9000', deviceType: 27 };
  assert.equal(nvrLiveAudioAdmitted(camera, station), false);
  assert.equal(nvrLiveAudioAdmitted(camera, station, false), false);
  assert.equal(nvrLiveAudioAdmitted(camera, station, true), true);
  assert.equal(nvrLiveAudioAdmitted({ ...camera, model: 'T8215' }, station, true), false);
  assert.equal(nvrLiveAudioAdmitted({ ...camera, deviceType: 95 }, station, true), false);
  assert.equal(nvrLiveAudioAdmitted(camera, { ...station, model: 'T8030' }, true), false);
  assert.equal(nvrLiveAudioAdmitted(camera, { ...station, deviceType: 300 }, true), false);
  assert.equal(nvrLiveAudioAdmitted(camera, undefined, true), false);
  assert.equal(nvrLiveAudioAdmitted({ model: 'T8417', deviceType: 105 }, station, true), false);
});

test('history-only, state-only and diagnostic requests suppress otherwise admitted listening', () => {
  const camera = { model: 'T8214', deviceType: 94 };
  const live = { diagnostic: false, stateOnly: false, historyOnly: false };
  for (const station of [{ model: 'T9000', deviceType: 27 }, { model: 'T8N00', deviceType: 300 }]) {
    assert.equal(nvrLiveAudioAdmitted(camera, station, true, live), true);
    assert.equal(nvrLiveAudioAdmitted(camera, station, true, { ...live, historyOnly: true }), false);
    assert.equal(nvrLiveAudioAdmitted(camera, station, true, { ...live, stateOnly: true }), false);
    assert.equal(nvrLiveAudioAdmitted(camera, station, true, { ...live, diagnostic: true }), false);
  }
});

for (const route of [
  { cameraModel: "T8E00", cameraType: 301, stationModel: "T8N00", stationType: 300 },
  { cameraModel: "T8E00", cameraType: 301, stationModel: "T9000", stationType: 27 },
  { cameraModel: "T8P10", cameraType: 303, stationModel: "T8N00", stationType: 300 },
  { cameraModel: "T8416", cameraType: 104, stationModel: "T8N00", stationType: 300 },
  { cameraModel: "T8214", cameraType: 94, stationModel: "T8N00", stationType: 300 },
  { cameraModel: "T8140-Z", cameraType: 14, stationModel: "T9000", stationType: 27 },
  { cameraModel: "T8140", cameraType: 14, stationModel: "T9000", stationType: 27 },
  { cameraModel: "T8113-V", cameraType: 8, stationModel: "T9000", stationType: 27 },
  { cameraModel: "T8172", cameraType: 89, stationModel: "T9000", stationType: 27 },
  { cameraModel: "T8215", cameraType: 97, stationModel: "T9000", stationType: 27 },
  { cameraModel: "T8214", cameraType: 94, stationModel: "T9000", stationType: 27 },
  { cameraModel: "T8210", cameraType: 7, stationModel: "T9000", stationType: 27 },
  { cameraModel: "T8162", cameraType: 26, stationModel: "T9000", stationType: 27 },
]) {
  test(`NVR provider offers opted-in ${route.cameraModel} live view without startup capture`, async context => {
    const directory = await mkdtemp(join(tmpdir(), "nvr-normal-live-"));
    const s1Audio = route.cameraModel === "T8214" && route.cameraType === 94
      && route.stationModel === "T9000" && route.stationType === 27;
    const expectedAudio = s1Audio || (route.stationModel === "T8N00" && route.stationType === 300
      && ["T8E00", "T8P10", "T8416", "T8214"].includes(route.cameraModel));
    context.mock.method(globalThis, "fetch", async () => { assert.fail("Network forbidden"); });
    context.mock.method(MegaClient.prototype, "connect", async () => ({ state: "authenticated" }));
    context.mock.getter(MegaClient.prototype, "isAuthenticated", () => true);
    context.mock.method(MegaClient.prototype, "inventory", async () => ({ devices: [
      { device_sn: "synthetic-station", device_model: route.stationModel, device_type: route.stationType,
        category: "eufy_security", member: { admin_user_id: "synthetic-owner" } },
      { device_sn: "synthetic-camera", device_model: route.cameraModel, device_type: route.cameraType,
        category: "eufy_security", parent_sn: "synthetic-station", device_channel: 3,
        main_sw_version: "synthetic-firmware", params: [{ param_type: 1101, param_value: "67" }],
        member: { admin_user_id: "synthetic-owner" } },
    ] }));
    context.mock.method(MegaPushReceiver.prototype, "start", async () => {});
    context.mock.method(globalThis, "setInterval", () => ({ unref() {} }) as unknown as NodeJS.Timeout);
    let contexts = 0;
    context.mock.method(MegaClient.prototype, "nvrSignallingContext", async () => {
      contexts++;
      return { host: "security-smart-ie.eufylife.com", region: "IE", authToken: "synthetic", gtoken: "synthetic", sign: "synthetic" };
    });
    let starts = 0;
    let failStart = false;
    let closes = 0;
    context.mock.method(NvrRtcSession.prototype, "start", async function(this: NvrRtcSession) {
      starts++;
      const options = Reflect.get(this, "options");
      assert.equal(options.channel, 3);
      assert.equal(options.cameraType, route.cameraType);
      assert.equal(options.sensor, route.cameraModel === "T8E00" ? 1 : 0);
      assert.equal(options.audio, expectedAudio);
      assert.equal(options.liveControls, false);
      if (route.stationModel === "T9000") assert.equal(options.onEffectiveMode, undefined);
      if (failStart) throw new NvrTrialError("video");
    });
    context.mock.method(NvrRtcSession.prototype, "close", async () => { closes++; });
    const state = new GatewayState();
    let discovered: Parameters<ProviderEvents["camera"]>[0] | undefined;
    const events = new Proxy({ camera: (value: Parameters<ProviderEvents["camera"]>[0]) => {
      discovered = value;
      state.registerCamera(value);
    } },
      { get: (target, key) => Reflect.get(target, key) ?? (() => {}) }) as unknown as ProviderEvents;
    const provider = new EufyProvider({ username: "fixture", password: "redacted", country: "AU",
      persistentDirectory: directory, maxStreamSeconds: 120, experimentalNvrLive: true, normalNvrLive: true });
    try {
      await provider.start(events);
      assert.equal(state.getCamera("synthetic-camera").streamSupported, true);
      const doorbell = ["T8215", "T8214", "T8210"].includes(route.cameraModel);
      assert.equal(discovered?.doorbellSupported, doorbell);
      assert.equal(state.getCamera("synthetic-camera").doorbellSupported, doorbell);
      assert.equal(discovered?.startupSnapshotSupported, false);
      assert.equal(discovered?.firmware, "synthetic-firmware");
      if (route.stationModel === "T9000") assert.equal(discovered?.battery?.level, 67);
      if (route.cameraModel === "T8P10") {
        assert.ok(Object.entries(discovered!).filter(([key]) => key.endsWith("ControlSupported")).every(([, value]) => value === false));
        assert.deepEqual(discovered?.nvrViewOptions, []);
        const release = provider.reserveNvrLiveTrial("synthetic-camera", new AbortController().signal);
        assert.equal(contexts, 0);
        await release();
      }
      if (route.cameraModel === "T8416" || route.cameraModel === "T8214") {
        assert.equal(discovered?.catalogueStatus, "supported");
        assert.equal(discovered?.doorbellSupported, route.cameraModel === "T8214");
        assert.equal(discovered?.liveTalkbackSupported, false);
        assert.equal(discovered?.enableControlSupported, false);
        assert.equal(discovered?.cameraLightControlSupported, false);
        assert.deepEqual(discovered?.nvrViewOptions ?? [], []);
      }

      assert.equal(discovered?.liveAudioSupported, expectedAudio);
      const identity = state.getCamera("synthetic-camera");
      assert.equal(identity.liveAudioExperimental, s1Audio);
      if (s1Audio) {
        assert.equal(identity.talkbackSupported, false);
        assert.equal(identity.liveTalkbackSupported, false);
        assert.equal(identity.liveTalkbackEnabled, false);
      }
      await provider.startStream("synthetic-camera");
      assert.equal(contexts, 1);
      assert.equal(starts, 1);
      await provider.stopStream("synthetic-camera");
      assert.ok(closes >= 1);
      await provider.startStream("synthetic-camera");
      assert.equal(starts, 2);
      assert.equal(contexts, 2);
      await provider.stopStream("synthetic-camera");
      failStart = true;
      await assert.rejects(provider.startStream("synthetic-camera"), NvrTrialError);
      failStart = false;
      await provider.startStream("synthetic-camera");
      assert.equal(starts, 4);
      assert.equal(contexts, 4);
      await provider.stopStream("synthetic-camera");
    } finally {
      await provider.close();
      await rm(directory, { recursive: true, force: true });
    }
  });
}

for (const route of [
  { model: "T8E00", type: 301, parent: "T9000", parentType: 27, enabled: false },
  { model: "T8E00", type: 302, parent: "T9000", parentType: 27, enabled: true },
  { model: "T8E00X", type: 301, parent: "T9000", parentType: 27, enabled: true },
  { model: "T8E00", type: 301, parent: "T9000", parentType: 300, enabled: true },
  { model: "T8E00", type: 301, parent: "T8030", parentType: 18, enabled: true },
  { model: "T8P10", type: 303, parent: "T8N00", parentType: 300, enabled: false },
  { model: "T8P10", type: 301, parent: "T8N00", parentType: 300, enabled: true },
  { model: "T8P10X", type: 303, parent: "T8N00", parentType: 300, enabled: true },
  { model: "t8p10", type: 303, parent: "T8N00", parentType: 300, enabled: true },
  { model: "T8P10", type: 303, parent: "T9000", parentType: 27, enabled: true },
  { model: "T8P10", type: 303, parent: "T8N00", parentType: 27, enabled: true },
  { model: "T8P10", type: 303, parent: "T8030", parentType: 18, enabled: true },
  ...[-1, 255, 1.5].map(channel => ({ model: "T8P10", type: 303, parent: "T8N00", parentType: 300, enabled: true, channel })),
  ...[{ model: "T8416", type: 104 }, { model: "T8214", type: 94 }].flatMap(camera => [
    { ...camera, parent: "T8N00", parentType: 300, enabled: false },
    { ...camera, type: camera.type + 1, parent: "T8N00", parentType: 300, enabled: true },
    ...(camera.model === "T8416" ? [{ ...camera, parent: "T9000", parentType: 27, enabled: true }] : []),
    { ...camera, parent: "T8030", parentType: 18, enabled: true },
  ]),
  ...[{ model: "T8214", type: 94 }, { model: "T8162", type: 26 }, { model: "T8140", type: 14 }, { model: "T8113-V", type: 8 }, { model: "T8172", type: 89 }, { model: "T8215", type: 97 }, { model: "T8210", type: 7 }]
    .flatMap(camera => [
      { ...camera, parent: "T9000", parentType: 27, enabled: false },
      { ...camera, type: camera.type + 1, parent: "T9000", parentType: 27, enabled: true },
      { ...camera, parent: "T8030", parentType: 18, enabled: true },
      ...(["T8215", "T8162", "T8210"].includes(camera.model) ? [{ ...camera, parent: "T8N00", parentType: 300, enabled: true }] : []),
      ...(camera.model === "T8210" ? [{ ...camera, parent: "T8010", parentType: 0, enabled: true }] : []),
      { ...camera, parent: "T9000", parentType: 300, enabled: true },
    ]),
]) test(`NVR provider rejects normal ${route.model}/${route.type} through ${route.parent}/${route.parentType} when enabled=${route.enabled}`, async context => {
  const directory = await mkdtemp(join(tmpdir(), "nvr-normal-rejected-"));
  context.mock.method(globalThis, "fetch", async () => { assert.fail("Network forbidden"); });
  context.mock.method(MegaClient.prototype, "connect", async () => ({ state: "authenticated" }));
  context.mock.getter(MegaClient.prototype, "isAuthenticated", () => true);
  context.mock.method(MegaClient.prototype, "inventory", async () => ({ devices: [
    { device_sn: "synthetic-station", device_model: route.parent, device_type: route.parentType,
      category: "eufy_security", member: { admin_user_id: "synthetic-owner" } },
    { device_sn: "synthetic-camera", device_model: route.model, device_type: route.type,
      category: "eufy_security", parent_sn: "synthetic-station", device_channel: "channel" in route ? route.channel : 3,
      member: { admin_user_id: "synthetic-owner" } },
  ] }));
  context.mock.method(MegaPushReceiver.prototype, "start", async () => {});
  context.mock.method(globalThis, "setInterval", () => ({ unref() {} }) as unknown as NodeJS.Timeout);
  let contexts = 0;
  context.mock.method(MegaClient.prototype, "nvrSignallingContext", async () => { contexts++; assert.fail("No normal stream should sign"); });
  const state = new GatewayState();
  const events = new Proxy({ camera: (value: Parameters<ProviderEvents["camera"]>[0]) => state.registerCamera(value) },
    { get: (target, key) => Reflect.get(target, key) ?? (() => {}) }) as unknown as ProviderEvents;
  const provider = new EufyProvider({ username: "fixture", password: "redacted", country: "AU",
    persistentDirectory: directory, maxStreamSeconds: 120, experimentalNvrLive: route.enabled, normalNvrLive: route.enabled });
  try {
    await provider.start(events);
    const rejected = state.listCameras().find(camera => camera.serial === "synthetic-camera");
    assert.equal(rejected?.streamSupported ?? false, false);
    if (route.model === "T8214" && route.parent === "T9000") {
      assert.equal(rejected?.liveAudioSupported ?? false, false);
      assert.equal(rejected?.liveAudioExperimental ?? false, false);
    }
    await assert.rejects(provider.startStream("synthetic-camera"));
    assert.equal(contexts, 0);
    if (["T8215", "T8210"].includes(route.model) && route.parent !== "T9000") {
      assert.throws(() => provider.reserveNvrLiveTrial("synthetic-camera", new AbortController().signal), NvrTrialError);
    }
    if (["T8P10", "T8416"].includes(route.model) && route.parent !== "T8N00") {
      assert.throws(() => provider.reserveNvrLiveTrial("synthetic-camera", new AbortController().signal), NvrTrialError);
    }
  } finally {
    await provider.close();
    await rm(directory, { recursive: true, force: true });
  }
});


test("NVR provider discovers six T8P10 cameras while serializing diagnostic ownership", async context => {
  const directory = await mkdtemp(join(tmpdir(), "nvr-t8p10-inventory-"));
  context.mock.method(globalThis, "fetch", async () => { assert.fail("Network forbidden"); });
  context.mock.method(MegaClient.prototype, "connect", async () => ({ state: "authenticated" }));
  context.mock.getter(MegaClient.prototype, "isAuthenticated", () => true);
  context.mock.method(MegaClient.prototype, "inventory", async () => ({ devices: [
    { device_sn: "synthetic-station", device_model: "T8N00", device_type: 300,
      category: "eufy_security", member: { admin_user_id: "synthetic-owner" } },
    ...Array.from({ length: 6 }, (_, index) => ({ device_sn: `synthetic-camera-${index}`,
      device_model: "T8P10", device_type: 303, category: "eufy_security", parent_sn: "synthetic-station",
      device_channel: index, member: { admin_user_id: "synthetic-owner" } })),
    { device_sn: "synthetic-working", device_model: "T8E00", device_type: 301, category: "eufy_security",
      parent_sn: "synthetic-station", device_channel: 6, member: { admin_user_id: "synthetic-owner" } },
  ] }));
  context.mock.method(MegaPushReceiver.prototype, "start", async () => {});
  context.mock.method(globalThis, "setInterval", () => ({ unref() {} }) as unknown as NodeJS.Timeout);
  const state = new GatewayState();
  const events = new Proxy({ camera: (value: Parameters<ProviderEvents["camera"]>[0]) => state.registerCamera(value) },
    { get: (target, key) => Reflect.get(target, key) ?? (() => {}) }) as unknown as ProviderEvents;
  const provider = new EufyProvider({ username: "fixture", password: "redacted", country: "AU",
    persistentDirectory: directory, maxStreamSeconds: 120, experimentalNvrLive: true, normalNvrLive: true });
  try {
    await provider.start(events);
    assert.equal(state.listCameras().length, 7);
    assert.ok(state.listCameras().every(camera => camera.streamSupported));
    const release = provider.reserveNvrLiveTrial("synthetic-camera-0", new AbortController().signal);
    assert.throws(() => provider.reserveNvrLiveTrial("synthetic-camera-1", new AbortController().signal), NvrTrialError);
    await assert.rejects(provider.startStream("synthetic-camera-1"), NvrTrialError);
    await release();
    const next = provider.reserveNvrLiveTrial("synthetic-camera-1", new AbortController().signal);
    await next();
  } finally {
    await provider.close();
    await rm(directory, { recursive: true, force: true });
  }
});


for (const scenario of ["fresh", "child_channel", "child_model", "child_type", "child_parent", "child_owner", "child_category", "station_model", "station_type", "station_owner", "removed", "duplicate", "after_read", "abort_inventory", "abort_read", "expired", "cleanup"]) {
  test(`read-only NVR state rejects retired or rebound inventory: ${scenario}`, async context => {
    const directory = await mkdtemp(join(tmpdir(), "nvr-state-contract-"));
    context.mock.method(globalThis, "fetch", async () => { assert.fail("Network forbidden"); });
    context.mock.method(MegaClient.prototype, "connect", async () => ({ state: "authenticated" }));
    context.mock.getter(MegaClient.prototype, "isAuthenticated", () => true);
    context.mock.method(MegaPushReceiver.prototype, "start", async () => {});
    const controller = new AbortController();
    let inventories = 0, joins = 0, closes = 0;
    const baseline = () => [
      { device_sn: "synthetic-station", device_model: "T8N00", device_type: 300, category: "eufy_security",
        member: { admin_user_id: "synthetic-owner" }, params: [{ param_type: 1224, param_value: "2" }] },
      { device_sn: "synthetic-camera", device_model: "T8E00", device_type: 301, category: "eufy_security",
        parent_sn: "synthetic-station", device_channel: 3, member: { admin_user_id: "synthetic-owner" } },
    ];
    context.mock.method(MegaClient.prototype, "inventory", async (signal?: AbortSignal) => {
      inventories++;
      const rows = baseline();
      if (inventories > 1) {
        assert.ok(signal instanceof AbortSignal);
        if (scenario === "abort_inventory") controller.abort();
        if (scenario === "fresh") rows[0]!.params![0]!.param_value = inventories === 2 ? "1" : "3";
        const change = inventories === 2 || scenario === "after_read";
        if (change) {
          if (scenario === "child_channel" || scenario === "after_read" && inventories === 3) rows[1]!.device_channel = 4;
          if (scenario === "child_model") rows[1]!.device_model = "T8416";
          if (scenario === "child_type") rows[1]!.device_type = 105;
          if (scenario === "child_parent") rows[1]!.parent_sn = "synthetic-other";
          if (scenario === "child_owner") rows[1]!.member.admin_user_id = "synthetic-other";
          if (scenario === "child_category") rows[1]!.category = "other";
          if (scenario === "station_model") rows[0]!.device_model = "T9000";
          if (scenario === "station_type") rows[0]!.device_type = 27;
          if (scenario === "station_owner") rows[0]!.member.admin_user_id = "synthetic-other";
          if (scenario === "removed") rows.pop();
          if (scenario === "duplicate") rows.push({ ...rows[1]! });
        }
      }
      return { devices: rows };
    });
    context.mock.method(MegaClient.prototype, "nvrSignallingContext", async () => {
      joins++;
      return { host: "security-smart-ie.eufylife.com", region: "IE", authToken: "synthetic", gtoken: "synthetic", sign: "synthetic" };
    });
    context.mock.method(NvrRtcSession.prototype, "readState", async () => {
      if (scenario === "abort_read") controller.abort();
      if (scenario === "expired") { const later = Date.now() + 46_000; context.mock.method(Date, "now", () => later); }
      return { configuredGuardMode: 0, effectiveGuardMode: 1, cameraPower: "on" as const, parameterCount: 101, queriedAt: new Date().toISOString() };
    });
    context.mock.method(NvrRtcSession.prototype, "close", async () => { closes++; if (scenario === "cleanup") throw Error("Synthetic cleanup failure"); });
    const events = new Proxy({}, { get: () => () => {} }) as ProviderEvents;
    const provider = new EufyProvider({ username: "fixture", password: "redacted", country: "AU", persistentDirectory: directory,
      maxStreamSeconds: 120, experimentalNvrLive: true });
    try {
      await provider.start(events);
      const result = provider.readNvrStateTrial("synthetic-camera", controller.signal);
      if (scenario === "fresh") {
        const value = await result;
        assert.equal(value.configuredGuardMode, 3, "the final inventory overrides both startup and query policy values");
        assert.equal(value.configuredGuardModeSource, "inventory");
        assert.equal(value.cameraPowerSource, "query");
        assert.equal(value.effectiveGuardMode, null, "camera-only query must not masquerade as effective station state");
        assert.equal(inventories, 3);
      } else {
        await assert.rejects(result, error => {
          assert.ok(error instanceof NvrTrialError);
          assert.equal(error.stage, scenario.startsWith("abort") ? "cancelled" : "state");
          if (!["abort_inventory", "abort_read", "cleanup"].includes(scenario)) assert.equal(error.reason, scenario === "expired" ? "state_inventory_expired" : "state_binding_changed");
          return true;
        });
      }
      assert.equal(joins, ["fresh", "after_read", "abort_read", "expired", "cleanup"].includes(scenario) ? 1 : 0);
      if (joins) assert.ok(closes >= 1);
      if (!controller.signal.aborted) { const release = provider.reserveNvrLiveTrial("synthetic-camera", new AbortController().signal); await release(); }
    } finally { await provider.close(); await rm(directory, { recursive: true, force: true }); }
  });
}
