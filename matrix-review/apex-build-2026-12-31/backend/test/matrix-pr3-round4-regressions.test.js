import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  ApexService,
  DispatchService,
  EncryptedFileStore,
  MemoryStore,
  MockRoutingProvider,
  OutboxWorker,
  ReconciliationAuthority,
  createApexApplication,
  createApexHttpHandler,
  createEtaService,
} from '../src/index.js';
import { createApexApiClient } from '../../frontend/api-client.js';

// Matrix PR3 round 4 FAILED findings (comment 8263561161).
// Synthetic data, mocked providers/fetch only, no network/keys/spend.

const NOW = new Date('2027-01-04T08:00:00Z'); // Monday
const OWNER = {
  businessName: 'Test Plumbing Ltd',
  displayName: 'Test Owner',
  email: 'owner@example.co.uk',
  password: 'correct horse battery staple',
};
const SETTINGS = {
  serviceArea: { outwardPostcodes: ['SW6'] },
  schedule: {
    workingDays: [1, 2, 3, 4, 5],
    startTime: '08:00',
    endTime: '17:00',
    bufferMinutes: 15,
  },
  capacity: { maxJobsPerDay: 4, maxOperatives: 2 },
  autoConfirmEnabled: false,
};

async function setup({ failures = {}, withEta = true, settings = SETTINGS, provider = null } = {}) {
  const store = new MemoryStore();
  const service = new ApexService({
    store,
    scryptParams: { N: 16384 },
    now: () => NOW,
    environment: 'development',
  });
  const created = await service.provisionAccount(OWNER);
  const principal = await service.authenticate(created.session.token);
  if (settings) await service.saveSettings(principal, settings);
  const routingProvider =
    provider ?? new MockRoutingProvider({ environment: 'development', failures, now: () => NOW });
  const etaService = withEta
    ? createEtaService({ provider: routingProvider, environment: 'development', now: () => NOW })
    : null;
  const dispatch = new DispatchService({
    service,
    store,
    etaService,
    now: () => NOW,
    environment: 'development',
  });
  return { store, service, principal, provider: routingProvider, etaService, dispatch, token: created.session.token };
}

function dispatchInput(overrides = {}) {
  return {
    intakeKey: 'intake-r4-000001',
    source: 'manual',
    customer: { name: 'Customer One', email: 'customer@example.co.uk', phone: '07000000000' },
    job: {
      trade: 'Plumbing',
      summary: 'Fix the leaking tap',
      siteAddress: '1 Test Street',
      sitePostcode: 'SW6 1AA',
      appointmentAt: '2027-01-05T09:00:00',
      appointmentTimeZone: 'Europe/London',
    },
    originAddress: '2 Base Road, SW6 2BB',
    lines: [{ description: 'Labour', quantity: 1, ratePence: 5000 }],
    ...overrides,
  };
}

// Round 6 (APEX-018): reconciliation requires a signed capability
// issued after provider verification; self-declared actor/proof no
// longer suffices. Test-only secret + mocked verifier.
const RECON_SECRET = 'test-only-reconciliation-secret-0123456789';
function reconAuthority(verifier = async () => true) {
  return new ReconciliationAuthority({
    secret: RECON_SECRET,
    providerVerifier: verifier,
    now: () => NOW,
  });
}
async function reconcileWithCapability(worker, authority, store, entryId, { outcome, actor, proof, reason }) {
  const entry = store.read().outbox[entryId];
  const fullProof = {
    assertedOutcome: outcome === 'pending' ? 'not-delivered' : outcome,
    entryId,
    idempotencyKey: entry.dedupeKey,
    checkedAt: NOW.toISOString(),
    ...proof,
  };
  const capability = await authority.issueCapability({ actor, entry, outcome, proof: fullProof });
  return worker.reconcile(entryId, { outcome, reason, actor, proof: fullProof, capability });
}

const counts = (store) => ({
  quotes: Object.keys(store.read().quotes).length,
  holds: Object.keys(store.read().holds).length,
  outbox: Object.keys(store.read().outbox).length,
  dispatches: Object.keys(store.read().dispatches).length,
});

// ---- Finding 1: composed dispatch under one verified environment ----

