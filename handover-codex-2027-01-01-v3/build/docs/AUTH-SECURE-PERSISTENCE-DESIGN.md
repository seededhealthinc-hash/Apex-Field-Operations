# Apex Auth + Secure Persistence — Design (APEX-014/016)

**Local slice, 31 Dec 2026. Design + code + tests only. Nothing live, no
spend, no production change, nothing published.** Implementation:
`backend/src/auth/`, `backend/src/persistence/`, `backend/src/domain/`,
`backend/src/server/`, `frontend/api-client.js`. Tests:
`backend/test/auth-persistence.test.js`, `http-wiring.test.js`,
`frontend-client.test.js`.

## Problem being replaced

Today (INVENTORY.md): settings + rate card in `localStorage` on one
device, a manual Make webhook URL pasted into the page and stored on the
device, no server identity, no ownership check beyond customer ID +
Pending Review. SPEC31 already called localStorage testing-only.
APEX-014 acceptance: authenticated identity, ownership check on every
quote/hold/rate-card access, secrets server-side only,
revocation/rate-limit, webhook URL never in page/localStorage.

## Identity model

- **Account** = one tradesperson business (1–5 people, matching the
  product's 1–5 operatives). **User** belongs to exactly one account.
- **Roles:** `owner` (settings, rate card, invites, everything) and
  `operative` (quotes, decisions, holds; read settings/rate card).
  No viewer/admin roles until a requirement exists.
- **Provisioning, not public sign-up.** Apex is paid (£495 + £79/month
  via Levy & Loom; Apex never holds customer money, never Stripe).
  Accounts are provisioned after payment/onboarding
  (`ApexService.provisionAccount`). The HTTP register route is closed by
  default and cannot be enabled in production; it exists for local
  development only. Operatives join by owner invite: one-time token
  (shown once, stored hashed, 72h expiry, single-use), 5-person cap
  counting pending invites.
- **Passwords:** scrypt (N=32768, r=8, p=1, 64-byte key, 16-byte salt),
  versioned stored format, constant-time verify, stored-parameter
  bounds so a tampered record cannot DoS verification. Policy: 12–128
  chars, no composition theatre, not the email local-part. Plaintext is
  never stored/logged/returned. Unknown-email logins verify against a
  dummy hash and return the identical error as a wrong password (no
  enumeration). Login rate limit: 5 failures / 15 min per email+IP,
  hashed limiter keys, bounded memory.
- **Sessions:** opaque 256-bit tokens (`apex_sess_…`), only the SHA-256
  hash is stored. Absolute expiry 14 days, idle expiry 48h (sliding,
  throttled writes), max 5 concurrent sessions per user (oldest
  revoked), fresh token per login, all sessions revoked on password
  change (fresh one issued), account suspension revokes everything and
  blocks login. `credentialVersion` binds sessions to the password
  generation, so a password change kills even a session minted in a
  race.
- **Transport:** web/PWA = HttpOnly cookie (`SameSite=Lax`, `Secure` in
  production) + CSRF header on mutations (token derived server-side
  from the session hash, held in client memory, origin allowlist
  checked). Native = `Authorization: Bearer`, token in OS
  keychain/keystore only. CORS is an exact-origin allowlist, never `*`.

## Ownership + authorisation

Every domain method takes the authenticated principal and scopes by
`accountId`. Cross-account ids return the same 404 as missing ids
(quotes, holds, decisions, revisions, outbox, settings, rate card), so
records cannot be probed across tradespeople. Client-supplied
`accountId` / `status` / `totalPence` / `decisionState` / `webhookUrl`
fields are rejected outright (422), not silently trusted. Quote lists
are whitelisted (APEX-015): no customer email/phone/full address;
detail (own account only) carries contact details.

## Persisted decisions (APEX-016)

`decideQuote` runs core `applyDecision` against the **stored** quote
(never a client-supplied one) inside one store transaction that commits
decision state + quote status + outbox entry + audit row together, or
nothing. Serialised transactions make concurrent double-taps safe:
exactly one applies, the rest are duplicates, exactly one customer send
is enqueued. Blocked approvals (incomplete price) persist nothing and
do not consume the `decisionId`, so fix-price-then-retry with the same
key works. Product rule on top of core: only **Approve** enqueues a
customer send; needs-a-change and reject send the customer nothing
(matrix APEX-016). Holds get the same treatment with a client
`transitionId` idempotency key.

**Outbox, honestly labelled:** entries are `pending` with a dedupe key
(`quote-decision:{quoteId}:{decisionId}`), attempt count and timestamps.
Nothing in this slice sends. The future delivery worker (Make/email)
must claim entries, send with the dedupe key as its idempotency key,
resolve the recipient from the stored customer record at delivery time,
and record `sent`/`no_email`/`failed`/`unconfirmed` (APEX-018) — never
fake "sent".

## Persistence

One versioned state document (`schemaVersion: 1`, monotonic `revision`)
mutated only via serialised `transact()` on a deep clone; a throwing
mutator commits nothing; no-op transactions (duplicates/blocked) write
nothing. Backends:

- **MemoryStore** — explicit development/test only.
- **EncryptedFileStore** — AES-256-GCM envelope (random IV, AAD binds
  format/schema), atomic tmp+rename, `0600` file / `0700` directory,
  fsync file + directory. Plaintext persistence is never offered.
  Corrupt file / wrong key fails closed at startup and is never
  overwritten with empty state.
- **Factory fails closed** (same environment rules as feature flags):
  production — including omitted environment — requires encrypted file
  + `APEX_DATA_ENCRYPTION_KEY` (32 bytes base64/hex, server secret
  manager only); a file path without a key is refused everywhere.

Audit log rows (actor, action, entity, outcome, time) commit in the
same transaction; no secrets or customer contact details in audit rows.

### Honest limits / production target

The file store is single-process: right for local dev and a
single-instance pilot, **not** multi-instance production. The service
only uses `read()`/`transact()`, so the production swap is contained:
Postgres (or equivalent) with tables per collection, unique constraints
on `users.email`, `outbox.dedupe_key`, `quotes(id)` +
`processed_decision_ids`, row locks (`SELECT … FOR UPDATE`) on the
quote/hold row during a decision, and the same audit/outbox-in-one-
transaction rule. Rate limiting likewise moves to a shared store/edge
when there is more than one instance. Key rotation: envelope version
field is the seam — decrypt-old/encrypt-new migration job, never a
silent fallback. Backups: encrypted file + key held separately;
restore drill before launch; retention/deletion/export process still
needs specifying (INVENTORY §4) before store privacy labels are final.

## Secrets inventory (server-side only, names only)

`APEX_DATA_ENCRYPTION_KEY`, `APEX_STATE_FILE`, Make webhook URLs
(core/approval/holds/rate-card), `GOOGLE_MAPS_API_KEY`,
`TRANSCRIBE_API_KEY`/Groq, Levy & Loom callback secret. None of these
appear in frontend code, API responses, logs or this repo slice; the
frontend client knows only the API base URL and holds tokens in memory.

## What this does not do yet

No live deployment, no Make/email delivery worker, no password-reset
email flow (design: single-use hashed token like invites, 1h expiry,
revoke sessions on reset — build with the delivery worker), no MFA
(offer TOTP/passkeys post-launch; owner accounts first), no
multi-instance store, no data export/deletion endpoints. Each is named
so Matrix does not have to discover it.
