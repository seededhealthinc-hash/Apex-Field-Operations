# Apex Core — P0 domain logic (Builder slice C)

Zero-dependency Node (≥20) ES modules. Pure functions only: no I/O, no
network, no storage, no production wiring. Anything that would message a
customer is returned as an `effects` entry (`{ type: 'customer-send', … }`)
for a caller to perform — which is what makes "no duplicate send" testable.

Money is integer pence everywhere. An explicit rate of `0` is a real
entered price; blank/null/undefined/`''` is no price.

## Run the tests

```sh
cd core
npm test        # node --test — node:test + node:assert only
```

## Modules

### `src/pricing.js`
- `APEX_PRICING` (frozen): £495 setup (`49500`p) + £79/month (`7900`p),
  GBP, no free plan, `paymentRoute: 'Levy & Loom'`,
  `apexHoldsCustomerMoney: false`.
- `assertPaymentRoute(route)` — anything other than exact Levy & Loom
  throws `PaymentRouteError` (a unicode lookalike Levy is not Levy).
  `assertApexDoesNotHoldCustomerMoney(holder)` — any Apex/Seeded Health
  variant throws, including accented, Cyrillic/Greek, fullwidth,
  mathematical, circled and small-capital lookalikes (NFKD + confusable
  folding), as do unnamed/null/punctuation-only holders — fail closed.
  Legitimate accented holders (José García Ltd) pass. `formatGBP(pence)`.

### `src/quote.js` — quote safeguards
- `createQuote({ id, customerId, lines })` — **always** starts at
  `Pending Review` (caller-supplied status/total are ignored; the total is
  recomputed from the lines).
- **Blank rate = no price**: the line is unpriced, the quote total is
  `null` (never a partial total, never £0).
- **Variable price is never invented**: a `rateType: 'variable'` line with
  no explicitly entered `ratePence` is unpriced; estimates/ranges on the
  line are ignored, never substituted.
- `approveQuote(quote)` — blocked while the price is incomplete, throwing
  `QuoteApprovalBlockedError` whose `issues` name each line and the exact
  fix (e.g. `Line 2 "Materials": the rate is blank… Enter a rate`).
  `approvalIssues(quote)` recomputes from the lines, so stale stored
  state can't sneak an approval through.
- Status transitions are enforced: `approveQuote` only from Pending
  Review / Change Requested, auto-confirm only from Pending Review.
  Terminal/unknown statuses are never resurrected or demoted.
- Line totals are integer arithmetic only (quantity hundredths ×
  integer `ratePence`, half-up to whole pence): 1.15 × 50p = 58p, never
  the float product's 57p (Matrix PR3).
- Quantities/rates/totals are bounded and finite (`QUOTE_LIMITS`:
  quantity 0.01–10000 to ≤2 decimal places, rate ≤ £1m/unit, line/quote
  total ≤ £10m); a priced line can never round to a £0 complete total,
  and no total can be `Infinity`. Returned quotes, decision state and
  holds are deep-frozen clones — lines cannot mutate under stale totals.
- `evaluateAutoConfirm(quote, gates)` / `autoConfirmQuote(quote, gates)` —
  **fixed rate-card lines only** (every line `rateType: 'fixed'`,
  `source: 'rate-card'`, with a `rateCardId`) **and all gates true**:
  `autoConfirmEnabled`, `withinServiceArea`, `scheduleAvailable`,
  `capacityAvailable`, `customerContactPresent`. Any missing/false gate
  fails closed: the quote stays `Pending Review` with the reasons listed.

Line shape: `{ description, quantity = 1, ratePence, rateType = 'fixed',
source = 'manual', rateCardId }`.

### `src/decisions.js` — approve / change / reject idempotency
`createDecisionState({ quoteId })`, then
`applyDecision(state, { decisionId, type, quote, note, at, reviewedVersion })` →
`{ state, applied, duplicate, blocked, effects, issues, reason }`.
Input state is never mutated.

