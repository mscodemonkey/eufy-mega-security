/**
 * Renders the local diagnostics workflow for every gateway device family.
 * GatewayServer serves this static page. Its browser script keeps the bearer
 * token in memory, uses authenticated API calls, and owns any optional live
 * viewer until stop, expiry or page departure. Nothing is uploaded automatically.
 */

import { guidedDiagnosticsPanel, guidedDiagnosticsScript } from "./guided-page.js";

/** Build the diagnostics page without inserting inventory or credentials into HTML. */
export function diagnosticsPage(supervisorIngress = false): string {
  const tokenField = '<label>Gateway API token <input id="token" type="password" autocomplete="off" spellcheck="false"></label>';
  return `<!doctype html>
<html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Eufy diagnostics</title>
<meta name="color-scheme" content="light">
<style>html{color-scheme:light;background:#fff}body{background:#fff;font:17px system-ui;max-width:680px;margin:40px auto;padding:0 20px;color:#243244}label{display:block;margin:20px 0}input,select,button{font:inherit;padding:9px}input[type=password]{width:90%}button{margin:6px 8px 6px 0}pre{white-space:pre-wrap;background:#f2f4f7;padding:16px}small{display:block;margin-top:7px;color:#526070}</style>
<h1>Diagnostics</h1>
${supervisorIngress ? '<p>Device diagnostics uses your Home Assistant session. The gateway token is only needed for Other diagnostics.</p>'
  : '<p>Enter the gateway API token to load devices and run diagnostics.</p>'}
${supervisorIngress ? "" : tokenField}
<button id="load">Load devices</button>
<p id="load-error" role="alert"></p>
${guidedDiagnosticsPanel()}
<details><summary>Other diagnostics</summary>
${supervisorIngress ? tokenField : ""}
<p>Select a device, start a short session and reproduce the problem in Home Assistant or the Eufy app.</p>
<label>Device <select id="device"><option value="">All devices</option></select></label>
<details><summary>Device decisions and view tests</summary>
<p>Select a device and inspect its current EMS capabilities and the Android model reference. Available views use the gateway’s existing live routes.</p>
<button id="inspect-device">Inspect selected device</button>
<label>View <select id="decision-view" disabled></select></label>
<button id="test-view" disabled>Test selected view</button>
<button id="export-decision" disabled>Download device report</button>
<p>The default test opens a three-second local video preview. Other admitted views check for stream data. The report contains test results only.</p>
<video id="decision-preview" controls muted playsinline hidden style="max-width:100%"></video>
<pre id="decision-status" role="status">Select a device to begin.</pre></details>
<details><summary>Read-only state check</summary>
<p>For T8410, T8417, HomeBase 3 (T8030) T8910 sensors through HomeBase 2 or 3, and S340 (T8170) cameras through HomeBase 3 only. Experimental model controls can stay off. This asks Eufy to authorise one cloud read using your existing account. It leaves settings unchanged and does not enable controls. Cloud readings may lag. The 6250 candidate is not a lens-position readback. The S340 check only reports whether Eufy supplies a usable view-mode candidate. It does not enable the quality selector.</p>
<p>For a T8910, this checks whether a separate cloud read reports a cached motion time. Recent means within one minute of the gateway clock. It does not confirm motion delivery or enable a polling receiver. Keep your current notification and security settings.</p>
<label>Read source <select id="parameter-source"><option value="">Separate parameter API</option><option value="device_list">T8910 device-list comparison</option></select></label>
<p>The T8910 device-list check uses your current account and compares two cloud lists ten seconds apart. It reports only a time band and whether the timestamp advances. An unchanged value in this short window does not rule out later updates. It does not change settings or feed its results into HA.</p>
<label><input id="parameter-consent" type="checkbox"> I agree to the selected read-only check of cached candidate fields.</label>
<button id="parameter-start">Run once</button><button id="parameter-cancel">Cancel state check</button>
<pre id="parameter-status" role="status">No state check started.</pre></details>
<details id="trials"><summary>Experimental model controls</summary>
<p>Enable experimental model controls in the app settings, then select a camera. These controls need testing on your hardware. Stop live view first. Remember the original setting and restore it after testing. For a manual light test, note whether the light is on or off first, watch it during the test and restore that starting state afterward. A success reply acknowledges receipt only.</p>
<button id="trial-load">Check available controls</button>
<label>Control <select id="trial-action"></select></label>
<label>Value <select id="trial-value"><option value="true">On</option><option value="false">Off</option><option value="left">Left</option><option value="right">Right</option><option value="up">Up</option><option value="down">Down</option></select></label>
<label><input id="trial-consent" type="checkbox"> <span id="trial-consent-label">I am ready to observe the camera, stop the siren if needed and restore changed settings.</span></label>
<button id="trial-send">Try once</button><button id="trial-siren-stop" hidden>Stop siren</button>
<p id="trial-help"></p>
<pre id="trial-status" role="status">No control trial started.</pre></details>
<details><summary>Experimental NVR and E10 video test</summary>
<p>Enable experimental NVR live video in the app options. This test is for T8E00, T8140, T8140-Z, T8113-V, T8172, T8162, T8170, T81A0 and T8425 cameras through T8N00 or T9000. Additional models use their first lens, and hardware behaviour is unconfirmed. Stop other live viewers first. For GB-style accounts the service region may need to be ie.</p>
<p>The same private clip test also admits an owner-account standalone Window Camera E10 T8404/type 314 on channel 0. Its video is unconfirmed. This does not enable normal E10 video, pictures, settings or the NVR state test. Keep a working shared account unchanged.</p>
<label><input id="nvr-consent" type="checkbox"> I agree to request a ten-second private video clip from the selected camera.</label>
<button id="nvr-test">Try NVR video once</button><button id="nvr-stop">Cancel NVR test</button>
<label><input id="nvr-state-consent" type="checkbox"> I agree to connect once and read the selected camera and NVR settings without changing them.</label>
<button id="nvr-state-test">Read NVR state once</button>
<p>Compare the displayed settings with the Eufy app. Unknown values stay unknown. This test does not enable arming or camera controls.</p>
<pre id="nvr-status" role="status">No NVR video test started.</pre>
<video id="nvr-video" controls hidden style="max-width:100%"></video>
<a id="nvr-download" hidden download="eufy-nvr-test.mp4">Download private test clip</a>
<p>The clip stays in this browser and is never uploaded automatically. HEVC may require a compatible player. If the picture does not play, keep the clip private and share only the nvr_live_trial_failed log line publicly.</p></details>
<details><summary>Experimental NVR camera-power test</summary>
<p>For a T8E00 camera through T8N00 only. Enable Experimental NVR video, Experimental model controls and Experimental NVR control tests in the app options. Close all viewers first.</p>
<p>This temporarily changes the camera's power/privacy state and attempts to restore it. Turning it off can interrupt recording and notifications. Hardware behaviour in this gateway is unconfirmed. Use this only while you can observe the camera and restore its original state in the Eufy app if needed.</p>
<label>Original state, checked in Eufy <select id="nvr-power-original"><option value="">Choose the recorded original</option><option value="on">On</option><option value="off">Off</option></select></label>
<label>Temporary test state <select id="nvr-power-target"><option value="">Choose the temporary state</option><option value="off">Off</option><option value="on">On</option></select></label>
<label><input id="nvr-power-consent" type="checkbox"> I recorded the original state, can observe the camera, and agree to the temporary change and restoration attempts.</label>
<p>The power mapping is hardware-unconfirmed. A mismatch or lost connection can leave the camera off. A browser or proxy timeout requests cancellation, so check and restore the recorded original in Eufy.</p>
<button id="nvr-power-start">Test and restore camera power</button><button id="nvr-power-cancel">Cancel and request restoration</button>
<p>Cancelling or leaving this page requests restoration on the gateway, but cannot show its final result. It is not an immediate stop. Check the camera against your recorded original state and restore it manually if needed. A lost connection or gateway restart can prevent automatic restoration.</p>
<pre id="nvr-power-status" role="status">No power test started. If you left an earlier test, check and restore its recorded original state in Eufy.</pre></details>
<details><summary>Check familiar names in recordings</summary>
<p>Experimental read-only check for a T8210 doorbell connected to HomeBase 3. Select the doorbell and a date, then close live viewers before starting. This checks one page of existing recordings and returns counts while keeping names private. It does not update person sensors.</p>
<label>Recording date <input id="event-names-date" type="date"></label>
<button id="event-names-start">Check names once</button><button id="event-names-cancel">Cancel name check</button>
<pre id="event-names-status" role="status">No recording name check started.</pre></details>
<details><summary>Check a recording picture</summary>
<p>Read-only check for a T8113-Z camera connected to HomeBase 3. Select the camera and a date, then close live viewers. This checks one thumbnail from one page of recordings. It reports whether EMS could decode it and keeps the picture private. It does not replace event images.</p>
<label>Recording date <input id="event-picture-date" type="date"></label>
<button id="event-picture-start">Check one picture</button><button id="event-picture-cancel">Cancel picture check</button>
<pre id="event-picture-status" role="status">No recording picture check started.</pre></details>
<details><summary>Private raw message history</summary>
<p>Enable Private raw message history in the app options to keep traffic for retrospective debugging. Storage is encrypted locally and limited to 24 hours or 1 GiB. It can contain account secrets and household media. Raw files are excluded from ordinary diagnostic downloads.</p>
<p>Recording covers the application's instrumented connections. A stopped or failing recorder cannot establish that a device sent nothing.</p>
<button id="raw-history-status">Check recorder status</button>
<pre id="raw-history-result" role="status">Recorder status has not been checked.</pre></details>
<details><summary>Experimental NVR Schedule guard-mode test</summary>
<p>For a T8E00 camera through T8N00 only. Enable Experimental NVR video, Experimental model controls and Experimental NVR controls in the app options. Close all viewers first.</p>
<p>This station-wide test is available only while the NVR is configured for Schedule. It temporarily changes the whole NVR to Home, which may arm cameras or alarms, then attempts to restore Schedule without changing its schedule.</p>
<label>NVR IANA timezone <input id="nvr-guard-timezone" type="text" maxlength="64" autocomplete="off" placeholder="Enter the NVR timezone"></label>
<label><input id="nvr-guard-consent" type="checkbox"> I can observe the NVR, agree to the temporary Home mode, and can restore Schedule in the Eufy app if needed.</label>
<button id="nvr-guard-start">Test Home and restore Schedule</button><button id="nvr-guard-cancel">Cancel and request restoration</button>
<p>Cancelling or leaving this page requests restoration but cannot show its final result. A lost connection or gateway restart can prevent automatic restoration. Check the whole NVR in Eufy if the result is uncertain.</p>
<pre id="nvr-guard-status" role="status">No guard-mode test started. Confirm the NVR is on Schedule before starting.</pre></details>
<details id="general-rtc"><summary>Experimental general camera video test</summary>
<p>Enable Experimental general camera video test in the app options. This requests one ten-second private clip and takes about three minutes. Hardware behaviour is unconfirmed. Normal Home Assistant live view stays unchanged.</p>
<p>The configured Eufy account must own the camera. Guest accounts are refused. Only cameras whose camera or HomeBase reports portal video support qualify. NVR cameras and the T8224 doorbell are excluded.</p>
<p>Your Eufy live-view PIN is sent to Eufy and is not stored. A rejected or interrupted PIN request counts towards a three-attempt lockout until gateway restart. Wait at least 60 seconds between attempts.</p>
<p>The test wakes the camera and uses battery. It can stay awake for about 40 seconds after capture. Connection checks may reach local network addresses supplied by Eufy.</p>
<p>A saved sign-in may not include the required video identity. Use the separate sign-in action below if you want to prepare it now. A restart alone may reuse the saved sign-in. Normal gateway refreshes can also interrupt a trial, including after capture.</p>
<p>Signing in again pauses the whole gateway. Live view and events can be missed. It may replace your saved sign-in and ask for a CAPTCHA or email code in Open web UI. If it fails, restart the gateway and complete any authentication there. Ready only means a video identity is bound, not that camera video works. The clip can still refuse if another required account identity is missing.</p>
<label><input id="general-prepare-consent" type="checkbox"> I agree to pause the gateway and replace its saved sign-in for this video test.</label>
<button id="general-prepare" disabled>Sign in again for video test</button>
<pre id="general-prepare-status" role="status">No sign-in preparation requested. PIN and clip consent are separate.</pre>
<p id="general-https" role="alert" hidden>Use HTTPS before entering your live-view PIN. This page is using an unencrypted connection.</p>
<label>Eufy live-view PIN <input id="general-pin" type="password" autocomplete="new-password" spellcheck="false" maxlength="32"></label>
<label><input id="general-consent" type="checkbox"> I agree to send my live-view PIN to Eufy and request a ten-second private video clip.</label>
<button id="general-run">Run video test once</button><button id="general-cancel">Cancel video test</button>
<pre id="general-status" role="status">No general camera video test started.</pre>
<a id="general-download" hidden download="eufy-private-video-test.mp4">Download private test clip</a>
<p>The clip stays in this browser. Keep it private. If the test fails, share only the general_rtc_trial_failed log line.</p></details>
<details><summary>Experimental standalone doorbell video test</summary>
<p>Enable this test in the app options first, then select one standalone Video Doorbell C30 or C31. Close other viewers before requesting the private clip. The same app option enables experimental Home Assistant live view for these doorbells.</p>
<label><input id="doorbell-consent" type="checkbox"> I agree to request a ten-second private video clip from the selected doorbell.</label>
<button id="doorbell-test">Try doorbell video once</button><button id="doorbell-stop">Cancel doorbell test</button>
<pre id="doorbell-status" role="status">No doorbell video test started.</pre>
<video id="doorbell-video" controls hidden style="max-width:100%"></video>
<a id="doorbell-download" hidden download="eufy-doorbell-test.mp4">Download private test clip</a>
<p>The clip stays in this browser and is never uploaded automatically. Keep it private. If the test fails, share only the doorbell_rtc_trial_failed log line.</p></details>
<details><summary>Experimental lock status check</summary>
<p>Enable experimental model controls, then select a FamiLock S3 or S3 Max (T85V0) connected to HomeBase 3, or a T8520 or T8502 lock on its own Wi-Fi connection. Close live viewers first. This makes one check of the reported lock state and battery. For a T8520 or T8502 it also shows this account's role on the lock. It does not lock, unlock or change any settings.</p>
<p>This check has not been confirmed on hardware. Compare its answer with the lock's existing physical state and the Eufy app, without operating the lock. A timeout is inconclusive. This does not add a Home Assistant lock control.</p>
<label><input id="lock-status-consent" type="checkbox"> I agree to one experimental read-only lock status check.</label>
<button id="lock-status-start">Check lock status once</button><button id="lock-status-cancel">Cancel status check</button>
<pre id="lock-status-result" role="status">No lock status check started.</pre></details>
<details><summary>Experimental T8910 local motion test</summary>
<p>Enable experimental model controls, then select one T8910 motion sensor connected to HomeBase 2 or 3. This listens for 45 seconds without changing sensor settings. Keep your current phone notification and security settings. Walk past the sensor while the test runs.</p>
<p>We have not confirmed local delivery on hardware. This test does not add phone-independent Home Assistant motion yet. It checks cloud device information and may contact Eufy to find the HomeBase. Its connection may briefly compete with viewing in the Eufy app. Close live viewers first.</p>
<label><input id="motion-consent" type="checkbox"> I agree to a brief local-motion test with my existing settings.</label>
<button id="motion-start">Listen for local motion</button><button id="motion-cancel">Cancel motion test</button>
<pre id="motion-status" role="status">No local motion test started. No observations is inconclusive.</pre></details>
<details><summary>Experimental C31 continuous-recording index test</summary>
<p>Enable experimental model controls first, then select a standalone C31. Use this only if the camera already has continuous recordings. Stop its live viewers first. This experimental test asks the camera for its recent recording periods. The index query has been verified on a standalone T817L, device type 10031. Other C31 variants and HomeBase connections remain unconfirmed. It sends no commands to change recording settings or download footage.</p>
<label><input id="index-consent" type="checkbox"> I agree to one experimental index query for the last thirty minutes. I understand that hardware behaviour is unconfirmed.</label>
<button id="index-start">Check recording index once</button><button id="index-cancel">Cancel index test</button>
<pre id="index-status" role="status">No index test started. A timeout is inconclusive.</pre></details>
<details><summary>Experimental C31 continuous-recording preview</summary>
<p>Select a standalone C31 and a time with existing continuous footage. Close its live viewers first. This retrieves ten seconds after that time, checks that the clip decodes, then stops the camera connection. It does not enable recording or change your camera settings.</p>
<p>The player includes audio when the camera supplies it. If sound is missing, check the existing Live Audio selection in the device controls before reporting an audio fault. Leave microphone and recording settings unchanged.</p>
<label>Recording time (your browser's local time) <input id="continuous-time" type="datetime-local" step="1"></label>
<label><input id="continuous-consent" type="checkbox"> I agree to retrieve private footage from this camera.</label>
<button id="continuous-start">Load ten-second preview</button><button id="continuous-cancel">Cancel preview</button>
<pre id="continuous-status" role="status">Choose footage from within the last twenty-four hours.</pre>
<video id="continuous-video" controls playsinline hidden aria-label="Private C31 continuous recording preview"></video></details>
<details><summary>Experimental cloud recording preview</summary>
<p>Enable this test in the app options first. Select one camera and a day, then choose an existing cloud recording. This does not list local HomeBase recordings or change your subscription.</p>
<label>Recording day <input id="cloud-date" type="date"></label><button id="cloud-list">Load cloud recordings</button>
<button id="cloud-month" type="button">Load month</button>
<p id="cloud-calendar" role="status"></p>
<label>Recording <select id="cloud-record"><option value="">Load a day first</option></select></label>
<label><input id="cloud-consent" type="checkbox"> I agree to download and process the selected private recording for a video-only preview.</label>
<button id="cloud-test">Preview selected recording</button><button id="cloud-stop">Cancel cloud test</button>
<pre id="cloud-status" role="status">No cloud recording selected.</pre>
<video id="cloud-video" controls hidden style="max-width:100%"></video>
<a id="cloud-download" hidden download="eufy-cloud-preview.mp4">Download private preview</a>
<p>The preview has no audio and is limited to two minutes. Some older recording formats are unavailable. It stays in this browser and is never uploaded automatically. Keep footage private. If it fails, share only the cloud_recording_trial_failed log line.</p></details>
<label>Capture duration <select id="seconds"><option value="30">30 seconds</option><option value="60">60 seconds</option></select></label>
<label><input id="media" type="checkbox"> Include private pictures, audio and video. I agree to capture and share this evidence privately.
<small>Leave this unchecked for discovery, controls or event delivery problems. Media can reveal people, conversations and your surroundings.</small></label>
<label><input id="live" type="checkbox"> Open the selected camera's live stream during capture.
<small>Choose one camera and include private media. This uses the gateway's existing stream support. Unsupported streams remain unavailable.</small></label>
<button id="start">Start capture</button><button id="stop">Stop</button><button id="download">Download bundle</button><button id="clear">Clear evidence</button>
<pre id="status" role="status">Enter your gateway API token to begin.</pre>
<p>Send the downloaded file to <a href="mailto:mscm.projects@gmail.com">mscm.projects@gmail.com</a> with your issue number and what you tried. Files over 20 MB are best shared with a private cloud link granting that address download access. Keep media and private links out of public GitHub issues.</p>
<p>Evidence is held in gateway memory for up to 10 minutes. Download stops capture. Clear evidence erases the session. A gateway restart also erases it.</p>
</details>
<script>
const el = id => document.getElementById(id);
let targets = [], stream = null, poll = null, activeTrialSerial = null, nvrJob = null, nvrClip = null, doorbellJob = null, doorbellClip = null;
let indexJob = null, motionJob = null, lockStatusJob = null, nvrPowerJob = null, nvrGuardJob = null;
let cloudJob = null, cloudLoadJob = null, cloudClip = null, cloudSelection = null, cloudGeneration = 0;
let cloudCalendarKey = null;
let generalJob = null, generalClip = null, generalDisabled = null;
let prepareBusy = false, preparePoll = null, prepareGeneration = 0;
let trialAdmission = null, trialGeneration = 0, trialGeneralBusy = false, trialCloudBusy = false, trialReadJob = null;
function syncTrialControls() {
  const admitted = trialAdmission && trialAdmission.serial === el('device').value && trialAdmission.serial
    && trialAdmission.actions.includes(el('trial-action').value);
  const busy = prepareBusy || activeTrialSerial !== null || !!generalJob || !!cloudJob || !!cloudLoadJob || trialGeneralBusy || trialCloudBusy;
  for(const id of ['trial-action','trial-value','trial-consent','trial-send']) el(id).disabled = !admitted || busy;
  el('trial-load').disabled = busy;
}
function clearTrialAdmission(message = 'Choose a camera and check available controls.') {
  if(trialReadJob) { trialReadJob.abort(); trialReadJob = null; }
  trialAdmission = null; trialGeneration++;
  el('trial-action').replaceChildren(); el('trial-consent').checked = false;
  el('trial-status').textContent = message; syncTrialControls();
}
const unavailableTrials = 'No exact model control trials available. This can reflect disabled app options, an unready connection or owner-account requirements. No command was sent.';
const unavailableTrialMessages = {
  unsupported_identity: 'No exact model control trial matches this device identity. No command was sent.',
  direct_route_unavailable: 'The camera does not currently have a ready direct connection route. No command was sent.',
  owner_account_required: 'The owner account is required for this experimental control. No command was sent.',
  connection_key_unavailable: 'The camera connection key is unavailable or needs refreshing. No command was sent.'
};
const show = value => { el('status').textContent = value; };
const abortStream = () => { if(stream) stream.abort(); stream = null; };
const guidedIngress = ${supervisorIngress};
function diagnosticHeaders(guided) {
  return guided && guidedIngress && !el('token').value
    ? { 'X-EMS-Guided-Diagnostics': '1' }
    : { Authorization: 'Bearer ' + el('token').value };
}
async function api(path, method = 'GET', body, signal, guided = false) {
  const headers = diagnosticHeaders(guided);
  if(body !== undefined) headers['Content-Type'] = 'application/json';
  const result = await fetch('api/diagnostics/' + path, { method, headers, signal, cache: 'no-store', ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  if(!result.ok) throw Error('Gateway returned HTTP ' + result.status + '. Check your token, selection and capture status.');
  return result;
}
async function readDiagnosticPreview(target, signal, guided = false) {
  const result = await fetch('api/cameras/' + encodeURIComponent(target) + '/record.mp4', {
    headers: { ...diagnosticHeaders(guided), 'Content-Type': 'application/json' },
    method: 'POST', body: JSON.stringify(guided ? { duration: 3, diagnostic: true } : { duration: 3 }),
    signal, cache: 'no-store'
  });
  const startup = result.headers.get('X-EMS-Startup-Boundary');
  if(guided && result.status === 504) {
    throw Object.assign(new DOMException('Preview timed out', 'TimeoutError'), { startup });
  }
  if(!result.ok) throw Object.assign(Error('Preview returned HTTP ' + result.status), { startup });
  const clip = await result.blob();
  return guided ? { clip, startup } : clip;
}
el('raw-history-status').onclick = async () => {
  try { el('raw-history-result').textContent = JSON.stringify(await (await api('raw-history')).json(), null, 2); }
  catch (error) { el('raw-history-result').textContent = error.message; }
};
let parameterJob = null;
function cancelParameterCheck() {
  if(parameterJob) parameterJob.abort();
  parameterJob = null; el('parameter-consent').checked = false;
  el('parameter-status').textContent = 'No state check running.';
}
el('parameter-source').onchange = cancelParameterCheck;
el('parameter-start').onclick = async () => {
  const selected = el('device').value;
  if(parameterJob || !selected || !el('parameter-consent').checked) return;
  const source = el('parameter-source').value;
  const job = new AbortController(); parameterJob = job; el('parameter-consent').checked = false;
  el('parameter-status').textContent = 'Reading cached candidate fields...';
  try {
    const response = await fetch('api/diagnostics/parameter-check', { method: 'POST', signal: job.signal, cache: 'no-store',
      headers: { Authorization: 'Bearer ' + el('token').value, 'Content-Type': 'application/json' },
      body: JSON.stringify({ serial: selected, consent: true, ...(source === 'device_list' ? { source } : {}) }) });
    const result = await response.json();
    if(parameterJob !== job || job.signal.aborted || el('device').value !== selected) return;
    el('parameter-status').textContent = response.ok ? 'Cached candidates only, not physical state or control permission.\\n' + JSON.stringify(result)
      : result.stage === 'owner_binding_unavailable' ? 'EMS could not verify the device and HomeBase ownership from inventory. No parameter request was sent. Keep your current account.'
      : result.stage === 'owner_account_required' ? 'Eufy refused this read for the current account. Keep your current account. Do not switch accounts to force this check.'
      : 'State check unavailable: ' + result.stage;
  } catch {
    if(parameterJob === job && !job.signal.aborted) el('parameter-status').textContent = 'State check unavailable: request';
  } finally { if(parameterJob === job) parameterJob = null; }
};
el('parameter-cancel').onclick = cancelParameterCheck;
el('device').addEventListener('change', cancelParameterCheck);
window.addEventListener('pagehide', cancelParameterCheck);
async function status() {
  const value = await (await api('bundle')).json();
  show(JSON.stringify(value, null, 2));
  if(value.state !== 'active') { abortStream(); clearInterval(poll); poll = null; }
}
function action(id, fn, reportError = show) { el(id).onclick = async () => { try {
  if(prepareBusy) throw Error('Complete video sign-in preparation in Open web UI, or restart after a failure.');
  if(generalJob && !['general-cancel','trial-siren-stop','nvr-power-cancel','nvr-guard-cancel'].includes(id)) throw Error('Finish or cancel the general video test first.');
  await fn();
} catch(error) { reportError(error.message); } }; }
${guidedDiagnosticsScript()}
action('load', async () => {
  el('load-error').textContent = '';
  try {
    const response = await (await api('bundle/targets', 'GET', undefined, undefined, true)).json();
    if(!Array.isArray(response.devices)) throw Error('Invalid device list');
    targets = response.devices;
  } catch {
    throw Error(guidedIngress ? 'Could not load devices. Reopen EMS from Home Assistant and try again.'
      : 'Could not load devices. Check your gateway API token and try again.');
  }
  guidedInvalidate();
  guidedSelected = null;
  el('guided-selected').hidden = true;
  guidedRenderDevices();
  el('device').replaceChildren(new Option('All devices', ''));
  for(const target of targets) el('device').add(new Option(target.name + ' (' + target.model + ')', target.serial));
  clearTrialAdmission();
  if (!guidedIngress || el('token').value) {
    try { await status(); } catch(error) { show(error.message); }
  }
}, message => { el('load-error').textContent = message; });
let decisionTarget = null, decisionGeneration = 0, decisionReport = null, viewJob = null, decisionPreviewUrl = null;
function clearDecisionPreview() {
  const preview = el('decision-preview');
  preview.hidden = true;
  if(decisionPreviewUrl) {
    preview.onloadedmetadata = null;
    preview.removeAttribute('src'); preview.load();
    URL.revokeObjectURL(decisionPreviewUrl); decisionPreviewUrl = null;
  }
}
function resetDecisions() {
  clearDecisionPreview();
  ++decisionGeneration;
  if(viewJob) viewJob.abort();
  decisionReport = null;
  decisionTarget = null;
  el('decision-view').replaceChildren();
  for(const id of ['decision-view','test-view','export-decision']) el(id).disabled = true;
  el('decision-status').textContent = 'Select a device to begin.';
}
el('device').addEventListener('change', resetDecisions);
el('token').addEventListener('input', resetDecisions);
el('load').addEventListener('click', resetDecisions);
window.addEventListener('pagehide', resetDecisions);
function displayDecisions() {
  const r = decisionReport;
  const operations = r.operations.map(op => op.id + ' (' + op.family + '): ' + (op.offerable ? 'available' : op.deviceEvidence));
  const ref = r.androidReference;
  const lines = [
    r.model + ' · ' + r.catalogue, 'Connection: ' + r.topology + (r.parentModel ? ' via ' + r.parentModel : ''),
    'Android model library (' + r.referenceSnapshot + '): ' + (ref ? 'exact match' : 'no exact match'),
    ...(ref ? ['Model declarations: ' + ref.properties.length + ' properties, ' + ref.actions.length + ' actions, ' + ref.events.length + ' events',
      'Handler bindings: ' + (ref.bindingRoot ? ref.resolvedOperations.length + ' operations identified' : 'model root unresolved')] : []),
    ...(ref ? ['Live view in model declaration: ' + (ref.actions.includes('open_live_stream') ? 'listed' : 'unlisted')] : []),
    ...(r.parentFirmware ? ['Parent firmware: ' + r.parentFirmware] : []),
    'Live handler (' + r.referenceBuild + '): ' + r.liveHandler, 'Predicted start request: ' + r.predictedStartRequest, 'Reviewed app operations: ' + (r.referenceOperations.join(', ') || 'none identified'), 'Sensor list: ' + (r.sensorInventory.sensors?.map(s => 'type ' + s.type + ', ID ' + s.id).join(' / ') || r.sensorInventory.status),
    'Reported view mode: ' + r.viewMode, 'Platform V2 startup layout: ' + r.platformPlayerLayout,
    'EMS views: ' + (r.views.join(', ') || 'none admitted'),
    ...operations, ...Object.entries(r.tests).map(([view, result]) => view + ': ' + result)
  ];
  el('decision-status').textContent = lines.join('\\n');
}
action('inspect-device', async () => {
  resetDecisions();
  const generation = decisionGeneration, target = el('device').value;
  if(!target) throw Error('Select one device first.');
  const report = await (await api('bundle/device-decisions', 'POST', { target })).json();
  if(generation !== decisionGeneration || el('device').value !== target) return;
  decisionTarget = target;
  decisionReport = { ...report, tests: {} };
  for(const view of report.views) el('decision-view').add(new Option(view, view));
  el('decision-view').disabled = el('test-view').disabled = !report.views.length;
  el('export-decision').disabled = false;
  displayDecisions();
});
action('test-view', async () => {
  const generation = decisionGeneration, target = el('device').value, view = el('decision-view').value;
  if(decisionTarget !== target || !decisionReport?.views.includes(view)) return;
  const controller = new AbortController();
  viewJob = controller;
  el('test-view').disabled = true;
  clearDecisionPreview();
  const timeout = setTimeout(() => controller.abort(), 35000);
  let outcome = 'request failed';
  try {
    if(view === 'default') {
      const blob = await readDiagnosticPreview(target, controller.signal);
      if(generation !== decisionGeneration) return;
      decisionPreviewUrl = URL.createObjectURL(blob);
      const preview = el('decision-preview');
      preview.onloadedmetadata = () => {
        if(generation === decisionGeneration && preview.videoWidth && preview.videoHeight) {
          decisionReport.tests.default = 'Preview dimensions ' + preview.videoWidth + ' × ' + preview.videoHeight;
          displayDecisions();
        }
      };
      preview.src = decisionPreviewUrl; preview.hidden = false;
      outcome = 'Preview received. Play it to check the image.';
    } else {
      const result = await fetch('api/cameras/' + encodeURIComponent(target) + '/live-' + view + '.h264', {
        headers: { Authorization: 'Bearer ' + el('token').value },
        signal: controller.signal, cache: 'no-store'
      });
      if(result.ok && result.body) {
        const first = await result.body.getReader().read();
        outcome = first.value?.length ? 'Received stream bytes. Lens and resolution unverified.' : 'Stream ended before video data.';
      } else outcome = 'HTTP ' + result.status;
    }
  } catch(error) {
    outcome = controller.signal.aborted ? 'Timed out waiting for video data.'
      : /^Preview returned HTTP [1-5][0-9]{2}$/.test(error?.message) ? error.message.slice(17) : 'Request failed.';
  } finally {
    clearTimeout(timeout);
    controller.abort();
    if(viewJob === controller) viewJob = null;
    if(generation === decisionGeneration) {
      decisionReport.tests[view] = outcome;
      el('test-view').disabled = false;
      displayDecisions();
    }
  }
});
action('export-decision', () => {
  if(!decisionReport || decisionTarget !== el('device').value) return;
  const url = URL.createObjectURL(new Blob([JSON.stringify(decisionReport, null, 2)], {type:'application/json'}));
  const link = document.createElement('a');
  link.href = url; link.download = 'ems-device-decisions.json'; link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
});
async function trialApi(method, body, serial = el('device').value, signal) {
  if(!serial) throw Error('Select one camera first.');
  const result = await fetch('api/cameras/' + encodeURIComponent(serial) + '/model-control-trial', {
    method, headers: { Authorization: 'Bearer ' + el('token').value, 'Content-Type': 'application/json' },
    cache: 'no-store', ...(signal ? { signal } : {}), ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const value = await result.json();
  if(!result.ok) throw Error(value.error || 'Control trial failed. Check the camera before retrying.');
  return value;
}
function spotlightReadText(row) {
  const unavailable = 'State read unavailable. No light command was sent. Share only the model_control_trial_failed line.';
  if(!row || typeof row !== 'object' || Array.isArray(row) || row.readOnly !== true) return unavailable;
  if(row.outcome === 'unavailable' && Object.keys(row).length === 3
    && Object.keys(row).every(key => ['outcome','readOnly','reason'].includes(key))
    && ['no_reply','not_decoded','invalid_json','invalid_schema','setting_missing','unavailable'].includes(row.reason)) {
    return 'State read unavailable. Reason: ' + row.reason + '. No light command was sent. Share this summary.';
  }
  if(row.outcome !== 'reported' || typeof row.spotlightEnabled !== 'boolean' || Object.keys(row).length !== 3
    || !Object.keys(row).every(key => ['outcome','readOnly','spotlightEnabled'].includes(key))) return unavailable;
  return 'Camera reports the manual spotlight setting is ' + (row.spotlightEnabled ? 'on' : 'off')
    + '. No light command was sent. This does not confirm physical illumination.';
}
function alarmReadText(row) {
  const invalid = 'Read unavailable. The attempt is inconclusive.';
  if(!row || typeof row !== 'object' || Array.isArray(row)) return invalid;
  const keys = Object.keys(row), count = n => Number.isInteger(n) && n >= 0 && n <= 65535 && !Object.is(n,-0);
  const modeFields = ['guardMode','workingMode'];
  const reported = modeFields.filter(key => Object.hasOwn(row,key));
  if(row.outcome === 'decoded' && keys.length === 2 + reported.length
    && keys.every(k => ['outcome','parameterCount',...modeFields].includes(k)) && count(row.parameterCount)
    && reported.every(key => !Object.is(row[key],-0) && [0,1,2,3,4,5,6,47,63].includes(row[key]))) {
    return 'Decoded ' + row.parameterCount + ' parameter types. This is uncorrelated and does not prove the query was answered.'
      + (Object.hasOwn(row,'guardMode') ? ' Selected mode ' + row.guardMode + ' (mapping unconfirmed).' : '')
      + (Object.hasOwn(row,'workingMode') ? ' Mode in effect ' + row.workingMode + ' (mapping unconfirmed).' : '')
      + ' Share the comparison privately.';
  }
  if(!['timeout','unavailable'].includes(row.outcome) || keys.length !== 4
    || !keys.every(k => ['outcome','frames','parseStage','keyReady'].includes(k)) || !count(row.frames)
    || !['none','invalid_json','invalid_schema','parsed'].includes(row.parseStage) || typeof row.keyReady !== 'boolean') return invalid;
  return row.outcome === 'timeout' ? 'Read timed out. This is inconclusive.' : row.keyReady
    ? 'Read unavailable. The query may have been sent. This is inconclusive.' : 'Read unavailable before key preparation. The query was not sent and the hypothesis was not tested.';
}
function trialValues() {
  const action = el('trial-action').value;
  el('trial-value').replaceChildren();
  const values = action === 'ptz' ? [['left','Left'],['right','Right'],['up','Up'],['down','Down']]
    : (action === 'alarmState' || action === 'spotlightState' || action === 's100Read') ? [['false','Read only']] : action === 'sirenConnection' ? [['false','Connection check only']] : action === 'siren' ? [['true','Five-second sound test'],['false','Stop siren']] : [['true','On'],['false','Off']];
  for(const pair of values) el('trial-value').add(new Option(pair[1], pair[0]));
  el('trial-siren-stop').hidden = action !== 'siren';
  el('trial-consent-label').textContent = action === 'ptz' ? 'I have noted the original view and can observe movement and restore the view in the Eufy app.' : action === 'aiTracking' ? 'I have noted the starting tracking setting and am ready to test and restore it.' : action === 'spotlightState' ? 'I am ready to read the current spotlight setting without changing it.' : action === 'alarmState' ? 'I am ready for one experimental read. The camera response is unconfirmed.' : action === 's100Read' ? 'I am ready for one read-only check. No siren command will be sent.' : action === 'sirenConnection' ? 'I am ready for one connection check. No siren command will be sent.' : action === 'manualLight' ? 'I have noted the light’s starting state and am ready to watch it and restore that state.' : action === 'siren' ? 'I am ready to observe the camera and stop the siren if needed.'
    : action === 'motion' ? 'I know the current motion detection setting and can restore it.'
    : 'I know the current spotlight setting and can restore it.';
  el('trial-consent').checked = false;
  el('trial-help').textContent = action === 'ptz' ? 'One directional command, with no retry or automatic return. Hardware movement and stopping are unconfirmed. Close live view, try once while watching the camera, then restore the original view in the Eufy app.' : action === 'aiTracking' ? 'This is an experimental tracking control. Check the result in the Eufy app and restore the starting setting.' : action === 'spotlightState' ? 'Reads the manual spotlight setting once. No light command is sent. Keep the light in its usual state.' : action === 'alarmState' ? 'Sends one read query. A decoded result is uncorrelated and does not prove a reply to the query. Compare privately with the current app state without changing it.' : action === 's100Read' ? 'Checks for a reply to a settings read without changing camera settings. No siren command is sent.' : action === 'sirenConnection' ? 'Connects once without sending a siren command. Prepared does not confirm audible behaviour. Try once and share the result.' : action === 'manualLight' ? 'A reply acknowledges receipt only. Watch the light and restore its starting state after testing.' : action === 'siren' ? 'Listen and be ready to stop the siren. The start command requests a 30-second limit, but device enforcement is unverified. If it keeps sounding, stop it in the Eufy app.' : '';
}
el('trial-action').onchange = () => { trialValues(); el('trial-consent').checked = false; syncTrialControls(); };
el('device').addEventListener('change', () => clearTrialAdmission());
window.addEventListener('pagehide', () => clearTrialAdmission());
action('trial-siren-stop', async () => {
  await trialApi('POST', { action: 'siren', enabled: false }, activeTrialSerial || el('device').value);
  el('trial-status').textContent = 'Stop commands acknowledged. Check that the siren is silent.';
});
action('trial-load', async () => {
  clearTrialAdmission();
  const serial = el('device').value, generation = trialGeneration;
  if(!serial) return;
  try {
    const value = await trialApi('GET', undefined, serial);
    if(generation !== trialGeneration || serial !== el('device').value) return;
    const names = ['motion','spotlight','spotlightState','aiTracking','siren','sirenConnection','s100Read','ptz','manualLight','alarmState'];
    if(!Array.isArray(value.actions) || value.actions.some(name => !names.includes(name))) throw Error('Invalid control list.');
    if(!value.actions.length) {
      const message = typeof value.unavailableReason === 'string' && Object.hasOwn(unavailableTrialMessages, value.unavailableReason)
        ? unavailableTrialMessages[value.unavailableReason] : unavailableTrials;
      clearTrialAdmission(message); return;
    }
    trialAdmission = { serial, actions: [...value.actions] };
    for(const name of value.actions) el('trial-action').add(new Option(name === 'spotlightState' ? 'Read spotlight state (no light command)' : name === 'alarmState' ? 'Read alarm state (experimental)' : name === 's100Read' ? 'Check S100 settings read (no sound)' : name === 'sirenConnection' ? 'Check S100 connection (no sound)' : name === 'manualLight' ? 'Manual light (experimental)' : name === 'aiTracking' ? 'AI tracking' : name, name));
    trialValues(); syncTrialControls();
    el('trial-status').textContent = 'Choose one control and observe the camera.';
  } catch(error) {
    if(generation === trialGeneration && serial === el('device').value) clearTrialAdmission(unavailableTrials);
  }
});
action('trial-send', async () => {
  if(!trialAdmission || trialAdmission.serial !== el('device').value || !trialAdmission.serial
    || !trialAdmission.actions.includes(el('trial-action').value)) throw Error('Choose a camera and check available controls first. No command was sent.');
  if(cloudJob || cloudLoadJob) throw Error('Finish the cloud recording test before trying camera controls.');
  if(!el('trial-consent').checked) throw Error('Confirm you are ready to observe and restore the camera.');
  const action = el('trial-action').value, value = el('trial-value').value;
  if(action === 'ptz' ? !['left','right','up','down'].includes(value) : !['true','false'].includes(value)) throw Error('Choose a value matching the control.');
  el('trial-send').disabled = true;
  activeTrialSerial = el('device').value; syncTrialControls();
  el('device').disabled = true;
  el('trial-action').disabled = true;
  el('trial-load').disabled = true;
  el('trial-value').disabled = true;
  el('trial-status').textContent = 'Trying once. Do not retry until the result is known.';
  const readJob = action === 'spotlightState' ? new AbortController() : null;
  if(readJob) trialReadJob = readJob;
  try {
    const result = await trialApi('POST', action === 'ptz' ? { action, direction: value } : { action, enabled: value === 'true' }, activeTrialSerial, readJob && readJob.signal);
    if(readJob && readJob.signal.aborted) return;
    el('trial-status').textContent = action === 'spotlightState' ? spotlightReadText(result) : action === 'alarmState' ? alarmReadText(result) : action === 's100Read' ? (result.outcome === 'prepared' ? 'Legacy settings reply observed. No siren command was sent.' : 'No legacy settings reply was confirmed.') : action === 'sirenConnection' ? (result.outcome === 'prepared' ? 'Connection prepared. No siren command was sent. Whether it will sound is still unconfirmed.' : 'Connection preparation was not confirmed.') : action === 'manualLight' ? 'Light command acknowledged. Did the light change? Check it and restore the starting state. This does not confirm its physical behaviour.' : action === 'siren' ? 'Commands acknowledged. Did the siren sound and stop? This result does not confirm audible behaviour.' : result.outcome === 'acknowledged' ? 'Command acknowledged. Check whether the camera moved, then restore the original view in the Eufy app.'
      : result.outcome === 'unchanged' ? 'Camera already reports this setting. No command sent.' : 'Camera reports the requested setting. Check its behaviour and restore the original setting when finished.';
  } catch(error) { if(readJob && readJob.signal.aborted) return; el('trial-status').textContent = action === 'spotlightState' ? spotlightReadText(null) : action === 'alarmState' ? 'Read unavailable. The attempt is inconclusive. Compare the current state privately in the Eufy app.' : error.message + (action === 'ptz' ? ' Movement is unconfirmed. Check the camera and restore the original view in the Eufy app before retrying. Share only the model_control_trial_failed line.' : action === 'aiTracking' ? ' Tracking is unconfirmed. Check it in the Eufy app before retrying and restore the starting setting. Share only the model_control_trial_failed line.' : (action === 'sirenConnection' || action === 's100Read') ? ' Share the model_control_trial_failed line if this check failed.' : action === 'manualLight' ? ' The light state is unknown. Check the light and restore its starting state before trying again. Share only the model_control_trial_failed line.' : action === 'siren' ? ' If it keeps sounding, stop it in the Eufy app. Share the model_control_trial_failed line.'
        : ' Check the ' + (action === 'motion' ? 'motion detection' : 'spotlight') + ' setting in the Eufy app before retrying. Share only the model_control_trial_failed line.'); }
  finally { if(readJob) { readJob.abort(); if(trialReadJob === readJob) trialReadJob = null; } el('trial-consent').checked = false; el('device').disabled = false; activeTrialSerial = null; syncTrialControls(); }
});
action('start', async () => {
  const target = el('device').value || null;
  const media = el('media').checked;
  const live = el('live').checked;
  if(live && (!media || !targets.some(row => row.serial === target && row.streamSupported))) throw Error('Live capture needs private-media consent and one camera with gateway stream support.');
  abortStream();
  await api('bundle', 'POST', { target, seconds: Number(el('seconds').value), media, consentPrivateMedia: media });
  await status();
  if(poll) clearInterval(poll);
  poll = setInterval(() => status().catch(() => { abortStream(); clearInterval(poll); show('Status unavailable. Capture still has its gateway time limit.'); }), 1000);
  if(live) {
    stream = new AbortController();
    const controller = stream;
    fetch('api/cameras/' + encodeURIComponent(target) + '/live.h264', { headers: { Authorization: 'Bearer ' + el('token').value }, signal: controller.signal, cache: 'no-store' })
      .then(async result => {
        if(!result.ok) throw Error('Live stream unavailable, HTTP ' + result.status);
        const reader = result.body.getReader();
        while(!(await reader.read()).done) {}
      }).catch(error => { if(!controller.signal.aborted) show(error.message + '. Metadata remains captured.'); });
  }
});
action('stop', async () => { abortStream(); await api('bundle/stop', 'POST'); await status(); });
action('clear', async () => { abortStream(); await api('bundle', 'DELETE'); await status(); });
action('download', async () => {
  abortStream();
  const result = await api('bundle/export', 'POST');
  const blob = await result.blob();
  const url = URL.createObjectURL(blob), link = document.createElement('a');
  link.href = url; link.download = 'eufy-diagnostics.json.gz'; link.click();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
  await status();
  show('Downloaded ' + (blob.size / 1000000).toFixed(1) + ' MB. ' + (blob.size > 20000000 ? 'Use a private cloud link.' : 'Email attachment or a private cloud link is fine.'));
});
action('nvr-stop', async () => { if(nvrJob) nvrJob.abort(); });
action('nvr-test', async () => {
  const selected = el('device').value;
  if(!selected || !el('nvr-consent').checked) throw Error('Select one camera and confirm private video consent.');
  if(nvrJob || doorbellJob || cloudJob) return;
  const job = nvrJob = new AbortController();
  el('nvr-test').disabled = true; el('nvr-state-test').disabled = true; el('device').disabled = true;
  el('nvr-status').textContent = 'Connecting and requesting a ten-second clip. This may take up to 90 seconds.';
  try {
    const result = await fetch('api/cameras/' + encodeURIComponent(selected) + '/nvr-live-trial', {
      method: 'POST', signal: job.signal, cache: 'no-store',
      headers: { Authorization: 'Bearer ' + el('token').value, 'Content-Type': 'application/json' },
      body: JSON.stringify({ consentPrivateMedia: true }) });
    if(!result.ok) { const value = await result.json(); throw Error(value.error || 'NVR video test failed.'); }
    const clip = await result.blob();
    if(nvrClip) URL.revokeObjectURL(nvrClip);
    nvrClip = URL.createObjectURL(clip);
    el('nvr-video').src = nvrClip; el('nvr-video').hidden = false;
    el('nvr-download').href = nvrClip; el('nvr-download').hidden = false;
    el('nvr-status').textContent = 'Clip received. Does the picture play and show the selected camera? You can also download it to a compatible player. Keep it private.';
  } catch(error) { el('nvr-status').textContent = job.signal.aborted ? 'NVR test cancelled.' : error.message + ' Please send only the nvr_live_trial_failed log line if it failed.'; }
  finally { nvrJob = null; el('nvr-test').disabled = false; el('nvr-state-test').disabled = false; el('device').disabled = false; }
});
const cancelNvrPower = () => { const active = Boolean(nvrPowerJob); if(nvrPowerJob) nvrPowerJob.abort(); el('nvr-power-consent').checked = false; el('nvr-power-status').textContent = active ? 'Check the recorded original state. Cancellation requests restoration but cannot show its final result here.' : 'No power test running. Confirm observation consent before starting.'; };
el('nvr-power-cancel').addEventListener('click', cancelNvrPower);
el('device').addEventListener('change', cancelNvrPower);
el('nvr-power-original').addEventListener('change', cancelNvrPower);
el('nvr-power-target').addEventListener('change', cancelNvrPower);
window.addEventListener('pagehide', cancelNvrPower);
action('nvr-power-start', async () => {
  const selected = el('device').value, original = el('nvr-power-original').value, target = el('nvr-power-target').value;
  if(nvrPowerJob || !selected || !['on','off'].includes(original) || !['on','off'].includes(target) || !el('nvr-power-consent').checked) throw Error('Select one T8E00, record the original state, choose the temporary state and confirm observation consent.');
  const job = new AbortController(); nvrPowerJob = job; el('nvr-power-start').disabled = true;
  let failureMessage = 'Power test could not be completed. Check and restore your recorded original (' + original + ') in Eufy if needed.';
  el('nvr-power-status').textContent = 'Testing and restoring. Keep watching the camera. The full operation can take up to two minutes. Your recorded original is ' + original + '.';
  try {
    const response = await fetch('api/cameras/' + encodeURIComponent(selected) + '/nvr-power-trial', {
      method:'POST',headers:{Authorization:'Bearer ' + el('token').value,'Content-Type':'application/json'},
      body:JSON.stringify({consent:true,originalPower:original,target}),cache:'no-store',signal:job.signal });
    const result = await response.json();
    if(job.signal.aborted || el('device').value !== selected) return;
    if(!response.ok) {
      const stage = ['admission','busy','inventory','identity','baseline','send','receipt','readback','restore','cleanup','cancelled','shutdown','timeout'].includes(result.stage) ? result.stage : 'restore';
      failureMessage = 'Power test did not complete: ' + stage + '. Check the camera and restore your recorded original (' + original + ') in Eufy if needed.';
      throw Error('Power test failed');
    }
    if(!['target_confirmed','no_change_confirmed','target_unconfirmed_restored'].includes(result.outcome) || result.restored !== true) throw Error('Invalid power summary');
    el('nvr-power-status').textContent = 'Power test: ' + result.outcome + '. Reported original restored. Did the physical camera match the temporary state and return to ' + original + '? Hardware confirmation is still required. Share only this summary and what you observed.';
  } catch { el('nvr-power-status').textContent = job.signal.aborted ? 'Cancellation requested. Gateway restoration may still be running. No final result is available here. Check and restore your recorded original (' + original + ') in Eufy if needed.' : failureMessage + ' If it failed, share only the nvr_power_trial_failed line.'; }
  finally { if(nvrPowerJob === job) nvrPowerJob = null; el('nvr-power-start').disabled = false; el('nvr-power-consent').checked = false; }
});
const cancelNvrGuard = () => { const active = Boolean(nvrGuardJob); if(nvrGuardJob) nvrGuardJob.abort(); el('nvr-guard-consent').checked = false; el('nvr-guard-status').textContent = active ? 'Cancellation requested. Check the NVR and restore Schedule in Eufy if needed.' : 'No guard-mode test running. Confirm Schedule and observation consent before starting.'; };
el('nvr-guard-cancel').addEventListener('click', cancelNvrGuard);
el('device').addEventListener('change', cancelNvrGuard);
el('nvr-guard-timezone').addEventListener('input', () => { el('nvr-guard-consent').checked = false; });
window.addEventListener('pagehide', () => { cancelNvrGuard(); el('nvr-guard-timezone').value = ''; });
action('nvr-guard-start', async () => {
  const selected = el('device').value;
  if(nvrGuardJob || !selected || !el('nvr-guard-consent').checked || !el('nvr-guard-timezone').value) throw Error('Select one T8E00, confirm the NVR is on Schedule, and agree to the temporary station-wide change.');
  const job = new AbortController(); nvrGuardJob = job; el('nvr-guard-start').disabled = true;
  let failureMessage = 'Guard-mode test could not be completed. Check the whole NVR and restore Schedule in Eufy if needed.';
  el('nvr-guard-status').textContent = 'Testing Home and restoring Schedule. Keep observing the NVR. The full operation can take over two minutes.';
  try {
    const response = await fetch('api/cameras/' + encodeURIComponent(selected) + '/nvr-guard-trial', {
      method:'POST',headers:{Authorization:'Bearer ' + el('token').value,'Content-Type':'application/json'},
      body:JSON.stringify({consent:true,target:'home',timeZone:el('nvr-guard-timezone').value}),cache:'no-store',signal:job.signal });
    const result = await response.json();
    if(job.signal.aborted || el('device').value !== selected) return;
    if(!response.ok) {
      const stage = ['admission','busy','inventory','identity','baseline','send','receipt','readback','restore','cleanup','cancelled','shutdown','timeout'].includes(result.stage) ? result.stage : 'restore';
      failureMessage = 'Guard-mode test did not complete: ' + stage + '. Check the whole NVR and restore Schedule in Eufy if needed.';
      throw Error('Guard-mode test failed');
    }
    if(!['home_confirmed','home_unconfirmed_restored'].includes(result.outcome) || result.restored !== true || result.scheduleUnchanged !== true) throw Error('Invalid guard summary');
    el('nvr-guard-status').textContent = 'Guard-mode test: ' + result.outcome + '. Schedule and its original schedule data were reported restored. Did the NVR enter Home and return to Schedule? Hardware confirmation is still required. Share only this summary and what you observed.';
  } catch { el('nvr-guard-status').textContent = job.signal.aborted ? 'Cancellation requested. Gateway restoration may still be running. Check the NVR and restore Schedule in Eufy if needed.' : failureMessage + ' If it failed, share only the nvr_guard_trial_failed line.'; }
  finally { if(nvrGuardJob === job) nvrGuardJob = null; el('nvr-guard-timezone').value = ''; el('nvr-guard-consent').checked = false; el('nvr-guard-start').disabled = false; el('nvr-guard-consent').checked = false; }
});
const lockRole = role => ['owner','admin','guest','unknown'].includes(role) ? ' Account role: ' + role + '.' : '';
const cancelLockStatus = () => { if(lockStatusJob) lockStatusJob.abort(); el('lock-status-consent').checked = false; };
el('lock-status-cancel').addEventListener('click', cancelLockStatus);
el('device').addEventListener('change', cancelLockStatus);
window.addEventListener('pagehide', cancelLockStatus);
let eventNamesJob = null, eventNamesGeneration = 0;
function cancelEventNames() {
  eventNamesGeneration++;
  if(eventNamesJob) eventNamesJob.abort();
  eventNamesJob = null;
  el('event-names-start').disabled = false;
}
el('event-names-date').value = new Date().toLocaleDateString('en-CA');
el('event-names-cancel').onclick = () => { cancelEventNames(); el('event-names-status').textContent = 'Name check cancelled.'; };
el('device').addEventListener('change', () => { cancelEventNames(); el('event-names-status').textContent = 'No recording name check started.'; });
el('event-names-date').addEventListener('change', () => { cancelEventNames(); el('event-names-status').textContent = 'No recording name check started.'; });
window.addEventListener('pagehide', cancelEventNames);
el('event-names-start').onclick = async () => {
  if(eventNamesJob) return;
  const selected = el('device').value, date = el('event-names-date').value;
  if(!selected || !date || !el('token').value.trim()) { el('event-names-status').textContent = 'Select a doorbell and date, and enter the API token first.'; return; }
  const generation = ++eventNamesGeneration, job = new AbortController();
  eventNamesJob = job; el('event-names-start').disabled = true;
  el('event-names-status').textContent = 'Checking one page of recordings.';
  try {
    const response = await fetch('api/cameras/' + encodeURIComponent(selected) + '/diagnostics/event-names', {
      method: 'POST', headers: { Authorization: 'Bearer ' + el('token').value.trim(), 'Content-Type': 'application/json' },
      body: JSON.stringify({ date }), signal: job.signal
    });
    if(!response.ok) throw new Error('unavailable');
    const value = await response.json();
    if(generation !== eventNamesGeneration || job.signal.aborted || selected !== el('device').value || date !== el('event-names-date').value) return;
    if(value.scope !== 'one_history_page' || ![value.records, value.recordsWithFamiliarNames, value.unresolvedPersonCrops].every(Number.isSafeInteger)) throw new Error('invalid');
    el('event-names-status').textContent = 'Checked ' + value.records + ' recording(s) in this page. ' + value.recordsWithFamiliarNames
      + ' contained a familiar name. ' + value.unresolvedPersonCrops + ' person entry/entries could not be joined. Other recordings may fall outside this page.';
  } catch {
    if(generation === eventNamesGeneration) el('event-names-status').textContent = job.signal.aborted ? 'Name check cancelled.'
      : 'Could not check recording names. This check needs the matching doorbell and an available HomeBase connection.';
  } finally {
    if(generation === eventNamesGeneration) { eventNamesJob = null; el('event-names-start').disabled = false; }
  }
};
let eventPictureJob = null, eventPictureGeneration = 0;
function cancelEventPicture() {
  eventPictureGeneration++;
  if(eventPictureJob) eventPictureJob.abort();
  eventPictureJob = null;
  el('event-picture-start').disabled = false;
}
el('event-picture-date').value = new Date().toLocaleDateString('en-CA');
el('event-picture-cancel').onclick = () => { cancelEventPicture(); el('event-picture-status').textContent = 'Picture check cancelled.'; };
el('device').addEventListener('change', () => { cancelEventPicture(); el('event-picture-status').textContent = 'No recording picture check started.'; });
el('event-picture-date').addEventListener('change', () => { cancelEventPicture(); el('event-picture-status').textContent = 'No recording picture check started.'; });
window.addEventListener('pagehide', cancelEventPicture);
el('event-picture-start').onclick = async () => {
  if(eventPictureJob) return;
  const selected = el('device').value, date = el('event-picture-date').value;
  if(!selected || !date || !el('token').value.trim()) { el('event-picture-status').textContent = 'Select a camera and date, and enter the API token first.'; return; }
  const generation = ++eventPictureGeneration, job = new AbortController();
  eventPictureJob = job; el('event-picture-start').disabled = true;
  el('event-picture-status').textContent = 'Checking one recording thumbnail.';
  try {
    const response = await fetch('api/cameras/' + encodeURIComponent(selected) + '/diagnostics/event-picture', {
      method: 'POST', headers: { Authorization: 'Bearer ' + el('token').value.trim(), 'Content-Type': 'application/json' },
      body: JSON.stringify({ date }), signal: job.signal
    });
    if(!response.ok) throw new Error('unavailable');
    const value = await response.json();
    if(generation !== eventPictureGeneration || job.signal.aborted || selected !== el('device').value || date !== el('event-picture-date').value) return;
    if(value.scope !== 'one_history_thumbnail' || ![value.records, value.imageBytes, value.width, value.height].every(Number.isSafeInteger)) throw new Error('invalid');
    el('event-picture-status').textContent = 'Decoded one ' + value.width + ' by ' + value.height + ' picture, ' + value.imageBytes
      + ' bytes. The checked page contained ' + value.records + ' recording(s) for this camera. This does not confirm cloud picture delivery.';
  } catch {
    if(generation === eventPictureGeneration) el('event-picture-status').textContent = job.signal.aborted ? 'Picture check cancelled.'
      : 'Could not check recording pictures. This check needs the matching camera and an available HomeBase connection.';
  } finally {
    if(generation === eventPictureGeneration) { eventPictureJob = null; el('event-picture-start').disabled = false; }
  }
};
action('lock-status-start', async () => {
  const selected = el('device').value;
  if(lockStatusJob || !selected || !el('lock-status-consent').checked) throw Error('Select one T85V0, T8520 or T8502 and confirm status-check consent.');
  const job = new AbortController(); lockStatusJob = job; el('lock-status-start').disabled = true;
  el('lock-status-result').textContent = 'Checking the reported state once. The lock will not be operated.';
  try {
    const response = await fetch('api/locks/' + encodeURIComponent(selected) + '/status-trial', {
      method:'POST', headers:{Authorization:'Bearer ' + el('token').value,'Content-Type':'application/json'},
      body:JSON.stringify({consent:true}), cache:'no-store', signal:job.signal });
    const result = await response.json();
    if(job.signal.aborted || el('device').value !== selected) return;
    if(!response.ok) {
      const stage = ['admission','busy','cancelled','timeout','session','malformed','rejected'].includes(result.stage) ? result.stage : 'session';
      const reasons = {"api_authentication_required": "API authentication must be enabled for this diagnostic.", "feature_disabled": "Experimental model controls are disabled.", "device_unavailable": "The selected device is not in the current inventory.", "unsupported_model": "This check supports only the exact T85V0, T8520 and T8502 models and types.", "channel_unavailable": "A valid child channel is unavailable.", "owner_binding_unavailable": "Current device and HomeBase ownership could not be verified.", "owner_account_required": "This read needs an existing owner-authorized connection. Do not switch accounts just for this test.", "station_route_unavailable": "The required direct or HomeBase 3 connection is unavailable.", "identity_unavailable": "The selected device identity cannot support this read.", "connection_key_unavailable": "The connection key is unavailable.", "ambiguous_inventory": "Current inventory does not identify one device and child channel.", "inventory_changed": "The account, device ownership or connection binding changed during the check.", "operation_unavailable": "The check was cancelled or its provider is shutting down.", "query_counter_exhausted": "The current read sequence cannot safely allocate another query.", "timezone_unavailable": "Eufy did not supply this lock's time zone, which its status request needs.", "firmware_unsupported": "This lock's firmware uses a newer format that this check does not support."};
      const detail = stage === 'admission' && typeof result.reason === 'string' && Object.hasOwn(reasons, result.reason) ? reasons[result.reason] : stage === 'timeout' ? 'A timeout is inconclusive.' : 'Check the matching lock_status_trial_failed log line.';
      throw Error('Status check did not complete: ' + stage + '. ' + detail + lockRole(result.accountRole));
    }
    if(!['locked','unlocked','unknown'].includes(result.reportedState) || result.batteryPercent !== null && (!Number.isInteger(result.batteryPercent) || result.batteryPercent < 0 || result.batteryPercent > 100)) throw Error('Status reply could not be displayed.');
    el('lock-status-result').textContent = 'Reported state: ' + result.reportedState + '. Battery: ' + (result.batteryPercent === null ? 'unknown' : result.batteryPercent + '%') + '.' + lockRole(result.accountRole) +
      (result.protection === 'clear' ? ' Connection: no session key.' : result.protection === 'level2' ? ' Connection: session key.' : '') + ' Compare with the existing physical state and Eufy app without operating the lock. Hardware behaviour is unconfirmed. Share only this summary and whether it matches.';
  } catch(error) { el('lock-status-result').textContent = job.signal.aborted ? 'Status check cancelled.' : error.message + ' If it failed, share only the lock_status_trial_failed log line.'; }
  finally { if(lockStatusJob === job) lockStatusJob = null; el('lock-status-start').disabled = false; el('lock-status-consent').checked = false; }
});
const cancelMotion = () => { if(motionJob) motionJob.abort(); el('motion-consent').checked = false; };
el('motion-cancel').addEventListener('click', cancelMotion);
el('device').addEventListener('change', cancelMotion);
window.addEventListener('pagehide', cancelMotion);
action('motion-start', async () => {
  const selected = el('device').value;
  if(motionJob || !selected || !el('motion-consent').checked) throw Error('Select one T8910 and confirm motion-test consent.');
  const job = new AbortController(); motionJob = job; el('motion-start').disabled = true;
  el('motion-status').textContent = 'Connecting, then listening for 45 seconds. Walk past the sensor with your existing settings.';
  try {
    const response = await fetch('api/sensors/' + encodeURIComponent(selected) + '/local-motion-trial', {
      method:'POST', headers:{Authorization:'Bearer ' + el('token').value,'Content-Type':'application/json'},
      body:JSON.stringify({consent:true}), cache:'no-store', signal:job.signal });
    const result = await response.json();
    if(job.signal.aborted || el('device').value !== selected) return;
    if(!response.ok) throw Error('Local motion test did not complete: ' + (['admission','busy','cancelled','timeout','session'].includes(result.stage) ? result.stage : 'session') + '.');
    el('motion-status').textContent = 'Local motion test: ' + result.outcome + '. Candidate observations: ' + result.candidates +
      '. This does not confirm phone-independent Home Assistant motion. Share only this summary. No observations can also mean stale values or a clock difference.';
  } catch(error) { el('motion-status').textContent = job.signal.aborted ? 'Local motion test cancelled.' : error.message + ' If it failed, share only the local_motion_trial_failed log line.'; }
  finally { if(motionJob === job) motionJob = null; el('motion-start').disabled = false; el('motion-consent').checked = false; }
});
const cancelIndex = () => { if(indexJob) indexJob.abort(); };
el('index-cancel').addEventListener('click', cancelIndex);
el('device').addEventListener('change', () => { cancelIndex(); el('index-consent').checked = false; });
window.addEventListener('pagehide', cancelIndex);
let continuousJob = null, continuousUrl = null;
const clearContinuousPreview = () => {
  continuousJob?.abort(); continuousJob = null; el('continuous-start').disabled = false;
  const video = el('continuous-video');
  if(continuousUrl) { video.pause(); video.removeAttribute('src'); video.load(); URL.revokeObjectURL(continuousUrl); }
  video.hidden = true; continuousUrl = null;
};
el('continuous-cancel').onclick = () => { clearContinuousPreview(); el('continuous-status').textContent = 'Preview cancelled.'; };
el('device').addEventListener('change', clearContinuousPreview);
el('token').addEventListener('change', clearContinuousPreview);
window.addEventListener('pagehide', clearContinuousPreview);
el('continuous-start').onclick = async () => {
  const selected = el('device').value, beginTime = Date.parse(el('continuous-time').value) / 1000;
  if(!selected || !el('continuous-consent').checked || !Number.isSafeInteger(beginTime)) {
    el('continuous-status').textContent = 'Select a camera and recording time, then agree to retrieve private footage.'; return;
  }
  clearContinuousPreview(); const job = continuousJob = new AbortController();
  el('continuous-consent').checked = false; el('continuous-start').disabled = true;
  el('continuous-status').textContent = 'Checking the recording interval and retrieving ten seconds...';
  try {
    const response = await fetch('api/cameras/' + encodeURIComponent(selected) + '/continuous-recording-trial', {
      method: 'POST', headers: { Authorization: 'Bearer ' + el('token').value, 'Content-Type': 'application/json' },
      body: JSON.stringify({ consentPrivateMedia: true, beginTime }), signal: job.signal, cache: 'no-store'
    });
    if(!response.ok) {
      const failure = await response.json().catch(() => ({}));
      throw Error('Preview unavailable' + (failure.stage ? ' (' + failure.stage + ')' : '') + '.');
    }
    const blob = await response.blob();
    if(job.signal.aborted || continuousJob !== job || selected !== el('device').value) return;
    continuousUrl = URL.createObjectURL(blob); el('continuous-video').src = continuousUrl; el('continuous-video').hidden = false;
    el('continuous-status').textContent = 'Preview ready. Use the player to watch the retrieved recording.';
  } catch(error) { if(continuousJob === job) el('continuous-status').textContent = job.signal.aborted ? 'Preview cancelled.' : error.message; }
  finally { if(continuousJob === job) { continuousJob = null; el('continuous-start').disabled = false; } }
};
action('index-start', async () => {
  const selected = el('device').value;
  if(indexJob || !selected || !el('index-consent').checked) throw Error('Select one C31 and confirm index-test consent.');
  const job = new AbortController(); indexJob = job; el('index-start').disabled = true;
  el('index-status').textContent = 'Checking the recent index once. No footage is downloaded.';
  try {
    const response = await fetch('api/cameras/' + encodeURIComponent(selected) + '/recording-index-trial', {
      method:'POST', headers:{Authorization:'Bearer ' + el('token').value,'Content-Type':'application/json'},
      body:JSON.stringify({consentReadRecordingIndex:true}), cache:'no-store', signal:job.signal });
    const result = await response.json();
    if(job.signal.aborted || el('device').value !== selected) return;
    if(!response.ok) throw Error('Index test did not complete: ' + (['admission','busy','cancelled','timeout','malformed','session'].includes(result.stage) ? result.stage : 'session') + '. A failed test does not mean there are no recordings.');
    el('index-status').textContent = 'Index reply: ' + result.outcome + '. Valid intervals: ' + result.valid +
      ', invalid intervals: ' + result.invalid + ', intervals in the requested window: ' + result.overlapping +
      '. This does not confirm that recordings can be played. Please share only this summary, without device details.';
  } catch(error) { el('index-status').textContent = job.signal.aborted ? 'Index test cancelled.' : error.message + ' If it failed, share only the recording_index_trial_failed log line.'; }
  finally { if(indexJob === job) indexJob = null; el('index-start').disabled = false; el('index-consent').checked = false; }
});
action('nvr-state-test', async () => {
  const selected = el('device').value;
  if(!selected || !el('nvr-state-consent').checked) throw Error('Select one camera and confirm read-state consent.');
  if(nvrJob || doorbellJob || cloudJob) return;
  const job = nvrJob = new AbortController();
  el('nvr-test').disabled = true; el('nvr-state-test').disabled = true; el('device').disabled = true;
  el('nvr-status').textContent = 'Connecting and reading settings. This may take up to 45 seconds, followed by connection cleanup.';
  try {
    const result = await fetch('api/cameras/' + encodeURIComponent(selected) + '/nvr-state-trial', {
      method: 'POST', signal: job.signal, cache: 'no-store',
      headers: { Authorization: 'Bearer ' + el('token').value, 'Content-Type': 'application/json' },
      body: JSON.stringify({ consentReadState: true }) });
    const value = await result.json();
    if(!result.ok) throw Error(value.error || 'NVR state test failed.');
    const modes = { 0: 'Away', 1: 'Home', 2: 'Schedule', 3: 'Custom 1', 4: 'Custom 2', 5: 'Custom 3', 47: 'Geofencing', 63: 'Disarmed' };
    el('nvr-status').textContent = 'Configured guard mode' + (value.configuredGuardModeSource === 'inventory' ? ' (cloud inventory)' : ' (local query)') + ': ' + (modes[value.configuredGuardMode] || 'Unknown') +
      '\\nCurrent guard mode: ' + (modes[value.effectiveGuardMode] || 'Unknown') +
      '\\nCamera power: ' + (value.cameraPower || 'Unknown') +
      '\\nUnknown means this read returned no value or an unrecognised one.' +
      '\\nCloud inventory is checked during this test. It is not local confirmation. The effective-mode sensor uses separate reported updates.' +
      '\\nCompare these readings with the Eufy app. No settings were changed.';
  } catch(error) { el('nvr-status').textContent = job.signal.aborted ? 'NVR test cancelled.' : error.message + ' Please send only the nvr_state_trial_failed log line if it failed.'; }
  finally { nvrJob = null; el('nvr-test').disabled = false; el('nvr-state-test').disabled = false; el('device').disabled = false; }
});
function clearGeneralClip() {
  if(generalClip) URL.revokeObjectURL(generalClip);
  generalClip = null; el('general-download').removeAttribute('href'); el('general-download').hidden = true;
}
function cancelGeneral() {
  el('general-pin').value = ''; el('general-consent').checked = false;
  if(generalJob) generalJob.abort();
  clearGeneralClip();
}
function generalControls(busy) {
  trialGeneralBusy = busy;
  if(busy) {
    generalDisabled = new Map();
    for(const button of document.querySelectorAll('button')) {
      if(['general-cancel','trial-siren-stop','nvr-power-cancel','nvr-guard-cancel'].includes(button.id)) continue;
      generalDisabled.set(button, button.disabled); button.disabled = true;
    }
    for(const id of ['device','general-pin','general-consent']) { const input = el(id); if(!generalDisabled.has(input)) generalDisabled.set(input, input.disabled); input.disabled = true; }
  } else if(generalDisabled) {
    for(const [input, disabled] of generalDisabled) input.disabled = disabled;
    generalDisabled = null;
  }
  syncTrialControls();
}
const generalMessages = {
  admission: 'This trial is unavailable. Check the owner account and app option. Try again shortly. The gateway refreshes this on its own.',
  reconnect_required: 'The saved sign-in has no video identity. Use the separate Sign in again for video test action if you want to prepare it now.',
  busy: 'Finish other camera activity before testing.', cooldown: 'Wait at least 60 seconds after the previous PIN request.',
  locked: 'The advisory PIN attempt limit has been reached. No further PIN was sent.',
  preflight_required: 'This camera needs a start command that this trial does not send.', preflight: 'The camera preparation check could not be completed.',
  inventory: 'Camera ownership or portal video support could not be confirmed.', binding: 'The camera or account changed during the test. The clip was discarded.',
  pin: 'Eufy did not confirm the PIN request. Pause before trying again.', sign: 'The video service did not provide a usable session.',
  budget: 'Preparation or the final camera check took too long.', join: 'The video connection could not be opened.',
  call: 'The camera call did not complete.', turn: 'The video relay did not meet the requirements for this trial.',
  offer: 'The camera did not offer a supported video stream.', peer: 'The video connection did not complete.',
  video: 'The trial did not produce a valid private clip.', cancelled: 'Video test cancelled.', deadline: 'The video test took too long.', shutdown: 'The gateway stopped the video test.'
};
const prepareMessages = {
  idle: 'No video identity is bound. Sign-in preparation is optional.',
  'signing-in': 'Signing in. The gateway is paused. Keep this page open to check progress.',
  'authentication-required': 'Complete the CAPTCHA or email code in Open web UI, then return here.',
  ready: 'Video identity ready. This does not confirm playable video. The PIN and clip consent are still required.',
  'identity-unavailable': 'Sign-in completed without a usable video identity. Wait ten minutes before another preparation attempt.',
  failed: 'Sign-in preparation failed. Restart the gateway and complete any authentication in Open web UI.'
};
function showPreparation(state) {
  if(!Object.hasOwn(prepareMessages, state)) throw Error('Unknown preparation status.');
  const wasBusy = prepareBusy;
  prepareBusy = ['signing-in','authentication-required','failed'].includes(state);
  el('general-prepare-status').textContent = prepareMessages[state];
  if(state !== 'idle') el('general-prepare-consent').checked = false;
  if(wasBusy !== prepareBusy) generalControls(prepareBusy);
  el('general-prepare').disabled = prepareBusy || !el('general-prepare-consent').checked;
  el('general-prepare-consent').disabled = prepareBusy;
}
async function preparationRequest(serial, method = 'GET') {
  return fetch('api/cameras/' + encodeURIComponent(serial) + '/general-rtc-prepare', {
    method, cache: 'no-store', headers: { Authorization: 'Bearer ' + el('token').value,
      ...(method === 'POST' ? { 'Content-Type': 'application/json' } : {}) },
    ...(method === 'POST' ? { body: JSON.stringify({ consent: true }) } : {})
  });
}
async function pollPreparation(serial, generation) {
  try {
    const result = await preparationRequest(serial);
    if(!result.ok) throw Error('Preparation status unavailable.');
    const value = await result.json();
    if(generation !== prepareGeneration) return;
    showPreparation(value.state);
    if(['signing-in','authentication-required'].includes(value.state)) {
      preparePoll = setTimeout(() => { void pollPreparation(serial, generation); }, 1500);
    }
  } catch {
    if(generation !== prepareGeneration) return;
    el('general-prepare-status').textContent = 'Status unavailable. The sign-in may still be running. Reopen this page to check it. No second sign-in was sent.';
  }
}
el('general-prepare-consent').onchange = () => {
  el('general-prepare').disabled = prepareBusy || !el('general-prepare-consent').checked;
};
el('general-prepare').onclick = async () => {
  const serial = el('device').value;
  if(prepareBusy || !serial || !el('general-prepare-consent').checked) return;
  if(generalJob || activeTrialSerial !== null || nvrJob || doorbellJob || cloudJob || cloudLoadJob || indexJob || motionJob || lockStatusJob || nvrPowerJob || nvrGuardJob || poll || stream) {
    el('general-prepare-status').textContent = 'Finish other camera activity before signing in.'; return;
  }
  const generation = ++prepareGeneration;
  el('general-prepare-consent').checked = false;
  showPreparation('signing-in');
  try {
    const response = await preparationRequest(serial, 'POST');
    if(!response.ok) {
      showPreparation('idle');
      el('general-prepare-status').textContent = response.status === 409
        ? 'Preparation refused. Finish background activity or wait ten minutes after the last attempt. No new sign-in was started.'
        : 'Preparation refused. Check the experimental option, API token and selected owner camera.';
      return;
    }
  } catch {}

  // A lost POST response is reconciled only with status reads, never another login request.
  if(generation === prepareGeneration) await pollPreparation(serial, generation);
};
el('device').addEventListener('change', () => {
  el('general-prepare-consent').checked = false;
  el('general-prepare').disabled = true;
  clearTimeout(preparePoll); preparePoll = null;
  const generation = ++prepareGeneration, serial = el('device').value;
  if(serial) void pollPreparation(serial, generation);
});
window.addEventListener('pagehide', () => {
  ++prepareGeneration; clearTimeout(preparePoll); preparePoll = null;
  el('general-prepare-consent').checked = false;
});
el('general-https').hidden = location.protocol === 'https:';
el('device').addEventListener('change', cancelGeneral);
window.addEventListener('pagehide', cancelGeneral);
action('general-cancel', async () => { cancelGeneral(); });
action('general-run', async () => {
  const selected = el('device').value, pin = el('general-pin').value;
  el('general-pin').value = '';
  if(generalJob || activeTrialSerial !== null || nvrJob || doorbellJob || cloudJob || cloudLoadJob || indexJob || motionJob || lockStatusJob || nvrPowerJob || nvrGuardJob || poll || stream) {
    el('general-status').textContent = generalMessages.busy; return;
  }
  if(!selected || !el('general-consent').checked || pin.length < 1 || pin.length > 32 || [...pin].some(c => c.charCodeAt(0) < 32 || c.charCodeAt(0) > 126)) {
    el('general-status').textContent = 'Select one camera, enter the live-view PIN and confirm consent.'; return;
  }
  clearGeneralClip();
  const job = generalJob = new AbortController(); generalControls(true);
  el('general-consent').checked = false;
  let failure = generalMessages.video;
  el('general-status').textContent = 'Preparing and checking one private clip. This can take about three minutes.';
  try {
    const result = await fetch('api/cameras/' + encodeURIComponent(selected) + '/general-rtc-trial', {
      method: 'POST', signal: job.signal, cache: 'no-store', headers: { Authorization: 'Bearer ' + el('token').value, 'Content-Type': 'application/json' },
      body: JSON.stringify({ consent: true, pin }) });
    if(!result.ok) {
      const value = await result.json();
      if(Object.prototype.hasOwnProperty.call(generalMessages, value.stage)) failure = generalMessages[value.stage];
      throw Error('Video test failed');
    }
    if(result.headers.get('content-type') !== 'video/mp4' || !result.body) throw Error('Invalid clip');
    const reader = result.body.getReader(), chunks = []; let size = 0;
    try {
      for(;;) { const next = await reader.read(); if(next.done) break; size += next.value.byteLength;
        if(size > 32 * 1024 * 1024) throw Error('Clip limit'); chunks.push(next.value); }
    } finally { await reader.cancel().catch(() => {}); }
    if(job.signal.aborted) return;
    generalClip = URL.createObjectURL(new Blob(chunks, { type: 'video/mp4' }));
    el('general-download').href = generalClip; el('general-download').hidden = false;
    el('general-status').textContent = 'Private clip ready. Does it play and show the selected camera? Keep it private.';
  } catch { el('general-status').textContent = job.signal.aborted ? generalMessages.cancelled : failure; }
  finally { if(generalJob === job) { generalJob = null; generalControls(false); el('general-pin').value = ''; el('general-consent').checked = false; } }
});
action('doorbell-stop', async () => { if(doorbellJob) doorbellJob.abort(); });
action('doorbell-test', async () => {
  const selected = el('device').value;
  if(!selected || !el('doorbell-consent').checked) throw Error('Select one standalone doorbell and confirm private video consent.');
  if(doorbellJob || nvrJob || cloudJob) return;
  const job = doorbellJob = new AbortController();
  if(doorbellClip) URL.revokeObjectURL(doorbellClip);
  doorbellClip = null; el('doorbell-video').removeAttribute('src');
  el('doorbell-video').hidden = true; el('doorbell-download').hidden = true;
  el('doorbell-test').disabled = true; el('device').disabled = true;
  el('doorbell-status').textContent = 'Connecting and checking a ten-second private clip. This may take up to 90 seconds.';
  try {
    const result = await fetch('api/cameras/' + encodeURIComponent(selected) + '/doorbell-video-trial', {
      method: 'POST', signal: job.signal, cache: 'no-store',
      headers: { Authorization: 'Bearer ' + el('token').value, 'Content-Type': 'application/json' },
      body: JSON.stringify({ consentPrivateMedia: true }) });
    if(!result.ok) { const value = await result.json(); throw Error(value.error || 'Doorbell video test failed.'); }
    const clip = await result.blob();
    if(clip.size > 32 * 1024 * 1024) throw Error('The private clip exceeded the test limit.');
    doorbellClip = URL.createObjectURL(clip);
    el('doorbell-video').src = doorbellClip; el('doorbell-video').hidden = false;
    el('doorbell-download').href = doorbellClip; el('doorbell-download').hidden = false;
    el('doorbell-status').textContent = 'Clip received. Does it play and show the selected doorbell? This result does not enable normal live view. Keep the clip private.';
  } catch(error) { el('doorbell-status').textContent = job.signal.aborted ? 'Doorbell test cancelled.' : error.message + ' Please send only the doorbell_rtc_trial_failed log line if it failed.'; }
  finally { doorbellJob = null; el('doorbell-test').disabled = false; el('device').disabled = false; }
});
function cloudControls(busy) {
  trialCloudBusy = busy; syncTrialControls();
  for(const id of ['cloud-list','cloud-month','cloud-test','cloud-date','cloud-record']) el(id).disabled = busy;
  for(const id of ['device','load']) el(id).disabled = busy || activeTrialSerial !== null || !!nvrJob || !!doorbellJob;
}
function clearCloudClip() {
  if(cloudClip) URL.revokeObjectURL(cloudClip);
  cloudClip = null; el('cloud-video').removeAttribute('src'); el('cloud-video').hidden = true; el('cloud-download').hidden = true;
}
function calendarInput() {
  const month = el('cloud-date').value.slice(0,7), serial = el('device').value;
  if(!serial || !/^\\d{4}-(0[1-9]|1[0-2])$/.test(month)) return null;
  const year = Number(month.slice(0,4)), index = Number(month.slice(5))-1;
  if(year < 2000 || year > 2100) return null;
  const offset = -new Date(year,index,1).getTimezoneOffset()*60 || 0;
  return { serial, month, offset, key: serial + '|' + month + '|' + offset,
    length: new Date(Date.UTC(year,index+1,0)).getUTCDate() };
}
function clearCalendar() {
  cloudCalendarKey = null; el('cloud-calendar').textContent = '';
}
function resetCloud() {
  cloudGeneration++;
  if(cloudJob) cloudJob.abort(); if(cloudLoadJob) cloudLoadJob.abort();
  cloudJob = null; cloudLoadJob = null; cloudSelection = null;
  cloudControls(false); clearCloudClip(); el('cloud-consent').checked = false;
  el('cloud-record').replaceChildren(new Option('Load a day first', ''));
  el('cloud-status').textContent = 'No cloud recording selected.';
  if(cloudCalendarKey !== (calendarInput() || {}).key) clearCalendar();
}
el('cloud-date').value = new Date(Date.now() - new Date().getTimezoneOffset()*60000).toISOString().slice(0,10);
el('device').addEventListener('change', resetCloud);
el('cloud-date').addEventListener('change', resetCloud);
el('cloud-record').addEventListener('change', () => { clearCloudClip(); el('cloud-consent').checked = false; });
action('cloud-stop', async () => { if(cloudJob) cloudJob.abort(); if(cloudLoadJob) cloudLoadJob.abort(); });
action('cloud-month', async () => {
  if(cloudJob || cloudLoadJob || nvrJob || doorbellJob || activeTrialSerial !== null) return;
  const input = calendarInput();
  if(!input) throw Error('Select one camera and a month from 2000 to 2100.');
  resetCloud();
  const generation = cloudGeneration, job = cloudLoadJob = new AbortController();
  const current = () => generation === cloudGeneration && !job.signal.aborted;
  let failure = 'Cloud calendar unavailable. No recordings have been changed.';
  cloudControls(true); el('cloud-calendar').textContent = 'Loading unconfirmed cloud calendar hints.';
  try {
    const params = new URLSearchParams({ month: input.month, offset: String(input.offset) });
    const result = await fetch('api/cameras/' + encodeURIComponent(input.serial) + '/cloud-calendar?' + params, {
      signal: job.signal, cache:'no-store', headers: { Authorization:'Bearer ' + el('token').value } });
    if(!current()) return;
    if(!result.ok) { failure = result.status === 401 ? 'Cloud calendar needs the API token.'
      : result.status === 409 ? 'Enable the experimental cloud recording option first.'
      : 'Cloud calendar unavailable. No recordings have been changed.'; throw Error(); }
    const value = await result.json();
    if(!current()) return;
    if(!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length !== 2
      || Object.keys(value).some(key => key !== 'month' && key !== 'days')
      || value.month !== input.month || !Array.isArray(value.days) || value.days.length > input.length
      || value.days.some((day,index) => !Number.isInteger(day) || day < 1 || day > input.length
        || index > 0 && day <= value.days[index-1])) { failure = 'Cloud calendar returned invalid hints.'; throw Error(); }
    if(!current()) return;
    cloudCalendarKey = input.key;
    el('cloud-calendar').textContent = value.days.length
      ? 'Calendar hints, not playable recordings, unconfirmed on hardware: ' + value.days.join(', ')
      : 'No cloud dates listed. Calendar hints are unconfirmed on hardware.';
  } catch {
    if(generation === cloudGeneration) el('cloud-calendar').textContent = job.signal.aborted
      ? 'Cloud calendar cancelled.' : failure;
  } finally {
    if(generation === cloudGeneration) { cloudLoadJob = null; cloudControls(false); }
  }
});
action('cloud-list', async () => {
  if(cloudJob || cloudLoadJob || nvrJob || doorbellJob || activeTrialSerial !== null) return;
  const serial = el('device').value, day = el('cloud-date').value;
  if(!serial || !/^\\d{4}-\\d{2}-\\d{2}$/.test(day)) throw Error('Select one camera and a recording day.');
  resetCloud();
  const generation = cloudGeneration, job = cloudLoadJob = new AbortController();
  const start = new Date(day + 'T00:00:00'), end = new Date(start); end.setDate(end.getDate()+1);
  const query = { startTime: start.getTime()/1000, endTime: end.getTime()/1000, timezoneOffset: -start.getTimezoneOffset()*60 };
  cloudControls(true); el('cloud-status').textContent = 'Loading existing cloud recording metadata.';
  try {
    const params = new URLSearchParams({ start: query.startTime, end: query.endTime, timezone_offset: query.timezoneOffset, count: 1000 });
    const result = await fetch('api/cameras/' + encodeURIComponent(serial) + '/cloud-history?' + params, {
      signal: job.signal, cache: 'no-store', headers: { Authorization: 'Bearer ' + el('token').value } });
    if(!result.ok) throw Error(result.status === 409 ? 'Configure a gateway API token to read cloud history.'
      : result.status === 401 ? 'Enter the gateway API token to read cloud history.'
      : 'Cloud history returned HTTP ' + result.status + '.');
    const value = await result.json();
    if(generation !== cloudGeneration || job.signal.aborted) return;
    if(!Array.isArray(value.records) || value.records.length > 1000) throw Error('Cloud history did not return a valid list.');
    const records = value.records.filter(row => row.hasCloudMedia === true && typeof row.id === 'string' && row.id.length <= 128 && Number.isSafeInteger(row.startTime));
    cloudSelection = { serial, query, records };
    el('cloud-record').replaceChildren(new Option(records.length ? 'Choose one recording' : 'No cloud recordings for this day', ''));
    for(const row of records) el('cloud-record').add(new Option(new Date(row.startTime*1000).toLocaleString(), row.id));
    el('cloud-status').textContent = records.length ? 'Choose one recording and confirm private-video consent.' : 'No cloud recordings returned. Local HomeBase recordings are separate.';
  } catch(error) { if(generation === cloudGeneration) el('cloud-status').textContent = job.signal.aborted ? 'Cloud history cancelled.' : error.message; }
  finally { if(generation === cloudGeneration) { cloudLoadJob = null; cloudControls(false); } }
});
action('cloud-test', async () => {
  if(cloudJob || cloudLoadJob || nvrJob || doorbellJob || activeTrialSerial !== null) return;
  const selection = cloudSelection, recordId = el('cloud-record').value;
  if(!selection || selection.serial !== el('device').value || !selection.records.some(row => row.id === recordId) || !el('cloud-consent').checked) {
    throw Error('Select one existing recording and confirm private-video consent.');
  }
  const generation = cloudGeneration, job = cloudJob = new AbortController();
  clearCloudClip(); cloudControls(true); el('cloud-status').textContent = 'Downloading and checking the private video preview. This may take up to 95 seconds.';
  try {
    const result = await fetch('api/cameras/' + encodeURIComponent(selection.serial) + '/cloud-recording-trial', {
      method: 'POST', signal: job.signal, cache: 'no-store',
      headers: { Authorization: 'Bearer ' + el('token').value, 'Content-Type': 'application/json' },
      body: JSON.stringify({ consentPrivateMedia: true, recordId, ...selection.query }) });
    if(!result.ok) { const value = await result.json(); throw Error(value.error || 'Cloud recording test failed.'); }
    const clip = await result.blob();
    if(generation !== cloudGeneration || job.signal.aborted) return;
    if(clip.size > 32*1024*1024) throw Error('The private preview exceeded the test limit.');
    cloudClip = URL.createObjectURL(clip);
    el('cloud-video').src = cloudClip; el('cloud-video').hidden = false;
    el('cloud-download').href = cloudClip; el('cloud-download').hidden = false;
    el('cloud-status').textContent = 'Preview checked. Does it play and show the selected recording? Keep footage private.';
  } catch(error) { if(generation === cloudGeneration) el('cloud-status').textContent = job.signal.aborted ? 'Cloud preview cancelled.' : error.message + ' Please send only the cloud_recording_trial_failed line if it failed.'; }
  finally { if(generation === cloudGeneration) { cloudJob = null; cloudControls(false); } }
});
window.addEventListener('pagehide', () => { resetCloud(); clearCalendar(); abortStream(); if(nvrJob) nvrJob.abort(); if(nvrClip) URL.revokeObjectURL(nvrClip); if(doorbellJob) doorbellJob.abort(); if(doorbellClip) URL.revokeObjectURL(doorbellClip); });
syncTrialControls();
</script></html>`;
}
