# Apex Build Checkpoint — 31 Dec 2026
Directive: autonomous to verified launch readiness. Gates: no spend, live activation, production deploy, store publish without founder approval. Builder/Matrix separation mandatory.

## Completed (evidence)
- Updated plan reconciled: ~/workspace/your_files/apex-redesign-plan-nova-2026-12-31/
- Inventory started: live PWA source apex-deploy-2026-12-30/app/index.html 809,149 bytes/790 lines, views Dispatch/Quotes/Holds/Route/Settings, localStorage x14, Leaflet pilot pin only (not routing/ETA), Capacitor com.apexfieldoperations.app v2.9.0, Android project present, no AAB outputs found.
- Production server source: apex-production-server/server.js (Node>=20, Levy & Loom, no Stripe).

## Executing (parallel Builder slices)
A Requirements matrix/inventory. B Backend Maps routing/ETA adapter+flags+tests (mocked, no live key). C Core quote/holds/settings logic+tests.

## Verified
- Prior: Approve→customer APEX-TEST 24 Dec, Make 9388764/7717947 Active, ServiceM8/Xero 9046239 OFF.
- This run: pending slice test results; Matrix not yet run (independent, after Builder).

## Blockers (genuine founder)
Maps API billing/key activation; Groq verification; signing key/final listing/submit; production/live activation approval. Unaffected local work continues.

## Launch status
NOT launch-ready. P0 Maps/routing/ETA, secure backend/auth, native builds, Matrix clearance outstanding.

## Update — Builder slices complete, Matrix running
- A: REQUIREMENTS-MATRIX 54 reqs (verified14 partial25 missing10 proposed5; P0 45), INVENTORY.md. Top gaps Maps, secure backend/auth, 3 divergent servers/deployed version UNKNOWN, native no AAB/iOS, voice Groq, integrations OFF.
- B: backend/ Maps adapter+flags, 43/43 tests re-run by coordinator PASS.
- C: core/ quote/decisions/holds/settings/pricing, 47/47 tests re-run PASS.
- Matrix independent verification dispatched; launch NOT READY until Matrix + remaining P0 integration/frontend/native.

## Update — Matrix defects D1–D7 remediated locally (Builder), re-verification pending
- Matrix report (`MATRIX-REPORT-2026-12-31.md`): NOT READY; defects D1, D2, D6 high, D3, D7 medium, D4, D5 low. Builder remediation only — no production change, no spend, no live activation, nothing published.
- D1: `applyDecision` blocks any supplied quote whose `id !== state.quoteId` (`QUOTE_ID_MISMATCH`, no send, decisionId not consumed).
- D2: `approveQuote` only from Pending Review/Change Requested (else `QUOTE_APPROVAL_BLOCKED`/`INVALID_STATUS`); `autoConfirmQuote`/`evaluateAutoConfirm` only from Pending Review and never resurrect/demote a decided quote.
- D6: environment normalisation fail-closed — prod variants (`Production`/`PROD`/`prod`/`live`/staging) mean production, unknown/empty/non-string throws `INVALID_ENVIRONMENT`, omitted derives from `NODE_ENV` and defaults production-safe when unset, production `NODE_ENV` cannot be overridden by a non-production option. Raw flag objects validated in `isFeatureEnabled`/`assertFeatureEnabled`/`validateResolvedFlags` (unknown keys, non-boolean values, P0-off/P2-on in production all throw). Fixture provider refused in production (`FIXTURE_PROVIDER_NOT_ALLOWED_IN_PRODUCTION`) at `createEtaService` construction and on `MockRoutingProvider` construction in a production-`NODE_ENV` process. Local/test fixture use must state `environment:'development'|'test'` (or set `NODE_ENV`) explicitly.
- D3: quantity 0.01–10000, ≤2 decimal places, finite; rate ≤£1m/unit safe-integer; line/quote totals ≤£10m; priced line rounding to £0 blocked; no `Infinity` totals (`QUOTE_LIMITS`). Quotes/decision state/holds deep-frozen clones (`core/src/deep-freeze.js`); caller input not frozen.
- D4: hold alternative duplicate check compares instants (`Date.parse`), so same slot in different ISO format/offset is a duplicate with no second send.
- D5: money-holder guard fail-closed — any Apex variant (incl. "Apex Field Operations", Seeded Health) and null/empty/non-string holders blocked; named non-Apex holder (Levy & Loom) allowed.
- D7: `REQUIREMENTS-MATRIX.md` APEX-010/022/023/024/047/052 → partial (local slice, not integrated/live, evidence in row); counts recomputed mechanically: 54 rows, verified 14, partial 31, missing 5 (014, 029, 040, 041, 045), proposed 4; phases 0=2, 1=45, 2=4, 3=3.
- Regression tests added: `core/test/matrix-regressions.test.js`, `backend/test/matrix-regressions.test.js` (Matrix probes reproduced). One existing backend test updated to state `environment:'development'` explicitly for fixture use.
- Test evidence (Builder run): backend `npm test` 52/52 pass (was 43), core `npm test` 56/56 pass (was 47), no network/key/spend. READMEs updated for fail-closed environment/fixture rules.
- Status: EXECUTED locally, awaiting independent Matrix re-verification (Builder does not clear its own fixes). Launch still NOT READY: secure backend/auth + persisted decision state, wiring into authoritative frontend/server, Maps billing/key founder approval, native AAB/iOS + real-device tests, full Matrix gate across platforms, founder publish/spend/live decisions all outstanding.

