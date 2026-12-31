/**
 * Bounded in-memory rate limiter (APEX-014).
 *
 * Fixed window per key. Keys are hashed before storage so the limiter
 * itself never holds email addresses or IPs in clear. The entry map is
 * capped and expired entries are pruned, so an attacker spraying unique
 * keys cannot grow memory without bound. This is a single-process guard;
 * a multi-instance deployment needs the same limits at the edge/shared
 * store (see docs/AUTH-SECURE-PERSISTENCE-DESIGN.md).
 */
import { createHash } from 'node:crypto';
import { ApexError } from './errors.js';

export class RateLimiter {
  #entries = new Map();
  #maxAttempts;
  #windowMs;
  #maxEntries;
  #now;

  constructor(options = {}) {
    if (options === null || typeof options !== 'object' || Array.isArray(options)) {
      throw new TypeError('RateLimiter options must be an object.');
    }
    for (const key of Object.keys(options)) {
      if (!['maxAttempts', 'windowMs', 'maxEntries', 'now'].includes(key)) {
        throw new TypeError(
          `Unknown RateLimiter option "${key}"; refusing to ignore configuration.`,
        );
      }
    }
    const {
      maxAttempts = 5,
      windowMs = 15 * 60 * 1000,
      maxEntries = 10000,
      now = () => Date.now(),
    } = options;
    if (!Number.isInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 1000) {
      throw new TypeError('maxAttempts must be an integer between 1 and 1000.');
    }
    if (!Number.isFinite(windowMs) || windowMs < 1000 || windowMs > 24 * 60 * 60 * 1000) {
      throw new TypeError('windowMs must be between 1 second and 24 hours.');
    }
    if (!Number.isInteger(maxEntries) || maxEntries < 10) {
      throw new TypeError('maxEntries must be an integer of at least 10.');
    }
    this.#maxAttempts = maxAttempts;
    this.#windowMs = windowMs;
    this.#maxEntries = maxEntries;
    this.#now = now;
  }

  #key(rawKey) {
    return createHash('sha256').update(String(rawKey)).digest('hex');
  }

  #prune(nowMs) {
    for (const [key, entry] of this.#entries) {
      if (entry.resetAt <= nowMs) this.#entries.delete(key);
    }
    // Still over capacity: drop the oldest windows first (Map order).
    while (this.#entries.size >= this.#maxEntries) {
      const oldest = this.#entries.keys().next().value;
      if (oldest === undefined) break;
      this.#entries.delete(oldest);
    }
  }

  /** Throws RATE_LIMITED (429) when the key is over its allowance. */
  assertAllowed(rawKey) {
    const nowMs = this.#now();
    const entry = this.#entries.get(this.#key(rawKey));
    if (entry && entry.resetAt > nowMs && entry.count >= this.#maxAttempts) {
      const retryAfterSeconds = Math.max(1, Math.ceil((entry.resetAt - nowMs) / 1000));
      const error = new ApexError(
        'RATE_LIMITED',
        'Too many attempts. Wait a few minutes and try again.',
        { status: 429 },
      );
      error.retryAfterSeconds = retryAfterSeconds;
      throw error;
    }
  }

  recordFailure(rawKey) {
    const nowMs = this.#now();
    const key = this.#key(rawKey);
    const entry = this.#entries.get(key);
    if (!entry || entry.resetAt <= nowMs) {
      this.#prune(nowMs);
      this.#entries.set(key, { count: 1, resetAt: nowMs + this.#windowMs });
    } else {
      entry.count += 1;
    }
  }

  recordSuccess(rawKey) {
    this.#entries.delete(this.#key(rawKey));
  }

  get size() {
    return this.#entries.size;
  }
}
