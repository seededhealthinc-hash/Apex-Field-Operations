/**
 * Booking hold state machine: confirm / alternative / cancel.
 *
 * States:
 *   Held                slot provisionally held for the customer
 *   Alternative Offered tradesperson offered a different slot instead
 *   Confirmed           slot booked (the offered alternative, if that
 *                       is how it was confirmed)
 *   Cancelled           terminal
 *
 * Transitions:
 *   Held                --confirm-->     Confirmed
 *   Held                --alternative--> Alternative Offered
 *   Held                --cancel-->      Cancelled
 *   Alternative Offered --confirm-->     Confirmed (slot = alternative)
 *   Alternative Offered --alternative--> Alternative Offered (new offer)
 *   Alternative Offered --cancel-->      Cancelled
 *   Confirmed           --cancel-->      Cancelled
 *   Confirmed           --confirm-->     Confirmed (idempotent, no resend)
 *   Cancelled           --cancel-->      Cancelled (idempotent, no resend)
 *   Cancelled           --confirm/alternative--> blocked (terminal)
 *   Confirmed           --alternative--> blocked (cancel first)
 *
 * Pure functions returning effects; no I/O. A repeat of the action that
 * already happened produces no duplicate customer send. Slot equality is
 * by instant, not string, so the same time in a different ISO format is
 * still a duplicate (Matrix D4).
 *
 * The hold's own status is validated against the HoldStatus enum before
 * any transition (Matrix R2): garbage/lowercase statuses block with no
 * send, and a malformed hold returns a blocked result instead of
 * throwing. Slots must be strict ISO 8601 with a timezone and a real
 * calendar date (Matrix R3) — "2027-02-30T09:00:00Z" is rejected rather
 * than silently rolling over to 2 Mar, and "2027-01-06 09:00" (no
 * timezone, local-time parsing) is rejected too.
 */

import { frozenClone } from './deep-freeze.js';

export const HoldStatus = Object.freeze({
  HELD: 'Held',
  ALTERNATIVE_OFFERED: 'Alternative Offered',
  CONFIRMED: 'Confirmed',
  CANCELLED: 'Cancelled',
});

export const HoldAction = Object.freeze({
  CONFIRM: 'confirm',
  ALTERNATIVE: 'alternative',
  CANCEL: 'cancel',
});

// Strict ISO 8601 instant: YYYY-MM-DDTHH:MM[:SS[.fraction]] with a Z or
// ±HH:MM timezone. No space separator, no date-only, no timezone-less
// (local-time) values, no lowercase t/z, no offset without a colon.
const STRICT_ISO_INSTANT =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?(Z|[+-]\d{2}:\d{2})$/;

function daysInMonth(year, month) {
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  return [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];
}

/**
 * Parse a strict ISO instant to epoch milliseconds, or return null.
 * Calendar components are range-checked by hand so an impossible date
 * (30 Feb, 31 Apr, month 13, hour 24, leap second 60, offset +15:00)
 * is rejected instead of rolling over the way Date.parse does.
 */
export function parseStrictIsoInstant(value) {
  if (typeof value !== 'string') return null;
  const match = STRICT_ISO_INSTANT.exec(value);
  if (!match) return null;
  const [, y, mo, d, h, mi, sec, fraction, zone] = match;
  const year = Number(y);
  const month = Number(mo);
  const day = Number(d);
  const hour = Number(h);
  const minute = Number(mi);
  const second = sec === undefined ? 0 : Number(sec);
  if (month < 1 || month > 12) return null;
  if (day < 1 || day > daysInMonth(year, month)) return null;
  if (hour > 23 || minute > 59 || second > 59) return null;

  let offsetMinutes = 0;
  if (zone !== 'Z') {
    const offsetHour = Number(zone.slice(1, 3));
    const offsetMinute = Number(zone.slice(4, 6));
    if (offsetHour > 14 || offsetMinute > 59) return null;
    if (offsetHour === 14 && offsetMinute !== 0) return null;
    offsetMinutes = (zone[0] === '-' ? -1 : 1) * (offsetHour * 60 + offsetMinute);
  }

  const millisecond =
    fraction === undefined ? 0 : Number((fraction + '000').slice(0, 3));
  // Build via setUTCFullYear so years 0000-0099 are not remapped to 19xx,
  // and every component was already range-checked, so nothing rolls over.
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  date.setUTCHours(hour, minute, second, millisecond);
  return date.getTime() - offsetMinutes * 60_000;
}

function validateSlot(slot, field) {
  if (!slot || typeof slot !== 'object' || Array.isArray(slot)) {
    return `${field} is required: give a slot with startsAt and endsAt.`;
  }
  const start = parseStrictIsoInstant(slot.startsAt);
  const end = parseStrictIsoInstant(slot.endsAt);
  if (start === null || end === null) {
    return (
      `${field} needs strict ISO 8601 startsAt/endsAt with a timezone and ` +
      'a real calendar date, e.g. 2027-01-05T09:00:00Z or ' +
      '2027-01-05T10:00:00+01:00.'
    );
  }
  if (end <= start) {
    return `${field} must end after it starts.`;
  }
  return null;
}

