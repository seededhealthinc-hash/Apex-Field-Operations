# Matrix Submission — GPT Matrix PR3 FAILED findings, Builder remediation

Date: 31 Dec 2026. Correction pushed to PR3 head branch
`matrix-review-head-20261231` for retest (Matrix watcher, acting on
the FAILED verdict at head `7af4c7399b2cb9e2790eb52f3246039e202a0f1f`):
no merge, no live/production change, no spend, nothing published.
Builder does not clear its own fixes — submitted for
independent GPT Matrix re-verification. Launch remains NOT READY for
the reasons in `CHECKPOINT.md` (APEX-045 wiring, Maps billing/key
founder approval, native builds/real-device tests, full cross-platform
Matrix gate, founder publish/spend/live decisions).

## Findings addressed

1. **Quote rounding (`core/src/quote.js`)** — line totals were a float
   product (`Math.round(1.15 * 50)` = 57, exact answer 57.5p → 58p).
   Now integer arithmetic only: quantity as integer hundredths ×
   integer `ratePence`, half-up via `floor((numerator + 50) / 100)`;
   existing bounds keep the numerator a safe integer. Regressions:
   1.15 × 50p = 58p, a hand-computed half-penny table (0.29 × 50p = 15p,
   0.01 × 50p = 1p, 2.5 × 333p = 833p, …), just-under-half
   (0.01 × 49p blocked as rounds-to-£0), and integer-sum quote totals.
2. **Decision sends (`core/src/decisions.js`)** — change/reject emitted
   a customer-send. Now only an applied Approve emits a
   `customer-send` effect / `customerSends` entry (APEX-016); change
   and reject apply, record history and consume their `decisionId`
   with `effects: []`. Tested first application + exact replay +
   fresh-key repeat for each, plus change→approve (exactly one send)
   and change→reject (zero sends). Existing tests updated to policy.
3. **Maps adapter (`backend/src/routing/google-maps-adapter.js`)**
   - Geocode: multiple results → typed `INVALID_ADDRESS`
     (disambiguate; first result never picked; not cached);
     `partial_match: true` → typed `INVALID_ADDRESS`;
     non-boolean `partial_match`, empty/malformed results, blank
     formatted address, non-string place ID → `INVALID_RESPONSE`.
   - Coordinates finite and in range (lat ±90, lng ±180; NaN/±Infinity/
     strings/missing rejected; range edges accepted).
   - Durations/distances finite and bounded
     (`ROUTING_RESPONSE_LIMITS`, exported from `backend/src/index.js`:
     duration ≤ 7 days, distance ≤ 40,075,000 m, encoded polyline
     ≤ 1,000,000 chars). Huge/negative/malformed duration, malformed
     present static duration, negative/NaN/Infinity/string distance →
     typed `INVALID_RESPONSE`; `buildRouteEta` re-validates all inputs
     so no path throws a raw `RangeError`.
   - Route geometry (APEX-024): requested via field mask
     `routes.polyline.encodedPolyline` + `polylineQuality: 'OVERVIEW'`,
     `polylineEncoding: 'ENCODED_POLYLINE'`; returned validated as
     `routeGeometry: { encodedPolyline, encoding }`, `null` when the
     provider omits it (fixture provider always `null` — no invented
     line); malformed geometry → `INVALID_RESPONSE`. Mocked fetch only.
4. **Feature flags (`backend/src/feature-flags.js`)** — env reading is
   own-key only: inherited `NODE_ENV` cannot enable a P0 switch-off,
   inherited `APEX_FEATURE_*` values are ignored, null-prototype env
   works, non-object env is a typed `INVALID_OVERRIDES`. Any own key
   resembling a flag variable that is not exactly canonical
   (`APEX_FEATURE_<NAME>` / `APEX_ALLOW_P2_FEATURES_IN_PRODUCTION`) —
   typos, wrong case, extra suffix, `APEX_FEATURE_CONSTRUCTOR`,
   `APEX_FEATURE___PROTO__` — throws `UNKNOWN_FEATURE`; unrelated
   variables still ignored. P0-disable regressions: explicit
   production, omitted `NODE_ENV` (production-safe default), prod
   aliases, P2 opt-in does not double as a P0 opt-out, config-object
   route. Canonical registry features must be own keys, not inherited.

## Files changed

- `core/src/quote.js`, `core/src/decisions.js`
- `core/test/matrix-pr3-regressions.test.js` (new, +8 tests),
  `core/test/decisions.test.js`, `core/test/matrix-reverify-regressions.test.js`
  (expectations updated to no-send-on-change/reject), `core/README.md`
- `backend/src/routing/google-maps-adapter.js`, `backend/src/feature-flags.js`,
  `backend/src/index.js` (exports `ROUTING_RESPONSE_LIMITS`),
  `backend/src/domain/apex-service.js` (header comment aligned; behaviour unchanged)
- `backend/test/matrix-pr3-regressions.test.js` (new, +13 tests),
  `backend/README.md`
- `CHECKPOINT.md`, this file

## Test evidence (Builder run, mocked, no network/key/spend)

- Core: `npm test` — 75/75 pass (was 67).
- Backend: `npm test` — 104/104 pass (was 91 with the auth slice).

## Requested Matrix action

Re-verify PR3 findings 1–4 against the new PR3 head, including the
negative fixtures. No live/Google verification is claimed or
requested; Maps billing/key activation remains a founder decision.
Note: this head also carries the APEX-014/016 auth/secure-persistence
local slice (backend index exports it, so it ships with the correction
for a coherent tree); that slice is likewise unverified by Matrix.

## Round 2 — new FAILED verdict at head efc7bfb (Builder remediation)

Date: 31 Dec 2026. Local correction for PR3 retest: no merge, no
deploy/publish, no spend, no live/integration claims, CI unverified.
Launch remains NOT READY and this tree is NOT release-ready (see
`CHECKPOINT.md`: APEX-045 wiring, Maps billing/key founder approval,
native builds/real-device tests, full cross-platform Matrix gate,
founder publish/spend/live decisions). Builder does not clear its own
fixes — submitted for independent GPT Matrix re-verification.

Findings addressed:

1. **APEX-016 decision integrity** — quotes carry a `version`;
   line/amount revisions bump it (`core/src/quote.js` `reviseQuote`).
   Approval binds to the reviewed version: a carried
   `reviewedVersion` (or the server-recorded fresh review from opening
   the quote) that is not current is blocked `STALE_QUOTE_VERSION`,
   stays Pending Review, emits no customer send and does not consume
   the decisionId; a fresh review of the new version can then approve.
   Idempotent replay and the approve-only send contract are preserved.
2. **APEX-029 appointments** — strict validation
   (`validateAppointment`, injectable `now`): real calendar date (no
   Feb-30 rollover), explicit offset or valid IANA zone (DST-gap and
   ambiguous wall times rejected), strictly future. Invalid/past is
   flagged with an actionable reason, the quote stays Pending Review,
   approval of a present-but-invalid appointment is blocked, and
   Calendar/Maps effects (`enqueueAppointmentEffects`) enqueue nothing
   for it; valid effects dedupe by quote+start.
3. **APEX-018 response loss** — the client never claims "nothing was
   sent" for a lost mutation response: outcome is reported unknown,
   with `outcomeUnknown` and the idempotency key attached for status
   reconciliation / safe retry with the SAME key. Server replay
   reconciles to the committed outcome including the original pending
   outbox entry; exactly one outbox entry, no duplicate send.
4. **APEX-014 auth configuration** — unsafe overrides fail closed at
   construction: production `cookieSecure: false`, non-https/wildcard/
   path origins, public registration, unknown options (handler,
   service, store, client), weak scrypt parameters (any environment;
   production floor N≥32768), production in-memory store, effectively
   disabled login rate limiting, and weak/degenerate encryption keys
   all throw. Non-production test configurations still work.
5. **APEX-052 feature flags** — the environment alias allowlist is an
   own-key Map: inherited names (`toString`, `constructor`,
   `hasOwnProperty`, `__proto__`, …) and inherited env/flag properties
   are rejected/ignored at direct and factory entry points; only
   allowlisted aliases canonicalise to production/development/test.
   P0 features cannot be disabled through any entry point in any
   environment; unknown flag-like keys still throw `UNKNOWN_FEATURE`.
6. **APEX-024 route geometry** — encoded polylines are fully decoded
   and validated (`decodeEncodedPolyline`): complete coordinate
   pairs, lat/lng in range, no truncated continuation bytes, no
   non-canonical padding, at least two points. Malformed/truncated
   geometry is a typed `INVALID_RESPONSE`; absent geometry is an
   honest `routeGeometry: null` with `routeGeometryReason`. Valid
   geometry still returns as before.
