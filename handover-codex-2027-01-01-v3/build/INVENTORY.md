# Apex Field Operations — Inventory (authoritative files, conflicts, gaps)

**Slice A, 31 Dec 2026. Read-only reconciliation — no production changed, nothing published, no live integration activated, no spend, no live system checked in this slice.** Live-state claims below are as recorded in the named sources (latest 30–31 Dec 2026); Matrix must re-prove them.

Companion: `REQUIREMENTS-MATRIX.md` in this folder (54 requirements: 14 verified, 25 partial, 10 missing, 5 proposed).

## 1. Authoritative sources, in precedence order

| # | File | Role / why it governs | Date |
|---|---|---|---|
| 1 | `~/workspace/your_files/apex-redesign-plan-nova-2026-12-31/apex-redesign-implementation-plan-updated-nova-2026-12-31.pdf` | Governing plan: Maps/routing/ETA = P0 original, status distinction, phases 0–3, Matrix gate, founder-only decisions (§6) | 31 Dec 2026 |
| 2 | `~/memory/topics/apex.md` | Product rules (£495 + £79/month, Levy & Loom only, never Stripe, Pending Review, blank = no price), integration state, 24/30/31 Dec switch-on and frontend-live records | recorded 19–31 Dec 2026 |
| 3 | `~/workspace/goals/first-1-000-fast-income-routes/files/apex-deploy-2026-12-30/` | Latest frontend/PWA build (`app/index.html` ~809 KB, manifest, SW, offline, privacy, support, icons), Capacitor config, `android/` scaffold, screenshots, store listing draft | 30 Dec 2026 |
| 4 | `~/workspace/goals/first-1-000-fast-income-routes/files/apex-customer-send-build-2026-12-23/` | Server v2.9 (voice + phone approval + Approve→customer), operator page, Make customer-send spec, deploy checklist, harnesses (14/14, 43/43, 23/23, smoke 16/16 local) | 23 Dec 2026 |
| 5 | `~/workspace/goals/first-1-000-fast-income-routes/files/apex-phone-approval-build-2026-12-13/` + `apex-iphone-voice-build-2026-12-13/` | Server v2.8 / v2.7 slices, handoffs, Make approval spec (15 Dec); local tests only at build time | 13–15 Dec 2026 |
| 6 | `~/workspace/goals/first-1-000-fast-income-routes/files/apex-launch-build-2026-12-03/` | Server v2.6, rate-card store, provisional holds, auto-confirm spec, duplicate detection, 8292591 fix spec, standard emails, support KB, LAST_KNOWN_GOOD + Make blueprints 7717947/8292591 | 3 Dec 2026 |
| 7 | `~/workspace/goals/first-1-000-fast-income-routes/files/apex-servicem8-xero-push-spec_2026-12-07.md` | ServiceM8/Xero push spec with as-built amendments 8–9 Dec (draft-only, price-range rule, fallback fix passed, scenario OFF) | 7–9 Dec 2026 |
| 8 | `~/workspace/goals/first-1-000-fast-income-routes/files/apex-production-server/` (`server.js`, `README.md`, `package.json`) | Payments server v2 (Levy & Loom checkout/portal/signed webhook) — payments only, no quote/voice/holds routes | 2 Nov 2026 |
| 9 | `~/workspace/goals/first-1-000-fast-income-routes/files/apex-spec-tightened_2026-10-31.md` + `apex-corrected-spec-verified_2026-10-31.md` + `apex-autonomous-handoff_2026-10-31.md` | Original-spec evidence: hold/skip-Calendar branch, price-validation rule, localStorage = testing-only, Leaflet wiring, launch blockers. Stripe/pricing parts superseded (see §3) | 31 Oct 2026 |
| 10 | `~/workspace/goals/first-1-000-fast-income-routes/files/apex-desk-pack-consolidated_2026-11-03.md`, `apex-standard-email-pack_2026-11-03_DRAFT.md`, `apex-support-agent-knowledge-base_2026-11-03_DRAFT.md`, rate-card/hold design drafts (1–4 Nov) | Design intent for rate card, holds, portal, emails, support; several items were "awaiting desk confirmation" then — later handoffs (rows 4–6) supersede where they conflict | Nov 2026 |

Outreach/marketing files (`apex-tier1-*`, `apex-touch*`, `apex-wave*`, `apex-marketing-plan_*`, pilot shortlists/trackers) are **not** product requirements and were excluded from the matrix, except where listing/website claims must match verified scope (APEX-042/043).