## Update — Matrix re-verification R1–R5 remediated locally (Builder), re-verification pending
- Matrix re-verification (`MATRIX-REVERIFY-2026-12-31.md`): D1–D7 remediation VERIFIED; backend slice PASS (local only); core slice FAIL narrowly on new R1 (medium); R2–R5 low hardening returned. Launch NOT READY (unchanged). Builder remediation only — no production change, no spend, no live activation, nothing published.
- R1 (core `decisions.js`): `applyDecision` validates `state.status` — only Pending Review / Change Requested transition; Auto-confirmed, Sent, lowercase and unknown statuses block (`INVALID_STATUS`, no send, decisionId not consumed). Malformed state (missing/non-array `processedDecisionIds`/`customerSends`/`history`, bad `quoteId`, non-object state/decision) returns blocked `INVALID_DECISION_STATE` instead of a raw `TypeError`. Terminal/duplicate handling for Approved/Rejected unchanged.
- R2 (core `holds.js`): `transitionHold` validates hold shape and status enum first — garbage/lowercase statuses block (`INVALID_HOLD_STATUS`, no send); malformed holds (missing history/slot/id, Alternative Offered without a valid alternative) block instead of throwing.
- R3 (core `holds.js`): slots require strict ISO 8601 with timezone and a real calendar date (hand-checked components, no `Date.parse` rollover): `2027-02-30T09:00:00Z`, non-leap 29 Feb, 31 Apr, hour 24, leap second, `2027-01-06 09:00`, timezone-less/date-only/lowercase/colon-less-offset values all rejected; leap day, offsets, fractions and no-seconds forms accepted; duplicate-by-instant preserved.
- R4 (backend): provider identity is now a WeakSet brand (`src/routing/provider-brand.js`, internal, not exported from the index) recorded by the constructors; public markers are non-writable/non-configurable and provider instances are frozen, so relabelling/shadowing throws and cannot un-brand a fixture (subclass, `Object.create` child and lying Proxy all refused with typed errors). Production `createEtaService` accepts only the branded Google Maps adapter — unmarked plain/wrapper providers throw `UNVERIFIED_PROVIDER_NOT_ALLOWED_IN_PRODUCTION`, and production results must be labelled `provider: 'google-maps'`. Direct fixture construction/use requires a stated non-production environment (`environment: 'development'|'test'` option or `NODE_ENV`); omitted resolves production-safe and throws, production `NODE_ENV` cannot be overridden, and a dev-built fixture refuses to serve if the process later names production. A supplied feature registry may extend but never reclassify/drop canonical features (`CANONICAL_FEATURE_RECLASSIFIED`; empty/partial registries refused). Existing backend tests updated to state `environment: 'development'` on fixture construction.
- R5 (core `pricing.js`): money-holder normalisation folds unicode lookalikes (NFKD + combining-mark stripping + Cyrillic/Greek/Armenian/small-capital confusable map): `Ápex`, Cyrillic `Аpex`, Greek/fullwidth/mathematical/circled/small-capital Apex and Seeded Health variants blocked; punctuation/emoji-only holders blocked as unnamed; legitimate accented holders pass; `assertPaymentRoute` remains exact Levy & Loom only.
- Regression tests added: `core/test/matrix-reverify-regressions.test.js` (R1/R2/R3/R5, +11 tests), `backend/test/matrix-reverify-regressions.test.js` (R4, +8 tests). READMEs and `REQUIREMENTS-MATRIX.md` evidence counts updated; requirement statuses/counts unchanged (54 rows, verified 14, partial 31, missing 5, proposed 4).
- Test evidence (Builder run): core `npm test` 67/67 pass (was 56), backend `npm test` 60/60 pass (was 52), no network/key/spend.
- Status: EXECUTED locally, awaiting independent Matrix re-verification of R1–R5 (Builder does not clear its own fixes). Launch still NOT READY: secure backend/auth + persisted decision state (APEX-014/016), wiring into authoritative frontend/server (APEX-045 first), Maps billing/key founder approval, voice activation, ServiceM8/Xero + holds/auto-confirm APEX-TEST legs, native AAB/iOS + real-device tests, full Matrix gate across website/desktop/iOS/Android, founder publish/spend/live decisions all outstanding.

## Matrix final 31 Dec
R1-R5 VERIFIED, core 67/67 backend 60/60, probes 154/154. Slices PASS local only, cleared for wiring, not integrated/live. Launch NOT READY: secure backend/auth+persisted state, APEX-045 wiring, Maps billing approval, Groq, ServiceM8/Xero test, AAB/iOS/real-device, full cross-platform Matrix, founder publish/spend/live.
Next autonomous: authoritative server/frontend wiring local, auth/persistence design+impl, redesign UI, native build prep (GitHub Actions workflow local), website/desktop parity.