function freezeSlot(slot) {
  return frozenClone({ startsAt: slot.startsAt, endsAt: slot.endsAt });
}

/**
 * Slot overlap by instant (APEX-019/020 round 2): two slots overlap
 * when each starts before the other ends. Touching end-to-start is
 * not an overlap. Malformed slots never overlap (they are rejected
 * elsewhere); this helper only answers for well-formed slots.
 */
export function slotsOverlap(a, b) {
  const aStart = parseStrictIsoInstant(a?.startsAt);
  const aEnd = parseStrictIsoInstant(a?.endsAt);
  const bStart = parseStrictIsoInstant(b?.startsAt);
  const bEnd = parseStrictIsoInstant(b?.endsAt);
  if (aStart === null || aEnd === null || bStart === null || bEnd === null) {
    return false;
  }
  return aStart < bEnd && bStart < aEnd;
}

export function sameSlotInstant(a, b) {
  return (
    parseStrictIsoInstant(a.startsAt) === parseStrictIsoInstant(b.startsAt) &&
    parseStrictIsoInstant(a.endsAt) === parseStrictIsoInstant(b.endsAt)
  );
}

/**
 * R2: shape/status check before trusting a caller-held hold. Returns
 * { code, reason }, or null when the hold is well-formed with a known
 * status. Unknown/lowercase statuses and malformed holds fail closed.
 */
function holdError(hold) {
  if (hold === null || typeof hold !== 'object' || Array.isArray(hold)) {
    return { code: 'INVALID_HOLD', reason: 'Hold is missing or malformed; reload it from the server. Nothing was sent.' };
  }
  if (!Object.values(HoldStatus).includes(hold.status)) {
    return {
      code: 'INVALID_HOLD_STATUS',
      reason:
        `Hold status "${String(hold.status)}" is not a known hold status ` +
        '(Held, Alternative Offered, Confirmed or Cancelled). Nothing was sent.',
    };
  }
  if (typeof hold.id !== 'string' || hold.id.length === 0) {
    return { code: 'INVALID_HOLD', reason: 'Hold has no valid id; reload it from the server. Nothing was sent.' };
  }
  if (typeof hold.quoteId !== 'string' || hold.quoteId.length === 0) {
    return { code: 'INVALID_HOLD', reason: 'Hold has no valid quoteId; reload it from the server. Nothing was sent.' };
  }
  if (!Array.isArray(hold.history)) {
    return { code: 'INVALID_HOLD', reason: 'Hold history is missing or malformed. Nothing was sent.' };
  }
  const slotError = validateSlot(hold.slot, 'slot');
  if (slotError) return { code: 'INVALID_HOLD', reason: `Hold is malformed: ${slotError} Nothing was sent.` };
  if (hold.status === HoldStatus.ALTERNATIVE_OFFERED) {
    const altError = validateSlot(hold.alternativeSlot, 'alternativeSlot');
    if (altError) return { code: 'INVALID_HOLD', reason: `Hold is malformed: ${altError} Nothing was sent.` };
  } else if (hold.alternativeSlot !== null && hold.alternativeSlot !== undefined) {
    const altError = validateSlot(hold.alternativeSlot, 'alternativeSlot');
    if (altError) return { code: 'INVALID_HOLD', reason: `Hold is malformed: ${altError} Nothing was sent.` };
  }
  return null;
}

export function createHold({ id, quoteId, slot } = {}) {
  if (!id || typeof id !== 'string') {
    throw new TypeError('createHold requires a string id.');
  }
  if (!quoteId || typeof quoteId !== 'string') {
    throw new TypeError('createHold requires a string quoteId.');
  }
  const slotError = validateSlot(slot, 'slot');
  if (slotError) {
    throw new TypeError(slotError);
  }
  return frozenClone({
    id,
    quoteId,
    status: HoldStatus.HELD,
    slot: freezeSlot(slot),
    alternativeSlot: null,
    history: [],
  });
}

function result(hold, fields) {
  return {
    hold,
    applied: false,
    duplicate: false,
    blocked: false,
    effects: [],
    code: null,
    reason: null,
    ...fields,
  };
}

function applyTransition(hold, { action, toStatus, slot, alternativeSlot, at, transitionId }) {
  const templateForAction = {
    confirm: 'hold-confirmed',
    alternative: 'hold-alternative-offered',
    cancel: 'hold-cancelled',
  };
  const send = frozenClone({
    type: 'customer-send',
    template: templateForAction[action],
    holdId: hold.id,
    quoteId: hold.quoteId,
    at: at ?? null,
  });
  const nextHold = frozenClone({
    ...hold,
    status: toStatus,
    slot,
    alternativeSlot,
    history: [
      ...hold.history,
      frozenClone({
        action,
        fromStatus: hold.status,
        toStatus,
        at: at ?? null,
        // Round 6 (APEX-018/019): when the caller supplies its
        // idempotency key, the history entry carries it, so a replay
        // acknowledgement can be checked against the exact recorded
        // transition — a contradictory reuse of the key can never
        // look like the recorded action.
        ...(typeof transitionId === 'string' && transitionId !== ''
          ? { transitionId }
          : {}),
      }),
    ],
  });
  return result(nextHold, { applied: true, effects: [send] });
}

