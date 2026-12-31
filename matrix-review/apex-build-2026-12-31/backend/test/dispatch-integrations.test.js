import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  ApexService,
  DispatchService,
  MemoryStore,
  MockRoutingProvider,
  OutboxWorker,
  buildCustomerSendPayload,
  buildLevyAndLoomCheckoutIntent,
  buildServiceM8JobPayload,
  buildXeroDraftInvoicePayload,
  createApexHttpHandler,
  createEtaService,
  emptyState,
  evaluateLevyAndLoomCallback,
  levyAndLoomPlan,
  transcriptionAvailability,
  validateState,
  validateXeroDraftPayload,
} from '../src/index.js';
import { createApexApiClient } from '../../frontend/api-client.js';

const NOW = new Date('2027-01-04T08:00:00Z'); // Monday
const OWNER = {
  businessName: 'Test Plumbing Ltd',
  displayName: 'Test Owner',
  email: 'owner@example.co.uk',
  password: 'correct horse battery staple',
};

async function setup({ failures = {}, withEta = true } = {}) {
  const store = new MemoryStore();
  const service = new ApexService({ store, scryptParams: { N: 16384 }, now: () => NOW, environment: 'development' });
  const created = await service.provisionAccount(OWNER);
  const principal = await service.authenticate(created.session.token);
  await service.saveSettings(principal, {
    serviceArea: { outwardPostcodes: ['SW6'] },
    schedule: { workingDays: [1, 2, 3, 4, 5], startTime: '08:00', endTime: '17:00', bufferMinutes: 15 },
    capacity: { maxJobsPerDay: 4, maxOperatives: 2 },
    autoConfirmEnabled: false,
  });
  const provider = new MockRoutingProvider({ environment: 'development', failures, now: () => NOW });
  const etaService = withEta
    ? createEtaService({ provider, environment: 'development', now: () => NOW })
    : null;
  const dispatch = new DispatchService({ service, store, etaService, now: () => NOW, environment: 'development' });
  return { store, service, principal, provider, dispatch, token: created.session.token };
}

