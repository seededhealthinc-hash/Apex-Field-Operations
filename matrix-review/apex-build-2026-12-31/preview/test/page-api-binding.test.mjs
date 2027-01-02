// Page-to-API binding checks (round-10): every app page must get its
// primary data/actions from the real /api through the bundled
// api-client, with no browser-storage fixture state anywhere.
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const previewDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => readFileSync(path.join(previewDir, rel), 'utf8');

const PAGES = {
  'public/app/dispatch.html': ['api.submitDispatch', 'api.getRateCard'],
  'public/app/quotes.html': ['api.listQuotes', 'api.getQuote', 'api.decideQuote', 'api.reviseQuoteLines', 'reviewedVersion'],
  'public/app/holds.html': ['api.listHolds', 'api.decideHold', 'api.listQuotes'],
  'public/app/route.html': ['api.listQuotes', 'api.listHolds'],
  'public/app/settings.html': ['api.getSettings', 'api.saveSettings', 'api.getRateCard', 'api.saveRateCard', 'api.getPaymentPlan'],
  'public/app/live.html': ['api.register', 'api.saveSettings', 'api.submitDispatch', 'api.listQuotes', 'api.decideQuote', 'api.listOutbox'],
};

test('app-api binds through the bundled api-client, cookie session, no storage', () => {
  const appApi = read('public/assets/app-api.js');
  assert.match(appApi, /from '\.\/api-client\.js'/, 'app-api imports the bundled api-client');
  assert.match(appApi, /baseUrl: window\.location\.origin \+ '\/api'/);
  assert.match(appApi, /api\.me\(\)/, 'boot checks the cookie session via /api/me');
  assert.match(appApi, /api\.login\(/, 'sign-in via api-client');
  assert.match(appApi, /api\.register\(/, 'fixture register via api-client');
  assert.match(appApi, /type="password"/, 'password fields are password inputs');
  assert.doesNotMatch(appApi, /localStorage|sessionStorage/, 'no web storage in app-api');
});

test('bundled api-client copy matches frontend source and exposes register/outbox', () => {
  const bundled = read('public/assets/api-client.js');
  const source = readFileSync(path.join(previewDir, '..', 'frontend', 'api-client.js'), 'utf8');
  assert.equal(bundled, source, 'preview api-client copy is identical to frontend/api-client.js');
  assert.match(bundled, /async register\(/);
  assert.match(bundled, /'\/auth\/register'/);
  assert.match(bundled, /listOutbox\(\)/);
  assert.match(bundled, /'\/outbox'/);
  assert.doesNotMatch(bundled, /localStorage|sessionStorage/, 'api-client stores nothing in web storage');
});

for (const [page, needles] of Object.entries(PAGES)) {
  test(`${page} binds to /api via app-api with honest labelling`, () => {
    assert.ok(existsSync(path.join(previewDir, page)), `${page} exists (canonical source)`);
    const html = read(page);
    assert.match(html, /from '\.\.\/assets\/app-api\.js'/, 'imports shared app-api binding');
    assert.match(html, /bootAppPage\(/, 'boots through auth/session check');
    assert.match(html, /id="authPanel"/, 'auth panel mount present');
    assert.match(html, /PRIVATE PREVIEW/, 'preview labelling');
    assert.match(html, /fixture/i, 'fixture labelling');
    assert.doesNotMatch(html, /localStorage|sessionStorage/, 'no browser-storage state');
    assert.doesNotMatch(html, /assets\/apex\.js/, 'does not load the old fixture script');
    assert.doesNotMatch(html, /coming soon/i, 'no Coming Soon camouflage');
    assert.doesNotMatch(html, /stripe/i, 'no Stripe');
    for (const needle of needles) {
      assert.ok(html.includes(needle), `${page} calls ${needle}`);
    }
  });
}

test('website script carries no fixture seed or storage state', () => {
  const apex = read('public/assets/apex.js');
  assert.doesNotMatch(apex, /localStorage|sessionStorage|seed\(\)|Q-1041/);
  assert.match(apex, /logoHTML/);
});

test('quotes approval is blocked on incomplete price in the page', () => {
  const html = read('public/app/quotes.html');
  assert.match(html, /!complete \|\| decided \? 'disabled'/, 'approve disabled while price incomplete');
  assert.match(html, /Price incomplete/);
  assert.match(html, /reviewedVersion: q\.quoteVersion/, 'approve carries the reviewed version');
});

test('quotes approval guard covers dirty/invalid/save-in-flight edits (round-11)', () => {
  // Behavioural proof is the real-DOM browser workflow; these checks pin
  // the guard wiring so it cannot be silently dropped from the page.
  const html = read('public/app/quotes.html');
  assert.match(html, /function readLineEdits\(box, q\)/, 'visible inputs compared with saved lines');
  assert.match(html, /function updateEditGuard\(\)/, 'single guard updates button state');
  assert.match(html, /approveBtn\.disabled = !complete \|\| decided \|\| blocked/, 'approve disabled while blocked');
  assert.match(html, /changeBtn\.disabled = decided \|\| blocked/, 'change blocked while dirty');
  assert.match(html, /rejectBtn\.disabled = decided \|\| blocked/, 'reject blocked while dirty');
  assert.match(html, /addEventListener\('input', updateEditGuard\)/, 'guard flags edits immediately on input');
  assert.match(html, /id="unsavedNote"/, 'unsaved-changes notice present');
  assert.match(html, /id="discardLinesBtn"/, 'explicit discard control present');
  assert.match(html, /state\.dirty \|\| state\.invalid/, 'handler re-reads edits and blocks dirty/invalid');
  assert.match(html, /saveInFlight/, 'save-in-flight blocks approval');
  assert.match(html, /Review freshly saved v/, 'fresh version/total shown after save');
  const browser = read('test/browser-workflow.mjs');
  assert.match(browser, /clearing a saved rate/, 'browser regression: clear saved rate');
  assert.match(browser, /concurrent approve during save blocked/, 'browser regression: save-in-flight');
  assert.match(browser, /no queued send/, 'browser regressions assert no queued send while dirty');
});

test('quotes detail-reload guard covers filter/card/async paths (round-12)', () => {
  const html = read('public/app/quotes.html');
  assert.match(html, /function detailReloadBlock\(opts = \{\}\)/, 'central reload block check');
  assert.match(html, /function guardDetailReload\(action, opts = \{\}\)/, 'central reload guard');
  assert.match(html, /editState = readLineEdits\(box, detail\)/, 'guard fresh-reads visible inputs, not cached state');
  assert.match(html, /guardDetailReload\('switching the quotes filter'\)/, 'filter guarded before filter state changes');
  assert.match(html, /reloading this quote/, 'same-card click guarded');
  assert.match(html, /opening another quote/, 'other-card click guarded');
  assert.match(html, /applying the refreshed quotes list/, 'late queue response re-checked');
  assert.match(html, /applying the loaded quote/, 'late detail response re-checked');
  assert.match(html, /seq !== detailLoadSeq/, 'stale async loads cannot replace the draft');
  assert.match(html, /decisionInFlight && opts\.bypassInFlight !== 'decision'/, 'decision in flight blocks reloads');
  assert.match(html, /saveInFlight && opts\.bypassInFlight !== 'save'/, 'save in flight blocks reloads');
  assert.match(html, /beforeunload/, 'page unload guarded while dirty');
  const browser = read('test/browser-workflow.mjs');
  assert.match(browser, /filter click while dirty/, 'browser regression: filter while dirty');
  assert.match(browser, /same-card click while dirty/, 'browser regression: same card while dirty');
  assert.match(browser, /late refresh response/, 'browser regression: late async response');
});

test('offline states: banner live region + mutating guard sends nothing (APEX-048, round-13)', () => {
  // Behavioural proof is the real-DOM browser workflow (CDP network
  // emulation); these checks pin the shared wiring in app-api so no
  // app page can silently lose it.
  const appApi = read('public/assets/app-api.js');
  assert.match(appApi, /navigator\.onLine === false/, 'offline detected from navigator.onLine');
  assert.match(appApi, /id = 'offlineBanner'/, 'offline banner element');
  assert.match(appApi, /setAttribute\('role', 'status'\)/, 'banner is a status live region');
  assert.match(appApi, /setAttribute\('aria-live', 'polite'\)/, 'banner announces via aria-live');
  assert.match(appApi, /addEventListener\('offline', paintOfflineBanner\)/, 'offline event shows banner');
  assert.match(appApi, /addEventListener\('online', paintOfflineBanner\)/, 'online event clears banner');
  assert.match(appApi, /export function installOfflineBanner\(\)/, 'banner installer exported');
  assert.match(appApi, /installOfflineBanner\(\);\n  installToastRegion\(\);\n  paintLogo\(\);/, 'every app page boot installs the banner');
  assert.match(appApi, /You're offline, so nothing was sent or changed/, 'plain-English offline message');
  assert.match(appApi, /outcomeUnknown: false/, 'offline refusal is definite: request never sent');
  for (const method of ['submitDispatch', 'decideQuote', 'decideHold', 'reviseQuoteLines',
    'saveSettings', 'saveRateCard', 'createHold', 'login', 'register', 'logout']) {
    assert.ok(appApi.includes(`'${method}'`), `mutating guard covers ${method}`);
  }
  assert.match(appApi, /if \(isOffline\(\)\) \{\n      installOfflineBanner\(\); \/\/ make sure the banner is showing\n      throw offlineError\(\);/,
    'guard refuses before any request while offline');
  const css = read('public/assets/style.css');
  assert.match(css, /\.offline-banner\{/, 'banner styled visibly');
  const browser = read('test/browser-workflow.mjs');
  assert.match(browser, /emulateNetworkConditions/, 'browser regression uses real network emulation');
  assert.match(browser, /offline banner appears/, 'browser regression: banner appears offline');
  assert.match(browser, /offline submit sends nothing/, 'browser regression: offline submit sends nothing, input preserved');
  assert.match(browser, /back online: banner clears/, 'browser regression: banner clears and submit works online');
});

test('settings partial write: per-write tracking, no blanket no-change (APEX-048, round-14)', () => {
  // Behavioural proof is the browser workflow (Fetch response pause +
  // offline between the two PUTs, persisted state vs message, retry);
  // these checks pin the settings page wiring.
  const html = read('public/app/settings.html');
  assert.match(html, /let settingsSaved = false;/, 'tracks settings sub-operation');
  assert.match(html, /let rateSaved = false;/, 'tracks rate-card sub-operation');
  assert.match(html, /settingsSaved = true;/, 'settings commit recorded');
  assert.match(html, /rateSaved = true;/, 'rate-card commit recorded');
  assert.match(html, /savedNote'\)\.textContent = '';/, 'stale success note cleared at submit start');
  assert.match(html, /Partly saved: your area, hours and capacity were saved, but your rate card was NOT saved/,
    'explicit partial message');
  assert.match(html, /whether the rate card saved is unknown/, 'unknown rate outcome named honestly');
  assert.match(html, /may already have been saved — do not assume nothing changed/,
    'unknown first-write outcome never claims nothing changed');
  assert.match(html, /error\.code === 'OFFLINE'/, 'offline-at-entry keeps accurate nothing-sent path');
  assert.doesNotMatch(html, /Settings did not save\. Nothing was changed/,
    'blanket no-change fallback removed');
  const browser = read('test/browser-workflow.mjs');
  assert.match(browser, /settings partial write: offline after first PUT commits/,
    'browser regression: connectivity loss between writes');
  assert.match(browser, /persisted capacity 6 \/ rate 5500 matched the message/,
    'browser regression: persisted state compared with message + safe retry');
});

test('notification is a reserved in-flow region, never an overlay (APEX-048, round-16)', () => {
  // Behavioural proof is the browser workflow (four-viewport bottom
  // scroll, notification tap = zero PUTs, deliberate Save = one save
  // sequence, keyboard focus); these checks pin the CSS/JS wiring so
  // the notification cannot silently become a covering overlay again.
  const css = read('public/assets/style.css');
  assert.match(css, /\.toast-region\{min-height:58px;/, 'reserved in-flow region height');
  assert.match(css, /\.toast\{pointer-events:none;/, 'notification is pointer-transparent');
  assert.doesNotMatch(css, /\.toast\{[^}]*position:(fixed|sticky|absolute)/,
    'notification is never a positioned overlay');
  const appApi = read('public/assets/app-api.js');
  assert.match(appApi, /export function installToastRegion\(\)/, 'shared region installer');
  assert.match(appApi, /host\.insertBefore\(region, host\.firstChild\)/,
    'region is first in main, in normal flow');
  assert.match(appApi, /installToastRegion\(\);\n  paintLogo\(\);|installOfflineBanner\(\);\n  installToastRegion\(\);/,
    'region installed at boot, live region exists before any message');
  assert.match(appApi, /t\.setAttribute\('role', 'status'\);\n    t\.setAttribute\('aria-live', 'polite'\);/,
    'notification remains a polite status live region');
  const browser = read('test/browser-workflow.mjs');
  assert.match(browser, /notification region: reserved in-flow at top of main/,
    'browser regression: four-viewport no-overlap bottom scroll');
  assert.match(browser, /tap on the visible notification causes zero mutation PUTs/,
    'browser regression: notification tap mutates nothing');
  assert.match(browser, /deliberate Save tap causes exactly one save sequence/,
    'browser regression: deliberate Save tap, one sequence');
  assert.match(browser, /notification keyboard: focus stays on Save/,
    'browser regression: keyboard focus usable, not trapped');
});

test('route page keeps launch-essential Maps honesty, fixture ETA labelled', () => {
  const html = read('public/app/route.html');
  assert.match(html, /launch-essential/);
  assert.match(html, /fixture ETA, not live Maps/);
  assert.doesNotMatch(html, /google\.maps|maps\.googleapis/, 'no fake live Maps embed');
});
