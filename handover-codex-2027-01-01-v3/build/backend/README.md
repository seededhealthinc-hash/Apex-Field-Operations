# Apex backend — routing/ETA, feature flags, auth + secure persistence

Standalone Node ≥ 20, zero dependencies. Local only: no spend, no live keys,
no production wiring, and **no real Google API calls** — every test runs
against a mock `fetch` or the fixture provider.

## Auth + secure persistence slice (APEX-014/016, 31 Dec 2026)

Design: `../docs/AUTH-SECURE-PERSISTENCE-DESIGN.md`; wiring plan:
`../docs/SERVER-FRONTEND-WIRING-PLAN.md`; redesign/native prep:
`../docs/REDESIGN-NATIVE-PREP.md`. Frontend client: `../frontend/api-client.js`.

| File | Purpose |
|---|---|
| `src/auth/passwords.js` | scrypt hashing/verification, password policy, stored-parameter bounds. |
| `src/auth/rate-limit.js` | Bounded fixed-window limiter, hashed keys. |
| `src/persistence/secure-store.js` | Serialised transactions over one versioned state; memory (dev/test only) or AES-256-GCM encrypted file (atomic, 0600); factory fails closed in production. |
| `src/domain/apex-service.js` | Accounts/users/roles/invites/sessions, ownership-scoped settings/rate-card/quotes/holds, persisted idempotent decisions (APEX-016) + outbox + audit. |
| `src/server/http-app.js` | Framework-free HTTP handler (cookie+CSRF web auth, Bearer native auth, CORS allowlist, security headers) + loopback-only `node:http` adapter. Public registration closed by default, refused in production. |

Key guarantees, all tested: cross-account access is 404; client-supplied
account/status/total/webhook fields are rejected; only Approve enqueues
a customer send (change/reject send nothing); concurrent/replayed
approvals enqueue exactly one outbox entry, honestly `pending` (nothing
here sends); blocked approvals persist nothing and do not consume the
decisionId; raw passwords/session tokens never persist; corrupt or
wrong-key state files fail closed and are never overwritten.

## What's here

| File | Purpose |
|---|---|
| `src/routing/google-maps-adapter.js` | Server-side Google Routes (traffic-aware ETA) + Geocoding adapter. Key only from `GOOGLE_MAPS_API_KEY` env; never hardcoded, returned, or logged (the module does no logging; errors never contain URLs/headers/upstream bodies). |
| `src/routing/mock-provider.js` | Fixture provider implementing the same interface. Deterministic, no network, no key. Brand-registered, frozen, non-writable markers; requires a stated non-production environment. |
| `src/routing/provider-brand.js` | Internal WeakSet brand registry for provider identity (not exported from the index). |
| `src/routing/eta-service.js` | Facade the backend calls: enforces the `routing_eta` flag server-side, validates, delegates to the injected provider. |
| `src/routing/validation.js` | Origin/destination validation: address string, `{address}`, `{placeId}`, `{lat,lng}` / `{latitude,longitude}`. Ambiguous, empty, out-of-range, or control-character inputs rejected before any provider call. |
| `src/routing/cache.js` | Bounded TTL cache (default 60s, 500 entries, LRU). Successes only; values cloned in/out. |
| `src/routing/errors.js` | Typed failure states (below). |
| `src/feature-flags.js` | Server-enforced feature flags (below). |
| `src/index.js` | Public exports. |
| `test/*.test.js` | `node:test` suites, mock fetch throughout. |

## Provider interface

```js
provider.getRouteEta({ origin, destination, departureTime? })
// -> {
//   provider: 'google-maps' | 'fixture',
//   origin, destination,              // normalised waypoints
//   distanceMeters, distanceKm,
//   durationSeconds,                  // traffic-aware
//   staticDurationSeconds,            // same route without current traffic (or null)
//   trafficDelaySeconds,              // duration - static (or null)
//   trafficAware: true,
//   routeGeometry,                    // { encodedPolyline, encoding } or null
//   departureTime, estimatedArrivalTime,   // ISO strings
//   attribution: { provider, displayText, required },
//   cached: boolean,
// }

provider.geocode(address)
// -> { provider, formattedAddress, location: {lat, lng}, placeId, attribution, cached }
```

