import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  ApexService,
  MemoryStore,
  createApexHttpHandler,
  parseEncryptionKey,
  validateAppointment,
} from '../src/index.js';
import {
  assertFeatureEnabled,
  featureFlagsFromEnv,
  isFeatureEnabled,
  normalizeEnvironment,
  resolveFeatureFlags,
  validateResolvedFlags,
} from '../src/feature-flags.js';
import {
  GoogleMapsRoutingAdapter,
  buildRouteEta,
  decodeEncodedPolyline,
} from '../src/routing/google-maps-adapter.js';
import { RoutingError } from '../src/routing/errors.js';
import { createApexApiClient } from '../../frontend/api-client.js';

// Matrix PR3 round 2 FAILED findings, backend half. Synthetic data,
// mocked fetch only, no network/keys/spend.

const FAST_SCRYPT = { N: 16384 };
const NOW = new Date('2027-01-05T09:00:00.000Z');

function makeService() {
  const store = new MemoryStore();
  const service = new ApexService({
    store,
    scryptParams: FAST_SCRYPT,
    now: () => new Date(NOW),
  });
  return { store, service };
}

async function principal(service) {
  const created = await service.provisionAccount({
    businessName: 'Test Plumbing Ltd',
    displayName: 'Test Owner',
    email: 'owner@example.co.uk',
    password: 'correct horse battery staple',
  });
  return service.authenticate(created.session.token);
}

function quoteInput(overrides = {}) {
  return {
    customer: { name: 'Customer One', email: 'customer@example.co.uk' },
    job: { trade: 'Plumbing', summary: 'Fix the tap', sitePostcode: 'SW6' },
    lines: [{ description: 'Labour', quantity: 1, ratePence: 5000 }],
    ...overrides,
  };
}

// ---- APEX-016: stale reviewed quote cannot approve a revised amount ----

test('R2-016: revision stales the review; stale approve blocked, fresh review approves', async () => {
  const { service } = makeService();
  const owner = await principal(service);
  const { quote } = await service.createQuoteRecord(owner, quoteInput());
  assert.equal(quote.quoteVersion, 1);
  assert.equal(quote.totalPence, 5000);
  await service.getQuote(owner, quote.id); // reviewed v1 (£50)

  const revised = await service.reviseQuoteLines(owner, quote.id, {
    lines: [{ description: 'Labour', quantity: 1, ratePence: 7500 }],
  });
  assert.equal(revised.quote.quoteVersion, 2);
  assert.equal(revised.quote.totalPence, 7500);

  // Approving the stale review: blocked, Pending Review, no send, and
  // the decisionId is not consumed.
  await assert.rejects(
    () =>
      service.decideQuote(owner, quote.id, {
        decisionId: 'dec_stale_01',
        type: 'approve',
        reviewedVersion: 1,
      }),
    (e) => e.code === 'STALE_QUOTE_VERSION' && e.status === 409,
  );
  // Even without carrying a version, the recorded review is stale.
  await assert.rejects(
    () =>
      service.decideQuote(owner, quote.id, {
        decisionId: 'dec_stale_02',
        type: 'approve',
      }),
    (e) => e.code === 'STALE_QUOTE_VERSION',
  );
  const after = await service.getQuote(owner, quote.id); // fresh review of v2
  assert.equal(after.quote.status, 'Pending Review');
  assert.equal(after.quote.reviewedVersion, 2);
  assert.equal((await service.listOutbox(owner)).outbox.length, 0, 'no customer send');

  // Fresh review done: the original key now approves, exactly one send.
  const approved = await service.decideQuote(owner, quote.id, {
    decisionId: 'dec_stale_01',
    type: 'approve',
    reviewedVersion: 2,
  });
  assert.equal(approved.applied, true);
  assert.equal(approved.quote.status, 'Approved');
  assert.equal(approved.customerSend.status, 'pending');
  assert.equal((await service.listOutbox(owner)).outbox.length, 1);
});

// ---- APEX-029: strict appointment validation ----

