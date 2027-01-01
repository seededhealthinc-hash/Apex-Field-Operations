import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createQuote } from '../src/quote.js';
import { createDecisionState, applyDecision } from '../src/decisions.js';

const completeQuote = createQuote({
  id: 'q1',
  lines: [{ description: 'Call-out', ratePence: 6000 }],
});
const incompleteQuote = createQuote({
  id: 'q1',
  lines: [{ description: 'Materials', ratePence: null }],
});

test('approve applies once and sends exactly one customer message', () => {
  const state = createDecisionState({ quoteId: 'q1' });
  const first = applyDecision(state, { decisionId: 'd1', type: 'approve', quote: completeQuote, reviewedVersion: completeQuote.version, reviewedVersion: completeQuote.version });
  assert.equal(first.applied, true);
  assert.equal(first.state.status, 'Approved');
  assert.equal(first.effects.length, 1);
  assert.equal(first.effects[0].type, 'customer-send');
  assert.equal(first.state.customerSends.length, 1);
  // Input state untouched.
  assert.equal(state.status, 'Pending Review');
  assert.equal(state.customerSends.length, 0);
});

test('replaying the same decisionId is a duplicate: no second send', () => {
  let { state } = applyDecision(createDecisionState({ quoteId: 'q1' }), {
    decisionId: 'd1', type: 'approve', quote: completeQuote, reviewedVersion: completeQuote.version,
  });
  const replay = applyDecision(state, { decisionId: 'd1', type: 'approve', quote: completeQuote, reviewedVersion: completeQuote.version, reviewedVersion: completeQuote.version });
  assert.equal(replay.applied, false);
  assert.equal(replay.duplicate, true);
  assert.deepEqual(replay.effects, []);
  assert.equal(replay.state.customerSends.length, 1);
});

test('same outcome under a fresh decisionId still sends nothing twice', () => {
  for (const decision of [
    { type: 'approve', quote: completeQuote, reviewedVersion: completeQuote.version, reviewedVersion: completeQuote.version },
    { type: 'reject' },
    { type: 'change', note: 'Cheaper materials please' },
  ]) {
    const first = applyDecision(createDecisionState({ quoteId: 'q1' }), {
      decisionId: 'd1', ...decision,
    });
    const repeat = applyDecision(first.state, { decisionId: 'd2', ...decision });
    assert.equal(first.applied, true, decision.type);
    assert.equal(repeat.applied, false, decision.type);
    assert.equal(repeat.duplicate, true, decision.type);
    assert.deepEqual(repeat.effects, [], decision.type);
    // Only approve ever sends; change/reject send nothing, first or repeat.
    assert.equal(
      repeat.state.customerSends.length,
      decision.type === 'approve' ? 1 : 0,
      decision.type,
    );
  }
});

test('reject is terminal: later approve/change are blocked, no send', () => {
  const rejected = applyDecision(createDecisionState({ quoteId: 'q1' }), {
    decisionId: 'd1', type: 'reject',
  });
  assert.equal(rejected.state.status, 'Rejected');
  for (const decision of [
    { decisionId: 'd2', type: 'approve', quote: completeQuote, reviewedVersion: completeQuote.version, reviewedVersion: completeQuote.version },
    { decisionId: 'd3', type: 'change', note: 'Actually...' },
  ]) {
    const attempt = applyDecision(rejected.state, decision);
    assert.equal(attempt.blocked, true);
    assert.deepEqual(attempt.effects, []);
    assert.equal(attempt.state.status, 'Rejected');
    assert.equal(attempt.state.customerSends.length, 0);
  }
});

test('approve is terminal: later reject/change are blocked, no send', () => {
  const approved = applyDecision(createDecisionState({ quoteId: 'q1' }), {
    decisionId: 'd1', type: 'approve', quote: completeQuote, reviewedVersion: completeQuote.version,
  });
  for (const decision of [
    { decisionId: 'd2', type: 'reject' },
    { decisionId: 'd3', type: 'change', note: 'Change it' },
  ]) {
    const attempt = applyDecision(approved.state, decision);
    assert.equal(attempt.blocked, true);
    assert.deepEqual(attempt.effects, []);
    assert.equal(attempt.state.customerSends.length, 1);
  }
});

test('change is not terminal: approve after change works, only approve sends', () => {
  const changed = applyDecision(createDecisionState({ quoteId: 'q1' }), {
    decisionId: 'd1', type: 'change', note: 'Use cheaper materials',
  });
  assert.equal(changed.state.status, 'Change Requested');
  const approved = applyDecision(changed.state, {
    decisionId: 'd2', type: 'approve', quote: completeQuote, reviewedVersion: completeQuote.version,
  });
  assert.equal(approved.applied, true);
  assert.equal(approved.state.status, 'Approved');
  assert.deepEqual(changed.effects, []);
  assert.equal(changed.state.customerSends.length, 0);
  assert.equal(approved.state.customerSends.length, 1);
  assert.deepEqual(
    approved.state.customerSends.map((s) => s.template),
    ['quote-approved'],
  );
});

test('approving an incomplete price is blocked, sends nothing, key not consumed', () => {
  const state = createDecisionState({ quoteId: 'q1' });
  const blocked = applyDecision(state, {
    decisionId: 'd1', type: 'approve', quote: incompleteQuote, reviewedVersion: incompleteQuote.version,
  });
  assert.equal(blocked.blocked, true);
  assert.deepEqual(blocked.effects, []);
  assert.equal(blocked.state.status, 'Pending Review');
  assert.ok(blocked.issues.some((i) => i.code === 'BLANK_RATE'));
  assert.match(blocked.reason, /Line 1 "Materials"/);

  // Same decisionId succeeds once the price is complete.
  const retry = applyDecision(blocked.state, {
    decisionId: 'd1', type: 'approve', quote: completeQuote, reviewedVersion: completeQuote.version,
  });
  assert.equal(retry.applied, true);
  assert.equal(retry.state.customerSends.length, 1);
});

test('missing decisionId, unknown type, missing quote/note are blocked', () => {
  const state = createDecisionState({ quoteId: 'q1' });
  const attempts = [
    { type: 'approve', quote: completeQuote, reviewedVersion: completeQuote.version, reviewedVersion: completeQuote.version },
    { decisionId: 'd1', type: 'maybe' },
    { decisionId: 'd1', type: 'approve' },
    { decisionId: 'd1', type: 'change' },
    { decisionId: 'd1', type: 'change', note: '   ' },
  ];
  for (const decision of attempts) {
    const attempt = applyDecision(state, decision);
    assert.equal(attempt.blocked, true, JSON.stringify(decision));
    assert.deepEqual(attempt.effects, []);
    assert.equal(attempt.state.customerSends.length, 0);
    assert.ok(attempt.reason);
  }
});
