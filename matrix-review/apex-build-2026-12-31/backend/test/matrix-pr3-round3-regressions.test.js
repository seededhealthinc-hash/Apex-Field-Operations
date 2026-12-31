import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import {
  ApexService,
  EncryptedFileStore,
  MemoryStore,
  createApexApplication,
  createApexHttpHandler,
} from '../src/index.js';
import {
  MAX_RESPONSE_BYTES,
  createApexApiClient,
} from '../../frontend/api-client.js';

// Matrix PR3 round 3 FAILED findings, backend/frontend half.
// Synthetic data, mocked fetch only, no network/keys/spend.

const FAST_SCRYPT = { N: 16384 };
const START = Date.parse('2027-01-05T09:00:00.000Z');

function makeService() {
  let nowMs = START;
  const store = new MemoryStore();
  const service = new ApexService({
    store,
    scryptParams: FAST_SCRYPT,
    now: () => new Date(nowMs),
  });
  return {
    store,
    service,
    setNow(iso) {
      nowMs = Date.parse(iso);
    },
  };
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

const isStale = (e) => e.code === 'STALE_QUOTE_VERSION' && e.status === 409;

// ---- APEX-016: exact reviewedVersion on every approval ----

test('R3-016: two tabs — refreshed recorded review does not authorise older view', async () => {
  const { service } = makeService();
  const owner = await principal(service);
  const { quote } = await service.createQuoteRecord(owner, quoteInput());
  await service.getQuote(owner, quote.id); // tab A reviews v1 (£50)

  const revised = await service.reviseQuoteLines(owner, quote.id, {
    lines: [{ description: 'Labour', quantity: 1, ratePence: 7500 }],
  });
  assert.equal(revised.quote.quoteVersion, 2);
  const refreshed = await service.getQuote(owner, quote.id); // tab B refresh
  assert.equal(refreshed.quote.reviewedVersion, 2, 'recorded review is current');

  // Tab A approves with version omitted: blocked despite the refresh.
  await assert.rejects(
    () => service.decideQuote(owner, quote.id, { decisionId: 'dec_tab_a_01', type: 'approve' }),
    isStale,
  );
  // Tab A approves carrying its old visible version: blocked.
  await assert.rejects(
    () =>
      service.decideQuote(owner, quote.id, {
        decisionId: 'dec_tab_a_01',
        type: 'approve',
        reviewedVersion: 1,
      }),
    isStale,
  );
  // Wrong type is blocked too.
  await assert.rejects(
    () =>
      service.decideQuote(owner, quote.id, {
        decisionId: 'dec_tab_a_01',
        type: 'approve',
        reviewedVersion: '2',
      }),
    isStale,
  );
  const after = await service.getQuote(owner, quote.id);
  assert.equal(after.quote.status, 'Pending Review');
  assert.equal((await service.listOutbox(owner)).outbox.length, 0, 'no customer send');

  // Intentional fresh review carrying the current version approves,
  // reusing the unconsumed key; exactly one send.
  const approved = await service.decideQuote(owner, quote.id, {
    decisionId: 'dec_tab_a_01',
    type: 'approve',
    reviewedVersion: 2,
  });
  assert.equal(approved.applied, true);
  assert.equal(approved.quote.status, 'Approved');
  assert.equal((await service.listOutbox(owner)).outbox.length, 1);

  // Idempotent replay of the applied approval (version omitted on the
  // retry) returns the original outcome, no duplicate send.
  const replay = await service.decideQuote(owner, quote.id, {
    decisionId: 'dec_tab_a_01',
    type: 'approve',
  });
  assert.equal(replay.duplicate, true);
  assert.equal(replay.reconciled, true);
  assert.equal(replay.status, 'Approved');
  assert.equal(replay.customerSend.outboxId, approved.customerSend.outboxId);
  assert.equal((await service.listOutbox(owner)).outbox.length, 1);
});

test('R3-016: appointment revision bumps review version; pre-edit approval blocked', async () => {
  const { service } = makeService();
  const owner = await principal(service);
  const { quote } = await service.createQuoteRecord(
    owner,
    quoteInput({
      job: {
        summary: 'Fix the tap',
        appointmentAt: '2027-01-06T09:00:00',
        appointmentTimeZone: 'Europe/London',
      },
    }),
  );
  assert.equal(quote.quoteVersion, 1);
  await service.getQuote(owner, quote.id); // reviewed v1 with 6 Jan appointment

  // Identical re-save changes nothing and does not bump.
  const resaved = await service.reviseQuoteAppointment(owner, quote.id, {
    appointmentAt: '2027-01-06T09:00:00',
    appointmentTimeZone: 'Europe/London',
  });
  assert.equal(resaved.quote.quoteVersion, 1);

  const moved = await service.reviseQuoteAppointment(owner, quote.id, {
    appointmentAt: '2027-01-07T09:00:00',
    appointmentTimeZone: 'Europe/London',
  });
  assert.equal(moved.quote.quoteVersion, 2, 'appointment edit bumps review version');
  assert.equal(moved.quote.appointmentValid, true);

  await assert.rejects(
    () =>
      service.decideQuote(owner, quote.id, {
        decisionId: 'dec_appt_r3_1',
        type: 'approve',
        reviewedVersion: 1, // pre-edit version
      }),
    isStale,
  );
  await assert.rejects(
    () => service.decideQuote(owner, quote.id, { decisionId: 'dec_appt_r3_1', type: 'approve' }),
    isStale,
  );
  assert.equal((await service.listOutbox(owner)).outbox.length, 0);

  const approved = await service.decideQuote(owner, quote.id, {
    decisionId: 'dec_appt_r3_1',
    type: 'approve',
    reviewedVersion: 2,
  });
  assert.equal(approved.applied, true);
  assert.equal((await service.listOutbox(owner)).outbox.length, 1);
});

// ---- APEX-018: uncertain results in the frontend client ----

function ackBody(decisionId, overrides = {}) {
  // Round 5: full server ack shape — exact quote/action identity and
  // the recorded decision in the embedded quote are required.
  return JSON.stringify({
    applied: true,
    decisionId,
    decisionType: 'approve',
    quoteId: 'qte_1',
    status: 'Approved',
    quoteVersion: 1,
    quote: {
      id: 'qte_1', status: 'Approved', quoteVersion: 1,
      decision: {
        processedDecisionIds: [decisionId],
        history: [{ decisionId, type: 'approve' }],
      },
    },
    customerSend: { outboxId: 'out_1', status: 'pending' },
    ...overrides,
  });
}

test('R3-018: committed-but-malformed 200 is unknown; same-key retry reconciles once', async () => {
  let effects = 0;
  const committed = new Set();
  const client = createApexApiClient({
    baseUrl: 'https://api.example.co.uk',
    fetchImpl: async (url, options) => {
      const { decisionId } = JSON.parse(options.body);
      if (!committed.has(decisionId)) {
        committed.add(decisionId);
        effects += 1; // server committed…
        return { ok: true, status: 200, text: async () => '<html>proxy</html>' }; // …but 200 is malformed
      }
      return {
        ok: true,
        status: 200,
        text: async () =>
          ackBody(decisionId, { applied: false, duplicate: true, reconciled: true }),
      };
    },
  });
  const lost = await client
    .decideQuote('qte_1', { type: 'approve', decisionId: 'dec_r3_loss1', reviewedVersion: 1 })
    .catch((e) => e);
  assert.equal(lost.outcomeUnknown, true);
  assert.equal(lost.code, 'OUTCOME_UNKNOWN');
  assert.equal(lost.idempotencyKey, 'dec_r3_loss1');
  assert.equal(lost.decisionId, 'dec_r3_loss1');
  assert.match(lost.message, /outcome is unknown/);
  assert.doesNotMatch(lost.message, /nothing was sent/);

  const retry = await client.decideQuote('qte_1', {
    type: 'approve',
    decisionId: lost.decisionId,
    reviewedVersion: 1,
  });
  assert.equal(retry.duplicate, true);
  assert.equal(retry.status, 'Approved');
  assert.equal(effects, 1, 'exactly one committed effect');
});

test('R3-018: proxy 502/503/504 keep unknown flag and original retry key', async () => {
  for (const status of [502, 503, 504]) {
    let effects = 0;
    const committed = new Set();
    const client = createApexApiClient({
      baseUrl: 'https://api.example.co.uk',
      fetchImpl: async (url, options) => {
        const { decisionId } = JSON.parse(options.body);
        if (!committed.has(decisionId)) {
          committed.add(decisionId);
          effects += 1;
          return { ok: false, status, text: async () => 'Bad Gateway' };
        }
        return {
          ok: true,
          status: 200,
          text: async () =>
            ackBody(decisionId, { applied: false, duplicate: true, reconciled: true }),
        };
      },
    });
    const lost = await client
      .decideQuote('qte_1', { type: 'approve', decisionId: 'dec_r3_proxy', reviewedVersion: 1 })
      .catch((e) => e);
    assert.equal(lost.outcomeUnknown, true, String(status));
    assert.equal(lost.status, status);
    assert.equal(lost.idempotencyKey, 'dec_r3_proxy');
    assert.doesNotMatch(lost.message, /nothing was sent/);

    const retry = await client.decideQuote('qte_1', {
      type: 'approve',
      decisionId: lost.idempotencyKey,
      reviewedVersion: 1,
    });
    assert.equal(retry.duplicate, true);
    assert.equal(effects, 1, 'exactly one committed effect');
  }
});

test('R3-018: oversize and malformed-ack 200s are ambiguous; GET failures are definite', async () => {
  const oversize = 'x'.repeat(MAX_RESPONSE_BYTES + 1);
  const cases = [
    // Oversize body on a mutation.
    async () => ({ ok: true, status: 200, text: async () => oversize }),
    // Declared oversize via content-length.
    async () => ({
      ok: true,
      status: 200,
      headers: { get: (n) => (n === 'content-length' ? String(MAX_RESPONSE_BYTES + 1) : null) },
      text: async () => ackBody('dec_r3_big01'),
    }),
    // Well-formed JSON, malformed acknowledgement shape.
    async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ applied: true }) }),
    // Empty 200.
    async () => ({ ok: true, status: 200, text: async () => '' }),
    // Non-object 200 (the old null-success bug shape).
    async () => ({ ok: true, status: 200, text: async () => 'null' }),
    // Oversize streamed body (reader path, cancelled at the cap).
    async () => ({
      ok: true,
      status: 200,
      body: {
        getReader: () => {
          let sent = false;
          return {
            read: async () => {
              if (sent) return { done: true };
              sent = true;
              return { done: false, value: new Uint8Array(MAX_RESPONSE_BYTES + 1) };
            },
            cancel: async () => {},
          };
        },
      },
      text: async () => ackBody('dec_r3_big01'),
    }),
  ];
  for (const fetchImpl of cases) {
    const client = createApexApiClient({ baseUrl: 'https://api.example.co.uk', fetchImpl });
    const error = await client
      .decideQuote('qte_1', { type: 'approve', decisionId: 'dec_r3_big01', reviewedVersion: 1 })
      .catch((e) => e);
    assert.equal(error.outcomeUnknown, true);
    assert.equal(error.idempotencyKey, 'dec_r3_big01');
    assert.doesNotMatch(error.message, /nothing was sent/);
  }

  // Hold decisions carry their transitionId the same way.
  const holdClient = createApexApiClient({
    baseUrl: 'https://api.example.co.uk',
    fetchImpl: async () => ({ ok: false, status: 502, text: async () => 'Bad Gateway' }),
  });
  const holdError = await holdClient
    .decideHold('hold_1', { action: 'confirm', transitionId: 'hold_r3_0001' })
    .catch((e) => e);
  assert.equal(holdError.outcomeUnknown, true);
  assert.equal(holdError.transitionId, 'hold_r3_0001');
  assert.equal(holdError.idempotencyKey, 'hold_r3_0001');

  // Reads are definite failures, never unknown-outcome.
  for (const fetchImpl of [
    async () => ({ ok: true, status: 200, text: async () => 'not json' }),
    async () => ({ ok: false, status: 502, text: async () => 'Bad Gateway' }),
    async () => ({ ok: true, status: 200, text: async () => oversize }),
  ]) {
    const client = createApexApiClient({ baseUrl: 'https://api.example.co.uk', fetchImpl });
    const error = await client.me().catch((e) => e);
    assert.equal(error.outcomeUnknown, false);
  }

  // Approving without a reviewedVersion is refused before any request.
  let fetched = false;
  const guarded = createApexApiClient({
    baseUrl: 'https://api.example.co.uk',
    fetchImpl: async () => {
      fetched = true;
      throw new Error('must not be called');
    },
  });
  await assert.rejects(
    () => guarded.decideQuote('qte_1', { type: 'approve', decisionId: 'dec_r3_none1' }),
    (e) => e.code === 'REVIEW_VERSION_REQUIRED' && e.outcomeUnknown === false,
  );
  assert.equal(fetched, false, 'no request sent without a reviewed version');
});