test('R4-014/022/052: production handler/factory refuse development fixture dispatch', async () => {
  const { service, dispatch, etaService, store } = await setup();
  // Production handler over the development composition: refused.
  assert.throws(
    () => createApexHttpHandler({ service, dispatchService: dispatch, environment: 'production' }),
    (e) => e.code === 'UNSAFE_CONFIGURATION',
  );
  // Hand-rolled dispatch object: refused, never trusted.
  assert.throws(
    () =>
      createApexHttpHandler({
        service,
        dispatchService: { submitDispatch: async () => ({}) },
        environment: 'development',
      }),
    (e) => e.code === 'UNSAFE_CONFIGURATION',
  );
  // Factory in production with a development fixture ETA: refused at
  // construction, not silently dropped to a 503.
  assert.throws(
    () => createApexApplication({ store: new MemoryStore(), etaService, environment: 'production' }),
    (e) => ['UNSAFE_CONFIGURATION', 'SECURE_STORE_REQUIRED_IN_PRODUCTION'].includes(e.code),
  );
  // Factory with a prebuilt development dispatch but production named.
  assert.throws(
    () => createApexApplication({ dispatchService: dispatch, environment: 'production' }),
    (e) => e.code === 'UNSAFE_CONFIGURATION',
  );
  // Dispatch constructor: hand-rolled ETA wrapper and mismatched
  // store and unnamed service all refuse.
  assert.throws(
    () =>
      new DispatchService({
        service,
        store,
        etaService: { getRouteEta: async () => ({}), geocode: async () => ({}) },
        environment: 'development',
      }),
    (e) => e.code === 'UNSAFE_CONFIGURATION',
  );
  assert.throws(
    () => new DispatchService({ service, store: new MemoryStore(), etaService, environment: 'development' }),
    (e) => e.code === 'UNSAFE_CONFIGURATION',
  );
  const unnamedStore = new MemoryStore();
  const unnamed = new ApexService({ store: unnamedStore, scryptParams: { N: 16384 } });
  assert.throws(
    () => new DispatchService({ service: unnamed, store: unnamedStore, etaService: null, environment: 'development' }),
    (e) => e.code === 'UNSAFE_CONFIGURATION',
  );
});

test('R4-014: factory honours dispatchService and etaService — dispatch actually invoked', async () => {
  // Prebuilt dispatchService option: used, not dropped (no 503).
  const first = await setup();
  const appA = createApexApplication({
    dispatchService: first.dispatch,
    environment: 'development',
  });
  assert.equal(appA.dispatchService, first.dispatch);
  const authA = { authorization: `Bearer ${first.token}`, 'content-type': 'application/json' };
  const resA = await appA.handle({
    method: 'POST',
    url: '/dispatch',
    headers: authA,
    body: JSON.stringify(dispatchInput()),
  });
  assert.equal(resA.status, 201);
  const bodyA = JSON.parse(resA.body);
  assert.equal(bodyA.dispatch.quote.status, 'Pending Review');
  assert.equal(bodyA.dispatch.eta.provider, 'fixture', 'development fixture, honestly labelled');

  // etaService option: factory builds dispatch on its own service+store.
  const store = new MemoryStore();
  const provider = new MockRoutingProvider({ environment: 'development', now: () => NOW });
  const etaService = createEtaService({ provider, environment: 'development', now: () => NOW });
  const appB = createApexApplication({
    store,
    etaService,
    environment: 'development',
    now: () => NOW,
    scryptParams: { N: 16384 },
  });
  assert.ok(appB.dispatchService, 'factory composed a dispatch service');
  const created = await appB.service.provisionAccount(OWNER);
  const principal = await appB.service.authenticate(created.session.token);
  await appB.service.saveSettings(principal, SETTINGS);
  const resB = await appB.handle({
    method: 'POST',
    url: '/dispatch',
    headers: { authorization: `Bearer ${created.session.token}`, 'content-type': 'application/json' },
    body: JSON.stringify(dispatchInput({ intakeKey: 'intake-r4-factory1' })),
  });
  assert.equal(resB.status, 201);
  assert.equal(JSON.parse(resB.body).dispatch.quote.status, 'Pending Review');
});

// ---- Finding 2: atomic intake across instances / interruption ----

