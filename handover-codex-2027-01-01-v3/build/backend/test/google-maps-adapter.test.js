import assert from 'node:assert/strict';
import test from 'node:test';

import {
  GoogleMapsRoutingAdapter,
  parseGoogleDuration,
} from '../src/routing/google-maps-adapter.js';

// No real Google call is ever made: every test injects a mock fetch.
const NOW = new Date('2026-12-31T12:00:00.000Z');
const DEPARTURE = '2026-12-31T12:30:00.000Z';
const REQUEST = {
  origin: '10 Downing Street, London',
  destination: 'Buckingham Palace, London',
  departureTime: DEPARTURE,
};

function jsonResponse(status, body) {
  return { ok: status >= 200 && status < 300, status, json: async () => body };
}

function routeBody() {
  return {
    routes: [
      { duration: '1860s', staticDuration: '1500s', distanceMeters: 12_400 },
    ],
  };
}

function makeAdapter(fetchImpl, overrides = {}) {
  return new GoogleMapsRoutingAdapter({
    apiKey: 'test-key-not-real',
    fetchImpl,
    now: () => NOW,
    sleep: async () => {},
    retryBaseDelayMs: 0,
    ...overrides,
  });
}

test('parses Google duration strings', () => {
  assert.equal(parseGoogleDuration('1860s'), 1860);
  assert.equal(parseGoogleDuration('90.4s'), 90);
  assert.equal(parseGoogleDuration('1860'), null);
  assert.equal(parseGoogleDuration(1860), null);
  assert.equal(parseGoogleDuration(undefined), null);
});

test('traffic-aware ETA: distance, durations, traffic delay, arrival, attribution', async () => {
  const calls = [];
  const adapter = makeAdapter(async (url, init) => {
    calls.push({ url, init });
    return jsonResponse(200, routeBody());
  });

  const eta = await adapter.getRouteEta(REQUEST);

  assert.equal(eta.provider, 'google-maps');
  assert.equal(eta.distanceMeters, 12_400);
  assert.equal(eta.distanceKm, 12.4);
  assert.equal(eta.durationSeconds, 1860);
  assert.equal(eta.staticDurationSeconds, 1500);
  assert.equal(eta.trafficDelaySeconds, 360);
  assert.equal(eta.trafficAware, true);
  assert.equal(eta.departureTime, DEPARTURE);
  assert.equal(eta.estimatedArrivalTime, '2026-12-31T13:01:00.000Z');
  assert.deepEqual(eta.attribution, {
    provider: 'Google Maps',
    displayText: 'Google Maps',
    required: true,
  });
  assert.equal(eta.cached, false);

  // Request shape: traffic-aware driving route, key in header only.
  assert.equal(calls.length, 1);
  assert.match(calls[0].url, /routes\.googleapis\.com/);
  assert.equal(calls[0].init.headers['X-Goog-Api-Key'], 'test-key-not-real');
  const sent = JSON.parse(calls[0].init.body);
  assert.equal(sent.travelMode, 'DRIVE');
  assert.equal(sent.routingPreference, 'TRAFFIC_AWARE');
  assert.equal(sent.departureTime, DEPARTURE);
  assert.deepEqual(sent.origin, { address: '10 Downing Street, London' });

  // The key never appears in the result.
  assert.ok(!JSON.stringify(eta).includes('test-key-not-real'));
});

test('key is read from GOOGLE_MAPS_API_KEY env when not injected', async () => {
  const previous = process.env.GOOGLE_MAPS_API_KEY;
  process.env.GOOGLE_MAPS_API_KEY = 'env-test-key';
  try {
    let seenKey;
    const adapter = new GoogleMapsRoutingAdapter({
      fetchImpl: async (_url, init) => {
        seenKey = init.headers['X-Goog-Api-Key'];
        return jsonResponse(200, routeBody());
      },
      now: () => NOW,
    });
    assert.equal(adapter.configured, true);
    await adapter.getRouteEta(REQUEST);
    assert.equal(seenKey, 'env-test-key');
  } finally {
    if (previous === undefined) delete process.env.GOOGLE_MAPS_API_KEY;
    else process.env.GOOGLE_MAPS_API_KEY = previous;
  }
});