// ---- APEX-014: production configuration composition ----

test('R3-014: mismatched handler/service environments fail closed', async () => {
  const devService = new ApexService({
    store: new MemoryStore(),
    scryptParams: FAST_SCRYPT,
    environment: 'development',
  });
  const testService = new ApexService({
    store: new MemoryStore(),
    scryptParams: FAST_SCRYPT,
    environment: 'test',
  });
  const unnamedService = new ApexService({
    store: new MemoryStore(),
    scryptParams: FAST_SCRYPT,
  });
  for (const service of [devService, testService, unnamedService]) {
    assert.throws(
      () => createApexHttpHandler({ service, environment: 'production' }),
      (e) => e.code === 'UNSAFE_CONFIGURATION',
    );
  }
  // Omitted handler environment is production-safe by default, so it
  // also refuses a development service.
  assert.throws(
    () => createApexHttpHandler({ service: devService }),
    (e) => e.code === 'UNSAFE_CONFIGURATION',
  );
  // Matching non-production composition still works.
  assert.equal(
    typeof createApexHttpHandler({ service: devService, environment: 'development' }),
    'function',
  );
  assert.equal(
    typeof createApexHttpHandler({ service: testService, environment: 'test' }),
    'function',
  );

  // Unsafe storage in a production composition throws, via the factory
  // and via a hand-built service claiming production with memory store.
  assert.throws(
    () =>
      createApexApplication({
        store: new MemoryStore(),
        environment: 'production',
        scryptParams: { N: 32768 },
      }),
    (e) => e.code === 'SECURE_STORE_REQUIRED_IN_PRODUCTION',
  );
  const fakeProdService = {
    environment: 'production',
    configuration: {
      environment: 'production',
      storePersistentEncrypted: false, // in-memory
      scryptN: 32768,
      loginRateLimit: { maxAttempts: 5, windowMs: 900000 },
    },
  };
  assert.throws(
    () => createApexHttpHandler({ service: fakeProdService, environment: 'production' }),
    (e) => e.code === 'UNSAFE_CONFIGURATION',
  );
  const weakScryptService = {
    environment: 'production',
    configuration: {
      environment: 'production',
      storePersistentEncrypted: true,
      scryptN: 16384,
      loginRateLimit: { maxAttempts: 5, windowMs: 900000 },
    },
  };
  assert.throws(
    () => createApexHttpHandler({ service: weakScryptService, environment: 'production' }),
    (e) => e.code === 'UNSAFE_CONFIGURATION',
  );
  // Mismatch in the other direction (development handler over a
  // production service) is refused too, as are unknown factory options.
  assert.throws(
    () => createApexHttpHandler({ service: fakeProdService, environment: 'development' }),
    (e) => e.code === 'UNSAFE_CONFIGURATION',
  );
  assert.throws(
    () => createApexApplication({ store: new MemoryStore(), environment: 'development', bogus: 1 }),
    (e) => e.code === 'UNSAFE_CONFIGURATION',
  );
});

