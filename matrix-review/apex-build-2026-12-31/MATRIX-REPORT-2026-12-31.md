# MATRIX REPORT — Apex slices, 31 Dec 2026

Independent verifier (Matrix), not Builder. No code was fixed or changed by Matrix.
Scope verified: `backend/` (Maps/routing/ETA + flags), `core/` (quote/decisions/holds/settings/pricing),
`REQUIREMENTS-MATRIX.md`, `INVENTORY.md`, `CHECKPOINT.md` in this folder.
Method: re-ran both test suites myself, read source, ran adversarial probes (bypass approval,
duplicate send, disable P0 in production, leak API key in errors), recounted the matrix mechanically,
scanned for secrets/Stripe/spend/production wiring.

## Launch gate verdict: **NOT READY** (as expected)

The two slices are sound local building blocks with real defects below, but nothing here is wired
into the live PWA/server, there is no Google Maps key/billing approval, no secure backend/auth,
no native AAB/iOS build, and the requirements matrix itself still records 10 missing + 25 partial
of 54. No publish, spend, live activation or store submission is cleared by this report.

## Test evidence (run by Matrix)

- `backend`: `npm test` → **43/43 pass**, exit 0, no network/key.
- `core`: `npm test` → **47/47 pass**, exit 0.
- Adversarial probes: custom scripts against the public exports (results quoted per area below).

## PASS / FAIL per area

### 1. Maps / routing / ETA is P0, not "Coming Soon" — **PASS (slice) / FAIL (launch)**
- Registry: `routing_eta` is P0, `defaultEnabled: true`, `comingSoon: false`; Coming Soon is only
  the three P2 features, and `validateFeatureRegistry` rejects Coming Soon = P0
  (`COMING_SOON_CANNOT_BE_P0`) and P2/Coming-Soon default-on. Adapter does traffic-aware Routes +
  Geocoding, attribution required, typed failure states, bounded retry/timeout, failures not cached.
- Probe: malformed/negative upstream route (`distanceMeters:-5`, `duration:'-10s'`, garbage) →
  `INVALID_RESPONSE`, nothing fabricated. String coordinates → `INVALID_ADDRESS`.
  Cache mutation attempt did not poison the cached ETA (second call `cached:true`, duration intact).
- Launch fail: adapter is not integrated into any frontend/server in this folder; live Route is
  still the Leaflet pilot pin per INVENTORY; no key exists (founder billing approval outstanding).
  Also defect D6: fixture provider can be injected with `environment:'production'` and returns
  fixture ETA (labelled "Fixture route data (not live)", `required:false`) — nothing stops fixture
  data reaching production if wiring is careless.

### 2. Quote safeguards (Pending Review / blank = no price / no invented variable / incomplete blocks) — **FAIL**
Core rules pass: new quote always `Pending Review` (caller status/total ignored), blank/`''`/`' '`/
null/undefined rate → total `null`, no partial total; `'0'`/false/NaN → `INVALID_RATE`, explicit
numeric `0` is a real £0; variable line without entered rate is unpriced (estimates ignored);
incomplete approval blocked with actionable per-line issues; auto-confirm fails closed unless every
gate is exactly `true` and every line is fixed rate-card.
But adversarial probes found bypasses (defects D1–D3):
- **D1 (high):** `applyDecision` never checks `quote.id === state.quoteId`. Approving state for
  quote Q-A (incomplete) while passing a different complete quote Q-B returned
  `{applied:true, effects:1, status:"Approved"}` — approval + customer-send effect for an
  incompletely priced quote. This breaks the incomplete-blocks guarantee at the decision layer.
- **D2 (high):** terminal states can be resurrected outside `applyDecision`:
  `approveQuote({...quote,status:'Rejected'})` → `Approved`;
  `autoConfirmQuote` on a `Rejected` quote → `Auto-confirmed`; `autoConfirmQuote` with failing
  gates on an `Approved` quote silently demotes it to `Pending Review`. Neither function checks
  current status.
- **D3 (medium):** quantity is unbounded/fractional: `quantity:0.001 × 1p` → complete quote,
  total `0`, approves at £0; `quantity:1e308 × 100000p` → `totalPence: Infinity`,
  `isPriceComplete:true`. Also `createQuote` freeze is shallow — mutating `quote.lines[0].ratePence`
  after creation changes what `approveQuote` approves while stored total/completeness stay stale.

### 3. Decisions idempotent — **FAIL** (D1; otherwise strong)
Pass: same `decisionId` replay → duplicate, no effect; same outcome under fresh ID → duplicate,
no second send; approve/reject terminal vs conflicting decision; blocked incomplete approval does
not consume the ID; reuse of an ID for a different type → duplicate.
Fail/caveats:
- D1 above (wrong-quote approval sends).
- Idempotency lives only in the caller-held state object: a fresh/forged
  `createDecisionState({quoteId})` re-approves and emits a second send effect. Acceptable for a
  pure module only if the eventual server persists state atomically per quote — that persistence
  does not exist yet (APEX-014), so duplicate-send protection is **not** proven end-to-end.
- Minor: a second, different `change` request is treated as duplicate ("already Change Requested"),
  so a customer cannot amend a change note; confirm this is intended product behaviour.

### 4. Holds — **PASS with minor defect**
Pass: Held→Confirmed/Alternative/Cancelled, Alternative→Confirmed books alternative, double-confirm
duplicate with no resend, confirm-after-cancel blocked (terminal), invalid slot (ends ≤ starts)
rejected at creation, history records applied transitions only.
- **D4 (low):** offering the same alternative slot in a different ISO format
  (`...T09:00:00.000Z` vs `...T09:00:00Z`) is not recognised as duplicate → applied again with a
  second customer-send effect. Normalise instants before comparing.

