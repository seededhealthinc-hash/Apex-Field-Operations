import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createQuote } from '../src/quote.js';
import { createDecisionState, applyDecision } from '../src/decisions.js';
import { createHold, transitionHold } from '../src/holds.js';
import {
  assertApexDoesNotHoldCustomerMoney,
  assertPaymentRoute,
  PaymentRouteError,
} from '../src/pricing.js';

// Regression tests for Matrix re-verification defects R1, R2, R3, R5
// (31 Dec 2026). Each test reproduces the adversarial probe Matrix ran,
// plus the neighbouring variants.

const completeQuote = createQuote({
  id: 'Q-A',
  lines: [{ description: 'Call-out', ratePence: 6000 }],
});
const slot = { startsAt: '2027-01-05T09:00:00Z', endsAt: '2027-01-05T11:00:00Z' };
const altSlot = { startsAt: '2027-01-06T13:00:00Z', endsAt: '2027-01-06T15:00:00Z' };

// ---- R1: decision state.status is validated ----

test('R1: Auto-confirmed/Sent/unknown decision states cannot approve, change or reject', () => {
  const base = createDecisionState({ quoteId: 'Q-A' });
  const decisions = [
    { decisionId: 'd1', type: 'approve', quote: completeQuote, reviewedVersion: completeQuote.version, reviewedVersion: completeQuote.version },
    { decisionId: 'd1', type: 'change', note: 'cheaper please' },
    { decisionId: 'd1', type: 'reject' },
  ];
  for (const status of [
    'Auto-confirmed',
    'Sent',
    'approved',
    ' pending review',
    'Pending Review ',
    'garbage',
    '',
    null,
    undefined,
    42,
  ]) {
    const state = { ...base, status };
    for (const decision of decisions) {
      const attempt = applyDecision(state, decision);
      assert.equal(attempt.applied, false, `${String(status)} / ${decision.type}`);
      assert.equal(attempt.blocked, true, `${String(status)} / ${decision.type}`);
      assert.equal(attempt.code, 'INVALID_STATUS', `${String(status)} / ${decision.type}`);
      assert.ok(attempt.issues.some((i) => i.code === 'INVALID_STATUS'));
      assert.deepEqual(attempt.effects, []);
      assert.equal(attempt.state, state); // unchanged, key not consumed
      assert.equal(attempt.state.customerSends.length, 0);
      assert.equal(attempt.state.processedDecisionIds.length, 0);
    }
  }
});

test('R1: blocked Auto-confirmed attempt does not consume the decisionId', () => {
  const base = createDecisionState({ quoteId: 'Q-A' });
  const autoConfirmed = { ...base, status: 'Auto-confirmed' };
  const attempt = applyDecision(autoConfirmed, {
    decisionId: 'd1', type: 'reject',
  });
  assert.equal(attempt.blocked, true);
  // The same key on a genuinely transitionable state still applies.
  const retry = applyDecision(base, { decisionId: 'd1', type: 'reject' });
  assert.equal(retry.applied, true);
  // PR3: reject applies but sends the customer nothing.
  assert.deepEqual(retry.effects, []);
  assert.equal(retry.state.customerSends.length, 0);
});

test('R1: Pending Review and Change Requested still transition; terminal handling unchanged', () => {
  const base = createDecisionState({ quoteId: 'Q-A' });
  const changed = applyDecision(base, {
    decisionId: 'd1', type: 'change', note: 'cheaper please',
  });
  assert.equal(changed.applied, true);
  const approved = applyDecision(changed.state, {
    decisionId: 'd2', type: 'approve', quote: completeQuote, reviewedVersion: completeQuote.version,
  });
  assert.equal(approved.applied, true);
  // Same outcome under a fresh key is still a duplicate, not a send.
  const repeat = applyDecision(approved.state, {
    decisionId: 'd3', type: 'approve', quote: completeQuote, reviewedVersion: completeQuote.version,
  });
  assert.equal(repeat.duplicate, true);
  assert.deepEqual(repeat.effects, []);
  // Conflicting decision after terminal is still blocked.
  const conflict = applyDecision(approved.state, { decisionId: 'd4', type: 'reject' });
  assert.equal(conflict.blocked, true);
  assert.deepEqual(conflict.effects, []);
});

