# Apex integrated private preview bundle (1 Jan 2027)

One recoverable bundle: redesigned website + app pages (`public/`,
from `apex-preview-2026-12-31`) served with the real verified backend
slices (`../backend`: auth, secure persistence, dispatch, quotes,
holds, outbox, booking gates) and the frontend API client
(`public/assets/api-client.js`, copy of `../frontend/api-client.js`).

**Local only. Nothing live, published, sent, or charged.** Maps/ETA
uses the labelled fixture provider (no live key used here); the store
is in-memory; customer sends are only queued in the outbox, never sent.
The server binds loopback and refuses to start in production.

## Run

```sh
cd preview
node server.mjs          # http://127.0.0.1:8765/
```

Pages: `/` website, `/app/dispatch.html` etc. Every app page binds to
the real `/api` backend through `public/assets/app-api.js` →
`public/assets/api-client.js` (cookie session, sign-in / fixture
register panel on each page, no browser-storage state): dispatch
submit, quotes list/detail/decision (approve carries reviewedVersion,
incomplete price blocks), holds list/decisions, route from backend
quotes/holds (fixture ETA labelled), settings + rate card get/save.
`/app/live.html` runs the fixture job end to end in the browser.
API: `/api/*`
(register is open in this preview only so the fixture workflow can be
tried; the production handler refuses public registration).

## Test

```sh
node test-preview.cjs                        # page/content checks
node --test test/fixture-workflow.test.mjs test/page-api-binding.test.mjs
node test/browser-workflow.mjs               # real Chromium page workflow (skips honestly if no Chrome)
```

Fixture workflow proven: register → settings → dispatch (fixture ETA,
labelled) → quote Pending Review → duplicate intake reconciles →
approve with reviewed version → replay is duplicate → exactly one
queued `customer-quote-approved` outbox entry, status pending.

## Honest gaps

- App pages are API-bound (round-10); website pages are static.
  Real-device/accessibility parity and native packaging (Codex)
  remain unverified.
- Live Google Maps key exists in Cloud Console (billing linked
  31 Dec) but is not used here; real per-leg Maps/ETA + attribution
  remain separately gated.
- No live Make/ServiceM8/Xero/Levy & Loom activation, no native
  packaging (Codex), CI: repo-root workflow added on the PR3 branch only (round-10); see MATRIX-SUBMISSION.md for run evidence.