test('R4-030: two DispatchService instances sharing one store create exactly one quote/hold/outbox', async () => {
  const { store, service, principal, etaService } = await setup();
  const other = new DispatchService({
    service,
    store,
    etaService,
    now: () => NOW,
    environment: 'development',
  });
  const input = dispatchInput({
    intakeKey: 'intake-r4-race01',
    job: { ...dispatchInput().job, sitePostcode: 'E1 6AN' }, // gate fail -> hold
  });
  const first = new DispatchService({ service, store, etaService, now: () => NOW, environment: 'development' });
  const [a, b] = await Promise.all([
    first.submitDispatch(principal, input),
    other.submitDispatch(principal, input),
  ]);
  assert.equal([a, b].filter((r) => r.duplicate === false).length, 1);
  assert.equal([a, b].filter((r) => r.duplicate === true).length, 1);
  assert.equal(a.dispatch.quote.id, b.dispatch.quote.id);
  assert.deepEqual(counts(store), { quotes: 1, holds: 1, outbox: 1, dispatches: 1 });
  // Replay across instances reconciles, still one of everything.
  const replay = await other.submitDispatch(principal, input);
  assert.equal(replay.duplicate, true);
  assert.deepEqual(counts(store), { quotes: 1, holds: 1, outbox: 1, dispatches: 1 });
});

test('R4-030: interruption after reservation + same-key retry resumes, never duplicates', async () => {
  const { store, service, principal, dispatch } = await setup();
  const input = dispatchInput({ intakeKey: 'intake-r4-crash1' });
  const originalCommit = service.commitDispatch.bind(service);
  let crashed = false;
  service.commitDispatch = async (...args) => {
    if (!crashed) {
      crashed = true;
      throw new Error('simulated interruption before registry commit');
    }
    return originalCommit(...args);
  };
  await assert.rejects(() => dispatch.submitDispatch(principal, input), /interruption/);
  assert.equal(counts(store).quotes, 0, 'nothing half-created');
  assert.equal(counts(store).dispatches, 1, 'durable reservation remains');
  service.commitDispatch = originalCommit;
  const retry = await dispatch.submitDispatch(principal, input);
  assert.equal(retry.duplicate, false);
  assert.equal(retry.dispatch.quote.status, 'Pending Review');
  assert.deepEqual(counts(store), { quotes: 1, holds: 0, outbox: 1, dispatches: 1 });
  const replay = await dispatch.submitDispatch(principal, input);
  assert.equal(replay.duplicate, true);
  assert.equal(replay.dispatch.quote.id, retry.dispatch.quote.id);
  assert.deepEqual(counts(store), { quotes: 1, holds: 0, outbox: 1, dispatches: 1 });
});

test('R4-030: reserved intake survives encrypted-store restart and completes once', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'apex-r4-'));
  const filePath = path.join(dir, 'state.enc');
  const key = Buffer.from(Array.from({ length: 32 }, (_, i) => i * 7 + 1)).toString('base64');
  try {
    const store1 = await EncryptedFileStore.open({ filePath, encryptionKey: key });
    const service1 = new ApexService({
      store: store1, scryptParams: { N: 16384 }, now: () => NOW, environment: 'development',
    });
    const created = await service1.provisionAccount(OWNER);
    const principal1 = await service1.authenticate(created.session.token);
    await service1.saveSettings(principal1, SETTINGS);
    const eta1 = createEtaService({
      provider: new MockRoutingProvider({ environment: 'development', now: () => NOW }),
      environment: 'development', now: () => NOW,
    });
    const dispatch1 = new DispatchService({
      service: service1, store: store1, etaService: eta1, now: () => NOW, environment: 'development',
    });
    const input = dispatchInput({ intakeKey: 'intake-r4-restart' });
    const originalCommit = service1.commitDispatch.bind(service1);
    service1.commitDispatch = async () => { throw new Error('simulated crash'); };
    await assert.rejects(() => dispatch1.submitDispatch(principal1, input), /crash/);
    service1.commitDispatch = originalCommit;

    // Restart: reopen the encrypted store, rebuild service+dispatch.
    const store2 = await EncryptedFileStore.open({ filePath, encryptionKey: key });
    const service2 = new ApexService({
      store: store2, scryptParams: { N: 16384 }, now: () => NOW, environment: 'development',
    });
    const principal2 = await service2.authenticate(created.session.token);
    const eta2 = createEtaService({
      provider: new MockRoutingProvider({ environment: 'development', now: () => NOW }),
      environment: 'development', now: () => NOW,
    });
    const dispatch2 = new DispatchService({
      service: service2, store: store2, etaService: eta2, now: () => NOW, environment: 'development',
    });
    const retry = await dispatch2.submitDispatch(principal2, input);
    assert.equal(retry.duplicate, false);
    assert.deepEqual(counts(store2), { quotes: 1, holds: 0, outbox: 1, dispatches: 1 });
    const replay = await dispatch2.submitDispatch(principal2, input);
    assert.equal(replay.duplicate, true);
    assert.deepEqual(counts(store2), { quotes: 1, holds: 0, outbox: 1, dispatches: 1 });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// ---- Finding 3: acknowledgement + delivery semantics ----

function jsonFetch(body, status = 200) {
  return async () => ({
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => null },
    text: async () => JSON.stringify(body),
  });
}

