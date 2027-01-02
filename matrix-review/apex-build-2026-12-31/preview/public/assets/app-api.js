/**
 * Apex app pages — shared API binding (round-10 slice).
 *
 * Every app page (dispatch, quotes, holds, route, settings, live)
 * gets its primary data and actions from the real backend under
 * `/api` through the bundled api-client (`./api-client.js`, a copy of
 * `frontend/api-client.js`). There is NO browser-storage fixture state:
 * nothing here reads or writes web storage, so a page that shows a
 * quote, hold, route stop or setting is showing backend state.
 *
 * Auth: web cookie session. The session token lives only in the
 * HttpOnly cookie set by the server; page script never sees it. The
 * CSRF token returned by /api/me (and login/register) is held in
 * memory by the api-client. Passwords are typed into password fields,
 * sent once to /api/auth/*, cleared from the form immediately, and
 * never stored or logged.
 *
 * Preview labelling: this bundle is a private preview with fixture
 * data and a fixture ETA provider. Registration is open in the
 * preview server only so a fixture account can be created; the
 * production handler refuses public registration. Nothing here sends
 * to a customer, charges, or publishes: approvals only queue an
 * outbox entry (status pending) in this preview.
 */
import { createApexApiClient, ApexApiError } from './api-client.js';

export { ApexApiError };

/**
 * Offline states (APEX-048). When the device reports no connection:
 * - a visible banner (live region) says so in plain English;
 * - every API-mutating action is refused locally BEFORE any request
 *   is sent, so nothing is queued, sent or changed server-side and
 *   whatever the user typed stays on the page for a retry once back
 *   online (idempotency keys are untouched, so the retry is the same
 *   attempt, never a duplicate).
 * Reads are not blocked here; they fail through the api-client with
 * its plain-English connection error. Online behaviour is unchanged.
 */
export const OFFLINE_MESSAGE =
  "You're offline, so nothing was sent or changed. What you typed is " +
  'still on this page — reconnect, then press again.';
export const OFFLINE_BANNER_TEXT =
  "You're offline. Nothing you press will be sent until you're back " +
  'online — your typing stays on this page.';

export function isOffline() {
  return typeof navigator !== 'undefined' && navigator.onLine === false;
}

let offlineBannerInstalled = false;
let wasOffline = false;

function paintOfflineBanner() {
  if (typeof document === 'undefined' || !document.body) return;
  let banner = document.getElementById('offlineBanner');
  if (!banner) {
    banner = document.createElement('div');
    banner.id = 'offlineBanner';
    banner.className = 'offline-banner';
    banner.setAttribute('role', 'status');
    banner.setAttribute('aria-live', 'polite');
    banner.hidden = true;
    document.body.insertBefore(banner, document.body.firstChild);
  }
  const offline = isOffline();
  if (offline) {
    banner.textContent = OFFLINE_BANNER_TEXT;
    banner.hidden = false;
  } else {
    banner.hidden = true;
    banner.textContent = '';
    if (wasOffline) toast("Back online — you can press again, nothing was sent while you were offline.");
  }
  wasOffline = offline;
}

/** Install the offline banner + online/offline listeners (once). */
export function installOfflineBanner() {
  paintOfflineBanner();
  if (offlineBannerInstalled || typeof window === 'undefined') return;
  offlineBannerInstalled = true;
  window.addEventListener('offline', paintOfflineBanner);
  window.addEventListener('online', paintOfflineBanner);
}

function offlineError() {
  // outcomeUnknown false: the request was never sent, so the safe
  // recovery is simply pressing again once back online.
  return new ApexApiError('OFFLINE', OFFLINE_MESSAGE, {
    status: 0,
    outcomeUnknown: false,
  });
}

const rawApi = createApexApiClient({
  // api-client requires an absolute URL (https, or http on loopback);
  // same-origin /api keeps the cookie session first-party.
  baseUrl: window.location.origin + '/api',
  tokenDelivery: 'cookie',
});

// Every mutating method is guarded the same way, so no app page can
// send, queue or change anything while offline (APEX-048).
const MUTATING_METHODS = [
  'register', 'login', 'acceptInvite', 'logout',
  'saveSettings', 'saveRateCard', 'createQuote',
  'reviseQuoteLines', 'reviseQuoteAppointment', 'decideQuote',
  'submitDispatch', 'createHold', 'decideHold',
];

/** The one API client every app page uses. Cookie session, memory-only CSRF. */
export const api = Object.freeze({
  ...rawApi,
  ...Object.fromEntries(MUTATING_METHODS.map((name) => [name, async (...args) => {
    if (isOffline()) {
      installOfflineBanner(); // make sure the banner is showing
      throw offlineError();
    }
    return rawApi[name](...args);
  }])),
});

export function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, (c) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

/** Integer pence -> £x.xx. Null/blank is no price, never £0. */
export function moneyPence(pence) {
  if (!Number.isInteger(pence)) return null;
  const sign = pence < 0 ? '-' : '';
  const abs = Math.abs(pence);
  return `${sign}£${Math.floor(abs / 100).toLocaleString('en-GB')}.${String(abs % 100).padStart(2, '0')}`;
}