Display `attribution.displayText` wherever a Google-derived ETA/distance is
shown (`required: true` for Google results; fixture data is labelled as such
and must never be shown to customers as live data).

## Failure states

All failures are `RoutingError` with a stable `code`:

| Code | Meaning |
|---|---|
| `NO_API_KEY` | `GOOGLE_MAPS_API_KEY` not set on the server. No request is attempted. |
| `AUTH_FAILED` | Provider rejected the server credentials (401/403 / `REQUEST_DENIED`). |
| `QUOTA_EXCEEDED` | 429 / `RESOURCE_EXHAUSTED` / `OVER_QUERY_LIMIT` / `OVER_DAILY_LIMIT`. |
| `NO_ROUTE` | Provider found no route between origin and destination. |
| `INVALID_ADDRESS` | Origin/destination invalid locally, unresolvable, provider 400 / `ZERO_RESULTS`, or geocode ambiguous (multiple results / `partial_match` — never first-picked; caller disambiguates). |
| `INVALID_REQUEST` | Malformed request (e.g. same origin/destination, past departure). |
| `TIMEOUT` | No response inside `timeoutMs` (default 5s, allowed 100ms–30s). |
| `NETWORK_ERROR` | Provider unreachable. |
| `UPSTREAM_ERROR` / `INVALID_RESPONSE` | Provider 5xx / unreadable body. |
| `FEATURE_DISABLED` | Feature flag off on the server. |

Upstream payloads are validated before use (Matrix PR3): geocode
coordinates must be finite and in range (lat ±90, lng ±180);
durations/distances must be finite and bounded
(`ROUTING_RESPONSE_LIMITS`: duration ≤ 7 days, distance ≤ Earth's
circumference) — a huge duration is a typed `INVALID_RESPONSE`, never a
raw `RangeError`. Route geometry is requested
(`routes.polyline.encodedPolyline`, overview quality) and returned as
`routeGeometry` validated, or `null` when the provider omits it
(fixture provider: always `null`, no invented line).

Timeout/retry are bounded: retries only for retryable failures (timeout,
network, 429, 5xx), capped exponential backoff, `maxRetries` default 2 and
hard-capped at 3. Non-retryable failures (no route, invalid address, auth)
fail immediately. Failures are never cached.

## Feature flags

- `routing_eta` is **P0**: on by default, and production config validation
  refuses to switch it off (`P0_FEATURE_DISABLED_IN_PRODUCTION`) — a flag
  cannot hide P0 in production. Switching it off is allowed in
  development/test only.
- P2 features (`multi_stop_route_optimisation`, `live_customer_tracking`,
  `predictive_eta_alerts`) are **Coming Soon**: disabled by default,
  server-enforced via `assertFeatureEnabled`, and registry validation
  guarantees a Coming Soon feature can never be classified P0
  (`COMING_SOON_CANNOT_BE_P0`) or default on.
- Flags resolve on the server only (config object or environment:
  `APEX_FEATURE_<NAME>=true|false`). Client-supplied flags are ignored, so a
  client can never enable a P2 feature for itself. Unknown features and
  non-boolean values fail closed. Env reading is own-key only: inherited
  `NODE_ENV`/`APEX_FEATURE_*` values are not configuration, and any own
  key resembling a flag variable that is not exactly canonical (typo,
  wrong case, extra suffix) throws `UNKNOWN_FEATURE`.
- Enabling a P2 feature in production takes two explicit server settings:
  the feature flag plus `APEX_ALLOW_P2_FEATURES_IN_PRODUCTION=true`
  (or `allowP2InProduction: true` in config).
- Environment handling fails closed: names are normalised (`Production`,
  `PROD`, `live`, staging variants all mean production), an unknown
  environment throws `INVALID_ENVIRONMENT`, an omitted environment derives
  from `NODE_ENV` and defaults to production-safe when that is unset too,
  and a production `NODE_ENV` cannot be overridden by passing
  `environment: 'development'`. Local/test use must state a non-production
  environment explicitly (or set `NODE_ENV=development|test`).
