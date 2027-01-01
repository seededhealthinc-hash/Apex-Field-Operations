// Actual browser workflow (round-10): drives the real app pages in
// headless Chromium (CDP, no extra dependencies) against the preview
// server + real /api backend. Fixture account/data, fixture ETA,
// nothing sent/charged/published.
//
//   node test/browser-workflow.mjs        (or: npm run test:browser)
//
// Chrome discovery: $CHROME_BIN, google-chrome(-stable), chromium(-browser),
// the Playwright browser cache. If no Chrome
// exists the script prints SKIP and exits 0 — it never fakes a pass;
// the run that matters must show the PASS lines below.
import { spawn, execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { createPreviewServer } from '../server.mjs';

function findChrome() {
  if (process.env.CHROME_BIN && existsSync(process.env.CHROME_BIN)) return process.env.CHROME_BIN;
  const cache = path.join(homedir(), '.cache', 'ms-playwright');
  if (existsSync(cache)) {
    for (const dir of readdirSync(cache).sort().reverse()) {
      for (const rel of ['chrome-linux64/chrome', 'chrome-linux/chrome',
        'chrome-headless-shell-linux64/chrome-headless-shell']) {
        const p = path.join(cache, dir, rel);
        if (existsSync(p)) return p;
      }
    }
  }
  const candidates = [
    '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium', '/usr/bin/chromium-browser',
  ];
  for (const c of candidates) if (existsSync(c)) return c;
  try { return execFileSync('which', ['google-chrome']).toString().trim() || null; }
  catch { return null; }
}

const chromeBin = findChrome();
if (!chromeBin) {
  console.log('SKIP browser workflow: no Chromium/Chrome found (set CHROME_BIN). Browser execution UNVERIFIED in this environment.');
  process.exit(0);
}
console.log('Browser:', chromeBin);

const server = createPreviewServer();
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const base = `http://127.0.0.1:${server.address().port}`;
const debugPort = 19000 + Math.floor(Math.random() * 2000);
const userDataDir = mkdtempSync(path.join(tmpdir(), 'apex-browser-test-'));
const chrome = spawn(chromeBin, [
  '--headless=new', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage',
  `--remote-debugging-port=${debugPort}`, `--user-data-dir=${userDataDir}`,
  'about:blank',
], { stdio: ['ignore', 'pipe', 'pipe'] });
let chromeLog = '';
chrome.stderr.on('data', (d) => { chromeLog += d; });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitHttp(url, timeoutMs = 15000) {
  const start = Date.now();
  for (;;) {
    try { const r = await fetch(url); if (r.ok) return r; } catch { /* retry */ }
    if (Date.now() - start > timeoutMs) throw new Error('Chrome DevTools endpoint did not come up: ' + chromeLog.slice(-500));
    await sleep(200);
  }
}

let ws; let msgId = 0; const pending = new Map();
function cdp(method, params = {}) {
  const id = ++msgId;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params }));
  });
}
async function evaluate(expression) {
  const res = await cdp('Runtime.evaluate', {
    expression, awaitPromise: true, returnByValue: true,
  });
  if (res.exceptionDetails) {
    throw new Error('Page JS error: ' + (res.exceptionDetails.exception?.description || res.exceptionDetails.text));
  }
  return res.result?.value;
}
async function waitFor(expression, label, timeoutMs = 20000) {
  const start = Date.now();
  for (;;) {
    try { if (await evaluate(`Boolean(${expression})`)) return; } catch { /* page navigating */ }
    if (Date.now() - start > timeoutMs) {
      const text = await evaluate('document.body ? document.body.innerText.slice(0, 1200) : ""').catch(() => '');
      throw new Error(`Timed out waiting for: ${label}\nPage text:\n${text}`);
    }
    await sleep(250);
  }
}
async function goto(urlPath) {
  await cdp('Page.navigate', { url: base + urlPath });
  await waitFor('document.readyState === "complete"', 'load ' + urlPath);
}
const fill = (id, value) => evaluate(`(() => {
  const el = document.getElementById(${JSON.stringify(id)});
  el.focus(); el.value = ${JSON.stringify(value)};
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
  return el.value;
})()`);
const click = (selector) => evaluate(`document.querySelector(${JSON.stringify(selector)}).click()`);
const bodyHas = (text) => `document.body.innerText.includes(${JSON.stringify(text)})`;

let passed = 0;
const pass = (label) => { passed += 1; console.log('PASS', label); };

