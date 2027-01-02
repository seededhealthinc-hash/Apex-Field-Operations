import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  ApexService,
  DispatchService,
  GoogleMapsRoutingAdapter,
  MemoryStore,
  MockRoutingProvider,
  OutboxWorker,
  ReconciliationAuthority,
  createApexHttpHandler,
  createEtaService,
} from '../src/index.js';
import { createApexApiClient } from '../../frontend/api-client.js';

// Matrix PR3 round 5 FAILED findings (comment 8264261322, head
// b871286): booking-gate bypass via manual/legacy holds and actual
// slot interval, reconciliation/ack integrity, routing-call
// accounting (single-flight + cache). Synthetic/mocked only.

const NOW = new Date('2027-01-04T08:00:00Z'); // Monday
const OWNER = {
  businessName: 'Test Plumbing Ltd',
  displayName: 'Test Owner',
  email: 'owner@example.co.uk',
  password: 'correct horse battery staple 42',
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

async function setup({ provider = null, settings = SETTINGS } = {}) {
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
    provider ?? new MockRoutingProvider({ environment: 'development', now: () => NOW });
  const etaService = createEtaService({
    provider: routingProvider,
    environment: 'development',
    now: () => NOW,
  });
  const dispatch = new DispatchService({
    service,
    store,
    etaService,
    now: () => NOW,
    environment: 'development',
  });
  return {
    store, service, principal, provider: routingProvider, etaService, dispatch,
    token: created.session.token,
  };
}

function dispatchInput(overrides = {}) {
  return {
    intakeKey: 'intake-r5-000001',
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
});
const isGateFailed = (e) => e.code === 'HOLD_GATE_FAILED' && e.status === 409;

// ---- Finding 1: booking gates on EVERY confirm path ----

test('R5-019/020/026: manual different-slot hold cannot bypass out-of-area gate; fixing area confirms', async () => {
  const { store, service, principal, dispatch } = await setup();
  const { dispatch: result } = await dispatch.submitDispatch(principal, dispatchInput({
    intakeKey: 'intake-r5-gate01',
    job: { ...dispatchInput().job, sitePostcode: 'E1 6AN' },
  }));
  assert.equal(result.hold.gateSnapshot.gates.withinServiceArea, false);
  // The round-5 probe: a different-slot manual hold for the same
  // quote. Creation is provisional (no message), confirm must block.
  const manual = await service.createHoldRecord(principal, {
    quoteId: result.quote.id,
    slot: { startsAt: '2027-01-06T09:00:00Z', endsAt: '2027-01-06T10:00:00Z' },
    idempotencyKey: 'manual-r5-00001',
  });
  const outboxBefore = counts(store).outbox;
  await assert.rejects(
    () => service.transitionHoldRecord(principal, manual.hold.id, {
      transitionId: 'hold_r5_gate01', action: 'confirm',
    }),
    (e) => isGateFailed(e) && /outside your service area/.test(e.message),
  );
  assert.equal(counts(store).outbox, outboxBefore, 'no customer message enqueued');
  assert.equal(
    (await service.listHolds(principal)).holds.find((h) => h.id === manual.hold.id).status,
    'Held',
  );
  // Fixing the evidence allows the SAME transitionId to confirm
  // (blocked attempt did not consume it).
  await service.saveSettings(principal, {
    ...SETTINGS,
    serviceArea: { outwardPostcodes: ['SW6', 'E1'] },
  });
  const confirmed = await service.transitionHoldRecord(principal, manual.hold.id, {
    transitionId: 'hold_r5_gate01', action: 'confirm',
  });
  assert.equal(confirmed.hold.status, 'Confirmed');
  assert.equal(confirmed.gateCheck.failedGates.length, 0);
  assert.equal(counts(store).outbox, outboxBefore + 1);
});

test('R5-019/020/026: alternative slot ending after closing cannot confirm (actual interval, not nominal duration)', async () => {
  const { store, service, principal, dispatch } = await setup();
  // Saturday appointment -> provisional hold (schedule gate fails).
  const { dispatch: result } = await dispatch.submitDispatch(principal, dispatchInput({
    intakeKey: 'intake-r5-gate02',
    job: { ...dispatchInput().job, appointmentAt: '2027-01-09T09:00:00' },
  }));
  assert.ok(result.hold);
  // 16:00 start + nominal 60m would fit 17:00 closing; the actual
  // slot ends 18:00 and must not confirm.
  await service.transitionHoldRecord(principal, result.hold.id, {
    transitionId: 'hold_r5_alt001', action: 'alternative',
    alternativeSlot: { startsAt: '2027-01-05T16:00:00Z', endsAt: '2027-01-05T18:00:00Z' },
  });
  const outboxBefore = counts(store).outbox;
  await assert.rejects(
    () => service.transitionHoldRecord(principal, result.hold.id, {
      transitionId: 'hold_r5_alt002', action: 'confirm',
    }),
    isGateFailed,
  );
  assert.equal(counts(store).outbox, outboxBefore, 'blocked confirm enqueues nothing');
  // A slot ending exactly at closing confirms with the same key.
  await service.transitionHoldRecord(principal, result.hold.id, {
    transitionId: 'hold_r5_alt003', action: 'alternative',
    alternativeSlot: { startsAt: '2027-01-05T16:00:00Z', endsAt: '2027-01-05T17:00:00Z' },
  });
  const confirmed = await service.transitionHoldRecord(principal, result.hold.id, {
    transitionId: 'hold_r5_alt002', action: 'confirm',
  });
  assert.equal(confirmed.hold.status, 'Confirmed');
  assert.equal(confirmed.hold.slot.endsAt, '2027-01-05T17:00:00Z');
});

test('R5-019/020/026: legacy hold without gate snapshot is still gate-checked; missing/stale travel blocks', async () => {
  const { store, service, principal, dispatch } = await setup();
  const { dispatch: result } = await dispatch.submitDispatch(principal, dispatchInput({
    intakeKey: 'intake-r5-gate03',
    job: { ...dispatchInput().job, sitePostcode: 'E1 6AN' },
  }));
  const manual = await service.createHoldRecord(principal, {
    quoteId: result.quote.id,
    slot: { startsAt: '2027-01-06T09:00:00Z', endsAt: '2027-01-06T10:00:00Z' },
    idempotencyKey: 'manual-r5-00003',
  });
  // Simulate a legacy record: no snapshot at all.
  await store.transact((state) => {
    state.holds[manual.hold.id].gateSnapshot = null;
    delete state.holds[manual.hold.id].lastGateCheck;
  });
  await assert.rejects(
    () => service.transitionHoldRecord(principal, manual.hold.id, {
      transitionId: 'hold_r5_leg001', action: 'confirm',
    }),
    isGateFailed,
    'legacy null snapshot must not mean no gates',
  );

  // Manual quote with settings but NO recorded travel evidence.
  const manualQuote = (await service.createQuoteRecord(principal, {
    customer: { name: 'Manual', email: 'manual@example.co.uk' },
    job: { trade: 'Plumbing', summary: 'Manual job', sitePostcode: 'SW6 1AA' },
    lines: [{ description: 'Labour', quantity: 1, ratePence: 5000 }],
  })).quote;
  const manualHold = (await service.createHoldRecord(principal, {
    quoteId: manualQuote.id,
    slot: { startsAt: '2027-01-06T11:00:00Z', endsAt: '2027-01-06T12:00:00Z' },
  })).hold;
  await assert.rejects(
    () => service.transitionHoldRecord(principal, manualHold.id, {
      transitionId: 'hold_r5_leg002', action: 'confirm',
    }),
    (e) => isGateFailed(e) && /travel/i.test(e.message),
    'missing travel evidence blocks',
  );
  // Stale evidence (25h old) also blocks.
  await store.transact((state) => {
    state.quotes[manualQuote.id].travelEvidence = {
      provider: 'fixture', durationSeconds: 600,
      evaluatedAt: new Date(NOW.getTime() - 25 * 60 * 60 * 1000).toISOString(),
    };
  });
  await assert.rejects(
    () => service.transitionHoldRecord(principal, manualHold.id, {
      transitionId: 'hold_r5_leg002', action: 'confirm',
    }),
    (e) => isGateFailed(e) && /stale/i.test(e.message),
    'stale travel evidence blocks',
  );
  // Fresh evidence: same transitionId now confirms.
  await store.transact((state) => {
    state.quotes[manualQuote.id].travelEvidence.evaluatedAt = NOW.toISOString();
  });
  const confirmed = await service.transitionHoldRecord(principal, manualHold.id, {
    transitionId: 'hold_r5_leg002', action: 'confirm',
  });
  assert.equal(confirmed.hold.status, 'Confirmed');
});

// ---- Finding 2: reconciliation + acknowledgement integrity ----

async function unconfirmedEntry() {
  const ctx = await setup();
  await ctx.dispatch.submitDispatch(ctx.principal, dispatchInput({ intakeKey: 'intake-r5-outbox' }));
  const entryId = Object.values(ctx.store.read().outbox)[0].id;
  return { ...ctx, entryId };
}
const ownerActor = (principal) => ({
  id: 'owner-1', role: 'owner', accountId: principal.accountId,
});

test('R5-018: reconcile without actor/proof cannot requeue after connection loss', async () => {
  const { store, principal, entryId } = await unconfirmedEntry();
  let deliveries = 0;
  const worker = new OutboxWorker({
    store,
    transport: {
      async deliver() {
        deliveries += 1;
        throw new Error('socket hang up');
      },
    },
    now: () => NOW,
    reconciliationAuthority: reconAuthority(),
  });
  assert.equal((await worker.runOnce())[0].outcome, 'unconfirmed');
  assert.equal(deliveries, 1);

  const badInputs = [
    { outcome: 'pending' },
    { outcome: 'pending', reconciledBy: 'owner' },
    { outcome: 'pending', actor: ownerActor(principal) },
    { outcome: 'pending', proof: { source: 'provider-log', reference: 'ref-1' } },
    { outcome: 'pending', actor: { id: 'x', role: 'operative', accountId: principal.accountId }, proof: { source: 'provider-log', reference: 'ref-1' } },
    { outcome: 'pending', actor: { id: 'x', role: 'owner', accountId: 'acct_other' }, proof: { source: 'provider-log', reference: 'ref-1' } },
    { outcome: 'pending', actor: ownerActor(principal), proof: { source: 'provider-log', reference: '' } },
    { outcome: 'pending', actor: ownerActor(principal), proof: { source: 'provider-log', reference: 'ref-1', assertedOutcome: 'delivered' } },
    { outcome: 'delivered' },
    { outcome: 'failed', actor: ownerActor(principal) },
  ];
  for (const input of badInputs) {
    await assert.rejects(
      () => worker.reconcile(entryId, input),
      (e) => typeof e.code === 'string' && e.code.startsWith('RECONCILIATION_'),
      JSON.stringify(input),
    );
    assert.equal(store.read().outbox[entryId].status, 'unconfirmed', 'unchanged');
  }
  assert.equal((await worker.runOnce()).length, 0, 'no second delivery attempt');
  assert.equal(deliveries, 1);
});

test('R5-018: proved-not-delivered requeue reuses idempotency key; late landing cannot duplicate effect; races refused', async () => {
  const { store, principal, entryId } = await unconfirmedEntry();
  const effects = new Set();
  const seenKeys = [];
  let attempt = 0;
  const authority = reconAuthority();
  const worker = new OutboxWorker({
    store,
    reconciliationAuthority: authority,
    transport: {
      async deliver(entry) {
        attempt += 1;
        seenKeys.push(entry.idempotencyKey);
        if (attempt === 1) {
          // It actually landed provider-side, then the connection died.
          effects.add(entry.idempotencyKey);
          throw new Error('connection lost after delivery');
        }
        // Provider dedupes on the idempotency key: no second effect.
        effects.add(entry.idempotencyKey);
        return { outcome: 'delivered' };
      },
    },
    now: () => NOW,
  });
  assert.equal((await worker.runOnce())[0].outcome, 'unconfirmed');

  const reconciled = await reconcileWithCapability(worker, authority, store, entryId, {
    outcome: 'pending',
    reason: 'Provider log checked',
    actor: ownerActor(principal),
    proof: { source: 'provider-log', reference: 'prov-check-r5-1', checkedAt: NOW.toISOString() },
  });
  assert.equal(reconciled.status, 'pending');
  assert.equal(reconciled.reconciliation.actorId, 'owner-1');
  assert.equal(reconciled.reconciliation.actorRole, 'owner');
  assert.equal(reconciled.reconciliation.proof.reference, 'prov-check-r5-1');
  assert.equal(reconciled.reconciliations.length, 1);

  // Double reconcile (now pending) is refused, state unchanged.
  await assert.rejects(
    () => worker.reconcile(entryId, {
      outcome: 'pending', actor: ownerActor(principal),
      proof: { source: 'provider-log', reference: 'prov-check-r5-2' },
    }),
    (e) => e.code === 'RECONCILIATION_NOT_REQUIRED' && e.status === 409,
  );

  assert.equal((await worker.runOnce())[0].outcome, 'delivered');
  assert.equal(effects.size, 1, 'exactly one provider effect despite late landing + retry');
  assert.equal(seenKeys[0], seenKeys[1], 'same idempotency key reused');

  // Reconcile after delivered is refused.
  await assert.rejects(
    () => worker.reconcile(entryId, {
      outcome: 'failed', actor: ownerActor(principal),
      proof: { source: 'provider-log', reference: 'prov-check-r5-3' },
    }),
    (e) => e.code === 'RECONCILIATION_NOT_REQUIRED',
  );
  assert.equal(store.read().outbox[entryId].status, 'delivered');
});

test('R5-018: reconcile while sending is refused and does not disturb delivery', async () => {
  const { store, principal, entryId } = await unconfirmedEntry();
  let worker;
  let reconcileError = null;
  worker = new OutboxWorker({
    store,
    reconciliationAuthority: reconAuthority(),
    transport: {
      async deliver() {
        reconcileError = await worker
          .reconcile(entryId, {
            outcome: 'pending', actor: ownerActor(principal),
            proof: { source: 'provider-log', reference: 'prov-check-r5-4' },
          })
          .catch((e) => e);
        return { outcome: 'delivered' };
      },
    },
    now: () => NOW,
  });
  assert.equal((await worker.runOnce())[0].outcome, 'delivered');
  assert.equal(reconcileError.code, 'RECONCILIATION_NOT_REQUIRED');
  assert.equal(store.read().outbox[entryId].status, 'delivered');
  assert.equal(store.read().outbox[entryId].reconciliation, undefined);
});

function jsonFetch(body, status = 200) {
  return async () => ({
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => null },
    text: async () => JSON.stringify(body),
  });
}