test('R2-029: invalid calendar dates, past appointments and bad zones are not valid', () => {
  const cases = [
    ['2027-02-30T09:00:00Z', null, 'APPOINTMENT_INVALID_DATE'],
    ['2027-02-29T09:00:00Z', null, 'APPOINTMENT_INVALID_DATE'], // 2027 not leap
    ['2027-04-31T09:00:00+01:00', null, 'APPOINTMENT_INVALID_DATE'],
    ['2027-01-06T24:00:00Z', null, 'APPOINTMENT_INVALID'],
    ['2026-12-31T09:00:00Z', null, 'APPOINTMENT_IN_PAST'],
    ['2027-01-05T09:00:00Z', null, 'APPOINTMENT_IN_PAST'], // equal to now
    ['2027-01-06T09:00:00', null, 'APPOINTMENT_TIMEZONE_MISSING'],
    ['2027-01-06T09:00:00', 'Mars/Olympus', 'APPOINTMENT_TIMEZONE_INVALID'],
    ['2027-01-06T09:00:00', 'BST', 'APPOINTMENT_TIMEZONE_INVALID'],
    ['2027-01-06T09:00:00+15:00', null, 'APPOINTMENT_INVALID'],
    ['2027-03-28T01:30:00', 'Europe/London', 'APPOINTMENT_INVALID_DATE'], // DST gap
    ['2027-10-31T01:30:00', 'Europe/London', 'APPOINTMENT_AMBIGUOUS'],
    ['06/01/2027 09:00', null, 'APPOINTMENT_INVALID'],
    [null, null, 'APPOINTMENT_MISSING'],
    ['', null, 'APPOINTMENT_MISSING'],
  ];
  for (const [value, timeZone, code] of cases) {
    const result = validateAppointment(value, { now: NOW, timeZone });
    assert.equal(result.valid, false, String(value));
    assert.equal(result.issues[0].code, code, String(value));
    assert.ok(result.issues[0].message.length > 10, 'actionable reason');
  }
  const valid = [
    ['2027-01-06T09:00:00Z', null, '2027-01-06T09:00:00.000Z'],
    ['2027-01-06T09:00:00+01:00', null, '2027-01-06T08:00:00.000Z'],
    ['2028-02-29T09:00:00Z', null, '2028-02-29T09:00:00.000Z'],
    ['2027-06-01T09:00:00', 'Europe/London', '2027-06-01T08:00:00.000Z'],
    ['2027-01-06T09:00:00[Europe/London]', null, '2027-01-06T09:00:00.000Z'],
  ];
  for (const [value, timeZone, startsAt] of valid) {
    const result = validateAppointment(value, { now: NOW, timeZone });
    assert.equal(result.valid, true, value);
    assert.equal(result.startsAt, startsAt, value);
    assert.deepEqual(result.issues, []);
  }
});

test('R2-029: invalid appointment stays Pending Review, blocks approve and Calendar/Maps', async () => {
  const { service } = makeService();
  const owner = await principal(service);
  const { quote } = await service.createQuoteRecord(
    owner,
    quoteInput({
      job: {
        summary: 'Fix the tap',
        appointmentAt: '2027-02-30T09:00:00Z', // does not exist
      },
    }),
  );
  assert.equal(quote.status, 'Pending Review');
  assert.equal(quote.appointmentValid, false);
  assert.equal(quote.appointmentIssues[0].code, 'APPOINTMENT_INVALID_DATE');

  await assert.rejects(
    () =>
      service.decideQuote(owner, quote.id, {
        decisionId: 'dec_appt_001',
        type: 'approve',
      }),
    (e) => e.code === 'APPOINTMENT_INVALID' && e.status === 409,
  );
  await assert.rejects(
    () => service.enqueueAppointmentEffects(owner, quote.id),
    (e) => e.code === 'APPOINTMENT_INVALID',
  );
  assert.equal((await service.getQuote(owner, quote.id)).quote.status, 'Pending Review');
  assert.equal((await service.listOutbox(owner)).outbox.length, 0, 'no effects enqueued');

  // Fix the appointment, approve with the same key, effects dedupe.
  const fixed = await service.reviseQuoteAppointment(owner, quote.id, {
    appointmentAt: '2027-01-06T09:00:00',
    appointmentTimeZone: 'Europe/London',
  });
  assert.equal(fixed.quote.appointmentValid, true);
  const approved = await service.decideQuote(owner, quote.id, {
    decisionId: 'dec_appt_001',
    type: 'approve',
    // Appointment revision bumped the review version (round 3).
    reviewedVersion: fixed.quote.quoteVersion,
  });
  assert.equal(approved.applied, true);
  const effects = await service.enqueueAppointmentEffects(owner, quote.id);
  assert.deepEqual(
    effects.effects.map((effect) => effect.kind),
    ['calendar-event', 'maps-route'],
  );
  await service.enqueueAppointmentEffects(owner, quote.id); // retry
  const outbox = (await service.listOutbox(owner)).outbox;
  assert.equal(outbox.filter((e) => e.kind === 'calendar-event').length, 1);
  assert.equal(outbox.filter((e) => e.kind === 'maps-route').length, 1);
  assert.equal(outbox.filter((e) => e.kind === 'customer-quote-approved').length, 1);
});