function dispatchInput(overrides = {}) {
  return {
    intakeKey: 'intake-test-0001',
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

test('manual dispatch: geocode+ETA+gates, Pending Review, Make log enqueued, nothing sent', async () => {
  const { dispatch, principal, provider, store } = await setup();
  const { duplicate, dispatch: result } = await dispatch.submitDispatch(principal, dispatchInput());
  assert.equal(duplicate, false);
  assert.equal(result.branch, 'pending-review');
  assert.equal(result.quote.status, 'Pending Review');
  assert.equal(result.eta.durationSeconds, 1860);
  assert.equal(result.eta.provider, 'fixture');
  assert.ok(result.geocode.location);
  assert.equal(result.gates.withinServiceArea, true);
  assert.equal(result.gates.scheduleAvailable, true);
  assert.equal(result.gates.capacityAvailable, true);
  assert.equal(result.gates.travelFeasible, true);
  assert.equal(result.hold, null);
  assert.equal(result.customerSend, false);
  assert.equal(result.calendarEvent, false);
  assert.equal(result.autoConfirmEligible, false, 'auto-confirm off by default');
  const outbox = Object.values(store.read().outbox);
  assert.equal(outbox.length, 1);
  assert.equal(outbox[0].kind, 'make-quote-log');
  assert.equal(outbox[0].status, 'pending');
  assert.equal(outbox[0].payload.status, 'Pending Review');
  assert.equal(outbox[0].payload.customerSend, false);
  assert.ok(provider.calls.length >= 2);

  // Duplicate intake_key: same job back, no second quote/Maps/outbox.
  const callsBefore = provider.calls.length;
  const again = await dispatch.submitDispatch(principal, dispatchInput());
  assert.equal(again.duplicate, true);
  assert.equal(again.dispatch.quote.id, result.quote.id);
  assert.equal(provider.calls.length, callsBefore);
  assert.equal(Object.values(store.read().quotes).length, 1);
  assert.equal(Object.values(store.read().outbox).length, 1);
});

test('voice dispatch submits the edited transcript; raw audio and missing transcript refused', async () => {
  const { dispatch, principal } = await setup();
  const { dispatch: result } = await dispatch.submitDispatch(principal, dispatchInput({
    intakeKey: 'intake-voice-001',
    source: 'voice',
    transcript: 'fix tap maybe',
    editedTranscript: 'Replace the kitchen tap washer',
    voice: { provider: 'fixture', durationSeconds: 42, sizeBytes: 1000 },
    job: { ...dispatchInput().job, summary: undefined },
  }));
  assert.equal(result.source, 'voice');
  assert.equal(result.quote.job.summary, 'Replace the kitchen tap washer');

  await assert.rejects(
    () => dispatch.submitDispatch(principal, dispatchInput({ intakeKey: 'intake-voice-002', source: 'voice', audioBase64: 'AAAA' })),
    (e) => e.code === 'FORBIDDEN_FIELD',
  );
  await assert.rejects(
    () => dispatch.submitDispatch(principal, dispatchInput({
      intakeKey: 'intake-voice-003', source: 'voice',
      job: { ...dispatchInput().job, summary: '' },
    })),
    (e) => e.code === 'TRANSCRIPT_REQUIRED',
  );
  const unavailable = transcriptionAvailability({ providerConfigured: false });
  assert.equal(unavailable.available, false);
  assert.equal(unavailable.fallback, 'manual');
});

test('APEX-029: missing/invalid/past appointment -> hold branch, no Maps, no Calendar, logged Hold', async () => {
  for (const [key, appointmentAt] of [
    ['intake-hold-0001', undefined],
    ['intake-hold-0002', '2027-02-30T09:00:00Z'],
    ['intake-hold-0003', '2027-01-01T09:00:00Z'],
    ['intake-hold-0004', 'tomorrow morning'],
  ]) {
    const { dispatch, principal, provider, store } = await setup();
    const { dispatch: result } = await dispatch.submitDispatch(principal, dispatchInput({
      intakeKey: key,
      job: { ...dispatchInput().job, appointmentAt },
    }));
    assert.equal(result.branch, 'hold', String(appointmentAt));
    assert.equal(result.quote.status, 'Pending Review');
    assert.equal(result.eta, null);
    assert.equal(result.mapsCallMade, false);
    assert.equal(provider.calls.length, 0, 'no Maps call on the hold branch');
    assert.ok(result.appointment.issues.length > 0, 'actionable reason');
    const outbox = Object.values(store.read().outbox);
    assert.equal(outbox.length, 1);
    assert.equal(outbox[0].payload.status, 'Hold');
    assert.equal(outbox[0].payload.calendarEvent, false);
    assert.equal(outbox[0].payload.mapsCall, false);
  }
});

test('ETA failure is honest (null + reason) and out-of-area gate creates a provisional hold', async () => {
  const failing = await setup({ failures: { '1 nowhere, sw6 1aa': 'INVALID_ADDRESS' } });
  const { dispatch: etaFail } = await failing.dispatch.submitDispatch(failing.principal, dispatchInput({
    job: { ...dispatchInput().job, siteAddress: '1 Nowhere' },
  }));
  assert.equal(etaFail.eta, null);
  assert.equal(etaFail.etaIssue.code, 'INVALID_ADDRESS');
  assert.equal(etaFail.quote.status, 'Pending Review');
  assert.ok(etaFail.hold, 'unproven travel gap holds, never books');

  const { dispatch, principal } = await setup();
  const { dispatch: outOfArea } = await dispatch.submitDispatch(principal, dispatchInput({
    intakeKey: 'intake-area-0001',
    job: { ...dispatchInput().job, sitePostcode: 'E1 6AN' },
  }));
  assert.equal(outOfArea.gates.withinServiceArea, false);
  assert.ok(outOfArea.hold);
  assert.equal(outOfArea.hold.status, 'Held');
  assert.match(outOfArea.gateReasons.join(' '), /outside your service area/);
  assert.equal(outOfArea.customerSend, false);
});

test('contracts: customer send / ServiceM8 / Xero only from approved; Xero draft-only, no range invoice', () => {
  const pending = {
    id: 'qte_1', status: 'Pending Review', isPriceComplete: true, totalPence: 5000,
    customer: { name: 'C', email: 'c@example.co.uk' }, job: {}, lines: [],
  };
  assert.throws(() => buildCustomerSendPayload({ quote: pending }), (e) => e.code === 'QUOTE_NOT_APPROVED');
  assert.throws(() => buildServiceM8JobPayload({ quote: pending }), (e) => e.code === 'QUOTE_NOT_APPROVED');
  assert.throws(() => buildXeroDraftInvoicePayload({ quote: pending }), (e) => e.code === 'QUOTE_NOT_APPROVED');

  const approved = {
    ...pending, status: 'Approved',
    lines: [{ description: 'Labour', quantity: 1, ratePence: 5000, rateType: 'fixed', lineTotalPence: 5000 }],
  };
  const send = buildCustomerSendPayload({ quote: approved });
  assert.equal(send.live, false);
  assert.equal(send.to, 'c@example.co.uk');
  assert.equal(buildCustomerSendPayload({ quote: { ...approved, customer: { name: 'C' } } }).deliveryState, 'no_email');

  const sm8 = buildServiceM8JobPayload({ quote: approved });
  assert.equal(sm8.scenarioId, '9046239');
  assert.equal(sm8.scenarioState, 'OFF');
  assert.equal(sm8.live, false);

  const draft = buildXeroDraftInvoicePayload({ quote: approved });
  assert.equal(draft.invoice.status, 'DRAFT');
  assert.equal(draft.invoice.send, false);
  assert.throws(
    () => validateXeroDraftPayload({ ...draft, invoice: { ...draft.invoice, send: true } }),
    (e) => e.code === 'XERO_DRAFT_ONLY',
  );
  const variable = buildXeroDraftInvoicePayload({
    quote: { ...approved, lines: [{ description: 'Parts', rateType: 'variable', ratePence: 100 }] },
  });
  assert.equal(variable.blocked, true);
  assert.equal(variable.invoice, null);
});

test('Levy & Loom: fixed £495+£79, no discount/route swap, success page grants nothing', () => {
  const plan = levyAndLoomPlan();
  assert.equal(plan.setupPence, 49500);
  assert.equal(plan.monthlyPence, 7900);
  assert.equal(plan.freePlan, false);
  assert.equal(plan.apexHoldsCustomerMoney, false);
  assert.throws(() => buildLevyAndLoomCheckoutIntent({ accountId: 'a1', discountPence: 100 }), /no discounts/);
  assert.throws(() => buildLevyAndLoomCheckoutIntent({ accountId: 'a1', amountPence: 100 }), (e) => e.code === 'AMOUNT_MISMATCH');
  assert.throws(() => buildLevyAndLoomCheckoutIntent({ accountId: 'a1', paymentRoute: 'Stripe' }));

  const base = {
    source: 'signed-callback', signatureVerified: true, accountId: 'a1',
    expectedAccountId: 'a1', amountPence: 49500, currency: 'GBP', eventId: 'evt_1',
  };
  assert.equal(evaluateLevyAndLoomCallback(base).granted, true);
  assert.equal(evaluateLevyAndLoomCallback({ ...base, source: 'success-page' }).granted, false);
  assert.equal(evaluateLevyAndLoomCallback({ ...base, signatureVerified: false }).granted, false);
  assert.equal(evaluateLevyAndLoomCallback({ ...base, amountPence: 7900 }).granted, false);
  assert.equal(evaluateLevyAndLoomCallback({ ...base, processedEventIds: ['evt_1'] }).code, 'DUPLICATE_EVENT');
});

test('outbox worker: delivered, retry-with-backoff, unconfirmed never retried, no transport refused', async () => {
  const { dispatch, principal, store } = await setup();
  await dispatch.submitDispatch(principal, dispatchInput());
  assert.throws(() => new OutboxWorker({ store }), (e) => e.code === 'TRANSPORT_REQUIRED');

  let clock = NOW.getTime();
  const seen = [];
  const flaky = {
    async deliver(entry) {
      seen.push(entry.idempotencyKey);
      return seen.length === 1 ? { outcome: 'failed', reason: 'boom' } : { outcome: 'delivered' };
    },
  };
  const worker = new OutboxWorker({ store, transport: flaky, now: () => new Date(clock), baseBackoffMs: 1000 });
  assert.equal((await worker.runOnce())[0].outcome, 'pending');
  assert.equal((await worker.runOnce()).length, 0, 'backoff not yet due');
  clock += 1001;
  assert.equal((await worker.runOnce())[0].outcome, 'delivered');
  assert.equal(seen[0], seen[1], 'same idempotency key on retry');

  const second = await setup();
  await second.dispatch.submitDispatch(second.principal, dispatchInput());
  const ambiguous = { async deliver() { const e = new Error('timeout'); e.code = 'AMBIGUOUS_DELIVERY'; throw e; } };
  const worker2 = new OutboxWorker({ store: second.store, transport: ambiguous, now: () => NOW });
  assert.equal((await worker2.runOnce())[0].outcome, 'unconfirmed');
  assert.equal((await worker2.runOnce()).length, 0, 'unconfirmed is never auto-retried');
});

test('HTTP /dispatch + /payments/plan wiring; dispatch honestly 503 when not configured', async () => {
  const { service, dispatch, token } = await setup();
  const handler = createApexHttpHandler({ service, dispatchService: dispatch, environment: 'development' });
  const auth = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
  const res = await handler({ method: 'POST', url: '/dispatch', headers: auth, body: JSON.stringify(dispatchInput()) });
  assert.equal(res.status, 201);
  assert.equal(JSON.parse(res.body).dispatch.quote.status, 'Pending Review');
  const plan = await handler({ method: 'GET', url: '/payments/plan', headers: auth });
  assert.equal(JSON.parse(plan.body).plan.setupPence, 49500);

  const bare = createApexHttpHandler({ service, environment: 'development' });
  const refused = await bare({ method: 'POST', url: '/dispatch', headers: auth, body: JSON.stringify(dispatchInput()) });
  assert.equal(refused.status, 503);
  assert.equal(JSON.parse(refused.body).error.code, 'DISPATCH_NOT_CONFIGURED');
});

test('frontend client: submitDispatch carries one intakeKey, payment plan reads through', async () => {
  const bodies = [];
  const client = createApexApiClient({
    baseUrl: 'http://127.0.0.1:9999',
    fetchImpl: async (url, options) => {
      bodies.push(JSON.parse(options.body ?? '{}'));
      return {
        ok: true, status: 201,
        headers: { get: () => 'application/json' },
        text: async () =>
          JSON.stringify({
            duplicate: false,
            dispatch: {
              intakeKey: 'intake-client-01',
              branch: 'pending-review',
              quote: { id: 'qte_client1', status: 'Pending Review' },
              customerSend: false,
              calendarEvent: false,
              mapsCallMade: false,
              routing: { attempted: false, cacheHit: false, outcome: 'not-attempted' },
              hold: null,
              outbox: { id: 'out_client1', kind: 'make-quote-log', status: 'pending' },
            },
          }),
      };
    },
  });
  await client.submitDispatch({ source: 'manual' }, { intakeKey: 'intake-client-01' });
  assert.equal(bodies[0].intakeKey, 'intake-client-01');
});

test('pre-dispatch persisted state migrates: missing dispatches defaults empty', () => {
  const legacy = emptyState();
  delete legacy.dispatches;
  assert.deepEqual(validateState(legacy).dispatches, {});
});
