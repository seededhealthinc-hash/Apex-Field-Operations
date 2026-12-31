/**
 * Outbox delivery worker (APEX-016/017/018) — local slice.
 *
 * The domain layer only ever ENQUEUES (customer sends, Make quote-log,
 * calendar/maps effects, hold messages) in the same transaction as the
 * decision that caused them. This worker is the single place delivery
 * is attempted, through an explicitly injected transport. There is no
 * default/live transport in this slice: constructing a worker without
 * one throws, so nothing can quietly start sending.
 *
 * Honest states (APEX-018): pending -> sending -> delivered | failed |
 * unconfirmed. Definite vs uncertain delivery (round 4):
 *  - DEFINITE failure (safe to retry with backoff, same dedupe/
 *    idempotency key): the transport explicitly returns
 *    { outcome: 'failed' }, or throws an error marked
 *    definiteFailure === true / code 'DEFINITE_FAILURE' — i.e. the
 *    transport knows nothing was delivered. Pre-delivery validation
 *    refusals (unknown kind, secret-shaped payload, Xero send) are
 *    definite non-delivery and fail terminally without retry.
 *  - UNCERTAIN delivery (never auto-retried; durable reconciliation
 *    required): any other thrown error during deliver() — generic
 *    connection loss, timeout, reset — a malformed/missing transport
 *    result, or an explicit { outcome: 'unconfirmed' }. The entry
 *    becomes `unconfirmed` with reconciliationRequired: true.
 *  - Interrupted sending: an entry left in `sending` past its lease
 *    (worker crashed after claiming, before recording an outcome) is
 *    recovered to `unconfirmed`, never silently re-delivered.
 * Reconciliation is explicit, authorised and durable. Round 6
 * (APEX-018): a self-declared actor (including role 'system') and
 * an arbitrary source/reference string are NOT authorisation or
 * provider proof, and never requeue an uncertain delivery.
 * reconcile() now requires a short-lived, single-use capability
 * signed by a server-side ReconciliationAuthority. A capability is
 * issued only for an actor derived from an authenticated principal
 * (or a bound internal system identity) of the entry's own account,
 * only with entry-bound proof (entry id + idempotency key, an
 * outcome-specific definite assertion, a fresh checkedAt after the
 * attempt), and only after an injected provider verifier confirms
 * that proof against the provider. With no authority/verifier
 * configured, reconciliation is unavailable and entries stay
 * `unconfirmed` — this slice is internal-only and is NOT release
 * clearance; no live delivery has been verified. A proved-not-
 * delivered requeue retries with the SAME idempotency key.
 */
import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { ApexError } from '../auth/errors.js';
import { assertNoSecretsInPayload, validateXeroDraftPayload } from './contracts.js';

export const OUTBOX_KINDS = Object.freeze([
  'customer-quote-approved',
  'calendar-event',
  'maps-route',
  'make-quote-log',
  'servicem8-job-push',
  'xero-draft-invoice',
]);

const DEFAULT_SENDING_LEASE_MS = 5 * 60 * 1000;

export class OutboxWorker {
  #store;
  #transport;
  #reconciliationAuthority;
  #now;
  #maxAttempts;
  #baseBackoffMs;
  #sendingLeaseMs;

  constructor({
    store,
    transport,
    reconciliationAuthority = null,
    now = () => new Date(),
    maxAttempts = 5,
    baseBackoffMs = 60_000,
    sendingLeaseMs = DEFAULT_SENDING_LEASE_MS,
  } = {}) {
    if (!store || typeof store.transact !== 'function') {
      throw new TypeError('OutboxWorker requires the secure store.');
    }
    if (!transport || typeof transport.deliver !== 'function') {
      throw new ApexError(
        'TRANSPORT_REQUIRED',
        'OutboxWorker needs an explicitly injected transport. No live transport exists in this local slice, so nothing sends by default.',
        { status: 500 },
      );
    }
    if (!Number.isInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 20) {
      throw new TypeError('maxAttempts must be between 1 and 20.');
    }
    if (!Number.isFinite(sendingLeaseMs) || sendingLeaseMs < 0) {
      throw new TypeError('sendingLeaseMs must be a non-negative number.');
    }
    if (
      reconciliationAuthority !== null &&
      !(reconciliationAuthority instanceof ReconciliationAuthority)
    ) {
      throw new TypeError(
        'reconciliationAuthority must be a ReconciliationAuthority (server-side only).',
      );
    }
    this.#store = store;
    this.#transport = transport;
    this.#reconciliationAuthority = reconciliationAuthority;
    this.#now = now;
    this.#maxAttempts = maxAttempts;
    this.#baseBackoffMs = baseBackoffMs;
    this.#sendingLeaseMs = sendingLeaseMs;
  }