## Update — Auth/secure-persistence local slice (APEX-014/016), Matrix verification pending
- Builder local only: no spend, no live/production change, nothing published/merged, GitHub PR3 untouched, live PWA + divergent servers unmodified.
- Design: `docs/AUTH-SECURE-PERSISTENCE-DESIGN.md` (identity/roles/invites, sessions, ownership, outbox, encrypted persistence, Postgres production target, secrets inventory, honest limits). Wiring: `docs/SERVER-FRONTEND-WIRING-PLAN.md` (APEX-045 first, tab→API map, localStorage/webhook migration, outbox worker, env names only). Redesign/native: `docs/REDESIGN-NATIVE-PREP.md` (APEX-051 tokens/queue-detail/accessibility; Capacitor keychain/keystore, AAB/iOS £0 prep, signing/submit founder taps; no workflow added outside authoritative repo).
- Code: `backend/src/auth/` (scrypt passwords, bounded hashed-key rate limiter), `backend/src/persistence/secure-store.js` (serialised transactions; memory dev/test only; AES-256-GCM file, atomic 0600/0700, fsync, corrupt/wrong-key fail-closed; production factory requires file+key), `backend/src/domain/apex-service.js` (provisioning not public sign-up, owner/operative 1–5 + single-use invites, hashed sessions idle/absolute expiry + revocation + credentialVersion, ownership 404 everywhere, client account/status/total/webhook fields rejected, server settings/rate-card, whitelisted quote list, persisted APEX-016 decisions + holds), `backend/src/server/http-app.js` (framework-free handler + loopback-only node:http adapter; HttpOnly cookie+CSRF web / Bearer native with opt-in token delivery only, CORS exact allowlist, security headers, body/JSON hygiene; registration closed by default, refused in production), `frontend/api-client.js` (memory-only tokens, no web storage/secrets, decisionId per tap reused on retry).
- APEX-016 policy: decision state + quote status + outbox + audit commit in one transaction; concurrent/replayed/double-tap approve = exactly one `pending` outbox customer send (nothing sent by this slice); change/reject enqueue no customer send; blocked incomplete-price approval persists nothing and does not consume decisionId (fix + same-key retry tested); restart replay still duplicate.
- Tests: new `backend/test/auth-persistence.test.js`, `http-wiring.test.js`, `frontend-client.test.js` (+31). Backend `npm test` 91/91 pass (was 60), core `npm test` 67/67 pass, no network/key/spend (one loopback socket test).
- Matrix: APEX-014 missing→partial (local slice only); APEX-013/015/016/019 evidence added, statuses unchanged; counts mechanically recomputed: 54 rows, verified 14, partial 32, missing 4 (029, 040, 041, 045), proposed 4.
- Status: EXECUTED locally, awaiting independent Matrix verification (Builder does not clear its own slice). Launch still NOT READY: APEX-045 authoritative wiring, outbox delivery worker + password-reset flow, Maps billing/key founder approval, Groq, ServiceM8/Xero + holds/auto-confirm APEX-TEST legs, native AAB/iOS + real-device tests, full cross-platform Matrix gate, founder publish/spend/live decisions all outstanding.

## Update — GPT Matrix PR3 FAILED findings remediated (Builder), correction pushed to PR3, retest pending
- Correction pushed to PR3 head branch `matrix-review-head-20261231` by the Matrix watcher acting on the FAILED verdict (head `7af4c7399b2cb9e2790eb52f3246039e202a0f1f`); no merge, no live/production change, no spend, nothing published. Submission notes: `MATRIX-SUBMISSION.md`.
- PR3-1 (core `quote.js`): line totals are integer arithmetic only — quantity hundredths × integer ratePence, half-up (`floor((n+50)/100)`), no float product. 1.15 × 50p = 58p (was 57p); half-penny table, just-under-half blocked-£0, and integer-sum total regressions in `core/test/matrix-pr3-regressions.test.js`.
- PR3-2 (core `decisions.js`): only an applied Approve emits a customer-send effect / `customerSends` entry. Change and reject apply, record history and consume their decisionId but send nothing — first application, exact replay, and fresh-key repeat all tested; change→approve sends exactly once, change→reject sends zero. Existing decision tests updated to the APEX-016 policy; `backend/src/domain/apex-service.js` header aligned (behaviour already approve-only).
- PR3-3 (backend Maps adapter): geocode multiple results and `partial_match:true` are typed `INVALID_ADDRESS` disambiguation failures (first result never picked, ambiguity not cached); coordinates finite + lat ±90/lng ±180; durations/distances finite and bounded (`ROUTING_RESPONSE_LIMITS`: ≤7 days, ≤40,075,000 m, exported), present-but-malformed static duration invalid, `buildRouteEta` re-validates so no raw `RangeError`; negative fixtures throughout. Route geometry requested (`routes.polyline.encodedPolyline`, overview, `ENCODED_POLYLINE`) and returned validated as `routeGeometry`, `null` when omitted (fixture provider null), malformed geometry typed `INVALID_RESPONSE` — all mocked, no live call.
- PR3-4 (backend `feature-flags.js`): env reading own-key only — inherited `NODE_ENV` cannot talk the process into development to switch P0 off, inherited flag values ignored, null-prototype env works, non-object env typed; any own key resembling a flag variable that is not exactly canonical (typo/wrong case/extra suffix/`CONSTRUCTOR`/`__PROTO__`) throws `UNKNOWN_FEATURE`; P0-disable regressions (production, omitted-default, prod aliases, P2 opt-in not a P0 opt-out, config route); canonical registry features must be own keys, not inherited.
- Test evidence (Builder run): core `npm test` 75/75 pass (was 67, +8 PR3), backend `npm test` 104/104 pass (was 91 incl. auth slice, +13 PR3), no network/key/spend.
- Status: EXECUTED locally, awaiting independent GPT Matrix re-verification of PR3 (Builder does not clear its own fixes). Launch still NOT READY for the previously recorded reasons (APEX-045 wiring, Maps billing/key founder approval, native builds/real-device, full cross-platform Matrix, founder publish/spend/live decisions).

