import assert from 'node:assert/strict';
import test from 'node:test';

import {
  GoogleMapsRoutingAdapter,
  ROUTING_RESPONSE_LIMITS,
  buildRouteEta,
  parseGoogleDuration,
} from '../src/routing/google-maps-adapter.js';
import { RoutingError } from '../src/routing/errors.js';
import {
  featureFlagsFromEnv,
  resolveFeatureFlags,
  validateFeatureRegistry,
} from '../src/feature-flags.js';

// Matrix PR3 (GPT) FAILED findings, backend half:
//  3. Maps adapter picked the first geocode result, accepted partial
//     matches / out-of-range coordinates, and let huge durations throw
//     a raw RangeError; route geometry was neither requested nor returned.
//  4. Feature-flag env reading was not own-key / strict about unknown
//     names, so P0 could be talked off outside production naming.
// No real Google call is ever made: every test injects a mock fetch.

const NOW = new Date('2026-12-31T12:00:00.000Z');
const REQUEST = {
  origin: '10 Downing Street, London',
  destination: 'Buckingham Palace, London',
  departureTime: '2026-12-31T12:30:00.000Z',
};

function jsonResponse(status, body) {
  return { ok: status >= 200 && status < 300, status, json: async () => body };
}

function makeAdapter(fetchImpl, overrides = {}) {
  return new GoogleMapsRoutingAdapter({
    apiKey: 'test-key-not-real',
    fetchImpl,
    now: () => NOW,
    sleep: async () => {},
    retryBaseDelayMs: 0,
    maxRetries: 0,
    ...overrides,
  });
}

function geocodeBody(results) {
  return { status: 'OK', results };
}

function place(overrides = {}) {
  return {
    formatted_address: '10 Downing St, London SW1A 2AA, UK',
    place_id: 'ChIJ-example',
    geometry: { location: { lat: 51.5034, lng: -0.1276 } },
    ...overrides,
  };
}

const isTypedInvalidAddress = (e) =>
  e instanceof RoutingError && e.code === 'INVALID_ADDRESS';
const isTypedInvalidResponse = (e) =>
  e instanceof RoutingError &&
  e.code === 'INVALID_RESPONSE' &&
  !(e instanceof RangeError);

// --- PR3-3: geocode disambiguation -------------------------------------

test('PR3-3: multiple geocode results are a typed invalid, never first-picked', async () => {
  let fetchCalls = 0;
  const adapter = makeAdapter(async () => {
    fetchCalls += 1;
    return jsonResponse(
      200,
      geocodeBody([
        place(),
        place({
          formatted_address: '10 Downing Street, Manchester, UK',
          place_id: 'ChIJ-other',
          geometry: { location: { lat: 53.4808, lng: -2.2426 } },
        }),
      ]),
    );
  });
  await assert.rejects(
    () => adapter.geocode('10 Downing Street'),
    (e) => isTypedInvalidAddress(e) && /more than one place/.test(e.message),
  );
  // Ambiguity is not cached as a place: asking again asks the provider.
  await assert.rejects(() => adapter.geocode('10 Downing Street'), isTypedInvalidAddress);
  assert.equal(fetchCalls, 2);
});

test('PR3-3: partial-match geocode is a typed invalid, not a pin', async () => {
  const adapter = makeAdapter(async () =>
    jsonResponse(200, geocodeBody([place({ partial_match: true })])),
  );
  await assert.rejects(
    () => adapter.geocode('10 Downing Street, London'),
    (e) => isTypedInvalidAddress(e) && /partially matches/.test(e.message),
  );

  // partial_match: false is the normal exact match and still resolves.
  const exact = makeAdapter(async () =>
    jsonResponse(200, geocodeBody([place({ partial_match: false })])),
  );
  const result = await exact.geocode('10 Downing Street, London');
  assert.equal(result.placeId, 'ChIJ-example');

  // A non-boolean partial_match is an unreadable response.
  const malformed = makeAdapter(async () =>
    jsonResponse(200, geocodeBody([place({ partial_match: 'yes' })])),
  );
  await assert.rejects(
    () => malformed.geocode('10 Downing Street, London'),
    isTypedInvalidResponse,
  );
});

