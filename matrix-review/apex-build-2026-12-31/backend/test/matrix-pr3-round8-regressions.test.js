import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  ApexService,
  DispatchService,
  MemoryStore,
  MockRoutingProvider,
  createEtaService,
  evaluateDispatchGates,
} from '../src/index.js';

// Matrix PR3 round 8 FAILED verdict (comment 8266633866, head
// 0bc7db5): APEX-019/020/026 assignment sweep assumed any
// non-overlapping existing bookings could share an operative.
// Existing 09:30-09:40 and 09:45-09:55 (5-minute gap; travel 10 +
// buffer 15 = 25 required, buffer alone 15) already need both
// operatives and neither can reach the 10:00-11:00 candidate, yet
// it confirmed with assignment/travel gates true and a customer
// outbox entry. Synthetic/mocked only; no network, keys or spend.

const NOW = new Date('2027-01-04T08:00:00Z'); // Monday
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

const slot = (startsAt, endsAt) => ({
  startsAt: `2027-01-05T${startsAt}:00Z`,
  endsAt: `2027-01-05T${endsAt}:00Z`,
});

// Required gap = 10 min travel + 15 min buffer = 25 minutes.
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

test('R8-019/020/026: Matrix fixture holds at gate level, both orders; third operative feasible', () => {
  const existing = [slot('09:30', '09:40'), slot('09:45', '09:55')];
  for (const intervals of [existing, [...existing].reverse()]) {
    const result = gateCheck(intervals);
    assert.equal(result.travelDetail.requiredGapMinutes, 25);
    assert.equal(result.travelDetail.tooCloseBefore, 2);
    assert.equal(result.travelDetail.operativesRequired, 3);
    assert.equal(result.travelDetail.assignmentFeasible, false);
    assert.equal(result.gates.travelFeasible, false, 'gate and reasons must agree');
    assert.ok(
      result.reasons.some(
        (r) => /No operative can cover/.test(r) && /need 3 operative/.test(r) && /nothing was sent/.test(r),
      ),
      result.reasons.join(' '),
    );
    assert.deepEqual(
      result.travelDetail.assignmentComponentBookings.map((b) => b.relation),
      ['too-close-before', 'too-close-before'],
    );
  }
  const three = gateCheck(existing, { operatives: 3 });
  assert.equal(three.travelDetail.assignmentFeasible, true);
  assert.equal(three.gates.travelFeasible, true);
  assert.deepEqual(three.reasons, []);
});

test('R8-019/020/026: after-side mirror, exact boundaries, genuinely feasible sequential case', () => {
  // Mirror image after the candidate: 11:05-11:15 and 11:20-11:30
  // cannot share an operative (5-minute gap) and neither can be
  // reached from the candidate ending 11:00.
  const after = [slot('11:05', '11:15'), slot('11:20', '11:30')];
  for (const intervals of [after, [...after].reverse()]) {
    const result = gateCheck(intervals);
    assert.equal(result.travelDetail.operativesRequired, 3);
    assert.equal(result.gates.travelFeasible, false);
  }
  assert.equal(gateCheck(after, { operatives: 3 }).gates.travelFeasible, true);

  // Genuinely feasible sequential case: existing jobs exactly the
  // required gap apart can share one operative, leaving the other
  // free for the candidate (second job is too close to it).
  const feasible = gateCheck([slot('09:00', '09:10'), slot('09:35', '09:45')]);
  assert.equal(feasible.travelDetail.operativesRequired, 2);
  assert.equal(feasible.gates.travelFeasible, true);
  assert.deepEqual(feasible.reasons, []);
  // One minute inside that boundary, the two existing jobs cannot
  // share, but assignment re-routes: first job's operative (clear
  // by 09:35) takes the candidate, second job takes the other.
  const inside = gateCheck([slot('09:00', '09:10'), slot('09:34', '09:45')]);
  assert.equal(inside.travelDetail.operativesRequired, 2);
  assert.equal(inside.gates.travelFeasible, true);

  // Exact boundaries all the way through: one operative can do
  // 09:00-09:05, 09:30-09:35 and the 10:00 candidate.
  const exact = gateCheck([slot('09:00', '09:05'), slot('09:30', '09:35')], { operatives: 1 });
  assert.equal(exact.travelDetail.operativesRequired, 1);
  assert.equal(exact.gates.travelFeasible, true);
});

