import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createQuote, reviseQuote } from '../src/quote.js';
import {
  applyDecision,
  createDecisionState,
  recordQuoteReview,
} from '../src/decisions.js';
import { parseStrictIsoInstant, slotsOverlap } from '../src/holds.js';

// Matrix PR3 round 2, core half:
//  APEX-016 decision integrity: approval binds to the reviewed version.
//  APEX-019/020 slot overlap by instant (service enforces capacity).

const linesV1 = [{ description: 'Labour', quantity: 1, ratePence: 5000 }];
const linesV2 = [{ description: 'Labour', quantity: 1, ratePence: 7500 }];

test('R2-016: amount-changing revision bumps quote version, identical re-save does not', () => {
  const quote = createQuote({ id: 'q1', lines: linesV1 });
  assert.equal(quote.version, 1);
  assert.equal(quote.totalPence, 5000);

  const revised = reviseQuote(quote, linesV2);
  assert.equal(revised.version, 2);
  assert.equal(revised.totalPence, 7500);
  assert.equal(revised.status, 'Pending Review');

  const resaved = reviseQuote(revised, linesV2);
  assert.equal(resaved.version, 2, 'no change, no bump');

  const described = reviseQuote(revised, [
    { description: 'Labour (reworded)', quantity: 1, ratePence: 7500 },
  ]);
  assert.equal(described.version, 3, 'any line change stales a review');
});

test('R2-016: stale carried reviewedVersion cannot approve a revised amount', () => {
  const quote = createQuote({ id: 'q1', lines: linesV1 });
  const revised = reviseQuote(quote, linesV2);
  const state = createDecisionState({ quoteId: 'q1', reviewedQuoteVersion: 1 });

  const stale = applyDecision(state, {
    decisionId: 'd1',
    type: 'approve',
    quote: revised,
    reviewedVersion: 1, // reviewed £50, quote is now £75
  });
  assert.equal(stale.applied, false);
  assert.equal(stale.blocked, true);
  assert.equal(stale.code, 'STALE_QUOTE_VERSION');
  assert.equal(stale.state.status, 'Pending Review');
  assert.deepEqual(stale.effects, [], 'no customer send');
  assert.equal(stale.state.customerSends.length, 0);
  assert.deepEqual(stale.state.processedDecisionIds, [], 'key not consumed');

  // Deliberate fresh review of version 2, then approve (same key works).
  const freshState = recordQuoteReview(state, 2);
  const approved = applyDecision(freshState, {
    decisionId: 'd1',
    type: 'approve',
    quote: revised,
    reviewedVersion: 2,
  });
  assert.equal(approved.applied, true);
  assert.equal(approved.effects.length, 1);
  assert.equal(approved.effects[0].template, 'quote-approved');
  assert.equal(approved.effects[0].quoteVersion, 2);
});

test('R2-016: recorded review of an older version blocks approval without a fresh version', () => {
  const revised = reviseQuote(createQuote({ id: 'q1', lines: linesV1 }), linesV2);
  const state = createDecisionState({ quoteId: 'q1', reviewedQuoteVersion: 1 });
  const stale = applyDecision(state, {
    decisionId: 'd1',
    type: 'approve',
    quote: revised,
  });
  assert.equal(stale.blocked, true);
  assert.equal(stale.code, 'STALE_QUOTE_VERSION');
  assert.deepEqual(stale.effects, []);

  // Carrying the current version is the fresh-review proof.
  const approved = applyDecision(state, {
    decisionId: 'd1',
    type: 'approve',
    quote: revised,
    reviewedVersion: 2,
  });
  assert.equal(approved.applied, true);
});

test('R2-016: idempotent replay returns original outcome, no duplicate send', () => {
  const quote = createQuote({ id: 'q1', lines: linesV1 });
  const state = createDecisionState({ quoteId: 'q1', reviewedQuoteVersion: 1 });
  const first = applyDecision(state, {
    decisionId: 'd1',
    type: 'approve',
    quote,
    reviewedVersion: 1,
  });
  assert.equal(first.applied, true);
  assert.equal(first.state.customerSends.length, 1);

  // Replay even with a now-stale carried version reconciles as duplicate.
  const replay = applyDecision(first.state, {
    decisionId: 'd1',
    type: 'approve',
    quote,
    reviewedVersion: 99,
  });
  assert.equal(replay.duplicate, true);
  assert.equal(replay.applied, false);
  assert.deepEqual(replay.effects, []);
  assert.equal(replay.state.customerSends.length, 1);

  // Change/reject still send nothing (approve-only contract preserved).
  for (const decision of [
    { type: 'change', note: 'Cheaper please' },
    { type: 'reject' },
  ]) {
    const result = applyDecision(createDecisionState({ quoteId: 'q1' }), {
      decisionId: 'dx',
      ...decision,
    });
    assert.equal(result.applied, true, decision.type);
    assert.deepEqual(result.effects, []);
    assert.equal(result.state.customerSends.length, 0);
  }
});

test('R2-019/020: slots overlap by instant; touching slots do not', () => {
  const a = { startsAt: '2027-01-06T09:00:00Z', endsAt: '2027-01-06T10:00:00Z' };
  assert.equal(slotsOverlap(a, { startsAt: '2027-01-06T09:30:00Z', endsAt: '2027-01-06T10:30:00Z' }), true);
  assert.equal(slotsOverlap(a, { startsAt: '2027-01-06T10:00:00Z', endsAt: '2027-01-06T11:00:00Z' }), false);
  assert.equal(slotsOverlap(a, { startsAt: '2027-01-06T08:00:00Z', endsAt: '2027-01-06T09:00:00Z' }), false);
  // Same instant in another offset still overlaps.
  assert.equal(slotsOverlap(a, { startsAt: '2027-01-06T10:00:00+01:00', endsAt: '2027-01-06T11:00:00+01:00' }), true);
  assert.equal(slotsOverlap(a, { startsAt: 'not-a-date', endsAt: '2027-01-06T11:00:00Z' }), false);
  assert.equal(parseStrictIsoInstant('2027-02-30T09:00:00Z'), null);
  assert.notEqual(parseStrictIsoInstant('2028-02-29T09:00:00Z'), null);
});
