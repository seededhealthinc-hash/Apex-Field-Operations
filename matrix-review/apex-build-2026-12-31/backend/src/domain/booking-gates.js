/**
 * Booking gates (APEX-019/020/026) — shared by dispatch (provisional
 * hold creation) and hold confirmation (recheck against current
 * evidence before a booking + customer message can be confirmed).
 * Pure: settings + appointment + ETA + existing appointment instants
 * in, named gate results out. Unknown is never treated as pass: no
 * settings, or a centre+radius area with no distance evidence, fails
 * closed. There is no approved manual-override criteria in the
 * requirements/docs, so a failed gate blocks confirmation until the
 * underlying evidence (settings, slot, travel) actually passes.
 *
 * Round 5: the schedule gate uses the ACTUAL slot interval
 * (appointment.startsAt..endsAt) when an end is supplied — a slot
 * starting inside hours but ending after closing fails, however short
 * the configured nominal slot duration is. Travel evidence must be
 * present AND fresh: an ETA with no evaluation/departure timestamp, a
 * timestamp implausibly in the future, or one older than
 * TRAVEL_EVIDENCE_MAX_AGE_MS is stale and fails closed (re-route to
 * refresh it). Missing evidence is never treated as a pass, on any
 * confirm path.
 */

export const TRAVEL_EVIDENCE_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const TRAVEL_EVIDENCE_FUTURE_SKEW_MS = 5 * 60 * 1000;

function outwardOf(postcode) {
  if (typeof postcode !== 'string') return null;
  const compact = postcode.replace(/\s+/g, '').toUpperCase();
  const match = /^([A-Z]{1,2}\d[A-Z\d]?)(?:\d[A-Z]{2})?$/.exec(compact);
  return match ? match[1] : null;
}

function localParts(instantMs, timeZone) {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: timeZone || 'Europe/London',
    weekday: 'short',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(new Date(instantMs));
  const get = (type) => parts.find((part) => part.type === type)?.value;
  const weekday = { Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 7 }[get('weekday')];
  return {
    weekday,
    dateKey: `${get('year')}-${get('month')}-${get('day')}`,
    minutes: Number(get('hour')) * 60 + Number(get('minute')),
    seconds: Number(get('second') ?? 0),
  };
}

function timeToMinutes(value) {
  const match = typeof value === 'string' ? /^([01]\d|2[0-3]):([0-5]\d)$/.exec(value) : null;
  return match ? Number(match[1]) * 60 + Number(match[2]) : null;
}

/**
 * Booking gates (APEX-026). Pure: settings + appointment + ETA + the
 * account's existing appointment instants/intervals in, named gate
 * results out. Unknown is never treated as pass: no settings, or a
 * centre+radius area with no distance evidence, fails closed to a hold.
 *
 * `appointment` is { startsAt, endsAt?, timeZone? }: with `endsAt` the
 * actual interval is checked against working hours; without it the
 * configured nominal slot duration is used (dispatch, where the
 * provisional slot is exactly that long). `eta` is travel evidence
 * { durationSeconds, evaluatedAt? | departureTime? } and must be fresh.
 */