test('R8-019/020/026: unrelated infeasible cluster elsewhere does not block the candidate', () => {
  // A too-close pair early in the day needs two operatives between
  // themselves, but it is disconnected from the candidate, whose
  // operative is free by 10:00.
  const result = gateCheck([slot('08:00', '08:10'), slot('08:15', '08:25')]);
  assert.equal(result.travelDetail.operativesRequired, 1);
  assert.deepEqual(result.travelDetail.assignmentComponentBookings, []);
  assert.equal(result.gates.travelFeasible, true);
});

// ---- Service level: exact Matrix fixture end to end ----

async function setup() {
  const store = new MemoryStore();
  const service = new ApexService({
    store,
    scryptParams: { N: 16384 },
    now: () => NOW,
    environment: 'development',
  });
  const created = await service.provisionAccount({
    businessName: 'Test Plumbing Ltd',
    displayName: 'Test Owner',
    email: 'owner@example.co.uk',
    password: 'test-password-123',
  });
  const principal = await service.authenticate(created.session.token);
  await service.saveSettings(principal, SETTINGS);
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
async function dispatchedQuote(ctx, appointmentAt) {
  intakeCounter += 1;
  const { dispatch } = await ctx.dispatch.submitDispatch(ctx.principal, {
    intakeKey: `intake-r8-${String(intakeCounter).padStart(4, '0')}`,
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

test('R8-019/020/026: service confirm of Matrix fixture holds, no send, key unconsumed', async () => {
  const ctx = await setup();
  const confirmSlot = async (s, appointmentAt, key, transitionId) => {
    const dispatch = await dispatchedQuote(ctx, appointmentAt);
    const { hold } = await ctx.service.createHoldRecord(ctx.principal, {
      quoteId: dispatch.quote.id,
      slot: s,
      idempotencyKey: key,
    });
    const result = await ctx.service.transitionHoldRecord(ctx.principal, hold.id, {
      transitionId,
      action: 'confirm',
    });
    return { hold, result };
  };
  const outboxCount = () => Object.keys(ctx.store.read().outbox).length;

  // Both existing jobs confirm (second uses the other operative).
  await confirmSlot(slot('09:30', '09:40'), '2027-01-05T09:30:00', 'create-r8-mx1', 'hold_r8_mx001');
  await confirmSlot(slot('09:45', '09:55'), '2027-01-05T09:45:00', 'create-r8-mx2', 'hold_r8_mx002');

  const candidate = await dispatchedQuote(ctx, '2027-01-05T10:00:00');
  const { hold } = await ctx.service.createHoldRecord(ctx.principal, {
    quoteId: candidate.quote.id,
    slot: slot('10:00', '11:00'),
    idempotencyKey: 'create-r8-mx3',
  });
  const before = outboxCount();
  await assert.rejects(
    () =>
      ctx.service.transitionHoldRecord(ctx.principal, hold.id, {
        transitionId: 'hold_r8_mx003',
        action: 'confirm',
      }),
    (e) => e.code === 'HOLD_GATE_FAILED' && /No operative can cover/.test(e.message),
  );
  assert.equal(outboxCount(), before, 'no customer send on infeasible assignment');
  const stored = ctx.store.read().holds[hold.id];
  assert.equal(stored.hold.status, 'Held');
  assert.equal(stored.lastGateCheck.travelDetail.operativesRequired, 3);
  assert.equal(stored.lastGateCheck.travelDetail.assignmentFeasible, false);
  assert.equal(stored.lastGateCheck.gates.travelFeasible, false);

  // Transition key unconsumed: after adding a third operative, the
  // same transitionId confirms and sends exactly once.
  await ctx.service.saveSettings(ctx.principal, {
    ...SETTINGS,
    capacity: { maxJobsPerDay: 6, maxOperatives: 3 },
  });
  const confirmed = await ctx.service.transitionHoldRecord(ctx.principal, hold.id, {
    transitionId: 'hold_r8_mx003',
    action: 'confirm',
  });
  assert.equal(confirmed.hold.status, 'Confirmed');
  assert.equal(outboxCount(), before + 1);
});
