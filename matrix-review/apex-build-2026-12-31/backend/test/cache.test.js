import assert from 'node:assert/strict';
import test from 'node:test';

import { TtlCache } from '../src/routing/cache.js';

test('cache returns values until TTL expiry, then misses', () => {
  let nowMs = 1_000;
  const cache = new TtlCache({ ttlMs: 60_000, now: () => nowMs });
  cache.set('k', { durationSeconds: 100 });
  assert.deepEqual(cache.get('k'), { durationSeconds: 100 });

  nowMs += 60_001;
  assert.equal(cache.get('k'), undefined);
  assert.deepEqual(cache.stats(), { hits: 1, misses: 1, size: 0 });
});

test('cache is bounded and evicts least-recently-used entries', () => {
  const cache = new TtlCache({ maxEntries: 2 });
  cache.set('a', 1);
  cache.set('b', 2);
  cache.get('a'); // a is now most recently used
  cache.set('c', 3);
  assert.equal(cache.get('b'), undefined);
  assert.equal(cache.get('a'), 1);
  assert.equal(cache.size, 2);
});

test('mutating a returned value cannot poison the cache', () => {
  const cache = new TtlCache();
  cache.set('k', { nested: { value: 1 } });
  const first = cache.get('k');
  first.nested.value = 999;
  assert.equal(cache.get('k').nested.value, 1);
});