## Update — Dispatch/integrations wiring slice (Builder), Matrix verification pending
- Builder local only: no spend, no live/production change, nothing published, no secrets used. Concurrent round-2 hardening in the same tree settled during this slice; final full run below is on the combined tree.
- Dispatch (`backend/src/domain/dispatch-service.js`, HTTP `POST /dispatch` when injected else honest 503, frontend `submitDispatch`): manual + voice (edited transcript submits; raw audio refused/never stored/logged; no provider = honest type-instead), APEX-029 hold branch (missing/impossible/past/garbage appointment → Pending Review + Make log `Hold`, zero Maps calls, no Calendar effect, actionable issues), geocode+ETA via injected ETA service (fixture mocked; failure = null + typed reason), APEX-026 gates (area/hours/capacity/travel-gap/contact, unknown fails closed → provisional hold, never booking/message), persisted per-account intake_key dedupe (APEX-030, retry returns original, no second quote/Maps/outbox), Make quote-log enqueued to outbox. Dispatch never sends/auto-confirms; auto-confirm eligibility reported only.
- Contracts (`backend/src/integrations/contracts.js`): Make 7717947/9388764/8292591, ServiceM8/Xero 9046239 OFF, Levy & Loom. Customer-send/ServiceM8/Xero builders throw unless Approved/Auto-confirmed; no_email honest state; Xero DRAFT-only with `send:false` enforced, range/variable/incomplete → no invoice; secret-shaped fields refused in any payload. Levy & Loom exactly £495 + £79/month (week 3, cancel 48h+), no free plan/discounts/route swap, Apex never holds customer money; entitlement only from signature-verified callback (exact amount/currency/account, fresh event id), success page grants nothing. `GET /payments/plan` read-only.
- Outbox worker (`backend/src/integrations/outbox-worker.js`): injected transport required (no live transport in slice, nothing sends by default); delivered / failed-with-backoff / unconfirmed (ambiguous, never auto-retried); dedupe key as idempotency key; unknown kinds and secret/Xero-send payloads refused.
- Persistence: `dispatches` collection + forward migration for pre-dispatch encrypted state. Docs: `docs/DISPATCH-INTEGRATIONS-CONTRACTS.md`.
- Tests: new `backend/test/dispatch-integrations.test.js` (+10). Final: backend `npm test` 126/126 pass, core `npm test` 80/80 pass, no network/key/spend.
- Matrix: APEX-029 missing→partial (local slice only); APEX-025/026/030/033/034 evidence added, statuses unchanged; counts mechanically recomputed: 54 rows, verified 14, partial 33, missing 3 (040, 041, 045), proposed 4.
- Status: EXECUTED locally, awaiting independent Matrix verification (Builder does not clear its own slice). Launch still NOT READY: APEX-045 authoritative wiring, Maps billing/key + Groq founder taps, Make/ServiceM8/Xero activation + APEX-TEST legs, Levy & Loom live checkout/portal, native AAB/iOS + real-device tests, full cross-platform Matrix gate, founder publish/spend/live decisions all outstanding.

## Update — GPT Matrix PR3 round-4 FAILED findings remediated (Builder), retest pending
- Verdict: comment 8263561161 at head c5c02dc. Correction on same PR3 branch; no merge/deploy/publish/spend/production activation; CI unverified; launch NOT READY (unchanged). Detail: `MATRIX-SUBMISSION.md` round 4.
- Composed dispatch (APEX-014/022/052): service/store/dispatch/ETA provider under one verified environment; fixture/hand-rolled/mismatched refused in production; factory honours dispatchService + etaService, smoke-tested by invoking authenticated dispatch.
- Atomic intake (APEX-030): durable reservation + single-transaction quote/hold/outbox/registry commit; exactly one quote across instances, interruption, restart, replay.
- Ack/delivery (APEX-018): action-specific decision/dispatch/hold ack validation, deadline through body consumption, original retry key; definite-failure-only outbox retry, generic connection loss unconfirmed, durable reconciliation, interrupted-sending recovery.
- Booking gates (APEX-019/020/026): dispatch holds carry gate evidence; confirm rechecks current area/hours/travel evidence and blocks while gates fail; no approved manual override exists, none accepted.
- Honest logging (APEX-025/027): routing attempted/outcome per stage in result + Make quote-log payload; mapsCall only when actually attempted.
- Test evidence (Builder run, mocked): core 85/85, backend 150/150 (+13 round-4 regressions in `backend/test/matrix-pr3-round4-regressions.test.js`), no network/key/spend.
- Status: EXECUTED locally, awaiting independent GPT Matrix re-verification (Builder does not clear its own fixes). Launch still NOT READY: APEX-045 wiring, Maps billing/key + Groq founder taps, Make/ServiceM8/Xero activation, native AAB/iOS + real-device, full cross-platform Matrix, founder publish/spend/live decisions outstanding.

## Update — GPT Matrix PR3 round-5 FAILED findings remediated locally (Builder), retest pending
- Verdict: comment 8264261322 at head b871286. Local correction only, not pushed by this remediation; no merge/deploy/publish/spend/production activation; CI unverified; integration unverified; launch NOT READY (unchanged). Detail: `MATRIX-SUBMISSION.md` round 5.
- Booking gates (APEX-019/020/026): every confirm path gate-checked (dispatch/manual/alternative/legacy no-snapshot), evidence derived from current settings + quote site/customer + recorded travel evidence (stored on quote at dispatch commit); actual slot interval vs hours, not nominal duration; missing/stale (>24h) travel blocks; blocked = no outbox, key unconsumed; fixing evidence confirms with same key. No override flag.
- Reconciliation/acks (APEX-018): reconcile requires authorised actor (owner/operator of entry account, or system) + provider proof (source+reference) for all outcomes, recorded durably with history; sending/delivered/double races 409; requeue reuses idempotency key, late landing cannot duplicate effect. Frontend acks require exact quote/action/decision identity + embedded recorded decision (decision/hold/dispatch/create-hold consistent); missing identity = unknown-outcome, original key. Real HTTP-wiring acks + replays tested.
- Routing accounting (APEX-030/025/027): in-process single-flight per store+account+intake_key (incl. two instances, one store) — one geocode+route sequence, losers reconcile; routing outcome durably recorded on reservation, interruption resume reuses it; mapsCallMade/mapsCall only on actual external attempt, cache hits explicit (`cacheHit`, outcome `cache-hit`), validation/no-key refusals distinguished. Multi-process single-flight/persistence unverified (limitation stated); crash during provider call may re-call.
- Test evidence (Builder run, mocked): core 85/85 (unchanged), backend 161/161 (was 150, +11 round-5 regressions in `backend/test/matrix-pr3-round5-regressions.test.js`), no network/key/spend. Existing tests updated only where they encoded old unsafe behaviour (manual-confirm evidence seeding, full ack fixtures, reconcile actor+proof).
- Status: EXECUTED locally, awaiting independent GPT Matrix re-verification (Builder does not clear its own fixes). Launch still NOT READY: APEX-045 wiring, Maps billing/key + Groq founder taps, Make/ServiceM8/Xero activation, native AAB/iOS + real-device, full cross-platform Matrix, founder publish/spend/live decisions outstanding.

