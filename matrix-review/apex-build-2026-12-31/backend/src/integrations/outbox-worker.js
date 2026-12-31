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
 * unconfirmed. An ambiguous transport outcome (timeout after the
 * request may have landed) becomes `unconfirmed` and is NEVER
 * auto-retried — a human reconciles it, because retrying could send
 * the customer a second quote. Plain failures retry with backoff up
 * to maxAttempts, then `failed`. Every delivery carries the entry's
 * dedupeKey as the idempotency key.
 */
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

export class OutboxWorker {
  #store;
  #transport;
  #now;
  #maxAttempts;
  #baseBackoffMs;

  constructor({ store, transport, now = () => new Date(), maxAttempts = 5, baseBackoffMs = 60_000 } = {}) {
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
    this.#store = store;
    this.#transport = transport;
    this.#now = now;
    this.#maxAttempts = maxAttempts;
    this.#baseBackoffMs = baseBackoffMs;
  }

  /** Attempt every due pending entry once. Returns per-entry outcomes. */
  async runOnce({ limit = 20 } = {}) {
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
    const claimed = await this.#store.transact((state) => {
      const entry = state.outbox[id];
      if (!entry || entry.status !== 'pending') return null;
      entry.status = 'sending';
      entry.attempts += 1;
      entry.lastAttemptAt = this.#now().toISOString();
      return structuredClone(entry);
    });
    if (!claimed) return { id, outcome: 'skipped' };

    let result;
    try {
      if (!OUTBOX_KINDS.includes(claimed.kind) && !/^customer-hold-[a-z-]+$/.test(claimed.kind)) {
        throw new ApexError('UNKNOWN_OUTBOX_KIND', `Unknown outbox kind "${claimed.kind}"; refusing to deliver.`, { status: 500 });
      }
      assertNoSecretsInPayload(claimed.payload ?? {});
      if (claimed.kind === 'xero-draft-invoice') validateXeroDraftPayload(claimed.payload);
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
      result =
        error?.code === 'AMBIGUOUS_DELIVERY' || error?.ambiguous === true
          ? { outcome: 'unconfirmed', reason: 'Transport outcome ambiguous; may already have delivered.' }
          : { outcome: 'failed', reason: error?.code ?? 'TRANSPORT_ERROR' };
    }

    const at = this.#now();
    return this.#store.transact((state) => {
      const entry = state.outbox[id];
      if (!entry) return { id, outcome: 'missing' };
      if (result?.outcome === 'delivered') {
        entry.status = 'delivered';
        entry.deliveredAt = at.toISOString();
        entry.nextAttemptAt = null;
        entry.lastError = null;
      } else if (result?.outcome === 'unconfirmed') {
        // Never auto-retried: retrying could double-send (APEX-018).
        entry.status = 'unconfirmed';
        entry.nextAttemptAt = null;
        entry.lastError = result.reason ?? 'unconfirmed';
      } else if (entry.attempts >= this.#maxAttempts) {
        entry.status = 'failed';
        entry.nextAttemptAt = null;
        entry.lastError = result?.reason ?? 'failed';
      } else {
        entry.status = 'pending';
        entry.nextAttemptAt = new Date(
          at.getTime() + this.#baseBackoffMs * 2 ** (entry.attempts - 1),
        ).toISOString();
        entry.lastError = result?.reason ?? 'failed';
      }
      return { id, kind: entry.kind, outcome: entry.status, attempts: entry.attempts };
    });
  }
}
