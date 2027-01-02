/**
 * Small bounded TTL cache with LRU eviction. Traffic-aware ETAs go stale
 * quickly, so the default TTL is short (60s). Values are structured-cloned
 * in and out so a caller mutating a result cannot poison the cache.
 */
export class TtlCache {
  #entries = new Map();
  #ttlMs;
  #maxEntries;
  #now;
  #hits = 0;
  #misses = 0;

  constructor({ ttlMs = 60_000, maxEntries = 500, now = () => Date.now() } = {}) {
    if (!Number.isFinite(ttlMs) || ttlMs <= 0) throw new TypeError('ttlMs must be positive.');
    if (!Number.isInteger(maxEntries) || maxEntries <= 0) {
      throw new TypeError('maxEntries must be a positive integer.');
    }
    this.#ttlMs = ttlMs;
    this.#maxEntries = maxEntries;
    this.#now = now;
  }

  get(key) {
    const entry = this.#entries.get(key);
    if (!entry) {
      this.#misses += 1;
      return undefined;
    }
    if (entry.expiresAt <= this.#now()) {
      this.#entries.delete(key);
      this.#misses += 1;
      return undefined;
    }
    // Refresh LRU position.
    this.#entries.delete(key);
    this.#entries.set(key, entry);
    this.#hits += 1;
    return structuredClone(entry.value);
  }

  set(key, value) {
    if (this.#entries.has(key)) this.#entries.delete(key);
    this.#entries.set(key, {
      value: structuredClone(value),
      expiresAt: this.#now() + this.#ttlMs,
    });
    while (this.#entries.size > this.#maxEntries) {
      const oldest = this.#entries.keys().next().value;
      this.#entries.delete(oldest);
    }
  }

  clear() {
    this.#entries.clear();
  }

  get size() {
    return this.#entries.size;
  }

  stats() {
    return { hits: this.#hits, misses: this.#misses, size: this.#entries.size };
  }
}