test('PR3-3: geocode coordinates must be finite and in range', async () => {
  const badLocations = [
    { lat: 90.0001, lng: 0 },
    { lat: -90.0001, lng: 0 },
    { lat: 999, lng: 0 },
    { lat: 0, lng: 180.0001 },
    { lat: 0, lng: -180.0001 },
    { lat: 0, lng: -999 },
    { lat: Number.NaN, lng: 0 },
    { lat: 0, lng: Number.NaN },
    { lat: Number.POSITIVE_INFINITY, lng: 0 },
    { lat: 0, lng: Number.NEGATIVE_INFINITY },
    { lat: '51.5034', lng: -0.1276 },
    { lat: 51.5034 },
    {},
    null,
  ];
  for (const location of badLocations) {
    const adapter = makeAdapter(async () =>
      jsonResponse(200, geocodeBody([place({ geometry: { location } })])),
    );
    await assert.rejects(
      () => adapter.geocode('10 Downing Street, London'),
      isTypedInvalidResponse,
      JSON.stringify(location),
    );
  }
  // Range edges themselves are valid coordinates.
  for (const location of [
    { lat: 90, lng: 180 },
    { lat: -90, lng: -180 },
    { lat: 0, lng: 0 },
  ]) {
    const adapter = makeAdapter(async () =>
      jsonResponse(200, geocodeBody([place({ geometry: { location } })])),
    );
    const result = await adapter.geocode('Edge Case Place');
    assert.deepEqual(result.location, location);
  }
});

test('PR3-3: geocode OK with no/malformed results is a typed invalid response', async () => {
  const bodies = [
    geocodeBody([]),
    { status: 'OK' },
    geocodeBody([null]),
    geocodeBody(['10 Downing Street']),
    geocodeBody([place({ formatted_address: '' })]),
    geocodeBody([place({ formatted_address: 42 })]),
    geocodeBody([place({ place_id: 42 })]),
    geocodeBody([place({ geometry: undefined })]),
  ];
  for (const body of bodies) {
    const adapter = makeAdapter(async () => jsonResponse(200, body));
    await assert.rejects(
      () => adapter.geocode('10 Downing Street, London'),
      isTypedInvalidResponse,
      JSON.stringify(body),
    );
  }
});

// --- PR3-3: bounded finite durations/distances, no raw RangeError ------

test('PR3-3: parseGoogleDuration bounds finite durations', () => {
  assert.equal(parseGoogleDuration('0s'), 0);
  assert.equal(parseGoogleDuration('1860s'), 1860);
  assert.equal(
    parseGoogleDuration(`${ROUTING_RESPONSE_LIMITS.maxDurationSeconds}s`),
    ROUTING_RESPONSE_LIMITS.maxDurationSeconds,
  );
  for (const bad of [
    '-5s',
    `${ROUTING_RESPONSE_LIMITS.maxDurationSeconds + 1}s`,
    '999999999999s',
    '999999999999999999999999999999s', // Number() -> huge/Infinity territory
    'Infinitys',
    'NaNs',
    '1e9s',
    '',
    's',
    null,
    Number.POSITIVE_INFINITY,
  ]) {
    assert.equal(parseGoogleDuration(bad), null, String(bad));
  }
});

test('PR3-3: huge/malformed route durations are typed, never RangeError', async () => {
  const badRoutes = [
    { duration: '999999999999s', distanceMeters: 1000 },
    { duration: '999999999999999999999999s', distanceMeters: 1000 },
    { duration: '-60s', distanceMeters: 1000 },
    { duration: '1860s', staticDuration: '999999999999s', distanceMeters: 1000 },
    { duration: '1860s', staticDuration: 'soon', distanceMeters: 1000 },
    { duration: '1860s', staticDuration: null, distanceMeters: 1000 },
    { distanceMeters: 1000 },
    { duration: 1860, distanceMeters: 1000 },
    { duration: '1860s', distanceMeters: -1 },
    { duration: '1860s', distanceMeters: Number.NaN },
    { duration: '1860s', distanceMeters: Number.POSITIVE_INFINITY },
    { duration: '1860s', distanceMeters: '12400' },
    {
      duration: '1860s',
      distanceMeters: ROUTING_RESPONSE_LIMITS.maxDistanceMeters + 1,
    },
    null,
    'route',
  ];
  for (const route of badRoutes) {
    const adapter = makeAdapter(async () => jsonResponse(200, { routes: [route] }));
    await assert.rejects(
      () => adapter.getRouteEta(REQUEST),
      isTypedInvalidResponse,
      JSON.stringify(route),
    );
  }
  // Missing routes array is unreadable; empty array is honestly no route.
  const noRoutes = makeAdapter(async () => jsonResponse(200, {}));
  await assert.rejects(() => noRoutes.getRouteEta(REQUEST), isTypedInvalidResponse);
  const empty = makeAdapter(async () => jsonResponse(200, { routes: [] }));
  await assert.rejects(
    () => empty.getRouteEta(REQUEST),
    (e) => e instanceof RoutingError && e.code === 'NO_ROUTE',
  );
});