  /**
   * Recover entries stuck in `sending` past their lease to
   * `unconfirmed` (interrupted delivery: outcome unknown, never
   * auto-retried). Returns the recovered entry ids. Fresh `sending`
   * entries (another worker plausibly in flight) are left alone.
   */
  async recoverInterruptedSending({ olderThanMs = this.#sendingLeaseMs } = {}) {
    const nowMs = this.#now().getTime();
    return this.#store.transact((state) => {
      const recovered = [];
      for (const entry of Object.values(state.outbox)) {
        if (entry.status !== 'sending') continue;
        const sinceMs = Date.parse(entry.sendingSince ?? entry.lastAttemptAt ?? '');
        if (Number.isFinite(sinceMs) && nowMs - sinceMs < olderThanMs) continue;
        entry.status = 'unconfirmed';
        entry.nextAttemptAt = null;
        entry.reconciliationRequired = true;
        entry.lastError =
          'Delivery was interrupted while sending; outcome unknown. Reconcile before any retry.';
        entry.sendingSince = null;
        entry.claimId = null;
        recovered.push(entry.id);
      }
      return recovered;
    });
  }

  /**
   * Durable reconciliation of an `unconfirmed` entry (APEX-018,
   * round 6). `outcome` is 'delivered' (proved delivered), 'failed'
   * (proved terminally not delivered, do not retry) or 'pending'
   * (proved NOT delivered, so one retry with the same idempotency
   * key is safe).
   *
   * Authorisation and proof are verified, never self-declared:
   *  - A server-side ReconciliationAuthority must be configured on
   *    this worker; without one reconciliation is unavailable
   *    (internal-only) and the entry stays `unconfirmed`.
   *  - `capability` must be a valid, unexpired, single-use token
   *    signed by that authority, bound to this entry (id, account,
   *    dedupe/idempotency key, attempts), this outcome, this proof
   *    and an actor of the entry's own account. The actor and proof
   *    recorded are taken from the verified capability claims; an
   *    `actor`/`proof` supplied alongside must match the claims
   *    exactly or the call is refused. A bare
   *    `{ actor: { role: 'system' }, proof: { source, reference } }`
   *    with no capability changes nothing.
   *  - Capabilities are issued only after the authority's provider
   *    verifier confirms entry-bound definite evidence (see
   *    ReconciliationAuthority.issueCapability), so a requeue
   *    ('pending') can never be granted on a bare assertion after
   *    connection loss.
   * Only `unconfirmed` entries reconcile: reconciling while
   * `sending`, after `delivered`/`failed`, or twice is refused
   * (409) and leaves state unchanged. A requeue reuses the SAME
   * dedupe/idempotency key.
   */
  async reconcile(entryId, input = {}) {
    const { outcome, reason = null, capability = null } = input ?? {};
    if (!['delivered', 'failed', 'pending'].includes(outcome)) {
      throw new ApexError(
        'RECONCILIATION_OUTCOME_INVALID',
        'Reconciliation outcome must be "delivered", "failed" or "pending" (proved not delivered).',
        { status: 422 },
      );
    }
    if (!this.#reconciliationAuthority) {
      throw new ApexError(
        'RECONCILIATION_NOT_CONFIGURED',
        'Reconciliation is not configured in this build (no server-side ' +
          'reconciliation authority/provider verifier), so the entry stays ' +
          'unconfirmed. Nothing was changed or requeued.',
        { status: 503 },
      );
    }
    const snapshot = await this.#store.read((state) =>
      state.outbox[entryId] ? structuredClone(state.outbox[entryId]) : null,
    );
    if (!snapshot) {
      throw new ApexError('NOT_FOUND', 'Outbox entry not found.', { status: 404 });
    }
    if (snapshot.status !== 'unconfirmed') {
      throw new ApexError(
        'RECONCILIATION_NOT_REQUIRED',
        `That entry is "${snapshot.status}", not unconfirmed; only unconfirmed deliveries are reconciled.`,
        { status: 409 },
      );
    }
    // Throws typed RECONCILIATION_* errors on any forged, expired,
    // wrong-entry, wrong-outcome or mismatched-actor/proof claim.
    const claims = this.#reconciliationAuthority.verifyCapability(capability, {
      entry: snapshot,
      outcome,
      actor: input?.actor ?? null,
      proof: input?.proof ?? null,
    });
    const at = this.#now();
    return this.#store.transact((state) => {
      const entry = state.outbox[entryId];
      if (!entry) {
        throw new ApexError('NOT_FOUND', 'Outbox entry not found.', { status: 404 });
      }
      if (entry.status !== 'unconfirmed') {
        throw new ApexError(
          'RECONCILIATION_NOT_REQUIRED',
          `That entry is "${entry.status}", not unconfirmed; only unconfirmed deliveries are reconciled.`,
          { status: 409 },
        );
      }
      // Re-check binding inside the transaction: a capability is
      // single-use and bound to the attempt count it was issued for.
      if (entry.attempts !== claims.attempts || entry.dedupeKey !== claims.dedupeKey) {
        throw new ApexError(
          'RECONCILIATION_CAPABILITY_STALE',
          'That reconciliation capability no longer matches this entry ' +
            '(attempts/key changed). Nothing was changed.',
          { status: 409 },
        );
      }
      if (
        (entry.reconciliations ?? []).some(
          (record) => record.capabilityNonce === claims.nonce,
        )
      ) {
        throw new ApexError(
          'RECONCILIATION_CAPABILITY_REUSED',
          'That reconciliation capability has already been used. Nothing was changed.',
          { status: 409 },
        );
      }
      const record = {
        outcome,
        reason: typeof reason === 'string' ? reason.slice(0, 500) : null,
        actorId: claims.actor.id,
        actorRole: claims.actor.role,
        actorAccountId: claims.actor.accountId,
        reconciledBy: claims.actor.id,
        proof: structuredClone(claims.proof),
        capabilityNonce: claims.nonce,
        capabilityIssuedAt: claims.issuedAt,
        capabilityExpiresAt: claims.expiresAt,
        proofVerifiedBy: 'provider-verifier',
        attemptsAtReconciliation: entry.attempts,
        idempotencyKey: entry.dedupeKey,
        at: at.toISOString(),
      };
      entry.reconciliation = record;
      entry.reconciliations = [...(entry.reconciliations ?? []), structuredClone(record)];
      entry.reconciliationRequired = false;
      if (outcome === 'delivered') {
        entry.status = 'delivered';
        entry.deliveredAt = entry.deliveredAt ?? at.toISOString();
        entry.nextAttemptAt = null;
        entry.lastError = null;
      } else if (outcome === 'failed') {
        entry.status = 'failed';
        entry.nextAttemptAt = null;
        entry.lastError = record.reason ?? 'Reconciled as failed.';
      } else {
        // Proved not delivered (definite provider evidence verified
        // before the capability was issued): requeue for one retry.
        // The dedupe/idempotency key is unchanged.
        entry.status = 'pending';
        entry.nextAttemptAt = at.toISOString();
        entry.lastError = null;
      }
      return structuredClone(entry);
    });
  }

  /** Attempt every due pending entry once. Returns per-entry outcomes. */
  async runOnce({ limit = 20 } = {}) {
    await this.recoverInterruptedSending();
    const nowMs = this.#now().getTime();
    const dueIds = await this.#store.read((state) =>
      Object.values(state.outbox)
        .filter(
          (entry) =>
            entry.status === 'pending' &&
            (!entry.nextAttemptAt || Date.parse(entry.nextAttemptAt) <= nowMs),
        )
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
        .slice(0, limit)
        .map((entry) => entry.id),
    );
    const outcomes = [];
    for (const id of dueIds) outcomes.push(await this.#attempt(id));
    return outcomes;
  }

  async #attempt(id) {
    const claimId = `claim_${randomUUID()}`;
    const claimed = await this.#store.transact((state) => {
      const entry = state.outbox[id];
      if (!entry || entry.status !== 'pending') return null;
      entry.status = 'sending';
      entry.claimId = claimId;
      entry.sendingSince = this.#now().toISOString();
      entry.attempts += 1;
      entry.lastAttemptAt = entry.sendingSince;
      return structuredClone(entry);
    });
    if (!claimed) return { id, outcome: 'skipped' };

    // Pre-delivery validation: a refusal here is definite
    // non-delivery (nothing was attempted) and terminal — retrying
    // the same payload can never succeed.
    try {
      if (!OUTBOX_KINDS.includes(claimed.kind) && !/^customer-hold-[a-z-]+$/.test(claimed.kind)) {
        throw new ApexError('UNKNOWN_OUTBOX_KIND', `Unknown outbox kind "${claimed.kind}"; refusing to deliver.`, { status: 500 });
      }
      assertNoSecretsInPayload(claimed.payload ?? {});
      if (claimed.kind === 'xero-draft-invoice') validateXeroDraftPayload(claimed.payload);
    } catch (error) {
      return this.#recordOutcome(id, claimId, {
        outcome: 'failed',
        definite: true,
        terminal: true,
        reason: error?.code ?? 'VALIDATION_FAILED',
      });
    }

    let result;
    try {
      result = await this.#transport.deliver({
        id: claimed.id,
        kind: claimed.kind,
        dedupeKey: claimed.dedupeKey,
        idempotencyKey: claimed.dedupeKey,
        entityId: claimed.entityId,
        payload: structuredClone(claimed.payload),
        attempt: claimed.attempts,
      });
    } catch (error) {
      // Only an explicitly definite failure may retry. Generic
      // connection loss / timeout / unknown errors are uncertain:
      // the delivery may already have landed (APEX-018 round 4).
      const definite =
        error?.definiteFailure === true || error?.code === 'DEFINITE_FAILURE';
      result = definite
        ? { outcome: 'failed', definite: true, reason: error?.code ?? 'DEFINITE_FAILURE' }
        : {
            outcome: 'unconfirmed',
            reason:
              'Transport connection lost or outcome unknown; delivery may already have landed. Reconcile before any retry.',
            errorCode: typeof error?.code === 'string' ? error.code : null,
          };
    }
    if (
      result === null ||
      typeof result !== 'object' ||
      !['delivered', 'failed', 'unconfirmed'].includes(result.outcome)
    ) {
      result = {
        outcome: 'unconfirmed',
        reason: 'Transport returned a malformed result; delivery outcome unknown. Reconcile before any retry.',
      };
    } else if (result.outcome === 'failed') {
      // An explicit failed result is the transport stating definite
      // non-delivery; it is the only retryable failure shape.
      result = { ...result, definite: true };
    }
    return this.#recordOutcome(id, claimId, result);
  }

  async #recordOutcome(id, claimId, result) {
    const at = this.#now();
    return this.#store.transact((state) => {
      const entry = state.outbox[id];
      if (!entry) return { id, outcome: 'missing' };
      if (entry.status !== 'sending' || entry.claimId !== claimId) {
        // Recovered/reconciled by someone else while we delivered:
        // never overwrite that durable state with our late outcome.
        return { id, kind: entry.kind, outcome: entry.status, attempts: entry.attempts };
      }
      entry.sendingSince = null;
      entry.claimId = null;
      if (result.outcome === 'delivered') {
        entry.status = 'delivered';
        entry.deliveredAt = at.toISOString();
        entry.nextAttemptAt = null;
        entry.lastError = null;
        entry.reconciliationRequired = false;
      } else if (result.outcome === 'unconfirmed') {
        entry.status = 'unconfirmed';
        entry.nextAttemptAt = null;
        entry.reconciliationRequired = true;
        entry.lastError = result.reason ?? 'unconfirmed';
      } else if (result.terminal === true || entry.attempts >= this.#maxAttempts) {
        entry.status = 'failed';
        entry.nextAttemptAt = null;
        entry.lastError = result.reason ?? 'failed';
      } else {
        entry.status = 'pending';
        entry.nextAttemptAt = new Date(
          at.getTime() + this.#baseBackoffMs * 2 ** (entry.attempts - 1),
        ).toISOString();
        entry.lastError = result.reason ?? 'failed';
      }
      return { id, kind: entry.kind, outcome: entry.status, attempts: entry.attempts };
    });
  }
}