test('R4-018: decision ack must match action status, reviewed version and effect', async () => {
  const base = {
    applied: true,
    decisionId: 'dec_r4_00001',
    decisionType: 'approve',
    quoteId: 'qte_1',
    status: 'Approved',
    quoteVersion: 2,
    // Round 5: embedded quote with the recorded decision is part of
    // the real server ack and is required identity evidence.
    quote: {
      id: 'qte_1', status: 'Approved', quoteVersion: 2,
      decision: {
        processedDecisionIds: ['dec_r4_00001'],
        history: [{ decisionId: 'dec_r4_00001', type: 'approve' }],
      },
    },
    customerSend: { outboxId: 'out_1', status: 'pending' },
  };
  const badAcks = [
    { ...base, status: 'Banana' },
    { ...base, status: 'Pending Review' },
    { ...base, quoteVersion: 1 }, // inconsistent with reviewedVersion 2
    { ...base, quoteVersion: '2' },
    { ...base, customerSend: null },
    { ...base, customerSend: { status: 'pending' } },
    { ...base, decisionId: 'dec_other_01' },
    { ...base, decisionType: 'reject' },
  ];
  for (const ack of badAcks) {
    const client = createApexApiClient({ baseUrl: 'https://api.example.co.uk', fetchImpl: jsonFetch(ack) });
    const error = await client
      .decideQuote('qte_1', { type: 'approve', decisionId: 'dec_r4_00001', reviewedVersion: 2 })
      .catch((e) => e);
    assert.equal(error.outcomeUnknown, true, JSON.stringify(ack));
    assert.equal(error.idempotencyKey, 'dec_r4_00001', 'original retry key preserved');
  }
  // Change ack claiming a customer send is malformed; honest one passes.
  const changeBad = createApexApiClient({
    baseUrl: 'https://api.example.co.uk',
    fetchImpl: jsonFetch({
      applied: true, decisionId: 'dec_r4_00002', decisionType: 'change', quoteId: 'qte_1',
      status: 'Change Requested', quoteVersion: 1,
      quote: {
        id: 'qte_1', status: 'Change Requested', quoteVersion: 1,
        decision: {
          processedDecisionIds: ['dec_r4_00002'],
          history: [{ decisionId: 'dec_r4_00002', type: 'change' }],
        },
      },
      customerSend: { outboxId: 'out_1', status: 'pending' },
    }),
  });
  const changeError = await changeBad
    .decideQuote('qte_1', { type: 'change', decisionId: 'dec_r4_00002' })
    .catch((e) => e);
  assert.equal(changeError.outcomeUnknown, true);
  assert.equal(changeError.idempotencyKey, 'dec_r4_00002');

  const good = createApexApiClient({ baseUrl: 'https://api.example.co.uk', fetchImpl: jsonFetch(base) });
  const ack = await good.decideQuote('qte_1', {
    type: 'approve', decisionId: 'dec_r4_00001', reviewedVersion: 2,
  });
  assert.equal(ack.status, 'Approved');
});

