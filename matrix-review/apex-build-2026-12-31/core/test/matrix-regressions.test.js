import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  QuoteStatus,
  createQuote,
  inspectQuoteLines,
  approveQuote,
  autoConfirmQuote,
  evaluateAutoConfirm,
  QuoteApprovalBlockedError,
} from '../src/quote.js';
import { createDecisionState, applyDecision } from '../src/decisions.js';
import { createHold, transitionHold } from '../src/holds.js';
import { assertApexDoesNotHoldCustomerMoney, PaymentRouteError } from '../src/pricing.js';

// Regression tests for Matrix defects D1–D5 (31 Dec 2026 report).
// Each test reproduces the exact adversarial probe Matrix ran.

const completeLines = [{ description: 'Call-out', ratePence: 6000 }];
const rateCardLines = [
  { description: 'Boiler service', ratePence: 9000, rateType: 'fixed', source: 'rate-card', rateCardId: 'rc-1' },
];
const allGates = {
  autoConfirmEnabled: true,
  withinServiceArea: true,
  scheduleAvailable: true,
  capacityAvailable: true,
  customerContactPresent: true,
};

// ---- D1: quote.id must match state.quoteId ----

test('D1: approving with a different complete quote is blocked, no send, key not consumed', () => {
  const state = createDecisionState({ quoteId: 'Q-A' });
  const otherComplete = createQuote({ id: 'Q-B', lines: completeLines });
  const attempt = applyDecision(state, {
    decisionId: 'd1', type: 'approve', quote: otherComplete,
  });
  assert.equal(attempt.applied, false);
  assert.equal(attempt.blocked, true);
  assert.deepEqual(attempt.effects, []);
  assert.equal(attempt.state.status, 'Pending Review');
  assert.equal(attempt.state.customerSends.length, 0);
  assert.ok(attempt.issues.some((i) => i.code === 'QUOTE_ID_MISMATCH'));

  // Same decisionId still works with the matching quote.
  const matching = createQuote({ id: 'Q-A', lines: completeLines });
  const retry = applyDecision(attempt.state, {
    decisionId: 'd1', type: 'approve', quote: matching, reviewedVersion: matching.version,
  });
  assert.equal(retry.applied, true);
  assert.equal(retry.effects.length, 1);
});

test('D1: mismatched quote is blocked for change/reject too when supplied', () => {
  const state = createDecisionState({ quoteId: 'Q-A' });
  const other = createQuote({ id: 'Q-B', lines: completeLines });
  for (const decision of [
    { decisionId: 'd1', type: 'reject', quote: other },
    { decisionId: 'd2', type: 'change', note: 'cheaper', quote: other },
    { decisionId: 'd3', type: 'approve', quote: { lines: completeLines } }, // no id
  ]) {
    const attempt = applyDecision(state, decision);
    assert.equal(attempt.blocked, true, decision.type);
    assert.deepEqual(attempt.effects, []);
    assert.equal(attempt.state.customerSends.length, 0);
  }
});

// ---- D2: status transitions enforced in approveQuote/autoConfirmQuote ----

test('D2: approveQuote cannot resurrect Rejected/Approved/Auto-confirmed/unknown quotes', () => {
  const base = createQuote({ id: 'q1', lines: completeLines });
  for (const status of ['Rejected', 'Approved', 'Auto-confirmed', 'Sent', undefined, 'whatever']) {
    assert.throws(
      () => approveQuote({ ...base, status }),
      (err) =>
        err instanceof QuoteApprovalBlockedError &&
        err.issues.some((i) => i.code === 'INVALID_STATUS'),
      String(status),
    );
  }
  // Approvable statuses still work.
  assert.equal(approveQuote(base).status, QuoteStatus.APPROVED);
  assert.equal(
    approveQuote({ ...base, status: 'Change Requested' }).status,
    QuoteStatus.APPROVED,
  );
});

test('D2: autoConfirmQuote never resurrects or demotes a decided quote', () => {
  const base = createQuote({ id: 'q1', lines: rateCardLines });
  for (const status of ['Rejected', 'Approved', 'Auto-confirmed', 'Change Requested', undefined]) {
    const { quote, autoConfirmed, reasons } = autoConfirmQuote({ ...base, status }, allGates);
    assert.equal(autoConfirmed, false, String(status));
    assert.equal(quote.status, status, String(status)); // unchanged, not demoted/resurrected
    assert.ok(reasons.length >= 1, String(status));
  }
  // Failing gates on an Approved quote leave it Approved (Matrix probe).
  const approved = { ...base, status: 'Approved' };
  const demoteAttempt = autoConfirmQuote(approved, {});
  assert.equal(demoteAttempt.autoConfirmed, false);
  assert.equal(demoteAttempt.quote.status, 'Approved');
  assert.equal(evaluateAutoConfirm(approved, allGates).eligible, false);
  // Pending Review + all gates still auto-confirms.
  assert.equal(autoConfirmQuote(base, allGates).autoConfirmed, true);
});

// ---- D3: quantity finite/bounded, no £0/Infinity totals, deep freeze ----