// ---- APEX-018: response loss after committed approval ----

test('R2-018: retry with same key after response loss reconciles, one outbox entry', async () => {
  const { service } = makeService();
  const owner = await principal(service);
  const { quote } = await service.createQuoteRecord(owner, quoteInput());

  // Commit, then "lose" the response (discard it).
  const committed = await service.decideQuote(owner, quote.id, {
    decisionId: 'dec_loss_001',
    type: 'approve',
    reviewedVersion: quote.quoteVersion,
  });
  const committedOutboxId = committed.customerSend.outboxId;

  const retry = await service.decideQuote(owner, quote.id, {
    decisionId: 'dec_loss_001',
    type: 'approve',
    reviewedVersion: quote.quoteVersion,
  });
  assert.equal(retry.duplicate, true);
  assert.equal(retry.reconciled, true);
  assert.equal(retry.status, 'Approved');
  assert.equal(retry.customerSend.outboxId, committedOutboxId);
  assert.equal(retry.customerSend.status, 'pending');
  assert.equal((await service.listOutbox(owner)).outbox.length, 1, 'exactly one send');
});

test('R2-018: client reports unknown outcome and carries the same key for retry', async () => {
  let calls = 0;
  const client = createApexApiClient({
    baseUrl: 'https://api.example.co.uk',
    fetchImpl: async () => {
      calls += 1;
      if (calls === 1) throw new TypeError('fetch failed'); // response lost
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            duplicate: true,
            reconciled: true,
            decisionId: 'dec_loss_001',
            decisionType: 'approve',
            quoteId: 'qte_1',
            status: 'Approved',
            quoteVersion: 1,
            quote: {
              id: 'qte_1', status: 'Approved', quoteVersion: 1,
              decision: {
                processedDecisionIds: ['dec_loss_001'],
                history: [{ decisionId: 'dec_loss_001', type: 'approve' }],
              },
            },
            customerSend: { outboxId: 'out_1', status: 'pending' },
          }),
      };
    },
  });
  const lost = await client
    .decideQuote('qte_1', { type: 'approve', decisionId: 'dec_loss_001', reviewedVersion: 1 })
    .catch((error) => error);
  assert.equal(lost.outcomeUnknown, true);
  assert.equal(lost.decisionId, 'dec_loss_001');
  assert.match(lost.message, /outcome is unknown/);
  assert.doesNotMatch(lost.message, /nothing was sent/);

  const retry = await client.decideQuote('qte_1', {
    type: 'approve',
    decisionId: lost.decisionId,
    reviewedVersion: 1,
  });
  assert.equal(retry.duplicate, true);
  assert.equal(retry.status, 'Approved');
});

// ---- APEX-014: production-safe auth configuration fails closed ----