test('R4-018: dispatch and hold acks are action/identity validated', async () => {
  const goodDispatch = {
    duplicate: false,
    dispatch: {
      intakeKey: 'intake-r4-ack01', branch: 'pending-review',
      quote: { id: 'qte_1', status: 'Pending Review' },
      customerSend: false, calendarEvent: false, mapsCallMade: true,
      routing: { attempted: true, cacheHit: false, outcome: 'succeeded' },
      hold: null,
      outbox: { id: 'out_1', kind: 'make-quote-log', status: 'pending' },
    },
  };
  for (const ack of [
    { ok: true },
    { ...goodDispatch, dispatch: { ...goodDispatch.dispatch, intakeKey: 'intake-other-1' } },
    { ...goodDispatch, dispatch: { ...goodDispatch.dispatch, quote: { id: 'qte_1', status: 'Approved' } } },
    { ...goodDispatch, dispatch: { ...goodDispatch.dispatch, customerSend: true } },
    { duplicate: 'no', dispatch: goodDispatch.dispatch },
  ]) {
    const client = createApexApiClient({ baseUrl: 'https://api.example.co.uk', fetchImpl: jsonFetch(ack) });
    const error = await client
      .submitDispatch({ source: 'manual' }, { intakeKey: 'intake-r4-ack01' })
      .catch((e) => e);
    assert.equal(error.outcomeUnknown, true, JSON.stringify(ack));
    assert.equal(error.intakeKey, 'intake-r4-ack01');
  }
  const okClient = createApexApiClient({ baseUrl: 'https://api.example.co.uk', fetchImpl: jsonFetch(goodDispatch) });
  assert.equal((await okClient.submitDispatch({}, { intakeKey: 'intake-r4-ack01' })).duplicate, false);

  const goodHold = {
    applied: true, transitionId: 'hold_r4_0001', action: 'confirm',
    hold: {
      id: 'hold_1', quoteId: 'qte_1', status: 'Confirmed',
      slot: { startsAt: '2027-01-06T09:00:00Z', endsAt: '2027-01-06T10:00:00Z' },
      alternativeSlot: null,
      history: [{ action: 'confirm', fromStatus: 'Held', toStatus: 'Confirmed' }],
    },
    customerSend: { outboxId: 'out_1', status: 'pending' },
  };
  for (const ack of [
    { ...goodHold, hold: { ...goodHold.hold, status: 'Held' } },
    { ...goodHold, hold: { ...goodHold.hold, id: 'hold_2' } },
    { applied: true, action: 'confirm', hold: goodHold.hold, customerSend: goodHold.customerSend },
    { ...goodHold, customerSend: null },
    { ...goodHold, transitionId: 'hold_other_1' },
  ]) {
    const client = createApexApiClient({ baseUrl: 'https://api.example.co.uk', fetchImpl: jsonFetch(ack) });
    const error = await client
      .decideHold('hold_1', { action: 'confirm', transitionId: 'hold_r4_0001' })
      .catch((e) => e);
    assert.equal(error.outcomeUnknown, true, JSON.stringify(ack));
    assert.equal(error.transitionId, 'hold_r4_0001');
  }
  const holdOk = createApexApiClient({ baseUrl: 'https://api.example.co.uk', fetchImpl: jsonFetch(goodHold) });
  assert.equal(
    (await holdOk.decideHold('hold_1', { action: 'confirm', transitionId: 'hold_r4_0001' })).hold.status,
    'Confirmed',
  );
});

test('R4-018: stalled response body times out as unknown outcome with original key', async () => {
  const stalledReader = {
    getReader: () => ({ read: () => new Promise(() => {}), cancel: async () => {} }),
  };
  for (const fetchImpl of [
    async () => ({ ok: true, status: 200, headers: { get: () => null }, body: stalledReader, text: async () => '' }),
    async () => ({ ok: true, status: 200, headers: { get: () => null }, text: () => new Promise(() => {}) }),
  ]) {
    const client = createApexApiClient({
      baseUrl: 'https://api.example.co.uk', fetchImpl, timeoutMs: 50,
    });
    const started = Date.now();
    const error = await client
      .decideQuote('qte_1', { type: 'approve', decisionId: 'dec_r4_stall1', reviewedVersion: 1 })
      .catch((e) => e);
    assert.ok(Date.now() - started < 2000, 'deadline covers body consumption');
    assert.equal(error.outcomeUnknown, true);
    assert.equal(error.idempotencyKey, 'dec_r4_stall1');
  }
});

