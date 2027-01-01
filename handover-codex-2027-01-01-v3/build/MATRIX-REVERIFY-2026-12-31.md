# MATRIX RE-VERIFICATION — Apex D1–D7 remediation, 31 Dec 2026

Independent verifier (Matrix), not Builder. No code was fixed or changed by Matrix.
Scope: `backend/`, `core/`, `REQUIREMENTS-MATRIX.md`, `CHECKPOINT.md` in this folder,
against defects D1–D7 in `MATRIX-REPORT-2026-12-31.md`.
Method: re-ran both suites myself; read the remediated source; ran my own adversarial
probe scripts (original attacks reproduced, plus variants the Builder regression tests
do not cover — status enums, offsets, unicode, `__proto__`, marker mutation, custom
registry, env-var spellings); recounted the requirements matrix mechanically;
rescanned for secrets/Stripe/production wiring.

## Launch gate verdict: **NOT READY** (unchanged)

D1–D7 remediation is verified (below), but one new medium defect (R1) is returned,
and nothing here is wired into the live PWA/server: no secure backend/auth or
persisted decision state, no Google Maps key/billing approval, no native AAB/iOS
build or real-device evidence, full Matrix gate across website/desktop/iOS/Android
not run. No publish, spend, live activation or store submission is cleared.

## Slice verdicts

- **`backend/` (Maps/ETA + flags): PASS as a local slice** — D6 verified, low
  hardening notes only (R4). Not integrated, no key, not live.
- **`core/` (quote/decisions/holds/pricing): FAIL (narrow)** — D1–D5 remediation
  itself passes every original attack and variant I ran, but variant probing found
  R1 (medium): the decision state machine does not validate its own status, so an
  `Auto-confirmed` (or unknown) decision state can still approve/change/reject with
  a customer send. Fix R1 (and ideally R2/R3) and re-verify before this slice is
  cleared for wiring.

## Test evidence (run by Matrix)

- `backend`: `npm test` → **52/52 pass**, exit 0, no network/key.
- `core`: `npm test` → **56/56 pass**, exit 0.
- Adversarial probes: two custom scripts against the public exports, `NODE_ENV`
  unset unless a probe sets it; results quoted per defect below.
- Scan: no hardcoded keys (only `process.env.GOOGLE_MAPS_API_KEY`), no Stripe code,
  no webhook/deploy wiring, zero dependencies. Key-leak re-probe: fetch throwing an
  error containing URL+key surfaced as `NETWORK_ERROR` with no key in message or
  serialisation.

## D1 — wrong-quote approval: **PASS**

- Original attack reproduced and now blocked: state for Q-A + complete quote Q-B →
  `blocked:true, effects:0, code:QUOTE_ID_MISMATCH`, state stays Pending Review,
  decisionId **not** consumed; retry with incomplete Q-A blocked, then fixed Q-A
  with the same key applies with exactly 1 effect.
- Variants all blocked with no send: id with trailing space, id case change, null
  id, quote as string/array/number, mismatched quote supplied with `change` and
  with `reject`. Matching-id quote in status Rejected/Approved/Sent/Auto-confirmed/
  lowercase `approved` also blocked (approval issues recomputed).
- Sanity: change → approve applies (1 send); reject after approve blocked;
  second different `change` note still treated as duplicate (known minor from the
  first report — confirm intended).
- Caveat unchanged: idempotency lives in the caller-held state. A forged fresh
  `createDecisionState({quoteId:'Q-A'})` re-approves and emits a second send, and a
  matching-id quote with swapped-in complete lines cannot be detected by a pure
  module. Duplicate-send protection is only proven once the server persists state
  atomically per quote and supplies the authoritative quote (APEX-014).

## D2 — terminal-state resurrection: **PASS** (named functions) — see R1

- `approveQuote` across every status: Pending Review / Change Requested →
  Approved; Approved, Auto-confirmed, Rejected, Sent, lowercase, padded, null,
  undefined → all throw `QUOTE_APPROVAL_BLOCKED` (`INVALID_STATUS`). Fail closed.
