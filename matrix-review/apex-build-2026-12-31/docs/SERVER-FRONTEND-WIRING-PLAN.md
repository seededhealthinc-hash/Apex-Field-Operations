# Apex Server/Frontend Wiring Plan (local slice, 31 Dec 2026)

**Plan + safe local code only. No live wiring, no deploy, no publish, no
merge, GitHub PR3 untouched.** Code landed locally: `backend/src/server/
http-app.js` (framework-free handler + loopback-only `node:http`
adapter), `backend/src/domain/apex-service.js`, `frontend/api-client.js`.
The live PWA (`apex-deploy-2026-12-30/app/index.html`) and the three
divergent server copies were **not** modified.

## Prerequisite: APEX-045 first

Nothing wires into production until one authoritative frontend + one
server version are named (repo/branch/commit, deployed hash matches,
stale copies archived). Wiring order below assumes that reconciliation
has picked the target; every step is then a small, reviewable change
against that one codebase, with the local tests in this folder ported
alongside.

## API surface (implemented locally, all JSON, no-store, security headers)

| Route | Auth | Purpose |
|---|---|---|
| `GET /health` | none | liveness only, no version/config leak |
| `POST /auth/login` | none (rate-limited) | session cookie + CSRF token (+ token for native keychain) |
| `POST /auth/register` | closed by default; local-dev only, refused in production | provisioning stand-in |
| `POST /auth/accept-invite` | invite token | operative joins, sets password |
| `POST /auth/logout` / `revoke-sessions` / `change-password` | session (+CSRF if cookie) | revocation paths |
| `GET /me` | session | principal + fresh CSRF token after reload |
| `POST /invites` | owner | invite operative (token shown once) |
| `GET/PUT /settings`, `GET/PUT /rate-card` | session / owner-write | APEX-013/012 server-side per account |
| `POST /quotes`, `GET /quotes?status=`, `GET /quotes/:id` | session | create Pending Review; whitelisted list (APEX-015) |
| `PUT /quotes/:id/lines` | session | revise while Pending/Change Requested |
| `POST /quotes/:id/decision` | session | APEX-016 persisted idempotent decision |
| `POST /holds`, `GET /holds`, `POST /holds/:id/decision` | session | persisted holds, idempotent transitions |
| `GET /outbox` | session | own pending customer sends (delivery worker separate) |

Still to wire behind the same auth/ownership layer, in order: ETA/route
endpoint delegating to `backend/` routing service (flag-enforced,
Maps key server-side, attribution returned), `/transcribe` (Groq key
server-side, size/type limits, no audio/transcript in logs), dispatch
intake → Make core scenario (webhook server-side, `intake_key` dedupe),
outbox delivery worker → Make approval/holds scenarios, Levy & Loom
checkout/portal + signed callback → account provisioning/suspension.

## Frontend wiring (existing tabs → API)

1. **Boot:** `GET /me` (cookie) → signed-in shell or sign-in screen.
   CSRF token kept in memory (`frontend/api-client.js` does this).
   Native shell: read token from keychain/keystore →
   `client.setSessionToken(...)`; never web storage.
2. **Dispatch:** submit → `POST /quotes` (later: intake endpoint).
   Voice/type paths unchanged; transcript edits are what submit.
   Offline: preserve input, send nothing, honest banner (APEX-048);
   no offline queue of customer data until encrypted-queue design.
3. **Quotes:** `GET /quotes` (Pending Review default) → detail
   `GET /quotes/:id`; Approve / Needs a change / Reject →
   `client.decideQuote(id, {type, note})` — one `decisionId` per tap,
   reused on retry of that tap; buttons disabled while in flight;
   duplicate/blocked responses shown plainly (blocked issues name the
   exact line to fix).
4. **Holds:** `GET /holds`; Confirm / Offer next slot / Cancel →
   `client.decideHold(...)` with the same idempotency pattern.
5. **Route:** replace Leaflet pilot pin with server ETA endpoint +
   Google Maps display once billing/key approved (founder gate);
   attribution shown; failure state honest, tabs still work.
6. **Settings:** load/save via `/settings` + `/rate-card`; **delete**
   the webhook URL field and all `localStorage` settings/rate-card
   reads. One-time migration: after first sign-in, if legacy
   `apex_settings` exists, offer "import my settings from this device"
   → validate → `PUT` → then remove the local copy (including any
   stored webhook URL). Never import a webhook URL to the server.
7. **Sign-out / session expiry:** 401 → clear in-memory tokens, back to
   sign-in, preserve unsent form input where safe.

## Server wiring

- Single Node ≥20 process to start (zero new dependencies): handler
  behind the host's TLS terminator; `allowNonLoopback` only as part of
  the approved deploy, with `environment: 'production'`, exact
  `allowedOrigins`, `APEX_STATE_FILE` on a persistent volume +
  `APEX_DATA_ENCRYPTION_KEY` from the host secret manager.
- Env (names only): `NODE_ENV`, `APEX_STATE_FILE`,
  `APEX_DATA_ENCRYPTION_KEY`, `APEX_ALLOWED_ORIGINS`, Make webhook
  URLs, `GOOGLE_MAPS_API_KEY`, `TRANSCRIBE_API_KEY`, Levy & Loom
  secrets. Startup fails closed if production secrets are missing.
- Outbox worker: separate loop/process claiming `pending` entries,
  sending via Make with the dedupe key, recording honest send states
  (APEX-018), bounded retries with backoff, dead-letter after N tries
  surfaced in-app — never silent.
- Logging: structured, ids + outcomes only; never passwords, tokens,
  webhook URLs, customer email/phone, transcripts, or upstream bodies.
- Rollback: previous server version + state-file backup; decisions are
  append-only in effect (outbox dedupe), so rollback cannot double-send.

## Verification before any live step (Matrix gate)

Port `backend/test/auth-persistence.test.js`, `http-wiring.test.js`,
`frontend-client.test.js` against the authoritative codebase; add
APEX-TEST end-to-end (provision → quote → approve → one customer email
→ repeat sends none) and cross-account negative tests on
website/desktop/iOS/Android; confirm no webhook URL or token in page
source, web storage, or network payloads from the client.
