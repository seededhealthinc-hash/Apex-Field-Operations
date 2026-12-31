import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  ApexService,
  DispatchService,
  MemoryStore,
  MockRoutingProvider,
  OutboxWorker,
  ReconciliationAuthority,
  createEtaService,
  evaluateDispatchGates,
} from '../src/index.js';

// Matrix PR3 round 7 FAILED verdict (comment 8266434997, head
// f4f5f07): (1) APEX-019/020/026 multi-operative assignment counted
// overlap and travel blockers separately, so a candidate with no
// feasible operative confirmed; (2) APEX-018 provider proof checked
// four minutes BEFORE the delivery attempt was accepted for requeue
// under a five-minute clock-skew allowance.
// Synthetic/mocked only; no network, keys or spend.

const NOW = new Date('2027-01-04T08:00:00Z'); // Monday
const OWNER = {
  businessName: 'Test Plumbing Ltd',
  displayName: 'Test Owner',
  email: 'owner@example.co.uk',
  password: 'test-password-123',
};
const SETTINGS = {
  serviceArea: { outwardPostcodes: ['SW6'] },
  schedule: {
    workingDays: [1, 2, 3, 4, 5],
    startTime: '08:00',
    endTime: '17:00',
    bufferMinutes: 15,
  },
  capacity: { maxJobsPerDay: 6, maxOperatives: 2 },
  autoConfirmEnabled: false,
};
const RECON_SECRET = 'round7-test-reconciliation-secret-0123456789';

async function setup({ settings = SETTINGS } = {}) {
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
  const provider = new MockRoutingProvider({ environment: 'development', now: () => NOW });
  const etaService = createEtaService({ provider, environment: 'development', now: () => NOW });
  const dispatch = new DispatchService({
    service,
    store,
    etaService,
    now: () => NOW,
    environment: 'development',
  });
  return { store, service, principal, dispatch };
}

let intakeCounter = 0;
async function dispatchedQuote(ctx, appointmentAt = '2027-01-05T09:00:00') {
  intakeCounter += 1;
  const { dispatch } = await ctx.dispatch.submitDispatch(ctx.principal, {
    intakeKey: `intake-r7-${String(intakeCounter).padStart(4, '0')}`,
    source: 'manual',
    customer: { name: 'Customer One', email: 'customer@example.co.uk', phone: '07000000000' },
    job: {
      trade: 'Plumbing',
      summary: 'Fix the leaking tap',
      siteAddress: '1 Test Street',
      sitePostcode: 'SW6 1AA',
      appointmentAt,
      appointmentTimeZone: 'Europe/London',
    },
    originAddress: '2 Base Road, SW6 2BB',
    lines: [{ description: 'Labour', quantity: 1, ratePence: 5000 }],
  });
  return dispatch;
}

async function manualHold(ctx, quoteId, slot, key) {
  const created = await ctx.service.createHoldRecord(ctx.principal, {
    quoteId,
    slot,
    idempotencyKey: key,
  });
  return created.hold;
}

const outboxCount = (store) => Object.keys(store.read().outbox).length;

// ---- Finding 1: feasible operative assignment (APEX-019/020/026) ----

// Required gap = 10 min travel + 15 min buffer = 25 minutes, matching
// the Matrix fixture exactly.
function gateCheck(existingAppointmentIntervals, { operatives = 2 } = {}) {
  return evaluateDispatchGates({
    settings: {
      ...SETTINGS,
      capacity: { maxJobsPerDay: 6, maxOperatives: operatives },
    },
    appointment: {
      startsAt: '2027-01-05T10:00:00Z',
      endsAt: '2027-01-05T11:00:00Z',
      timeZone: 'Europe/London',
    },
    sitePostcode: 'SW6 1AA',
    eta: { durationSeconds: 600, evaluatedAt: NOW.toISOString() },
    existingAppointmentIntervals,
    customer: { email: 'customer@example.co.uk' },
    now: NOW,
  });
}

const slot = (startsAt, endsAt) => ({
  startsAt: `2027-01-05T${startsAt}:00Z`,
  endsAt: `2027-01-05T${endsAt}:00Z`,
});

test('R7-019/020/026: mixed overlap + too-close-before leaves no operative (Matrix fixture)', () => {
  const existing = [slot('09:00', '09:55'), slot('09:30', '11:30')];
  for (const intervals of [existing, [...existing].reverse()]) {
    const result = gateCheck(intervals);
    assert.equal(result.travelDetail.requiredGapMinutes, 25);
    assert.equal(result.travelDetail.maxConcurrentBlockers, 2);
    assert.equal(result.travelDetail.assignmentFeasible, false);
    assert.equal(result.gates.travelFeasible, false, 'no operative can reach/cover it');
    assert.ok(
      result.reasons.some((r) => /No operative can cover/.test(r) && /nothing was sent/.test(r)),
      result.reasons.join(' '),
    );
    assert.deepEqual(
      result.travelDetail.blockingBookings.map((b) => b.relation).sort(),
      ['overlapping', 'too-close-before'],
    );
  }
  // A third operative makes the same schedule feasible.
  const three = gateCheck(existing, { operatives: 3 });
  assert.equal(three.travelDetail.assignmentFeasible, true);
  assert.equal(three.gates.travelFeasible, true);
});

