import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createQuote, reviseQuote } from '../src/quote.js';
import {
  applyDecision,
  createDecisionState,
  recordQuoteReview,
} from '../src/decisions.js';
import { createHold, transitionHold } from '../src/holds.js';

// Matrix PR3 round 3, core half:
//  APEX-016 approval requires the exact reviewedVersion on EVERY
//  approve; a recorded review refreshed by another tab/session never
//  substitutes for the version carried from the visible review.
//  APEX-019/020 a slot at/before `now` can never confirm.

const linesV1 = [{ description: 'Labour', quantity: 1, ratePence: 5000 }];
const linesV2 = [{ description: 'Labour', quantity: 1, ratePence: 7500 }];

test('R3-016: two tabs — refresh by one does not authorise the older view', () => {
  const quoteV1 = createQuote({ id: 'q1', lines: linesV1 });
  // Tab A is looking at version 1 (£50).
  const tabAState = createDecisionState({ quoteId: 'q1', reviewedQuoteVersion: 1 });
  // The quote is revised to version 2 (£75) and tab B refreshes, so the
  // recorded review now says version 2.
  const quoteV2 = reviseQuote(quoteV1, linesV2);
  const refreshedState = recordQuoteReview(tabAState, 2);
  assert.equal(refreshedState.reviewedQuoteVersion, 2);

  // Tab A approves with the version omitted: blocked, even though the
  // recorded review is current. Nothing sent, key not consumed.
  const omitted = applyDecision(refreshedState, {
    decisionId: 'd-tab-a',
    type: 'approve',
    quote: quoteV2,
  });
  assert.equal(omitted.blocked, true);
  assert.equal(omitted.code, 'STALE_QUOTE_VERSION');
  assert.equal(omitted.state.status, 'Pending Review');
  assert.deepEqual(omitted.effects, []);
  assert.equal(omitted.state.customerSends.length, 0);
  assert.deepEqual(omitted.state.processedDecisionIds, []);

  // Tab A approves carrying its old visible version 1: also blocked.
  const stale = applyDecision(refreshedState, {
    decisionId: 'd-tab-a',
    type: 'approve',
    quote: quoteV2,
    reviewedVersion: 1,
  });
  assert.equal(stale.blocked, true);
  assert.equal(stale.code, 'STALE_QUOTE_VERSION');
  assert.deepEqual(stale.effects, []);

  // Intentional fresh review: carrying the current version approves,
  // reusing the same (unconsumed) key, exactly one send.
  const approved = applyDecision(refreshedState, {
    decisionId: 'd-tab-a',
    type: 'approve',
    quote: quoteV2,
    reviewedVersion: 2,
  });
  assert.equal(approved.applied, true);
  assert.equal(approved.state.status, 'Approved');
  assert.equal(approved.effects.length, 1);
  assert.equal(approved.effects[0].template, 'quote-approved');
  assert.equal(approved.effects[0].quoteVersion, 2);
});

test('R3-016: omitted/missing/wrong-type reviewedVersion always blocks', () => {
  const quote = createQuote({ id: 'q1', lines: linesV1 });
  const state = createDecisionState({ quoteId: 'q1', reviewedQuoteVersion: 1 });
  const badVersions = [undefined, null, '1', 1.5, 0, -1, Number.NaN, {}, [], true];
  for (const reviewedVersion of badVersions) {
    const attempt = applyDecision(state, {
      decisionId: 'd-bad',
      type: 'approve',
      quote,
      reviewedVersion,
    });
    assert.equal(attempt.blocked, true, String(reviewedVersion));
    assert.equal(attempt.code, 'STALE_QUOTE_VERSION', String(reviewedVersion));
    assert.equal(attempt.state.status, 'Pending Review');
    assert.deepEqual(attempt.effects, [], 'no customer send');
    assert.deepEqual(attempt.state.processedDecisionIds, [], 'key not consumed');
  }
  // The same key with the exact version then approves.
  const approved = applyDecision(state, {
    decisionId: 'd-bad',
    type: 'approve',
    quote,
    reviewedVersion: 1,
  });
  assert.equal(approved.applied, true);
  assert.equal(approved.state.customerSends.length, 1);
});