test('R5-018: fabricated acks lacking quote/action identity are unknown-outcome with original key', async () => {
  // The round-5 probe shape: plausible status/effect, no quote/action.
  const fabricated = {
    applied: true, decisionId: 'dec_r5_00001', status: 'Approved', quoteVersion: 1,
    customerSend: { outboxId: 'out_1', status: 'pending' },
  };
  const fullQuote = {
    id: 'qte_1', status: 'Approved', quoteVersion: 1,
    decision: {
      processedDecisionIds: ['dec_r5_00001'],
      history: [{ decisionId: 'dec_r5_00001', type: 'approve' }],
    },
  };
  const badDecisionAcks = [
    fabricated,
    { ...fabricated, decisionType: 'approve' }, // no quoteId/quote
    { ...fabricated, quoteId: 'qte_1' }, // no decisionType/quote
    { ...fabricated, decisionType: 'approve', quoteId: 'qte_1' }, // no embedded quote
    { ...fabricated, decisionType: 'approve', quoteId: 'qte_other', quote: fullQuote },
    { ...fabricated, decisionType: 'reject', quoteId: 'qte_1', quote: fullQuote },
    {
      ...fabricated, decisionType: 'approve', quoteId: 'qte_1',
      quote: { ...fullQuote, decision: { processedDecisionIds: [], history: [] } },
    },
    {
      ...fabricated, decisionType: 'approve', quoteId: 'qte_1',
      quote: {
        ...fullQuote,
        decision: {
          processedDecisionIds: ['dec_r5_00001'],
          history: [{ decisionId: 'dec_r5_00001', type: 'reject' }],
        },
      },
    },
  ];
  for (const ack of badDecisionAcks) {
    const client = createApexApiClient({
      baseUrl: 'https://api.example.co.uk', fetchImpl: jsonFetch(ack),
    });
    const error = await client
      .decideQuote('qte_1', { type: 'approve', decisionId: 'dec_r5_00001', reviewedVersion: 1 })
      .catch((e) => e);
    assert.equal(error.outcomeUnknown, true, JSON.stringify(ack));
    assert.equal(error.idempotencyKey, 'dec_r5_00001');
  }
  // Change/reject acks missing identity are equally unknown.
  for (const type of ['change', 'reject']) {
    const client = createApexApiClient({
      baseUrl: 'https://api.example.co.uk',
      fetchImpl: jsonFetch({
        applied: true, decisionId: 'dec_r5_00002',
        status: type === 'change' ? 'Change Requested' : 'Rejected',
        quoteVersion: 1, customerSend: null,
      }),
    });
    const error = await client
      .decideQuote('qte_1', { type, decisionId: 'dec_r5_00002' })
      .catch((e) => e);
    assert.equal(error.outcomeUnknown, true, type);
    assert.equal(error.idempotencyKey, 'dec_r5_00002');
  }
  // Hold ack missing action / quote identity.
  const holdBase = {
    applied: true, transitionId: 'hold_r5_0001',
    hold: {
      id: 'hold_1', quoteId: 'qte_1', status: 'Confirmed',
      slot: { startsAt: '2027-01-06T09:00:00Z', endsAt: '2027-01-06T10:00:00Z' },
      alternativeSlot: null,
      history: [{ action: 'confirm', fromStatus: 'Held', toStatus: 'Confirmed' }],
    },
    customerSend: { outboxId: 'out_1', status: 'pending' },
  };
  for (const ack of [
    holdBase, // no action
    { ...holdBase, action: 'confirm', hold: { ...holdBase.hold, quoteId: undefined } },
    { ...holdBase, action: 'cancel' },
  ]) {
    const client = createApexApiClient({
      baseUrl: 'https://api.example.co.uk', fetchImpl: jsonFetch(ack),
    });
    const error = await client
      .decideHold('hold_1', { action: 'confirm', transitionId: 'hold_r5_0001' })
      .catch((e) => e);
    assert.equal(error.outcomeUnknown, true, JSON.stringify(ack));
    assert.equal(error.transitionId, 'hold_r5_0001');
  }
  // Dispatch ack: hold belonging to another quote / routing mismatch.
  const dispatchBase = {
    duplicate: false,
    dispatch: {
      intakeKey: 'intake-r5-ack01', branch: 'pending-review',
      quote: { id: 'qte_1', status: 'Pending Review' },
      customerSend: false, calendarEvent: false, mapsCallMade: false,
      routing: { attempted: false, cacheHit: false, outcome: 'not-attempted' },
      hold: null,
      outbox: { id: 'out_1', kind: 'make-quote-log', status: 'pending' },
    },
  };
  for (const ack of [
    { ...dispatchBase, dispatch: { ...dispatchBase.dispatch, routing: undefined } },
    {
      ...dispatchBase,
      dispatch: {
        ...dispatchBase.dispatch,
        hold: { id: 'hold_9', quoteId: 'qte_other', status: 'Held' },
      },
    },
    {
      ...dispatchBase,
      dispatch: {
        ...dispatchBase.dispatch,
        routing: { attempted: true, cacheHit: false, outcome: 'succeeded' },
      },
    },
  ]) {
    const client = createApexApiClient({
      baseUrl: 'https://api.example.co.uk', fetchImpl: jsonFetch(ack),
    });
    const error = await client
      .submitDispatch({}, { intakeKey: 'intake-r5-ack01' })
      .catch((e) => e);
    assert.equal(error.outcomeUnknown, true, JSON.stringify(ack));
    assert.equal(error.intakeKey, 'intake-r5-ack01');
  }
  // Create-hold ack lacking quote identity.
  const createClient = createApexApiClient({
    baseUrl: 'https://api.example.co.uk',
    fetchImpl: jsonFetch({
      applied: true,
      hold: {
        id: 'hold_1', status: 'Held',
        slot: { startsAt: '2027-01-06T09:00:00Z', endsAt: '2027-01-06T10:00:00Z' },
      },
    }),
  });
  const createError = await createClient
    .createHold({
      quoteId: 'qte_1',
      slot: { startsAt: '2027-01-06T09:00:00Z', endsAt: '2027-01-06T10:00:00Z' },
      idempotencyKey: 'create-r5-0001',
    })
    .catch((e) => e);
  assert.equal(createError.outcomeUnknown, true);
  assert.equal(createError.idempotencyKey, 'create-r5-0001');
});