## 2. Code inventory — what actually exists in files

### Frontend (DEPLOY `app/index.html`, checked line-level)
- Tabs: Dispatch (intake form ll.97–117), Quotes + Provisional holds (ll.119–127), Route (ll.129–135), Settings/rate card (ll.136–165). Bottom nav ll.168–172.
- Voice: SpeechRecognition branch + iPhone MediaRecorder → `/transcribe` block from l.214. Typing always available.
- Route: Leaflet 1.9.4 + OpenStreetMap tiles (ll.85–86, 194); only exact string `PILOT FIXTURE` plots synthetic pin 51.505,-0.09 (ll.186–212). UI text itself: "a pin only, not routing and not an ETA… No real job address is sent to any geocoder in this pilot" (l.134). **No Google Maps, geocoding, directions or ETA code found** (search: 0 hits for google maps / maps.googleapis / directions / routes api).
- Travel time: draft renderer shows `travelText`/`distanceText` if the Make webhook response returns them, else "Not returned with this draft — see the Calendar event" (ll.465–467); comment attributes it to the scenario's Distance Matrix step (ll.432–433). No client-side ETA calculation.
- Settings: localStorage `apex_settings` incl. manual webhook URL field (ll.156–164, 426, 550, 569, 585); page itself warns this is "NOT the production store and NOT access control" (l.164). Rate-card backup/restore calls server, with honest `pending_make_webhook_url` state (ll.607–620).
- Safety copy present: Pending Review default (l.116), blank = no price (ll.139–146), auto-confirm default OFF + gate wording (ll.154–155), offline banner (l.95), support line (l.96).
- PWA: `manifest.webmanifest`, `sw.js`, `offline.html`, icons 180/192/512 + maskable; `privacy.html` + `support.html` (Seeded Health Ltd, updated 30 Dec). Screenshots: phone 430×932, Play 1080×1920, App Store 1290×2796. Listing draft forbids claiming ServiceM8/Xero or hold/auto-confirm.
- Native: `capacitor.config.json` (`com.apexfieldoperations.app`, webDir `app`), `package.json` v2.9.0 Capacitor 6, `android/` project present. **No `ios/` folder, no `.aab`, no `.apk` in the deploy folder.**

### Servers — three divergent copies (the APEX-045 problem)
| Copy | Size | Routes found | Identity |
|---|---:|---|---|
| `apex-production-server/server.js` (goal files) | 19,763 B | Levy & Loom checkout setup/retainer, portal, webhook, success/cancel only | Payments v2, Nov 2026. No transcribe/quotes/holds/ratecard. |
| `~/workspace/apex-push-server/apex-production-server/server.js` | 30,915 B | Payments + `/ratecard/save|load`, `/holds/list`, `/hold/decision` | Byte-identical size to LAUNCH `apex-server-v2.6_2026-12-03.js` (same md5) — v2.6. |
| `apex-customer-send-build-2026-12-23/build/apex-server-v2.9_2026-12-23.js` | 51,284 B | v2.6 routes + `/transcribe`, `/quotes/list`, `/quote/decision`, customer-send contract | Latest known server build, v2.9. Env slots incl. `MAKE_APPROVAL_WEBHOOK_URL`, `TRANSCRIBE_*`; no Maps/geocoding code. |

Which of these is deployed on Render (`apex-field-operations`, per MEM/PAY README) is **not provable from files**: MEM records Render gained `MAKE_APPROVAL_WEBHOOK_URL` and redeployed healthy 24 Dec, and `TRANSCRIBE_API_KEY` was not set (Groq verification paused, no key created). Treat deployed version as UNKNOWN until APEX-045 reconciliation checks the live service read-only under authorisation.