### 5. £495 + £79, Levy & Loom, Apex never holds money — **PASS (slice)**
`APEX_PRICING` frozen: 49500p setup, 7900p/month, GBP, `freePlan:false`,
`paymentRoute:'Levy & Loom'`, `apexHoldsCustomerMoney:false`. `assertPaymentRoute` rejects
`'Stripe'`, case/whitespace variants, empty/null. No Stripe code, key or checkout in either slice;
no payment integration at all (constants/guards only — checkout itself is elsewhere, APEX-035).
- **D5 (low):** `assertApexDoesNotHoldCustomerMoney('Apex Field Operations')` is allowed (only exact
  `apex`, trimmed/lowercased, is blocked), and `null` holder is allowed. Tighten if this guard is
  ever load-bearing.

### 6. Feature flags server-enforced — **FAIL**
Pass: exact `environment:'production'` + `routing_eta:false` →
`P0_FEATURE_DISABLED_IN_PRODUCTION`; client overrides ignored by `resolveFeatureFlags`; P2 on in
production needs the second opt-in; unknown feature / non-boolean override fails closed; ETA service
checks the flag before any provider call and re-validates config at construction.
Fail (defect **D6, high**): the production guard is exact-string and opt-in —
`environment:'Production'`, `'PRODUCTION'`, `'prod'`, or omitted (default `'development'`) all
allow `routing_eta:false`, and `createEtaService({flags:{routing_eta:false}})` with no environment
constructs happily with P0 off. A production deploy that forgets/mis-cases the environment silently
hides P0 — exactly what the guard exists to prevent. Fix direction: unknown/missing environment
must fail closed, and/or derive production from `NODE_ENV` inside the service.
Also: exported `assertFeatureEnabled({multi_stop_route_optimisation:true}, …)` passes on a raw
unvalidated flags object, and `isFeatureEnabled({routing_eta:'false'},…)` returns the string
`'false'` (truthy). Server enforcement holds only if every caller routes through
`resolveFeatureFlags`; the gate functions themselves do not enforce it.

### 7. No secrets / spend / production — **PASS**
Scan of both `src/` trees: no hardcoded keys (only `process.env.GOOGLE_MAPS_API_KEY`), no Stripe,
no webhook/deploy/Render/Make wiring, zero dependencies, `private:true` packages. Tests use
`'test-key-not-real'` and mock fetch only. Key-leak probes: fetch throwing an error containing the
URL+key, and a 403 body echoing the key, both surfaced as generic typed errors
(`NETWORK_ERROR`/`AUTH_FAILED`) with no key in message/serialisation; adapter instance serialises
to `{}` (private fields). Geocoding puts the key in the query string (Google's design) — errors
never copy the URL, but ensure no future logging of request URLs. Minor: ETA service constructed
with a provider lacking `geocode` throws a raw `TypeError` instead of a typed error at construction.

### 8. Requirements matrix counts vs table — **PASS arithmetic / FAIL currency**
Mechanical recount of the table: **54 rows, APEX-001…054, no dupes/gaps;
verified 14, partial 25, missing 10, proposed 5; Phase 0=2, 1=45, 2=4, 3=3** — exactly as the
Counts section and CHECKPOINT claim, ID lists match.
Currency fail (**D7, medium**): statuses predate slices B/C and were not updated — APEX-010
(incomplete-price block) and APEX-022/023/024 (Maps/geocoding/routing) still read `missing` though
local implementations now exist (unintegrated), APEX-052 (Coming Soon flags) still `proposed`
though implemented, APEX-047 (Matrix gate) `missing` though this report is a partial run of it.
Until the matrix is updated with evidence-scoped statuses (e.g. "partial — local slice, not
integrated"), its counts must not be quoted as current state.

## Defects returned to Builder (Matrix fixes nothing)

| # | Severity | Defect |
|---|---|---|
| D1 | High | `applyDecision` approves/sends using a different quote's price check (`quote.id` vs `state.quoteId` unchecked) |
| D2 | High | `approveQuote`/`autoConfirmQuote` ignore current status — Rejected→Approved/Auto-confirmed, Approved demoted to Pending Review |
| D6 | High | P0 flag guard bypassed by missing/mis-cased environment; raw-flag `assertFeatureEnabled`/`isFeatureEnabled` not fail-closed; fixture provider allowed in production env |
| D3 | Medium | Fractional/huge quantity → £0 or `Infinity` complete totals; shallow freeze lets lines mutate under stale totals |
| D7 | Medium | Requirements matrix statuses stale vs delivered slices (010, 022–024, 047, 052) |
| D4 | Low | Hold alternative duplicate check is string-based, not instant-based → duplicate send |
| D5 | Low | Money-holder guard only blocks exact "apex"; null allowed |

## What remains before launch (unchanged by these slices)
Secure backend/auth + persisted decision state (APEX-014/016), wiring Maps/ETA + core into the
authoritative frontend/server (APEX-045 reconciliation first), Google Maps billing/key founder
approval, voice activation (Groq tap), ServiceM8/Xero + holds/auto-confirm legs proven APEX-TEST,
Android AAB + iOS/TestFlight + real-device tests, matrix updated, then a full Matrix gate across
website/desktop/iOS/Android, then founder publish/spend/live decisions.

**Verdict: slices B and C are NOT cleared as-is (D1, D2, D6 must be fixed and re-verified);
overall launch NOT READY.**