test('PR3-3: buildRouteEta itself refuses unbounded values without RangeError', () => {
  const base = {
    provider: 'google-maps',
    origin: { type: 'address', address: 'A Street' },
    destination: { type: 'address', address: 'B Street' },
    departureTime: NOW,
    durationSeconds: 1860,
    staticDurationSeconds: 1500,
    distanceMeters: 12_400,
    attribution: { provider: 'Google Maps', displayText: 'Google Maps', required: true },
  };
  assert.equal(buildRouteEta(base).routeGeometry, null);
  for (const bad of [
    { durationSeconds: Number.POSITIVE_INFINITY },
    { durationSeconds: 999_999_999_999 },
    { durationSeconds: -1 },
    { durationSeconds: 1.5 },
    { staticDurationSeconds: Number.NaN },
    { distanceMeters: Number.POSITIVE_INFINITY },
    { distanceMeters: -5 },
    { departureTime: new Date(Number.NaN) },
    { departureTime: '2026-12-31T12:00:00Z' },
  ]) {
    assert.throws(
      () => buildRouteEta({ ...base, ...bad }),
      isTypedInvalidResponse,
      JSON.stringify(bad),
    );
  }
});

// --- PR3-3: route geometry requested and returned (mocked) -------------

test('PR3-3: route geometry is requested and returned validated', async () => {
  const calls = [];
  const adapter = makeAdapter(async (url, init) => {
    calls.push({ url, init });
    return jsonResponse(200, {
      routes: [
        {
          duration: '1860s',
          staticDuration: '1500s',
          distanceMeters: 12_400,
          polyline: { encodedPolyline: '_p~iF~ps|U_ulLnnqC_mqNvxq`@' },
        },
      ],
    });
  });
  const eta = await adapter.getRouteEta(REQUEST);
  assert.deepEqual(eta.routeGeometry, {
    encodedPolyline: '_p~iF~ps|U_ulLnnqC_mqNvxq`@',
    encoding: 'ENCODED_POLYLINE',
  });
  assert.ok(Object.isFrozen(eta.routeGeometry));
  const sent = JSON.parse(calls[0].init.body);
  assert.equal(sent.polylineEncoding, 'ENCODED_POLYLINE');
  assert.match(
    calls[0].init.headers['X-Goog-FieldMask'],
    /routes\.polyline\.encodedPolyline/,
  );
  assert.ok(!JSON.stringify(eta).includes('test-key-not-real'));
});

test('PR3-3: absent geometry is null; malformed geometry is typed invalid', async () => {
  const absent = makeAdapter(async () =>
    jsonResponse(200, {
      routes: [{ duration: '1860s', distanceMeters: 12_400 }],
    }),
  );
  assert.equal((await absent.getRouteEta(REQUEST)).routeGeometry, null);

  const badPolylines = [
    null,
    'encoded',
    {},
    { encodedPolyline: '' },
    { encodedPolyline: 42 },
    { encodedPolyline: 'has spaces and\nnewlines' },
    { encodedPolyline: 'x'.repeat(ROUTING_RESPONSE_LIMITS.maxEncodedPolylineLength + 1) },
    { geoJsonLinestring: { type: 'LineString', coordinates: [] } },
  ];
  for (const polyline of badPolylines) {
    const adapter = makeAdapter(async () =>
      jsonResponse(200, {
        routes: [{ duration: '1860s', distanceMeters: 12_400, polyline }],
      }),
    );
    await assert.rejects(
      () => adapter.getRouteEta(REQUEST),
      isTypedInvalidResponse,
      JSON.stringify(polyline)?.slice(0, 60),
    );
  }
});

// --- PR3-4: own-key env, unknown names, P0 cannot disable --------------