test('R4-018: generic connection loss is unconfirmed (never auto-retried); reconciliation is durable', async () => {
  const { store, principal, dispatch } = await setup();
  await dispatch.submitDispatch(principal, dispatchInput({ intakeKey: 'intake-r4-outbox1' }));
  const entryId = Object.values(store.read().outbox)[0].id;
  let deliveries = 0;
  const seenKeys = [];
  let mode = 'connection-lost';
  const transport = {
    async deliver(entry) {
      deliveries += 1;
      seenKeys.push(entry.idempotencyKey);
      if (mode === 'connection-lost') throw new Error('socket hang up');
      if (mode === 'malformed') return { outcome: 'banana' };
      return { outcome: 'delivered' };
    },
  };
  const authority = reconAuthority();
  const worker = new OutboxWorker({
    store, transport, now: () => NOW, baseBackoffMs: 1, reconciliationAuthority: authority,
  });
  assert.equal((await worker.runOnce())[0].outcome, 'unconfirmed');
  assert.equal((await worker.runOnce()).length, 0, 'uncertain delivery is not auto-retried');
  assert.equal(deliveries, 1);
  let entry = store.read().outbox[entryId];
  assert.equal(entry.status, 'unconfirmed');
  assert.equal(entry.reconciliationRequired, true);

  // Proved not delivered -> back to pending, retry with SAME key.
  const reconciled = await reconcileWithCapability(worker, authority, store, entryId, {
    outcome: 'pending', reason: 'Provider log shows no delivery',
    actor: { id: 'owner-1', role: 'owner', accountId: principal.accountId },
    proof: { source: 'provider-log', reference: 'prov-check-r4-1' },
  });
  assert.equal(reconciled.status, 'pending');
  assert.equal(reconciled.reconciliation.reason, 'Provider log shows no delivery');
  mode = 'delivered';
  assert.equal((await worker.runOnce())[0].outcome, 'delivered');
  assert.equal(deliveries, 2);
  assert.equal(seenKeys[0], seenKeys[1], 'same idempotency key after reconciliation');

  // Malformed transport result is also uncertain, and a definite
  // failure is the only retryable shape.
  const second = await setup();
  await second.dispatch.submitDispatch(second.principal, dispatchInput({ intakeKey: 'intake-r4-outbox2' }));
  const malformedWorker = new OutboxWorker({
    store: second.store,
    transport: { async deliver() { return null; } },
    now: () => NOW,
  });
  assert.equal((await malformedWorker.runOnce())[0].outcome, 'unconfirmed');

  const third = await setup();
  await third.dispatch.submitDispatch(third.principal, dispatchInput({ intakeKey: 'intake-r4-outbox3' }));
  let attempts = 0;
  let clockMs = NOW.getTime();
  const definiteWorker = new OutboxWorker({
    store: third.store,
    transport: {
      async deliver() {
        attempts += 1;
        if (attempts === 1) {
          const error = new Error('rejected before sending');
          error.definiteFailure = true;
          throw error;
        }
        return { outcome: 'delivered' };
      },
    },
    now: () => new Date(clockMs),
    baseBackoffMs: 1,
  });
  assert.equal((await definiteWorker.runOnce())[0].outcome, 'pending', 'definite failure retries');
  clockMs += 10;
  assert.equal((await definiteWorker.runOnce())[0].outcome, 'delivered');
});

test('R4-018: interrupted sending recovers to unconfirmed without duplicate delivery', async () => {
  const { store, principal, dispatch } = await setup();
  await dispatch.submitDispatch(principal, dispatchInput({ intakeKey: 'intake-r4-sending' }));
  const entryId = Object.values(store.read().outbox)[0].id;
  // Simulate a worker that claimed the entry then crashed.
  await store.transact((state) => {
    const entry = state.outbox[entryId];
    entry.status = 'sending';
    entry.attempts = 1;
    entry.sendingSince = new Date(NOW.getTime() - 60 * 60 * 1000).toISOString();
    entry.lastAttemptAt = entry.sendingSince;
  });
  let deliveries = 0;
  const authority = reconAuthority();
  const worker = new OutboxWorker({
    store,
    transport: { async deliver() { deliveries += 1; return { outcome: 'delivered' }; } },
    now: () => NOW,
    reconciliationAuthority: authority,
  });
  assert.deepEqual(await worker.recoverInterruptedSending(), [entryId]);
  assert.equal(store.read().outbox[entryId].status, 'unconfirmed');
  assert.equal((await worker.runOnce()).length, 0, 'recovered entry is not re-delivered');
  assert.equal(deliveries, 0);
  const reconciled = await reconcileWithCapability(worker, authority, store, entryId, {
    outcome: 'delivered', reason: 'Customer confirmed receipt',
    actor: { id: 'owner-1', role: 'owner', accountId: principal.accountId },
    proof: { source: 'customer-confirmation', reference: 'cust-confirm-r4-1' },
  });
  assert.equal(reconciled.status, 'delivered');
  assert.equal(deliveries, 0, 'reconciliation never sends');
});

// ---- Finding 4: booking gates rechecked at confirm, no override ----