- The gate functions (`isFeatureEnabled` / `assertFeatureEnabled` /
  `validateResolvedFlags`) validate raw flag objects themselves: unknown
  keys, non-boolean values (e.g. the string `'false'`), P0-off in
  production, and P2-on in production without the opt-in all throw, even
  if the caller never went through `resolveFeatureFlags`.
- The fixture provider can never serve production: `createEtaService`
  throws `FIXTURE_PROVIDER_NOT_ALLOWED_IN_PRODUCTION` for a fixture
  provider in a production (or omitted/unknown) environment, and
  constructing `MockRoutingProvider` in a production-`NODE_ENV` process
  throws too.
- Provider identity is a WeakSet brand recorded by the constructors, not
  the public markers: markers are non-writable/non-configurable and
  provider instances are frozen, so relabelling a fixture as "google"
  throws and cannot un-brand it. In production `createEtaService`
  accepts only the branded Google Maps adapter — an unmarked plain or
  wrapper provider throws
  `UNVERIFIED_PROVIDER_NOT_ALLOWED_IN_PRODUCTION`, and production
  results must be labelled `provider: 'google-maps'`.
- Direct fixture use needs a stated non-production environment
  (`new MockRoutingProvider({ environment: 'development' })` or
  `NODE_ENV=development|test`); omitted resolves production-safe and
  construction throws. A production `NODE_ENV` cannot be overridden.
- A caller-supplied feature registry may extend the canonical registry
  but never reclassify or drop a canonical feature: reclassifying
  `routing_eta` (priority, default, Coming Soon) or passing an
  empty/partial registry throws `CANONICAL_FEATURE_RECLASSIFIED`.

## Run the tests

```bash
cd backend
npm test        # node --test  — no network, no key needed
```

## Local usage (fixture provider, no key, no spend)

```js
import { MockRoutingProvider, createEtaService } from './src/index.js';

const service = createEtaService({
  // Fixture data is refused in production / when the environment is
  // omitted, at provider construction and at service wiring alike.
  provider: new MockRoutingProvider({ environment: 'development' }),
  environment: 'development',
});
const eta = await service.getRouteEta({
  origin: 'Leeds Station',
  destination: 'York Station',
});
```

## Activation (live Google) — founder billing approval required first

Do **not** do any of this until the founder has explicitly approved Google
Maps billing/spend. Until then, run on the fixture provider.

1. **Founder approval** for Google Cloud billing and expected monthly volume
   (Routes + Geocoding are pay-per-request after any free allowance).
2. In Google Cloud Console (approved account/project): enable **Routes API**
   and **Geocoding API** only.
3. Create an API key restricted to those two APIs, with an application
   restriction appropriate for a server key (server IP allowlist where the
   host supports it). Never put this key in frontend code, a mobile app, or
   the repo.
4. Set a billing budget + alerts and per-API quotas in Google Cloud so a bug
   or abuse cannot run up an unbounded bill.
5. Provide the key to the server process only, via the host's secret manager
   / environment: `GOOGLE_MAPS_API_KEY=...`. Do not commit it; do not log it.
6. Swap the injected provider:
   ```js
   import {
     GoogleMapsRoutingAdapter,
     createEtaService,
     featureFlagsFromEnv,
   } from './src/index.js';

   const service = createEtaService({
     provider: new GoogleMapsRoutingAdapter(), // reads GOOGLE_MAPS_API_KEY
     flags: featureFlagsFromEnv(),
     environment: 'production',
   });
   ```
7. Smoke-test one known route, confirm the ETA, distance, and the
   `Google Maps` attribution display in the UI, and confirm quota/budget
   alerts fire in the Google Cloud console.
8. Rollback: unset `GOOGLE_MAPS_API_KEY` (adapter then fails closed with
   `NO_API_KEY`) or re-inject the fixture provider. Note the P0 guard:
   `APEX_FEATURE_ROUTING_ETA=false` is rejected in production by design, so
   rollback is by key/provider, not by hiding the feature.

## Dispatch + integrations (local slice, 31 Dec)

