// Actual browser workflow (round-10, guard regressions round-11): drives the real app pages in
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
  const cdpEvents = [];
  ws.onmessage = (event) => {
    const msg = JSON.parse(event.data);
    if (msg.method) { cdpEvents.push(msg); return; }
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

  // Round-11 regression (Matrix round-10 FAIL): visible unsaved edits
  // must block approval in the button AND the handler, with no queued
  // send, until explicit save or discard.
  const outboxCount = () => evaluate(`fetch('/api/outbox', { credentials: 'include' }).then(r => r.json())
    .then(j => j.outbox.filter(e => e.kind === 'customer-quote-approved').length)`);
  const setLastRate = (value) => evaluate(`(() => {
    const rates = document.querySelectorAll('[data-rate]');
    const el = rates[rates.length - 1];
    el.focus(); el.value = ${JSON.stringify('__V__')};
    el.dispatchEvent(new Event('input', { bubbles: true }));
    return el.value;
  })()`.replace('__V__', value));
  const forceApproveClick = () => evaluate(`(() => {
    const b = document.getElementById('approveBtn');
    const wasDisabled = b.disabled;
    b.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    return wasDisabled;
  })()`);
  const savedVersion = async () => {
    const tape = await evaluate(`document.querySelector('#detail .tape')?.textContent || ''`);
    const m = tape.match(/v(\d+)/);
    if (!m) throw new Error('saved version not found in tape: ' + JSON.stringify(tape));
    return Number(m[1]);
  };
  const versionBeforeEdits = await savedVersion();

  // (a) Clear a saved rate without saving -> blocked, no outbox entry.
  await setLastRate('');
  await waitFor('document.getElementById("approveBtn").disabled && !document.getElementById("unsavedNote").hidden', 'approve blocked + unsaved note after clearing saved rate');
  if (!(await forceApproveClick())) throw new Error('approve button was enabled with cleared saved rate');
  await sleep(400);
  if ((await outboxCount()) !== 0) throw new Error('queued send while rate cleared/dirty');
  pass('quotes guard: clearing a saved rate flags unsaved, disables approve, handler blocks forced click, no queued send');

  // (b) Discard restores the saved inputs and re-enables approval.
  await click('#discardLinesBtn');
  await waitFor('!document.getElementById("approveBtn").disabled && document.getElementById("unsavedNote").hidden', 'discard restores saved lines');
  const restoredRate = await evaluate(`(() => { const r = document.querySelectorAll('[data-rate]'); return r[r.length - 1].value; })()`);
  if (restoredRate !== '14.00') throw new Error('discard did not restore saved rate: ' + restoredRate);
  if ((await outboxCount()) !== 0) throw new Error('queued send after discard');
  pass('quotes guard: discard restores saved rate £14.00, approval re-enabled, still no queued send');

  // (c) Edit a quantity -> dirty blocks approve/change/reject.
  await evaluate(`(() => {
    const el = document.querySelector('[data-qty="0"]');
    el.focus(); el.value = String(Number(el.value) + 1);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  await waitFor('document.getElementById("approveBtn").disabled && document.getElementById("changeBtn").disabled && document.getElementById("rejectBtn").disabled', 'all decisions blocked while qty dirty');
  await forceApproveClick();
  await sleep(300);
  if ((await outboxCount()) !== 0) throw new Error('queued send while qty dirty');
  await click('#discardLinesBtn');
  await waitFor('!document.getElementById("approveBtn").disabled', 'approve re-enabled after qty discard');
  pass('quotes guard: editing qty blocks approve/change/reject, no queued send, discard recovers');

  // (c2) Round-12 navigation regressions (Matrix round-11 FAIL):
  // filter and same-card clicks must not silently discard unsaved
  // edits; invalid edits and late async refreshes are guarded too.
  const lastRateValue = () => evaluate(`(() => { const r = document.querySelectorAll('[data-rate]'); return r[r.length - 1].value; })()`);
  const filterPressed = () => evaluate(`[...document.querySelectorAll('[data-filter]')].map(b => b.dataset.filter + '=' + b.getAttribute('aria-pressed')).join(',')`);
  await setLastRate('99');
  await click('[data-filter="all"]');
  await sleep(400);
  if ((await lastRateValue()) !== '99') throw new Error('filter click while dirty discarded the edit: ' + await lastRateValue());
  if ((await filterPressed()) !== 'Pending Review=true,all=false') throw new Error('filter changed while dirty: ' + await filterPressed());
  if (!(await evaluate('document.getElementById("approveBtn").disabled'))) throw new Error('approve enabled after blocked filter click');
  if (!(await evaluate('document.getElementById("pageError").textContent.includes("Blocked")'))) throw new Error('no blocked message after filter click while dirty');
  if ((await outboxCount()) !== 0) throw new Error('queued send after filter click while dirty');
  pass('quotes guard: filter click while dirty blocked, unsaved rate £99 survives, filter unchanged, no queued send');

  await click('[data-open]');
  await sleep(400);
  if ((await lastRateValue()) !== '99') throw new Error('same-card click while dirty discarded the edit');
  if ((await outboxCount()) !== 0) throw new Error('queued send after same-card click while dirty');
  pass('quotes guard: same-card click while dirty blocked, unsaved rate survives, no queued send');

  // Invalid edit (blank qty) also blocks filter/card reloads.
  await evaluate(`(() => { const el = document.querySelector('[data-qty="0"]'); el.focus(); el.value = ''; el.dispatchEvent(new Event('input', { bubbles: true })); })()`);
  await click('[data-filter="all"]');
  await sleep(300);
  if ((await evaluate(`document.querySelector('[data-qty="0"]').value`)) !== '') throw new Error('filter click while invalid discarded the edit');
  if ((await lastRateValue()) !== '99') throw new Error('rate edit lost while invalid');
  await click('#discardLinesBtn');
  await waitFor('!document.getElementById("approveBtn").disabled', 'discard after invalid edit');
  if ((await lastRateValue()) !== '14.00') throw new Error('discard did not restore saved rate after navigation blocks');
  pass('quotes guard: filter click while invalid blocked, edits survive until explicit discard restores saved lines');

  // Late async refresh: start a clean filter reload, edit in the same
  // tick before the response lands; the response must not replace the
  // active draft.
  await evaluate(`(() => {
    document.querySelector('[data-filter="all"]').click();
    const rates = document.querySelectorAll('[data-rate]');
    const el = rates[rates.length - 1];
    el.focus(); el.value = '77';
    el.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  await sleep(700);
  if ((await lastRateValue()) !== '77') throw new Error('late refresh response replaced the active draft: ' + await lastRateValue());
  if (!(await evaluate('document.getElementById("approveBtn").disabled'))) throw new Error('approve enabled after late refresh');
  if ((await outboxCount()) !== 0) throw new Error('queued send after late refresh');
  await click('#discardLinesBtn');
  await click('[data-filter="Pending Review"]');
  await waitFor('!document.getElementById("approveBtn").disabled && document.querySelector("[data-open]")', 'back to pending filter after discard');
  pass('quotes guard: late refresh response cannot replace active draft, unsaved rate £77 survives, no queued send');

  // (d) Edit rate, save, and try to approve while the save is in
  // flight (same tick) -> blocked; after save, the freshly returned
  // version/total are displayed before approval is possible.
  await setLastRate('20');
  await waitFor('document.getElementById("approveBtn").disabled && !document.getElementById("saveLinesBtn").disabled', 'dirty rate blocks approve, save available');
  const inFlight = await evaluate(`(() => {
    document.getElementById('saveLinesBtn').click();
    document.querySelector('[data-filter="all"]').click();
    document.querySelector('[data-open]').click();
    const approve = document.getElementById('approveBtn');
    const disabledDuringSave = approve.disabled;
    approve.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    return disabledDuringSave;
  })()`);
  if (!inFlight) throw new Error('approve was enabled while save in flight');
  await waitFor('document.getElementById("approveBtn") && !document.getElementById("approveBtn").disabled && document.getElementById("unsavedNote").hidden', 'approve enabled after save completes');
  await sleep(300);
  if ((await outboxCount()) !== 0) throw new Error('queued send during/after save before approval');
  const versionAfterSave = await savedVersion();
  if (!(versionAfterSave > versionBeforeEdits)) throw new Error(`saved version did not advance: ${versionBeforeEdits} -> ${versionAfterSave}`);
  const noteAfterSave = await evaluate('document.getElementById("decisionNote").textContent');
  if (!noteAfterSave.includes('v' + versionAfterSave) || !/total £/.test(noteAfterSave)) {
    throw new Error('fresh version/total not displayed after save: ' + noteAfterSave);
  }
  pass(`quotes guard: concurrent approve during save blocked, no queued send; fresh v${versionAfterSave} + total displayed after save (${noteAfterSave.trim()})`);

  // (e) Edit/save/approve succeeds exactly once, even on double tap.
  await evaluate(`(() => {
    const b = document.getElementById('approveBtn');
    b.click();
    document.querySelector('[data-filter="all"]').click();
    document.querySelector('[data-open]').click();
    b.click();
    b.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  })()`);
  await waitFor(`fetch('/api/outbox', { credentials: 'include' }).then(r => r.json())
    .then(j => j.outbox.filter(e => e.kind === 'customer-quote-approved' && e.status === 'pending').length === 1)`,
    'exactly one pending outbox send');
  await sleep(400);
  if ((await outboxCount()) !== 1) throw new Error('duplicate queued send after double-tap approve');
  pass('quotes: lines revised on backend, approve reviewedVersion once (double-tap safe), exactly one pending outbox send, nothing sent');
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

  // 6) Offline states (APEX-048, round-13): real CDP network
  // emulation on the dispatch page. Banner appears, an offline
  // submit sends/queues nothing and preserves the typed input, then
  // back online the banner clears and the same submit works.
  await goto('/app/dispatch.html');
  await waitFor(bodyHas('Signed in as'), 'signed in on dispatch for offline check');
  await fill('clientName', 'Offline Fixture Customer');
  await fill('clientPhone', '07000000001');
  await fill('siteAddress', '3 Offline Street');
  await fill('sitePostcode', 'SW6 1AA');
  await fill('jobTitle', 'Fix offline tap');
  await fill('originAddress', '2 Fixture Base Road, SW6 2BB');
  await fill('jobNotes', 'Fix the offline tap and check for leaks (fixture).');
  await fill('appointmentTime', `${datePart}T13:00`);
  const backendCounts = () => evaluate(`Promise.all([
      fetch('/api/quotes?status=' + encodeURIComponent('Pending Review') + '&limit=50&offset=0', { credentials: 'include' }).then(r => r.json()),
      fetch('/api/outbox', { credentials: 'include' }).then(r => r.json()),
    ]).then(([q, o]) => q.quotes.length + '/' + o.outbox.length)`);
  const countsBeforeOffline = await backendCounts();
  await cdp('Network.enable');
  await cdp('Network.emulateNetworkConditions', {
    offline: true, latency: 0, downloadThroughput: 0, uploadThroughput: 0,
  });
  await waitFor('navigator.onLine === false', 'browser reports offline');
  await waitFor('document.getElementById("offlineBanner") && !document.getElementById("offlineBanner").hidden',
    'offline banner visible');
  const banner = await evaluate(`(() => { const b = document.getElementById('offlineBanner');
    return b.getAttribute('role') + '|' + b.getAttribute('aria-live') + '|' + b.textContent; })()`);
  if (!banner.startsWith('status|polite|') || !/offline/i.test(banner) || !/nothing/i.test(banner)) {
    throw new Error('offline banner live region/text wrong: ' + banner);
  }
  pass('offline: offline banner appears (role=status, aria-live=polite): ' + banner.split('|')[2].slice(0, 90));

  await click('#submitBtn');
  await waitFor('document.getElementById("formError").textContent.includes("offline") && document.getElementById("formError").textContent.includes("nothing was sent")',
    'offline submit plain-English error');
  const preserved = await evaluate(`[document.getElementById('clientName').value,
    document.getElementById('jobNotes').value,
    document.getElementById('sitePostcode').value,
    document.getElementById('offlineBanner').hidden].join('|')`);
  if (preserved !== 'Offline Fixture Customer|Fix the offline tap and check for leaks (fixture).|SW6 1AA|false') {
    throw new Error('offline submit did not preserve input/banner: ' + preserved);
  }
  pass('offline: offline submit sends nothing, plain-English error shown, typed input preserved, banner stays');

  await cdp('Network.emulateNetworkConditions', {
    offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1,
  });
  await waitFor('navigator.onLine === true', 'browser back online');
  await waitFor('document.getElementById("offlineBanner").hidden', 'offline banner cleared');
  const countsAfterOffline = await backendCounts();
  if (countsAfterOffline !== countsBeforeOffline) {
    throw new Error(`offline submit changed backend state: ${countsBeforeOffline} -> ${countsAfterOffline}`);
  }
  await click('#submitBtn');
  await waitFor('document.getElementById("formResult").textContent.includes("Pending Review")',
    'same submit works back online');
  pass('offline: back online: banner clears, backend quotes/outbox unchanged by offline attempt (' +
    countsBeforeOffline + '), same preserved submit then lands Pending Review');

  // 6b) Settings partial write (APEX-048, round-14; Matrix round-13
  // FAIL): connectivity drops AFTER the first PUT (/settings) commits
  // but before the second PUT (/rate-card). The page must say partly
  // saved (settings saved, rate card NOT saved), never claim nothing
  // was sent/changed, clear the stale earlier success note, preserve
  // typing, and a retry without retyping must save the rate.
  await goto('/app/settings.html');
  await waitFor(bodyHas('Signed in as'), 'signed in on settings for partial-write check');
  await waitFor('document.getElementById("maxJobs").value === "4" && document.getElementById("rate").value === "55.00"',
    'settings loaded (capacity 4, rate 55)');
  // Create a genuine stale success note first (the PR4 probe saw the
  // earlier GBP55 saved note still visible during the partial failure).
  await click('#saveBtn');
  await waitFor('document.getElementById("savedNote").textContent.includes("55")', 'stale success note present');
  await fill('maxJobs', '6');
  await fill('rate', '60');
  // Pause the /settings PUT response, drop offline, then release it:
  // the first write commits server-side, the rate-card write is then
  // refused by the offline guard before any request is sent.
  await cdp('Fetch.enable', { patterns: [{ urlPattern: '*api/settings*', requestStage: 'Response' }] });
  const pausedBefore = cdpEvents.filter((m) => m.method === 'Fetch.requestPaused').length;
  await click('#saveBtn');
  let paused = null;
  for (let i = 0; i < 80 && !paused; i += 1) {
    const hits = cdpEvents.filter((m) => m.method === 'Fetch.requestPaused');
    if (hits.length > pausedBefore) paused = hits[hits.length - 1];
    else await sleep(250);
  }
  if (!paused) throw new Error('settings PUT response was not paused by Fetch intercept');
  await cdp('Network.emulateNetworkConditions', {
    offline: true, latency: 0, downloadThroughput: 0, uploadThroughput: 0,
  });
  await waitFor('navigator.onLine === false', 'browser offline between the two writes');
  try {
    await cdp('Fetch.continueResponse', { requestId: paused.params.requestId });
  } catch {
    await cdp('Fetch.continueRequest', { requestId: paused.params.requestId });
  }
  await cdp('Fetch.disable').catch(() => {});
  await waitFor('document.getElementById("settingsError").textContent.includes("Partly saved")',
    'partial-save message after connectivity loss between writes');
  const partial = await evaluate(`(() => ({
    error: document.getElementById('settingsError').textContent,
    savedNote: document.getElementById('savedNote').textContent,
    maxJobs: document.getElementById('maxJobs').value,
    rate: document.getElementById('rate').value,
  }))()`);
  if (!partial.error.includes('area, hours and capacity were saved')) throw new Error('partial message does not say settings saved: ' + partial.error);
  if (!partial.error.includes('rate card was NOT saved')) throw new Error('partial message does not say rate card not saved: ' + partial.error);
  if (partial.error.includes('nothing was sent or changed')) throw new Error('false blanket nothing-changed claim after partial write: ' + partial.error);
  if (partial.savedNote !== '') throw new Error('stale success note still visible during partial failure: ' + partial.savedNote);
  if (partial.maxJobs !== '6' || partial.rate !== '60') throw new Error('typing not preserved after partial failure: ' + JSON.stringify(partial));
  pass('settings partial write: offline after first PUT commits -> partly-saved message (settings saved, rate card NOT saved), no nothing-changed claim, stale success note cleared, typing preserved');

  await cdp('Network.emulateNetworkConditions', {
    offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1,
  });
  await waitFor('navigator.onLine === true', 'browser back online after partial write');
  const persisted = await evaluate(`Promise.all([
      fetch('/api/settings', { credentials: 'include' }).then(r => r.json()),
      fetch('/api/rate-card', { credentials: 'include' }).then(r => r.json()),
    ]).then(([s, r]) => s.settings.capacity.maxJobsPerDay + '/' + r.rateCard.hourlyRatePence)`);
  if (persisted !== '6/5500') {
    throw new Error('persisted state does not match partial message (capacity 6 saved, rate still 5500): ' + persisted);
  }
  // Safe retry without retyping: same preserved inputs save the rate.
  await click('#saveBtn');
  await waitFor('document.getElementById("savedNote").textContent.includes("60")', 'retry saves rate without retyping');
  const afterRetry = await evaluate(`Promise.all([
      fetch('/api/settings', { credentials: 'include' }).then(r => r.json()),
      fetch('/api/rate-card', { credentials: 'include' }).then(r => r.json()),
    ]).then(([s, r]) => s.settings.capacity.maxJobsPerDay + '/' + r.rateCard.hourlyRatePence)`);
  if (afterRetry !== '6/6000') throw new Error('retry did not persist capacity 6 + rate 6000: ' + afterRetry);
  pass('settings partial write: persisted capacity 6 / rate 5500 matched the message; back-online retry without retyping saved rate 6000, no duplicate');

  // 6c) Notification never covers controls (APEX-048, round-16;
  // Matrix comment 8308536886 on round-15): pointer-transparent
  // overlay still visually occluded Save and a tap on the visible
  // toast activated the obscured control. The status message now
  // lives in a reserved in-flow region at the top of <main> (never
  // fixed/sticky). At every PR4 viewport, bottom scroll: Save is
  // visible and hit-testable while the toast shows, the two rects
  // do not overlap in document coordinates, a real touch tap on
  // the notification causes zero mutation requests, and a
  // deliberate Save tap causes exactly one save sequence
  // (PUT /api/settings then PUT /api/rate-card). Keyboard focus
  // stays usable and is never trapped in the notification.
  await evaluate(`(() => {
    if (!window.__putsInstalled) {
      window.__putsInstalled = true;
      window.__puts = [];
      const origFetch = window.fetch.bind(window);
      window.fetch = (url, opts = {}) => {
        if ((opts.method || 'GET').toUpperCase() === 'PUT') {
          window.__puts.push(new URL(url, location.href).pathname);
        }
        return origFetch(url, opts);
      };
    }
    return true;
  })()`);
  const toastViewports = [[320, 568], [375, 812], [430, 932], [844, 390]];
  for (const [vw, vh] of toastViewports) {
    await cdp('Emulation.setDeviceMetricsOverride', {
      width: vw, height: vh, deviceScaleFactor: 2, mobile: true,
    });
    await cdp('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 });
    await evaluate('window.__puts = []');
    await click('#saveBtn');
    await waitFor('window.__puts.length === 2', `save sequence at ${vw}x${vh}`);
    await waitFor('document.querySelector(".toast") && !document.querySelector(".toast").hidden && document.querySelector(".toast").textContent.includes("Settings saved")',
      `success toast visible at ${vw}x${vh}`);
    await evaluate('window.scrollTo({ top: document.body.scrollHeight, behavior: "instant" })');
    await sleep(250);
    const probe = await evaluate(`(() => {
      const save = document.getElementById('saveBtn');
      const toast = document.querySelector('.toast');
      const region = document.querySelector('.toast-region');
      const sr = save.getBoundingClientRect();
      const tr = toast.getBoundingClientRect();
      const cx = sr.left + sr.width / 2;
      const cy = sr.top + sr.height / 2;
      const hit = document.elementFromPoint(cx, cy);
      const doc = (r) => ({ left: r.left + scrollX, top: r.top + scrollY,
        right: r.right + scrollX, bottom: r.bottom + scrollY });
      const sd = doc(sr); const td = doc(tr);
      return {
        cx, cy,
        toastVisible: !toast.hidden && toast.textContent.includes('Settings saved'),
        toastPosition: getComputedStyle(toast).position,
        regionPosition: getComputedStyle(region).position,
        pointerEvents: getComputedStyle(toast).pointerEvents,
        role: toast.getAttribute('role'),
        ariaLive: toast.getAttribute('aria-live'),
        regionInMainFirst: region.parentElement.tagName === 'MAIN' &&
          region.parentElement.firstElementChild === region,
        overlapsSave: td.left < sd.right && td.right > sd.left &&
          td.top < sd.bottom && td.bottom > sd.top,
        saveInViewport: sr.top >= 0 && sr.bottom <= innerHeight &&
          sr.left >= 0 && sr.right <= innerWidth,
        hitId: hit ? (hit.id || hit.className || hit.tagName) : null,
      };
    })()`);
    if (!probe.toastVisible || probe.toastPosition !== 'static' ||
        probe.regionPosition !== 'static' || probe.pointerEvents !== 'none' ||
        probe.role !== 'status' || probe.ariaLive !== 'polite' ||
        !probe.regionInMainFirst || probe.overlapsSave ||
        !probe.saveInViewport || probe.hitId !== 'saveBtn') {
      throw new Error(`notification covers/blocks Save at ${vw}x${vh}: ` + JSON.stringify(probe));
    }
    // Tap the notification itself: zero mutation requests.
    await evaluate('document.querySelector(".toast").scrollIntoView({ block: "center", behavior: "instant" })');
    await sleep(250);
    const toastCentre = await evaluate(`(() => {
      const r = document.querySelector('.toast').getBoundingClientRect();
      const cx = r.left + r.width / 2; const cy = r.top + r.height / 2;
      const hit = document.elementFromPoint(cx, cy);
      return { cx, cy,
        hitControl: hit && hit.closest ? Boolean(hit.closest('button,a,input,select,textarea,label')) : null };
    })()`);
    if (toastCentre.hitControl) {
      throw new Error(`notification centre hits a control at ${vw}x${vh}: ` + JSON.stringify(toastCentre));
    }
    await evaluate('window.__puts = []');
    await cdp('Input.dispatchTouchEvent', {
      type: 'touchStart', touchPoints: [{ x: toastCentre.cx, y: toastCentre.cy, id: 1 }],
    });
    await cdp('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await sleep(600);
    const putsAfterToastTap = await evaluate('window.__puts');
    if (putsAfterToastTap.length !== 0) {
      throw new Error(`tap on notification mutated at ${vw}x${vh}: ` + JSON.stringify(putsAfterToastTap));
    }
    // Deliberate Save tap: exactly one save sequence.
    await evaluate('window.scrollTo({ top: document.body.scrollHeight, behavior: "instant" })');
    await sleep(250);
    const saveCentre = await evaluate(`(() => {
      const r = document.getElementById('saveBtn').getBoundingClientRect();
      return { cx: r.left + r.width / 2, cy: r.top + r.height / 2 };
    })()`);
    await cdp('Input.dispatchTouchEvent', {
      type: 'touchStart', touchPoints: [{ x: saveCentre.cx, y: saveCentre.cy, id: 1 }],
    });
    await cdp('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await waitFor('window.__puts.length === 2', `deliberate Save sequence at ${vw}x${vh}`);
    await sleep(400);
    const putsAfterSaveTap = await evaluate('window.__puts');
    if (JSON.stringify(putsAfterSaveTap) !== JSON.stringify(['/api/settings', '/api/rate-card'])) {
      throw new Error(`deliberate Save tap was not exactly one save sequence at ${vw}x${vh}: ` +
        JSON.stringify(putsAfterSaveTap));
    }
  }
  pass('notification region: reserved in-flow at top of main (static, role=status aria-live=polite), Save visible/hit-testable and rects never overlap at bottom scroll 320x568, 375x812, 430x932, 844x390');
  pass('notification tap: real touch tap on the visible notification causes zero mutation PUTs at all four viewports; deliberate Save tap causes exactly one save sequence (PUT /api/settings then /api/rate-card)');
  // Keyboard: focus stays on Save while the toast shows, Tab moves
  // on to the app bar, the notification is not focusable/trapping.
  await cdp('Emulation.setDeviceMetricsOverride', {
    width: 375, height: 812, deviceScaleFactor: 2, mobile: true,
  });
  await evaluate('window.__puts = []');
  await click('#saveBtn');
  await waitFor('window.__puts.length === 2', 'keyboard-check save sequence');
  await waitFor('document.querySelector(".toast") && !document.querySelector(".toast").hidden',
    'toast visible for keyboard check');
  await evaluate('document.getElementById("saveBtn").focus()');
  const focusBefore = await evaluate('document.activeElement && document.activeElement.id');
  if (focusBefore !== 'saveBtn') throw new Error('focus not on Save while toast visible: ' + focusBefore);
  await cdp('Input.dispatchKeyEvent', {
    type: 'keyDown', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9,
  });
  await cdp('Input.dispatchKeyEvent', {
    type: 'keyUp', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9,
  });
  await sleep(250);
  const focusAfter = await evaluate(`(() => ({
    tag: document.activeElement && document.activeElement.tagName,
    href: document.activeElement && document.activeElement.getAttribute('href'),
    toastTabIndex: document.querySelector('.toast').getAttribute('tabindex'),
  }))()`);
  if (focusAfter.tag !== 'A' || focusAfter.href !== 'dispatch.html' ||
      focusAfter.toastTabIndex !== null) {
    throw new Error('keyboard focus trapped or notification focusable: ' + JSON.stringify(focusAfter));
  }
  pass('notification keyboard: focus stays on Save while toast shows, Tab moves to app bar Dispatch link, notification not focusable');
  await cdp('Emulation.clearDeviceMetricsOverride').catch(() => {});
  await cdp('Emulation.setTouchEmulationEnabled', { enabled: false }).catch(() => {});

  // 7) Live page autorun workflow.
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
