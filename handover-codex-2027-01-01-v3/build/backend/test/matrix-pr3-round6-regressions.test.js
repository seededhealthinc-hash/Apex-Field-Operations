import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  ApexService,
  DispatchService,
  MemoryStore,
  MockRoutingProvider,
  OutboxWorker,
  ReconciliationAuthority,
  createApexHttpHandler,
  createEtaService,
} from '../src/index.js';
import { createApexApiClient } from '../../frontend/api-client.js';

// Matrix PR3 round 6 FAILED verdict (comment 8265754053, head
// 03cda62): contradictory hold replay acknowledged as duplicate,
// travel-gap gate ignoring neighbouring bookings, and reconciliation
// accepting self-declared system actor + arbitrary proof.
// Synthetic/mocked only; no network, keys or spend.

const NOW = new Date('2027-01-04T08:00:00Z'); // Monday
const OWNER = {
  businessName: 'Test Plumbing Ltd',
  displayName: 'Test Owner',
  email: 'owner@example.co.uk',
  password: 'correct-horse-battery-1',
};
// One operative, 15-minute buffer; fixture travel is 31 minutes, so
// neighbouring jobs need a 46-minute gap.
const SETTINGS = {
  serviceArea: { outwardPostcodes: ['SW6'] },
  schedule: {
    workingDays: [1, 2, 3, 4, 5],
    startTime: '08:00',
    endTime: '17:00',
    bufferMinutes: 15,
  },
  capacity: { maxJobsPerDay: 6, maxOperatives: 1 },
  autoConfirmEnabled: false,
};
const RECON_SECRET = 'test-only-reconciliation-secret-0123456789';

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
  return { store, service, principal, provider, etaService, dispatch, token: created.session.token };
}

let intakeCounter = 0;
function dispatchInput(appointmentAt = '2027-01-05T09:00:00') {
  intakeCounter += 1;
  return {
    intakeKey: `intake-r6-${String(intakeCounter).padStart(4, '0')}`,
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
  };
}