test('R7-019/020/026: after-side mixed blockers fail; sequential blockers share only with the required gap between them', () => {
  // Overlapping long job + too-close-after job: both operatives blocked.
  const afterMixed = gateCheck([slot('09:30', '11:30'), slot('11:05', '12:00')]);
  assert.equal(afterMixed.travelDetail.assignmentFeasible, false);
  assert.equal(afterMixed.gates.travelFeasible, false);

  // Too-close on BOTH sides but no overlap: one operative is free for
  // the candidate, the other covers both neighbours.
  const bothSides = gateCheck([slot('09:00', '09:55'), slot('11:05', '12:00')]);
  assert.equal(bothSides.travelDetail.maxConcurrentBlockers, 1);
  assert.equal(bothSides.gates.travelFeasible, true);

  // Two sequential short jobs both too close before, never overlapping
  // each other but only 5 minutes apart (< 25 required): they cannot
  // share an operative either, so with the candidate they need three
  // operatives. (Round 8: this fixture previously asserted feasible;
  // the Matrix round-8 verdict showed that was unsafe.)
  const sequential = gateCheck([slot('09:30', '09:40'), slot('09:45', '09:55')]);
  assert.equal(sequential.travelDetail.maxConcurrentBlockers, 2);
  assert.equal(sequential.travelDetail.operativesRequired, 3);
  assert.equal(sequential.travelDetail.assignmentFeasible, false);
  assert.equal(sequential.gates.travelFeasible, false);

  // Reordered multi-operative schedule, three concurrent blockers, two
  // operatives: infeasible however they are listed.
  const crowded = [slot('09:10', '09:50'), slot('09:00', '09:55'), slot('09:30', '11:30')];
  assert.equal(gateCheck(crowded).gates.travelFeasible, false);
  assert.equal(gateCheck([...crowded].reverse()).gates.travelFeasible, false);
});

test('R7-019/020/026: exact-boundary gaps do not block, even beside an overlapping job', () => {
  // Previous ends exactly 25 minutes before start; other operative busy.
  const beforeExact = gateCheck([slot('09:00', '09:35'), slot('09:30', '11:30')]);
  // Existing expanded intervals overlap each other (2 concurrent),
  // but the exact-boundary job frees its operative for the candidate.
  assert.equal(beforeExact.travelDetail.maxConcurrentBlockers, 2);
  assert.equal(beforeExact.travelDetail.operativesRequired, 2);
  assert.equal(beforeExact.gates.travelFeasible, true);
  // One minute inside the boundary blocks that operative too.
  const beforeInside = gateCheck([slot('09:00', '09:36'), slot('09:30', '11:30')]);
  assert.equal(beforeInside.gates.travelFeasible, false);
  // Next starts exactly 25 minutes after end; other operative busy.
  const afterExact = gateCheck([slot('09:30', '11:30'), slot('11:25', '12:30')]);
  assert.equal(afterExact.gates.travelFeasible, true);
  const afterInside = gateCheck([slot('09:30', '11:30'), slot('11:24', '12:30')]);
  assert.equal(afterInside.gates.travelFeasible, false);
});

test('R7-019/020/026: service confirm of Matrix fixture holds with no send', async () => {
  const ctx = await setup();
  const confirmSlot = async (s, key, transitionId) => {
    const dispatch = await dispatchedQuote(ctx);
    const hold = await manualHold(ctx, dispatch.quote.id, s, key);
    return ctx.service.transitionHoldRecord(ctx.principal, hold.id, {
      transitionId,
      action: 'confirm',
    });
  };
  await confirmSlot(slot('09:00', '09:55'), 'create-r7-mx1', 'hold_r7_mx001');
  await confirmSlot(slot('09:30', '11:30'), 'create-r7-mx2', 'hold_r7_mx002');

  const candidate = await dispatchedQuote(ctx, '2027-01-05T10:00:00');
  const hold = await manualHold(ctx, candidate.quote.id, slot('10:00', '11:00'), 'create-r7-mx3');
  const before = outboxCount(ctx.store);
  await assert.rejects(
    () =>
      ctx.service.transitionHoldRecord(ctx.principal, hold.id, {
        transitionId: 'hold_r7_mx003',
        action: 'confirm',
      }),
    (e) => e.code === 'HOLD_GATE_FAILED' && /No operative can cover/.test(e.message),
  );
  assert.equal(outboxCount(ctx.store), before, 'no customer send on infeasible assignment');
  const stored = ctx.store.read().holds[hold.id];
  assert.equal(stored.hold.status, 'Held');
  assert.equal(stored.lastGateCheck.travelDetail.assignmentFeasible, false);
  assert.equal(stored.lastGateCheck.gates.travelFeasible, false);
});