`DispatchService` (`POST /dispatch` when injected, else honest 503):
voice/manual intake (edited transcript submits, raw audio never
stored/logged), APEX-029 hold branch (no Maps/Calendar on
missing/invalid/past appointment), geocode+ETA via the injected ETA
service, area/hours/capacity/travel gates failing closed to a
provisional hold, persisted intake_key dedupe, Make quote-log
enqueued to the outbox. Dispatch never sends or auto-confirms.
Round 4: service/store/dispatch/ETA provider compose under one
verified environment (fixture refused in production, hand-rolled
wrappers refused; the application factory honours `dispatchService`
and `etaService`); intake identity is durably reserved then
quote+hold+outbox+registry commit in one transaction (exactly one
quote across instances/interruption/restart); gate-failed holds
recheck current area/hours/travel evidence at confirm with no
client override; routing log records actual attempted/outcome.
`src/integrations/contracts.js`: Make/ServiceM8 (9046239 OFF)/Xero
draft-only/Levy & Loom £495+£79 contracts — approved-only builders,
no secrets in payloads, success page grants nothing.
`src/integrations/outbox-worker.js`: injected transport required
(nothing sends by default); delivered/failed/unconfirmed honest
states, unconfirmed never auto-retried; generic connection loss is
uncertain delivery (only explicit definite failure retries),
interrupted `sending` recovers to unconfirmed, and reconciliation
is explicit/durable. See
`../docs/DISPATCH-INTEGRATIONS-CONTRACTS.md`.

## Round 5 hardening (31 Dec 2026, Matrix PR3 comment 8264261322)

- Booking gates on EVERY confirm path (APEX-019/020/026): dispatch,
  manual, alternative-slot and legacy holds (no gate snapshot) are
  all gate-checked at confirm against current settings, the quote's
  site/customer and the recorded travel evidence for the quote
  (stored on the quote at dispatch commit; sibling-hold/registry
  evidence derived for legacy records). No snapshot never means no
  gates. The ACTUAL slot interval (startsAt..endsAt) is checked
  against working hours, not the nominal slot duration. Missing or
  stale (>24h, future-dated, or untimestamped) travel evidence
  blocks. Blocked confirm: `HOLD_GATE_FAILED` with reasons, no
  outbox entry, transitionId unconsumed; fixing the evidence
  (widening area/hours, a slot that fits, fresh routing) then
  confirms with the same key. No client gate-override flag exists.