test('R2-014: unsafe production auth configuration throws at construction', () => {
  const { service } = makeService();
  const unsafeHandlers = [
    { service, environment: 'production', cookieSecure: false },
    { service, environment: 'production', cookieSecure: 'false' },
    { service, environment: 'production', allowPublicRegistration: true },
    { service, environment: 'production', allowPublicRegistration: 'false' },
    { service, environment: 'production', allowedOrigins: ['*'] },
    { service, environment: 'production', allowedOrigins: ['http://app.example.co.uk'] },
    { service, environment: 'production', allowedOrigins: ['http://localhost:3000'] },
    { service, environment: 'production', allowedOrigins: ['https://*.example.co.uk'] },
    { service, environment: 'production', allowedOrigins: ['https://app.example.co.uk/path'] },
    { service, environment: 'production', disableCsrf: true },
    { service, environment: 'production', sessionSecret: 'short' },
  ];
  for (const options of unsafeHandlers) {
    assert.throws(() => createApexHttpHandler(options), undefined, JSON.stringify(options));
  }
  // Round 3: this service is not production-configured, so a
  // production handler over it is refused (composition check);
  // local development still constructs. Production-safe composition
  // is covered by the round-3 regressions.
  assert.throws(
    () => createApexHttpHandler({ service, environment: 'production' }),
    (e) => e.code === 'UNSAFE_CONFIGURATION',
  );
  assert.equal(
    typeof createApexHttpHandler({
      service,
      environment: 'development',
      cookieSecure: false,
      allowPublicRegistration: true,
      allowedOrigins: ['http://localhost:3000'],
    }),
    'function',
  );

  const encryptedStore = {
    persistentEncrypted: true,
    read: (fn) => fn({}),
    transact: async (fn) => fn({}),
  };
  const unsafeServices = [
    // Weak scrypt in any environment, at construction.
    { store: new MemoryStore(), scryptParams: { N: 1024 } },
    { store: new MemoryStore(), scryptParams: { N: 16384, saltLength: 4 } },
    { store: new MemoryStore(), scryptParams: { N: 16384, bogus: 1 } },
    // Production: memory store, weak-ish scrypt floor, lax login limiter.
    { store: new MemoryStore(), environment: 'production' },
    { store: encryptedStore, environment: 'production', scryptParams: { N: 16384 } },
    { store: encryptedStore, environment: 'production', loginRateLimit: { maxAttempts: 100 } },
    { store: encryptedStore, environment: 'production', loginRateLimit: { maxAttempts: 11 } },
    {
      store: encryptedStore,
      environment: 'production',
      loginRateLimit: { maxAttempts: 5, windowMs: 1000 },
    },
    // Effectively-disabled login limiter / unknown overrides anywhere.
    { store: new MemoryStore(), loginRateLimit: { maxAttempts: 1000 } },
    { store: new MemoryStore(), loginRateLimit: { enabled: false } },
    { store: new MemoryStore(), sessionSecret: 'short' },
    { store: new MemoryStore(), cookieSecure: false },
  ];
  for (const options of unsafeServices) {
    assert.throws(() => new ApexService(options), undefined, JSON.stringify(Object.keys(options)));
  }
  // Non-production test configuration still works; safe production too.
  assert.ok(new ApexService({ store: new MemoryStore(), scryptParams: FAST_SCRYPT }));
  assert.ok(
    new ApexService({
      store: encryptedStore,
      environment: 'production',
      scryptParams: { N: 32768 },
      loginRateLimit: { maxAttempts: 5, windowMs: 900000 },
    }),
  );
  assert.throws(() => new MemoryStore(undefined, { environment: 'production' }));
  // Weak/degenerate encryption keys fail closed.
  for (const weak of [Buffer.alloc(32), Buffer.alloc(32, 7), 'a'.repeat(43)]) {
    assert.throws(() => parseEncryptionKey(weak), (e) => e.code === 'WEAK_ENCRYPTION_KEY');
  }
});

// ---- APEX-052: feature-flag environment allowlist / P0 ----

test('R2-052: inherited environment names are invalid at every entry point', () => {
  const inheritedNames = [
    'toString',
    'constructor',
    'hasOwnProperty',
    'valueOf',
    '__proto__',
    'isPrototypeOf',
    'propertyIsEnumerable',
    'toLocaleString',
  ];
  for (const name of inheritedNames) {
    assert.throws(() => normalizeEnvironment(name), (e) => e.code === 'INVALID_ENVIRONMENT', name);
    assert.throws(
      () => resolveFeatureFlags({ serverOverrides: { routing_eta: false }, environment: name }),
      (e) => e.code === 'INVALID_ENVIRONMENT',
      name,
    );
    assert.throws(
      () => validateResolvedFlags({ routing_eta: false }, { environment: name }),
      (e) => e.code === 'INVALID_ENVIRONMENT',
      name,
    );
    assert.throws(
      () => isFeatureEnabled({ routing_eta: false }, 'routing_eta', undefined, { environment: name }),
      (e) => e.code === 'INVALID_ENVIRONMENT',
      name,
    );
    assert.throws(
      () =>
        featureFlagsFromEnv({ NODE_ENV: name, APEX_FEATURE_ROUTING_ETA: 'false' }),
      (e) => e.code === 'INVALID_ENVIRONMENT',
      name,
    );
    assert.throws(
      () =>
        featureFlagsFromEnv(
          { APEX_FEATURE_ROUTING_ETA: 'false' },
          { environment: name },
        ),
      (e) => e.code === 'INVALID_ENVIRONMENT',
      name,
    );
  }
  // Inherited env-object properties are not configuration.
  const inheritedEnv = Object.create({
    NODE_ENV: 'development',
    APEX_FEATURE_ROUTING_ETA: 'false',
  });
  assert.equal(featureFlagsFromEnv(inheritedEnv).routing_eta, true);
  // Inherited flag values are not configuration either.
  const inheritedFlags = Object.create({ routing_eta: false });
  assert.equal(
    isFeatureEnabled(inheritedFlags, 'routing_eta', undefined, { environment: 'development' }),
    true,
  );
});

