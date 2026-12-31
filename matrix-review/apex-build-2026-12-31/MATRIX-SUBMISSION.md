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
