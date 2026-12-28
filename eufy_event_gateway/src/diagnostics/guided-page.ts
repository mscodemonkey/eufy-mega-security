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
let guidedJob = null, guidedPreview = null, guidedPreviewWait = null;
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
function guidedCanRun(target) {
  if(!target?.streamSupported) return false;
  if(guidedMode === 'recommended') return Boolean(guidedRecommendation(target));
  return guidedMode === 'requested' && el('guided-request-confirmed').checked;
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
  const recommendation = guidedMode === 'recommended' ? guidedRecommendation(target) : undefined;
  el('guided-test').hidden = !canRun;
  el('guided-issue').value = recommendation ? '#' + recommendation.issue : '';
  el('guided-issue').readOnly = Boolean(recommendation);
  el('guided-instructions').textContent = canRun
    ? (recommendation ? recommendation.purpose + ' ' : '') +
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
  const recommendation = guidedMode === 'recommended' ? guidedRecommendation(target) : undefined;
  const canRun = guidedCanRun(target);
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
  const ready = targets.filter(target => target.streamSupported && guidedRecommendation(target));
  const requested = guidedMode === 'requested';
  const confirmed = el('guided-request-confirmed').checked;
  list.replaceChildren();
  el('guided-tabs').hidden = !targets.length;
  el('guided-request').hidden = !targets.length || !requested;
  for(const [id, mode] of [['guided-evidence', 'recommended'], ['guided-requested', 'requested'], ['guided-all', 'all']]) {
    el(id).setAttribute('aria-pressed', String(guidedMode === mode));
  }
  const requestedDevices = confirmed ? targets.filter(target => target.streamSupported) : [];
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
function guidedPictureObservation(observation) {
  if(!guidedReport || !guidedPreview || el('guided-observation').hidden) return;
  guidedReport.checks.push({ check: 'live_picture', evidence: 'live_preview', observation,
    preview_wait_ms: guidedPreviewWait,
    outcome: observation === 'visible' ? 'passed' : observation === 'not_visible' ? 'failed' : 'inconclusive' });
  el('guided-observation').hidden = true;
  el('guided-result').textContent = observation === 'visible' ? 'You confirmed a picture in the short preview.'
    : observation === 'not_visible' ? 'You could not see a picture in the preview.' : 'Picture quality could not be confirmed.';
  guidedShowReport();
}
async function guidedRun(skip) {
  if(!guidedCanRun(guidedSelected) || guidedJob) return;
  guidedInvalidate();
  let issue, integration;
  try {
    issue = guidedMode === 'recommended' ? guidedRecommendation(guidedSelected).issue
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
        result = await (await api('bundle/device-decisions', 'POST', { target: target.serial }, job.signal, true)).json();
        outcome = result?.model === target.model && result.model !== 'unknown' ? 'passed' : 'inconclusive';
      } catch { outcome = 'unavailable'; }
    }
    if(guidedJob !== job) return;
    guidedReport = guidedReportFor(target, result, outcome, issue, integration);
    if(!skip && outcome === 'passed' && result.views?.includes('default')) {
      el('guided-result').textContent = 'Opening a short live preview…';
      const started = performance.now();
      try {
        const clip = await readDiagnosticPreview(target.serial, job.signal, true);
        if(guidedJob !== job) return;
        if(!clip.size || clip.type !== 'video/mp4') throw Error('Missing preview');
        guidedPreviewWait = Math.round(performance.now() - started);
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
          preview_wait_ms: Math.round(performance.now() - started) });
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
for(const id of ['guided-issue','guided-integration','token','load']) {
  el(id).addEventListener(id === 'load' ? 'click' : 'input', guidedInvalidate);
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
