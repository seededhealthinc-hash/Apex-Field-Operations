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

test('route page keeps launch-essential Maps honesty, fixture ETA labelled', () => {
  const html = read('public/app/route.html');
  assert.match(html, /launch-essential/);
  assert.match(html, /fixture ETA, not live Maps/);
  assert.doesNotMatch(html, /google\.maps|maps\.googleapis/, 'no fake live Maps embed');
});