test('PR3-4: inherited env values are not configuration (own-key only)', () => {
  // Inherited NODE_ENV=development must not talk the process out of
  // production-safe defaults to switch P0 off.
  const inheritedNodeEnv = Object.create({ NODE_ENV: 'development' });
  inheritedNodeEnv.APEX_FEATURE_ROUTING_ETA = 'false';
  assert.throws(
    () => featureFlagsFromEnv(inheritedNodeEnv),
    (e) => e.code === 'P0_FEATURE_DISABLED_IN_PRODUCTION',
  );

  // Inherited flag values are ignored entirely: P0 stays on.
  const inheritedFlag = Object.create({
    NODE_ENV: 'production',
    APEX_FEATURE_ROUTING_ETA: 'false',
    APEX_FEATURE_TYPO_FEATURE: 'true',
  });
  const flags = featureFlagsFromEnv(inheritedFlag);
  assert.equal(flags.routing_eta, true);

  // Round 2: even own NODE_ENV=development cannot switch P0 off.
  assert.throws(
    () =>
      featureFlagsFromEnv({
        NODE_ENV: 'development',
        APEX_FEATURE_ROUTING_ETA: 'false',
      }),
    (e) => e.code === 'P0_FEATURE_DISABLED_IN_PRODUCTION',
  );

  // Null-prototype env objects (how a scrubbed env may arrive) work.
  const nullProto = Object.create(null);
  nullProto.NODE_ENV = 'production';
  nullProto.APEX_FEATURE_ROUTING_ETA = 'true';
  assert.equal(featureFlagsFromEnv(nullProto).routing_eta, true);
});

test('PR3-4: unknown/misspelled flag env names fail, never silently ignored', () => {
  const badKeys = [
    'APEX_FEATURE_TYPO_FEATURE',
    'APEX_FEATURE_ROUTING_ETA_EXTRA',
    'APEX_FEATURE_ROUTING',
    'APEX_FEATURE_',
    'APEX_FEATURE_CONSTRUCTOR',
    'APEX_FEATURE___PROTO__',
    'apex_feature_routing_eta', // wrong case is not the canonical name
    'APEX_FEATURE_routing_eta',
    'APEX_FEATURES_ROUTING_ETA',
    'APEX_ALLOW_P2_FEATURES_IN_PRODUCTIONN',
    'apex_allow_p2_features_in_production',
  ];
  for (const key of badKeys) {
    assert.throws(
      () => featureFlagsFromEnv({ NODE_ENV: 'production', [key]: 'true' }),
      (e) => e.code === 'UNKNOWN_FEATURE',
      key,
    );
  }
  // Unrelated variables are still ignored, canonical names still work.
  const flags = featureFlagsFromEnv({
    NODE_ENV: 'production',
    PATH: '/usr/bin',
    GOOGLE_MAPS_API_KEY: 'not-a-real-key',
    APEX_OTHER_SETTING: 'x',
    APEX_FEATURE_ROUTING_ETA: 'true',
  });
  assert.equal(flags.routing_eta, true);
  // Non-object env is a typed failure, not a raw TypeError.
  for (const badEnv of [null, 'production', 42, []]) {
    assert.throws(
      () => featureFlagsFromEnv(badEnv),
      (e) => e.code === 'INVALID_OVERRIDES',
      String(badEnv),
    );
  }
});

test('PR3-4: P0 routing cannot be disabled via env in production/default', () => {
  // Explicit production, omitted NODE_ENV (production-safe default),
  // prod aliases, and the P2 opt-in (which must not double as a P0
  // opt-out) all refuse.
  const envs = [
    { NODE_ENV: 'production', APEX_FEATURE_ROUTING_ETA: 'false' },
    { APEX_FEATURE_ROUTING_ETA: 'false' },
    { NODE_ENV: 'PROD', APEX_FEATURE_ROUTING_ETA: 'false' },
    { NODE_ENV: 'live', APEX_FEATURE_ROUTING_ETA: 'false' },
    {
      NODE_ENV: 'production',
      APEX_FEATURE_ROUTING_ETA: 'false',
      APEX_ALLOW_P2_FEATURES_IN_PRODUCTION: 'true',
    },
  ];
  for (const env of envs) {
    assert.throws(
      () => featureFlagsFromEnv(env),
      (e) => e.code === 'P0_FEATURE_DISABLED_IN_PRODUCTION',
      JSON.stringify(env),
    );
  }
  // Same guard through the config-object route.
  assert.throws(
    () =>
      resolveFeatureFlags({
        serverOverrides: { routing_eta: false },
        environment: 'production',
        allowP2InProduction: true,
      }),
    (e) => e.code === 'P0_FEATURE_DISABLED_IN_PRODUCTION',
  );
});

test('PR3-4: registry inherited through a prototype does not carry canonical features', async () => {
  const { FEATURE_REGISTRY } = await import('../src/feature-flags.js');
  assert.throws(
    () => validateFeatureRegistry(Object.create(FEATURE_REGISTRY)),
    (e) => e.code === 'CANONICAL_FEATURE_RECLASSIFIED',
  );
});