/**
 * transitionHold(hold, { action, alternativeSlot?, at? })
 * Returns { hold, applied, duplicate, blocked, effects, reason }.
 * The input hold is never mutated.
 */
export function transitionHold(hold, options = {}) {
  const { action, alternativeSlot = null, at = null, now = undefined, transitionId = null } =
    options !== null && typeof options === 'object' ? options : {};
  // Round 3 (APEX-019/020): when the caller supplies an injectable
  // `now`, a slot starting at or before it can never be confirmed (or
  // newly offered as an alternative). Backend always supplies it.
  const nowMs =
    now === undefined
      ? null
      : now instanceof Date
        ? now.getTime()
        : typeof now === 'number'
          ? now
          : parseStrictIsoInstant(now);
  if (now !== undefined && !Number.isFinite(nowMs)) {
    return result(hold, {
      blocked: true,
      code: 'INVALID_NOW',
      reason: 'Hold decision time is invalid; reload and try again. Nothing was sent.',
    });
  }
  if (!Object.values(HoldAction).includes(action)) {
    return result(hold, {
      blocked: true,
      reason: `Unknown hold action "${String(action)}"; expected confirm, alternative or cancel.`,
    });
  }

  // R2: validate the hold itself (status enum + shape) before any
  // transition, so a garbage/lowercase status can never confirm or
  // cancel with a customer send.
  const malformed = holdError(hold);
  if (malformed) {
    return result(hold, {
      blocked: true,
      code: malformed.code,
      reason: malformed.reason,
    });
  }

  // Idempotent repeats: already in the state this action produces.
  if (action === HoldAction.CONFIRM && hold.status === HoldStatus.CONFIRMED) {
    return result(hold, {
      duplicate: true,
      reason: 'Hold is already Confirmed; no duplicate customer send.',
    });
  }
  if (action === HoldAction.CANCEL && hold.status === HoldStatus.CANCELLED) {
    return result(hold, {
      duplicate: true,
      reason: 'Hold is already Cancelled; no duplicate customer send.',
    });
  }

  // Cancelled is terminal.
  if (hold.status === HoldStatus.CANCELLED) {
    return result(hold, {
      blocked: true,
      reason: 'This hold is Cancelled, which is final. Create a new hold instead.',
    });
  }

  if (action === HoldAction.CANCEL) {
    // Allowed from Held, Alternative Offered and Confirmed.
    return applyTransition(hold, {
      action,
      toStatus: HoldStatus.CANCELLED,
      slot: hold.slot,
      alternativeSlot: hold.alternativeSlot,
      at,
      transitionId,
    });
  }

  if (action === HoldAction.CONFIRM) {
    // From Alternative Offered, confirming books the alternative slot.
    const bookedSlot =
      hold.status === HoldStatus.ALTERNATIVE_OFFERED && hold.alternativeSlot
        ? hold.alternativeSlot
        : hold.slot;
    if (nowMs !== null && parseStrictIsoInstant(bookedSlot.startsAt) <= nowMs) {
      return result(hold, {
        blocked: true,
        code: 'HOLD_SLOT_IN_PAST',
        reason:
          'That slot has already started or passed, so it cannot be confirmed. ' +
          'Offer a future slot instead; nothing was sent.',
      });
    }
    return applyTransition(hold, {
      action,
      toStatus: HoldStatus.CONFIRMED,
      slot: bookedSlot,
      alternativeSlot: null,
      at,
      transitionId,
    });
  }

  // action === alternative
  if (hold.status === HoldStatus.CONFIRMED) {
    return result(hold, {
      blocked: true,
      reason: 'This hold is already Confirmed. Cancel it before offering an alternative.',
    });
  }
  const slotError = validateSlot(alternativeSlot, 'alternativeSlot');
  if (slotError) {
    return result(hold, { blocked: true, code: 'INVALID_SLOT', reason: slotError });
  }
  if (nowMs !== null && parseStrictIsoInstant(alternativeSlot.startsAt) <= nowMs) {
    return result(hold, {
      blocked: true,
      code: 'HOLD_SLOT_IN_PAST',
      reason:
        'That alternative slot has already started or passed. ' +
        'Offer a future slot instead; nothing was sent.',
    });
  }
  const offered = freezeSlot(alternativeSlot);
  const current =
    hold.status === HoldStatus.ALTERNATIVE_OFFERED && hold.alternativeSlot
      ? hold.alternativeSlot
      : hold.slot;
  if (sameSlotInstant(offered, current)) {
    return result(hold, {
      duplicate: true,
      reason: 'That alternative is the slot already offered; no duplicate customer send.',
    });
  }
  return applyTransition(hold, {
    action,
    toStatus: HoldStatus.ALTERNATIVE_OFFERED,
    slot: hold.slot,
    alternativeSlot: offered,
    at,
    transitionId,
  });
}