test('R2-052: P0 cannot be disabled through direct or factory entry points', () => {
  for (const environment of ['production', 'development', 'test', undefined]) {
    assert.throws(
      () => resolveFeatureFlags({ serverOverrides: { routing_eta: false }, environment }),
      (e) => e.code === 'P0_FEATURE_DISABLED_IN_PRODUCTION',
      String(environment),
    );
    assert.throws(
      () => validateResolvedFlags({ routing_eta: false }, { environment }),
      (e) => e.code === 'P0_FEATURE_DISABLED_IN_PRODUCTION',
      String(environment),
    );
    assert.throws(
      () => isFeatureEnabled({ routing_eta: false }, 'routing_eta', undefined, { environment }),
      (e) => e.code === 'P0_FEATURE_DISABLED_IN_PRODUCTION',
      String(environment),
    );
    assert.throws(
      () => assertFeatureEnabled({ routing_eta: false }, 'routing_eta', undefined, { environment }),
      (e) => e.code === 'P0_FEATURE_DISABLED_IN_PRODUCTION',
      String(environment),
    );
  }
  for (const nodeEnv of ['production', 'development', 'test', undefined]) {
    assert.throws(
      () =>
        featureFlagsFromEnv({ NODE_ENV: nodeEnv, APEX_FEATURE_ROUTING_ETA: 'false' }),
      (e) => e.code === 'P0_FEATURE_DISABLED_IN_PRODUCTION',
      String(nodeEnv),
    );
  }
  // Unknown flag-like keys still throw UNKNOWN_FEATURE.
  for (const key of ['APEX_FEATURE_NOPE', 'apex_feature_routing_eta', 'APEX_FEATURE_TO_STRING']) {
    assert.throws(
      () => featureFlagsFromEnv({ NODE_ENV: 'production', [key]: 'true' }),
      (e) => e.code === 'UNKNOWN_FEATURE',
      key,
    );
  }
  assert.throws(
    () => resolveFeatureFlags({ serverOverrides: { toString: true } }),
    (e) => e.code === 'UNKNOWN_FEATURE',
  );
});

// ---- APEX-024: truncated polyline is not valid route geometry ----

function encodeValue(value) {
  let v = value < 0 ? ~(value << 1) : value << 1;
  let out = '';
  while (v >= 0x20) {
    out += String.fromCharCode((0x20 | (v & 0x1f)) + 63);
    v >>= 5;
  }
  return out + String.fromCharCode(v + 63);
}
function encodePoints(points) {
  let lat = 0;
  let lng = 0;
  let out = '';
  for (const [nextLat, nextLng] of points) {
    out += encodeValue(Math.round(nextLat * 1e5) - lat);
    out += encodeValue(Math.round(nextLng * 1e5) - lng);
    lat = Math.round(nextLat * 1e5);
    lng = Math.round(nextLng * 1e5);
  }
  return out;
}