### Integrations as recorded (not re-checked live)
- Make 7717947 core quote engine: Active. 9388764 phone approval: Active, APEX-TEST verified 24 Dec (approve = one email, repeat = no second, no-email marked, reject/needs-edit send nothing; send-error handler built, not live-tested; webhook has no API key; recipient from Sheet col P only).
- Make 9046239 ServiceM8/Xero: **OFF** — 24 Dec test produced no Push Log entry; likely Search Rows limit 2 with no visible Status filter. Draft invoice routes proven 9 Dec (new + existing contact; range-price = no invoice; existing-customer fixed-price = pending-figure, not invoiced).
- Make 8338351 ON do not turn off; 8292591 buggy; 7702609 + 7293563 unidentified, do not touch (MEM).
- Sheet Quote Log cols M–R added 24 Dec; col K = `APEX-{client_phone}-{timestamp}`; col P = customerEmail.
- Levy & Loom: payment proven end-to-end, £1 Apex test proven; Apex never holds customer money; never Stripe.
- Groq: account sign-in paused at Google verification 24 Dec; no API key; Render `TRANSCRIBE_API_KEY` unset (`GROQ_API_KEY`/`TRANSCRIBE_MODEL` already present per MEM).
- Stores: Google Play "Built by Seeded" organisation verified; Apple business developer account ready, nothing owed; Apple app-specific password "Apex field operations test flight" created 31 Dec (value not recorded). Nothing submitted.
- Trials expiring/unconfirmed: ServiceM8 trial due to end ~22 Dec (outcome unconfirmed); Xero dev trial expected expiry 7 Jan 2027 (unconfirmed). No renewal/spend authorised.

## 3. Conflicts and stale material — do not build from these

1. **Stripe vs Levy & Loom.** Oct specs verify Stripe tax codes and leave price/VAT/seller undecided. Superseded: Levy & Loom only, £495 + £79/month, no free plan/discounts, Seeded Health Ltd not VAT registered. Any Stripe requirement is dead.
2. **ETA exists vs missing.** Make Distance Matrix comment + `travelText` rendering vs plan/Route UI "not an ETA". Matrix APEX-025 = partial; proof with fixtures decides.
3. **"Live" vs launch-ready.** PWA live (30 Dec) + approval Active (24 Dec) ≠ product complete: Maps, auth/backend, native builds, Matrix gate outstanding. Outreach ran ahead of the app (MEM 13 Dec) — listing/marketing claims must stay inside verified scope.
4. **Multiple frontends.** `apex-app/www` (old test code, explicitly not used per package handoff), `apex-app-package-2026-12-23/www` (v2.9 + PWA), `apex-deploy-2026-12-30/app` (latest). Only the last is authoritative; archive/label the rest under APEX-045.
5. **Desk-pack open questions (Nov)** on rate-card store/holds/portal were partly answered by Dec builds; remaining desk items are listed in LAUNCH handoff §4 (portal scenarios, email identity, session lifetime, col I on cancel).
6. **Public URL** is the long GitHub Pages address; `apex.seededhealth.co.uk` proposed, not done — brand/domain decision (APEX-043).

## 4. Gaps with no requirement source found (flagged, not invented as requirements)

- Account creation/login, password reset, multi-operative (1–5) roles/permissions: target market states 1–5 operatives, but no auth/role spec found — must be specified inside APEX-014, founder scope decision if beyond pilot single-user.
- Data retention/deletion/export, GDPR subject requests: privacy page exists; no operational process found. Needed before store data-safety/privacy labels are final (APEX-042).
- Push notifications, offline queue/sync of submissions: offline banner preserves input; no queued-send spec found.
- Photo storage: field is filename-only (APEX-050) — decide or remove.
- Analytics/crash reporting, backups/rollback for Sheet-as-database: no spec found; Sheet positional columns are a known fragility (SPEC31).
- Support hours/SLA beyond "reply within one working day" line; sending mailbox/identity for standard emails unconfirmed.

## 5. Founder-only decisions (plan §6 — everything else is builder execution)

1. Google Maps API billing/key spend approval when activation is ready (design/build mocked/fixtures first).
2. Groq Google verification tap.
3. Signing key, final store listing wording, submit taps (Play + Apple).
4. Any scope/logic change beyond approved spec (e.g. existing-customer Xero scope-out APEX-034, multi-operative auth §4 above, photo upload APEX-050 if it changes privacy scope).
5. Publish / live integration activation / spend after Matrix pass.
Routing/ETA being P0 is already decided — not re-asked. Incomplete-price rule: verify from original spec first, escalate only if genuinely ambiguous.

## 6. Suggested build order implied by the matrix (for parent sequencing, not executed here)

Phase 0: APEX-045 repo/deploy reconciliation → Phase 1: APEX-014 backend/auth (unblocks 012/013/015/016), APEX-022–025 Maps/routing/ETA mocked→fixtures, APEX-010/026/029 decision rules, APEX-005 voice activation, APEX-019/021/031/033/034 integration legs APEX-TEST only, APEX-040/041 native builds + real-device tests → APEX-047 Matrix gate → founder publish/spend/live decisions. P1 redesign (APEX-003/051) woven in where feasible per plan, P2 (052–054) after launch.