test('R5-018: real server acks (HTTP wiring) validate; duplicate replays reconcile', async () => {
  const { store, service, principal, dispatch, token } = await setup();
  const handle = createApexHttpHandler({
    service, dispatchService: dispatch, environment: 'development',
  });
  const client = createApexApiClient({
    baseUrl: 'http://127.0.0.1:8787',
    tokenDelivery: 'bearer',
    fetchImpl: async (url, options = {}) => {
      const parsed = new URL(url);
      const response = await handle({
        method: options.method ?? 'GET',
        url: `${parsed.pathname}${parsed.search}`,
        headers: options.headers ?? {},
        body: options.body,
        ip: '127.0.0.1',
      });
      return {
        ok: response.status >= 200 && response.status < 300,
        status: response.status,
        headers: { get: () => null },
        text: async () => response.body,
      };
    },
  });
  client.setSessionToken(token);

  // Real dispatch ack + duplicate replay ack.
  const dispatched = await client.submitDispatch(dispatchInput(), {
    intakeKey: 'intake-r5-real01',
  });
  assert.equal(dispatched.dispatch.quote.status, 'Pending Review');
  const dispatchReplay = await client.submitDispatch(dispatchInput(), {
    intakeKey: 'intake-r5-real01',
  });
  assert.equal(dispatchReplay.duplicate, true);
  assert.equal(dispatchReplay.dispatch.quote.id, dispatched.dispatch.quote.id);

  // Real create-hold + confirm acks (gate-passing manual hold).
  const createdHold = await client.createHold({
    quoteId: dispatched.dispatch.quote.id,
    slot: { startsAt: '2027-01-06T09:00:00Z', endsAt: '2027-01-06T10:00:00Z' },
    idempotencyKey: 'create-r5-real1',
  });
  const confirmed = await client.decideHold(createdHold.hold.id, {
    action: 'confirm', transitionId: 'hold_r5_real01',
  });
  assert.equal(confirmed.hold.status, 'Confirmed');
  const confirmReplay = await client.decideHold(createdHold.hold.id, {
    action: 'confirm', transitionId: 'hold_r5_real01',
  });
  assert.equal(confirmReplay.duplicate, true);

  // Real approve ack + duplicate replay; change/reject send nothing.
  const quoteId = dispatched.dispatch.quote.id;
  const approved = await client.decideQuote(quoteId, {
    type: 'approve', decisionId: 'dec_r5_real01', reviewedVersion: 1,
  });
  assert.equal(approved.status, 'Approved');
  const approveReplay = await client.decideQuote(quoteId, {
    type: 'approve', decisionId: 'dec_r5_real01', reviewedVersion: 1,
  });
  assert.equal(approveReplay.duplicate, true);
  assert.equal(approveReplay.customerSend.outboxId, approved.customerSend.outboxId);

  for (const [type, status] of [['change', 'Change Requested'], ['reject', 'Rejected']]) {
    const created = await client.createQuote({
      customer: { name: 'Customer One', email: 'customer@example.co.uk' },
      job: { summary: 'Fix the tap', sitePostcode: 'SW6 1AA' },
      lines: [{ description: 'Labour', quantity: 1, ratePence: 5000 }],
    });
    const decided = await client.decideQuote(created.quote.id, {
      type, decisionId: `dec_r5_real_${type}`,
      note: type === 'change' ? 'Please itemise parts' : null,
    });
    assert.equal(decided.status, status);
    assert.equal(decided.customerSend, null);
    const replay = await client.decideQuote(created.quote.id, {
      type, decisionId: `dec_r5_real_${type}`,
      note: type === 'change' ? 'Please itemise parts' : null,
    });
    assert.equal(replay.duplicate, true);
    assert.equal(replay.customerSend, null);
  }
  assert.ok(principal.accountId);
  assert.ok(counts(store).outbox >= 3);
});