- Same `decisionId` replayed → duplicate, no effect, **no second
  customer send**.
- Same outcome under a fresh `decisionId` (double-tap/retry) → also
  duplicate, no second send.
- `approve`/`reject` are terminal; a conflicting later decision is
  blocked with a reason and sends nothing.
- Approval requires the exact `reviewedVersion` from the visible
  review on every approve (round 3): omitted/missing/wrong-type/stale
  blocks (`STALE_QUOTE_VERSION`), stays Pending Review, sends nothing
  and does not consume the `decisionId`. A recorded review refreshed
  by another tab never substitutes. Exact replay still reconciles.
- Only an applied `approve` sends the customer anything (APEX-016):
  `change`/`reject` apply and record history but emit no customer-send
  effect and add nothing to `customerSends`, first time or on replay.
- `change` (requires a note) is not terminal: approve/reject still work
  after a revision.
- Approving an incompletely priced quote is blocked actionably, sends
  nothing, and does **not** consume the `decisionId`, so the same key can
  be retried once the price is fixed.
- A supplied quote must match the decision state (`quote.id ===
  state.quoteId`); a different quote's price check can never approve or
  send for this quote.
- The state's own status is validated: only Pending Review / Change
  Requested may transition. Auto-confirmed, Sent, lowercase or unknown
  statuses block (`INVALID_STATUS`, no send, `decisionId` not consumed),
  and a malformed state (missing `processedDecisionIds` etc.) returns a
  blocked result (`INVALID_DECISION_STATE`) instead of throwing.

### `src/holds.js` — hold state machine
`createHold({ id, quoteId, slot })` starts `Held`.
`transitionHold(hold, { action, alternativeSlot, at })` →
`{ hold, applied, duplicate, blocked, effects, reason }`.

| From | confirm | alternative | cancel |
|---|---|---|---|
| Held | → Confirmed | → Alternative Offered | → Cancelled |
| Alternative Offered | → Confirmed (books the alternative slot) | → Alternative Offered (new offer) | → Cancelled |
| Confirmed | duplicate, no resend | blocked (cancel first) | → Cancelled |
| Cancelled | blocked (terminal) | blocked (terminal) | duplicate, no resend |

Offering the slot already on the table is a duplicate (no resend) —
compared by instant, so the same time in a different ISO format/offset
is still a duplicate; an alternative needs a valid slot (`endsAt` after
`startsAt`). The hold's status is validated against the enum first:
garbage/lowercase statuses and malformed holds block with no send.
Slots must be strict ISO 8601 with a timezone and a real calendar date
(`2027-01-05T09:00:00Z`, `2027-01-05T10:00:00+01:00`): impossible dates
(30 Feb) are rejected rather than rolling over, and timezone-less or
space-separated values are rejected.
Applied transitions are recorded in `hold.history`.

### `src/settings.js` — settings validation
`validateSettings(settings)` → `{ valid, errors, value }` (all problems
at once, each `{ field, code, message }` and actionable; `value` is the
normalised settings or `null`). `assertValidSettings` throws
`SettingsValidationError` instead.

- **Service area**: outward postcodes (`SW6`, `EH10` — normalised,
  deduped) and/or centre postcode + radius (0 < miles ≤ 100, set
  together). At least one form required.
- **Schedule**: ≥1 working day (`1`–`7` Mon–Sun or `'Mon'`–`'Sun'`),
  `HH:MM` start/end with end after start, slot 15–480 min and no longer
  than the working day, buffer 0–240 min.
- **Capacity**: max jobs/day 1–50, operatives **1–5**, concurrent jobs
  ≥1 and never more than the operatives (defaults to operative count).
- `autoConfirmEnabled` defaults `false`; must be a boolean when present.

### `src/index.js`
Re-exports everything.

## Scope / non-goals

Local slice only. No persistence, no sending, no payment integration, no
production deployment. Callers supply live gate values (service area,
schedule, capacity, contact) and perform the returned effects.
