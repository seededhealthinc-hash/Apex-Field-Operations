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
 * Reconciliation is explicit, authorised and durable (round 5):
 * reconcile() requires an identified actor (owner/operator of the
 * entry's account, or system) plus auditable provider evidence
 * (proof source + reference) for delivered / failed / provably-not-
 * delivered (back to pending for one retry with the SAME
 * idempotency key). Absent proof never requeues.
 */
import { randomUUID } from 'node:crypto';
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
  #now;
  #maxAttempts;
  #baseBackoffMs;
  #sendingLeaseMs;

  constructor({
    store,
    transport,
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
    this.#store = store;
    this.#transport = transport;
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
   * round 5). `outcome` is 'delivered' (proved delivered), 'failed'
   * (proved terminally not delivered, do not retry) or 'pending'
   * (proved NOT delivered, so one retry with the same idempotency
   * key is safe).
   *
   * Reconciliation is an authorised, auditable act — never a bare
   * assertion. Every outcome requires:
   *  - an actor: { id, role, accountId } with role 'owner' or
   *    'operator' for the entry's own account, or role 'system'
   *    (the provider-integration reconciler). Aliases accepted:
   *    actorId/reconciledBy for id, actorRole for role.
   *  - provider evidence: proof { source, reference, checkedAt? }
   *    naming where the proof came from (e.g. 'provider-log',
   *    'provider-status-api', 'customer-confirmation') and the
   *    provider message/reference id checked. Aliases:
   *    proofReference + proofSource. A proof carrying an
   *    assertedOutcome that disagrees with `outcome` is refused.
   * Missing/unauthorised actor or missing proof is refused with a
   * typed error and changes nothing — in particular a proved-not-
   * delivered requeue ('pending') can never be granted on absent
   * proof, so a second delivery attempt after connection loss
   * requires evidence of definite non-delivery first. The actor,
   * proof and outcome are recorded durably on the entry
   * (`reconciliation` latest + `reconciliations` audit history).
   * Only `unconfirmed` entries reconcile: reconciling while
   * `sending`, after `delivered`/`failed`, or twice is refused
   * (409) and leaves state unchanged. A requeue reuses the SAME
   * dedupe/idempotency key, so if the original delivery later turns
   * out to have landed, the provider-side idempotency key prevents
   * a duplicate effect.
   */
  async reconcile(entryId, input = {}) {
    const { outcome, reason = null } = input ?? {};
    if (!['delivered', 'failed', 'pending'].includes(outcome)) {
      throw new ApexError(
        'RECONCILIATION_OUTCOME_INVALID',
        'Reconciliation outcome must be "delivered", "failed" or "pending" (proved not delivered).',
        { status: 422 },
      );
    }
    const actor = normalizeReconciliationActor(input);
    const proof = normalizeReconciliationProof(input, outcome, this.#now());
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
      if (actor.role !== 'system' && actor.accountId !== entry.accountId) {
        throw new ApexError(
          'RECONCILIATION_ACTOR_UNAUTHORIZED',
          'That actor is not authorised to reconcile this account deliveries.',
          { status: 403 },
        );
      }
      const record = {
        outcome,
        reason: typeof reason === 'string' ? reason.slice(0, 500) : null,
        actorId: actor.id,
        actorRole: actor.role,
        actorAccountId: actor.accountId,
        // Back-compat display field; the authoritative identity is
        // actorId/actorRole above, always present now.
        reconciledBy: actor.id,
        proof,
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
        // Proved not delivered: requeue for one retry. The dedupe/
        // idempotency key is unchanged, so a late-landing original
        // and this retry cannot both take effect provider-side.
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

const RECONCILIATION_ROLES = ['owner', 'operator', 'system'];

function cleanEvidenceString(value, max) {
  return typeof value === 'string' && value.trim() !== '' && value.trim().length <= max
    ? value.trim()
    : null;
}

/** Round 5: reconciliation needs an identified, authorised actor. */
function normalizeReconciliationActor(input) {
  const raw = input?.actor ?? {};
  const id = cleanEvidenceString(raw.id ?? input?.actorId ?? input?.reconciledBy, 200);
  const role = cleanEvidenceString(raw.role ?? input?.actorRole ?? input?.role, 32);
  const accountId = cleanEvidenceString(
    raw.accountId ?? input?.actorAccountId ?? input?.accountId,
    200,
  );
  if (!id || !role || !RECONCILIATION_ROLES.includes(role)) {
    throw new ApexError(
      'RECONCILIATION_ACTOR_REQUIRED',
      'Reconciliation requires an identified actor with an authorised role ' +
        '({ actor: { id, role: "owner" | "operator" | "system", accountId } }). ' +
        'Nothing was changed.',
      { status: 422 },
    );
  }
  if (role !== 'system' && !accountId) {
    throw new ApexError(
      'RECONCILIATION_ACTOR_REQUIRED',
      'Reconciliation by an owner/operator requires the actor accountId so it ' +
        'can be checked against the entry account. Nothing was changed.',
      { status: 422 },
    );
  }
  return { id, role, accountId };
}

/** Round 5: reconciliation needs auditable provider evidence. */
function normalizeReconciliationProof(input, outcome, now) {
  const raw = input?.proof ?? {};
  const source = cleanEvidenceString(raw.source ?? input?.proofSource, 100);
  const reference = cleanEvidenceString(raw.reference ?? input?.proofReference, 200);
  if (!source || !reference) {
    throw new ApexError(
      'RECONCILIATION_PROOF_REQUIRED',
      'Reconciliation requires provider evidence ' +
        '({ proof: { source, reference } } naming where delivery was checked ' +
        'and the provider reference). A bare assertion cannot requeue or ' +
        'close an unconfirmed delivery. Nothing was changed.',
      { status: 422 },
    );
  }
  const asserted = raw.assertedOutcome ?? raw.outcome ?? null;
  if (asserted !== null && asserted !== outcome) {
    throw new ApexError(
      'RECONCILIATION_PROOF_MISMATCH',
      `The proof asserts "${String(asserted)}" but reconciliation outcome is ` +
        `"${outcome}"; refusing to record contradictory evidence. Nothing was changed.`,
      { status: 422 },
    );
  }
  let checkedAt = null;
  if (raw.checkedAt !== undefined && raw.checkedAt !== null) {
    const ms = Date.parse(raw.checkedAt);
    if (!Number.isFinite(ms) || ms - now.getTime() > 5 * 60 * 1000) {
      throw new ApexError(
        'RECONCILIATION_PROOF_INVALID',
        'Proof checkedAt must be a valid past timestamp. Nothing was changed.',
        { status: 422 },
      );
    }
    checkedAt = new Date(ms).toISOString();
  }
  return { source, reference, checkedAt, assertedOutcome: asserted };
}