- `autoConfirmQuote` with all gates true: only Pending Review → Auto-confirmed;
  Change Requested/Approved/Auto-confirmed/Rejected/Sent/null returned unchanged,
  `autoConfirmed:false`. With gates false: no demotion of any decided quote.
- Truthy non-`true` gate values (`'true'`, `1`, `'yes'`, `{}`) all fail closed.

## D3 — quantity/total bounds + deep freeze: **PASS**

- Originals blocked: `0.001 × 1p` → `INVALID_QUANTITY`; `1e308 × 100000p` →
  `INVALID_QUANTITY`; no `Infinity` or £0 complete total anywhere.
- Variants: `0.01×1p` and `0.01×49p` → `LINE_TOTAL_ROUNDS_TO_ZERO`;
  `0.01×50p` → complete at 1p (legitimate rounding, not £0); 3-decimal quantity,
  string/boolean/NaN/Infinity/BigInt quantity, float/BigInt/over-max rate all
  invalid; quantity `10000 × £1m rate` and line total £10m+ → out of range;
  line total exactly £10m allowed, 11 such lines → `TOTAL_OUT_OF_RANGE`;
  501 lines → `TOO_MANY_LINES`, 500 allowed. Rate `-0` reads as explicit £0.
- Mutation: mutating caller input after `createQuote` does not change the quote;
  assigning `quote.lines[0].ratePence` or pushing a line throws (deep-frozen,
  nested objects included).
- `__proto__` line key: no global prototype pollution, and the inherited
  `rateCardId` does **not** bypass auto-confirm (re-inspection drops it;
  `eligible:false`). Circular extra fields handled without crashing.

## D4 — hold alternative duplicate by instant: **PASS** — see R2/R3

- Original (`.000Z` vs `Z`) now duplicate, 0 effects. Same instant via `+01:00`
  offset and fractional seconds also duplicate. Offering the original slot while
  Held is duplicate; same start with different end is a genuine new offer.
  Double-confirm duplicate, confirm-after-cancel blocked, alternative-after-confirm
  blocked — all as before.

## D5 — money-holder guard: **PASS with low residual**

- Blocked: `Apex Field Operations`, `APEX Ltd`, `apex-field-operations`,
  `A p e x`, zero-width-space variant, `Seeded Health Ltd`, `seeded-health`,
  empty/null/undefined/non-string. `assertPaymentRoute` accepts only exact
  `Levy & Loom` (trailing space, lowercase, "Levy and Loom", Stripe all rejected).
  Pricing constants unchanged: 49500p setup, 7900p/month, GBP, no free plan,
  `apexHoldsCustomerMoney:false`.
- Residual (low): unicode lookalikes `Ápex` and Cyrillic-`Аpex` are allowed
  (normalisation strips non-ASCII), and any named non-Apex holder (`Stripe`,
  `Random Ltd`) is allowed by design — this guard only excludes Apex; the route
  guard is the load-bearing one. Builder's "any Apex variant" claim is overbroad.

## D6 — feature-flag / fixture production guard: **PASS** — see R4

- `routing_eta:false` rejected under `production`, `Production`, `PRODUCTION`,
  `prod`, `live`, `staging`, padded ` production `, and omitted environment
  (`P0_FEATURE_DISABLED_IN_PRODUCTION`); `banana`, empty, null, number, array →
  `INVALID_ENVIRONMENT`. `createEtaService({flags:{routing_eta:false}})` with no
  environment now throws at construction (original attack dead).
- Raw flags fail closed with no environment stated: P2 raw `true` →
  `P2_NOT_ALLOWED_IN_PRODUCTION`; `routing_eta:'false'` (string) →
  `INVALID_FLAGS`; unknown key, null flags throw. Explicit
  `environment:'development'` still permits legitimate local P2-off/P0-off states.
- `featureFlagsFromEnv`: `NODE_ENV=Production` + routing false throws; no
  `NODE_ENV` + routing false throws (production-safe default); unknown/empty
  `NODE_ENV` throws; `FALSE`/`0` values throw; unknown `APEX_FEATURE_*` throws;
  P2 in production needs the second opt-in, non-boolean opt-in throws. Lowercase
  `apex_feature_…` is ignored, but in the safe direction (P0 stays on).