const RECONCILIATION_ROLES = ['owner', 'operative', 'system'];

/** Proof sources that can ever support each outcome (round 6). */
export const RECONCILIATION_PROOF_SOURCES = Object.freeze({
  // Definite non-delivery can only come from the provider's own
  // records for this entry's idempotency key — never from a
  // customer's say-so or an arbitrary reference string.
  pending: Object.freeze(['provider-status-api', 'provider-log', 'provider-delivery-report']),
  failed: Object.freeze(['provider-status-api', 'provider-log', 'provider-delivery-report']),
  delivered: Object.freeze([
    'provider-status-api',
    'provider-log',
    'provider-delivery-report',
    'provider-webhook',
    'customer-confirmation',
  ]),
});

/** The definite assertion proof must carry for each outcome. */
const REQUIRED_ASSERTED_OUTCOME = Object.freeze({
  pending: Object.freeze(['not-delivered']),
  failed: Object.freeze(['failed', 'not-delivered']),
  delivered: Object.freeze(['delivered']),
});

/** Proof must be checked recently, and after the delivery attempt. */
export const RECONCILIATION_PROOF_MAX_AGE_MS = 15 * 60 * 1000;
const RECONCILIATION_CLOCK_SKEW_MS = 5 * 60 * 1000;
const CAPABILITY_TTL_MS = 10 * 60 * 1000;
const CAPABILITY_PREFIX = 'apex_recon_v1';