// ---- Finding 2: post-attempt provider proof only (APEX-018) ----

async function unconfirmedEntry(ctx) {
  await dispatchedQuote(ctx);
  const entry = Object.values(ctx.store.read().outbox)[0];
  const worker = new OutboxWorker({
    store: ctx.store,
    transport: {
      async deliver() {
        throw new Error('connection lost');
      },
    },
    now: () => NOW,
  });
  await worker.runOnce();
  const stored = ctx.store.read().outbox[entry.id];
  assert.equal(stored.status, 'unconfirmed');
  assert.equal(stored.lastAttemptAt, NOW.toISOString());
  return stored;
}

function proofFor(entry, overrides = {}) {
  return {
    source: 'provider-log',
    reference: 'prov-check-r7-1',
    assertedOutcome: 'not-delivered',
    entryId: entry.id,
    idempotencyKey: entry.dedupeKey,
    checkedAt: NOW.toISOString(),
    ...overrides,
  };
}

test('R7-018: proof checked before the attempt is refused at any offset; after passes', async () => {
  const ctx = await setup();
  const entry = await unconfirmedEntry(ctx);
  const owner = { id: 'owner-1', role: 'owner', accountId: ctx.principal.accountId };
  const authority = new ReconciliationAuthority({
    secret: RECON_SECRET,
    providerVerifier: async () => true,
    now: () => NOW,
  });
  const issue = (overrides = {}, entryOverride = entry, auth = authority) =>
    auth.issueCapability({
      actor: owner,
      entry: entryOverride,
      outcome: 'pending',
      proof: proofFor(entry, overrides),
    });

  // The exact Matrix probe: checked four minutes before the attempt
  // (inside the old five-minute skew) must not requeue.
  await assert.rejects(
    () => issue({ checkedAt: new Date(NOW.getTime() - 4 * 60_000).toISOString() }),
    (e) => e.code === 'RECONCILIATION_PROOF_STALE',
  );
  // Even one millisecond before the attempt is historical evidence.
  await assert.rejects(
    () => issue({ checkedAt: new Date(NOW.getTime() - 1).toISOString() }),
    (e) => e.code === 'RECONCILIATION_PROOF_STALE',
  );
  // Missing checkedAt, and an entry with no attempt timestamp to bind
  // proof to, both fail closed.
  await assert.rejects(
    () => issue({ checkedAt: undefined }),
    (e) => e.code === 'RECONCILIATION_PROOF_INVALID',
  );
  await assert.rejects(
    () => issue({}, { ...entry, lastAttemptAt: null }),
    (e) => e.code === 'RECONCILIATION_PROOF_INVALID',
  );
  // Stale: checked after the attempt but more than 15 minutes ago.
  const lateAuthority = new ReconciliationAuthority({
    secret: RECON_SECRET,
    providerVerifier: async () => true,
    now: () => new Date(NOW.getTime() + 20 * 60_000),
  });
  await assert.rejects(
    () =>
      issue(
        { checkedAt: new Date(NOW.getTime() + 60_000).toISOString() },
        entry,
        lateAuthority,
      ),
    (e) => e.code === 'RECONCILIATION_PROOF_STALE',
  );

  // Checked at/after the attempt, fresh: capability issues, is bound
  // to that attempt timestamp, and requeues exactly once.
  const capability = await issue();
  assert.equal(typeof capability, 'string');
  assert.throws(
    () =>
      authority.verifyCapability(capability, {
        entry: { ...entry, lastAttemptAt: new Date(NOW.getTime() + 60_000).toISOString() },
        outcome: 'pending',
      }),
    (e) => e.code === 'RECONCILIATION_CAPABILITY_WRONG_ENTRY',
    'capability is bound to the attempt it was issued for',
  );
  const worker = new OutboxWorker({
    store: ctx.store,
    reconciliationAuthority: authority,
    transport: { async deliver() { return { outcome: 'delivered' }; } },
    now: () => NOW,
  });
  const reconciled = await worker.reconcile(entry.id, { outcome: 'pending', capability });
  assert.equal(reconciled.status, 'pending');
  assert.equal(ctx.store.read().outbox[entry.id].status, 'pending');
});