test('R3-014: production-safe factory startup succeeds in isolation (synthetic)', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'apex-r3-prod-'));
  try {
    const store = await EncryptedFileStore.open({
      filePath: path.join(dir, 'state.enc'),
      encryptionKey: Buffer.from(
        Array.from({ length: 32 }, (_, i) => (i * 37 + 11) % 256),
      ).toString('base64'),
    });
    const { service, handle, environment } = createApexApplication({
      store,
      environment: 'production',
      scryptParams: { N: 32768 },
      allowedOrigins: ['https://app.example.co.uk'],
    });
    assert.equal(environment, 'production');
    assert.equal(service.environment, 'production');
    assert.equal(service.configuration.storePersistentEncrypted, true);

    const health = await handle({ method: 'GET', url: '/health', headers: {} });
    assert.equal(health.status, 200);
    assert.deepEqual(JSON.parse(health.body), { ok: true });

    await service.provisionAccount({
      businessName: 'Test Plumbing Ltd',
      displayName: 'Test Owner',
      email: 'owner@example.co.uk',
      password: 'correct horse battery staple',
    });
    const login = await handle({
      method: 'POST',
      url: '/auth/login',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        email: 'owner@example.co.uk',
        password: 'correct horse battery staple',
      }),
      ip: '127.0.0.1',
    });
    assert.equal(login.status, 200, login.body);
    assert.match(login.headers['set-cookie'], /Secure/);
    assert.match(login.headers['set-cookie'], /HttpOnly/);

    // The same factory in development with a memory store still works.
    const dev = createApexApplication({
      store: new MemoryStore(),
      environment: 'development',
      scryptParams: FAST_SCRYPT,
      allowPublicRegistration: true,
    });
    assert.equal(dev.environment, 'development');
    assert.equal((await dev.handle({ method: 'GET', url: '/health', headers: {} })).status, 200);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// ---- APEX-019/020: booking guards ----