function cleanEvidenceString(value, max) {
  return typeof value === 'string' && value.trim() !== '' && value.trim().length <= max
    ? value.trim()
    : null;
}

function reconciliationError(code, message, status = 422) {
  return new ApexError(code, `${message} Nothing was changed.`, { status });
}

/**
 * Validate + normalise entry-bound proof for an outcome. Proof must
 * name THIS entry (entryId + idempotencyKey), carry the definite
 * assertion the outcome needs, come from an allowed source, and
 * have been checked fresh (within 15 minutes, not in the future,
 * and not before the delivery attempt it claims to describe).
 */
function normalizeEntryBoundProof(proof, { entry, outcome, now }) {
  const raw = proof !== null && typeof proof === 'object' && !Array.isArray(proof) ? proof : {};
  const source = cleanEvidenceString(raw.source, 100);
  const reference = cleanEvidenceString(raw.reference, 200);
  const assertedOutcome = cleanEvidenceString(raw.assertedOutcome ?? raw.outcome, 32);
  const entryId = cleanEvidenceString(raw.entryId, 200);
  const idempotencyKey = cleanEvidenceString(raw.idempotencyKey, 300);
  if (!source || !reference || !assertedOutcome || !entryId || !idempotencyKey) {
    throw reconciliationError(
      'RECONCILIATION_PROOF_REQUIRED',
      'Reconciliation requires entry-bound provider evidence ' +
        '({ proof: { source, reference, assertedOutcome, entryId, ' +
        'idempotencyKey, checkedAt } }). A bare source/reference cannot ' +
        'requeue or close an unconfirmed delivery.',
    );
  }
  if (entryId !== entry.id || idempotencyKey !== entry.dedupeKey) {
    throw reconciliationError(
      'RECONCILIATION_PROOF_WRONG_ENTRY',
      'That proof is bound to a different outbox entry/idempotency key, ' +
        'so it proves nothing about this delivery.',
      409,
    );
  }
  if (!RECONCILIATION_PROOF_SOURCES[outcome].includes(source)) {
    throw reconciliationError(
      'RECONCILIATION_PROOF_SOURCE_INVALID',
      `Proof source "${source}" cannot support a "${outcome}" reconciliation; ` +
        `allowed: ${RECONCILIATION_PROOF_SOURCES[outcome].join(', ')}.`,
    );
  }
  if (!REQUIRED_ASSERTED_OUTCOME[outcome].includes(assertedOutcome)) {
    throw reconciliationError(
      'RECONCILIATION_PROOF_MISMATCH',
      `Reconciling as "${outcome}" requires proof asserting ` +
        `${REQUIRED_ASSERTED_OUTCOME[outcome].join(' or ')}, but the proof ` +
        `asserts "${assertedOutcome}". Uncertain delivery is never ` +
        'requeued on non-definite evidence.',
      409,
    );
  }
  const checkedAtMs = Date.parse(raw.checkedAt ?? '');
  if (!Number.isFinite(checkedAtMs)) {
    throw reconciliationError(
      'RECONCILIATION_PROOF_INVALID',
      'Proof checkedAt is required and must be a valid timestamp.',
    );
  }
  const nowMs = now.getTime();
  if (checkedAtMs - nowMs > RECONCILIATION_CLOCK_SKEW_MS) {
    throw reconciliationError(
      'RECONCILIATION_PROOF_INVALID',
      'Proof checkedAt is in the future, so it cannot be trusted.',
    );
  }
  if (nowMs - checkedAtMs > RECONCILIATION_PROOF_MAX_AGE_MS) {
    throw reconciliationError(
      'RECONCILIATION_PROOF_STALE',
      'That proof was checked more than 15 minutes ago. Check the ' +
        'provider again and reconcile with fresh evidence.',
      409,
    );
  }
  // Round 7 (APEX-018): causal, attempt-bound evidence only. Proof
  // checked BEFORE the delivery attempt — by any amount — cannot
  // prove that later attempt did not land, so there is no clock-skew
  // allowance across the attempt boundary (a check four minutes
  // before the attempt was previously accepted under the skew). An
  // entry with attempts but no recorded attempt timestamp cannot be
  // bound to proof at all and fails closed.
  const lastAttemptMs = Date.parse(entry.lastAttemptAt ?? '');
  if (!Number.isFinite(lastAttemptMs)) {
    throw reconciliationError(
      'RECONCILIATION_PROOF_INVALID',
      'This entry has no recorded delivery-attempt timestamp, so ' +
        'provider proof cannot be bound to the attempt it claims to ' +
        'describe.',
      409,
    );
  }
  if (checkedAtMs < lastAttemptMs) {
    throw reconciliationError(
      'RECONCILIATION_PROOF_STALE',
      'That proof was checked before the delivery attempt it claims to ' +
        'describe, so it cannot prove this attempt did not land. ' +
        'Check the provider again, after the attempt, and reconcile ' +
        'with that fresh evidence.',
      409,
    );
  }
  return {
    source,
    reference,
    assertedOutcome,
    entryId,
    idempotencyKey,
    checkedAt: new Date(checkedAtMs).toISOString(),
  };
}