test('D3: fractional-tiny and huge quantities cannot make complete £0/Infinity totals', () => {
  const probes = [
    [{ description: 'Labour', quantity: 0.001, ratePence: 1 }],
    [{ description: 'Labour', quantity: 1e308, ratePence: 100000 }],
    [{ description: 'Labour', quantity: Infinity, ratePence: 100 }],
    [{ description: 'Labour', quantity: NaN, ratePence: 100 }],
    [{ description: 'Labour', quantity: 10001, ratePence: 100 }],
    [{ description: 'Labour', quantity: 0.01, ratePence: 1 }], // rounds to £0
    [{ description: 'Labour', quantity: 1, ratePence: 1e308 }],
    [{ description: 'Labour', quantity: 10000, ratePence: 100_000_000 }], // over line max
  ];
  for (const lines of probes) {
    const quote = createQuote({ id: 'q1', lines });
    assert.equal(quote.isPriceComplete, false, JSON.stringify(lines));
    assert.equal(quote.totalPence, null, JSON.stringify(lines));
    assert.throws(() => approveQuote(quote), QuoteApprovalBlockedError);
  }
  // Legitimate fractional quantity (half an hour) still prices exactly.
  const halfHour = createQuote({
    id: 'q1',
    lines: [{ description: 'Labour', quantity: 0.5, ratePence: 4500 }],
  });
  assert.equal(halfHour.isPriceComplete, true);
  assert.equal(halfHour.totalPence, 2250);
  // Explicit £0 remains a real price.
  const free = createQuote({ id: 'q1', lines: [{ description: 'Check', ratePence: 0 }] });
  assert.equal(free.totalPence, 0);
  assert.equal(free.isPriceComplete, true);
});

test('D3: created quote is deep-frozen; lines/issues cannot mutate under stale totals', () => {
  const inputLines = [
    { description: 'Materials', rateType: 'variable', estimateRangePence: [10000, 30000] },
    { description: 'Call-out', ratePence: 6000 },
  ];
  const quote = createQuote({ id: 'q1', lines: inputLines });
  assert.ok(Object.isFrozen(quote));
  assert.ok(Object.isFrozen(quote.lines));
  assert.ok(Object.isFrozen(quote.lines[0]));
  assert.ok(Object.isFrozen(quote.lines[0].estimateRangePence));
  assert.ok(Object.isFrozen(quote.priceIssues));
  assert.ok(Object.isFrozen(quote.priceIssues[0]));
  assert.throws(() => { quote.lines[1].ratePence = 1; }, TypeError);
  assert.throws(() => { quote.lines.push({ description: 'x', ratePence: 1 }); }, TypeError);
  assert.throws(() => { quote.totalPence = 1; }, TypeError);
  // Caller's own input was not frozen as a side effect.
  assert.equal(Object.isFrozen(inputLines), false);
  assert.equal(Object.isFrozen(inputLines[0].estimateRangePence), false);
  // Inspected lines are frozen too.
  const inspected = inspectQuoteLines(completeLines);
  assert.ok(Object.isFrozen(inspected.lines[0]));
});

test('D3: decision state and hold history are deep-frozen', () => {
  const state = createDecisionState({ quoteId: 'q1' });
  assert.throws(() => { state.processedDecisionIds.push('forged'); }, TypeError);
  assert.throws(() => { state.customerSends.push({}); }, TypeError);
  const hold = createHold({
    id: 'h1', quoteId: 'q1',
    slot: { startsAt: '2027-01-05T09:00:00Z', endsAt: '2027-01-05T11:00:00Z' },
  });
  assert.throws(() => { hold.history.push({}); }, TypeError);
  assert.throws(() => { hold.slot.startsAt = '2027-01-06T09:00:00Z'; }, TypeError);
});

// ---- D4: hold alternative duplicate by instant, not string ----

test('D4: same alternative slot in a different ISO format is a duplicate, no second send', () => {
  const hold = createHold({
    id: 'h1', quoteId: 'q1',
    slot: { startsAt: '2027-01-05T09:00:00Z', endsAt: '2027-01-05T11:00:00Z' },
  });
  const offered = transitionHold(hold, {
    action: 'alternative',
    alternativeSlot: { startsAt: '2027-01-06T09:00:00.000Z', endsAt: '2027-01-06T11:00:00.000Z' },
  });
  assert.equal(offered.applied, true);
  // Same instants, different format (incl. offset form).
  for (const alternativeSlot of [
    { startsAt: '2027-01-06T09:00:00Z', endsAt: '2027-01-06T11:00:00Z' },
    { startsAt: '2027-01-06T10:00:00+01:00', endsAt: '2027-01-06T12:00:00+01:00' },
  ]) {
    const repeat = transitionHold(offered.hold, { action: 'alternative', alternativeSlot });
    assert.equal(repeat.applied, false);
    assert.equal(repeat.duplicate, true);
    assert.deepEqual(repeat.effects, []);
  }
  // Offering the held slot itself in another format is also a duplicate.
  const sameAsHeld = transitionHold(hold, {
    action: 'alternative',
    alternativeSlot: { startsAt: '2027-01-05T09:00:00.000Z', endsAt: '2027-01-05T11:00:00.000Z' },
  });
  assert.equal(sameAsHeld.duplicate, true);
  assert.deepEqual(sameAsHeld.effects, []);
});

// ---- D5: money-holder guard ----

test('D5: any Apex variant or unnamed holder is blocked; named non-Apex holder allowed', () => {
  for (const holder of [
    'Apex',
    'apex',
    ' Apex ',
    'Apex Field Operations',
    'APEX Ltd',
    'apex-field-operations',
    'The Apex Company',
    'Seeded Health Ltd',
    null,
    undefined,
    '',
    '   ',
    42,
    {},
  ]) {
    assert.throws(
      () => assertApexDoesNotHoldCustomerMoney(holder),
      PaymentRouteError,
      String(holder),
    );
  }
  assert.equal(assertApexDoesNotHoldCustomerMoney('Levy & Loom'), true);
  assert.equal(assertApexDoesNotHoldCustomerMoney('J. Smith Plumbing'), true);
});