test('R2-024: polyline fully decoded; truncated/out-of-range/malformed rejected', async () => {
  const valid = '_p~iF~ps|U_ulLnnqC_mqNvxq`@';
  assert.deepEqual(decodeEncodedPolyline(valid), [
    { lat: 38.5, lng: -120.2 },
    { lat: 40.7, lng: -120.95 },
    { lat: 43.252, lng: -126.453 },
  ]);
  const malformed = [
    valid.slice(0, -1), // truncated final value
    '_p~iF~', // dangling continuation
    '_p~iF', // latitude with no longitude
    '??', // single point is not a route line
    '',
    'has spaces',
    encodePoints([[91, 0], [91.1, 0.1]]), // latitude out of range
    encodePoints([[0, 181], [0.1, 181.1]]), // longitude out of range
    encodePoints([[51.5, -0.12], [51.51, -0.11]]) + '~', // trailing truncation
    '_?' + encodePoints([[51.5, -0.12], [51.51, -0.11]]), // non-canonical padding
  ];
  for (const encoded of malformed) {
    assert.equal(decodeEncodedPolyline(encoded), null, encoded);
  }

  const request = {
    origin: '10 Downing Street, London',
    destination: 'Buckingham Palace, London',
    departureTime: '2027-01-05T09:30:00.000Z',
  };
  const makeAdapter = (route) =>
    new GoogleMapsRoutingAdapter({
      apiKey: 'test-key-not-real',
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        json: async () => ({ routes: [route] }),
      }),
      now: () => NOW,
      sleep: async () => {},
      maxRetries: 0,
    });
  const isTypedInvalid = (e) =>
    e instanceof RoutingError && e.code === 'INVALID_RESPONSE';

  const eta = await makeAdapter({
    duration: '1860s',
    distanceMeters: 12400,
    polyline: { encodedPolyline: valid },
  }).getRouteEta(request);
  assert.equal(eta.routeGeometry.encodedPolyline, valid);
  assert.equal(eta.routeGeometryReason, null);

  // Absent geometry: honest null + reason, ETA still stands.
  const absent = await makeAdapter({ duration: '1860s', distanceMeters: 12400 }).getRouteEta(
    request,
  );
  assert.equal(absent.routeGeometry, null);
  assert.equal(absent.routeGeometryReason, 'provider-omitted-geometry');

  // Truncated geometry: typed invalid, never accepted, never raw throw.
  await assert.rejects(
    () =>
      makeAdapter({
        duration: '1860s',
        distanceMeters: 12400,
        polyline: { encodedPolyline: valid.slice(0, -3) },
      }).getRouteEta(request),
    isTypedInvalid,
  );
  assert.throws(
    () =>
      buildRouteEta({
        provider: 'google-maps',
        origin: { type: 'address', address: 'A' },
        destination: { type: 'address', address: 'B' },
        departureTime: NOW,
        durationSeconds: 60,
        distanceMeters: 100,
        routeGeometry: { encodedPolyline: '_p~iF~', encoding: 'ENCODED_POLYLINE' },
        attribution: { provider: 'Google Maps', displayText: 'Google Maps', required: true },
      }),
    isTypedInvalid,
  );
});

// ---- APEX-019/020: hold identity, capacity, retries ----

const SLOT = { startsAt: '2027-01-06T09:00:00Z', endsAt: '2027-01-06T10:00:00Z' };
// Round 5: every confirm is gate-checked (area/hours/travel/contact),
// so manual-hold confirms need current settings + recorded fresh
// travel evidence on the quote. Seeded directly, as dispatch would
// record it; assertions below are unchanged.
async function makeConfirmable(store, service, owner, quoteIds, { settings = true, maxOperatives = 2 } = {}) {
  if (settings) {
    await service.saveSettings(owner, {
      serviceArea: { outwardPostcodes: ['SW6'] },
      schedule: { workingDays: [1, 2, 3, 4, 5], startTime: '08:00', endTime: '17:00' },
      capacity: { maxJobsPerDay: 4, maxOperatives },
      autoConfirmEnabled: false,
    });
  }
  await store.transact((state) => {
    for (const quoteId of quoteIds) {
      state.quotes[quoteId].travelEvidence = {
        provider: 'fixture', durationSeconds: 600,
        evaluatedAt: NOW.toISOString(),
      };
    }
  });
}