7. **APEX-019/020 holds** — atomic booking identity in the store
   transaction: duplicate create for the same draft+slot (or same
   create idempotency key) returns the same hold; overlapping
   confirms beyond slot capacity (settings `maxConcurrentJobs`/
   `maxOperatives`, default 1) are blocked `HOLD_SLOT_CONFLICT` with
   no outbox entry and the transitionId unconsumed; retries with the
   same key reconcile with no duplicate messages.

Test evidence (Builder run, mocked/synthetic, no network/key/spend):

- Core: `npm test` — 80/80 pass (was 75; +5 round-2 regressions in
  `core/test/matrix-pr3-round2-regressions.test.js`).
- Backend: `npm test` — 116/116 pass (was 104; +12 round-2
  regressions in `backend/test/matrix-pr3-round2-regressions.test.js`).
- Existing tests updated only where round-2 policy is stricter:
  P0-off now refused in development/test too (feature-flags, D6, PR3-4,
  ETA-service tests), revise→approve now requires a fresh review
  (auth-persistence), network-failure wording no longer claims
  nothing was sent (frontend-client), and repeated-byte encryption
  key fixtures replaced with strong synthetic keys (auth-persistence).
  No test was weakened or deleted.

Requested Matrix action: re-verify the seven round-2 findings against
the new PR3 head, including negative fixtures. No live/Google/
integration verification is claimed or requested; CI is unverified;
launch remains NOT READY.

## Round 3 — FAILED verdict at head ba1b11e, comment 8262995124 (Builder remediation, local)

Date: 31 Dec 2026. Local correction only for PR3 retest: not pushed,
merged, deployed or published by this remediation; no spend, no
live/integration claims, CI unverified. Launch remains NOT READY and
this tree is NOT release-ready and carries no release clearance (see
`CHECKPOINT.md`: APEX-045 wiring, Maps billing/key founder approval,
native builds/real-device tests, full cross-platform Matrix gate,
founder publish/spend/live decisions). Builder does not clear its own
fixes — submitted for independent GPT Matrix re-verification.

Findings addressed:

1. **APEX-016 review binding** — approval now requires the exact
   `reviewedVersion` carried from the visible review on EVERY approve
   (core `decisions.js`, backend `decideQuote`, frontend client).
   Omitted/missing/wrong-type/non-integer/stale versions block
   `STALE_QUOTE_VERSION`, stay Pending Review, emit no customer send
   and do not consume the decisionId. The server-recorded review is
   no longer consulted for approval, so another tab/session refreshing
   it cannot authorise an older view; aliases (`expectedVersion`,
   `quoteVersion`, `version`) no longer substitute. Appointment
   revisions bump the quote review version on any change (identical
   re-save does not), like line/price/customer-facing revisions.
   The frontend client refuses an approve without a valid
   `reviewedVersion` before sending any request and passes it through
   otherwise. Exact idempotent replay still returns the original
   outcome with no duplicate send; approve-only send contract kept.
2. **APEX-018 uncertain result** — frontend client: a malformed,
   empty, non-object or oversize HTTP 200 is never returned as null
   success; response bodies are read with a 1 MiB cap (streamed where
   possible, declared `content-length` checked, oversize treated as
   ambiguous). Ambiguous mutation responses (malformed 200, proxy/
   gateway 5xx incl. 502/503/504, network loss, oversize) throw an
   honest unknown-outcome error carrying the ORIGINAL
   decisionId/transitionId as the retry key; "nothing was sent" is
   never claimed for them. Decision success requires a validated
   acknowledgement shape (applied xor duplicate, matching
   decisionId/hold id, status, quoteVersion). Same-key retry
   reconciles to the committed outcome with exactly one effect
   (mocked fetch). Reads fail definitely (`outcomeUnknown: false`).
3. **APEX-014 production config composition** — the HTTP handler
   fails closed across the composed app: a production handler (or an
   omitted environment, which defaults production-safe) paired with a
   development/test/unnamed service, an in-memory store, weak scrypt
   or a lax login limiter throws `UNSAFE_CONFIGURATION` at
   construction; any named environment mismatch in either direction
   throws. `ApexService.configuration` exposes a non-secret summary
   for this check. New `createApexApplication` factory (exported from
   backend index) passes one environment to both service and handler;
   unknown options are refused. Production-safe factory startup is
   tested in isolation with synthetic config (encrypted file store in
   a temp dir, synthetic key, https origin, Secure cookie); no real
   secrets/data, nothing deployed.
4. **APEX-019/020 booking guards** — confirm requires the booked
   slot start strictly in the future against the injectable `now`
   (core `transitionHold` guard, always supplied by the backend;
   past/exactly-now blocked `HOLD_SLOT_IN_PAST`, no outbox,
   transitionId unconsumed). One confirmed booking per quote,
   enforced atomically in the serialised store transaction: a second
   distinct-slot confirm for the same quote blocks
   `HOLD_QUOTE_ALREADY_BOOKED` (no approved-otherwise flag exists in
   the product and no client-supplied override is accepted) until
   the confirmed booking is cancelled. Existing overlap/capacity and
   dedup guards kept. A daily limit setting does exist
   (`capacity.maxJobsPerDay`), so it is now enforced at confirm
   (`HOLD_DAILY_LIMIT_REACHED`; "day" = Europe/London calendar day of
   slot start, as settings carry no timezone; no limit is invented
   when settings are absent). Review gate: existing rules allow a
   hold to confirm before quote approval (Pending Review / Change
   Requested), so that is kept; a terminally Rejected quote cannot
   confirm (`HOLD_QUOTE_NOT_ELIGIBLE`). Concurrent distinct-slot
   confirms for one quote: exactly one succeeds, one outbox entry;
   same-key retries never duplicate the outbox.

Test evidence (Builder run, mocked/synthetic, no network/key/spend):

- Core: `npm test` — 85/85 pass (was 80; +5 round-3 regressions in
  `core/test/matrix-pr3-round3-regressions.test.js`).
- Backend: `npm test` — 137/137 pass at time of run (was 116 at the
  start of this remediation; +11 round-3 regressions in
  `backend/test/matrix-pr3-round3-regressions.test.js`, plus 10
  dispatch-integration tests that appeared in the tree from concurrent
  work during the run and are not part of this remediation).
- Existing tests updated only where they encoded the old unsafe
  behaviour, none weakened or deleted: approves now carry the exact
  `reviewedVersion` (core decisions/PR3/D1/R1 tests; backend
  auth-persistence, frontend-client, http-wiring, round-2
  appointment/response-loss tests, whose mock acknowledgement now
  matches the validated shape); the round-2 "safe production handler"
  assertion over a non-production service now expects the composition
  refusal, and the http-wiring production-cookie test composes a
  genuinely production-safe app (encrypted store, production scrypt)
  instead of a production handler over an in-memory service.

Requested Matrix action: re-verify the four round-3 findings against
the new PR3 head, including negative fixtures. No live/Google/
integration verification is claimed or requested; CI is unverified;
launch remains NOT READY; no release clearance is claimed.

## Round 4 — FAILED verdict at head c5c02dc, comment 8263561161 (Builder remediation)

Date: 31 Dec 2026. Correction for PR3 retest on the same branch
`matrix-review-head-20261231`: no merge, no deploy/publish, no spend,
no production activation, no live/integration claims, CI unverified.
Launch remains NOT READY and this tree is NOT release-ready (see
`CHECKPOINT.md`: APEX-045 wiring, Maps billing/key founder approval,
native builds/real-device tests, full cross-platform Matrix gate,
founder publish/spend/live decisions). Builder does not clear its own
fixes — submitted for independent GPT Matrix re-verification.
Mocked/synthetic only; Pending Review default, no invented variable
price, Levy & Loom only payment route (unchanged).

Findings addressed:

1. **APEX-014/022/052 composed dispatch** — service, store, dispatch
   and ETA provider now compose under ONE verified environment.
   `createEtaService` records a branded composition identity
   (environment + provider kind) in an internal WeakMap;
   `DispatchService` refuses hand-rolled/wrapped ETA services, a
   store that is not the service's own store, an unnamed service
   environment, any environment mismatch, and in production anything
   but a google-maps provider on encrypted persistent storage with
   production service configuration. The HTTP handler verifies the
   dispatch was composed on its exact service+store+environment, so a
   production handler can never accept a development fixture ETA.
   `createApexApplication` no longer drops its supported
   `dispatchService` option: a prebuilt dispatch is used with its
   service+store (conflicting options refused), and a new `etaService`
   option makes the factory build dispatch on the factory
   service+store. Factory smoke tests actually invoke authenticated
   `POST /dispatch` both ways (201, Pending Review, fixture honestly
   labelled in development); production factory/handler with fixture
   dispatch refuse at construction.