// ---- Finding 3: routing-call accounting ----

class SlowProvider extends MockRoutingProvider {
  async geocode(address) {
    await new Promise((resolve) => setTimeout(resolve, 25));
    return super.geocode(address);
  }

  async getRouteEta(request) {
    await new Promise((resolve) => setTimeout(resolve, 25));
    return super.getRouteEta(request);
  }
}

test('R5-030/025/027: concurrent same-key dispatch makes one geocode+route sequence (same and second instance)', async () => {
  const provider = new SlowProvider({ environment: 'development', now: () => NOW });
  const { store, service, principal, etaService, dispatch } = await setup({ provider });
  const second = new DispatchService({
    service, store, etaService, now: () => NOW, environment: 'development',
  });
  const [a, b, c] = await Promise.all([
    dispatch.submitDispatch(principal, dispatchInput({ intakeKey: 'intake-r5-conc01' })),
    dispatch.submitDispatch(principal, dispatchInput({ intakeKey: 'intake-r5-conc01' })),
    second.submitDispatch(principal, dispatchInput({ intakeKey: 'intake-r5-conc01' })),
  ]);
  assert.deepEqual(
    provider.calls.map((call) => call.method),
    ['geocode', 'getRouteEta'],
    'exactly one provider sequence for three concurrent same-key submissions',
  );
  const results = [a, b, c];
  assert.equal(results.filter((r) => r.duplicate === false).length, 1);
  assert.equal(results.filter((r) => r.duplicate === true).length, 2);
  const quoteIds = new Set(results.map((r) => r.dispatch.quote.id));
  assert.equal(quoteIds.size, 1, 'losers reconcile to the same dispatch');
  assert.deepEqual(counts(store), { quotes: 1, holds: 0, outbox: 1 });
});