export function evaluateDispatchGates({
  settings = null,
  appointment,
  sitePostcode = null,
  eta = null,
  existingAppointmentStartsAt = [],
  existingAppointmentIntervals = null,
  customer = {},
  now = new Date(),
} = {}) {
  const reasons = [];
  const gates = {
    autoConfirmEnabled: settings?.autoConfirmEnabled === true,
    withinServiceArea: false,
    scheduleAvailable: false,
    capacityAvailable: false,
    customerContactPresent: Boolean(customer?.email || customer?.phone),
    travelFeasible: false,
  };
  if (!gates.customerContactPresent) {
    reasons.push('No customer email or phone: add contact details before this can be confirmed or sent.');
  }
  if (!settings) {
    reasons.push('No settings saved yet: set your service area, hours and capacity in Settings so Apex can check this job.');
    return { gates, reasons };
  }

  const outward = outwardOf(sitePostcode);
  const area = settings.serviceArea ?? {};
  if (Array.isArray(area.outwardPostcodes) && area.outwardPostcodes.length > 0) {
    gates.withinServiceArea = outward !== null && area.outwardPostcodes.includes(outward);
    if (!gates.withinServiceArea) {
      reasons.push(
        outward
          ? `${outward} is outside your service area (${area.outwardPostcodes.join(', ')}).`
          : 'No site postcode: add one so Apex can check the job is in your service area.',
      );
    }
  } else if (area.centrePostcode && area.radiusMiles) {
    // Centre+radius needs a real distance from the centre; the ETA leg
    // measures from base/previous job, not the centre, so it cannot
    // prove this gate. Fail closed to a hold, honestly.
    reasons.push('Service area is centre + radius: distance from your centre is not proven yet, so this is held for your check.');
  } else {
    reasons.push('No service area set: add outward postcodes or a centre postcode with a radius in Settings.');
  }

  const startMs = Date.parse(appointment.startsAt);
  const local = localParts(startMs, appointment.timeZone);
  const schedule = settings.schedule ?? {};
  const slotMinutes = schedule.slotDurationMinutes ?? 60;
  const startMinute = timeToMinutes(schedule.startTime);
  const endMinute = timeToMinutes(schedule.endTime);
  // Round 5: actual slot end, not the nominal configured duration. A
  // slot that ends on a later local day (or exactly at midnight) runs
  // past any same-day closing time and fails.
  const actualEndMs =
    appointment.endsAt !== undefined && appointment.endsAt !== null
      ? Date.parse(appointment.endsAt)
      : null;
  let endWithinHours;
  if (actualEndMs !== null) {
    if (!Number.isFinite(actualEndMs) || actualEndMs <= startMs) {
      endWithinHours = false;
    } else {
      const endLocal = localParts(actualEndMs, appointment.timeZone);
      endWithinHours =
        endLocal.dateKey === local.dateKey &&
        endMinute !== null &&
        (endLocal.minutes < endMinute ||
          (endLocal.minutes === endMinute && endLocal.seconds === 0));
    }
  } else {
    endWithinHours = endMinute !== null && local.minutes + slotMinutes <= endMinute;
  }
  gates.scheduleAvailable =
    Array.isArray(schedule.workingDays) &&
    schedule.workingDays.includes(local.weekday) &&
    startMinute !== null &&
    endMinute !== null &&
    local.minutes >= startMinute &&
    endWithinHours;
  if (!gates.scheduleAvailable) {
    reasons.push('That appointment is outside your working days/hours, or the slot would run past your finish time.');
  }

  const capacity = settings.capacity ?? {};
  const intervals = Array.isArray(existingAppointmentIntervals)
    ? existingAppointmentIntervals
        .map((interval) => ({
          startMs: Date.parse(interval?.startsAt),
          endMs: Date.parse(interval?.endsAt),
        }))
        .filter((interval) => Number.isFinite(interval.startMs))
    : existingAppointmentStartsAt
        .map((iso) => ({ startMs: Date.parse(iso), endMs: Number.NaN }))
        .filter((interval) => Number.isFinite(interval.startMs));
  const sameDay = intervals.filter(
    (interval) => localParts(interval.startMs, appointment.timeZone).dateKey === local.dateKey,
  );
  const thisEndMs = actualEndMs !== null && Number.isFinite(actualEndMs)
    ? actualEndMs
    : startMs + slotMinutes * 60_000;
  const overlapping = intervals.filter((interval) => {
    const otherEndMs = Number.isFinite(interval.endMs)
      ? interval.endMs
      : interval.startMs + slotMinutes * 60_000;
    return interval.startMs < thisEndMs && startMs < otherEndMs;
  });
  gates.capacityAvailable =
    Number.isInteger(capacity.maxJobsPerDay) &&
    sameDay.length < capacity.maxJobsPerDay &&
    overlapping.length < (capacity.maxConcurrentJobs ?? capacity.maxOperatives ?? 1);
  if (!gates.capacityAvailable) {
    reasons.push('No capacity left that day/at that time under your Settings limits.');
  }

  if (eta && Number.isFinite(eta.durationSeconds) && eta.durationSeconds >= 0) {
    // Round 5: travel evidence must carry a fresh timestamp. An ETA
    // recorded long ago (or with no timestamp at all, e.g. a legacy
    // record) proves nothing about travelling to this slot now.
    const evidenceAtMs = Date.parse(eta.evaluatedAt ?? eta.departureTime ?? '');
    const nowMs = now.getTime();
    if (!Number.isFinite(evidenceAtMs)) {
      reasons.push(
        'Travel time evidence has no timestamp, so it cannot be trusted as current. ' +
          'Re-run dispatch/routing for this job to record fresh travel time before confirming.',
      );
    } else if (evidenceAtMs - nowMs > TRAVEL_EVIDENCE_FUTURE_SKEW_MS) {
      reasons.push(
        'Travel time evidence is timestamped in the future, so it cannot be trusted. ' +
          'Re-run dispatch/routing for this job to record fresh travel time before confirming.',
      );
    } else if (nowMs - evidenceAtMs > TRAVEL_EVIDENCE_MAX_AGE_MS) {
      reasons.push(
        'Travel time evidence is stale (recorded more than 24 hours ago). ' +
          'Re-run dispatch/routing for this job to record fresh travel time before confirming.',
      );
    } else {
      const bufferMs = (schedule.bufferMinutes ?? 0) * 60_000;
      gates.travelFeasible = nowMs + eta.durationSeconds * 1000 + bufferMs <= startMs;
      if (!gates.travelFeasible) {
        reasons.push('Travel time plus your buffer does not fit before that appointment time.');
      }
    }
  } else {
    reasons.push('No travel time proven yet (no origin/route), so the travel gap cannot be checked.');
  }

  return { gates, reasons };
}
