/**
 * Renders the token-free lock check page inside Home Assistant. The server owns
 * access control, the check and the separately enabled T8520 command test. This
 * page holds no token and can request nothing else.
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

/** Build the page from the locks already in inventory. Controls appear only when the server has admitted them. */
export function lockCheckPage(locks: readonly { readonly serial: string; readonly name: string; readonly model: string }[], controls = false): string {
  const commands = controls && locks.some(lock => lock.model !== "T8502");
  const options = locks.map(lock => `<option value="${escape(lock.serial)}">${escape(lock.name)} (${escape(lock.model)})</option>`).join("");
  return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Lock check</title>
<style>body{font:16px system-ui,sans-serif;max-width:40rem;margin:2rem auto;padding:0 1rem;color-scheme:light dark}button,select{font:inherit;padding:.6rem}pre{white-space:pre-wrap;border:1px solid;padding:1rem}</style>
<h1>Read-only lock check</h1>
<p>This connects to one lock and asks for its state and battery. This check cannot lock, unlock or change anything. It can take up to a minute.</p>
${locks.length ? `<p><label>Lock <select id="lock">${options}</select></label></p>
<p><label><input id="consent" type="checkbox"> I agree to one read-only check of this lock.</label></p>
<p><button id="run">Check this lock</button></p>` : "<p><strong>No T8520 or T8502 lock is available yet.</strong> Turn on experimental_model_controls in the app's configuration, restart the app, wait a minute and reload this page.</p>"}
${commands ? `<section id="command"><h2>Lock and unlock test (T8520 only)</h2>
<p><strong>This moves the real bolt.</strong> Keep the door open, stand next to it and have a key. The lock is read first and again afterwards. One press sends one command, and it is never repeated if the lock stays silent.</p>
<p><label><input id="ready" type="checkbox"> The door is open, I am standing at it and I have a key.</label></p>
<p><button class="command" data-command="lock">Lock now</button> <button class="command" data-command="unlock">Unlock now</button></p></section>` : ""}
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
${commands ? `const buttons = [...document.querySelectorAll('.command')];
const chosen = () => el('lock').options[el('lock').selectedIndex].text.match(/\\(([^()]*)\\)$/)[1];
const show = () => { el('command').hidden = chosen() === 'T8502'; el('ready').checked = false; };
el('lock').onchange = show; show();
const outcomes = { already: 'Nothing was sent. The lock was already in that state.', confirmed: 'Confirmed. A new reading shows the requested state.',
  refused: 'The lock refused the command.', unconfirmed: 'Not confirmed. Look at the bolt before doing anything else.' };
for (const button of buttons) button.onclick = async () => {
  if(!el('ready').checked) { el('result').textContent = 'Tick the open door box first.'; return; }
  const command = button.dataset.command, busy = value => { for (const item of [...buttons, el('run'), el('lock')]) item.disabled = value; };
  busy(true); el('ready').checked = false;
  el('result').textContent = 'Sending one ' + command + ' command. Watch the bolt. This can take up to 100 seconds.';
  try {
    const response = await fetch('lock-check/command/' + encodeURIComponent(el('lock').value), {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ command, atOpenDoorWithKey: true }), cache: 'no-store' });
    const result = await response.json();
    el('result').textContent = response.ok
      ? chosen() + ' ' + command + ' test.\\n' + outcomes[result.outcome] + '\\nBefore: ' + result.before + '\\nAfter: ' + result.after
        + '\\nResult code: ' + (result.resultCode === null ? 'none' : result.resultCode)
      : chosen() + ' ' + command + ' test did not complete.\\n' + (result.commandSent ? 'The command may have been sent. Look at the bolt.' : 'No command was sent.')
        + '\\n' + (result.summary || 'stage=' + result.stage);
  } catch { el('result').textContent = 'The page lost contact. The command may have been sent. Look at the bolt.'; }
  finally { busy(false); }
};
` : ""}</script>` : ""}</html>`;
}