const SLOT_A = { startsAt: '2027-01-06T09:00:00Z', endsAt: '2027-01-06T10:00:00Z' };
const SLOT_B = { startsAt: '2027-01-06T11:00:00Z', endsAt: '2027-01-06T12:00:00Z' };
// Round 5: every confirm is gate-checked, so manual confirms need
// current settings + recorded fresh travel evidence (as dispatch
// would record). Assertions below are unchanged.
async function makeConfirmable(store, service, owner, quoteIds, {
  settings = true,
  evaluatedAt = '2027-01-05T09:00:00.000Z',
} = {}) {
  if (settings) {
    await service.saveSettings(owner, {
      serviceArea: { outwardPostcodes: ['SW6'] },
      schedule: { workingDays: [1, 2, 3, 4, 5], startTime: '08:00', endTime: '17:00' },
      capacity: { maxJobsPerDay: 4, maxOperatives: 2 },
      autoConfirmEnabled: false,
    });
  }
  await store.transact((state) => {
    for (const quoteId of quoteIds) {
      state.quotes[quoteId].travelEvidence = {
        provider: 'fixture', durationSeconds: 600, evaluatedAt,
      };
    }
  });
}


test('R3-019/020: past/expired hold cannot confirm, no outbox, key not consumed', async () => {
  const { store, service, setNow } = makeService();
  const owner = await principal(service);
  const { quote } = await service.createQuoteRecord(owner, quoteInput());
  const { hold } = await service.createHoldRecord(owner, { quoteId: quote.id, slot: SLOT_A });

  setNow('2027-01-06T09:00:00.000Z'); // exactly at slot start: not future
  await assert.rejects(
    () =>
      service.transitionHoldRecord(owner, hold.id, {
        transitionId: 'hold_r3_past1',
        action: 'confirm',
      }),
    (e) => e.code === 'HOLD_SLOT_IN_PAST' && e.status === 409,
  );
  setNow('2027-01-06T09:30:00.000Z'); // slot already started
  await assert.rejects(
    () =>
      service.transitionHoldRecord(owner, hold.id, {
        transitionId: 'hold_r3_past1',
        action: 'confirm',
      }),
    (e) => e.code === 'HOLD_SLOT_IN_PAST',
  );
  assert.equal((await service.listOutbox(owner)).outbox.length, 0, 'no outbox entry');
  assert.equal((await service.listHolds(owner)).holds[0].status, 'Held');

  // The blocked transitionId was not consumed: it can offer a future
  // alternative, which then confirms with a fresh key.
  const offered = await service.transitionHoldRecord(owner, hold.id, {
    transitionId: 'hold_r3_past1',
    action: 'alternative',
    alternativeSlot: { startsAt: '2027-01-07T09:00:00Z', endsAt: '2027-01-07T10:00:00Z' },
  });
  assert.equal(offered.applied, true);
  await makeConfirmable(store, service, owner, [quote.id], {
    evaluatedAt: '2027-01-06T09:30:00.000Z',
  });
  const confirmed = await service.transitionHoldRecord(owner, hold.id, {
    transitionId: 'hold_r3_past2',
    action: 'confirm',
  });
  assert.equal(confirmed.applied, true);
  assert.equal(confirmed.hold.slot.startsAt, '2027-01-07T09:00:00Z');
});