try {
  await waitHttp(`http://127.0.0.1:${debugPort}/json/version`);
  const target = await (await fetch(`http://127.0.0.1:${debugPort}/json/new?about:blank`, { method: 'PUT' })).json();
  ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
  ws.onmessage = (event) => {
    const msg = JSON.parse(event.data);
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) reject(new Error(msg.error.message)); else resolve(msg.result);
    }
  };
  await cdp('Page.enable');
  await cdp('Runtime.enable');

  const stamp = Date.now();
  const tomorrow = new Date(Date.now() + 864e5);
  const pad = (n) => String(n).padStart(2, '0');
  const datePart = `${tomorrow.getFullYear()}-${pad(tomorrow.getMonth() + 1)}-${pad(tomorrow.getDate())}`;

  // 1) Settings: create fixture account (cookie session), save settings+rate.
  await goto('/app/settings.html');
  await waitFor('document.getElementById("registerForm")', 'auth panel on settings');
  await evaluate('document.querySelector("#authCard details").open = true');
  await fill('regBusiness', 'Fixture Plumbing Ltd');
  await fill('regName', 'Fixture Owner');
  await fill('regEmail', `browser-${stamp}@fixture.example.co.uk`);
  await fill('regPassword', 'fixture-browser-pass');
  await click('#registerForm button[type="submit"]');
  await waitFor(bodyHas('Signed in as'), 'signed in after fixture register');
  pass('auth: fixture register via page, cookie session, signed-in bar');
  await fill('outward', 'SW6');
  await fill('rate', '55');
  await fill('maxJobs', '4');
  await evaluate('document.querySelectorAll("[data-day]").forEach(cb => { cb.checked = true; })');
  await click('#saveBtn');
  await waitFor('document.getElementById("savedNote").textContent.includes("Saved to the backend")', 'settings saved');
  pass('settings: saved to backend (area SW6, rate £55/hr)');

  // 2) Dispatch a job with parts unpriced -> Pending Review, incomplete.
  await goto('/app/dispatch.html');
  await waitFor(bodyHas('Signed in as'), 'cookie session persists to dispatch');
  await waitFor('document.getElementById("labourRate").value === "55.00"', 'rate card prefill from backend');
  await fill('clientName', 'Fixture Customer');
  await fill('clientPhone', '07000000000');
  await fill('siteAddress', '1 Fixture Street');
  await fill('sitePostcode', 'SW6 1AA');
  await fill('jobTitle', 'Replace kitchen tap');
  await fill('originAddress', '2 Fixture Base Road, SW6 2BB');
  await fill('jobNotes', 'Replace the kitchen tap and check for leaks (fixture).');
  await fill('appointmentTime', `${datePart}T09:00`);
  await fill('clientEmail', 'customer@fixture.example.co.uk');
  await click('#submitBtn');
  await waitFor('document.getElementById("formResult").textContent.includes("Pending Review")', 'dispatch result Pending Review');
  const dispatchText = await evaluate('document.getElementById("formResult").textContent');
  if (!/fixture/.test(dispatchText)) throw new Error('ETA not labelled fixture: ' + dispatchText);
  pass('dispatch: submitted to /api, Pending Review, fixture ETA labelled: ' + dispatchText.trim().slice(0, 140));

  // 3) Quotes: approve blocked (incomplete), fix parts, approve reviewed version.
  await goto('/app/quotes.html');
  await waitFor('document.querySelector("[data-open]")', 'quote queue from backend');
  await waitFor('document.getElementById("approveBtn") && document.getElementById("approveBtn").disabled', 'approve disabled while incomplete');
  pass('quotes: list/detail from backend, approve blocked on incomplete price');
  await evaluate(`(() => {
    const rates = document.querySelectorAll('[data-rate]');
    const parts = rates[rates.length - 1];
    parts.focus(); parts.value = '14';
    parts.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  await click('#saveLinesBtn');
  await waitFor('document.getElementById("approveBtn") && !document.getElementById("approveBtn").disabled', 'approve enabled after pricing');
  await click('#approveBtn');
  await waitFor(`fetch('/api/outbox', { credentials: 'include' }).then(r => r.json())
    .then(j => j.outbox.filter(e => e.kind === 'customer-quote-approved' && e.status === 'pending').length === 1)`,
    'exactly one pending outbox send');
  pass('quotes: lines revised on backend, approve reviewedVersion, exactly one pending outbox send, nothing sent');
  const storageKeys = await evaluate('Object.keys(localStorage).length + Object.keys(sessionStorage).length');
  if (storageKeys !== 0) throw new Error('web storage not empty: ' + storageKeys);
  pass('no browser-storage state used by app pages');

  // 4) Dispatch outside-area job -> provisional hold; holds decisions.
  await goto('/app/dispatch.html');
  await waitFor(bodyHas('Signed in as'), 'signed in on dispatch again');
  await fill('clientName', 'Fixture Customer');
  await fill('siteAddress', '9 Fixture Road');
  await fill('sitePostcode', 'W6 1AA');
  await fill('jobTitle', 'Boiler service');
  await fill('originAddress', '2 Fixture Base Road, SW6 2BB');
  await fill('jobNotes', 'Annual boiler service (fixture).');
  await fill('appointmentTime', `${datePart}T11:00`);
  await click('#submitBtn');
  await waitFor('document.getElementById("formResult").textContent.includes("provisional hold")', 'hold branch result');
  pass('dispatch: outside-area job held provisionally, not promised');
  await goto('/app/holds.html');
  await waitFor('document.querySelector("[data-act=\\"alternative\\"]")', 'hold card from backend');
  await click('[data-act="alternative"]');
  await waitFor(bodyHas('Alternative Offered'), 'alternative offered');
  await click('[data-act="cancel"]');
  await waitFor(bodyHas('Cancelled'), 'hold cancelled');
  pass('holds: list from backend, alternative offered, then cancelled');

  // 5) Route from backend quotes/holds, Maps honesty intact.
  await goto('/app/route.html');
  await waitFor(bodyHas('Replace kitchen tap'), 'route stops from backend');
  await waitFor(bodyHas('launch-essential'), 'route Maps honesty');
  pass('route: stops from backend quotes/holds, fixture/no-live-Maps honesty shown');

  // 6) Live page autorun workflow.
  await goto('/app/live.html?autorun=1');
  await waitFor('document.getElementById("out").textContent.includes("WORKFLOW OK")', 'live workflow ok', 30000);
  pass('live: register -> settings -> dispatch -> approve -> outbox check in browser');

  console.log(`\nBrowser workflow: ${passed} passed, 0 failed`);
} finally {
  try { ws?.close(); } catch { /* ignore */ }
  chrome.kill('SIGKILL');
  server.close();
  rmSync(userDataDir, { recursive: true, force: true });
}