## Update — GPT Matrix PR3 round-6 FAILED findings remediated locally (Builder), retest pending
- Verdict: comment 8265754053 at head 03cda62. Local correction only, not pushed by this remediation; no merge/deploy/publish/spend/production activation; CI unverified; integration unverified; launch NOT READY (unchanged). Detail: `MATRIX-SUBMISSION.md` round 6.
- Contradictory hold replay (APEX-018/019): transitionId bound durably to applied action + requested alternative slot + effect (`processedTransitions`, history carries transitionId); confirm↔cancel/alternative collisions = `TRANSITION_ID_CONFLICT` 409, no state change, no extra message; exact replays duplicate with original send + `originalTransition`. DecisionIds bound to type (`DECISION_ID_CONFLICT`). Frontend duplicate hold acks validated against history/binding/effect; contradictory ack = unknown-outcome.
- Travel-gap gate (APEX-019/020/026): neighbouring-slot feasibility enforced (travel + buffer separation vs previous/next bookings, scaled by operative count; overlap stays with capacity/slot-conflict guards). Adjacent zero-gap 1-operative confirm blocked `HOLD_GATE_FAILED` actionable, no outbox, key unconsumed; boundary 45 blocks / 46 passes both sides; reordered + alternative + 2-operative cases tested.
- Reconciliation (APEX-018, internal-only, NOT release clearance): self-declared system actor + arbitrary proof refused. Signed single-use capability from server-side `ReconciliationAuthority` required; issuance only for authenticated/account-bound actor + entry-bound definite proof (fresh checkedAt after attempt; requeue needs provider-source `not-delivered`) confirmed by injected provider verifier. No authority/verifier = stays unconfirmed. Forged/stale/wrong-entry/weak proof and late-landing cases tested; no live delivery verified.
- Test evidence (Builder run, mocked): core 87/87 (was 85, +2), backend 172/172 (was 161, +11 round-6 regressions). Existing round-4/5 reconcile tests updated to capability issuance (mocked verifier), none weakened/deleted.
- Status: EXECUTED locally, awaiting independent GPT Matrix re-verification (Builder does not clear its own fixes). Launch still NOT READY: APEX-045 wiring, Maps billing/key + Groq founder taps, Make/ServiceM8/Xero activation, live reconciliation provider verifier + live delivery proof, native AAB/iOS + real-device, full cross-platform Matrix, founder publish/spend/live decisions outstanding.

## Update — Integrated private preview bundle (1 Jan 2027)
Round-8 VERIFIED partial. preview/ bundle: redesigned pages + real
backend /api loopback, fixture ETA, full fixture workflow 2/2,
page checks 138/138, core 87/87 backend 181/181. CI workflow local
nested (will not run until repo-root move approved), CI unverified.
Maps key/billing linked 31 Dec, not used in bundle. Launch NOT READY.

## Update — Workstream C backend/integrations + Maps evidence (1 Jan 2027)
- Tests re-run this run, mocked/fixture only, no network/key/spend/live activation: core 87/87, backend 181/181, preview page checks 138/138 + fixture workflow 2/2.
- Maps: console evidence on record 31 Dec 2026 (browser report, memory/2027-01-01.md L20): project Apex Field Operations `solid-clone-510220-c5`, seededhealthltd@gmail.com, billing linked to My Billing Account after Default Gemini Project billing disabled (approved), Maps JavaScript/Routes/Geocoding enabled, key "Apex Maps" Available, API-restricted to those 3, no application restriction, value never exposed/recorded, no live API test call made. This subagent has no live-browser access, so no fresh console re-check was done and no billable call/activation was made; parent/browser agent must do a read-only console re-verify if fresh evidence is required. Backend adapter reads key only from GOOGLE_MAPS_API_KEY env, fails closed NO_API_KEY, never hardcoded/logged; preview bundle does not use the key (fixture ETA).
- ServiceM8/Xero: Make 9046239 OFF (24 Dec browser evidence, filter fault). Code contracts only: `backend/src/integrations/contracts.js` scenarioId 9046239, builders throw unless Approved/Auto-confirmed, Xero DRAFT-only send:false enforced, range/variable/incomplete = no invoice, secret-shaped fields refused, outbox worker has no live transport by default. Nothing switched on, nothing sent.
- Launch NOT READY: real Maps route/ETA provider test gated on founder approval, 9046239 fix+APEX-TEST, live integrations/production/publish gated, Matrix release gate not passed (round-8 VERIFIED local, PARTIAL product).

## Update — Workstream B live page (1 Jan 2027)
preview/public/app/live.html: browser runs fixture job through real
/api (register→settings→dispatch→Pending Review, fixture ETA labelled,
nothing sent). Preview tests 138/138 + fixture workflow 2/2 re-run.
Core 87/87, backend 181/181 re-run same day. CI workflow local nested
.github/workflows/apex-ci.yml, unverified until repo-root move.
Launch NOT READY, Matrix retest of changed head still required.

## Update — Round-10 page-by-page API binding (Builder, 1 Jan 2027)
- Matrix round-9 VERIFIED local preview/API slice, PARTIAL, NOT release
  clearance (comment 8285634946, head 179c0fa). Next priority executed:
  final page-by-page API binding + browser workflow + CI + handover
  reconciliation. Builder does not claim clearance. Launch NOT READY.
- Pages bound to real /api via preview/public/assets/app-api.js ->
  api-client.js (cookie session, /me CSRF memory-only, sign-in/fixture
  register panel per page, password fields cleared, never stored):
  dispatch submit (intakeKey reuse, fixture ETA labelled), quotes
  list/detail/revise/decide (approve reviewedVersion, incomplete price
  blocks in page + backend), holds list/decide, route from backend
  quotes/holds (fixture ETA labelled, no fake live Maps), settings +
  rate card get/save, live.html extended to approve + outbox check.
  No browser-storage state anywhere; apex.js slimmed to website logo.
  api-client gained register() + listOutbox() (both copies identical).
