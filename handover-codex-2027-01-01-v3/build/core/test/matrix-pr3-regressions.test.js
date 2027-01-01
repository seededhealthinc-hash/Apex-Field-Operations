import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createQuote, inspectQuoteLines } from '../src/quote.js';
import { createDecisionState, applyDecision } from '../src/decisions.js';

// Matrix PR3 (GPT) FAILED findings, core half:
//  1. quote.js float rounding shaved half-pennies (1.15 x 50p -> 57p).
//  2. decisions.js sent the customer a message on change/reject.

test('PR3-1: 1.15 x 50p is exactly 57.5p and rounds half-up to 58p', () => {
  // The float product is 57.49999999999999, so Math.round gave 57.
  assert.equal(Math.round(1.15 * 50), 57, 'float trap this regression guards');
  const quote = createQuote({
    id: 'q1',
    lines: [{ description: 'Labour', quantity: 1.15, ratePence: 50 }],
  });
  assert.equal(quote.isPriceComplete, true);
  assert.equal(quote.lines[0].lineTotalPence, 58);
  assert.equal(quote.totalPence, 58);
});

test('PR3-1: half-penny lines round half-up in integer arithmetic', () => {
  // [quantity, ratePence, expected lineTotalPence] — every row is an
  // exact .5p (or a known float trap) computed by hand.
  const cases = [
    [1.15, 50, 58], // 57.5
    [0.29, 50, 15], // 14.5 (float: 14.499999999999998)
    [0.01, 50, 1], // 0.5 -> 1, never rounds a priced line to £0
    [0.01, 150, 2], // 1.5
    [0.03, 50, 2], // 1.5
    [1.05, 10, 11], // 10.5
    [2.15, 10, 22], // 21.5
    [1.15, 10, 12], // 11.5
    [0.35, 10, 4], // 3.5
    [4.35, 100, 435], // exact pounds-and-pence float trap
    [3.33, 30, 100], // 99.9
    [2.5, 333, 833], // 832.5
    [0.07, 700, 49], // exact
    [1.15, 0, 0], // explicit £0 stays £0
  ];
  for (const [quantity, ratePence, expected] of cases) {
    const inspected = inspectQuoteLines([
      { description: 'Line', quantity, ratePence },
    ]);
    assert.equal(inspected.isPriceComplete, true, `${quantity} x ${ratePence}p`);
    assert.equal(
      inspected.lines[0].lineTotalPence,
      expected,
      `${quantity} x ${ratePence}p`,
    );
    assert.equal(inspected.totalPence, expected, `${quantity} x ${ratePence}p`);
  }
});

test('PR3-1: just under half a penny still rounds down / to blocked £0', () => {
  // 0.01 x 49p = 0.49p -> 0: a priced line rounding to £0 is blocked,
  // not silently completed at £0.
  const blocked = inspectQuoteLines([
    { description: 'Screw', quantity: 0.01, ratePence: 49 },
  ]);
  assert.equal(blocked.isPriceComplete, false);
  assert.equal(blocked.totalPence, null);
  assert.ok(blocked.issues.some((i) => i.code === 'LINE_TOTAL_ROUNDS_TO_ZERO'));

  // 1.14 x 50p = 57.0 exactly; 1.13 x 50p = 56.5 -> 57.
  assert.equal(
    inspectQuoteLines([{ description: 'L', quantity: 1.14, ratePence: 50 }])
      .totalPence,
    57,
  );
  assert.equal(
    inspectQuoteLines([{ description: 'L', quantity: 1.13, ratePence: 50 }])
      .totalPence,
    57,
  );
});

test('PR3-1: quote total is the sum of integer-rounded lines', () => {
  const quote = createQuote({
    id: 'q1',
    lines: [
      { description: 'A', quantity: 1.15, ratePence: 50 }, // 58
      { description: 'B', quantity: 0.29, ratePence: 50 }, // 15
      { description: 'C', quantity: 2, ratePence: 4500 }, // 9000
    ],
  });
  assert.deepEqual(
    quote.lines.map((l) => l.lineTotalPence),
    [58, 15, 9000],
  );
  assert.equal(quote.totalPence, 9073);
});

const completeQuote = createQuote({
  id: 'q1',
  lines: [{ description: 'Call-out', ratePence: 6000 }],
});

for (const decision of [
  { type: 'change', note: 'Use cheaper materials' },
  { type: 'reject' },
]) {
  test(`PR3-2: ${decision.type} sends the customer nothing, first or replay`, () => {
    const first = applyDecision(createDecisionState({ quoteId: 'q1' }), {
      decisionId: 'd1',
      ...decision,
    });
    assert.equal(first.applied, true);
    assert.deepEqual(first.effects, [], 'no customer-send effect');
    assert.equal(first.state.customerSends.length, 0);
    assert.equal(first.state.history.length, 1, 'decision still recorded');
    assert.deepEqual(first.state.processedDecisionIds, ['d1']);

    // Exact replay: duplicate, still no send.
    const replay = applyDecision(first.state, { decisionId: 'd1', ...decision });
    assert.equal(replay.applied, false);
    assert.equal(replay.duplicate, true);
    assert.deepEqual(replay.effects, []);
    assert.equal(replay.state.customerSends.length, 0);
    assert.equal(replay.state.history.length, 1);

    // Same outcome under a fresh key (double-tap): still no send.
    const repeat = applyDecision(first.state, { decisionId: 'd2', ...decision });
    assert.equal(repeat.applied, false);
    assert.equal(repeat.duplicate, true);
    assert.deepEqual(repeat.effects, []);
    assert.equal(repeat.state.customerSends.length, 0);
  });
}

test('PR3-2: change then approve sends exactly once (the approve)', () => {
  const changed = applyDecision(createDecisionState({ quoteId: 'q1' }), {
    decisionId: 'd1',
    type: 'change',
    note: 'Use cheaper materials',
  });
  assert.deepEqual(changed.effects, []);
  const approved = applyDecision(changed.state, {
    decisionId: 'd2',
    type: 'approve',
    quote: completeQuote, reviewedVersion: completeQuote.version,
  });
  assert.equal(approved.applied, true);
  assert.equal(approved.effects.length, 1);
  assert.equal(approved.effects[0].template, 'quote-approved');
  assert.deepEqual(
    approved.state.customerSends.map((s) => s.template),
    ['quote-approved'],
  );
  // Replaying the earlier change after approval still sends nothing.
  const replayChange = applyDecision(approved.state, {
    decisionId: 'd1',
    type: 'change',
    note: 'Use cheaper materials',
  });
  assert.equal(replayChange.duplicate, true);
  assert.deepEqual(replayChange.effects, []);
  assert.equal(replayChange.state.customerSends.length, 1);
});

test('PR3-2: reject after change sends nothing and stays terminal', () => {
  const changed = applyDecision(createDecisionState({ quoteId: 'q1' }), {
    decisionId: 'd1',
    type: 'change',
    note: 'Cheaper please',
  });
  const rejected = applyDecision(changed.state, {
    decisionId: 'd2',
    type: 'reject',
  });
  assert.equal(rejected.applied, true);
  assert.equal(rejected.state.status, 'Rejected');
  assert.deepEqual(rejected.effects, []);
  assert.equal(rejected.state.customerSends.length, 0);
  const replay = applyDecision(rejected.state, { decisionId: 'd2', type: 'reject' });
  assert.equal(replay.duplicate, true);
  assert.deepEqual(replay.effects, []);
  assert.equal(replay.state.customerSends.length, 0);
});
