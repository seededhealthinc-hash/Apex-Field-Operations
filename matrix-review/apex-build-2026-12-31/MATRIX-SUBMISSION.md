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