- Tests (Builder run): core 87/87, backend 182/182 (+1 register/outbox),
  preview page checks 149/149, preview node tests 16/16 (fixture
  workflow 5 incl. cookie/CSRF, incomplete-price block, holds flow;
  page/API binding 11). Browser workflow: real headless Chromium
  (Playwright-cache build) drove settings register/save -> dispatch ->
  quotes blocked-then-approve -> exactly one pending outbox send ->
  outside-area hold -> alternative -> cancel -> route -> live autorun:
  10/10 PASS (preview/test/browser-workflow.mjs).
- CI: repo-root .github/workflows/apex-ci.yml added on PR3 branch only
  (contents:read, no secrets/deploy, triggers scoped to PR3 head/base
  branches, tests under matrix-review/apex-build-2026-12-31/). Not on
  main, no merge. Run evidence recorded after push in
  MATRIX-SUBMISSION.md round 10.
- Handover: SHA256 manifest of canonical source generated at the new
  committed head (HANDOVER-MANIFEST-ROUND10.md); handover v3
  (53b50505 / Drive zip) predates this slice and needs v4. Codex
  consumption not claimed; Codex native (PR4) untouched.
- Still gated/unverified: real Maps provider test, production
  integrations (Make/ServiceM8/Xero OFF), native/device, publish/
  spend/live founder decisions. No merge/deploy/publish/store.

## Watcher check — 1 Jan 2027 19:01 UTC
- PR3 head still 179c0fa3f61d12727d73157d4a2354d752148a0a (round-9 VERIFIED local, PARTIAL, comment 8285634946); round-10 local slice above not yet on PR3, no round-10 Matrix verdict.
- PR4 (Codex native, untouched) head 79c32bf516935a07bac1f2624903d43f328d1c1c: Matrix PARTIAL, unsigned native + offline redesign preview VERIFIED, not release clearance (comment 8286015621, Actions 53168476729).
- Active main-chat builder already resuming round-10 push/retest/handover (last activity minutes before this check); watcher did not duplicate. Launch NOT READY; no merge/deploy/publish/spend/live.

## Watcher check — 1 Jan 2027 19:16 UTC
- PR3 head unchanged 179c0fa3f61d12727d73157d4a2354d752148a0a; latest Matrix verdict round-9 VERIFIED local preview/API, PARTIAL, NOT release clearance (comment 8285634946, 16:31 UTC). No round-10 verdict — round-10 slice not yet on PR3.
- PR4 head unchanged 79c32bf516935a07bac1f2624903d43f328d1c1c; Matrix PARTIAL, unsigned native + offline preview VERIFIED, NOT release clearance (comment 8286015621, Actions 53168476729). Codex native untouched.
- BLOCKER: round-10 push to matrix-review-head-20261231 waiting on pending GitHub push_files approval since 16:41 UTC (approval connector-attempt-264169b30e3e0db724bf3565cbf1741186cf069c0ac28ee44d5fa7b9104e567e, background/schedule scope). Main-chat builder agent still running but last activity ~22 min before this check, consistent with waiting on that card. Watcher did not duplicate the push or bypass the card.
- Next on approval: push round-10, verify new head/CI, post Matrix retest comment with exact SHA, then handover v4 to Drive 1KJDb2Iim_HwLCI6Qk0nPjTjPTUPyLxmO + non-production branch, notify Codex via PR comment. Launch NOT READY; no merge/deploy/publish/spend/live.

## Watcher check — 1 Jan 2027 19:32 UTC
- PR3 head unchanged 179c0fa3f61d12727d73157d4a2354d752148a0a, 21 comments, latest Matrix round-9 VERIFIED local preview/API, PARTIAL, NOT release clearance (comment 8285634946, 16:31 UTC). No round-10 verdict; round-10 slice still not on PR3.
- PR4 head unchanged 79c32bf516935a07bac1f2624903d43f328d1c1c, 27 comments, latest Matrix PARTIAL, unsigned native + offline preview VERIFIED, NOT release clearance (comment 8286015621, 16:51 UTC). Codex native untouched.
- BLOCKER unchanged: round-10 push_files approval connector-attempt-264169b30e3e0db724bf3565cbf1741186cf069c0ac28ee44d5fa7b9104e567e pending since 16:41 UTC (background/schedule scope, only pending approval). Main-chat builder agent 72450556-609f-4af1-930e-08ccf40d115a still running, last activity ~37 min before check, consistent with waiting on that card. Watcher did not duplicate push/handover or bypass card; no unaffected non-duplicative work identified (handover v4 depends on new PR3 head SHA).
- Next on approval: push round-10, verify new head/CI, Matrix retest comment exact SHA, handover v4 to Drive 1KJDb2Iim_HwLCI6Qk0nPjTjPTUPyLxmO + non-production branch, notify Codex via PR comment. Launch NOT READY; no merge/deploy/publish/spend/live.

## Watcher check — 1 Jan 2027 19:49 UTC
- PR3 head unchanged 179c0fa3f61d12727d73157d4a2354d752148a0a, 21 comments, latest Matrix round-9 VERIFIED local preview/API, PARTIAL, NOT release clearance (comment 8285634946, 16:31 UTC). No round-10 verdict; round-10 slice still not on PR3.
- PR4 head unchanged 79c32bf516935a07bac1f2624903d43f328d1c1c, 27 comments, latest Matrix PARTIAL (comment 8286015621, 16:51 UTC). Codex native untouched.
- BLOCKER unchanged: round-10 push_files approval connector-attempt-264169b30e3e0db724bf3565cbf1741186cf069c0ac28ee44d5fa7b9104e567e pending since 16:41 UTC, only pending approval. Main-chat builder agent 72450556-609f-4af1-930e-08ccf40d115a still running, last activity ~54 min before check, consistent with waiting on that card. Watcher did not duplicate push/handover or bypass card.
- Next on approval: push round-10, verify new head/CI, Matrix retest comment exact SHA, handover v4 to Drive 1KJDb2Iim_HwLCI6Qk0nPjTjPTUPyLxmO + non-production branch, notify Codex via PR comment. Launch NOT READY; no merge/deploy/publish/spend/live.

