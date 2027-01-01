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
 *
 * Round 6 (APEX-019/020/026): the travel gate enforces NEIGHBOURING
 * slot feasibility, not just "now + ETA fits before the start". A
 * candidate slot needs an operative who can actually get there: for
 * the configured operative count, fewer than that many existing
 * bookings may end too close before the candidate starts (gap <
 * travel duration + buffer), and fewer than that many may start too
 * close after the candidate ends. One operative with an adjacent
 * confirmed job ending exactly when the next starts (zero gap) fails
 * whenever travel + buffer is nonzero, however far in the future the
 * pair sits. A gap exactly equal to travel + buffer passes. The
 * recorded (fresh) travel duration is the route evidence for the
 * separation; there is no client override.
 *
 * Round 7 (APEX-019/020/026): counting too-close neighbours on each
 * side separately is NOT a feasible assignment. With two operatives,
 * one job ending too close before the candidate plus another job
 * overlapping the candidate leaves nobody able to take it, yet each
 * side count alone is below the operative count. Exact-boundary gaps
 * (== travel + buffer) do not block. No feasible assignment means
 * hold, with nothing sent.
 *
 * Round 8 (APEX-019/020/026): the round-7 sweep still assumed any
 * two non-overlapping existing bookings could share an operative.
 * They cannot when the gap between THEM is under travel + buffer:
 * 09:30-09:40 and 09:45-09:55 (5-minute gap, 25 required) already
 * need both operatives, and neither can reach a 10:00 candidate, so
 * confirming it needs a third operative. Feasibility is therefore
 * an assignment problem over existing bookings AND the candidate:
 * two jobs can share an operative only when they are separated by
 * at least the required gap, which is exactly saying the intervals
 * [start, end + requiredGap) do not overlap. Such interval graphs
 * need as many operatives as their maximum concurrency, so the gate
 * takes the connected component of expanded intervals containing
 * the candidate (unrelated bookings elsewhere cannot block it) and
 * requires that maximum concurrency to fit the operative count.
 * Gate and reasons agree: a side saturated with too-close
 * neighbours is assignment-infeasible, never a passing gate with a
 * failure reason attached.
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
  let travelDetail = null;
  if (!settings) {
    reasons.push('No settings saved yet: set your service area, hours and capacity in Settings so Apex can check this job.');
    return { gates, reasons, travelDetail };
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
      const bufferMinutes = schedule.bufferMinutes ?? 0;
      const bufferMs = bufferMinutes * 60_000;
      const travelMs = eta.durationSeconds * 1000;
      const requiredGapMs = travelMs + bufferMs;
      const operatives =
        Number.isInteger(capacity.maxConcurrentJobs) && capacity.maxConcurrentJobs >= 1
          ? capacity.maxConcurrentJobs
          : Number.isInteger(capacity.maxOperatives) && capacity.maxOperatives >= 1
            ? capacity.maxOperatives
            : 1;
      // Round 6: neighbouring-slot feasibility. Existing intervals
      // (confirmed bookings at confirm time; known appointments at
      // dispatch) occupy operatives. A previous booking ending less
      // than travel+buffer before this slot starts leaves that
      // operative unable to reach this job in time; a next booking
      // starting less than travel+buffer after this slot ends leaves
      // that operative unable to reach the next job. The candidate
      // needs at least one operative clear on each side, so the
      // count of too-close neighbours on a side must be strictly
      // less than the operative count. Gap == required passes.
      // Overlapping bookings are left to the capacity/slot-conflict
      // guards, which enforce the same operative count.
      const withEnds = intervals.map((interval) => ({
        startMs: interval.startMs,
        endMs: Number.isFinite(interval.endMs)
          ? interval.endMs
          : interval.startMs + slotMinutes * 60_000,
      }));
      // Non-overlapping neighbours only: overlapping bookings are
      // the capacity/slot-conflict guards' job (they already enforce
      // the operative count), and counting them here would mask
      // those specific blocks with a nonsensical travel message.
      const tooCloseBefore = withEnds
        .filter(
          (interval) =>
            interval.endMs <= startMs && startMs - interval.endMs < requiredGapMs,
        )
        .sort((a, b) => b.endMs - a.endMs);
      const tooCloseAfter = withEnds
        .filter(
          (interval) =>
            interval.startMs >= thisEndMs && interval.startMs - thisEndMs < requiredGapMs,
        )
        .sort((a, b) => a.startMs - b.startMs);
      const travelMinutes = Math.round(eta.durationSeconds / 60);
      const requiredMinutes = Math.ceil(requiredGapMs / 60_000);
      // Round 8: feasible operative assignment over existing
      // bookings AND the candidate. A job occupies its operative
      // until end + requiredGap: the next job on that operative
      // (existing or candidate) may start no earlier. Two jobs can
      // share an operative exactly when their expanded intervals
      // [start, end + requiredGap) do not overlap — this enforces
      // the required gap between existing jobs as well as against
      // the candidate, on both sides. Exact-boundary gaps share.
      const expandedOf = (interval) => ({
        startMs: interval.startMs,
        endMs: interval.endMs,
        expandedEndMs: Math.max(interval.endMs, interval.startMs) + requiredGapMs,
      });
      const candidateExpanded = expandedOf({ startMs, endMs: thisEndMs });
      const existingExpanded = withEnds.map(expandedOf);
      // Direct blockers of the candidate (overlap or too close on
      // either side), for evidence/reasons.
      const blockers = existingExpanded
        .filter(
          (interval) =>
            interval.startMs < candidateExpanded.expandedEndMs &&
            startMs < interval.expandedEndMs,
        )
        .sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);
      // Connected component of expanded intervals containing the
      // candidate: merge overlapping expanded intervals; only the
      // segment holding the candidate can affect its assignment, so
      // an infeasible cluster elsewhere never blocks this job.
      const merged = [];
      for (const interval of [...existingExpanded, candidateExpanded].sort(
        (a, b) => a.startMs - b.startMs || a.expandedEndMs - b.expandedEndMs,
      )) {
        const last = merged[merged.length - 1];
        if (last && interval.startMs < last.endMs) {
          last.endMs = Math.max(last.endMs, interval.expandedEndMs);
          last.members.push(interval);
        } else {
          merged.push({
            startMs: interval.startMs,
            endMs: interval.expandedEndMs,
            members: [interval],
          });
        }
      }
      const component =
        merged.find((segment) => segment.members.includes(candidateExpanded)) ??
        { members: [candidateExpanded] };
      const componentExisting = component.members
        .filter((interval) => interval !== candidateExpanded)
        .sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);
      // Interval graphs are colourable with as many operatives as
      // their maximum concurrency, and no fewer.
      const maxConcurrency = (intervals) => {
        const sweep = [];
        for (const interval of intervals) {
          sweep.push({ atMs: interval.startMs, delta: 1 });
          sweep.push({ atMs: interval.expandedEndMs, delta: -1 });
        }
        // Ends before starts at the same instant (half-open).
        sweep.sort((a, b) => a.atMs - b.atMs || a.delta - b.delta);
        let concurrent = 0;
        let max = 0;
        for (const event of sweep) {
          concurrent += event.delta;
          if (concurrent > max) max = concurrent;
        }
        return max;
      };
      const operativesRequired = maxConcurrency(component.members);
      const maxConcurrentBlockers = maxConcurrency(componentExisting);
      const assignmentFeasible = operativesRequired <= operatives;
      // Pure overlap saturation is the capacity/slot-conflict guard's
      // specific block (HOLD_SLOT_CONFLICT), not a travel failure:
      // the travel gate fails on assignment only when travel
      // blockers are what make it infeasible (Matrix mixed case:
      // overlapping alone leaves an operative, overlap + too-close
      // does not).
      const overlapSweep = [];
      for (const interval of blockers) {
        if (interval.endMs <= startMs || interval.startMs >= thisEndMs) continue;
        overlapSweep.push({ atMs: Math.max(interval.startMs, startMs), delta: 1 });
        overlapSweep.push({ atMs: Math.min(interval.endMs, thisEndMs), delta: -1 });
      }
      overlapSweep.sort((a, b) => a.atMs - b.atMs || a.delta - b.delta);
      let concurrentOverlapping = 0;
      let maxConcurrentOverlapping = 0;
      for (const event of overlapSweep) {
        concurrentOverlapping += event.delta;
        if (concurrentOverlapping > maxConcurrentOverlapping) {
          maxConcurrentOverlapping = concurrentOverlapping;
        }
      }
      const travelAssignmentFeasible =
        assignmentFeasible || maxConcurrentOverlapping >= operatives;
      travelDetail = {
        durationSeconds: eta.durationSeconds,
        bufferMinutes,
        requiredGapMinutes: requiredMinutes,
        operatives,
        tooCloseBefore: tooCloseBefore.length,
        tooCloseAfter: tooCloseAfter.length,
        overlapping: overlapping.length,
        blockingBookings: blockers.map((interval) => ({
          startsAt: new Date(interval.startMs).toISOString(),
          endsAt: new Date(interval.endMs).toISOString(),
          relation:
            interval.endMs <= startMs
              ? 'too-close-before'
              : interval.startMs >= thisEndMs
                ? 'too-close-after'
                : 'overlapping',
        })),
        maxConcurrentBlockers,
        maxConcurrentOverlapping,
        // Round 8 evidence: every existing booking in the
        // candidate's expanded-interval component (direct blockers
        // plus bookings chained to them by too-small gaps), and
        // the operative count a feasible assignment would need.
        assignmentComponentBookings: componentExisting.map((interval) => ({
          startsAt: new Date(interval.startMs).toISOString(),
          endsAt: new Date(interval.endMs).toISOString(),
          relation:
            interval.endMs <= startMs
              ? startMs - interval.endMs < requiredGapMs
                ? 'too-close-before'
                : 'chained-before'
              : interval.startMs >= thisEndMs
                ? interval.startMs - thisEndMs < requiredGapMs
                  ? 'too-close-after'
                  : 'chained-after'
                : 'overlapping',
        })),
        operativesRequired,
        assignmentFeasible,
        travelAssignmentFeasible,
      };
      const reachableFromNow = nowMs + travelMs + bufferMs <= startMs;
      gates.travelFeasible = reachableFromNow && travelAssignmentFeasible;
      if (!reachableFromNow) {
        reasons.push('Travel time plus your buffer does not fit before that appointment time.');
      }
      if (tooCloseBefore.length >= operatives) {
        const previous = tooCloseBefore[0];
        const gapMinutes = Math.floor((startMs - previous.endMs) / 60_000);
        reasons.push(
          `Not enough travel gap before this job: the previous booked job ends ` +
            `${new Date(previous.endMs).toISOString()} and this job starts ` +
            `${new Date(startMs).toISOString()} (${gapMinutes} minute(s) apart), but ` +
            `travel (${travelMinutes} min) plus your buffer (${bufferMinutes} min) ` +
            `needs ${requiredMinutes} minutes with ${operatives} operative(s). ` +
            'Move this job later, move or cancel the previous job, or add an ' +
            'operative in Settings; nothing was sent.',
        );
      }
      if (tooCloseAfter.length >= operatives) {
        const next = tooCloseAfter[0];
        const gapMinutes = Math.floor((next.startMs - thisEndMs) / 60_000);
        reasons.push(
          `Not enough travel gap after this job: this job ends ` +
            `${new Date(thisEndMs).toISOString()} and the next booked job starts ` +
            `${new Date(next.startMs).toISOString()} (${gapMinutes} minute(s) apart), but ` +
            `travel (${travelMinutes} min) plus your buffer (${bufferMinutes} min) ` +
            `needs ${requiredMinutes} minutes with ${operatives} operative(s). ` +
            'Move this job earlier, move or cancel the next job, or add an ' +
            'operative in Settings; nothing was sent.',
        );
      }
      if (!travelAssignmentFeasible) {
        // No feasible assignment of existing bookings + candidate to
        // the operative count, enforcing the required gap between
        // existing jobs too. This reason always accompanies the
        // failed travel gate, so gate and reasons never disagree.
        const list = travelDetail.assignmentComponentBookings
          .map((b) => `${b.startsAt}..${b.endsAt} (${b.relation})`)
          .join(', ');
        reasons.push(
          `No operative can cover this job with the required travel gap ` +
            `(${requiredMinutes} minutes: travel ${travelMinutes} min plus ` +
            `buffer ${bufferMinutes} min) on both sides: the booked jobs ` +
            `${list} and this job together need ${operativesRequired} ` +
            `operative(s) once the gap between booked jobs is enforced, ` +
            `but only ${operatives} operative(s) are configured. Move ` +
            'this job, move or cancel a blocking job, or add an ' +
            'operative in Settings; nothing was sent.',
        );
      }
    }
  } else {
    reasons.push('No travel time proven yet (no origin/route), so the travel gap cannot be checked.');
  }

  return { gates, reasons, travelDetail };
}
