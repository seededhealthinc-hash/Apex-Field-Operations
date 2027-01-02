# MATRIX FINAL RE-VERIFICATION — Apex R1–R5, 31 Dec 2026

Independent verifier (Matrix), not Builder. No code was fixed or changed by
Matrix; the only file written is this verdict.
Scope: `backend/`, `core/`, `REQUIREMENTS-MATRIX.md`, `CHECKPOINT.md` in this
folder, against defects R1–R5 in `MATRIX-REVERIFY-2026-12-31.md`.
Method: re-ran both suites myself; read the remediated source
(`core/src/decisions.js`, `holds.js`, `pricing.js`;
`backend/src/feature-flags.js`, `routing/provider-brand.js`,
`routing/eta-service.js`, `routing/mock-provider.js`,
`routing/google-maps-adapter.js`, `src/index.js`); ran my own adversarial
probe script (154 checks, `NODE_ENV` unset unless a probe sets it) covering
the original R1–R5 attacks plus variants the Builder regressions do not:
padded/case/Symbol/non-string statuses, malformed state/hold shapes, century
leap years, offset bounds, unicode-digit dates, extra confusable scripts,
marker mutation via `Reflect.set`/`defineProperty`, lying Proxy, prototype
child, fixture and Google subclasses, prototype/non-enumerable registry
tricks, `NODE_ENV` flipping mid-process. Recounted the requirements matrix
mechanically; rescanned source for secrets/Stripe/webhook wiring.

## Launch gate verdict: **NOT READY** (unchanged)

R1–R5 remediation is verified and both local slices now pass (below), but
nothing here is wired into the live PWA/server: no secure backend/auth or
persisted decision state, no Google Maps key/billing approval, no native
AAB/iOS build or real-device evidence, full Matrix gate across
website/desktop/iOS/Android not run. No publish, spend, live activation or
store submission is cleared. The slices are cleared **for wiring** once the
integration work exists — that is all this verdict grants.

## Slice verdicts

- **`core/` (quote/decisions/holds/pricing): PASS as a local slice** — the
  narrow FAIL from the previous re-verification is lifted. R1, R2, R3, R5
  all verified; low residuals only (below). Not integrated, no persisted
  state, not live.
- **`backend/` (Maps/ETA + flags): PASS as a local slice** — R4 verified;
  low hardening notes only. Not integrated, no key, not live.

## Test evidence (run by Matrix)

- `core`: `npm test` → **67/67 pass**, exit 0.
- `backend`: `npm test` → **60/60 pass**, exit 0, no network/key.
- Adversarial probes: **154/154 checks pass** (one initial probe failure was
  my own arithmetic — `10:00+01:00` is `09:00Z`, so a `09:30Z` end is valid;
  corrected probe confirms end-before-start via offset is rejected).
- Scan: no hardcoded keys (only `process.env.GOOGLE_MAPS_API_KEY`), no Stripe
  code, no webhook/deploy wiring, zero dependencies.
- Requirements matrix recount: **54 rows, APEX-001…054 sequential, no
  dupes/gaps; verified 14, partial 31, missing 5 (014, 029, 040, 041, 045),
  proposed 4 (003, 051, 053, 054); Phase 0=2, 1=45, 2=4, 3=3** — unchanged,
  and the test counts quoted in the matrix (core 67/67, backend 60/60) match
  my own runs. The matrix rows still say "Matrix re-verification of R1–R5
  pending"; this file supersedes that line — coordinator to update the
  wording, statuses/counts do not change.

## R1 — decision state status validation: **PASS**

- `Auto-confirmed`, `Sent`, lowercase/padded/empty/null/number/object/array/
  Symbol statuses × approve/change/reject: all blocked or duplicate, **0
  effects** every time. `Auto-confirmed` blocks with `INVALID_STATUS` and
  does not consume the decisionId — the same key then applies cleanly on a
  valid Pending Review state.
- Malformed state (null/string/array, `processedDecisionIds` as string or
  containing non-strings, string `customerSends`, null `history`, empty/
  numeric `quoteId`) returns blocked, no raw `TypeError`, no send.
- Legitimate flow intact: Pending Review → approve (1 send), reject after
  approve blocked, change → approve applies (1 send). D1 regression held:
  wrong-quote approval still blocked with no send.
- Caveat unchanged from prior reports: idempotency lives in the caller-held
  state. A forged fresh `createDecisionState` re-approves with a second
  send. Duplicate-send protection is only proven once the server persists
  state atomically per quote and supplies the authoritative quote
  (APEX-014, still missing).

## R2 — hold status validation: **PASS**

- Garbage/lowercase/padded/null/number/object statuses ×
  confirm/cancel/alternative: all blocked, 0 effects.
- Malformed holds (missing history, empty id, numeric quoteId, null slot,
  Alternative Offered without a valid alternative, garbage alternativeSlot on
  a Held hold) block instead of throwing.
- Legitimate flow intact: Held → alternative (1 send), same instant via
  `+01:00` offset is duplicate (D4 held), confirm books the alternative slot,
  double-confirm duplicate with no resend.