/** Pounds typed by the user -> integer pence. Blank stays blank (null). */
export function poundsToPence(value) {
  const text = String(value ?? '').trim();
  if (text === '') return null;
  const n = Number(text);
  if (!Number.isFinite(n) || n < 0) return undefined; // invalid, caller blocks
  return Math.round(n * 100);
}

export function penceToPoundsInput(pence) {
  return Number.isInteger(pence) ? (pence / 100).toFixed(2) : '';
}

/**
 * Status notifications (APEX-048, round-16): a reserved in-flow
 * region at the top of <main>, installed at boot so the polite live
 * region exists before any message is set. It is never a fixed or
 * sticky overlay, so it can never cover an actionable control, and
 * a tap on the notification itself cannot reach a control beneath
 * it — there is nothing beneath it, it occupies its own space.
 * (Round-15 pointer-events:none alone left visual occlusion and
 * ambiguous tap-through activation; Matrix comment 8308536886.)
 */
export function installToastRegion() {
  if (typeof document === 'undefined' || !document.body) return null;
  let region = document.querySelector('.toast-region');
  if (!region) {
    region = document.createElement('div');
    region.className = 'toast-region';
    const host = document.querySelector('main') || document.body;
    host.insertBefore(region, host.firstChild);
  }
  let t = region.querySelector('.toast');
  if (!t) {
    t = document.createElement('div');
    t.className = 'toast';
    t.setAttribute('role', 'status');
    t.setAttribute('aria-live', 'polite');
    t.hidden = true;
    region.appendChild(t);
  }
  return t;
}

export function toast(msg) {
  const t = installToastRegion();
  if (!t) return;
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(t._h);
  t._h = setTimeout(() => { t.hidden = true; }, 6000);
}

const LOGO = '<svg width="38" height="34" viewBox="0 0 38 34" aria-hidden="true"><path d="M19 2 36 32 H28 L19 15 L10 32 H2 Z" fill="none" stroke="#F97316" stroke-width="4" stroke-linejoin="round"/><path d="M12 25 H26" stroke="#111827" stroke-width="4"/></svg>';

export function paintLogo(href = '../index.html') {
  const el = document.getElementById('logo');
  if (el) {
    el.innerHTML = '<a class="logo" href="' + href + '">' + LOGO +
      '<span><span class="name">APEX</span><br><span class="sub">FIELD OPERATIONS</span></span></a>';
  }
}

/** Pending Review badge from the backend queue, never from local state. */
export async function paintBadgesFromApi() {
  try {
    const { quotes } = await api.listQuotes({ status: 'Pending Review', limit: 50, offset: 0 });
    const n = quotes.length;
    document.querySelectorAll('[data-pending-badge]').forEach((b) => {
      b.textContent = n;
      b.hidden = n === 0;
      b.setAttribute('aria-label', n + ' quotes pending review');
    });
    return n;
  } catch {
    return null; // badge stays as-is; the page itself reports auth/errors
  }
}

export function errorText(error, fallback = 'That did not work. Nothing was changed.') {
  if (error instanceof ApexApiError || (error && typeof error.message === 'string')) {
    const issues = Array.isArray(error.issues) && error.issues.length
      ? ' ' + error.issues.map((i) => i.message).filter(Boolean).join(' ')
      : '';
    return error.message + issues;
  }
  return fallback;
}

function authPanelHtml() {
  return `
  <section class="card" id="authCard" aria-label="Sign in" style="margin-bottom:22px;border-left:10px solid #F97316">
    <h3>Sign in to load your jobs <span class="tape">PRIVATE PREVIEW · FIXTURE ACCOUNT</span></h3>
    <p>This page reads live from the Apex backend in this preview bundle
    (<code>/api</code>) — there is no fixture data stored in your browser.
    Sign in, or create a fixture account to try the flow. Registration is
    open in this preview only; the live service sets accounts up through
    onboarding. Your password is sent once to the backend and is never
    stored in this browser.</p>
    <form id="loginForm" novalidate>
      <div class="form-grid">
        <div class="field"><label class="lbl" for="loginEmail">Email</label>
        <input type="email" id="loginEmail" autocomplete="username" placeholder="you@fixture.example.co.uk"></div>
        <div class="field"><label class="lbl" for="loginPassword">Password</label>
        <input type="password" id="loginPassword" autocomplete="current-password"></div>
      </div>
      <button class="btn" type="submit">Sign in</button>
    </form>
    <details class="ledger" style="margin-top:16px"><summary>Create a fixture account (preview only)</summary>
      <form id="registerForm" novalidate style="padding-top:10px">
        <div class="form-grid">
          <div class="field"><label class="lbl" for="regBusiness">Business name</label>
          <input type="text" id="regBusiness" autocomplete="organization" placeholder="Fixture Plumbing Ltd"></div>
          <div class="field"><label class="lbl" for="regName">Your name</label>
          <input type="text" id="regName" autocomplete="name" placeholder="Fixture Owner"></div>
          <div class="field"><label class="lbl" for="regEmail">Email</label>
          <input type="email" id="regEmail" autocomplete="username" placeholder="owner@fixture.example.co.uk"></div>
          <div class="field"><label class="lbl" for="regPassword">Password (at least 10 characters)</label>
          <input type="password" id="regPassword" autocomplete="new-password"></div>
        </div>
        <button class="btn" type="submit">Create fixture account &amp; sign in</button>
        <p class="hint">Fixture account only — use a made-up password you do not use anywhere else.</p>
      </form>
    </details>
    <p class="notice err" id="authError" hidden role="alert"></p>
  </section>`;
}