test('R4-019/020/026: gate-failed dispatch hold cannot ordinary-confirm until evidence passes', async () => {
  const { store, service, principal, dispatch } = await setup();
  const { dispatch: result } = await dispatch.submitDispatch(principal, dispatchInput({
    intakeKey: 'intake-r4-gate01',
    job: { ...dispatchInput().job, sitePostcode: 'E1 6AN' },
  }));
  assert.ok(result.hold, 'out-of-area dispatch creates provisional hold');
  assert.equal(result.hold.gateSnapshot.gates.withinServiceArea, false);
  const outboxBefore = counts(store).outbox;
  await assert.rejects(
    () => service.transitionHoldRecord(principal, result.hold.id, {
      transitionId: 'hold_r4_gate1', action: 'confirm',
    }),
    (e) => e.code === 'HOLD_GATE_FAILED' && e.status === 409,
  );
  assert.equal((await service.listHolds(principal)).holds[0].status, 'Held');
  assert.equal(counts(store).outbox, outboxBefore, 'no customer message enqueued');
  // No client override exists.
  await assert.rejects(
    () => service.transitionHoldRecord(principal, result.hold.id, {
      transitionId: 'hold_r4_gate2', action: 'confirm', gateOverride: true,
    }),
    (e) => e.code === 'FORBIDDEN_FIELD',
  );
  // Fix the evidence (widen service area): same transitionId now
  // confirms, because the blocked attempt did not consume it.
  await service.saveSettings(principal, {
    ...SETTINGS,
    serviceArea: { outwardPostcodes: ['SW6', 'E1'] },
  });
  const confirmed = await service.transitionHoldRecord(principal, result.hold.id, {
    transitionId: 'hold_r4_gate1', action: 'confirm',
  });
  assert.equal(confirmed.applied, true);
  assert.equal(confirmed.hold.status, 'Confirmed');
  assert.equal(confirmed.gateCheck.failedGates.length, 0);
  assert.equal(counts(store).outbox, outboxBefore + 1);
});

test('R4-019/020/026: hours and travel gates are rechecked against current evidence', async () => {
  // Hours: Saturday appointment under Mon-Fri schedule.
  const hours = await setup();
  const { dispatch: saturday } = await hours.dispatch.submitDispatch(hours.principal, dispatchInput({
    intakeKey: 'intake-r4-hours1',
    job: { ...dispatchInput().job, appointmentAt: '2027-01-09T09:00:00' }, // Saturday
  }));
  assert.equal(saturday.gates.scheduleAvailable, false);
  await assert.rejects(
    () => hours.service.transitionHoldRecord(hours.principal, saturday.hold.id, {
      transitionId: 'hold_r4_hours', action: 'confirm',
    }),
    (e) => e.code === 'HOLD_GATE_FAILED',
  );
  await hours.service.saveSettings(hours.principal, {
    ...SETTINGS,
    schedule: { ...SETTINGS.schedule, workingDays: [1, 2, 3, 4, 5, 6] },
  });
  const hoursConfirmed = await hours.service.transitionHoldRecord(hours.principal, saturday.hold.id, {
    transitionId: 'hold_r4_hours', action: 'confirm',
  });
  assert.equal(hoursConfirmed.hold.status, 'Confirmed');

  // Travel: appointment in 20 minutes, ETA 31 min + 15 buffer.
  const travel = await setup();
  const { dispatch: soon } = await travel.dispatch.submitDispatch(travel.principal, dispatchInput({
    intakeKey: 'intake-r4-travel',
    job: { ...dispatchInput().job, appointmentAt: '2027-01-04T08:20:00' },
  }));
  assert.equal(soon.gates.travelFeasible, false);
  assert.ok(soon.hold);
  await assert.rejects(
    () => travel.service.transitionHoldRecord(travel.principal, soon.hold.id, {
      transitionId: 'hold_r4_trav1', action: 'confirm',
    }),
    (e) => e.code === 'HOLD_GATE_FAILED',
  );
  // Offering a later slot travel actually fits is the route through.
  const offered = await travel.service.transitionHoldRecord(travel.principal, soon.hold.id, {
    transitionId: 'hold_r4_trav2',
    action: 'alternative',
    alternativeSlot: { startsAt: '2027-01-04T11:00:00Z', endsAt: '2027-01-04T12:00:00Z' },
  });
  assert.equal(offered.applied, true);
  const travelConfirmed = await travel.service.transitionHoldRecord(travel.principal, soon.hold.id, {
    transitionId: 'hold_r4_trav3', action: 'confirm',
  });
  assert.equal(travelConfirmed.hold.status, 'Confirmed');
  assert.equal(travelConfirmed.gateCheck.gates.travelFeasible, true);
});

// ---- Finding 5: honest routing / quote-log records ----

