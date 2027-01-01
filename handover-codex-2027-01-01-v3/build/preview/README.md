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

Pages: `/` website, `/app/dispatch.html` etc. `/app/live.html` runs
the fixture job from the browser through the real `/api` backend
(register → settings → dispatch → Pending Review, fixture ETA).
API: `/api/*`
(register is open in this preview only so the fixture workflow can be
tried; the production handler refuses public registration).

## Test

```sh
node test-preview.cjs                        # 138 page/pricing checks
node --test test/fixture-workflow.test.mjs  # full fixture workflow
```

Fixture workflow proven: register → settings → dispatch (fixture ETA,
labelled) → quote Pending Review → duplicate intake reconciles →
approve with reviewed version → replay is duplicate → exactly one
queued `customer-quote-approved` outbox entry, status pending.

## Honest gaps

- Most pages still render fixture data from `public/assets/apex.js`;
  `/app/live.html` + the workflow test prove live API wiring.
  Page-by-page live-data rendering is the next slice.
- Live Google Maps key exists in Cloud Console (billing linked
  31 Dec) but is not used here; real per-leg Maps/ETA + attribution
  remain separately gated.
- No live Make/ServiceM8/Xero/Levy & Loom activation, no native
  packaging (Codex), no CI run yet (workflow local, nested path).