## R3 — strict ISO slot validation: **PASS**

- Rejected, never rolled over: 30 Feb, 29 Feb 2027, 29 Feb 1900 (century
  rule), 31 Apr, month 13/00, day 00, hour 24, minute 60, leap second 60,
  `2027-01-06 09:00`, timezone-less, date-only, lowercase `t`/`z`,
  colon-less offset, `+15:00`, `+14:01`, `+01:60`, fraction without seconds,
  Arabic-Indic digits, single-digit month, leading/trailing spaces —
  via both `createHold` (throws) and alternative-offer (blocked, no send).
  End-before-start once offsets are applied is rejected.
- Accepted: 29 Feb 2028 and 29 Feb 2000, no-seconds form, long fractions,
  `+14:00`, `-12:00`, `-00:00`.

## R4 — fixture-provider brand guard: **PASS with low hardening notes**

- Original attack dead: markers are non-writable/non-configurable
  (assignment and `defineProperty` throw, `Reflect.set` returns false),
  instance frozen, and the WeakSet brand — not the markers — is the check.
  Production `createEtaService` refuses the fixture under explicit
  `production`, omitted environment, and `Production`.
- Also refused in production: unmarked plain provider, wrapper delegating to
  the fixture, lying Proxy over the fixture, `Object.create` child of the
  fixture, fixture subclass, and even a Proxy wrapping the genuine Google
  adapter (brand cannot be proxied — fail closed; note for whoever wires
  this: inject the adapter itself, not a wrapper).
- Google adapter: production-branded, honest non-writable markers, accepted
  by a production service. A Google subclass returning fixture-labelled
  results is constructed but its results are refused at call time
  (`provider !== 'google-maps'`), for both ETA and geocode.
- Direct fixture use: construction with `NODE_ENV` unset throws; a
  development-built fixture serves in development, then refuses to serve —
  and refuses reconstruction and production-service wiring — if `NODE_ENV`
  flips to production mid-process.
- Registry: reclassifying `routing_eta` to P2/default-off/Coming Soon,
  dropping it, empty registry, and prototype-inherited reclassification all
  throw; a registry extending the canonical set still resolves with
  `routing_eta` on. Brand functions are not exported from the package index.
- Low notes (trust-boundary, all require the server code itself to do it):
  1. `validateResolvedFlags` alone can be fooled by a registry whose
     `routing_eta` entry is non-enumerable: it returns
     `{routing_eta:false}` in production instead of throwing. The actual
     gates catch it — `isFeatureEnabled` and `assertFeatureEnabled` with the
     same inputs throw `P0_FEATURE_DISABLED_IN_PRODUCTION` — and
     `createEtaService` takes no registry at all. Harden when convenient;
     do not treat `validateResolvedFlags` as a standalone gate.
  2. `provider-brand.js` is importable by direct file path from inside the
     repo (the package `exports` map blocks it for external consumers).
     Anyone who can write server code can already bypass any in-process
     guard; noted for completeness, not a defect to chase.
  3. A branded adapter subclass returning invented data labelled
     `provider:'google-maps'` cannot be detected in-process. Same trust
     boundary as above.

## R5 — unicode money-holder guard: **PASS with low residual**

- Blocked: `Ápex`, Cyrillic `Аpex`/`Apеx`/`Sеeded Health`, Greek `Αpex`,
  Armenian `աpex`, fullwidth, mathematical bold, circled, subscript,
  small-capital, combining-accent and zero-width-joiner spellings,
  `Seeded Health` with non-breaking space, plus all D5 originals and
  punctuation/emoji-only/empty/non-string holders.
- Legitimate accented holders pass (`Café Loom Ltd`, `Łódź Holdings`,
  `Müller GmbH`, `Søren & Co`); `assertPaymentRoute` remains exact
  `Levy & Loom` only; pricing constants unchanged (49500p setup, 7900p/month,
  GBP, no free plan, `apexHoldsCustomerMoney:false`).
- Residual (low): exotic lookalikes outside the confusable map are still
  allowed as holders — Cherokee `Ꭺpex`, Greek capital lambda `Λpex`,
  leetspeak `4pex`/`@pex`. The confusable list can never be exhaustive; the
  load-bearing guard is the exact Levy & Loom route check, which holds.
  Accepted as residual, not returned as a defect.

## What remains before launch (unchanged)

Secure backend/auth + persisted decision state (APEX-014/016); wiring
Maps/ETA + core into the authoritative frontend/server (APEX-045
reconciliation first); Google Maps billing/key founder approval; voice
activation (Groq tap); ServiceM8/Xero + holds/auto-confirm legs proven
APEX-TEST; Android AAB + iOS/TestFlight + real-device tests; then a full
Matrix gate across website/desktop/iOS/Android; then founder
publish/spend/live decisions.

**Verdict: R1–R5 remediation VERIFIED. Core slice PASS (local only) —
previous narrow FAIL lifted. Backend slice PASS (local only). Both slices
cleared for wiring, neither is integrated or live. Overall launch
NOT READY.**
