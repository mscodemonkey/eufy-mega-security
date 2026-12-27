/**
 * Renders the token-free lock check page inside Home Assistant. The server owns
 * access control and the check. This page holds no token and can request nothing
 * else. It must never offer lock or unlock, because Home Assistant does not tell
 * the app whether the person using the page may operate the lock.
 */

/** The Supervisor's fixed address on Home Assistant's internal app network. */
const SUPERVISOR_ADDRESS = "172.30.32.2";

/** Accept only Home Assistant's own proxy, which has already signed the person in. */
export function isSupervisorIngress(address: string | undefined): boolean {
  return address === SUPERVISOR_ADDRESS || address === `::ffff:${SUPERVISOR_ADDRESS}`;
}

function escape(value: string): string {
  return value.replace(/[&<>"']/g, character => `&#${character.charCodeAt(0)};`);
}

/** Build the page from the locks already in inventory. */
export function lockCheckPage(locks: readonly { readonly serial: string; readonly name: string; readonly model: string }[]): string {
  const options = locks.map(lock => `<option value="${escape(lock.serial)}">${escape(lock.name)} (${escape(lock.model)})</option>`).join("");
  return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Lock check</title>
<style>body{font:16px system-ui,sans-serif;max-width:40rem;margin:2rem auto;padding:0 1rem;color-scheme:light dark}button,select{font:inherit;padding:.6rem}pre{white-space:pre-wrap;border:1px solid;padding:1rem}</style>
<h1>Read-only lock check</h1>
<p>This connects to one lock and asks for its state and battery. This check cannot lock, unlock or change anything. It can take up to a minute.</p>
${locks.length ? `<p><label>Lock <select id="lock">${options}</select></label></p>
<p><label><input id="consent" type="checkbox"> I agree to one read-only check of this lock.</label></p>
<p><button id="run">Check this lock</button></p>` : "<p><strong>No T8520 or T8502 lock is available yet.</strong> Turn on experimental_model_controls in the app's configuration, restart the app, wait a minute and reload this page.</p>"}
<pre id="result" role="status">No check started.</pre>
<p>The result contains no account details or serial numbers, so it is safe to copy and share.</p>
${locks.length ? `<script>
const el = id => document.getElementById(id);
el('run').onclick = async () => {
  if(!el('consent').checked) { el('result').textContent = 'Tick the agreement box first.'; return; }
  const select = el('lock'), label = select.options[select.selectedIndex].text.match(/\\(([^()]*)\\)$/)[1];
  el('run').disabled = true; select.disabled = true;
  el('result').textContent = 'Checking ' + label + '. The lock will not move.';
  try {
    const response = await fetch('lock-check/run/' + encodeURIComponent(select.value), {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ consent: true }), cache: 'no-store' });
    const result = await response.json();
    el('result').textContent = response.ok
      ? label + ' answered.\\nState: ' + result.reportedState + '\\nBattery: ' + (result.batteryPercent === null ? 'unknown' : result.batteryPercent + '%')
        + '\\nAccount role: ' + (result.accountRole || 'unknown') + '\\nConnection: ' + (result.protection || 'unknown') + (result.keyReply ? '\\nKey reply: ' + result.keyReply : '')
      : label + ' check did not complete.\\n' + (result.summary || 'stage=' + result.stage + (result.reason ? ' reason=' + result.reason : ''));
  } catch { el('result').textContent = label + ' check failed before a result reached this page.'; }
  finally { el('run').disabled = false; select.disabled = false; el('consent').checked = false; }
};
</script>` : ""}</html>`;
}