async function dispatchedQuote(ctx, appointmentAt) {
  const input = dispatchInput(appointmentAt);
  const { dispatch } = await ctx.dispatch.submitDispatch(ctx.principal, input);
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
const isConflict = (e) => e.code === 'TRANSITION_ID_CONFLICT' && e.status === 409;

// ---- Finding 1: contradictory hold replay (APEX-018/019) ----

test('R6-018/019: confirm then cancel with same transitionId conflicts via HTTP + client', async () => {
  const ctx = await setup();
  const handle = createApexHttpHandler({
    service: ctx.service,
    dispatchService: ctx.dispatch,
    environment: 'development',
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
  client.setSessionToken(ctx.token);

  const input = dispatchInput();
  const dispatched = await client.submitDispatch(input, { intakeKey: input.intakeKey });
  const hold = (
    await client.createHold({
      quoteId: dispatched.dispatch.quote.id,
      slot: { startsAt: '2027-01-05T09:00:00Z', endsAt: '2027-01-05T10:00:00Z' },
      idempotencyKey: 'create-r6-http1',
    })
  ).hold;
  const confirmed = await client.decideHold(hold.id, {
    action: 'confirm',
    transitionId: 'hold_r6_same01',
  });
  assert.equal(confirmed.hold.status, 'Confirmed');
  const outboxBefore = outboxCount(ctx.store);

  // The exact round-6 probe: same transitionId, contradictory action.
  const error = await client
    .decideHold(hold.id, { action: 'cancel', transitionId: 'hold_r6_same01' })
    .catch((e) => e);
  assert.equal(error.code, 'TRANSITION_ID_CONFLICT');
  assert.equal(error.status, 409);
  assert.equal(error.outcomeUnknown, false, 'a definite conflict, not unknown outcome');
  const stored = ctx.store.read().holds[hold.id];
  assert.equal(stored.hold.status, 'Confirmed', 'hold unchanged');
  assert.deepEqual(stored.hold.history.map((h) => h.action), ['confirm']);
  assert.equal(outboxCount(ctx.store), outboxBefore, 'no extra customer message');

  // Exact replay still reconciles as duplicate with the original send.
  const replay = await client.decideHold(hold.id, {
    action: 'confirm',
    transitionId: 'hold_r6_same01',
  });
  assert.equal(replay.duplicate, true);
  assert.equal(replay.customerSend.outboxId, confirmed.customerSend.outboxId);
  assert.equal(outboxCount(ctx.store), outboxBefore);

  // A fresh transitionId can still cancel.
  const cancelled = await client.decideHold(hold.id, {
    action: 'cancel',
    transitionId: 'hold_r6_fresh1',
  });
  assert.equal(cancelled.hold.status, 'Cancelled');
});

test('R6-018/019: every contradictory transitionId reuse conflicts; exact replays duplicate', async () => {
  const ctx = await setup();
  const slotA = { startsAt: '2027-01-06T09:00:00Z', endsAt: '2027-01-06T10:00:00Z' };
  const slotB = { startsAt: '2027-01-06T11:00:00Z', endsAt: '2027-01-06T12:00:00Z' };
  const slotC = { startsAt: '2027-01-06T13:00:00Z', endsAt: '2027-01-06T14:00:00Z' };
  let n = 0;
  const freshHold = async () => {
    n += 1;
    const dispatch = await dispatchedQuote(ctx, '2027-01-06T09:00:00');
    return manualHold(ctx, dispatch.quote.id, slotA, `create-r6-col${n}`);
  };
  const decide = (holdId, input) => ctx.service.transitionHoldRecord(ctx.principal, holdId, input);

  // confirm -> alternative (same id)
  {
    const hold = await freshHold();
    await decide(hold.id, { transitionId: 'hold_r6_c2a01', action: 'confirm' });
    const before = outboxCount(ctx.store);
    await assert.rejects(
      () => decide(hold.id, { transitionId: 'hold_r6_c2a01', action: 'alternative', alternativeSlot: slotB }),
      isConflict,
    );
    // confirm -> confirm with an added slot payload (same id)
    await assert.rejects(
      () => decide(hold.id, { transitionId: 'hold_r6_c2a01', action: 'confirm', alternativeSlot: slotB }),
      isConflict,
    );
    assert.equal(outboxCount(ctx.store), before);
    assert.equal(ctx.store.read().holds[hold.id].hold.status, 'Confirmed');
  }
  // alternative -> confirm / alternative-with-different-slot (same id)
  {
    const hold = await freshHold();
    const offered = await decide(hold.id, {
      transitionId: 'hold_r6_alt01',
      action: 'alternative',
      alternativeSlot: slotB,
    });
    assert.equal(offered.hold.status, 'Alternative Offered');
    const before = outboxCount(ctx.store);
    await assert.rejects(
      () => decide(hold.id, { transitionId: 'hold_r6_alt01', action: 'confirm' }),
      isConflict,
    );
    await assert.rejects(
      () => decide(hold.id, { transitionId: 'hold_r6_alt01', action: 'alternative', alternativeSlot: slotC }),
      isConflict,
    );
    await assert.rejects(
      () => decide(hold.id, { transitionId: 'hold_r6_alt01', action: 'cancel' }),
      isConflict,
    );
    // Exact replay, same slot in a different ISO format: duplicate.
    const replay = await decide(hold.id, {
      transitionId: 'hold_r6_alt01',
      action: 'alternative',
      alternativeSlot: { startsAt: '2027-01-06T12:00:00+01:00', endsAt: '2027-01-06T13:00:00+01:00' },
    });
    assert.equal(replay.duplicate, true);
    assert.equal(replay.customerSend.outboxId, offered.customerSend.outboxId);
    assert.equal(outboxCount(ctx.store), before, 'no extra messages');
    assert.equal(ctx.store.read().holds[hold.id].hold.alternativeSlot.startsAt, slotB.startsAt);
  }
  // cancel -> confirm / alternative (same id)
  {
    const hold = await freshHold();
    await decide(hold.id, { transitionId: 'hold_r6_can01', action: 'cancel' });
    const before = outboxCount(ctx.store);
    await assert.rejects(
      () => decide(hold.id, { transitionId: 'hold_r6_can01', action: 'confirm' }),
      isConflict,
    );
    await assert.rejects(
      () => decide(hold.id, { transitionId: 'hold_r6_can01', action: 'alternative', alternativeSlot: slotB }),
      isConflict,
    );
    const replay = await decide(hold.id, { transitionId: 'hold_r6_can01', action: 'cancel' });
    assert.equal(replay.duplicate, true);
    assert.equal(outboxCount(ctx.store), before);
  }
});

test('R6-018: client rejects contradictory duplicate hold acks as unknown outcome', async () => {
  const hold = {
    id: 'hold_1',
    quoteId: 'qte_1',
    status: 'Confirmed',
    slot: { startsAt: '2027-01-06T09:00:00Z', endsAt: '2027-01-06T10:00:00Z' },
    alternativeSlot: null,
    history: [
      { action: 'confirm', fromStatus: 'Held', toStatus: 'Confirmed', transitionId: 'hold_r6_ack01' },
    ],
  };
  const binding = {
    transitionId: 'hold_r6_ack01',
    action: 'cancel',
    alternativeSlot: null,
    toStatus: 'Cancelled',
    outboxId: 'out_1',
  };
  const badAcks = [
    // Round-6 probe shape: duplicate cancel, hold still Confirmed,
    // original confirm send, no binding/history for cancel.
    {
      duplicate: true, reconciled: true, transitionId: 'hold_r6_ack01', action: 'cancel',
      hold, customerSend: { outboxId: 'out_1', status: 'pending' },
    },
    // Binding names a different action than requested.
    {
      duplicate: true, reconciled: true, transitionId: 'hold_r6_ack01', action: 'cancel',
      originalTransition: { ...binding, action: 'confirm', toStatus: 'Confirmed' },
      hold, customerSend: { outboxId: 'out_1', status: 'pending' },
    },
    // Binding matches the request but history/status contradict it.
    {
      duplicate: true, reconciled: true, transitionId: 'hold_r6_ack01', action: 'cancel',
      originalTransition: binding,
      hold, customerSend: { outboxId: 'out_1', status: 'pending' },
    },
    // Effect is not the binding's original send.
    {
      duplicate: true, reconciled: true, transitionId: 'hold_r6_ack01', action: 'confirm',
      originalTransition: { ...binding, action: 'confirm', toStatus: 'Confirmed' },
      hold, customerSend: { outboxId: 'out_other', status: 'pending' },
    },
  ];
  for (const ack of badAcks) {
    const client = createApexApiClient({
      baseUrl: 'https://api.example.co.uk',
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        headers: { get: () => null },
        text: async () => JSON.stringify(ack),
      }),
    });
    const error = await client
      .decideHold('hold_1', { action: ack.action, transitionId: 'hold_r6_ack01' })
      .catch((e) => e);
    assert.equal(error.outcomeUnknown, true, JSON.stringify(ack));
    assert.equal(error.transitionId, 'hold_r6_ack01');
  }
  // A consistent duplicate ack is accepted.
  const good = {
    duplicate: true, reconciled: true, transitionId: 'hold_r6_ack01', action: 'confirm',
    originalTransition: { ...binding, action: 'confirm', toStatus: 'Confirmed' },
    hold, customerSend: { outboxId: 'out_1', status: 'pending' },
  };
  const client = createApexApiClient({
    baseUrl: 'https://api.example.co.uk',
    fetchImpl: async () => ({
      ok: true, status: 200, headers: { get: () => null },
      text: async () => JSON.stringify(good),
    }),
  });
  const accepted = await client.decideHold('hold_1', {
    action: 'confirm',
    transitionId: 'hold_r6_ack01',
  });
  assert.equal(accepted.duplicate, true);
});

test('R6-018: decisionId reuse for a different decision type conflicts', async () => {
  const ctx = await setup();
  const dispatch = await dispatchedQuote(ctx);
  const approved = await ctx.service.decideQuote(ctx.principal, dispatch.quote.id, {
    decisionId: 'dec_r6_same01',
    type: 'approve',
    reviewedVersion: 1,
  });
  assert.equal(approved.status, 'Approved');
  const before = outboxCount(ctx.store);
  await assert.rejects(
    () =>
      ctx.service.decideQuote(ctx.principal, dispatch.quote.id, {
        decisionId: 'dec_r6_same01',
        type: 'reject',
      }),
    (e) => e.code === 'DECISION_ID_CONFLICT' && e.status === 409,
  );
  const replay = await ctx.service.decideQuote(ctx.principal, dispatch.quote.id, {
    decisionId: 'dec_r6_same01',
    type: 'approve',
    reviewedVersion: 1,
  });
  assert.equal(replay.duplicate, true);
  assert.equal(outboxCount(ctx.store), before, 'no extra customer send');
});

// ---- Finding 2: travel-gap gate vs neighbouring bookings ----

test('R6-019/020/026: adjacent confirmed jobs with zero gap block confirm (1 operative)', async () => {
  const ctx = await setup();
  const first = await dispatchedQuote(ctx, '2027-01-05T09:00:00');
  const hold1 = await manualHold(
    ctx, first.quote.id,
    { startsAt: '2027-01-05T09:00:00Z', endsAt: '2027-01-05T10:00:00Z' },
    'create-r6-adj1',
  );
  const confirmed1 = await ctx.service.transitionHoldRecord(ctx.principal, hold1.id, {
    transitionId: 'hold_r6_adj01', action: 'confirm',
  });
  assert.equal(confirmed1.hold.status, 'Confirmed');

  // Second job starts the minute the first ends: zero gap, but
  // travel 31 min + buffer 15 min needs 46.
  const second = await dispatchedQuote(ctx, '2027-01-05T10:00:00');
  assert.equal(second.gates.travelFeasible, false, 'dispatch gate sees the neighbour');
  const hold2 = await manualHold(
    ctx, second.quote.id,
    { startsAt: '2027-01-05T10:00:00Z', endsAt: '2027-01-05T11:00:00Z' },
    'create-r6-adj2',
  );
  const before = outboxCount(ctx.store);
  await assert.rejects(
    () =>
      ctx.service.transitionHoldRecord(ctx.principal, hold2.id, {
        transitionId: 'hold_r6_adj02', action: 'confirm',
      }),
    (e) =>
      e.code === 'HOLD_GATE_FAILED' &&
      /Not enough travel gap before this job/.test(e.message) &&
      /46 minutes/.test(e.message),
  );
  assert.equal(outboxCount(ctx.store), before, 'no outbox on blocked confirm');
  assert.equal(ctx.store.read().holds[hold2.id].hold.status, 'Held');
  const gateCheck = ctx.store.read().holds[hold2.id].lastGateCheck;
  assert.equal(gateCheck.travelDetail.requiredGapMinutes, 46);
  assert.equal(gateCheck.travelDetail.tooCloseBefore, 1);
  assert.equal(gateCheck.travelDetail.operatives, 1);

  // TransitionId was not consumed: cancel the neighbour, same key works.
  await ctx.service.transitionHoldRecord(ctx.principal, hold1.id, {
    transitionId: 'hold_r6_adj03', action: 'cancel',
  });
  const confirmed2 = await ctx.service.transitionHoldRecord(ctx.principal, hold2.id, {
    transitionId: 'hold_r6_adj02', action: 'confirm',
  });
  assert.equal(confirmed2.hold.status, 'Confirmed');
});

test('R6-019/020/026: buffer boundary — 45-minute gap blocks, exactly 46 passes (both sides)', async () => {
  // Previous-neighbour side.
  {
    const ctx = await setup();
    const first = await dispatchedQuote(ctx, '2027-01-05T09:00:00');
    const hold1 = await manualHold(
      ctx, first.quote.id,
      { startsAt: '2027-01-05T09:00:00Z', endsAt: '2027-01-05T10:00:00Z' },
      'create-r6-bnd1',
    );
    await ctx.service.transitionHoldRecord(ctx.principal, hold1.id, {
      transitionId: 'hold_r6_bnd01', action: 'confirm',
    });
    const tooClose = await dispatchedQuote(ctx, '2027-01-05T11:00:00');
    const holdClose = await manualHold(
      ctx, tooClose.quote.id,
      { startsAt: '2027-01-05T10:45:00Z', endsAt: '2027-01-05T11:45:00Z' },
      'create-r6-bnd2',
    );
    await assert.rejects(
      () =>
        ctx.service.transitionHoldRecord(ctx.principal, holdClose.id, {
          transitionId: 'hold_r6_bnd02', action: 'confirm',
        }),
      (e) => e.code === 'HOLD_GATE_FAILED' && /travel gap before/.test(e.message),
    );
    const exact = await dispatchedQuote(ctx, '2027-01-05T11:00:00');
    const holdExact = await manualHold(
      ctx, exact.quote.id,
      { startsAt: '2027-01-05T10:46:00Z', endsAt: '2027-01-05T11:46:00Z' },
      'create-r6-bnd3',
    );
    const confirmed = await ctx.service.transitionHoldRecord(ctx.principal, holdExact.id, {
      transitionId: 'hold_r6_bnd03', action: 'confirm',
    });
    assert.equal(confirmed.hold.status, 'Confirmed', 'gap == travel+buffer passes');
  }
  // Next-neighbour side (reordered: later job confirmed first).
  {
    const ctx = await setup();
    const later = await dispatchedQuote(ctx, '2027-01-05T12:00:00');
    const holdLater = await manualHold(
      ctx, later.quote.id,
      { startsAt: '2027-01-05T12:00:00Z', endsAt: '2027-01-05T13:00:00Z' },
      'create-r6-nxt1',
    );
    await ctx.service.transitionHoldRecord(ctx.principal, holdLater.id, {
      transitionId: 'hold_r6_nxt01', action: 'confirm',
    });
    const tooClose = await dispatchedQuote(ctx, '2027-01-05T10:00:00');
    const holdClose = await manualHold(
      ctx, tooClose.quote.id,
      { startsAt: '2027-01-05T10:15:00Z', endsAt: '2027-01-05T11:15:00Z' },
      'create-r6-nxt2',
    );
    const before = outboxCount(ctx.store);
    await assert.rejects(
      () =>
        ctx.service.transitionHoldRecord(ctx.principal, holdClose.id, {
          transitionId: 'hold_r6_nxt02', action: 'confirm',
        }),
      (e) => e.code === 'HOLD_GATE_FAILED' && /travel gap after/.test(e.message),
    );
    assert.equal(outboxCount(ctx.store), before);
    const exact = await dispatchedQuote(ctx, '2027-01-05T10:00:00');
    const holdExact = await manualHold(
      ctx, exact.quote.id,
      { startsAt: '2027-01-05T10:14:00Z', endsAt: '2027-01-05T11:14:00Z' },
      'create-r6-nxt3',
    );
    const confirmed = await ctx.service.transitionHoldRecord(ctx.principal, holdExact.id, {
      transitionId: 'hold_r6_nxt03', action: 'confirm',
    });
    assert.equal(confirmed.hold.status, 'Confirmed');
  }
});

test('R6-019/020/026: alternative-slot confirm is travel-gap checked; 2 operatives allow adjacency', async () => {
  // Alternative slot adjacent to a confirmed job blocks.
  {
    const ctx = await setup();
    const first = await dispatchedQuote(ctx, '2027-01-05T09:00:00');
    const hold1 = await manualHold(
      ctx, first.quote.id,
      { startsAt: '2027-01-05T09:00:00Z', endsAt: '2027-01-05T10:00:00Z' },
      'create-r6-alt1',
    );
    await ctx.service.transitionHoldRecord(ctx.principal, hold1.id, {
      transitionId: 'hold_r6_altc1', action: 'confirm',
    });
    const second = await dispatchedQuote(ctx, '2027-01-05T13:00:00');
    const hold2 = await manualHold(
      ctx, second.quote.id,
      { startsAt: '2027-01-05T13:00:00Z', endsAt: '2027-01-05T14:00:00Z' },
      'create-r6-alt2',
    );
    await ctx.service.transitionHoldRecord(ctx.principal, hold2.id, {
      transitionId: 'hold_r6_altc2',
      action: 'alternative',
      alternativeSlot: { startsAt: '2027-01-05T10:00:00Z', endsAt: '2027-01-05T11:00:00Z' },
    });
    const before = outboxCount(ctx.store);
    await assert.rejects(
      () =>
        ctx.service.transitionHoldRecord(ctx.principal, hold2.id, {
          transitionId: 'hold_r6_altc3', action: 'confirm',
        }),
      (e) => e.code === 'HOLD_GATE_FAILED' && /travel gap before/.test(e.message),
    );
    assert.equal(outboxCount(ctx.store), before);
  }
  // Two operatives: one adjacent neighbour leaves a free operative;
  // two adjacent neighbours block the third job.
  {
    const ctx = await setup({
      settings: { ...SETTINGS, capacity: { maxJobsPerDay: 6, maxOperatives: 2 } },
    });
    const mkConfirmed = async (slot, key, transitionId) => {
      const dispatch = await dispatchedQuote(ctx, '2027-01-05T09:00:00');
      const hold = await manualHold(ctx, dispatch.quote.id, slot, key);
      return ctx.service.transitionHoldRecord(ctx.principal, hold.id, {
        transitionId, action: 'confirm',
      });
    };
    await mkConfirmed(
      { startsAt: '2027-01-05T09:00:00Z', endsAt: '2027-01-05T10:00:00Z' },
      'create-r6-two1', 'hold_r6_two01',
    );
    const adjacent = await mkConfirmed(
      { startsAt: '2027-01-05T10:00:00Z', endsAt: '2027-01-05T11:00:00Z' },
      'create-r6-two2', 'hold_r6_two02',
    );
    assert.equal(adjacent.hold.status, 'Confirmed', 'second operative can take it');
    // A third job adjacent to the 10:00-11:00 job only still has an
    // operative free (the 09:00 job's operative had an hour+).
    const third = await mkConfirmed(
      { startsAt: '2027-01-05T11:00:00Z', endsAt: '2027-01-05T12:00:00Z' },
      'create-r6-two3', 'hold_r6_two03',
    );
    assert.equal(third.hold.status, 'Confirmed');
  }
  {
    const ctx = await setup({
      settings: { ...SETTINGS, capacity: { maxJobsPerDay: 6, maxOperatives: 2 } },
    });
    for (const [key, tid] of [['create-r6-tt1', 'hold_r6_tt001'], ['create-r6-tt2', 'hold_r6_tt002']]) {
      const dispatch = await dispatchedQuote(ctx, '2027-01-05T09:00:00');
      const hold = await manualHold(
        ctx, dispatch.quote.id,
        { startsAt: '2027-01-05T09:00:00Z', endsAt: '2027-01-05T10:00:00Z' },
        key,
      );
      await ctx.service.transitionHoldRecord(ctx.principal, hold.id, {
        transitionId: tid, action: 'confirm',
      });
    }
    const thirdDispatch = await dispatchedQuote(ctx, '2027-01-05T10:00:00');
    const hold3 = await manualHold(
      ctx, thirdDispatch.quote.id,
      { startsAt: '2027-01-05T10:00:00Z', endsAt: '2027-01-05T11:00:00Z' },
      'create-r6-tt3',
    );
    await assert.rejects(
      () =>
        ctx.service.transitionHoldRecord(ctx.principal, hold3.id, {
          transitionId: 'hold_r6_tt003', action: 'confirm',
        }),
      (e) => e.code === 'HOLD_GATE_FAILED' && /travel gap before/.test(e.message),
      'both operatives are tied up in adjacent jobs',
    );
  }
});

// ---- Finding 3: reconciliation authorisation/proof (APEX-018) ----

async function unconfirmedEntry(ctx) {
  await dispatchedQuote(ctx);
  return Object.values(ctx.store.read().outbox)[0];
}

function proofFor(entry, overrides = {}) {
  return {
    source: 'provider-log',
    reference: 'prov-check-r6-1',
    assertedOutcome: 'not-delivered',
    entryId: entry.id,
    idempotencyKey: entry.dedupeKey,
    checkedAt: NOW.toISOString(),
    ...overrides,
  };
}

test('R6-018: self-declared system actor + arbitrary proof cannot requeue uncertain delivery', async () => {
  const ctx = await setup();
  const entry = await unconfirmedEntry(ctx);
  let deliveries = 0;
  const authority = new ReconciliationAuthority({
    secret: RECON_SECRET,
    providerVerifier: async () => true,
    now: () => NOW,
  });
  const worker = new OutboxWorker({
    store: ctx.store,
    reconciliationAuthority: authority,
    transport: {
      async deliver() {
        deliveries += 1;
        throw new Error('socket hang up');
      },
    },
    now: () => NOW,
  });
  assert.equal((await worker.runOnce())[0].outcome, 'unconfirmed');
  assert.equal(deliveries, 1);

  // The exact round-6 probe shape.
  await assert.rejects(
    () =>
      worker.reconcile(entry.id, {
        outcome: 'pending',
        actor: { id: 'anyone', role: 'system' },
        proof: { source: 'x', reference: 'y' },
      }),
    (e) => e.code === 'RECONCILIATION_CAPABILITY_REQUIRED',
  );
  // Even a fully-shaped entry-bound proof without a capability fails.
  await assert.rejects(
    () =>
      worker.reconcile(entry.id, {
        outcome: 'pending',
        actor: { id: 'owner-1', role: 'owner', accountId: ctx.principal.accountId },
        proof: proofFor(ctx.store.read().outbox[entry.id]),
      }),
    (e) => e.code === 'RECONCILIATION_CAPABILITY_REQUIRED',
  );
  // No authority configured at all: internal-only, stays unconfirmed.
  const bareWorker = new OutboxWorker({
    store: ctx.store,
    transport: { async deliver() { return { outcome: 'delivered' }; } },
    now: () => NOW,
  });
  await assert.rejects(
    () => bareWorker.reconcile(entry.id, { outcome: 'pending' }),
    (e) => e.code === 'RECONCILIATION_NOT_CONFIGURED',
  );
  assert.equal(ctx.store.read().outbox[entry.id].status, 'unconfirmed');
  assert.equal((await worker.runOnce()).length, 0, 'never auto-retried');
  assert.equal(deliveries, 1);
});

test('R6-018: capability issuance refuses forged/stale/wrong-entry/weak proof and unauthorised actors', async () => {
  const ctx = await setup();
  const entry = await unconfirmedEntry(ctx);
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
  const owner = { id: 'owner-1', role: 'owner', accountId: ctx.principal.accountId };
  const issue = (authority, overrides = {}) =>
    authority.issueCapability({
      actor: owner,
      entry: stored,
      outcome: 'pending',
      proof: proofFor(stored),
      ...overrides,
    });

  // No provider verifier: issuance refused outright.
  await assert.rejects(
    () => issue(new ReconciliationAuthority({ secret: RECON_SECRET, now: () => NOW })),
    (e) => e.code === 'RECONCILIATION_VERIFIER_REQUIRED',
  );
  // Verifier does not confirm / throws.
  for (const verifier of [async () => false, async () => ({ verified: false }), async () => { throw new Error('provider down'); }]) {
    await assert.rejects(
      () =>
        issue(
          new ReconciliationAuthority({
            secret: RECON_SECRET, providerVerifier: verifier, now: () => NOW,
          }),
        ),
      (e) => e.code === 'RECONCILIATION_PROOF_UNVERIFIED',
    );
  }
  const authority = new ReconciliationAuthority({
    secret: RECON_SECRET,
    providerVerifier: async () => true,
    now: () => NOW,
  });
  const badProofs = [
    [{ entryId: 'out_other' }, 'RECONCILIATION_PROOF_WRONG_ENTRY'],
    [{ idempotencyKey: 'other-key' }, 'RECONCILIATION_PROOF_WRONG_ENTRY'],
    [{ assertedOutcome: 'delivered' }, 'RECONCILIATION_PROOF_MISMATCH'],
    [{ assertedOutcome: 'unknown' }, 'RECONCILIATION_PROOF_MISMATCH'],
    [{ source: 'customer-confirmation' }, 'RECONCILIATION_PROOF_SOURCE_INVALID'],
    [{ source: 'x', reference: 'y' }, 'RECONCILIATION_PROOF_SOURCE_INVALID'],
    [{ checkedAt: new Date(NOW.getTime() - 16 * 60_000).toISOString() }, 'RECONCILIATION_PROOF_STALE'],
    [{ checkedAt: new Date(NOW.getTime() + 60 * 60_000).toISOString() }, 'RECONCILIATION_PROOF_INVALID'],
    [{ checkedAt: undefined }, 'RECONCILIATION_PROOF_INVALID'],
    [{ reference: '' }, 'RECONCILIATION_PROOF_REQUIRED'],
  ];
  for (const [overrides, code] of badProofs) {
    await assert.rejects(
      () => issue(authority, { proof: proofFor(stored, overrides) }),
      (e) => e.code === code,
      JSON.stringify(overrides),
    );
  }
  // Proof checked before the attempt cannot prove non-delivery.
  const attemptedEntry = {
    ...stored,
    lastAttemptAt: new Date(NOW.getTime() - 2 * 60_000).toISOString(),
  };
  await assert.rejects(
    () =>
      authority.issueCapability({
        actor: owner,
        entry: attemptedEntry,
        outcome: 'pending',
        proof: proofFor(stored, {
          checkedAt: new Date(NOW.getTime() - 10 * 60_000).toISOString(),
        }),
      }),
    (e) => e.code === 'RECONCILIATION_PROOF_STALE',
  );
  // Unauthorised actors: other account (incl. system), unknown role.
  for (const actor of [
    { id: 'x', role: 'owner', accountId: 'acct_other' },
    { id: 'x', role: 'system', accountId: 'acct_other' },
    { id: 'x', role: 'system' },
    { id: 'x', role: 'admin', accountId: ctx.principal.accountId },
  ]) {
    await assert.rejects(
      () => issue(authority, { actor }),
      (e) => e.code.startsWith('RECONCILIATION_ACTOR'),
      JSON.stringify(actor),
    );
  }
  assert.equal(ctx.store.read().outbox[entry.id].status, 'unconfirmed', 'unchanged throughout');
});

test('R6-018: forged/expired/wrong-entry capabilities refused; valid definite proof requeues once', async () => {
  const ctx = await setup();
  const entry = await unconfirmedEntry(ctx);
  const second = await dispatchedQuote(ctx, '2027-01-06T09:00:00');
  assert.ok(second.quote.id);
  const otherEntry = Object.values(ctx.store.read().outbox).find((e) => e.id !== entry.id);

  let clockMs = NOW.getTime();
  const authority = new ReconciliationAuthority({
    secret: RECON_SECRET,
    providerVerifier: async () => true,
    now: () => new Date(clockMs),
  });
  // Non-deduping transport: every deliver() that lands is an effect.
  // First attempt truly does not land (definite non-delivery).
  let effects = 0;
  let attempts = 0;
  const seenKeys = [];
  const worker = new OutboxWorker({
    store: ctx.store,
    reconciliationAuthority: authority,
    transport: {
      async deliver(delivered) {
        attempts += 1;
        seenKeys.push(delivered.idempotencyKey);
        if (delivered.id === entry.id && attempts === 1) {
          throw new Error('connection lost before delivery');
        }
        if (delivered.id === entry.id) effects += 1;
        return { outcome: 'delivered' };
      },
    },
    now: () => new Date(clockMs),
  });
  await worker.runOnce();
  // runOnce attempts both entries; the other delivered, ours unconfirmed.
  assert.equal(ctx.store.read().outbox[entry.id].status, 'unconfirmed');
  const stored = ctx.store.read().outbox[entry.id];
  const owner = { id: 'owner-1', role: 'owner', accountId: ctx.principal.accountId };
  const proof = proofFor(stored);
  const capability = await authority.issueCapability({
    actor: owner, entry: stored, outcome: 'pending', proof,
  });

  const tampered = capability.slice(0, -2) + (capability.endsWith('aa') ? 'bb' : 'aa');
  await assert.rejects(
    () => worker.reconcile(entry.id, { outcome: 'pending', capability: tampered }),
    (e) => e.code === 'RECONCILIATION_CAPABILITY_INVALID',
  );
  // Wrong-entry capability (issued for the other entry, now delivered
  // so issue against a snapshot marked unconfirmed).
  const wrongEntryCapability = await authority.issueCapability({
    actor: owner,
    entry: { ...otherEntry, status: 'unconfirmed', lastAttemptAt: NOW.toISOString() },
    outcome: 'pending',
    proof: proofFor(otherEntry),
  });
  await assert.rejects(
    () => worker.reconcile(entry.id, { outcome: 'pending', capability: wrongEntryCapability }),
    (e) => e.code === 'RECONCILIATION_CAPABILITY_WRONG_ENTRY',
  );
  // Outcome mismatch.
  await assert.rejects(
    () => worker.reconcile(entry.id, { outcome: 'delivered', capability }),
    (e) => e.code === 'RECONCILIATION_CAPABILITY_OUTCOME_MISMATCH',
  );
  // Supplied actor/proof must match the claims.
  await assert.rejects(
    () =>
      worker.reconcile(entry.id, {
        outcome: 'pending',
        capability,
        actor: { id: 'someone-else', role: 'owner', accountId: ctx.principal.accountId },
      }),
    (e) => e.code === 'RECONCILIATION_ACTOR_MISMATCH',
  );
  await assert.rejects(
    () =>
      worker.reconcile(entry.id, {
        outcome: 'pending',
        capability,
        proof: proofFor(stored, { reference: 'different-reference' }),
      }),
    (e) => e.code === 'RECONCILIATION_PROOF_MISMATCH',
  );
  // Expired capability.
  clockMs += 11 * 60_000;
  await assert.rejects(
    () => worker.reconcile(entry.id, { outcome: 'pending', capability }),
    (e) => e.code === 'RECONCILIATION_CAPABILITY_EXPIRED',
  );
  clockMs = NOW.getTime();
  assert.equal(ctx.store.read().outbox[entry.id].status, 'unconfirmed', 'still unchanged');
  assert.equal(effects, 0);

  // Valid capability: requeue, retry with same key, exactly one
  // effect on a non-deduping transport (original truly absent).
  const reconciled = await worker.reconcile(entry.id, {
    outcome: 'pending', actor: owner, proof, capability,
  });
  assert.equal(reconciled.status, 'pending');
  assert.equal(reconciled.reconciliation.actorId, 'owner-1');
  assert.equal(reconciled.reconciliation.proof.assertedOutcome, 'not-delivered');
  assert.equal(reconciled.reconciliation.proofVerifiedBy, 'provider-verifier');
  await worker.runOnce();
  assert.equal(ctx.store.read().outbox[entry.id].status, 'delivered');
  assert.equal(effects, 1, 'exactly one delivery effect');
  const entryKeys = seenKeys.filter((k) => k === stored.dedupeKey);
  assert.equal(entryKeys.length, 2);
  assert.equal(entryKeys[0], entryKeys[1], 'same idempotency key on retry');
});

test('R6-018: provider-verified proof refuses requeue when original actually landed (late delivery)', async () => {
  const ctx = await setup();
  const entry = await unconfirmedEntry(ctx);
  // Provider-side record of landed idempotency keys.
  const providerDeliveredKeys = new Set();
  let deliveries = 0;
  const authority = new ReconciliationAuthority({
    secret: RECON_SECRET,
    // The verifier checks the provider's own records by key: it can
    // only confirm definite non-delivery when the key never landed.
    providerVerifier: async ({ entry: e, outcome }) =>
      outcome === 'pending' && !providerDeliveredKeys.has(e.idempotencyKey),
    now: () => NOW,
  });
  const worker = new OutboxWorker({
    store: ctx.store,
    reconciliationAuthority: authority,
    transport: {
      async deliver(delivered) {
        deliveries += 1;
        // It lands provider-side, then the connection dies.
        providerDeliveredKeys.add(delivered.idempotencyKey);
        throw new Error('connection lost after delivery');
      },
    },
    now: () => NOW,
  });
  assert.equal((await worker.runOnce())[0].outcome, 'unconfirmed');
  const stored = ctx.store.read().outbox[entry.id];
  await assert.rejects(
    () =>
      authority.issueCapability({
        actor: { id: 'owner-1', role: 'owner', accountId: ctx.principal.accountId },
        entry: stored,
        outcome: 'pending',
        proof: proofFor(stored),
      }),
    (e) => e.code === 'RECONCILIATION_PROOF_UNVERIFIED',
    'provider records show it landed, so no requeue capability',
  );
  assert.equal(ctx.store.read().outbox[entry.id].status, 'unconfirmed');
  assert.equal((await worker.runOnce()).length, 0);
  assert.equal(deliveries, 1, 'no second delivery attempt, no duplicate effect');
  assert.equal(providerDeliveredKeys.size, 1);
});