## Watcher check — 1 Jan 2027 20:07 UTC
- PR3 head unchanged 179c0fa3f61d12727d73157d4a2354d752148a0a, 21 comments, updated 16:31 UTC; latest Matrix round-9 VERIFIED local preview/API, PARTIAL, NOT release clearance (comment 8285634946). No round-10 verdict; round-10 slice still not on PR3.
- PR4 head unchanged 79c32bf516935a07bac1f2624903d43f328d1c1c, 27 comments, updated 16:51 UTC; Matrix PARTIAL (comment 8286015621). Codex native untouched.
- BLOCKER unchanged: round-10 push_files approval connector-attempt-264169b30e3e0db724bf3565cbf1741186cf069c0ac28ee44d5fa7b9104e567e pending since 16:41 UTC, only pending approval. Main-chat builder agent 72450556-609f-4af1-930e-08ccf40d115a still running, last activity ~72 min before check, consistent with waiting on that card. Watcher did not duplicate push/handover or bypass card; no unaffected non-duplicative work (handover v4 depends on new PR3 head SHA).
- Next on approval: push round-10, verify new head/CI, Matrix retest comment exact SHA, handover v4 to Drive 1KJDb2Iim_HwLCI6Qk0nPjTjPTUPyLxmO + non-production branch, notify Codex via PR comment. Launch NOT READY; no merge/deploy/publish/spend/live.

## Watcher check — 1 Jan 2027 20:42 UTC
- PR3 head unchanged 179c0fa3f61d12727d73157d4a2354d752148a0a, 21 comments, updated 16:31 UTC; latest Matrix round-9 VERIFIED local preview/API, PARTIAL, NOT release clearance (comment 8285634946). No round-10 verdict; round-10 slice still not on PR3.
- PR4 head unchanged 79c32bf516935a07bac1f2624903d43f328d1c1c, 27 comments, updated 16:51 UTC; Matrix PARTIAL (comment 8286015621). Codex native untouched.
- BLOCKER unchanged: round-10 push_files approval connector-attempt-264169b30e3e0db724bf3565cbf1741186cf069c0ac28ee44d5fa7b9104e567e pending since 16:41 UTC, only pending approval. Main-chat builder agent 72450556-609f-4af1-930e-08ccf40d115a still running, last activity ~31 min before check. Watcher did not duplicate push/handover or bypass card; handover v4 depends on new PR3 head SHA, no unaffected non-duplicative work identified.
- Next on approval: push round-10, verify new head/CI, Matrix retest comment exact SHA, handover v4 to Drive 1KJDb2Iim_HwLCI6Qk0nPjTjPTUPyLxmO + non-production branch, notify Codex via PR comment. Launch NOT READY; no merge/deploy/publish/spend/live.

## Update — GPT Matrix PR3 round-10 FAILED remediated locally (Builder), round-11 retest pending
- Verdict: comment 8291240553 (1 Jan 2027 21:22 UTC) at head 3a9942e4c6fd0d222a7da8a8ed8e5b0f44fb7861, FAILED high: quotes.html could approve the saved version while visible qty/rate edits were unsaved (clear-rate probe queued one pending send). Retest-request comment 8291316316 at same head predates the verdict response. Builder does not claim clearance; launch NOT READY.
- Fix in `preview/public/app/quotes.html`: visible inputs compared with saved lines on every input/change; dirty (incl. cleared saved rate) or invalid edits flag inputs + unsaved notice, disable approve/change/reject and block them in the handler itself (re-read at tap, no send, no decisionId consumed); save-in-flight and decision-in-flight/submitted also block; explicit Save (dirty+valid only) or Discard (restores saved inputs); opening another quote blocked while dirty; after save the freshly returned version/total are rendered/shown before approval re-enables; approval carries reviewedVersion of the displayed saved version.
- Tests (Builder run, fixture/mocked): core 87/87, backend 182/182, preview page checks 149/149, preview node 17/17 (+1 guard wiring), browser workflow 14/14 real headless Chromium (+4: clear-rate blocked/no send, discard restores, qty-edit blocks all decisions, concurrent approve during save blocked + fresh version/total, edit/save/approve double-tap exactly one pending send).
- Docs: MATRIX-SUBMISSION.md round 11; REQUIREMENTS-MATRIX APEX-016 evidence appended, status stays partial; HANDOVER-MANIFEST-ROUND11.md regenerated. CI unverified (nested only, root push 403 previously, not retried). Route schematic, live Maps/integrations/native/device/production remain unverified/gated. No merge/deploy/publish/spend/live.
- Next: push changed files only to PR3 branch matrix-review-head-20261231, verify new head, post Matrix retest comment with exact SHA, then Codex handover v4 (Drive 1KJDb2Iim_HwLCI6Qk0nPjTjPTUPyLxmO + non-production branch, PR4 comment only, native untouched).