test('R3-019/020: two nonoverlapping holds for same quote cannot both confirm', async () => {
  const { store, service } = makeService();
  const owner = await principal(service);
  const { quote } = await service.createQuoteRecord(owner, quoteInput());
  await makeConfirmable(store, service, owner, [quote.id]);
  const holdA = (await service.createHoldRecord(owner, { quoteId: quote.id, slot: SLOT_A })).hold;
  const holdB = (await service.createHoldRecord(owner, { quoteId: quote.id, slot: SLOT_B })).hold;
  assert.notEqual(holdA.id, holdB.id);

  const confirmedA = await service.transitionHoldRecord(owner, holdA.id, {
    transitionId: 'hold_r3_a001',
    action: 'confirm',
  });
  assert.equal(confirmedA.applied, true);

  await assert.rejects(
    () =>
      service.transitionHoldRecord(owner, holdB.id, {
        transitionId: 'hold_r3_b001',
        action: 'confirm',
      }),
    (e) => e.code === 'HOLD_QUOTE_ALREADY_BOOKED' && e.status === 409,
  );
  const holds = (await service.listHolds(owner)).holds;
  assert.equal(holds.filter((h) => h.status === 'Confirmed').length, 1);
  assert.equal(holds.find((h) => h.id === holdB.id).status, 'Held');
  assert.equal((await service.listOutbox(owner)).outbox.length, 1, 'one outbox entry');

  // Retry of the applied confirm with the same key: duplicate, no
  // second outbox entry.
  const retry = await service.transitionHoldRecord(owner, holdA.id, {
    transitionId: 'hold_r3_a001',
    action: 'confirm',
  });
  assert.equal(retry.duplicate, true);
  assert.equal(retry.customerSend.outboxId, confirmedA.customerSend.outboxId);
  assert.equal((await service.listOutbox(owner)).outbox.length, 1);

  // After cancelling the confirmed booking, B confirms with its
  // original (unconsumed) key.
  await service.transitionHoldRecord(owner, holdA.id, {
    transitionId: 'hold_r3_a002',
    action: 'cancel',
  });
  const confirmedB = await service.transitionHoldRecord(owner, holdB.id, {
    transitionId: 'hold_r3_b001',
    action: 'confirm',
  });
  assert.equal(confirmedB.applied, true);
  assert.equal(confirmedB.hold.status, 'Confirmed');
});

