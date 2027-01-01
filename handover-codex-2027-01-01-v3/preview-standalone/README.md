# Apex — approved visual redesign, private preview (31 Dec 2026)

Static preview only. **Nothing here is live, published, sent, or charged.**
Every customer, job, hold and price is a labelled fixture. State is kept in
your browser's local storage so the flow can be tried end to end; use
**Reset fixture data** on Dispatch to start again.

## Open it

Simplest: open `index.html` in a browser.

Better (dictation and local storage behave properly over http):

```sh
cd ~/workspace/apex-preview-2026-12-31
python3 -m http.server 8765
# then open http://localhost:8765/
```

## Pages

Website — each page has its own character, same charcoal `#111827` /
orange `#F97316` / warm stone `#F5F3ED` system:

- `index.html` — Home. Clipboard hero with a working fixture ticket:
  blank rate = no price, approve stays off until priced.
- `how.html` — How it works, as a day-book ledger. "Walk the fixture job
  through" lights each step in order.
- `who.html` — Who it's for (1–5 operatives), trade filter with fixture jobs.
- `get-started.html` — £495 setup + £79/month through Levy & Loom, ticket-stub
  pricing, form that shows exactly what would be sent and sends nothing.

App (`app/`) — bottom bar: Dispatch / Quotes / Holds / Route / Settings:

- `app/dispatch.html` — big mic panel (real browser dictation where
  available; otherwise a clearly labelled fixture sentence — it never
  pretends to have heard you), type-instead, editable scope, optional
  appointment/email/photo. Submitting creates a **Pending Review** draft.
- `app/quotes.html` — queue of decision cards + clipboard ticket detail.
  Rates/qty editable; blank rate = "Rate not set", total "Not yet
  calculated", **Approve & send disabled** until the price is complete.
  Needs a change / Reject record the decision; nothing is sent.
- `app/holds.html` — provisional holds: confirm / offer next slot /
  cancel, with duplicate-offer protection.
- `app/route.html` — today's run in order, reorderable, schematic pins.
  **Maps/routing/ETA are launch-essential (P0) and not live here**, so
  travel legs show no time rather than an invented one. Said plainly on
  the page — no "Coming Soon" camouflage.
- `app/settings.html` — rate card that starts empty (blank = no price),
  service area, hours & capacity, team/account, auto-confirm **off by
  default** with its gate wording, getting-set-up checklist.

Shared: `assets/style.css`, `assets/apex.js` (fixture store + pricing rules).

## Rules held throughout

- Quotes default to **Pending Review**; only Approve sends (in live service).
- Blank rate = **no price**, never £0, never an invented price.
- £495 + £79/month via **Levy & Loom**; Apex never holds customer money.
- Responsive desktop/mobile, 44px+ targets, visible focus, labelled
  controls, live regions for outcomes, reduced-motion respected.

## Tests

```sh
node test-preview.js   # pricing rules, blank-rate blocking, file/link checks
```

## Gaps (honest list)

- No backend, auth, accounts, email, Sheet/Calendar, ServiceM8/Xero or
  payment wiring — fixtures only, by design for this preview.
- No live Google Maps routing/ETA (P0, needs key/billing approval);
  Route shows order + schematic only, with the gap stated on-page.
- Voice uses the browser's speech service where present; the live
  Groq/transcription path is not wired here.
- Screenshots are in `screenshots/` (desktop + mobile, headless Chromium).
- `mockups-ref/` holds three reference mockups pulled from Drive for
  comparison; they are not part of the preview UI.
- Native packaging (Capacitor/AAB/TestFlight) untouched, as instructed.

## Update 1 Jan 2027 — integrated bundle
These pages are now also bundled with the real backend slices at
`~/workspace/apex-build-2026-12-31/preview/` (server.mjs serves pages
+ /api on loopback, fixture Maps, full fixture workflow tested).
That bundle is the authoritative private preview for Matrix/Codex.
