import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHold, transitionHold } from '../src/index.js';

// Matrix PR3 round 6 (APEX-018/019): hold history carries the
// caller's transitionId so replay acknowledgements can be checked
// against the exact recorded transition. Synthetic only.

const SLOT = { startsAt: '2027-01-06T09:00:00Z', endsAt: '2027-01-06T10:00:00Z' };

test('R6-018/019: applied transition history records the transitionId', () => {
  const hold = createHold({ id: 'hold_1', quoteId: 'qte_1', slot: SLOT });
  const confirmed = transitionHold(hold, {
    action: 'confirm',
    at: '2027-01-04T08:00:00.000Z',
    transitionId: 'hold_r6_core01',
  });
  assert.equal(confirmed.applied, true);
  assert.deepEqual(confirmed.hold.history, [
    {
      action: 'confirm',
      fromStatus: 'Held',
      toStatus: 'Confirmed',
      at: '2027-01-04T08:00:00.000Z',
      transitionId: 'hold_r6_core01',
    },
  ]);
  const cancelled = transitionHold(confirmed.hold, {
    action: 'cancel',
    at: '2027-01-04T09:00:00.000Z',
    transitionId: 'hold_r6_core02',
  });
  assert.deepEqual(
    cancelled.hold.history.map((h) => `${h.action}:${h.transitionId}`),
    ['confirm:hold_r6_core01', 'cancel:hold_r6_core02'],
  );
});

test('R6-018/019: history omits transitionId when caller supplies none', () => {
  const hold = createHold({ id: 'hold_1', quoteId: 'qte_1', slot: SLOT });
  const offered = transitionHold(hold, {
    action: 'alternative',
    alternativeSlot: { startsAt: '2027-01-06T11:00:00Z', endsAt: '2027-01-06T12:00:00Z' },
    at: '2027-01-04T08:00:00.000Z',
  });
  assert.equal(offered.applied, true);
  assert.equal('transitionId' in offered.hold.history[0], false);
});