function normalizeCapabilityActor(actor, entry) {
  const raw = actor !== null && typeof actor === 'object' && !Array.isArray(actor) ? actor : {};
  // Accept an authenticated principal ({ userId, accountId, role })
  // or an internal system identity ({ id, role: 'system', accountId }).
  // The caller must derive this server-side from authentication —
  // never from a request body. The signed capability is what the
  // worker trusts; this shape alone authorises nothing.
  const id = cleanEvidenceString(raw.id ?? raw.userId, 200);
  const role = cleanEvidenceString(raw.role, 32);
  const accountId = cleanEvidenceString(raw.accountId, 200);
  if (!id || !role || !RECONCILIATION_ROLES.includes(role) || !accountId) {
    throw reconciliationError(
      'RECONCILIATION_ACTOR_REQUIRED',
      'Reconciliation requires an authenticated actor ' +
        '({ id/userId, role: "owner" | "operative" | "system", accountId }) ' +
        'derived server-side from authentication.',
      403,
    );
  }
  if (accountId !== entry.accountId) {
    throw reconciliationError(
      'RECONCILIATION_ACTOR_UNAUTHORIZED',
      'That actor does not belong to this entry account, so it cannot ' +
        'reconcile this delivery (system actors are account-bound too).',
      403,
    );
  }
  return { id, role, accountId };
}

