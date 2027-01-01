/**
 * Renders the guided diagnostic on the gateway's authenticated Diagnostics page.
 *
 * The browser keeps the selected device and temporary video private. Only an
 * explicit download exports a report built from closed, identifier-free fields.
 */

import { guidedRecommendations } from "./guided-recommendations.js";
import { getLogIdentity } from "../logging.js";

/** Render the guided device list, test controls and redacted report preview. */
export function guidedDiagnosticsPanel(): string {
  return `<section id="guided" aria-labelledby="guided-heading">
<style>
#guided{margin:24px 0;border:1px solid #cfdcd7;border-radius:14px;padding:20px;color:#172a25;background:#f8fbf9}
#guided button{border:1px solid #146557;border-radius:8px;color:#124f45;background:white;cursor:pointer}
#guided button[aria-pressed=true],#guided .guided-primary{color:white;background:#146557}
#guided button:disabled{opacity:.6;cursor:default}
#guided-list article{display:flex;gap:12px;align-items:center;justify-content:space-between;border-top:1px solid #dce6e0;padding:12px 0}
#guided-list p{margin:4px 0;color:#455d53}#guided-list h3{margin:16px 0 8px}
#guided input[type=text]{box-sizing:border-box;max-width:100%;width:330px}
#guided video{width:100%;max-height:18rem;background:#172a25}
#guided-report{max-height:20rem;overflow:auto}#guided-error{color:#9c321b}
</style>
<h2 id="guided-heading">Device diagnostics</h2>
<p id="guided-intro">Load your devices to see which checks are available.</p>
<div id="guided-tabs" hidden>
<button id="guided-evidence" type="button" aria-pressed="true">Recommended checks</button>
<button id="guided-requested" type="button" aria-pressed="false">Requested report</button>
<button id="guided-all" type="button" aria-pressed="false">All devices</button>
</div>
<div id="guided-request" hidden>
<label><input id="guided-request-confirmed" type="checkbox"> I've been asked to send a report or provide evidence.</label>
</div>
<div id="guided-list"></div>
<p><a href="https://github.com/mscodemonkey/eufy-mega-security/blob/main/docs/PRIVATE_DIAGNOSTICS.md#run-a-guided-device-check">How to run a guided device check</a></p>
<div id="guided-selected" hidden>
<h3 id="guided-title"></h3>
<p id="guided-instructions"></p>
<div id="guided-test" hidden>
<label for="guided-issue">GitHub issue (optional)
<input id="guided-issue" type="text" placeholder="Issue number or link" autocomplete="off"></label>
<label for="guided-integration">EMS integration version (optional)
<input id="guided-integration" type="text" placeholder="Installed version in Home Assistant" autocomplete="off"></label>
<fieldset id="guided-e50" hidden>
<legend>Optional checks in the Eufy app</legend>
<p>EMS will check the last reported motion setting automatically when you review the report.</p>
<p>Use the same account as EMS and the E50 you selected here. Find a recent clip from this camera in Events and try to play it.</p>
<label for="guided-e50-recording">What happened with the recording?</label>
<select id="guided-e50-recording">
<option value="skipped">Skip this check</option>
<option value="played">It appeared and played</option>
<option value="visible_no_playback">It appeared but would not play</option>
<option value="missing">I could not find a recent recording</option>
</select>
<p>If you're happy to test motion detection, note its current setting in the Eufy app. Change it briefly, reopen the setting to check the change stuck, then restore the original setting and check it. Motion alerts may pause briefly while it's off.</p>
<label for="guided-e50-motion">What happened with motion detection?</label>
<select id="guided-e50-motion">
<option value="skipped">Skip this check</option>
<option value="changed_and_restored">The change stuck and I restored the original setting</option>
<option value="did_not_change">The setting was available but the change did not stick</option>
<option value="unavailable">The setting was missing or disabled</option>
<option value="restore_unverified">I could not confirm the original setting was restored</option>
</select>
</fieldset>
<fieldset id="guided-hls" hidden>
<legend>What you saw in Home Assistant</legend>
<label for="guided-hls-picture">Did the first live picture appear?</label>
<select id="guided-hls-picture">
<option value="">Choose an observation</option>
<option value="visible">Yes</option>
<option value="not_visible">No</option>
<option value="unknown">I can't tell</option>
</select>
<label for="guided-hls-gap">After the first picture, did video freeze or disappear?</label>
<select id="guided-hls-gap">
<option value="">Choose if a picture appeared</option>
<option value="observed">Yes</option>
<option value="not_observed">No, I watched for at least 15 seconds after the first picture</option>
<option value="unknown">I can't tell</option>
</select>
<label for="guided-hls-audio">If there was a video gap, what happened to the audio during it?</label>
<select id="guided-hls-audio">
<option value="">Choose if there was a video gap</option>
<option value="continued">I heard audio continue</option>
<option value="interrupted">Audible sound dropped out</option>
<option value="unknown">Audio was muted, inaudible, or I can't tell</option>
</select>
</fieldset>
<fieldset id="guided-pan" hidden>
<legend>Pan and tilt observations in Home Assistant</legend>
<p>Keep the current account and settings. If either device is shared with you, including as an administrator, only check whether live video appears.</p>
<label for="guided-pan-account">Does the EMS account own both the camera and HomeBase?</label>
<select id="guided-pan-account">
<option value="">Choose an observation</option>
<option value="owner">Yes, it owns both</option>
<option value="shared">At least one device is shared with the account</option>
<option value="unknown">I can't confirm ownership of both</option>
</select>
<label for="guided-pan-picture">Did the camera's usual live view show a picture?</label>
<select id="guided-pan-picture">
<option value="">Choose an observation</option>
<option value="visible">Yes</option>
<option value="not_visible">No</option>
<option value="unknown">I didn't check or couldn't tell</option>
</select>
<div id="guided-pan-owner" hidden>
<p>Keep live video playing. Only run a movement test if you've been asked to do it and the direction buttons are already available on the camera's device page under Settings &gt; Devices &amp; services &gt; Eufy Mega Security. Note the original framing, then press one direction button once. If the click fails, check the camera in Eufy before any further movement. If the view changed, restore the original framing in Eufy and check it.</p>
<label for="guided-pan-direction">What happened with the direction test?</label>
<select id="guided-pan-direction">
<option value="">Choose an observation</option>
<option value="unavailable">The direction buttons were unavailable</option>
<option value="skipped">I didn't press a button</option>
<option value="pressed">I pressed one button and saw no error</option>
<option value="error">I pressed one button and saw an error</option>
</select>
<div id="guided-pan-attempt" hidden>
<label for="guided-pan-movement">Did the camera move after the click?</label>
<select id="guided-pan-movement">
<option value="">Choose an observation</option>
<option value="moved">Yes</option>
<option value="did_not_move">No</option>
<option value="unknown">I couldn't tell</option>
</select>
<div id="guided-pan-restore" hidden>
<label for="guided-pan-restoration">Was the original framing restored?</label>
<select id="guided-pan-restoration">
<option value="">Choose an observation</option>
<option value="restored">Yes, I verified it</option>
<option value="not_restored">No</option>
<option value="unknown">I couldn't verify it</option>
</select>
</div>
</div>
</div>
</fieldset>
<p id="guided-error" role="alert"></p>
<button class="guided-primary" id="guided-run" type="button">Start live picture check</button>
<button id="guided-skip" type="button">Skip this check</button>
<button id="guided-cancel" type="button" hidden>Cancel check</button>
<p id="guided-result" role="status" aria-live="polite"></p>
<video id="guided-video" controls muted playsinline hidden></video>
<div id="guided-observation" hidden>
<p>Play the clip. Could you see the camera's picture?</p>
<button id="guided-picture" type="button">Yes</button>
<button id="guided-no-picture" type="button">No</button>
<button id="guided-cant-tell" type="button">I can't tell</button>
</div>
<div id="guided-export" hidden>
<h4>Review your redacted report</h4>
<pre id="guided-report"></pre>
<p>Email subject <strong id="guided-subject"></strong></p>
<button id="guided-download" type="button">Download redacted report</button>
</div>
</div>
</div>
</section>`;
}