test('R5-025/027: cache hits are not Maps calls; mixed cache/external and refusals are distinguished', async () => {
  let fetches = 0;
  const fetchImpl = async (url) => {
    fetches += 1;
    const isGeocode = String(url).includes('geocode');
    return {
      ok: true,
      status: 200,
      json: async () => (isGeocode
        ? {
            status: 'OK',
            results: [{
              formatted_address: '1 Test Street', place_id: 'place-1',
              geometry: { location: { lat: 51.5, lng: -0.12 } },
            }],
          }
        : { routes: [{ duration: '1860s', staticDuration: '1500s', distanceMeters: 12400 }] }),
    };
  };
  const adapter = new GoogleMapsRoutingAdapter({
    apiKey: 'test-key', fetchImpl, now: () => NOW, sleep: async () => {},
  });
  const { store, principal, dispatch } = await setup({ provider: adapter });

  const first = await dispatch.submitDispatch(principal, dispatchInput({
    intakeKey: 'intake-r5-cache1',
  }));
  assert.equal(fetches, 2);
  assert.equal(first.dispatch.mapsCallMade, true);
  assert.equal(first.dispatch.routingCacheHit, false);

  // Distinct intake, same addresses: zero underlying fetches.
  const second = await dispatch.submitDispatch(principal, dispatchInput({
    intakeKey: 'intake-r5-cache2',
  }));
  assert.equal(fetches, 2, 'no underlying fetch on cache hit');
  assert.equal(second.dispatch.mapsCallMade, false);
  assert.equal(second.dispatch.routingCacheHit, true);
  assert.equal(second.dispatch.routing.attempted, false);
  assert.equal(second.dispatch.routing.externalAttempted, false);
  assert.equal(second.dispatch.routing.cacheHit, true);
  assert.equal(second.dispatch.routing.outcome, 'cache-hit');
  assert.equal(second.dispatch.routing.geocodeOutcome, 'cache-hit');
  assert.equal(second.dispatch.routing.routeOutcome, 'cache-hit');
  const payloads = Object.values(store.read().outbox).map((entry) => entry.payload);
  const secondPayload = payloads.find((payload) => payload.intake_key === 'intake-r5-cache2');
  assert.equal(secondPayload.mapsCall, false);
  assert.equal(secondPayload.routing.cacheHit, true);
  assert.equal(secondPayload.routing.outcome, 'cache-hit');

  // Mixed: geocode cache hit, route external (new origin).
  const mixed = await dispatch.submitDispatch(principal, dispatchInput({
    intakeKey: 'intake-r5-cache3',
    originAddress: '99 Other Road, SW6 9ZZ',
  }));
  assert.equal(fetches, 3, 'only the route fetched');
  assert.equal(mixed.dispatch.mapsCallMade, true);
  assert.equal(mixed.dispatch.routing.geocodeCacheHit, true);
  assert.equal(mixed.dispatch.routing.routeAttempted, true);
  assert.equal(mixed.dispatch.routing.outcome, 'succeeded');

  // No-key refusal: no external attempt claimed.
  const noKey = await setup({
    provider: new GoogleMapsRoutingAdapter({
      apiKey: '', fetchImpl, now: () => NOW, sleep: async () => {},
    }),
  });
  const refused = await noKey.dispatch.submitDispatch(noKey.principal, dispatchInput({
    intakeKey: 'intake-r5-nokey1',
  }));
  assert.equal(refused.dispatch.mapsCallMade, false);
  assert.equal(refused.dispatch.routing.attempted, false);
  assert.equal(refused.dispatch.routing.geocodeAttempted, false);
  assert.equal(refused.dispatch.routing.outcome, 'failed');
  assert.equal(refused.dispatch.routing.reasonCode, 'NO_API_KEY');
  assert.equal(fetches, 3, 'no-key refusal fetched nothing');

  // Validation refusal (destination too short): no external attempt.
  const invalid = await dispatch.submitDispatch(principal, dispatchInput({
    intakeKey: 'intake-r5-valid1',
    job: { ...dispatchInput().job, siteAddress: 'x', sitePostcode: undefined },
  }));
  assert.equal(invalid.dispatch.mapsCallMade, false);
  assert.equal(invalid.dispatch.routing.geocodeAttempted, false);
  assert.equal(invalid.dispatch.routing.outcome, 'failed');
  assert.equal(invalid.dispatch.routing.reasonCode, 'INVALID_ADDRESS');
});