/** Generate a server-side reconciliation secret (store it as a secret). */
export function generateReconciliationSecret() {
  return randomBytes(32).toString('base64url');
}

/**
 * Server-side reconciliation authority (APEX-018 round 6).
 *
 * Internal-only: there is no HTTP route for reconciliation in this
 * slice, the secret must live in server secret storage (never in
 * client code/config), and a capability is issued only after the
 * injected `providerVerifier` confirms the entry-bound proof
 * against the actual provider (e.g. a status lookup by idempotency
 * key returning definite non-delivery). Without a provider
 * verifier, issuance is refused outright — a store-side caller's
 * say-so is not provider proof. Until a real provider verifier is
 * wired and live delivery is verified, this is NOT release
 * clearance and uncertain entries simply stay `unconfirmed`.
 *
 * providerVerifier({ entry, outcome, proof }) must return true or
 * { verified: true } only when the provider's own records prove
 * the asserted outcome for this entry's idempotency key. False,
 * malformed results and throws all refuse issuance.
 */
export class ReconciliationAuthority {
  #secret;
  #providerVerifier;
  #now;
  #ttlMs;

  constructor({ secret, providerVerifier = null, now = () => new Date(), ttlMs = CAPABILITY_TTL_MS } = {}) {
    const secretBytes =
      typeof secret === 'string'
        ? Buffer.from(secret, 'utf8')
        : secret instanceof Uint8Array
          ? Buffer.from(secret)
          : null;
    if (!secretBytes || secretBytes.length < 32) {
      throw new TypeError(
        'ReconciliationAuthority requires a server-side secret of at least 32 bytes.',
      );
    }
    if (providerVerifier !== null && typeof providerVerifier !== 'function') {
      throw new TypeError('providerVerifier must be a function when supplied.');
    }
    if (!Number.isFinite(ttlMs) || ttlMs < 1000 || ttlMs > 60 * 60 * 1000) {
      throw new TypeError('ttlMs must be between 1 second and 1 hour.');
    }
    this.#secret = secretBytes;
    this.#providerVerifier = providerVerifier;
    this.#now = now;
    this.#ttlMs = ttlMs;
  }