/** Run the guided browser workflow through the page's shared authenticated client. */
export function guidedDiagnosticsScript(): string {
  const version = getLogIdentity().version.replace(/[^A-Za-z0-9.+-]/g, "");
  return `
const guidedGatewayVersion = ${JSON.stringify(version)};
const guidedRecommendations = ${JSON.stringify(guidedRecommendations)};
let guidedSelected = null, guidedReport = null, guidedMode = 'recommended';
let guidedJob = null, guidedPreview = null, guidedPreviewWait = null, guidedStartup = null;
function guidedIssueNumber(raw) {
  const text = raw.trim();
  if(!text) return null;
  const plain = /^#?([1-9][0-9]{0,10})$/.exec(text);
  if(plain) return Number(plain[1]);
  try {
    const link = new URL(text);
    const match = /^\\/mscodemonkey\\/eufy-mega-security\\/issues\\/([1-9][0-9]{0,10})\\/?$/i.exec(link.pathname);
    if(link.origin === 'https://github.com' && !link.username && !link.password && match) return Number(match[1]);
  } catch {}
  throw Error('Enter an EMS GitHub issue number or issue link.');
}
function guidedVersion(raw) {
  const text = raw.trim();
  if(!text) return null;
  if(/^v?[0-9]{1,4}(?:\\.[0-9]{1,4}){2}$/.test(text)) return text.replace(/^v/, '');
  throw Error('Enter the installed EMS integration version, or leave it blank.');
}
function guidedClearVideo() {
  const video = el('guided-video');
  guidedPreviewWait = null;
  guidedStartup = null;
  video.hidden = true;
  el('guided-observation').hidden = true;
  if(guidedPreview) {
    video.removeAttribute('src');
    video.load();
    URL.revokeObjectURL(guidedPreview);
    guidedPreview = null;
  }
}
function guidedSetRunning(running) {
  el('guided-run').disabled = running;
  el('guided-skip').disabled = running;
  el('guided-cancel').hidden = !running;
}
function guidedInvalidate() {
  guidedJob?.abort();
  guidedJob = null;
  guidedReport = null;
  guidedClearVideo();
  guidedSetRunning(false);
  el('guided-export').hidden = true;
  el('guided-result').textContent = '';
  el('guided-error').textContent = '';
}
function guidedIsC30(target) {
  return ['T85D0', 'T85D0C', 'T85D0111'].includes(target.model);
}
function guidedRecommendation(target) {
  return guidedRecommendations.find(item => item.issue === target.recommendedIssue && item.camera === target.model);
}
function guidedIsE50(target) {
  return target?.model === 'T8180' && guidedRecommendation(target)?.issue === 839;
}
function guidedRecommendedCheck(target) {
  const recommendation = guidedRecommendation(target);
  return recommendation && (target.streamSupported || guidedIsE50(target)
    || recommendation.issue === 635 || recommendation.issue === 719);
}
function guidedUpdatePanFields() {
  const owner = el('guided-pan-account').value === 'owner' && el('guided-pan-picture').value === 'visible';
  el('guided-pan-owner').hidden = !owner;
  if(!owner) el('guided-pan-direction').value = '';
  const attempted = ['pressed', 'error'].includes(el('guided-pan-direction').value);
  el('guided-pan-attempt').hidden = !attempted;
  if(!attempted) el('guided-pan-movement').value = '';
  const needsRestoration = ['moved', 'unknown'].includes(el('guided-pan-movement').value);
  el('guided-pan-restore').hidden = !needsRestoration;
  if(!needsRestoration) el('guided-pan-restoration').value = '';
}
function guidedCanRun(target) {
  if(!target) return false;
  if(guidedMode === 'recommended') return Boolean(guidedRecommendedCheck(target));
  return guidedMode === 'requested' && el('guided-request-confirmed').checked
    && (target.streamSupported || guidedIsE50(target));
}
function guidedClearSelection() {
  guidedInvalidate();
  guidedSelected = null;
  el('guided-selected').hidden = true;
}
function guidedSelect(target) {
  guidedInvalidate();
  guidedSelected = target;
  el('guided-selected').hidden = false;
  el('guided-title').textContent = target.name + ' (' + target.model + ')';
  const canRun = guidedCanRun(target);
  const e50 = guidedIsE50(target);
  const recommendation = guidedMode === 'recommended' || e50 ? guidedRecommendation(target) : undefined;
  const hls = recommendation?.issue === 1181;
  const pan = recommendation?.issue === 635;
  const s340 = recommendation?.issue === 719;
  el('guided-pan').hidden = !canRun || !pan;
  el('guided-pan-account').value = '';
  el('guided-pan-picture').value = '';
  guidedUpdatePanFields();
  el('guided-test').hidden = !canRun;
  el('guided-hls').hidden = !canRun || !hls;
  for(const id of ['guided-hls-picture', 'guided-hls-gap', 'guided-hls-audio']) el(id).value = '';
  el('guided-e50').hidden = !canRun || !e50;
  el('guided-e50-recording').value = 'skipped';
  el('guided-e50-motion').value = 'skipped';
  el('guided-run').textContent = hls ? 'Review Home Assistant live view report'
    : s340 ? 'Check inventory metadata'
    : e50 || pan ? 'Review diagnostic report' : 'Start live picture check';
  el('guided-skip').hidden = e50 || hls || pan || s340;
  el('guided-issue').value = recommendation ? '#' + recommendation.issue : '';
  el('guided-issue').readOnly = Boolean(recommendation);
  el('guided-instructions').textContent = canRun
    ? hls ? recommendation.purpose + ' In a separate Home Assistant tab, open this camera’s usual HLS live view with your existing settings. Check for the first live picture, then watch for at least 15 seconds after it appears. Fill in what you saw and heard below.'
    : e50 || pan || s340 ? recommendation.purpose : (recommendation ? recommendation.purpose + ' ' : '') +
      'The check opens a short video preview and may briefly wake the camera. Close any other viewers first. The report includes the result and leaves the video in your browser.'
    : guidedIsC30(target) ? 'Lock position is unverified because a fresh read is unavailable.'
    : target.streamSupported ? 'Use Requested report if you’ve been asked to run a check on this camera.'
    : 'EMS found this device. No guided check is available for this setup.';
  el('guided-selected').scrollIntoView({block:'nearest'});
}
function guidedDeviceRow(target) {
  const row = document.createElement('article');
  const detail = document.createElement('div');
  const name = document.createElement('strong');
  const description = document.createElement('p');
  const button = document.createElement('button');
  const canRun = guidedCanRun(target);
  const recommendation = guidedMode === 'recommended' || (canRun && guidedIsE50(target))
    ? guidedRecommendation(target) : undefined;
  name.textContent = target.name;
  description.textContent = recommendation
    ? recommendation.title + ' · #' + recommendation.issue + '. ' + recommendation.purpose
    : guidedIsC30(target) ? 'Lock position unverified' : canRun ? 'Live picture' : target.model;
  detail.append(name, description);
  button.type = 'button';
  button.textContent = canRun ? 'Test this device' : 'View details';
  button.onclick = () => guidedSelect(target);
  row.append(detail, button);
  return row;
}
function guidedRenderDevices() {
  const list = el('guided-list');
  const ready = targets.filter(guidedRecommendedCheck);
  const requested = guidedMode === 'requested';
  const confirmed = el('guided-request-confirmed').checked;
  list.replaceChildren();
  el('guided-tabs').hidden = !targets.length;
  el('guided-request').hidden = !targets.length || !requested;
  for(const [id, mode] of [['guided-evidence', 'recommended'], ['guided-requested', 'requested'], ['guided-all', 'all']]) {
    el(id).setAttribute('aria-pressed', String(guidedMode === mode));
  }
  const requestedDevices = confirmed ? targets.filter(target => target.streamSupported || guidedIsE50(target)) : [];
  const rows = guidedMode === 'all' ? targets : requested ? requestedDevices : ready;
  const intro = el('guided-intro');
  intro.hidden = Boolean(targets.length) && (guidedMode === 'all' || requested && rows.length > 0);
  intro.textContent = !targets.length ? 'The gateway returned no devices.'
    : requested ? confirmed ? 'None of your devices has a guided check. Follow the instructions in your request for other evidence.'
      : 'Use this section when the project has asked you to run a check.'
    : ready.length ? 'These checks help investigate known problems on the devices shown.'
      : 'There are no recommended checks for your setup right now.';
  for(const row of rows) list.append(guidedDeviceRow(row));
}
function guidedSwitchMode(mode) {
  guidedClearSelection();
  guidedMode = mode;
  el('guided-request-confirmed').checked = false;
  guidedRenderDevices();
}
function guidedReportId() {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), value => value.toString(16).padStart(2, '0')).join('');
}
function guidedReportFor(target, result, outcome, issue, integration) {
  const model = /^T[0-9A-Z-]{3,12}$/.test(target.model) ? target.model : 'unknown';
  const firmware = value => typeof value === 'string' && /^[0-9]{1,4}(?:\\.[0-9]{1,4}){1,4}$/.test(value) ? value : null;
  const inventory = result?.model === model ? result : null;
  const topology = ['direct', 'attached'].includes(inventory?.topology) ? inventory.topology : 'unknown';
  return {
    schema_version: 1, report_id: guidedReportId(), ...(issue === null ? {} : { issue_number: issue }),
    gateway_version: guidedGatewayVersion, integration_version: integration,
    device: { model, firmware: firmware(inventory?.firmware), topology,
      ...(topology === 'attached' ? {
        homebase_model: /^T[0-9A-Z-]{3,12}$/.test(inventory.parentModel) ? inventory.parentModel : null,
        homebase_firmware: firmware(inventory.parentFirmware)
      } : {}) },
    checks: [{ check: 'gateway_inventory', outcome, evidence: 'local_inventory' }],
  };
}
function guidedShowReport() {
  el('guided-report').textContent = JSON.stringify(guidedReport, null, 2);
  const issue = guidedReport.issue_number;
  el('guided-subject').textContent = issue ? 'EMS diagnostics for #' + issue : 'EMS diagnostics';
  el('guided-export').hidden = false;
}
function guidedStartupEvidence(value) {
  return ['lookup', 'start-not-sent', 'start-unacknowledged', 'start-acknowledged-no-video',
    'station-wait-timeout', 'start-rejected-low-power', 'video-without-output', 'output', 'unknown'].includes(value)
    ? { gateway_startup_boundary: value } : {};
}
function guidedPictureObservation(observation) {
  if(!guidedReport || !guidedPreview || el('guided-observation').hidden) return;
  guidedReport.checks.push({ check: 'live_picture', evidence: 'live_preview', observation,
    preview_wait_ms: guidedPreviewWait, ...guidedStartupEvidence(guidedStartup),
    outcome: observation === 'visible' ? 'passed' : observation === 'not_visible' ? 'failed' : 'inconclusive' });
  el('guided-observation').hidden = true;
  el('guided-result').textContent = observation === 'visible' ? 'You confirmed a picture in the short preview.'
    : observation === 'not_visible' ? 'You could not see a picture in the preview.' : 'Picture quality could not be confirmed.';
  guidedShowReport();
}
function guidedE50Checks() {
  const recording = el('guided-e50-recording').value;
  const motion = el('guided-e50-motion').value;
  const recordingOutcomes = { played: 'passed', visible_no_playback: 'failed', missing: 'inconclusive', skipped: 'skipped' };
  const motionOutcomes = { changed_and_restored: 'passed', did_not_change: 'failed', unavailable: 'unavailable', restore_unverified: 'inconclusive', skipped: 'skipped' };
  if(!Object.hasOwn(recordingOutcomes, recording) || !Object.hasOwn(motionOutcomes, motion)) {
    throw Error('Choose a result or skip each check.');
  }
  return [
    { check: 'e50_recording_access', evidence: 'eufy_app_observation', observation: recording, outcome: recordingOutcomes[recording] },
    { check: 'e50_motion_access', evidence: 'eufy_app_observation', observation: motion, outcome: motionOutcomes[motion] },
  ];
}
function guidedHlsChecks() {
  const picture = el('guided-hls-picture').value;
  const gap = picture === 'visible' ? el('guided-hls-gap').value : 'not_applicable';
  const audio = gap === 'observed' ? el('guided-hls-audio').value : 'not_applicable';
  const pictureOutcomes = { visible: 'passed', not_visible: 'failed', unknown: 'inconclusive' };
  const gapOutcomes = { observed: 'failed', not_observed: 'passed', unknown: 'inconclusive' };
  const audioOutcomes = { continued: 'passed', interrupted: 'failed', unknown: 'inconclusive' };
  if(!Object.hasOwn(pictureOutcomes, picture)
    || (picture === 'visible' && !Object.hasOwn(gapOutcomes, gap))
    || (gap === 'observed' && !Object.hasOwn(audioOutcomes, audio))) {
    throw Error('Choose an observation for the first picture and, if applicable, the video gap and audio.');
  }
  return [
    { check: 'hls_first_picture', evidence: 'home_assistant_hls_observation', observation: picture, outcome: pictureOutcomes[picture] },
    { check: 'hls_video_gap', evidence: 'home_assistant_hls_observation', observation: gap, outcome: gap === 'not_applicable' ? 'skipped' : gapOutcomes[gap] },
    { check: 'hls_audio_during_gap', evidence: 'home_assistant_hls_observation', observation: audio, outcome: audio === 'not_applicable' ? 'skipped' : audioOutcomes[audio] },
  ];
}
function guidedPanChecks() {
  const account = el('guided-pan-account').value;
  const picture = el('guided-pan-picture').value;
  const direction = account === 'owner' && picture === 'visible' ? el('guided-pan-direction').value : null;
  const attempted = direction === 'pressed' || direction === 'error';
  const movement = attempted ? el('guided-pan-movement').value : null;
  const restoration = movement === 'moved' || movement === 'unknown'
    ? el('guided-pan-restoration').value : null;
  const checks = [
    ['pan_ownership', account, { owner: 'passed', shared: 'unavailable', unknown: 'inconclusive' }],
    ['pan_live_picture', picture, { visible: 'passed', not_visible: 'failed', unknown: 'inconclusive' }],
    ['pan_direction_test', direction, { pressed: 'passed', error: 'failed', unavailable: 'unavailable', skipped: 'skipped' }],
    ['pan_movement', movement, { moved: 'passed', did_not_move: 'failed', unknown: 'inconclusive' }],
    ['pan_view_restoration', restoration, { restored: 'passed', not_restored: 'failed', unknown: 'inconclusive' }],
  ];
  return checks.map(([check, observation, outcomes]) => {
    if(observation !== null && !Object.hasOwn(outcomes, observation)) {
      throw Error('Choose a result for each visible pan and tilt question.');
    }
    return { check, evidence: 'home_assistant_user_observation', observation: observation ?? 'not_applicable',
      outcome: observation === null ? 'skipped' : outcomes[observation] };
  });
}
async function guidedRun(skip) {
  if(!guidedCanRun(guidedSelected) || guidedJob) return;
  guidedInvalidate();
  const e50 = guidedIsE50(guidedSelected);
  const recommendation = guidedMode === 'recommended' || e50 ? guidedRecommendation(guidedSelected) : undefined;
  const hls = recommendation?.issue === 1181;
  const pan = recommendation?.issue === 635 ? recommendation : null;
  const s340 = recommendation?.issue === 719 ? recommendation : null;
  if((e50 || hls || pan || s340) && skip) return;
  let issue, integration, e50Checks, hlsChecks, panChecks;
  try {
    if(e50) e50Checks = guidedE50Checks();
    if(hls) hlsChecks = guidedHlsChecks();
    if(pan) panChecks = guidedPanChecks();
    issue = recommendation ? recommendation.issue
      : guidedIssueNumber(el('guided-issue').value);
    integration = guidedVersion(el('guided-integration').value);
  } catch(error) { el('guided-error').textContent = error.message; return; }
  const target = guidedSelected;
  const job = new AbortController();
  guidedJob = job;
  guidedSetRunning(true);
  const timeout = setTimeout(() => job.abort(), 35000);
  let result = null;
  let outcome = 'skipped';
  try {
    if(!skip) {
      el('guided-result').textContent = 'Checking whether EMS discovered this device…';
      try {
        const selection = s340 ? { target: target.serial, check: 's340-inventory' } : { target: target.serial };
        result = await (await api('bundle/device-decisions', 'POST', selection, job.signal, true)).json();
        outcome = result?.model === target.model && result.model !== 'unknown' ? 'passed' : 'inconclusive';
      } catch { outcome = 'unavailable'; }
    }
    if(guidedJob !== job) return;
    if(s340) {
      const statuses = [result?.viewModeStatus, result?.sensorStatus];
      if(outcome !== 'passed' || result.deviceType !== s340.deviceType || result.topology !== 'attached'
        || result.parentModel !== s340.homeBase || result.parentDeviceType !== s340.homeBaseType
        || !statuses.every(value => ['absent', 'unusable', 'valid'].includes(value))) {
        el('guided-result').textContent = 'EMS could not check inventory metadata for this SoloCam S340 on HomeBase 3. Reload your devices and try again.';
        return;
      }
      guidedReport = guidedReportFor(target, result, outcome, issue, integration);
      guidedReport.checks.push(...['s340_view_mode', 's340_sensor_metadata'].map((check, index) => {
        const observation = statuses[index];
        return { check, evidence: 'local_inventory', observation,
          outcome: observation === 'valid' ? 'passed' : observation === 'absent' ? 'unavailable' : 'failed' };
      }));
      el('guided-result').textContent = 'Your inventory metadata report is ready to review.';
      guidedShowReport();
      return;
    }
    if(e50) {
      if(outcome !== 'passed' || result.deviceType !== 315 || result.topology !== 'attached' || result.parentModel !== 'T8030') {
        el('guided-result').textContent = 'EMS could not confirm this E50 is connected through HomeBase 3. Reload your devices and try again.';
        return;
      }
      guidedReport = guidedReportFor(target, result, outcome, issue, integration);
      const motionState = result.motionDetectionEnabled === true ? 'enabled'
        : result.motionDetectionEnabled === false ? 'disabled' : 'unavailable';
      guidedReport.checks.push({ check: 'e50_motion_setting', evidence: 'local_inventory', observation: motionState,
        outcome: motionState === 'unavailable' ? 'unavailable' : 'passed' }, ...e50Checks);
      el('guided-result').textContent = motionState === 'unavailable' ? 'EMS has no reported motion setting for this device.'
        : 'EMS last saw motion detection ' + motionState + '.';
      guidedShowReport();
      return;
    }
    if(pan) {
      if(outcome !== 'passed' || result.deviceType !== pan.deviceType || result.topology !== 'attached'
        || result.parentModel !== pan.homeBase || result.parentDeviceType !== pan.homeBaseType) {
        el('guided-result').textContent = 'EMS could not confirm this T8E00 is connected through HomeBase S1. Reload your devices and try again.';
        return;
      }
      guidedReport = guidedReportFor(target, result, outcome, issue, integration);
      guidedReport.checks.push(...panChecks);
      el('guided-result').textContent = 'Your pan and tilt observations are ready to review.';
      guidedShowReport();
      return;
    }
    if(hls) {
      if(outcome !== 'passed' || result.topology !== 'attached' || result.parentModel !== 'T8030' || result.streamAvailable !== true) {
        el('guided-result').textContent = 'EMS could not confirm this camera is available for live view through HomeBase 3. Reload your devices and try again.';
        return;
      }
      guidedReport = guidedReportFor(target, result, outcome, issue, integration);
      guidedReport.checks.push(...hlsChecks);
      el('guided-result').textContent = 'Your Home Assistant live view observations are ready to review.';
      guidedShowReport();
      return;
    }
    guidedReport = guidedReportFor(target, result, outcome, issue, integration);
    if(!skip && outcome === 'passed' && result.views?.includes('default')) {
      el('guided-result').textContent = 'Opening a short live preview…';
      const started = performance.now();
      try {
        const { clip, startup } = await readDiagnosticPreview(target.serial, job.signal, true);
        if(guidedJob !== job) return;
        if(!clip.size || clip.type !== 'video/mp4') throw Error('Missing preview');
        guidedPreviewWait = Math.round(performance.now() - started);
        guidedStartup = startup;
        guidedPreview = URL.createObjectURL(clip);
        const video = el('guided-video');
        video.src = guidedPreview;
        video.hidden = false;
        el('guided-observation').hidden = false;
        el('guided-result').textContent = 'Preview received. Play it to check the picture.';
        return;
      } catch(error) {
        if(guidedJob !== job) return;
        guidedReport.checks.push({ check: 'live_picture', outcome: 'unavailable',
          evidence: job.signal.aborted || error?.name === 'TimeoutError' ? 'timeout' : 'preview_unavailable',
          preview_wait_ms: Math.round(performance.now() - started), ...guidedStartupEvidence(error?.startup) });
      }
    } else {
      guidedReport.checks.push({ check: 'live_picture', outcome: skip ? 'skipped' : 'unavailable',
        evidence: skip ? 'user_skipped' : 'preview_not_admitted' });
    }
    el('guided-result').textContent = skip ? 'Live picture check skipped.' : 'EMS could not open the short preview. Close any other viewers before trying again.';
    guidedShowReport();
  } finally {
    clearTimeout(timeout);
    if(guidedJob === job) {
      guidedJob = null;
      guidedSetRunning(false);
    }
  }
}
for(const id of ['guided-issue','guided-integration','guided-e50-recording','guided-e50-motion',
  'guided-hls-picture','guided-hls-gap','guided-hls-audio','token','load']) {
  el(id).addEventListener(id === 'load' ? 'click' : 'input', guidedInvalidate);
}
for(const id of ['guided-pan-account', 'guided-pan-picture', 'guided-pan-direction', 'guided-pan-movement', 'guided-pan-restoration']) {
  el(id).addEventListener('input', () => {
    guidedUpdatePanFields();
    guidedInvalidate();
  });
}
window.addEventListener('pagehide', guidedInvalidate);
el('guided-evidence').onclick = () => guidedSwitchMode('recommended');
el('guided-requested').onclick = () => guidedSwitchMode('requested');
el('guided-all').onclick = () => guidedSwitchMode('all');
el('guided-request-confirmed').addEventListener('change', () => {
  guidedClearSelection();
  guidedRenderDevices();
});
el('guided-cancel').onclick = guidedInvalidate;
action('guided-run', () => guidedRun(false));
action('guided-skip', () => guidedRun(true));
action('guided-picture', () => guidedPictureObservation('visible'));
action('guided-no-picture', () => guidedPictureObservation('not_visible'));
action('guided-cant-tell', () => guidedPictureObservation('unknown'));
action('guided-download', () => {
  if(!guidedReport || el('guided-export').hidden) return;
  const url = URL.createObjectURL(new Blob([JSON.stringify(guidedReport, null, 2)], {type:'application/json'}));
  const link = document.createElement('a');
  const issue = guidedReport.issue_number;
  link.href = url; link.download = issue ? 'ems-device-diagnostics-issue-' + issue + '.json' : 'ems-device-diagnostics.json';
  link.click(); setTimeout(() => URL.revokeObjectURL(url), 1000);
});
`;
}