- Reconciliation integrity (APEX-018): `OutboxWorker.reconcile`
  requires an identified, authorised actor
  (`{ actor: { id, role: 'owner'|'operator'|'system', accountId } }`,
  owner/operator checked against the entry's account) AND auditable
  provider evidence (`{ proof: { source, reference, checkedAt? } }`)
  for every outcome, including proved-not-delivered requeue.
  Absent/unauthorised actor or absent/contradictory proof is refused
  and changes nothing. Actor + proof are recorded durably
  (`reconciliation` + `reconciliations` history). Only `unconfirmed`
  entries reconcile (while `sending`, after delivered/failed, or
  twice = 409). Requeue reuses the same idempotency key, so a
  late-landing original cannot duplicate the provider effect. The
  worker is a server-side boundary: callers must authenticate the
  actor before calling; proof is recorded, not independently
  verified against a live provider (no live integration in slice).
- Acknowledgement identity (APEX-018): frontend decision acks must
  carry exact quoteId + decisionType + decisionId and an embedded
  quote (same id/status/version) whose recorded decision history
  contains that decisionId with that action; hold acks must carry
  exact action + hold quoteId/slot/history; dispatch acks must carry
  a routing log agreeing with `mapsCallMade` and any hold must
  belong to the dispatched quote; create-hold acks must match the
  requested quote/slot. Missing identity = unknown-outcome with the
  original retry key, never success.
- Routing-call accounting (APEX-030/025/027): concurrent same-key
  dispatch is single-flight in-process per store+account+intake_key
  (including two DispatchService instances sharing one store): at
  most one geocode+route sequence, losers reconcile to the same
  dispatch. The routing outcome is durably recorded on the
  reservation before commit, so interruption/restart resume reuses
  it without a second provider sequence. `mapsCallMade`/`mapsCall`
  are true only on an actual external provider attempt; cache hits
  report `routing.cacheHit: true` / outcome `cache-hit` with
  `mapsCallMade: false`, and validation/no-key refusals report
  attempted false with the reason code. Limitation: single-flight
  does not span processes — two processes sharing one store can
  both route before either commits (durable reservation/commit
  still yields one quote/hold/outbox; a crash during the provider
  call itself may re-call on retry). Multi-process single-flight
  needs a store-level lease in production persistence.

## Round 6 hardening (31 Dec 2026, Matrix PR3 comment 8265754053)

Supersedes the round-5 reconciliation paragraph above.

- Contradictory hold replay (APEX-018/019): a transitionId is bound
  durably (`processedTransitions`, same transaction) to the exact
  action + requested alternative slot + effect it applied, and hold
  history entries carry the transitionId. Reusing the id for a
  different decision (confirm then cancel, a different alternative
  slot, an added slot payload) is `TRANSITION_ID_CONFLICT` (409) —
  never a successful duplicate acknowledgement for an action that
  did not happen; hold/history/outbox are untouched and no extra
  message is enqueued. Exact replays (same slot by instant, any ISO
  format) still reconcile as duplicate with the original send and
  an `originalTransition` binding. Legacy records derive the
  binding from the transition's outbox entry; unverifiable reuse
  fails closed. Quote decisionIds are bound to their decision type
  the same way (`DECISION_ID_CONFLICT`). Frontend duplicate hold
  acks are validated against history + binding + effect: a
  "duplicate cancel" whose hold is still Confirmed is
  unknown-outcome, never success.
- Travel-gap gate (APEX-019/020/026): the travel gate now enforces
  neighbouring-slot feasibility, not just now+ETA. With the
  configured operative count, fewer than that many non-overlapping
  neighbouring bookings may end/start closer than travel duration +
  buffer to the candidate slot (previous and next sides separately;
  overlapping bookings remain the capacity/slot-conflict guards'
  job). One operative with adjacent confirmed jobs (zero gap) is
  blocked whenever travel+buffer is nonzero; a gap exactly equal to
  travel+buffer passes. Blocked confirm: `HOLD_GATE_FAILED` with an
  actionable reason naming the neighbour, gap and required minutes,
  no outbox entry, transitionId unconsumed. `gateCheck.travelDetail`
  records required gap, operative count and too-close counts. The
  recorded fresh travel duration is the route evidence for the
  separation; no per-neighbour re-route exists yet and there is no
  client override.
- Reconciliation authorisation/proof (APEX-018): a self-declared
  actor (including role `system`) and an arbitrary source/reference
  are NOT authorisation or provider proof and never requeue an
  uncertain delivery. `OutboxWorker.reconcile` requires a
  short-lived (10 min), single-use capability signed by a
  server-side `ReconciliationAuthority` (secret >= 32 bytes, server
  secret storage only; no HTTP route exists). A capability is
  issued only for an actor derived from an authenticated principal
  (owner/operative) or account-bound internal system identity of
  the entry's own account, only with entry-bound proof (entryId +
  idempotencyKey, outcome-specific definite assertion — requeue
  requires `assertedOutcome: 'not-delivered'` from a provider
  source — and a `checkedAt` within 15 minutes and after the
  attempt), and only after the authority's injected
  `providerVerifier` confirms that proof against the provider.
  Forged/tampered/expired/wrong-entry/wrong-outcome capabilities,
  stale/wrong-entry/weak proof, unauthorised actors and
  actor/proof mismatches are all refused with state unchanged.
  Without an authority/verifier configured, reconciliation is
  unavailable and entries stay `unconfirmed`. Actor/proof recorded
  come from the verified capability claims. Requeue reuses the
  same idempotency key. Internal-only: no live provider verifier or
  live delivery has been verified, so this is NOT release
  clearance; a provider that contradicts its own definite
  non-delivery proof on a non-deduping transport could still
  duplicate an effect, which is why definite proof + provider
  idempotency are both required before release.