test('R3-016: any consequential revision stales the pre-edit version', () => {
  const quote = createQuote({ id: 'q1', lines: linesV1 });
  const state = createDecisionState({ quoteId: 'q1', reviewedQuoteVersion: 1 });
  // Customer-facing wording change only (same money) still bumps.
  const reworded = reviseQuote(quote, [
    { description: 'Labour and materials', quantity: 1, ratePence: 5000 },
  ]);
  assert.equal(reworded.version, 2);
  const attempt = applyDecision(state, {
    decisionId: 'd1',
    type: 'approve',
    quote: reworded,
    reviewedVersion: 1,
  });
  assert.equal(attempt.blocked, true);
  assert.equal(attempt.code, 'STALE_QUOTE_VERSION');
  assert.deepEqual(attempt.effects, []);
});

test('R3-016: idempotent replay returns original outcome, no duplicate send', () => {
  const quote = createQuote({ id: 'q1', lines: linesV1 });
  const state = createDecisionState({ quoteId: 'q1', reviewedQuoteVersion: 1 });
  const first = applyDecision(state, {
    decisionId: 'd1',
    type: 'approve',
    quote,
    reviewedVersion: 1,
  });
  assert.equal(first.applied, true);

  // Replay of the applied approval — even with the version omitted or
  // wrong-typed on the retry — reconciles as the original duplicate.
  for (const reviewedVersion of [undefined, null, '1', 99]) {
    const replay = applyDecision(first.state, {
      decisionId: 'd1',
      type: 'approve',
      quote,
      reviewedVersion,
    });
    assert.equal(replay.duplicate, true, String(reviewedVersion));
    assert.equal(replay.applied, false);
    assert.deepEqual(replay.effects, []);
    assert.equal(replay.state.customerSends.length, 1, 'exactly one send');
  }

  // Approve-only send contract preserved: change/reject need no
  // reviewedVersion and still send nothing.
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

test('R3-019/020: past or exactly-now slot cannot confirm; future can', () => {
  const slot = { startsAt: '2027-01-06T09:00:00Z', endsAt: '2027-01-06T10:00:00Z' };
  const hold = createHold({ id: 'h1', quoteId: 'q1', slot });

  for (const now of ['2027-01-06T09:00:00Z', '2027-01-06T09:30:00Z', new Date('2027-01-07T00:00:00Z')]) {
    const attempt = transitionHold(hold, { action: 'confirm', now });
    assert.equal(attempt.blocked, true, String(now));
    assert.equal(attempt.code, 'HOLD_SLOT_IN_PAST');
    assert.equal(attempt.hold.status, 'Held');
    assert.deepEqual(attempt.effects, [], 'no customer send');
  }

  // Offering a past alternative is blocked the same way.
  const offered = transitionHold(hold, {
    action: 'alternative',
    alternativeSlot: { startsAt: '2027-01-05T09:00:00Z', endsAt: '2027-01-05T10:00:00Z' },
    now: '2027-01-05T12:00:00Z',
  });
  assert.equal(offered.blocked, true);
  assert.equal(offered.code, 'HOLD_SLOT_IN_PAST');
  assert.deepEqual(offered.effects, []);

  // An alternative offered while future cannot confirm once it passes.
  const offeredFuture = transitionHold(hold, {
    action: 'alternative',
    alternativeSlot: { startsAt: '2027-01-07T09:00:00Z', endsAt: '2027-01-07T10:00:00Z' },
    now: '2027-01-05T12:00:00Z',
  });
  assert.equal(offeredFuture.applied, true);
  const lateConfirm = transitionHold(offeredFuture.hold, {
    action: 'confirm',
    now: '2027-01-07T09:00:00Z',
  });
  assert.equal(lateConfirm.blocked, true);
  assert.equal(lateConfirm.code, 'HOLD_SLOT_IN_PAST');
  assert.deepEqual(lateConfirm.effects, []);

  const confirmed = transitionHold(hold, {
    action: 'confirm',
    now: '2027-01-06T08:59:59Z',
  });
  assert.equal(confirmed.applied, true);
  assert.equal(confirmed.hold.status, 'Confirmed');
  assert.equal(confirmed.effects.length, 1);

  // Replay of an applied confirmation stays a duplicate even after
  // the slot has passed (original outcome, no second send).
  const replay = transitionHold(confirmed.hold, {
    action: 'confirm',
    now: '2027-01-07T00:00:00Z',
  });
  assert.equal(replay.duplicate, true);
  assert.deepEqual(replay.effects, []);
});