test('R3-019/020: concurrent distinct-slot confirms for same quote — exactly one wins', async () => {
  const { store, service } = makeService();
  const owner = await principal(service);
  const { quote } = await service.createQuoteRecord(owner, quoteInput());
  await makeConfirmable(store, service, owner, [quote.id]);
  const holdA = (await service.createHoldRecord(owner, { quoteId: quote.id, slot: SLOT_A })).hold;
  const holdB = (await service.createHoldRecord(owner, { quoteId: quote.id, slot: SLOT_B })).hold;

  const results = await Promise.allSettled([
    service.transitionHoldRecord(owner, holdA.id, {
      transitionId: 'hold_r3_racea',
      action: 'confirm',
    }),
    service.transitionHoldRecord(owner, holdB.id, {
      transitionId: 'hold_r3_raceb',
      action: 'confirm',
    }),
  ]);
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
  const rejected = results.filter((r) => r.status === 'rejected');
  assert.equal(rejected.length, 1);
  assert.equal(rejected[0].reason.code, 'HOLD_QUOTE_ALREADY_BOOKED');
  assert.equal(
    (await service.listHolds(owner)).holds.filter((h) => h.status === 'Confirmed').length,
    1,
  );
  assert.equal((await service.listOutbox(owner)).outbox.length, 1, 'exactly one outbox entry');
});