test('R5-030: interruption after routing resumes without a second provider sequence; definite failure retry is duplicate', async () => {
  const provider = new MockRoutingProvider({ environment: 'development', now: () => NOW });
  const { store, service, principal, etaService, dispatch } = await setup({ provider });

  // Simulate a crash at commit: routing happened and was recorded,
  // commit throws. Same-key retry (new instance) must reuse the
  // recorded routing — no second geocode/route — and complete once.
  const realCommit = service.commitDispatch.bind(service);
  let crash = true;
  service.commitDispatch = async (...args) => {
    if (crash) {
      crash = false;
      throw new Error('simulated commit crash');
    }
    return realCommit(...args);
  };
  await assert.rejects(
    () => dispatch.submitDispatch(principal, dispatchInput({ intakeKey: 'intake-r5-crash1' })),
    /simulated commit crash/,
  );
  assert.equal(provider.calls.length, 2);
  assert.equal(counts(store).quotes, 0, 'no half-created quote');
  const retryDispatch = new DispatchService({
    service, store, etaService, now: () => NOW, environment: 'development',
  });
  const retried = await retryDispatch.submitDispatch(principal, dispatchInput({
    intakeKey: 'intake-r5-crash1',
  }));
  assert.equal(retried.duplicate, false);
  assert.equal(provider.calls.length, 2, 'recorded routing reused, provider not re-called');
  assert.deepEqual(counts(store), { quotes: 1, holds: 0, outbox: 1 });
  const replay = await retryDispatch.submitDispatch(principal, dispatchInput({
    intakeKey: 'intake-r5-crash1',
  }));
  assert.equal(replay.duplicate, true);
  assert.equal(provider.calls.length, 2);

  // Definite routing failure: dispatch completes with honest eta
  // issue; same-key retry reconciles as duplicate, no re-call.
  const failing = await setup({
    provider: new MockRoutingProvider({
      environment: 'development', now: () => NOW,
      failures: { '1 nowhere, sw6 1aa': 'INVALID_ADDRESS' },
    }),
  });
  const failed = await failing.dispatch.submitDispatch(failing.principal, dispatchInput({
    intakeKey: 'intake-r5-fail01',
    job: { ...dispatchInput().job, siteAddress: '1 Nowhere' },
  }));
  assert.equal(failed.dispatch.eta, null);
  assert.equal(failed.dispatch.mapsCallMade, true, 'provider was actually attempted');
  const callsAfterFailure = failing.provider.calls.length;
  const failedRetry = await failing.dispatch.submitDispatch(failing.principal, dispatchInput({
    intakeKey: 'intake-r5-fail01',
    job: { ...dispatchInput().job, siteAddress: '1 Nowhere' },
  }));
  assert.equal(failedRetry.duplicate, true);
  assert.equal(failing.provider.calls.length, callsAfterFailure, 'no duplicate provider effect');
});