test('R1: malformed decision state returns blocked instead of throwing TypeError', () => {
  const base = createDecisionState({ quoteId: 'Q-A' });
  const malformed = [
    null,
    undefined,
    'state',
    [],
    {},
    { ...base, processedDecisionIds: undefined },
    { ...base, processedDecisionIds: 'd1' },
    { ...base, processedDecisionIds: [42] },
    { ...base, customerSends: undefined },
    { ...base, history: null },
    { ...base, quoteId: undefined },
    { ...base, quoteId: 42 },
    { ...base, quoteId: '' },
  ];
  for (const state of malformed) {
    const attempt = applyDecision(state, {
      decisionId: 'd1', type: 'approve', quote: completeQuote, reviewedVersion: completeQuote.version,
    });
    assert.equal(attempt.applied, false, JSON.stringify(state));
    assert.equal(attempt.blocked, true, JSON.stringify(state));
    assert.equal(attempt.code, 'INVALID_DECISION_STATE', JSON.stringify(state));
    assert.deepEqual(attempt.effects, []);
  }
  // Malformed decision objects are blocked, not thrown, too.
  for (const decision of [null, undefined, 'approve', 42]) {
    const attempt = applyDecision(base, decision);
    assert.equal(attempt.blocked, true, String(decision));
    assert.deepEqual(attempt.effects, []);
  }
});

// ---- R2: hold status enum is validated ----

test('R2: garbage/lowercase hold statuses cannot confirm, cancel or offer an alternative', () => {
  const base = createHold({ id: 'h1', quoteId: 'q1', slot });
  for (const status of [
    'confirmed',
    'cancelled',
    'held',
    'alternative offered',
    'garbage',
    '',
    null,
    undefined,
    42,
  ]) {
    const hold = { ...base, status };
    for (const action of ['confirm', 'cancel', 'alternative']) {
      const attempt = transitionHold(hold, { action, alternativeSlot: altSlot });
      assert.equal(attempt.applied, false, `${String(status)} / ${action}`);
      assert.equal(attempt.blocked, true, `${String(status)} / ${action}`);
      assert.equal(attempt.code, 'INVALID_HOLD_STATUS', `${String(status)} / ${action}`);
      assert.deepEqual(attempt.effects, []);
      assert.equal(attempt.hold, hold);
    }
  }
});

test('R2: malformed holds return blocked instead of throwing', () => {
  const base = createHold({ id: 'h1', quoteId: 'q1', slot });
  const offered = transitionHold(base, { action: 'alternative', alternativeSlot: altSlot }).hold;
  const malformed = [
    null,
    undefined,
    'hold',
    [],
    {},
    { ...base, history: undefined },
    { ...base, id: undefined },
    { ...base, quoteId: 42 },
    { ...base, slot: undefined },
    { ...base, slot: { startsAt: '2027-02-30T09:00:00Z', endsAt: '2027-02-30T11:00:00Z' } },
    { ...offered, alternativeSlot: null },
    { ...base, alternativeSlot: { startsAt: 'soon', endsAt: 'later' } },
  ];
  for (const hold of malformed) {
    const attempt = transitionHold(hold, { action: 'confirm' });
    assert.equal(attempt.applied, false, JSON.stringify(hold));
    assert.equal(attempt.blocked, true, JSON.stringify(hold));
    assert.deepEqual(attempt.effects, []);
  }
  // Valid statuses still follow the documented table.
  assert.equal(transitionHold(base, { action: 'confirm' }).applied, true);
  assert.equal(transitionHold(offered, { action: 'confirm' }).applied, true);
  const cancelled = transitionHold(base, { action: 'cancel' }).hold;
  assert.equal(transitionHold(cancelled, { action: 'cancel' }).duplicate, true);
  assert.equal(transitionHold(cancelled, { action: 'confirm' }).blocked, true);
});

// ---- R3: strict ISO slots, no calendar rollover ----

test('R3: impossible and non-ISO slot dates are rejected, never rolled over', () => {
  const badStarts = [
    '2027-02-30T09:00:00Z', // rolls to 2 Mar under Date.parse
    '2027-02-29T09:00:00Z', // 2027 is not a leap year
    '2027-04-31T09:00:00Z',
    '2027-13-05T09:00:00Z',
    '2027-00-05T09:00:00Z',
    '2027-01-00T09:00:00Z',
    '2027-01-32T09:00:00Z',
    '2027-01-05T24:00:00Z',
    '2027-01-05T09:60:00Z',
    '2027-01-05T09:00:60Z', // leap second
    '2027-01-06 09:00', // space separator, no timezone (local time)
    '2027-01-06T09:00:00', // no timezone
    '2027-01-06', // date only
    '2027-01-06t09:00:00z', // lowercase t/z
    '2027-01-06T09:00:00+0100', // offset without colon
    '2027-01-06T09:00:00+15:00', // offset beyond +14:00
    '2027-01-06T09:00:00+01:60',
    'soon',
    42,
    null,
  ];
  for (const startsAt of badStarts) {
    assert.throws(
      () =>
        createHold({
          id: 'h1',
          quoteId: 'q1',
          slot: { startsAt, endsAt: '2027-03-05T11:00:00Z' },
        }),
      TypeError,
      String(startsAt),
    );
  }
  // Invalid endsAt is rejected too.
  assert.throws(
    () =>
      createHold({
        id: 'h1',
        quoteId: 'q1',
        slot: { startsAt: slot.startsAt, endsAt: '2027-02-30T11:00:00Z' },
      }),
    TypeError,
  );
});

