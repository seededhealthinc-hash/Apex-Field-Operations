import { test } from 'node:test';
import assert from 'node:assert/strict';
import { HoldStatus, createHold, transitionHold } from '../src/holds.js';

const slot = { startsAt: '2027-01-05T09:00:00Z', endsAt: '2027-01-05T11:00:00Z' };
const altSlot = { startsAt: '2027-01-06T13:00:00Z', endsAt: '2027-01-06T15:00:00Z' };
const altSlot2 = { startsAt: '2027-01-07T09:00:00Z', endsAt: '2027-01-07T11:00:00Z' };

const newHold = () => createHold({ id: 'h1', quoteId: 'q1', slot });

test('new hold is Held with the requested slot', () => {
  const hold = newHold();
  assert.equal(hold.status, HoldStatus.HELD);
  assert.deepEqual(hold.slot, slot);
  assert.equal(hold.alternativeSlot, null);
});

test('createHold rejects missing/invalid slots', () => {
  assert.throws(() => createHold({ id: 'h1', quoteId: 'q1' }), TypeError);
  assert.throws(
    () => createHold({ id: 'h1', quoteId: 'q1', slot: { startsAt: slot.endsAt, endsAt: slot.startsAt } }),
    TypeError,
  );
  assert.throws(
    () => createHold({ id: 'h1', quoteId: 'q1', slot: { startsAt: 'soon', endsAt: 'later' } }),
    TypeError,
  );
});

test('Held --confirm--> Confirmed, one customer send, input untouched', () => {
  const hold = newHold();
  const { hold: confirmed, applied, effects } = transitionHold(hold, { action: 'confirm' });
  assert.equal(applied, true);
  assert.equal(confirmed.status, 'Confirmed');
  assert.deepEqual(confirmed.slot, slot);
  assert.equal(effects.length, 1);
  assert.equal(effects[0].template, 'hold-confirmed');
  assert.equal(hold.status, 'Held');
});

test('confirming a Confirmed hold is an idempotent no-op (no resend)', () => {
  const { hold: confirmed } = transitionHold(newHold(), { action: 'confirm' });
  const repeat = transitionHold(confirmed, { action: 'confirm' });
  assert.equal(repeat.applied, false);
  assert.equal(repeat.duplicate, true);
  assert.deepEqual(repeat.effects, []);
  assert.equal(repeat.hold.status, 'Confirmed');
});

test('Held --alternative--> Alternative Offered; confirm books the alternative', () => {
  const offered = transitionHold(newHold(), { action: 'alternative', alternativeSlot: altSlot });
  assert.equal(offered.applied, true);
  assert.equal(offered.hold.status, 'Alternative Offered');
  assert.deepEqual(offered.hold.slot, slot);
  assert.deepEqual(offered.hold.alternativeSlot, altSlot);
  assert.equal(offered.effects[0].template, 'hold-alternative-offered');

  const confirmed = transitionHold(offered.hold, { action: 'confirm' });
  assert.equal(confirmed.hold.status, 'Confirmed');
  assert.deepEqual(confirmed.hold.slot, altSlot);
  assert.equal(confirmed.hold.alternativeSlot, null);
});

test('a second, different alternative replaces the offer; same one is a duplicate', () => {
  const offered = transitionHold(newHold(), { action: 'alternative', alternativeSlot: altSlot });
  const same = transitionHold(offered.hold, { action: 'alternative', alternativeSlot: altSlot });
  assert.equal(same.duplicate, true);
  assert.deepEqual(same.effects, []);

  const replaced = transitionHold(offered.hold, { action: 'alternative', alternativeSlot: altSlot2 });
  assert.equal(replaced.applied, true);
  assert.deepEqual(replaced.hold.alternativeSlot, altSlot2);
  assert.equal(replaced.effects.length, 1);
});

test('alternative needs a valid slot different from the current one', () => {
  const hold = newHold();
  const missing = transitionHold(hold, { action: 'alternative' });
  assert.equal(missing.blocked, true);
  assert.match(missing.reason, /alternativeSlot/);

  const sameAsHeld = transitionHold(hold, { action: 'alternative', alternativeSlot: slot });
  assert.equal(sameAsHeld.duplicate, true);
  assert.deepEqual(sameAsHeld.effects, []);
});

test('cancel works from Held, Alternative Offered and Confirmed', () => {
  const held = newHold();
  const offered = transitionHold(held, { action: 'alternative', alternativeSlot: altSlot }).hold;
  const confirmed = transitionHold(held, { action: 'confirm' }).hold;
  for (const hold of [held, offered, confirmed]) {
    const cancelled = transitionHold(hold, { action: 'cancel' });
    assert.equal(cancelled.applied, true, hold.status);
    assert.equal(cancelled.hold.status, 'Cancelled');
    assert.equal(cancelled.effects[0].template, 'hold-cancelled');
  }
});

test('Cancelled is terminal; repeat cancel is idempotent with no resend', () => {
  const { hold: cancelled } = transitionHold(newHold(), { action: 'cancel' });
  const repeat = transitionHold(cancelled, { action: 'cancel' });
  assert.equal(repeat.duplicate, true);
  assert.deepEqual(repeat.effects, []);

  for (const action of ['confirm', 'alternative']) {
    const attempt = transitionHold(cancelled, { action, alternativeSlot: altSlot });
    assert.equal(attempt.blocked, true, action);
    assert.deepEqual(attempt.effects, []);
    assert.equal(attempt.hold.status, 'Cancelled');
  }
});

test('Confirmed cannot jump to alternative; unknown actions are blocked', () => {
  const { hold: confirmed } = transitionHold(newHold(), { action: 'confirm' });
  const attempt = transitionHold(confirmed, { action: 'alternative', alternativeSlot: altSlot });
  assert.equal(attempt.blocked, true);
  assert.match(attempt.reason, /Cancel it before/);

  const unknown = transitionHold(newHold(), { action: 'reschedule' });
  assert.equal(unknown.blocked, true);
  assert.deepEqual(unknown.effects, []);
});

test('history records each applied transition only', () => {
  let hold = newHold();
  hold = transitionHold(hold, { action: 'alternative', alternativeSlot: altSlot }).hold;
  hold = transitionHold(hold, { action: 'confirm' }).hold;
  hold = transitionHold(hold, { action: 'confirm' }).hold; // duplicate: no entry
  assert.deepEqual(
    hold.history.map((h) => `${h.action}:${h.fromStatus}->${h.toStatus}`),
    ['alternative:Held->Alternative Offered', 'confirm:Alternative Offered->Confirmed'],
  );
});
