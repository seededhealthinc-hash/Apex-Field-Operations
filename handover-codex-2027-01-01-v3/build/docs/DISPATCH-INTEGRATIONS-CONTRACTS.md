# Dispatch + integration contracts — local slice (31 Dec 2026)

Local only. No live activation, spend, production change, publish or
secret use. Builder slice; independent Matrix verification required.

## What is wired

- `backend/src/domain/dispatch-service.js` — `DispatchService.submitDispatch`
  (HTTP `POST /dispatch`, frontend `submitDispatch` with one intakeKey
  per submission, reused on retry):
  - Manual text or voice: the tradesperson's **edited transcript** is
    what submits; raw audio never enters/stored/logged here; missing
    transcription provider = honest "type instead" (APEX-001/002/005).
  - Appointment validation first (APEX-029): missing/invalid/past time
    → hold branch, quote Pending Review, Make log status `Hold`, **no
    Maps call, no Calendar effect**, actionable issues returned.
  - Valid appointment → geocode + route/ETA via injected ETA service
    (fixture in tests; Google adapter only after founder billing
    approval), ETA failure = null + typed reason, never invented
    (APEX-022–025).
  - Gates (APEX-026): service area, working days/hours, capacity,
    travel-gap (ETA + buffer fits before appointment), customer
    contact. Unknown never passes. Gate failure → provisional hold,
    never a booking/message. Dispatch never auto-confirms and never
    sends; it reports auto-confirm eligibility only (APEX-008/020).
  - Duplicate detection (APEX-030): persisted per-account intake_key;
    retry returns the original dispatch, no second quote/Maps/outbox.
  - Make quote-log payload enqueued to the persisted outbox; delivery
    is the worker's job, nothing is sent by dispatch.
- `backend/src/integrations/contracts.js` — pure Make (7717947 /
  9388764 / 8292591), ServiceM8 + Xero (9046239, **OFF**), Levy & Loom
  contracts. Customer send / ServiceM8 / Xero builders throw unless
  the quote is Approved/Auto-confirmed; Xero is DRAFT-only, `send:
  false` enforced, range/variable/incomplete price → no invoice
  (APEX-033/034). No secret-shaped field may appear in any payload.
  Levy & Loom: exactly £495 setup + £79/month (week 3, cancel 48h+
  before renewal), no free plan/discounts, Apex never holds customer
  money; entitlement only from a signature-verified callback with
  exact amount/currency/account and a fresh event id — a success page
  grants nothing (APEX-035/036 contract level).
- `backend/src/integrations/outbox-worker.js` — single delivery point,
  injected transport required (no live transport in this slice, so
  nothing sends by default). pending → sending → delivered / failed
  (backoff, max attempts) / **unconfirmed** (ambiguous outcome, never
  auto-retried — APEX-018). Dedupe key travels as idempotency key.
- HTTP `GET /payments/plan` (fixed plan, read-only); `POST /dispatch`
  is an honest 503 when no DispatchService is injected.
- Persistence: `dispatches` collection added; pre-dispatch encrypted
  state migrates (missing collection defaults empty).

## Tests

`backend/test/dispatch-integrations.test.js` — 10 tests: manual +
voice dispatch, APEX-029 hold branch (missing/impossible/past/garbage
time, zero provider calls), ETA failure honesty, out-of-area hold,
contract guards, Levy & Loom callback matrix, outbox
delivered/retry/unconfirmed, HTTP wiring, client intakeKey, state
migration.

## Still founder-gated / not live

Maps billing/key, Groq verification, Make/ServiceM8/Xero scenario
activation (9046239 fix + APEX-TEST), Levy & Loom live checkout +
portal, authoritative repo/deployment (APEX-045), native builds,
Matrix gate, publish/spend/live approval.

## Round 4 hardening (31 Dec 2026, Matrix PR3 comment 8263561161)

- Composition: service/store/dispatch/ETA provider share one verified
  environment; development fixture refused in production; hand-rolled
  ETA/dispatch wrappers refused; `createApexApplication` honours
  `dispatchService` (uses its service+store) and `etaService` (builds
  dispatch on the factory service+store) instead of dropping them.
- Atomic intake: account+intake_key is durably reserved first, then
  quote + provisional hold + Make-log outbox + registry completion
  commit in one serialised transaction. Concurrent instances,
  interruption before commit, restart and replay yield exactly one
  quote/hold/outbox entry.
- Acknowledgements: frontend validates decision/dispatch/hold acks by
  action (status, identity, reviewed version, effect); malformed acks
  and stalled bodies are unknown-outcome with the original retry key,
  under one deadline covering fetch + body consumption.
- Delivery: only explicit definite failure retries; generic
  connection loss/malformed results are `unconfirmed` with durable
  reconciliation (`OutboxWorker.reconcile`); interrupted `sending`
  recovers to `unconfirmed`, never re-delivered silently.
- Booking gates: dispatch holds carry gate evidence; confirm
  rechecks current area/hours/capacity/travel evidence and blocks
  (`HOLD_GATE_FAILED`, no message, key unconsumed) while any gate
  fails. No approved manual-override criteria exist in the
  requirements/docs, so no client override is accepted.
- Honest logging: routing log records attempted/outcome per stage
  (geocode/route) in the dispatch result and Make quote-log payload;
  `mapsCall` is true only when a provider call was actually made.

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
