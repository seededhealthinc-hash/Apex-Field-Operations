# Apex frontend client (local wiring slice)

`api-client.js` — zero-dependency ES module for the PWA/desktop shell
and the Capacitor native shell. Local only; not wired into the live PWA.

- Knows only the API base URL (https, or http on loopback for dev).
  No integration URLs, keys or secrets in client code or config.
- Session/CSRF tokens in memory only — nothing in web storage.
  Web relies on the server's HttpOnly cookie; native passes the
  keychain/keystore token via `setSessionToken()`.
- One decision tap = one `decisionId` idempotency key, reused when
  retrying that tap, so an approval can never send twice.
- Errors surface as `ApexApiError` with server `code`, plain-English
  `message`, and `issues` for blocked approvals (exact line to fix).

```js
import { createApexApiClient } from './api-client.js';

const api = createApexApiClient({ baseUrl: 'https://api.example.co.uk' });
await api.login(email, password);          // cookie set by server (web)
const { quotes } = await api.listQuotes(); // Pending Review, whitelisted
// Approval must carry the exact version from the visible review:
await api.decideQuote(quotes[0].id, {
  type: 'approve',
  reviewedVersion: quotes[0].quoteVersion,
});
```

Tests: `../backend/test/frontend-client.test.js` (bridged to the real
HTTP handler in-process, no network).

Dispatch: `submitDispatch(dispatch, { intakeKey })` — one intakeKey
per submission, reused on retry so a lost response reconciles to the
original job; `getPaymentPlan()` reads the fixed Levy & Loom
£495 + £79/month plan.

Round 5 (APEX-018): acknowledgement identity is exact and required —
decision acks must name the quote and action and embed the quote
with the recorded decision; hold/dispatch/create-hold acks must
match the requested action/quote/slot/routing log. An ack lacking
identity is unknown-outcome carrying the original retry key, never
success. Real server acks and duplicate replays validate through
the HTTP wiring tests.

Round 6 (APEX-018/019): duplicate hold acks are validated against
the recorded history, the server `originalTransition` binding
(transitionId + action + requested alternative slot) and the
original customer-send effect. A contradictory duplicate (e.g.
"duplicate cancel" while the hold is still Confirmed with only a
confirm in history) is unknown-outcome with the original
transitionId, never success. The server refuses contradictory
transitionId reuse with `TRANSITION_ID_CONFLICT` (409, definite —
not unknown outcome).
