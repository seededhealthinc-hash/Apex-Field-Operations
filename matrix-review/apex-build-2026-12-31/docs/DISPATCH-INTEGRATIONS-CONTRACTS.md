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