test('R3-019/020: daily limit from settings is enforced; rejected quote cannot confirm', async () => {
  const { store, service } = makeService();
  const owner = await principal(service);
  await service.saveSettings(owner, {
    serviceArea: { outwardPostcodes: ['SW6'] },
    schedule: { workingDays: [1, 2, 3, 4, 5], startTime: '08:00', endTime: '17:00' },
    capacity: { maxJobsPerDay: 1, maxOperatives: 2, maxConcurrentJobs: 2 },
    autoConfirmEnabled: false,
  });
  const quoteA = (await service.createQuoteRecord(owner, quoteInput())).quote;
  const quoteB = (await service.createQuoteRecord(owner, quoteInput())).quote;
  const holdA = (await service.createHoldRecord(owner, { quoteId: quoteA.id, slot: SLOT_A })).hold;
  const holdB = (await service.createHoldRecord(owner, { quoteId: quoteB.id, slot: SLOT_B })).hold;
  await makeConfirmable(store, service, owner, [quoteA.id, quoteB.id], { settings: false });

  // Existing rule preserved: a Pending Review quote's hold may confirm
  // (no approval gate is invented here).
  assert.equal(quoteA.status, 'Pending Review');
  const confirmedA = await service.transitionHoldRecord(owner, holdA.id, {
    transitionId: 'hold_r3_day_a',
    action: 'confirm',
  });
  assert.equal(confirmedA.applied, true);

  // Second nonoverlapping job the same day exceeds maxJobsPerDay: 1.
  await assert.rejects(
    () =>
      service.transitionHoldRecord(owner, holdB.id, {
        transitionId: 'hold_r3_day_b',
        action: 'confirm',
      }),
    (e) => e.code === 'HOLD_DAILY_LIMIT_REACHED' && e.status === 409,
  );
  assert.equal((await service.listOutbox(owner)).outbox.length, 1);

  // A different day is fine.
  const quoteC = (await service.createQuoteRecord(owner, quoteInput())).quote;
  const holdC = (
    await service.createHoldRecord(owner, {
      quoteId: quoteC.id,
      slot: { startsAt: '2027-01-07T09:00:00Z', endsAt: '2027-01-07T10:00:00Z' },
    })
  ).hold;
  await makeConfirmable(store, service, owner, [quoteC.id], { settings: false });
  const confirmedC = await service.transitionHoldRecord(owner, holdC.id, {
    transitionId: 'hold_r3_day_c',
    action: 'confirm',
  });
  assert.equal(confirmedC.applied, true);

  // A terminally Rejected quote is not eligible to confirm a booking.
  const quoteD = (await service.createQuoteRecord(owner, quoteInput())).quote;
  const holdD = (
    await service.createHoldRecord(owner, {
      quoteId: quoteD.id,
      slot: { startsAt: '2027-01-08T09:00:00Z', endsAt: '2027-01-08T10:00:00Z' },
    })
  ).hold;
  await service.decideQuote(owner, quoteD.id, { decisionId: 'dec_r3_rej01', type: 'reject' });
  await assert.rejects(
    () =>
      service.transitionHoldRecord(owner, holdD.id, {
        transitionId: 'hold_r3_rej01',
        action: 'confirm',
      }),
    (e) => e.code === 'HOLD_QUOTE_NOT_ELIGIBLE' && e.status === 409,
  );
});