  /**
   * Issue a single-use capability for one entry/outcome/proof/actor,
   * after provider verification. `actor` must be derived from an
   * authenticated principal (or bound internal system identity) by
   * server code; `entry` is the stored outbox entry snapshot.
   */
  async issueCapability({ actor, entry, outcome, proof } = {}) {
    if (!['delivered', 'failed', 'pending'].includes(outcome)) {
      throw reconciliationError(
        'RECONCILIATION_OUTCOME_INVALID',
        'Reconciliation outcome must be "delivered", "failed" or "pending".',
      );
    }
    if (
      !entry ||
      typeof entry !== 'object' ||
      typeof entry.id !== 'string' ||
      typeof entry.accountId !== 'string' ||
      typeof entry.dedupeKey !== 'string'
    ) {
      throw reconciliationError(
        'RECONCILIATION_ENTRY_INVALID',
        'A stored outbox entry snapshot is required to issue a capability.',
      );
    }
    if (entry.status !== 'unconfirmed') {
      throw reconciliationError(
        'RECONCILIATION_NOT_REQUIRED',
        `That entry is "${String(entry.status)}", not unconfirmed; only unconfirmed deliveries are reconciled.`,
        409,
      );
    }
    const normalizedActor = normalizeCapabilityActor(actor, entry);
    const normalizedProof = normalizeEntryBoundProof(proof, {
      entry,
      outcome,
      now: this.#now(),
    });
    if (!this.#providerVerifier) {
      throw reconciliationError(
        'RECONCILIATION_VERIFIER_REQUIRED',
        'No provider verifier is configured, so provider proof cannot be ' +
          'checked and no reconciliation capability can be issued. The ' +
          'entry stays unconfirmed (internal-only; not release clearance).',
        503,
      );
    }
    let verdict;
    try {
      verdict = await this.#providerVerifier({
        entry: {
          id: entry.id,
          accountId: entry.accountId,
          kind: entry.kind,
          dedupeKey: entry.dedupeKey,
          idempotencyKey: entry.dedupeKey,
          attempts: entry.attempts,
          lastAttemptAt: entry.lastAttemptAt ?? null,
        },
        outcome,
        proof: structuredClone(normalizedProof),
      });
    } catch {
      verdict = null;
    }
    if (!(verdict === true || (verdict !== null && typeof verdict === 'object' && verdict.verified === true))) {
      throw reconciliationError(
        'RECONCILIATION_PROOF_UNVERIFIED',
        'The provider verifier did not confirm that proof for this entry, ' +
          'so no capability was issued and the entry stays unconfirmed.',
        409,
      );
    }
    const issuedAtMs = this.#now().getTime();
    const claims = {
      v: 1,
      nonce: randomUUID(),
      issuedAt: new Date(issuedAtMs).toISOString(),
      expiresAt: new Date(issuedAtMs + this.#ttlMs).toISOString(),
      actor: normalizedActor,
      entryId: entry.id,
      accountId: entry.accountId,
      dedupeKey: entry.dedupeKey,
      attempts: entry.attempts,
      lastAttemptAt: entry.lastAttemptAt ?? null,
      outcome,
      proof: normalizedProof,
    };
    const payload = Buffer.from(JSON.stringify(claims), 'utf8').toString('base64url');
    const signature = createHmac('sha256', this.#secret)
      .update(`${CAPABILITY_PREFIX}.${payload}`)
      .digest('base64url');
    return `${CAPABILITY_PREFIX}.${payload}.${signature}`;
  }

  /**
   * Verify a capability against the stored entry, requested outcome
   * and any actor/proof supplied alongside it. Returns the verified
   * claims; throws typed RECONCILIATION_* errors otherwise. The
   * worker records actor/proof from these claims only.
   */
  verifyCapability(capability, { entry, outcome, actor = null, proof = null } = {}) {
    if (typeof capability !== 'string' || capability === '') {
      throw reconciliationError(
        'RECONCILIATION_CAPABILITY_REQUIRED',
        'Reconciliation requires a signed capability issued by the ' +
          'server-side reconciliation authority after provider ' +
          'verification. A self-declared actor/proof is not authorisation.',
        403,
      );
    }
    const parts = capability.split('.');
    if (parts.length !== 3 || parts[0] !== CAPABILITY_PREFIX) {
      throw reconciliationError(
        'RECONCILIATION_CAPABILITY_INVALID',
        'That reconciliation capability is malformed.',
        403,
      );
    }
    const expected = createHmac('sha256', this.#secret)
      .update(`${CAPABILITY_PREFIX}.${parts[1]}`)
      .digest();
    let supplied;
    try {
      supplied = Buffer.from(parts[2], 'base64url');
    } catch {
      supplied = Buffer.alloc(0);
    }
    if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
      throw reconciliationError(
        'RECONCILIATION_CAPABILITY_INVALID',
        'That reconciliation capability signature does not verify (forged or wrong authority).',
        403,
      );
    }
    let claims;
    try {
      claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    } catch {
      claims = null;
    }
    if (!claims || typeof claims !== 'object' || claims.v !== 1) {
      throw reconciliationError(
        'RECONCILIATION_CAPABILITY_INVALID',
        'That reconciliation capability payload is malformed.',
        403,
      );
    }
    const nowMs = this.#now().getTime();
    if (!Number.isFinite(Date.parse(claims.expiresAt ?? '')) || Date.parse(claims.expiresAt) <= nowMs) {
      throw reconciliationError(
        'RECONCILIATION_CAPABILITY_EXPIRED',
        'That reconciliation capability has expired. Re-check the provider and issue a fresh one.',
        403,
      );
    }
    if (
      claims.entryId !== entry.id ||
      claims.accountId !== entry.accountId ||
      claims.dedupeKey !== entry.dedupeKey ||
      claims.attempts !== entry.attempts ||
      (claims.lastAttemptAt ?? null) !== (entry.lastAttemptAt ?? null)
    ) {
      throw reconciliationError(
        'RECONCILIATION_CAPABILITY_WRONG_ENTRY',
        'That reconciliation capability was issued for a different entry, ' +
          'account, idempotency key or attempt count.',
        409,
      );
    }
    if (claims.outcome !== outcome) {
      throw reconciliationError(
        'RECONCILIATION_CAPABILITY_OUTCOME_MISMATCH',
        `That capability authorises "${String(claims.outcome)}", not "${outcome}".`,
        409,
      );
    }
    // Re-validate the claimed proof against the entry/outcome/freshness
    // rules at use time as well as issue time.
    const claimedProof = normalizeEntryBoundProof(claims.proof, {
      entry,
      outcome,
      now: this.#now(),
    });
    if (actor !== null && actor !== undefined) {
      const suppliedActor = normalizeCapabilityActor(actor, entry);
      if (
        suppliedActor.id !== claims.actor?.id ||
        suppliedActor.role !== claims.actor?.role ||
        suppliedActor.accountId !== claims.actor?.accountId
      ) {
        throw reconciliationError(
          'RECONCILIATION_ACTOR_MISMATCH',
          'The supplied actor does not match the actor the capability was issued to.',
          403,
        );
      }
    }
    if (proof !== null && proof !== undefined) {
      const suppliedProof = normalizeEntryBoundProof(proof, {
        entry,
        outcome,
        now: this.#now(),
      });
      if (JSON.stringify(suppliedProof) !== JSON.stringify(claimedProof)) {
        throw reconciliationError(
          'RECONCILIATION_PROOF_MISMATCH',
          'The supplied proof does not match the proof the capability was issued for.',
          409,
        );
      }
    }
    return { ...claims, proof: claimedProof };
  }
}