2. **APEX-030 atomic intake** — the unique account+intake_key
   identity is durably RESERVED in its own transaction (full
   normalised submission + preallocated quote id) before any quote
   exists; quote + provisional hold + Make-log outbox + registry
   completion then commit in ONE serialised store transaction
   (`ApexService.reserveDispatch`/`commitDispatch`). Two
   DispatchService instances sharing one store racing the same key
   produce exactly one quote/hold/outbox entry (loser reconciles as
   duplicate); interruption after reservation (simulated commit
   crash) leaves no half-created quote and a same-key retry resumes
   from the stored submission; reserved intake survives an
   encrypted-store restart and completes once; completed replay
   across instances/restarts returns the original. Invalid
   submissions are validated before reserving, so no poisoned
   reservation is left.
3. **APEX-018 acknowledgement/delivery** — frontend acks are
   action-specific: decision ack must match decisionId, action type,
   exact outcome status when applied, the reviewed version on
   approve, and effect (approve carries a valid customer-send,
   change/reject carry none); dispatch ack must match intakeKey,
   Pending Review quote, no-send/no-calendar and the Make-log outbox
   entry; hold ack must match transitionId, action outcome status
   (incl. alternative slot) and effect. Malformed acks are
   unknown-outcome carrying the ORIGINAL retry key. One deadline now
   covers fetch AND response-body consumption, so a stalled body
   times out as unknown outcome instead of pending. Server duplicate
   decision acks no longer claim a customer send for change/reject.
   Outbox delivery: only explicit definite failure (returned
   `{outcome:'failed'}` or `definiteFailure` throw) retries with
   backoff; generic connection loss, malformed results and ambiguous
   outcomes become `unconfirmed` with `reconciliationRequired`, never
   auto-retried; `OutboxWorker.reconcile` durably records
   delivered/failed/proved-not-delivered (retry then reuses the same
   idempotency key); entries interrupted in `sending` past their
   lease recover to `unconfirmed` without re-delivery.
4. **APEX-019/020/026 booking gates** — dispatch-created provisional
   holds carry their gate evidence (`gateSnapshot`: gates, reasons,
   site postcode, recorded travel-time evidence). Ordinary confirm
   rechecks CURRENT evidence — today's settings (area/hours/
   capacity), the booked/alternative slot, the quote's site/customer
   and the recorded ETA — and blocks `HOLD_GATE_FAILED` with reasons,
   no customer message enqueued and the transitionId unconsumed,
   while any gate still fails. Manual-override reconciliation: no
   approved override criteria exist in the requirements/docs (APEX-020
   forbids out-of-area/out-of-hours auto-confirm; APEX-026 requires
   gate enforcement in the booking decision), so no client override
   flag is accepted (`gateOverride` etc. are forbidden fields);
   fixing the evidence (widening area/hours, offering a slot travel
   fits) is the route to confirm, and that path is tested for area,
   hours and travel.
5. **APEX-025/027 honest logging** — dispatch records a routing log
   (attempted, outcome, provider, reason code, geocode/route stage
   attempted+outcome) in the result and in the Make quote-log
   payload; `mapsCall`/`mapsCallMade` are true only when a provider
   call was actually attempted. Tested: routing unconfigured, missing
   origin, failed geocode (route not attempted), geocode-ok/route-
   failed (geocode preserved), invalid appointment (Hold, no call),
   and successful route — result and payload agree in every case.
   `buildMakeQuoteLogPayload` without a routing log now defaults to
   not-attempted instead of inferring a Maps call from the branch.

Files changed: `backend/src/domain/dispatch-service.js` (rewritten),
`backend/src/domain/booking-gates.js` (new, shared gate evaluation),
`backend/src/domain/apex-service.js` (reserve/commit dispatch, gate
recheck at confirm, ack echoes), `backend/src/routing/eta-service.js`
(composition identity), `backend/src/server/http-app.js` (handler
composition checks, factory dispatchService/etaService),
`backend/src/integrations/contracts.js` (routing log),
`backend/src/integrations/outbox-worker.js` (definite/uncertain,
recovery, reconciliation), `frontend/api-client.js` (ack validation,
body deadline), `backend/test/matrix-pr3-round4-regressions.test.js`
(new, +13 tests), `backend/test/dispatch-integrations.test.js`
(development environment stated; valid dispatch ack fixture),
`backend/README.md`, `docs/DISPATCH-INTEGRATIONS-CONTRACTS.md`,
`CHECKPOINT.md`, this file.

Test evidence (Builder run, mocked/synthetic, no network/key/spend):

- Core: `npm test` — 85/85 pass (unchanged; no core change needed).
- Backend: `npm test` — 150/150 pass (was 137; +13 round-4
  regressions). Existing tests updated only where they encoded the
  old unsafe behaviour (unnamed-environment dispatch fixture, a
  malformed `{ok:true}` dispatch ack mock); none weakened or deleted.

Requested Matrix action: re-verify the five round-4 findings against
the new PR3 head, including negative fixtures. No live/Google/
integration verification is claimed or requested; CI is unverified;
launch remains NOT READY; no release clearance is claimed.

## Round 5 — FAILED verdict at head b871286, comment 8264261322 (Builder remediation, local)

Date: 31 Dec 2026. Local correction only for PR3 retest on branch
`matrix-review-head-20261231`: not pushed, merged, deployed or
published by this remediation; no spend, no live/integration claims,
CI unverified, integration unverified. Launch remains NOT READY and
this tree is NOT release-ready and carries no release clearance (see
`CHECKPOINT.md`: APEX-045 wiring, Maps billing/key founder approval,
native builds/real-device tests, full cross-platform Matrix gate,
founder publish/spend/live decisions). Builder does not clear its own
fixes — submitted for independent GPT Matrix re-verification.
Mocked/synthetic only; Pending Review default, no invented variable
price, approve-only customer send, Levy & Loom only payment route,
no client gate-override flag (all unchanged). Each finding was first
reproduced with a local probe script (manual-slot bypass confirmed,
alternative beyond closing confirmed, proof-less reconcile requeued
and redelivered, fabricated ack accepted, concurrent same-key made
4 provider calls, cache hit reported mapsCallMade:true), then fixed
and re-probed clean.

Findings addressed:

1. **APEX-019/020/026 booking gates on every confirm path** — confirm
   now gate-checks dispatch, manual, alternative-slot and legacy
   holds alike; "no gate snapshot" never means "no gates". Evidence
   is derived from current settings, the quote's site/customer and
   recorded travel evidence (stored on the quote at dispatch commit;
   manual holds snapshot derived evidence at creation; sibling-hold
   and dispatch-registry evidence derived for legacy records).
   Missing, untimestamped, future-dated or stale (>24h) travel
   evidence blocks. The schedule gate uses the ACTUAL slot interval
   (startsAt..endsAt) against working hours, not the configured
   nominal duration, so an alternative ending after closing blocks
   while ending exactly at closing passes. Blocked confirm:
   `HOLD_GATE_FAILED` with reasons, no outbox entry, transitionId
   unconsumed; fixing the evidence (widening area/hours, valid slot,
   fresh travel evidence) confirms with the same key — all tested,
   including the exact manual different-slot bypass probe.