- Production `NODE_ENV` cannot be overridden: with `NODE_ENV=production`,
  `environment:'development'` still throws for P0-off, P2-on, fixture service,
  `MockRoutingProvider` construction, and a development env object.
- Fixture provider refused by `createEtaService` in production, omitted, and
  `Production` environments; `providerKind:'fixture'` alone also refused.
  Client overrides still ignored. Provider missing `geocode` now fails at
  construction with a typed message.
- Operational note: `NODE_ENV=''` (empty string) throws `INVALID_ENVIRONMENT`
  everywhere — fail-closed by design, but a deploy that sets it empty will not
  start; document for whoever wires this up.

## D7 — requirements matrix currency: **PASS**

Mechanical recount of the table: **54 rows, APEX-001…054 sequential, no
dupes/gaps; verified 14, partial 31, missing 5 (014, 029, 040, 041, 045),
proposed 4 (003, 051, 053, 054); Phase 0=2, 1=45, 2=4, 3=3** — exactly as the
Counts section and CHECKPOINT claim, ID lists match. APEX-010/022/023/024/047/052
are now `partial` with evidence-scoped "local slice only, not integrated/live"
wording in each row, and the test counts quoted there (backend 52/52, core 56/56)
match my own runs. APEX-047 correctly stays partial: this re-verification is
still only the local-slice portion of the gate.

## New defects returned to Builder (Matrix fixes nothing)

| # | Severity | Defect |
|---|---|---|
| R1 | Medium | `applyDecision` never validates `state.status`. A decision state with status `Auto-confirmed` (a real `QuoteStatus` a server could sync from an auto-confirmed quote), `Sent`, lowercase `approved`, or garbage accepts approve/change/reject and emits a customer send — e.g. reject overriding an auto-confirmed booking, or a second approval send after auto-confirm. Only Pending Review / Change Requested should transition; Approved/Rejected already terminal; Auto-confirmed and unknown statuses must block with no send and no key consumption. Related robustness: malformed state (missing `processedDecisionIds`) throws a raw `TypeError` instead of a blocked result. |
| R2 | Low | `transitionHold` never validates `hold.status`: garbage/`confirmed`/`cancelled` (lowercase) holds accept confirm and cancel with sends. Validate the status enum, fail closed on unknown. |
| R3 | Low | Hold slot validation is `Date.parse`-only: `2027-02-30T09:00:00Z` is accepted and silently rolls to 2 Mar; `2027-01-06 09:00` parses in local time. A booking slot should require strict ISO with a real calendar date. |
| R4 | Low | Fixture-provider refusal relies on mutable public markers: setting `mock.isFixtureProvider=false; mock.providerKind='google'` lets fixture ETA (labelled, 1860s) through a production `createEtaService`; an unmarked plain provider, a caller-supplied custom registry reclassifying `routing_eta` as P2/P1 (or empty), and direct provider use with `NODE_ENV` unset also bypass. All require the server code itself to do it, so this is a trust-boundary hardening note, not an external bypass — but an `instanceof`/non-writable brand check would make the guard load-bearing. |
| R5 | Low | D5 unicode lookalike holders (`Ápex`, Cyrillic `Аpex`) allowed; see D5 residual. |

## What remains before launch (unchanged)

R1 fix + Matrix re-verification of the core slice; secure backend/auth +
persisted decision state (APEX-014/016); wiring Maps/ETA + core into the
authoritative frontend/server (APEX-045 reconciliation first); Google Maps
billing/key founder approval; voice activation (Groq tap); ServiceM8/Xero +
holds/auto-confirm legs proven APEX-TEST; Android AAB + iOS/TestFlight +
real-device tests; then a full Matrix gate across website/desktop/iOS/Android;
then founder publish/spend/live decisions.

**Verdict: D1–D7 remediation VERIFIED. Backend slice PASS (local only). Core
slice FAIL narrowly on new R1 (medium) — fix and re-verify. Overall launch
NOT READY.**