test('no key: NO_API_KEY failure state and fetch is never called', async () => {
  let fetchCalls = 0;
  const adapter = makeAdapter(
    async () => {
      fetchCalls += 1;
      return jsonResponse(200, routeBody());
    },
    { apiKey: '' },
  );
  assert.equal(adapter.configured, false);
  await assert.rejects(() => adapter.getRouteEta(REQUEST), (e) => e.code === 'NO_API_KEY');
  await assert.rejects(
    () => adapter.geocode('10 Downing Street, London'),
    (e) => e.code === 'NO_API_KEY',
  );
  assert.equal(fetchCalls, 0);
});

test('quota: 429 maps to QUOTA_EXCEEDED with bounded retries', async () => {
  let fetchCalls = 0;
  const adapter = makeAdapter(
    async () => {
      fetchCalls += 1;
      return jsonResponse(429, { error: { status: 'RESOURCE_EXHAUSTED' } });
    },
    { maxRetries: 2 },
  );
  await assert.rejects(
    () => adapter.getRouteEta(REQUEST),
    (e) => e.code === 'QUOTA_EXCEEDED' && e.status === 429,
  );
  assert.equal(fetchCalls, 3); // 1 attempt + 2 retries, then it stops
});

test('no route: empty routes maps to NO_ROUTE without retrying', async () => {
  let fetchCalls = 0;
  const adapter = makeAdapter(async () => {
    fetchCalls += 1;
    return jsonResponse(200, { routes: [] });
  });
  await assert.rejects(() => adapter.getRouteEta(REQUEST), (e) => e.code === 'NO_ROUTE');
  assert.equal(fetchCalls, 1);
});

test('invalid address: provider 400 maps to INVALID_ADDRESS, key not leaked', async () => {
  const adapter = makeAdapter(async () =>
    jsonResponse(400, {
      error: { status: 'INVALID_ARGUMENT', message: 'bad address, key was test-key-not-real' },
    }),
  );
  await assert.rejects(
    () => adapter.getRouteEta(REQUEST),
    (e) => e.code === 'INVALID_ADDRESS' && !e.message.includes('test-key-not-real'),
  );
});

test('auth failure: 403 maps to AUTH_FAILED without retrying', async () => {
  let fetchCalls = 0;
  const adapter = makeAdapter(async () => {
    fetchCalls += 1;
    return jsonResponse(403, { error: { status: 'PERMISSION_DENIED' } });
  });
  await assert.rejects(() => adapter.getRouteEta(REQUEST), (e) => e.code === 'AUTH_FAILED');
  assert.equal(fetchCalls, 1);
});

test('timeout: aborts and retries a bounded number of times', async () => {
  let fetchCalls = 0;
  const adapter = makeAdapter(
    (_url, init) =>
      new Promise((_resolve, reject) => {
        fetchCalls += 1;
        init.signal.addEventListener('abort', () => {
          const error = new Error('aborted');
          error.name = 'AbortError';
          reject(error);
        });
      }),
    { timeoutMs: 100, maxRetries: 1 },
  );
  await assert.rejects(
    () => adapter.getRouteEta(REQUEST),
    (e) => e.code === 'TIMEOUT' && e.retryable === true,
  );
  assert.equal(fetchCalls, 2);
});

test('retry succeeds after a transient 500', async () => {
  let fetchCalls = 0;
  const adapter = makeAdapter(async () => {
    fetchCalls += 1;
    return fetchCalls === 1
      ? jsonResponse(500, { error: { status: 'INTERNAL' } })
      : jsonResponse(200, routeBody());
  });
  const eta = await adapter.getRouteEta(REQUEST);
  assert.equal(eta.durationSeconds, 1860);
  assert.equal(fetchCalls, 2);
});

test('network failure maps to NETWORK_ERROR after bounded retries', async () => {
  let fetchCalls = 0;
  const adapter = makeAdapter(
    async () => {
      fetchCalls += 1;
      throw new Error('socket hang up');
    },
    { maxRetries: 0 },
  );
  await assert.rejects(
    () => adapter.getRouteEta(REQUEST),
    (e) => e.code === 'NETWORK_ERROR',
  );
  assert.equal(fetchCalls, 1);
});