test('R3: genuine strict ISO slots are accepted (leap day, offsets, fractions, no seconds)', () => {
  for (const goodSlot of [
    { startsAt: '2028-02-29T09:00:00Z', endsAt: '2028-02-29T11:00:00Z' }, // leap day
    { startsAt: '2027-01-05T10:00:00+01:00', endsAt: '2027-01-05T12:00:00+01:00' },
    { startsAt: '2027-01-05T09:00:00.500Z', endsAt: '2027-01-05T11:00:00.500Z' },
    { startsAt: '2027-01-05T09:00Z', endsAt: '2027-01-05T11:00Z' },
    { startsAt: '2027-01-05T23:00:00+14:00', endsAt: '2027-01-06T01:00:00+14:00' },
    { startsAt: '2027-01-05T04:00:00-05:00', endsAt: '2027-01-05T06:00:00-05:00' },
  ]) {
    const hold = createHold({ id: 'h1', quoteId: 'q1', slot: goodSlot });
    assert.equal(hold.status, 'Held', goodSlot.startsAt);
  }
});

test('R3: invalid alternative slot is blocked with no send; instant duplicate still holds', () => {
  const hold = createHold({ id: 'h1', quoteId: 'q1', slot });
  for (const alternativeSlot of [
    { startsAt: '2027-02-30T09:00:00Z', endsAt: '2027-02-30T11:00:00Z' },
    { startsAt: '2027-01-06 09:00', endsAt: '2027-01-06 11:00' },
  ]) {
    const attempt = transitionHold(hold, { action: 'alternative', alternativeSlot });
    assert.equal(attempt.applied, false);
    assert.equal(attempt.blocked, true);
    assert.equal(attempt.code, 'INVALID_SLOT');
    assert.deepEqual(attempt.effects, []);
    assert.equal(attempt.hold, hold);
  }
  // Same instant written without seconds is still the same slot.
  const same = transitionHold(hold, {
    action: 'alternative',
    alternativeSlot: { startsAt: '2027-01-05T09:00Z', endsAt: '2027-01-05T11:00Z' },
  });
  assert.equal(same.duplicate, true);
  assert.deepEqual(same.effects, []);
});

// ---- R5: unicode money-holder lookalikes ----

test('R5: unicode Apex/Seeded Health lookalikes are blocked as money holders', () => {
  for (const holder of [
    'Ápex', // accented A
    'Àpèx',
    'Аpex', // Cyrillic А
    'Арex', // Cyrillic А + р
    'Αρеχ', // Greek Α ρ + Cyrillic е + Greek χ
    'Ａｐｅｘ', // fullwidth
    '𝐀𝐩𝐞𝐱', // mathematical bold
    'Ⓐⓟⓔⓧ', // circled
    'ᴀᴘᴇx', // small capitals
    'Apex\u200bField Operations', // zero-width space
    'Sееdеd Hеаlth', // Cyrillic е/а inside Seeded Health
    'Seeded Healтh', // Cyrillic т
    'Ѕeedеd Health', // Cyrillic Ѕ/е
    '!!!', // normalises to nothing: unnamed
    '💷',
  ]) {
    assert.throws(
      () => assertApexDoesNotHoldCustomerMoney(holder),
      PaymentRouteError,
      holder,
    );
  }
});

test('R5: legitimate accented non-Apex holders still pass; route guard stays exact', () => {
  for (const holder of [
    'Levy & Loom',
    'José García Ltd',
    'Müller GmbH',
    'Søren Holm',
    'J. Smith Plumbing',
  ]) {
    assert.equal(assertApexDoesNotHoldCustomerMoney(holder), true, holder);
  }
  // The load-bearing route guard is exact-match: a lookalike Levy is not Levy.
  assert.equal(assertPaymentRoute('Levy & Loom'), true);
  assert.throws(() => assertPaymentRoute('Lеvy & Loom'), PaymentRouteError); // Cyrillic е
  assert.throws(() => assertPaymentRoute('Levy & Loom '), PaymentRouteError);
});