test('R4-025/027: routing log records actual attempted/outcome in result and quote-log payload', async () => {
  const payloadOf = (store) => Object.values(store.read().outbox)[0].payload;

  // Routing unconfigured: no call, claimed nowhere.
  const unconfigured = await setup({ withEta: false });
  const a = await unconfigured.dispatch.submitDispatch(unconfigured.principal, dispatchInput({
    intakeKey: 'intake-r4-log001',
  }));
  assert.equal(a.dispatch.mapsCallMade, false);
  assert.equal(a.dispatch.routing.attempted, false);
  assert.equal(a.dispatch.routing.outcome, 'not-attempted');
  assert.equal(a.dispatch.routing.reasonCode, 'ROUTING_NOT_CONFIGURED');
  assert.equal(payloadOf(unconfigured.store).mapsCall, false);
  assert.equal(payloadOf(unconfigured.store).routing.outcome, 'not-attempted');

  // Missing origin: no call.
  const missingOrigin = await setup();
  const b = await missingOrigin.dispatch.submitDispatch(missingOrigin.principal, dispatchInput({
    intakeKey: 'intake-r4-log002', originAddress: undefined,
  }));
  assert.equal(b.dispatch.mapsCallMade, false);
  assert.equal(b.dispatch.routing.reasonCode, 'ROUTE_INPUT_MISSING');
  assert.equal(payloadOf(missingOrigin.store).mapsCall, false);
  assert.equal(missingOrigin.provider.calls.length, 0);

  // Failed geocode: attempted, route not attempted.
  const badGeocode = await setup({ failures: { '1 nowhere, sw6 1aa': 'INVALID_ADDRESS' } });
  const c = await badGeocode.dispatch.submitDispatch(badGeocode.principal, dispatchInput({
    intakeKey: 'intake-r4-log003',
    job: { ...dispatchInput().job, siteAddress: '1 Nowhere' },
  }));
  assert.equal(c.dispatch.mapsCallMade, true);
  assert.equal(c.dispatch.routing.geocodeOutcome, 'failed');
  assert.equal(c.dispatch.routing.routeAttempted, false);
  assert.equal(c.dispatch.routing.outcome, 'failed');
  assert.equal(payloadOf(badGeocode.store).mapsCall, true);
  assert.equal(payloadOf(badGeocode.store).routing.reasonCode, 'INVALID_ADDRESS');

  // Geocode succeeds, route fails: both stages recorded honestly.
  class RouteFailProvider extends MockRoutingProvider {
    async getRouteEta() {
      const error = new Error('no route');
      error.code = 'NO_ROUTE';
      throw error;
    }
  }
  const routeFail = await setup({
    provider: new RouteFailProvider({ environment: 'development', now: () => NOW }),
  });
  const d = await routeFail.dispatch.submitDispatch(routeFail.principal, dispatchInput({
    intakeKey: 'intake-r4-log004',
  }));
  assert.equal(d.dispatch.routing.geocodeOutcome, 'succeeded');
  assert.equal(d.dispatch.routing.routeOutcome, 'failed');
  assert.equal(d.dispatch.eta, null);
  assert.ok(d.dispatch.geocode, 'successful geocode is not erased by route failure');
  assert.equal(payloadOf(routeFail.store).routing.outcome, 'failed');

  // Invalid appointment: hold branch, no call claimed.
  const invalid = await setup();
  const e = await invalid.dispatch.submitDispatch(invalid.principal, dispatchInput({
    intakeKey: 'intake-r4-log005',
    job: { ...dispatchInput().job, appointmentAt: '2027-02-30T09:00:00Z' },
  }));
  assert.equal(e.dispatch.branch, 'hold');
  assert.equal(e.dispatch.mapsCallMade, false);
  assert.equal(payloadOf(invalid.store).mapsCall, false);
  assert.equal(payloadOf(invalid.store).status, 'Hold');
  assert.equal(invalid.provider.calls.length, 0);

  // Successful route: attempted + succeeded, provider named.
  const ok = await setup();
  const f = await ok.dispatch.submitDispatch(ok.principal, dispatchInput({
    intakeKey: 'intake-r4-log006',
  }));
  assert.equal(f.dispatch.mapsCallMade, true);
  assert.equal(f.dispatch.routing.outcome, 'succeeded');
  assert.equal(f.dispatch.routing.geocodeOutcome, 'succeeded');
  assert.equal(f.dispatch.routing.routeOutcome, 'succeeded');
  assert.equal(payloadOf(ok.store).mapsCall, true);
  assert.equal(payloadOf(ok.store).routing.provider, 'fixture');
  assert.equal(f.dispatch.quote.status, 'Pending Review');
});