function signedInBarHtml(me) {
  const who = esc(me?.user?.displayName || me?.user?.email || 'Signed in');
  const biz = esc(me?.account?.businessName || '');
  return `
  <section class="card" id="authCard" aria-label="Signed in" style="margin-bottom:22px;padding:14px 22px">
    <p style="margin:0">Signed in as <strong>${who}</strong>${biz ? ' · ' + biz : ''}
    <span class="tape">FIXTURE ACCOUNT · PREVIEW</span>
    <button type="button" class="btn ghost small" id="logoutBtn" style="margin-left:12px">Sign out</button></p>
  </section>`;
}

/**
 * Boot an app page against the real /api.
 * - Calls GET /api/me (cookie session). On success renders the signed-in
 *   bar, paints the Pending Review badge from the backend, then runs
 *   `onReady(me)`.
 * - On 401 renders the sign-in / fixture-register panel into
 *   #authPanel and runs `onSignedOut()` (pages show honest empty
 *   states). After a successful sign-in/register the page data loads
 *   through the same onReady path — no reload, no stored token.
 * Returns the me payload, or null when signed out.
 */
function wireLogout() {
  const btn = document.getElementById('logoutBtn');
  if (!btn) return;
  btn.addEventListener('click', async () => {
    // Offline sign-out cannot reach the backend; reloading would lose
    // the page, so say so and stay put (APEX-048).
    if (isOffline()) { installOfflineBanner(); toast(OFFLINE_MESSAGE); return; }
    try { await api.logout(); } catch { /* session already gone */ }
    location.reload();
  });
}

export async function bootAppPage({ onReady, onSignedOut } = {}) {
  installOfflineBanner();
  installToastRegion();
  paintLogo();
  const panel = document.getElementById('authPanel');
  let me = null;
  try {
    me = await api.me();
  } catch (error) {
    if (!(error && error.status === 401)) {
      if (panel) {
        panel.innerHTML = '<p class="notice err" role="alert">Could not reach the Apex backend in this preview: ' +
          esc(errorText(error)) + ' No data is shown rather than guessing.</p>';
      }
      if (onSignedOut) onSignedOut(error);
      return null;
    }
  }
  if (me) {
    if (panel) {
      panel.innerHTML = signedInBarHtml(me);
      wireLogout();
    }
    await paintBadgesFromApi();
    if (onReady) await onReady(me);
    return me;
  }
  if (panel) {
    panel.innerHTML = authPanelHtml();
    const err = document.getElementById('authError');
    const fail = (error) => {
      err.hidden = false;
      err.textContent = errorText(error, 'Sign-in did not work. Check the details and try again.');
    };
    const succeed = async () => {
      err.hidden = true;
      const fresh = await api.me();
      panel.innerHTML = signedInBarHtml(fresh);
      wireLogout();
      await paintBadgesFromApi();
      if (onReady) await onReady(fresh);
    };
    document.getElementById('loginForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      if (isOffline()) { installOfflineBanner(); fail(offlineError()); return; }
      const email = document.getElementById('loginEmail').value.trim();
      const passwordEl = document.getElementById('loginPassword');
      const password = passwordEl.value;
      passwordEl.value = ''; // never keep the password in the page
      try {
        await api.login(email, password);
        await succeed();
      } catch (error) { fail(error); }
    });
    document.getElementById('registerForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      if (isOffline()) { installOfflineBanner(); fail(offlineError()); return; }
      const passwordEl = document.getElementById('regPassword');
      const password = passwordEl.value;
      passwordEl.value = '';
      try {
        await api.register({
          businessName: document.getElementById('regBusiness').value.trim(),
          displayName: document.getElementById('regName').value.trim(),
          email: document.getElementById('regEmail').value.trim(),
          password,
        });
        await succeed();
      } catch (error) { fail(error); }
    });
  }
  if (onSignedOut) onSignedOut(null);
  return null;
}

/** Format an ISO slot/appointment for display; blank stays honest. */
export function whenText(iso) {
  if (!iso) return 'No appointment set';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  return d.toLocaleString('en-GB', {
    weekday: 'short', day: 'numeric', month: 'short',
    hour: 'numeric', minute: '2-digit',
  });
}