test('R2-019/020: duplicate hold for same draft+slot returns the same hold', async () => {
  const { store, service } = makeService();
  const owner = await principal(service);
  const { quote } = await service.createQuoteRecord(owner, quoteInput());
  await makeConfirmable(store, service, owner, [quote.id]);
  const first = await service.createHoldRecord(owner, { quoteId: quote.id, slot: SLOT });
  const second = await service.createHoldRecord(owner, {
    quoteId: quote.id,
    // Same instants, different offset spelling.
    slot: { startsAt: '2027-01-06T10:00:00+01:00', endsAt: '2027-01-06T11:00:00+01:00' },
  });
  assert.equal(second.duplicate, true);
  assert.equal(second.hold.id, first.hold.id);
  assert.equal((await service.listHolds(owner)).holds.length, 1);

  const confirmed = await service.transitionHoldRecord(owner, first.hold.id, {
    transitionId: 'hold_confirm1',
    action: 'confirm',
  });
  assert.equal(confirmed.applied, true);
  const retry = await service.transitionHoldRecord(owner, first.hold.id, {
    transitionId: 'hold_confirm1',
    action: 'confirm',
  });
  assert.equal(retry.duplicate, true);
  assert.equal(retry.customerSend.outboxId, confirmed.customerSend.outboxId);
  assert.equal((await service.listOutbox(owner)).outbox.length, 1, 'no duplicate message');
});

test('R2-019/020: overlapping confirms cannot both succeed at capacity 1', async () => {
  const { store, service } = makeService();
  const owner = await principal(service);
  const a = (await service.createQuoteRecord(owner, quoteInput())).quote;
  const b = (await service.createQuoteRecord(owner, quoteInput())).quote;
  await makeConfirmable(store, service, owner, [a.id, b.id], { maxOperatives: 1 });
  const holdA = (await service.createHoldRecord(owner, { quoteId: a.id, slot: SLOT })).hold;
  const holdB = (
    await service.createHoldRecord(owner, {
      quoteId: b.id,
      slot: { startsAt: '2027-01-06T09:30:00Z', endsAt: '2027-01-06T10:30:00Z' },
    })
  ).hold;

  const confirmedA = await service.transitionHoldRecord(owner, holdA.id, {
    transitionId: 'hold_a_conf1',
    action: 'confirm',
  });
  assert.equal(confirmedA.applied, true);
  await assert.rejects(
    () =>
      service.transitionHoldRecord(owner, holdB.id, {
        transitionId: 'hold_b_conf1',
        action: 'confirm',
      }),
    (e) => e.code === 'HOLD_SLOT_CONFLICT' && e.status === 409,
  );
  const holds = (await service.listHolds(owner)).holds;
  assert.equal(holds.find((h) => h.id === holdB.id).status, 'Held');
  assert.equal((await service.listOutbox(owner)).outbox.length, 1, 'only one pending message');

  // The blocked transitionId was not consumed: after A cancels, the
  // same key confirms B.
  await service.transitionHoldRecord(owner, holdA.id, {
    transitionId: 'hold_a_canc1',
    action: 'cancel',
  });
  const confirmedB = await service.transitionHoldRecord(owner, holdB.id, {
    transitionId: 'hold_b_conf1',
    action: 'confirm',
  });
  assert.equal(confirmedB.applied, true);
  assert.equal(confirmedB.hold.status, 'Confirmed');
});

test('R2-019/020: settings capacity allows that many overlapping confirms, no more', async () => {
  const { store, service } = makeService();
  const owner = await principal(service);
  await service.saveSettings(owner, {
    serviceArea: { outwardPostcodes: ['SW6'] },
    schedule: { workingDays: [1, 2, 3, 4, 5], startTime: '08:00', endTime: '17:00' },
    capacity: { maxJobsPerDay: 4, maxOperatives: 2, maxConcurrentJobs: 2 },
    autoConfirmEnabled: false,
  });
  const holds = [];
  const quoteIds = [];
  for (let i = 0; i < 3; i += 1) {
    const quote = (await service.createQuoteRecord(owner, quoteInput())).quote;
    quoteIds.push(quote.id);
    holds.push((await service.createHoldRecord(owner, { quoteId: quote.id, slot: SLOT })).hold);
  }
  await makeConfirmable(store, service, owner, quoteIds, { settings: false });
  for (let i = 0; i < 2; i += 1) {
    const result = await service.transitionHoldRecord(owner, holds[i].id, {
      transitionId: `hold_cap_00${i}`,
      action: 'confirm',
    });
    assert.equal(result.applied, true);
  }
  await assert.rejects(
    () =>
      service.transitionHoldRecord(owner, holds[2].id, {
        transitionId: 'hold_cap_002',
        action: 'confirm',
      }),
    (e) => e.code === 'HOLD_SLOT_CONFLICT',
  );
});