2. **APEX-018 reconciliation/ack integrity** — `OutboxWorker.reconcile`
   requires an identified, authorised actor
   (`{ actor: { id, role: 'owner'|'operator'|'system', accountId } }`,
   owner/operator checked against the entry's account) AND auditable
   provider evidence (`{ proof: { source, reference, checkedAt? } }`)
   for every outcome; absent/unauthorised actor or absent/
   contradictory proof is refused and changes nothing, so connection
   loss can no longer be requeued on a bare assertion. Actor + proof
   recorded durably (`reconciliation` + `reconciliations` history).
   Races validated: reconcile while `sending`, after delivered, and
   double reconcile all 409 with state unchanged; proved-not-
   delivered requeue reuses the same idempotency key and a
   late-landing original cannot duplicate the provider effect
   (tested with a key-deduping transport). Frontend acks require
   exact identity: decision ack must carry quoteId + decisionType +
   decisionId and an embedded quote (same id/status/version) whose
   recorded history contains that decision with that action;
   change/reject, hold (action/quoteId/slot/history), dispatch
   (routing log agreeing with mapsCallMade, hold belonging to the
   dispatched quote) and create-hold (requested quote/slot) acks are
   checked consistently. Missing identity is unknown-outcome with
   the original retry key. Validated against real server acks via
   HTTP wiring (dispatch/create-hold/confirm/approve/change/reject
   plus duplicate replays), not only hand-made fixtures.
3. **APEX-030/025/027 routing-call accounting** — concurrent same-key
   dispatch is single-flight in-process per store+account+intake_key
   (including two DispatchService instances sharing one store): at
   most one geocode+route sequence, losers reconcile to the same
   dispatch with no extra provider calls. The routing outcome is
   durably recorded on the reservation before commit
   (`recordDispatchRouting`), so interruption after routing/restart
   resume reuses it without a second provider sequence; reservation/
   commit atomicity from round 4 is preserved and retested (commit
   crash leaves no half-created quote, retry completes once).
   `mapsCallMade`/`mapsCall` are true only on an actual external
   provider attempt: cache hits report `routing.cacheHit: true` /
   outcome `cache-hit` (per-stage `*CacheHit`, `externalAttempted`)
   with mapsCallMade false in result and Make payload; mixed
   cache/external, validation refusals and no-key refusals
   (providerAttempted: false) are distinguished. Definite routing
   failure completes honestly and same-key retry is a duplicate with
   no re-call.

Files changed: `backend/src/domain/booking-gates.js` (actual slot
interval, travel-evidence freshness, interval capacity),
`backend/src/domain/apex-service.js` (gate check on every confirm,
derived travel evidence, manual-hold evidence snapshot, travel
evidence stored on quote at dispatch commit, durable routing record),
`backend/src/domain/dispatch-service.js` (single-flight, cache-aware
routing log, recorded-routing resume, travel evidence in commit
plan), `backend/src/integrations/outbox-worker.js` (authorised
actor + provider proof reconciliation), `backend/src/integrations/
contracts.js` (cache-hit routing log in Make payload),
`backend/src/routing/errors.js` + `validation.js` +
`google-maps-adapter.js` + `eta-service.js` (providerAttempted
classification), `frontend/api-client.js` (exact ack identity),
`backend/test/matrix-pr3-round5-regressions.test.js` (new, +11
tests), `backend/README.md`, `frontend/README.md`,
`docs/DISPATCH-INTEGRATIONS-CONTRACTS.md`, `CHECKPOINT.md`, this file.

Test evidence (Builder run, mocked/synthetic, no network/key/spend):

- Core: `npm test` — 85/85 pass (unchanged; no core change needed).
- Backend: `npm test` — 161/161 pass (was 150; +11 round-5
  regressions).
- Existing tests updated only where they encoded the old unsafe
  behaviour, none weakened or deleted: manual-hold confirm setups now
  seed current settings + recorded fresh travel evidence
  (auth-persistence, round-2, round-3 hold tests); hand-made ack
  fixtures now carry the full real server ack shape (round-2/3/4,
  dispatch-integrations); round-4 reconcile calls now pass actor +
  proof.

Honest limitations: CI unverified; integration unverified (mocked
providers/fetch only, no live Google/Make/ServiceM8/Xero); launch
NOT READY, no release clearance. Single-flight is in-process only:
two processes sharing one store can both route before either
commits (durable reservation/commit still yields exactly one
quote/hold/outbox, and recorded routing is reused on resume, but
multi-process persistence/single-flight is unverified and needs a
store-level lease in production persistence). A crash during the
provider call itself cannot be recorded, so that retry may re-call.
Reconciliation proof is recorded and auditable but not independently
verified against a live provider, and the worker trusts its
server-side caller to have authenticated the actor. Travel evidence
older than 24h blocks confirm until routing is re-run; there is no
in-product re-route action for an existing manual quote yet, and no
approved manual-override criteria exist, so none was invented.

Requested Matrix action: re-verify the three round-5 findings
against the new PR3 head, including the negative probes. No
live/Google/integration verification is claimed or requested; CI is
unverified; launch remains NOT READY; no release clearance is
claimed.

## Round 6 — FAILED verdict at head 03cda62, comment 8265754053 (Builder remediation, local)

Date: 31 Dec 2026. Local correction only for PR3 retest on branch
`matrix-review-head-20261231`: not pushed, merged, deployed or
published by this remediation; parent verifies/pushes and posts the
retest request. No spend, no live/integration claims, CI
unverified, integration unverified. Launch remains NOT READY and
this tree is NOT release-ready and carries no release clearance
(APEX-045 wiring, Maps billing/key founder approval, native
builds/real-device tests, full cross-platform Matrix gate, founder
publish/spend/live decisions — see `CHECKPOINT.md`). Builder does
not clear its own fixes — submitted for independent GPT Matrix
re-verification. Mocked/synthetic only; Pending Review default, no
invented variable price, approve-only customer send, Levy & Loom
only payment route, no client gate-override flag (all unchanged).
Each finding was first reproduced with a local probe (contradictory
confirm→cancel replay returned a successful duplicate `cancel` ack
with the hold still Confirmed and the original confirm outbox id;
adjacent zero-gap jobs confirmed for one operative despite
15-minute buffer + 31-minute travel; self-declared
`{ actor: { role: 'system' }, proof: { source: 'x', reference: 'y' } }`
requeued an uncertain delivery), then fixed and re-probed clean
(all three now refuse: `TRANSITION_ID_CONFLICT`,
`HOLD_GATE_FAILED` travel-gap, `RECONCILIATION_NOT_CONFIGURED` /
capability required).

Findings addressed:

1. **APEX-018/019 contradictory hold replay** — a transitionId is
   now bound durably (`processedTransitions`, written in the
   applying transaction) to the exact action, requested alternative
   slot and effect it applied; core hold history entries carry the
   transitionId. Reusing the id for a different decision (confirm↔
   cancel, alternative→confirm/cancel, alternative with a different
   slot, confirm with an added slot payload) returns
   `TRANSITION_ID_CONFLICT` (409, definite — not unknown outcome)
   with hold/history/outbox untouched and no extra message. Exact
   replays (same slot by instant, any ISO format) still reconcile
   as duplicate with the original send plus an `originalTransition`
   binding. Legacy records derive the binding from the transition's
   outbox entry kind; unverifiable reuse fails closed. Quote
   decisionIds are bound to their decision type the same way
   (`DECISION_ID_CONFLICT`). Frontend duplicate hold acks are
   validated against recorded history + binding + effect: the
   round-6 contradictory ack shape (duplicate cancel, hold
   Confirmed, confirm-only history) and binding/effect mismatches
   are unknown-outcome with the original transitionId, never
   success; consistent duplicate acks still validate, including
   through real HTTP handler + client.
2. **APEX-019/020/026 travel-gap gate** — the gate now enforces
   actual neighbouring-slot feasibility in
   `backend/src/domain/booking-gates.js`, shared by dispatch and
   confirm. With the configured operative count, fewer than that
   many non-overlapping neighbouring bookings may end/start closer
   than travel duration + buffer to the candidate slot (previous
   and next sides separately; overlapping bookings remain the
   capacity/slot-conflict guards' job, preserving
   `HOLD_SLOT_CONFLICT`). One operative, adjacent confirmed jobs,
   zero gap, 15-minute buffer, fresh 31-minute travel: dispatch
   gate `travelFeasible: false` and confirm blocked
   `HOLD_GATE_FAILED` with an actionable reason (neighbour times,
   actual gap, required 46 minutes, how to fix), no outbox entry,
   transitionId unconsumed — cancelling the neighbour then confirms
   with the same key. Boundary tested both sides (45-minute gap
   blocks, exactly 46 passes), reordered slots (later job confirmed
   first, next-neighbour side), alternative-slot confirm, two
   operatives (one adjacent neighbour passes, two block).
   `gateCheck.travelDetail` records required gap/operatives/
   too-close counts. The recorded fresh travel duration is the
   current route evidence for the separation; there is no
   per-neighbour re-route action yet and no override.
3. **APEX-018 reconciliation authorisation/proof (partial →
   internal-only enforcement)** — a self-declared system actor and
   arbitrary nonempty source/reference no longer reconcile
   anything. `OutboxWorker.reconcile` requires a short-lived
   (10-minute), single-use capability signed (HMAC) by a
   server-side `ReconciliationAuthority` (secret ≥32 bytes, server
   secret storage only, no HTTP route). Issuance requires: an
   actor derived from an authenticated principal (owner/operative)
   or account-bound internal system identity of the entry's own
   account (cross-account system refused); entry-bound proof
   (entryId + idempotencyKey matching the stored entry,
   outcome-specific definite assertion — requeue requires
   `assertedOutcome: 'not-delivered'` from a provider source,
   customer confirmation cannot support requeue — and `checkedAt`
   within 15 minutes, not future, and after the delivery attempt);
   and confirmation by the authority's injected `providerVerifier`
   against the provider. No verifier configured ⇒ issuance refused;
   no authority configured on the worker ⇒ reconciliation
   unavailable, entry stays `unconfirmed`. Forged/tampered/
   expired/wrong-entry/wrong-outcome capabilities, stale/
   wrong-entry/weak proof, unauthorised actors and supplied
   actor/proof mismatches are refused with state unchanged; actor
   and proof recorded come from verified capability claims only.
   Tested: exact round-6 probe shape refused; verifier
   false/throw/absent refused; definite-proof requeue on a
   non-deduping transport delivers exactly once with the same
   idempotency key; when the original actually landed (provider
   records contain the key) the verifier refuses issuance, so no
   second attempt and no duplicate effect. **Still internal-only,
   NOT release clearance:** no live provider verifier or live
   delivery has been verified; a provider contradicting its own
   definite non-delivery proof on a non-deduping transport could
   still duplicate an effect, so definite proof plus provider-side
   idempotency must both be proven live before release.

Files changed: `backend/src/domain/apex-service.js` (transition/
decision replay binding, gateCheck travelDetail),
`backend/src/domain/booking-gates.js` (neighbouring-slot travel
feasibility), `backend/src/integrations/outbox-worker.js`
(`ReconciliationAuthority`, capability-verified reconcile),
`backend/src/index.js` (exports), `core/src/holds.js` (history
transitionId), `frontend/api-client.js` (duplicate hold ack
history/binding/effect validation),
`backend/test/matrix-pr3-round6-regressions.test.js` (new, +11
tests), `core/test/matrix-pr3-round6-regressions.test.js` (new, +2
tests), `backend/README.md`, `frontend/README.md`,
`docs/DISPATCH-INTEGRATIONS-CONTRACTS.md`, `CHECKPOINT.md`, this
file. Existing tests updated only where they encoded the old
unsafe reconciliation behaviour (round-4/5 reconcile calls now use
capability issuance with a mocked provider verifier); none weakened
or deleted.

Test evidence (Builder run, mocked/synthetic, no network/key/spend):

- Core: `npm test` — 87/87 pass (was 85; +2 round-6).
- Backend: `npm test` — 172/172 pass (was 161; +11 round-6).

Honest limitations / still unverified: CI unverified; integration
unverified (mocked providers/fetch/transport only, no live
Google/Make/ServiceM8/Xero, no live delivery); launch NOT READY,
no release clearance. Reconciliation has no live provider verifier
wired and no HTTP route — internal-only until authenticated
role/capability issuance is connected to a real provider status
check and live definite-non-delivery evidence is proven. Travel
separation uses the recorded fresh travel duration as route
evidence; per-neighbour re-routing (route from the actual previous
site) is not implemented. Single-flight remains in-process only
(round-5 limitation unchanged).

Requested Matrix action: re-verify the three round-6 findings
against the new PR3 head, including the contradictory-replay,
adjacent-slot and forged-reconciliation probes. No
live/Google/integration verification is claimed or requested; CI is
unverified; launch remains NOT READY; no release clearance is
claimed.

## Round 7 — FAILED verdict at head f4f5f07, comment 8266434997 (Builder remediation, local)

1. **APEX-019/020/026 feasible operative assignment.**
   `backend/src/domain/booking-gates.js` no longer counts too-close
   neighbours per side separately. The candidate slot is expanded by
   the required travel gap (recorded fresh travel duration + buffer)
   on BOTH sides; every existing booking intersecting that expanded
   window blocks its operative (overlapping, too-close-before or
   too-close-after), and the maximum CONCURRENT blocker count inside
   the window must leave at least one operative free for the whole
   slot and both travel legs. Sequential blockers that never overlap
   each other can share an operative, so they are not double-counted.
   Exact-boundary gaps (== travel + buffer) do not block, on either
   side, even beside an overlapping job. Pure overlap saturation
   remains the capacity/slot-conflict guard's specific block
   (`HOLD_SLOT_CONFLICT`); the travel gate fails on assignment when
   travel blockers are what make it infeasible (the Matrix mixed
   case). `travelDetail` now records `blockingBookings` (times +
   relation), `maxConcurrentBlockers`, `maxConcurrentOverlapping`,
   `assignmentFeasible` and `travelAssignmentFeasible`. No feasible
   assignment ⇒ hold, nothing sent, transitionId unconsumed.
   Regression tests replicate the exact Matrix fixture (2 operatives,
   existing 09:00–09:55 and 09:30–11:30, candidate 10:00–11:00,
   required gap 25 min) at gate level in both interval orders and at
   service confirm level (blocked, outbox unchanged), plus after-side
   mixed blockers, both-sides sequential blockers passing, sequential
   short blockers sharing an operative, crowded reordered schedules,
   exact-boundary both sides, and a third operative making the
   fixture feasible. Still honest limitation: separation evidence is
   the recorded fresh route duration for this job; per-neighbour
   re-routing from the actual previous/next site
   (origin/destination-specific legs) is not implemented, and real
   Maps/ETA/attribution integration remains unverified.
2. **APEX-018 post-attempt provider proof only.**
   `backend/src/integrations/outbox-worker.js` removes the
   five-minute clock-skew allowance across the delivery-attempt
   boundary: proof `checkedAt` earlier than the entry's
   `lastAttemptAt` by any amount is refused
   (`RECONCILIATION_PROOF_STALE`), including the Matrix probe checked
   four minutes before the attempt and a one-millisecond-before case.
   Missing `checkedAt` remains refused, and an entry with no recorded
   attempt timestamp cannot have proof bound to it and fails closed
   (`RECONCILIATION_PROOF_INVALID`). Capabilities are now also bound
   to `lastAttemptAt` in their signed claims and verified against the
   stored entry at use time, so a capability cannot be replayed
   against a different attempt. Freshness (15-minute max age) and
   future-timestamp checks unchanged. Still internal-only, NOT
   release clearance: no real provider verifier, authenticated
   issuance path or live delivery verified.

Files changed: `backend/src/domain/booking-gates.js`,
`backend/src/integrations/outbox-worker.js`,
`backend/test/matrix-pr3-round7-regressions.test.js` (new, +5
tests), `backend/test/matrix-pr3-round6-regressions.test.js` (one
fixture snapshot now carries the attempt timestamp proof binds to),
this file. No test weakened or deleted.

Test evidence (Builder run, mocked/synthetic, no network/key/spend):

- Core: `node --test "test/*.test.js"` — 87/87 pass.
- Backend: `node --test "test/*.test.js"` — 177/177 pass (was 172;
  +5 round-7).

Honest limitations / still unverified: CI unverified; cross-process
dispatch/persistence, authoritative app/server wiring, real
Maps/ETA/attribution, integrations, redesigned web/app bundle and
device/accessibility parity unverified; APEX-045/047 remain BLOCKED
for release; launch NOT READY, no release clearance claimed.

Requested Matrix action: retest the two round-7 findings on the new
PR3 head, including the mixed overlap+travel fixture, reordered
multi-operative schedules, both-sides exact boundaries, and
before/after/stale provider-proof timestamps. No merge, production
write, deployment or spend.

## Round 8 — FAILED verdict at head 0bc7db5, comment 8266633866 (Builder remediation, local)

**APEX-019/020/026 assignment enforces the gap between existing
jobs.** The round-7 sweep assumed any non-overlapping existing
bookings could share an operative. The Matrix fixture disproved
it: existing 09:30–09:40 and 09:45–09:55 (5-minute gap; travel
10 + buffer 15 = 25 required) already need both operatives, and
neither can reach the 10:00–11:00 candidate, yet it confirmed
with assignment/travel gates true (a failure reason was attached
to a passing gate). `backend/src/domain/booking-gates.js` now
solves assignment over existing bookings AND the candidate: a job
occupies its operative until end + required gap, so two jobs can
share an operative exactly when their expanded intervals
[start, end + required gap) do not overlap. The gate takes the
connected component of expanded intervals containing the
candidate (an infeasible cluster elsewhere does not block it) and
requires its maximum concurrency (`travelDetail.operativesRequired`)
to fit the operative count; `assignmentComponentBookings` records
the component with relations. Exact-boundary gaps share, on both
sides and between existing jobs. Pure overlap saturation remains
the slot-conflict guard's specific block. Gate and reasons now
agree: an infeasible assignment always fails `travelFeasible`
with a "No operative can cover…" reason naming the operative
count required, and a feasible assignment carries no travel
reason. No feasible assignment ⇒ hold, nothing sent, transitionId
unconsumed. Still honest limitation: separation evidence is the
recorded fresh route duration for this job; per-neighbour
re-routing from the actual previous/next site is not implemented,
and real Maps/ETA/attribution integration remains unverified.

Files changed: `backend/src/domain/booking-gates.js`,
`backend/test/matrix-pr3-round8-regressions.test.js` (new, +4
tests), `backend/test/matrix-pr3-round7-regressions.test.js`
(sequential fixture now asserts the corrected infeasible result;
exact-boundary concurrency expectation updated), this file. No
test weakened or deleted.

Test evidence (Builder run, mocked/synthetic, no network/key/spend):

- Core: `node --test "test/*.test.js"` — 87/87 pass.
- Backend: `node --test "test/*.test.js"` — 181/181 pass (was
  177; +4 round-8). Round-8 tests replicate the exact Matrix
  fixture at gate level in both interval orders and at service
  confirm level (held, outbox unchanged, same transitionId
  confirms after adding a third operative), the after-side mirror,
  exact boundaries between existing jobs and through to the
  candidate, a genuinely feasible sequential case, and an
  unrelated infeasible cluster not blocking the candidate.

Honest limitations / still unverified: CI unverified; cross-process
dispatch/persistence, authoritative app/server wiring, real
Maps/ETA/attribution, integrations, redesigned web/app bundle and
device/accessibility parity unverified; APEX-045/047 remain BLOCKED
for release; launch NOT READY, no release clearance claimed.

Requested Matrix action: retest the remaining round-8 booking
fixture on the new PR3 head, including order permutations, exact
boundaries and a genuinely feasible sequential case. No merge,
production write, deployment or spend.

## Round 9 — integrated private preview bundle + CI workflow local (1 Jan 2027)

Matrix round-8 verdict: VERIFIED local remediation, PARTIAL product,
NOT release clearance; next priority was integrating verified slices
into an authoritative private preview with recoverable web/app bundle
and CI, full fixture workflows, separately gated real provider routes.

Done locally (no merge/deploy/publish/spend/live activation):
- `preview/` bundle: redesigned website+app pages (`preview/public/`,
  from apex-preview-2026-12-31) + frontend api-client copy, served by
  `preview/server.mjs` (loopback only, refuses production) with the
  real backend under `/api/` via createApexApplication: auth, memory
  persistence, dispatch with labelled fixture ETA provider, quotes,
  holds, outbox. Register open in preview only.
- Full fixture workflow test
  (`preview/test/fixture-workflow.test.mjs`): pages 200 + traversal
  refused; register → settings → dispatch (fixture ETA labelled,
  Pending Review, customerSend false) → duplicate intake reconciles
  → approve with reviewedVersion → replay duplicate → exactly one
  queued customer-quote-approved outbox entry, pending, nothing sent.
- Page/pricing checks: `preview/test-preview.cjs` 138/138.
- CI workflow local: `.github/workflows/apex-ci.yml` + CI-README.md.
  Honest limit: nested under matrix-review/ in this PR, so GitHub
  will not run it until founder-approved move to repo root; CI
  remains UNVERIFIED, no Actions result claimed.
- Test evidence: core 87/87, backend 181/181, preview 138 + 2/2.

Still unverified/blocked: page-by-page live-data rendering (pages
still fixture-rendered; API wiring proven by workflow test), real
per-leg Maps/ETA/attribution (key exists, billing linked 31 Dec, not
used here), customer/calendar/Make/ServiceM8/Xero live legs, native
(Codex), device/accessibility parity, APEX-045/047 release blockers.
Launch NOT READY, no release clearance claimed.

Requested Matrix action: retest integrated bundle + fixture workflow
on new PR3 head. No merge, production write, deployment or spend.

## Round 10 — page-by-page API binding + browser workflow + root CI (1 Jan 2027)

Matrix round-9 verdict: VERIFIED local preview/API slice, PARTIAL
product, NOT release clearance (comment 8285634946 at head 179c0fa).
Next retest requested: final page-by-page API binding (auth, dispatch,
quotes, holds, route, settings), actual browser workflow with fixture
data and outbox checks, handover hashes reconciled against exact
committed source, CI/device evidence. Real Maps and production
integrations remain separate gated tests. No merge/deploy/publish.

Done on this PR3 branch (Builder; no clearance claimed):
- Auth: every app page boots via GET /api/me (HttpOnly cookie session,
  CSRF token memory-only in the bundled api-client). Signed-out pages
  show a sign-in + clearly-labelled fixture-register panel (register
  open in preview server only; production handler refuses it).
  Passwords are password-field only, sent once, cleared, never stored
  or logged. api-client gained register() + listOutbox(); the bundled
  copy is byte-identical to frontend/api-client.js (tested).
- Dispatch: POST /api/dispatch via api-client, one intakeKey per
  attempt reused on retry, rate-card prefill, blank rate = no price,
  fixture ETA labelled, Pending Review / provisional-hold result.
- Quotes: GET /api/quotes + /api/quotes/:id, line revision via
  PUT lines, decisions via POST decision; approve disabled while price
  incomplete and carries reviewedVersion = version on screen; backend
  also blocks incomplete approval (409, decisionId unconsumed).
- Holds: GET /api/holds + POST decision (confirm/alternative/cancel),
  gate blocks surface honestly, transitionId reused on retry.
- Route: built from GET /api/quotes + /api/holds ordered by
  appointment; fixture ETA labelled where recorded, otherwise no time
  shown; launch-essential live-Maps gap named, no fake map.
- Settings: GET/PUT /api/settings + /api/rate-card, plan from
  GET /api/payments/plan (Levy & Loom £495 + £79/month).
- live.html: register -> settings -> dispatch -> Pending Review ->
  approve reviewed version -> outbox check, in browser (?autorun=1).
- No browser-storage fixture state remains in any app page or asset
  (static tests assert this); apex.js is website-logo only.
- CI: repo-root /.github/workflows/apex-ci.yml on this PR3 branch
  only (contents: read, no secrets/deploy, push trigger scoped to
  this branch, PR trigger scoped to the PR3 base branch), running
  core + backend + preview tests and the browser workflow under
  matrix-review/apex-build-2026-12-31/. Not on main; no merge.
- Handover: HANDOVER-MANIFEST-ROUND10.md carries SHA256 hashes of the
  canonical source at the committed head named in the PR comment.
  Handover v3 (branch codex-handover-20270101 @53b50505, Drive zip in
  folder 1KJDb2Iim_HwLCI6Qk0nPjTjPTUPyLxmO) predates this slice and
  needs a v4; Codex consumption is not claimed, PR4 untouched.

Test evidence (Builder run, fixture/mocked, no key/spend/live):
- Core 87/87. Backend 182/182 (+1 register/listOutbox client test).
- Preview page checks 149/149; preview node tests 16/16 (fixture
  workflow 5: pages, register->approve->one pending send, cookie+CSRF,
  incomplete-price block then fix+approve, holds alternative/cancel;
  page/API binding 11).
- Browser workflow 10/10 in real headless Chromium
  (preview/test/browser-workflow.mjs, CDP): fixture register + settings
  save, dispatch Pending Review with fixture ETA, quotes approve
  blocked then priced + approved with exactly one pending outbox send,
  no web-storage state, outside-area provisional hold, alternative,
  cancel, route from backend, live autorun WORKFLOW OK.

Honest gaps: CI run evidence is whatever GitHub reports for the new
head (see PR comment; a SKIP line in the browser step would mean
browser unverified in CI). Real-device/accessibility parity, native
(Codex PR4), real Maps provider, Make/ServiceM8/Xero activation,
production/publish/spend remain gated. Launch NOT READY.

Requested Matrix action: round-10 retest of page-by-page API binding,
browser workflow + outbox checks, CI evidence and handover manifest
against the exact new head in the PR comment. No merge, production
write, deployment or spend.

## Round 11 — quotes approval guard for unsaved edits (1 Jan 2027)

Matrix round-10 verdict: FAILED (high), comment 8291240553 at head
3a9942e4c6fd0d222a7da8a8ed8e5b0f44fb7861. Defect: in
`preview/public/app/quotes.html`, clearing/editing a saved qty/rate
input without saving left Approve enabled, and `decide('approve')`
approved the previously saved version (one pending outbox send),
ignoring the visible edits. Builder remediation only; no clearance
claimed. Launch NOT READY.

Fix (quotes.html):
- `readLineEdits()` compares every visible qty/rate input with the
  saved lines on screen on each `input`/`change` event; any difference
  (including clearing a saved rate) flags the input (`data-unsaved`,
  red outline, `aria-invalid` where invalid) and shows an explicit
  unsaved-changes notice naming the saved version/total that does NOT
  include the edits.
- One guard (`updateEditGuard()`) blocks Approve, Needs-a-change and
  Reject while edits are dirty or invalid, while a save is in flight,
  or while a decision is in flight/already submitted for that rendered
  version. The guard is enforced in the decision handler itself
  (re-reads visible inputs at tap time), not only via disabled
  buttons, so a forced/stale click queues no send and consumes no
  decisionId.
- Explicit choices only: "Save line changes to backend" (disabled
  unless dirty and valid) or "Discard edits" (restores the saved
  qty/rate inputs). Opening another quote is also blocked while edits
  are unsaved. After a save, the freshly returned quote is rendered
  and the decision note/toast show the new version and total before
  approval is re-enabled; approval still carries
  `reviewedVersion` = that displayed saved version.
- Incomplete-price approval remains blocked in page and backend;
  £0 only when typed; no price invented.

UI regressions (actual page JS/DOM in headless Chromium,
`preview/test/browser-workflow.mjs`, asserting outbox counts via the
real /api): clear a saved rate -> approve disabled + unsaved note +
forced handler click blocked + zero queued sends; discard restores
saved £14.00 rate; edit qty -> approve/change/reject all blocked,
zero sends; edit rate -> save with a concurrent approve attempt in
the same tick blocked while save in flight, zero sends, fresh
version/total displayed after save; edit/save/approve with double-tap
-> exactly one pending customer-quote-approved outbox entry, nothing
sent. Page-binding node test also pins the guard wiring.

Test evidence (Builder run, fixture/mocked, no key/spend/live):
core 87/87, backend 182/182, preview page checks 149/149, preview
node tests 17/17 (+1 guard wiring), browser workflow 14/14 in real
headless Chromium (was 10/10; +4 guard passes).

Honest gaps / unverified: route page is a labelled schematic, not
live routing or a verified selected-day operational route; CI
unverified (nested workflow only; root workflow push previously 403
workflows permission, not retried, no Actions run claimed);
real-device/responsive/accessibility parity, native packaging of
this bundle (Codex PR4 untouched), live Maps/voice, Make/ServiceM8/
Xero activation (9046239 OFF), durable production auth/state,
authoritative deployment wiring, real integration delivery.
Handover manifest regenerated as HANDOVER-MANIFEST-ROUND11.md;
handover v4 package still to be delivered to Codex (Drive + branch)
and consumption not claimed. Launch NOT READY, no release clearance.

Requested Matrix action: retest round-11 approval guard at the exact
new PR3 head in the PR comment, including replaying the round-10
clear-rate probe. No merge, deployment, publishing or spend.

## Round 12 — quotes detail-reload navigation guard (1 Jan 2027)

Matrix round-11 verdict: PARTIAL, comment 8292982523 at head
18e753c5482c138368b4b597bd3c2ba86390f661. Direct dirty-approval defect
VERIFIED fixed; navigation criterion FAILED: the quotes filter handler
unconditionally called loadQueue() and clicking the currently selected
card while dirty replaced the detail, silently discarding unsaved line
edits and re-enabling approval of the old saved version. Builder
remediation only; no clearance claimed. Launch NOT READY.

Fix (preview/public/app/quotes.html):
- One central guard: detailReloadBlock()/guardDetailReload() fresh-read
  the visible qty/rate inputs against the saved lines on screen (never
  the cached editState a reload could reset) and block while edits are
  dirty or invalid, or while a save or decision is in flight. Blocked
  attempts show an explicit message; nothing changes, nothing is sent.
  Only explicit Save line changes or Discard edits clears the block.
- Every detail-reload path goes through it: filter clicks (guarded
  before filter/aria-pressed state changes), same-card and other-card
  clicks, loadQueue()/loadDetail() entry, renderDetail() as a backstop,
  page-leaving links, sign-out, and beforeunload.
- Async safety: loadQueue/loadDetail re-check the guard after the
  response arrives, so a late response cannot replace a draft started
  while the request was in flight; a sequence counter drops stale
  loads superseded by a newer one. Internal post-save/post-decision
  refreshes bypass only their own in-flight flag, never dirty/invalid
  edits; decisionInFlight now stays set through the post-decision
  refresh so no reload/navigation can interleave.
- Post-save fresh version/total display and reviewedVersion approval
  binding from round 11 are preserved.

Regressions (actual page JS/DOM in headless Chromium,
preview/test/browser-workflow.mjs, outbox asserted via real /api):
filter click while dirty (rate £99) blocked, edit survives, filter
unchanged, approve disabled, zero queued sends; same-card click while
dirty blocked, edit survives; filter click while invalid (blank qty)
blocked, edits survive until explicit Discard restores saved £14.00;
late async refresh (clean filter reload, edit £77 in the same tick)
cannot replace the active draft; filter/card clicks attempted during
save-in-flight and decision-in-flight are blocked in the existing
concurrent-approve and double-tap approve passes, ending in exactly
one pending customer-quote-approved outbox entry, nothing sent.
Node page-binding test pins the guard wiring for every path.

Test evidence (Builder run, fixture/mocked, no key/spend/live):
core 87/87, backend 182/182, preview page checks 149/149, preview
node tests 18/18 (+1 round-12 guard wiring), browser workflow 18/18
in real headless Chromium (was 14/14; +4 navigation passes).

Honest gaps / unverified: CI unverified (nested workflow only, no
Actions run claimed); real-device/responsive/accessibility parity,
native packaging of this bundle (Codex PR4 untouched), live Maps/voice,
Make/ServiceM8/Xero activation (9046239 OFF), durable production
auth/state, authoritative deployment wiring, real integration delivery,
downstream handover consumption. Handover manifest regenerated as
HANDOVER-MANIFEST-ROUND12.md; handover v5 incremental package for Codex
(Drive + PR4 notification) accompanies this round. Launch NOT READY,
no release clearance.

Requested Matrix action: retest round-12 navigation guard at the exact
new PR3 head in the PR comment, replaying the round-11 filter and
same-card probes. No merge, deployment, publishing or spend.

## Round 13 — APEX-048 offline/error states (2 Jan 2027)

Matrix round-12 verdict: comment 8293261917 at head
300693abc7eb86e9cb5c5451f47d1af3b7f78fb7, VERIFIED round-11
navigation fix, PARTIAL product evidence, NOT release clearance.
Next priority was SHA-bound browser/CI evidence + independently
validating integrated release-critical flows in authorised isolated
environments. CI root workflow push was attempted and approval
granted, but GitHub returned 403 "Resource not accessible by
integration" creating the tree — the GitHub App lacks workflows
permission, so CI remains UNVERIFIED and the root workflow push was
not retried. This round instead closes a found gap: no offline
handling existed anywhere in preview/public/. Builder remediation
only; no clearance claimed. Launch NOT READY.

Fix (shared, all app pages dispatch/quotes/holds/route/settings/live
via preview/public/assets/app-api.js + style.css):
- Visible offline banner (#offlineBanner, role=status,
  aria-live=polite, styled .offline-banner) installed at every app
  page boot, shown when navigator.onLine is false or the offline
  event fires, hidden on the online event with a back-online toast.
  Plain English: "You're offline. Nothing you press will be sent
  until you're back online — your typing stays on this page."
- Every API-mutating method (register, login, acceptInvite, logout,
  saveSettings, saveRateCard, createQuote, reviseQuoteLines,
  reviseQuoteAppointment, decideQuote, submitDispatch, createHold,
  decideHold) is wrapped in app-api: while offline it refuses
  locally before any request, throwing ApexApiError code OFFLINE,
  outcomeUnknown false (request never sent), message "You're
  offline, so nothing was sent or changed. What you typed is still
  on this page — reconnect, then press again." Idempotency keys are
  untouched, so the online retry is the same attempt. Sign-in/
  register check offline before clearing the password field, and
  offline sign-out says so instead of reloading. Online behaviour
  unchanged; reads still fail through the api-client's plain-English
  connection error.

Regressions (preview/test/browser-workflow.mjs, real headless
Chromium, CDP Network.emulateNetworkConditions offline):
offline banner appears with role=status/aria-live=polite; dispatch
submit while offline shows the plain-English nothing-sent error,
typed input preserved, banner stays; back online banner clears,
backend Pending Review quotes + outbox counts unchanged by the
offline attempt (asserted via /api before/after), and the same
preserved submit then lands Pending Review. Node page-binding test
pins the banner/guard wiring.

Test evidence (Builder run, fixture/mocked, no key/spend/live):
core 87/87, backend 182/182, preview page checks 149/149, preview
node tests 19/19 (+1 offline wiring), browser workflow 21/21 in
real headless Chromium (was 18/18; +3 offline passes, existing 18
still pass).

Honest gaps / unverified: CI unverified (GitHub App lacks workflows
permission, 403 on root workflow tree creation, not retried, no
Actions run claimed; the staged root workflow's browser step still
expects "18 passed" and must be updated to 21 before use);
real-device/responsive/accessibility parity beyond this slice,
native packaging of this bundle (Codex PR4 untouched), live
Maps/voice, Make/ServiceM8/Xero activation (9046239 OFF), durable
production auth/state, authoritative deployment wiring, real
integration delivery. Handover manifest regenerated as
HANDOVER-MANIFEST-ROUND13.md. Launch NOT READY, no release
clearance.

Requested Matrix action: retest round-13 offline states at the
exact new PR3 head in the PR comment, including an offline submit
probe (nothing sent/queued, input preserved). No merge,
deployment, publishing or spend.

## Round 14 — Settings cross-request partial-write feedback (2 Jan 2027)

Matrix round-13 verdict: comment 8304484896 (2 Jan 2027 10:11 UTC) at
head 09704848221087d43eb792e125a9dd201458e12c, PARTIAL: offline-entry
guard VERIFIED, cross-request Settings error-state FAILED, NOT release
clearance. Defect: settings submit does PUT /settings then
PUT /rate-card; connectivity dropping after the first PUT commits
(capacity 4->6) before the rate-card PUT showed "nothing was sent or
changed" — false partial-write feedback. PR4 comment 8304546971
independently confirmed the probe and that a stale earlier success
note (GBP55 saved) remained visible during the partial failure.
Builder remediation only; no clearance claimed. Launch NOT READY.

Fix (preview/public/app/settings.html only; app-api.js unchanged):
- Tracks settingsSaved / rateSaved per sub-operation.
- Failure after settings committed: explicit partial message —
  "Partly saved: your area, hours and capacity were saved, but your
  rate card was NOT saved." plus the offline-before-rate-sent detail
  (never embedding the offline guard's blanket nothing-sent text),
  typing preserved, reconnect + press Save again, retry safe
  (idempotent PUTs, no duplicate).
- Rate-card outcome unknown (in-flight/network error,
  outcomeUnknown): says whether the rate card saved is unknown, do
  not assume either way, retry safe or reload to check.
- First PUT outcome unknown: "Outcome unknown ... may already have
  been saved — do not assume nothing changed. Your rate card was not
  sent yet." Never a blanket nothing-changed claim for an
  acknowledged or in-flight request; the old fallback claiming
  nothing was changed is removed.
- Offline at entry keeps the accurate round-13 nothing-sent message
  (guard refuses before any request).
- Stale success note cleared at submit start, so an earlier "Saved"
  can never sit next to a later failure. Inputs preserved in every
  failure path.

Regression (preview/test/browser-workflow.mjs, real headless
Chromium, loopback fixture): genuine stale GBP55 success note created,
capacity 4->6 and rate 55->60 typed, CDP Fetch pauses the /settings
PUT response, network emulation drops offline, response released so
the first write commits and the rate-card write is refused offline.
Asserted: partly-saved message (settings saved, rate card NOT saved),
no "nothing was sent or changed", stale success note gone, inputs
preserved; back online persisted state capacity 6 / rate 5500 pence
matches the message; retry without retyping persists rate 6000, no
duplicate. Node page-binding test pins the per-write tracking and
messages.

Test evidence (Builder run, fixture/mocked, no key/spend/live):
core 87/87, backend 182/182, preview page checks 149/149, preview
node tests 20/20 (+1 partial-write wiring), browser workflow 23/23
in real headless Chromium (was 21/21; +2 partial-write passes,
existing 21 still pass).

Honest gaps / unverified: CI unverified (GitHub App lacks workflows
permission, 403 on root workflow tree creation, not retried, no
Actions run claimed; staged root workflow at
~/workspace/apex-ci-root-staging/ updated to expect "23 passed, 0
failed"); real-device/screen-reader parity, native packaging of this
bundle (Codex PR4 untouched, comment only), live Maps/voice,
Make/ServiceM8/Xero activation (9046239 OFF), durable production
auth/state, authoritative deployment wiring, real integration
delivery. Handover manifest regenerated as
HANDOVER-MANIFEST-ROUND14.md; handover v6 incremental package for
Codex accompanies this round. Launch NOT READY, no release clearance.

Requested Matrix action: retest round-14 Settings partial-write
feedback at the exact new PR3 head in the PR comment, replaying the
connectivity-loss-between-writes probe (capacity/rate persisted state
vs message, stale success note). No merge, deployment, publishing or
spend.

## Round 15 — Toast covering Save / unintended activation (2 Jan 2027)

Matrix round-14 verdict: comment 8304741783 at head
91810857bdcfd1e6deab0a147b6b6651a60e7a46, VERIFIED Settings
partial-write fixed, PARTIAL overall, NOT release clearance. Defect
source: PR4 comment 8305299037 (Codex, 2 Jan 2027 11:01 UTC) — at
bottom scroll after saving Settings, the six-second success toast
covered the Save centre in hit testing at 320x568, 375x812, 430x932
and 844x390; sides reachable, centres hit Save only after expiry;
touchstart landed on the toast but click on Save, so activation
through the notification was ambiguous on devices. Builder
remediation only; no clearance claimed. Launch NOT READY. PR3 head
91810857 re-verified before editing; Codex native PR4 untouched.

Fix (preview/public/assets/style.css only): `.toast` is now
`pointer-events:none`. The toast stays visible/readable and remains
a polite status live region (role=status, aria-live=polite, already
set in app-api.js toast(), unchanged), but it can never block or
ambiguously activate a control beneath it — taps pass straight
through to the control the user sees targeted. Design otherwise
unchanged; visual overlap for up to six seconds remains possible,
functional blocking does not.

Regression (preview/test/browser-workflow.mjs, real headless
Chromium, loopback fixture): 375x812 touch emulation, Settings saved,
bottom scroll exactly as in the PR4 probe, success toast asserted
visibly covering the Save centre (geometry checked, so the hit test
proves something). Asserted: computed pointer-events none,
role=status/aria-live=polite intact, document.elementFromPoint at
the covered Save centre resolves to saveBtn; a real CDP touch tap at
that centre activates Save exactly once and the toast receives no
click (no unintended/double activation). Node page-binding test pins
the CSS pointer-transparency, the live-region wiring and the browser
regression strings.

Test evidence (Builder run, fixture/mocked, no key/spend/live):
core 87/87, backend 182/182, preview page checks 149/149, preview
node tests 21/21 (+1 toast wiring), browser workflow 25/25 in real
headless Chromium (was 23/23; +2 toast hit-test/tap passes, existing
23 still pass).

Honest gaps / unverified: CI unverified (GitHub App lacks workflows
permission, 403 on root workflow tree creation, not retried, no
Actions run claimed; staged root workflow at
~/workspace/apex-ci-root-staging/ updated to expect "25 passed, 0
failed"); real-device/native toast behaviour (Codex PR4 untouched,
comment only — device retest still needed), screen-reader parity,
live Maps/voice, Make/ServiceM8/Xero activation (9046239 OFF),
durable production auth/state, authoritative deployment wiring, real
integration delivery. Handover manifest regenerated as
HANDOVER-MANIFEST-ROUND15.md; handover v7 incremental package for
Codex accompanies this round (v6 zip 1LxnKClrDPqFPc0xxEL5kkc-Ev4cE_c-7
was in Drive but no PR4 notify was found, so v7 supersedes it).
Launch NOT READY, no release clearance.

Requested Matrix action: retest round-15 toast hit-testing at the
exact new PR3 head in the PR comment, replaying the PR4
bottom-scroll Save-centre probe across viewports. No merge,
deployment, publishing or spend.

## Round 16 — Notification occlusion / unintended activation (2 Jan 2027)

Matrix round-15 verdict: comment 8308536886 at head
f6dabb9642ae9c8012d12df560181921d6e31312, PARTIAL — pointer-
transparent toast wiring VERIFIED, non-obscured/unambiguous touch
activation UNVERIFIED, NOT release clearance. Builder remediation
only; no clearance claimed. Launch NOT READY. PR3 head f6dabb96
re-verified before editing; Codex native PR4 untouched.

Fix (preview/public/assets/app-api.js + style.css): the status
notification is no longer a fixed overlay at all. `installToastRegion()`
installs a reserved in-flow `.toast-region` (min-height 58px) as the
first child of `<main>` at boot (`bootAppPage`), so the polite live
region (role=status, aria-live=polite) exists in the DOM before any
message is set; `toast()` reuses/ensures the same region. `.toast` is
static, pointer-events none, and occupies its own space — it cannot
visually cover an actionable control, and a tap on the notification
cannot reach a control beneath it because there is nothing beneath
it. Settings keeps its inline savedNote beside Save as well.

Regression (preview/test/browser-workflow.mjs, real headless
Chromium, loopback fixture, fetch-counted PUTs): all four PR4
viewports (320x568, 375x812, 430x932, 844x390), touch emulation.
Per viewport: save, toast visible, bottom scroll — Save fully in
viewport, elementFromPoint at Save centre resolves to saveBtn,
toast/region computed position static, document-coordinate rects of
toast and Save do not overlap; real CDP touch tap on the visible
notification centre (hit test asserts no control there) causes zero
mutation PUTs; deliberate Save tap causes exactly one save sequence
(PUT /api/settings then /api/rate-card). Keyboard at 375x812: focus
stays on Save while toast shows, Tab moves to the app-bar Dispatch
link, notification has no tabindex. Node page-binding test pins the
reserved-region wiring and forbids positioned-overlay toast CSS.

Test evidence (Builder run, fixture/mocked, no key/spend/live):
core 87/87, backend 182/182, preview page checks 149/149, preview
node tests 21/21, browser workflow 26/26 in real headless Chromium
(was 25/25; round-15 toast passes replaced by 3 round-16 passes,
existing 23 still pass).

Honest gaps / unverified: CI unverified (GitHub App lacks workflows
permission, 403, not retried, no Actions run claimed; staged root
workflow at ~/workspace/apex-ci-root-staging/ updated to expect
"26 passed, 0 failed"); real-device/native WebView and screen-reader
parity (Codex PR4 untouched, comment only — device retest still
needed), live Maps/voice, Make/ServiceM8/Xero activation (9046239
OFF), durable production auth/state, authoritative deployment
wiring, real integration delivery. Handover manifest regenerated as
HANDOVER-MANIFEST-ROUND16.md; handover v8 incremental package for
Codex accompanies this round. Launch NOT READY, no release clearance.

Requested Matrix action: retest round-16 notification region at the
exact new PR3 head in the PR comment, replaying the four-viewport
bottom-scroll probe (Save visible/hit-testable during notification,
notification tap zero mutations, deliberate Save one sequence,
keyboard focus). No merge, deployment, publishing or spend.