## Watcher check — 2 Jan 2027 01:22–04:07 UTC (round-12 verdict + CI attempt)
- PR3 head 300693abc7eb86e9cb5c5451f47d1af3b7f78fb7, 28 comments, updated 1 Jan 23:19 UTC. Matrix verdict ALREADY RECEIVED at this head: comment 8293261917 (1 Jan 23:11 UTC) VERIFIED round-11 navigation regressions fixed, PARTIAL product evidence, NOT release clearance. The round-12 retest request (8293272541, 23:11 UTC) was posted after that verdict; no further verdict needed/expected for this head. Coordination comment 8293403988 (founder scope directive) is not a verdict.
- Matrix next priority from 8293261917: retain exact UI bundle/manifest for native builder; supply SHA-bound full browser/CI evidence; independently validate integrated release-critical flows in authorised isolated environments. Keep production/spend/publish gates held.
- SHA-bound evidence re-run this run at exact PR3-head content: HANDOVER-MANIFEST-ROUND12.md 98/98 SHA256 OK against local tree before this checkpoint append; core 87/87, backend 182/182, preview page checks 149/149 + node 18/18, browser workflow 18/18 real headless Chromium (fixture/mocked, loopback only, no key/spend/live). This checkpoint append itself post-dates the manifest.
- PR4 (Codex native, untouched by Nova) head 09d70f5fc673f2a87316484345b2ad5210b47895, 39 comments, updated 2 Jan 00:45 UTC. Latest Matrix verdicts PARTIAL (8291486042, 8291734450, NOT release clearance); since then Codex/Matrix replay requests for v5 loopback/touch/origin/WebKit/offline-recovery (8293385678–8294996524), no new verdict yet.
- CI attempt (next Matrix priority): root .github/workflows/apex-ci.yml staged at ~/workspace/apex-ci-root-staging/ (triggers scoped to matrix-review-head/base branches only, contents:read, no secrets/deploy; core/backend/preview tests + browser workflow step that fails loudly if Chrome absent or output is not "18 passed, 0 failed"). Push to PR3 branch matrix-review-head-20261231 attempted twice; BOTH write-approval cards timed out unapproved (connector-attempt-5d87c81fc9eaf86b461592f80b68b2d3cb24acbe75aa9adeae65e2e2d71fde2b requested 01:24 UTC, timed out 02:51 UTC; connector-attempt-7bfb4fe98f77e16b4ee7157b7e9f387dd01b53c2ae346160827fdc2afa378886 requested 02:51 UTC, timed out 04:06 UTC). Verified after each: PR3 head unchanged 300693a, no root workflow on branch, CI still UNVERIFIED (check runs total_count 0). Watcher did not bypass the card or create a third overnight card.
- Next: on approval availability, push the staged root workflow to matrix-review-head-20261231, verify new head + Actions run, post Matrix comment with exact SHA + run link; then handover v6 if head changes. Launch NOT READY; no merge/deploy/publish/spend/live; Codex native untouched.

## Watcher check — 2 Jan 2027 10:03 UTC (CI root-cause found)
- PR3 head unchanged 300693abc7eb86e9cb5c5451f47d1af3b7f78fb7, 28 comments, updated 1 Jan 23:19 UTC; Matrix 8293261917 VERIFIED round-11 navigation, PARTIAL, NOT release clearance. No new verdict.
- PR4 head unchanged 09d70f5fc673f2a87316484345b2ad5210b47895, 39 comments, updated 2 Jan 00:45 UTC; Matrix PARTIAL, not clearance. Codex native untouched.
- CI: root workflow push retried in daytime; approval GRANTED this time, but GitHub returned 403 "Resource not accessible by integration" on tree creation. Root cause is the Muse GitHub App lacking workflows permission, not the approval card. Verified root .github/workflows/apex-ci.yml still absent on branch (only nested copy). CI UNVERIFIED; unblocking needs GitHub App workflows permission granted by account owner/admin, or founder pushing the staged file (~/workspace/apex-ci-root-staging/.github/workflows/apex-ci.yml) herself. No bypass attempted.
- Unaffected work resumed same run: APEX-048 offline states slice (no offline handling existed in preview/public) delegated to Builder subagent — shared offline banner + offline submit sends nothing/preserves input + browser regressions, then push PR3 + Matrix retest. Launch NOT READY; no merge/deploy/publish/spend/live.

## Update — Round-13 APEX-048 offline/error states (Builder, 2 Jan 2027)
- Matrix round-12 verdict comment 8293261917 at head 300693a: VERIFIED round-11 navigation fix, PARTIAL, NOT release clearance. CI root workflow push: approval granted, GitHub 403 "Resource not accessible by integration" (GitHub App lacks workflows permission) — not retried, CI UNVERIFIED. Gap closed instead: no offline handling existed in preview/public/. Builder does not claim clearance; launch NOT READY.
- Fix shared in preview/public/assets/app-api.js (+ .offline-banner in style.css), covering dispatch/quotes/holds/route/settings/live: offline banner (#offlineBanner, role=status, aria-live=polite) installed at boot, shown on navigator.onLine false / offline event, hidden on online with back-online toast; every API-mutating method wrapped and refused locally while offline before any request (ApexApiError OFFLINE, outcomeUnknown false, plain-English nothing-sent/typing-preserved message, idempotency keys untouched); sign-in/register check offline before clearing password; offline sign-out does not reload. Online behaviour unchanged.
- Tests (Builder run, fixture/mocked, loopback only): core 87/87, backend 182/182, preview page checks 149/149, preview node 19/19 (+1 offline wiring), browser workflow 21/21 real headless Chromium (was 18/18, +3: CDP network-emulation banner appears, offline dispatch submit sends nothing + input preserved, back online banner clears + backend quotes/outbox counts unchanged + same submit lands Pending Review).
- Docs: MATRIX-SUBMISSION.md round 13; REQUIREMENTS-MATRIX APEX-048 evidence appended, status stays partial; HANDOVER-MANIFEST-ROUND13.md regenerated over final files. Note: staged root CI workflow browser step still expects "18 passed" — update to 21 before any future CI push. Codex native PR4 untouched. No merge/deploy/publish/spend/live.
- Next: push changed files only to PR3 branch matrix-review-head-20261231 (verify head still 300693a first), post Matrix retest comment with exact new SHA + honest gaps.
