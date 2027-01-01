# Apex website redesign — checkpoint, 1 Jan 2027 (Workstream A)

Status: EXECUTED locally, private preview only. Nothing published, no spend,
no production change. Builder evidence only — Matrix must verify; this is
not release clearance and launch remains NOT READY overall.

## Pages finalised (9)
Website: `index.html` (clipboard hero, blank rate = no price, Approve off
until priced), `how.html` (ledger walkthrough), `who.html` (1–5 operatives,
trade filter), `get-started.html` (£495 + £79/month via Levy & Loom, form
shows what would send, sends/charges nothing).
App: `app/dispatch.html` (dictate/type instead → Pending Review),
`app/quotes.html` (blank rate blocks Approve), `app/holds.html`
(confirm/next/cancel, duplicate protection), `app/route.html` (Maps/
routing/ETA stated P0 not live, no invented times, no Coming Soon),
`app/settings.html` (empty rate card, auto-confirm off by default).

## Final polish this run
- Skip-to-content link + `<main id="main">` landmark on all 9 pages.
- Meta descriptions on all 4 website pages; theme-color `#111827` all pages.
- All buttons explicitly `type="button"` (no accidental form submits).
- Tests extended to guard the above plus one-h1 per page.

## Evidence
- `node test-preview.js` → **169 passed, 0 failed** (was 138): pricing
  rules, blank-rate blocking, Pending Review default, auto-confirm off,
  £495/£79 Levy & Loom, no Stripe, no Coming Soon, inline JS parses,
  every local link resolves, skip link/main/h1/button-type, meta descriptions.
- All 9 pages HTTP 200 served locally (in-process check, 1 Jan 2027).
- Screenshots: `screenshots/final-2027-01-01/` — desktop 1280×900 and
  mobile 390×844 for all 9 pages (headless Chromium), plus earlier
  `screenshots/` set visually checked (home desktop, dispatch mobile).
- Synced into integrated bundle `~/workspace/apex-build-2026-12-31/preview/public/`
  (HTML + style.css; `diff -rq app/` clean) so Matrix/Codex see same pages.

## Rules held
Pending Review default; blank rate = no price, never invented; £495+£79
Levy & Loom only, Apex never holds customer money; charcoal `#111827` /
orange `#F97316` / warm stone `#F5F3ED`; responsive, 44px+ targets,
visible focus, labelled controls, reduced-motion respected.

## Honest gaps
Fixture data only in this static preview (backend wiring lives in the
integrated bundle); live Google Maps routing/ETA not activated here
(billing linked 31 Dec, key in console, activation gated); voice uses
browser dictation, Groq path not wired in preview; native packaging is
Codex's, untouched.