test('cache: second identical request is served without another fetch', async () => {
  let fetchCalls = 0;
  const adapter = makeAdapter(async () => {
    fetchCalls += 1;
    return jsonResponse(200, routeBody());
  });
  const first = await adapter.getRouteEta(REQUEST);
  const second = await adapter.getRouteEta(REQUEST);
  assert.equal(first.cached, false);
  assert.equal(second.cached, true);
  assert.equal(second.durationSeconds, first.durationSeconds);
  assert.equal(fetchCalls, 1);
  assert.equal(adapter.cacheStats().hits, 1);

  // A different destination is a different cache entry.
  await adapter.getRouteEta({ ...REQUEST, destination: 'Tower Bridge, London' });
  assert.equal(fetchCalls, 2);
});

test('failed requests are not cached', async () => {
  let fetchCalls = 0;
  const adapter = makeAdapter(async () => {
    fetchCalls += 1;
    return fetchCalls === 1
      ? jsonResponse(200, { routes: [] })
      : jsonResponse(200, routeBody());
  });
  await assert.rejects(() => adapter.getRouteEta(REQUEST), (e) => e.code === 'NO_ROUTE');
  const eta = await adapter.getRouteEta(REQUEST);
  assert.equal(eta.cached, false);
  assert.equal(fetchCalls, 2);
});

test('geocode success: formatted address, location, place ID, attribution', async () => {
  const adapter = makeAdapter(async () =>
    jsonResponse(200, {
      status: 'OK',
      results: [
        {
          formatted_address: '10 Downing St, London SW1A 2AA, UK',
          place_id: 'ChIJ-example',
          geometry: { location: { lat: 51.5034, lng: -0.1276 } },
        },
      ],
    }),
  );
  const result = await adapter.geocode('10 Downing Street, London');
  assert.equal(result.formattedAddress, '10 Downing St, London SW1A 2AA, UK');
  assert.deepEqual(result.location, { lat: 51.5034, lng: -0.1276 });
  assert.equal(result.placeId, 'ChIJ-example');
  assert.equal(result.attribution.provider, 'Google Maps');
  assert.ok(!JSON.stringify(result).includes('test-key-not-real'));
});

test('geocode failure states: zero results, quota, denied', async () => {
  const cases = [
    ['ZERO_RESULTS', 'INVALID_ADDRESS'],
    ['OVER_QUERY_LIMIT', 'QUOTA_EXCEEDED'],
    ['OVER_DAILY_LIMIT', 'QUOTA_EXCEEDED'],
    ['REQUEST_DENIED', 'AUTH_FAILED'],
    ['INVALID_REQUEST', 'INVALID_ADDRESS'],
  ];
  for (const [status, code] of cases) {
    const adapter = makeAdapter(async () => jsonResponse(200, { status, results: [] }));
    await assert.rejects(
      () => adapter.geocode('Somewhere Unfindable'),
      (e) => e.code === code,
      status,
    );
  }
});

test('invalid origin/destination rejected before any fetch', async () => {
  let fetchCalls = 0;
  const adapter = makeAdapter(async () => {
    fetchCalls += 1;
    return jsonResponse(200, routeBody());
  });
  await assert.rejects(
    () => adapter.getRouteEta({ origin: '', destination: 'York Station' }),
    (e) => e.code === 'INVALID_ADDRESS',
  );
  await assert.rejects(
    () => adapter.getRouteEta({ origin: { lat: 999, lng: 0 }, destination: 'York Station' }),
    (e) => e.code === 'INVALID_ADDRESS',
  );
  assert.equal(fetchCalls, 0);
});

test('constructor bounds timeout and retries', () => {
  const fetchImpl = async () => jsonResponse(200, routeBody());
  assert.throws(() => makeAdapter(fetchImpl, { timeoutMs: 10 }), TypeError);
  assert.throws(() => makeAdapter(fetchImpl, { timeoutMs: 60_000 }), TypeError);
  assert.throws(() => makeAdapter(fetchImpl, { maxRetries: 10 }), TypeError);
  assert.throws(() => makeAdapter(fetchImpl, { maxRetries: -1 }), TypeError);
});
