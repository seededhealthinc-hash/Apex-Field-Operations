/**
 * Dispatch orchestration (APEX-001/002/005/025/026/029/030) — local slice.
 *
 * One entry point for a spoken or typed job:
 *   intake (manual text or editable voice transcript)
 *   -> appointment validation (APEX-029: missing/invalid/past time goes
 *      to the hold branch — quote logged Hold/Pending Review, NO Maps
 *      call, NO Calendar effect, actionable reason returned)
 *   -> geocode + route/ETA via the injected ETA service (APEX-022–025;
 *      fixture provider in tests, Google adapter only after founder
 *      billing approval; ETA failure is honest, never invented)
 *   -> service-area / hours / capacity / travel-gap gates (APEX-026;
 *      a failed gate creates a provisional hold, never a booking)
 *   -> quote created Pending Review, always (APEX-008). Dispatch never
 *      sends anything to the customer and never auto-confirms; it only
 *      reports auto-confirm eligibility for the gated live path.
 *   -> Make quote-log payload enqueued to the persisted outbox
 *      (APEX-006/027) for the outbox worker; nothing is delivered here.
 *
 * Duplicate detection (APEX-030): the client intake_key is persisted
 * per account. A retry/double-submit with the same key returns the
 * original dispatch — no second quote, no second Maps call, no second
 * outbox entry. A different key is a legitimate new job.
 */
import { randomUUID } from 'node:crypto';
import { evaluateAutoConfirm } from '../../../core/src/quote.js';
import { ApexError } from '../auth/errors.js';
import {
  buildMakeQuoteLogPayload,
  normalizeDispatchIntake,
} from '../integrations/contracts.js';
import { validateAppointment } from './apex-service.js';

const INTAKE_KEY_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{7,127}$/;

function fail(code, message, status = 422) {
  throw new ApexError(code, message, { status });
}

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
    hourCycle: 'h23',
  }).formatToParts(new Date(instantMs));
  const get = (type) => parts.find((part) => part.type === type)?.value;
  const weekday = { Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 7 }[get('weekday')];
  return {
    weekday,
    dateKey: `${get('year')}-${get('month')}-${get('day')}`,
    minutes: Number(get('hour')) * 60 + Number(get('minute')),
  };
}

function timeToMinutes(value) {
  const match = typeof value === 'string' ? /^([01]\d|2[0-3]):([0-5]\d)$/.exec(value) : null;
  return match ? Number(match[1]) * 60 + Number(match[2]) : null;
}

/**
 * Booking gates (APEX-026). Pure: settings + appointment + ETA + the
 * account's existing appointment instants in, named gate results out.
 * Unknown is never treated as pass: no settings, or a centre+radius
 * area with no distance evidence, fails closed to a hold.
 */
export function evaluateDispatchGates({
  settings = null,
  appointment,
  sitePostcode = null,
  eta = null,
  existingAppointmentStartsAt = [],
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
  gates.scheduleAvailable =
    Array.isArray(schedule.workingDays) &&
    schedule.workingDays.includes(local.weekday) &&
    startMinute !== null &&
    endMinute !== null &&
    local.minutes >= startMinute &&
    local.minutes + slotMinutes <= endMinute;
  if (!gates.scheduleAvailable) {
    reasons.push('That appointment is outside your working days/hours, or the slot would run past your finish time.');
  }

  const capacity = settings.capacity ?? {};
  const sameDay = existingAppointmentStartsAt.filter((iso) => {
    const ms = Date.parse(iso);
    return Number.isFinite(ms) && localParts(ms, appointment.timeZone).dateKey === local.dateKey;
  });
  const overlapping = existingAppointmentStartsAt.filter((iso) => {
    const ms = Date.parse(iso);
    return Number.isFinite(ms) && Math.abs(ms - startMs) < slotMinutes * 60_000;
  });
  gates.capacityAvailable =
    Number.isInteger(capacity.maxJobsPerDay) &&
    sameDay.length < capacity.maxJobsPerDay &&
    overlapping.length < (capacity.maxConcurrentJobs ?? capacity.maxOperatives ?? 1);
  if (!gates.capacityAvailable) {
    reasons.push('No capacity left that day/at that time under your Settings limits.');
  }

  if (eta && Number.isFinite(eta.durationSeconds)) {
    const bufferMs = (schedule.bufferMinutes ?? 0) * 60_000;
    gates.travelFeasible = now.getTime() + eta.durationSeconds * 1000 + bufferMs <= startMs;
    if (!gates.travelFeasible) {
      reasons.push('Travel time plus your buffer does not fit before that appointment time.');
    }
  } else {
    reasons.push('No travel time proven yet (no origin/route), so the travel gap cannot be checked.');
  }

  return { gates, reasons };
}

export class DispatchService {
  #service;
  #store;
  #etaService;
  #now;
  #locks = new Map();

  constructor({ service, store, etaService = null, now = () => new Date() } = {}) {
    if (!service || typeof service.createQuoteRecord !== 'function') {
      throw new TypeError('DispatchService requires an ApexService.');
    }
    if (!store || typeof store.transact !== 'function' || typeof store.read !== 'function') {
      throw new TypeError('DispatchService requires the secure store (shared with ApexService).');
    }
    if (etaService !== null && typeof etaService.getRouteEta !== 'function') {
      throw new TypeError('etaService must come from createEtaService (getRouteEta/geocode).');
    }
    this.#service = service;
    this.#store = store;
    this.#etaService = etaService;
    this.#now = now;
  }

  async #withLock(key, fn) {
    const prior = this.#locks.get(key) ?? Promise.resolve();
    let release;
    const current = new Promise((resolve) => { release = resolve; });
    this.#locks.set(key, prior.then(() => current));
    await prior;
    try {
      return await fn();
    } finally {
      release();
    }
  }

  async submitDispatch(principal, input = {}) {
    if (!principal?.accountId) fail('UNAUTHENTICATED', 'Sign in first.', 401);
    if (input === null || typeof input !== 'object' || Array.isArray(input)) {
      fail('INVALID_INPUT', 'Dispatch must be an object.');
    }
    const intakeKey = input.intakeKey ?? input.intake_key;
    if (typeof intakeKey !== 'string' || !INTAKE_KEY_RE.test(intakeKey)) {
      fail(
        'INTAKE_KEY_REQUIRED',
        'Every dispatch needs an intake_key (8-128 letters/numbers/-/_) so a retry or double-tap can never create the job twice.',
      );
    }
    const intake = normalizeDispatchIntake(input);
    const registryKey = `${principal.accountId}:${intakeKey}`;
    return this.#withLock(registryKey, async () => {
      const existing = await this.#store.read(
        (state) => state.dispatches?.[registryKey] ?? null,
      );
      if (existing) {
        return { duplicate: true, reconciled: true, dispatch: structuredClone(existing.result) };
      }
      const result = await this.#submitOnce(principal, input, intake, intakeKey);
      await this.#store.transact((state) => {
        state.dispatches ??= {};
        state.dispatches[registryKey] = {
          accountId: principal.accountId,
          intakeKey,
          quoteId: result.quote.id,
          branch: result.branch,
          createdAt: this.#now().toISOString(),
          result: structuredClone(result),
        };
      });
      return { duplicate: false, dispatch: result };
    });
  }

  async #submitOnce(principal, input, intake, intakeKey) {
    const jobInput = input.job ?? {};
    const appointment = validateAppointment(jobInput.appointmentAt ?? input.appointmentAt, {
      now: this.#now(),
      timeZone: jobInput.appointmentTimeZone ?? jobInput.timeZone ?? input.appointmentTimeZone ?? null,
    });
    const branch = appointment.valid ? 'pending-review' : 'hold';

    // APEX-029: invalid/missing/past appointment => NO Maps call at all.
    let eta = null;
    let geocode = null;
    let etaIssue = null;
    if (appointment.valid) {
      const origin = input.origin ?? (input.originAddress ? { address: input.originAddress } : null);
      const destinationAddress = [jobInput.siteAddress, jobInput.sitePostcode]
        .filter(Boolean)
        .join(', ');
      if (!this.#etaService) {
        etaIssue = { code: 'ROUTING_NOT_CONFIGURED', message: 'Maps routing is not switched on yet, so no travel time is shown. Nothing has been invented.' };
      } else if (!origin || !destinationAddress) {
        etaIssue = { code: 'ROUTE_INPUT_MISSING', message: 'Add a base/previous-job address and the site address to get travel time.' };
      } else {
        try {
          geocode = await this.#etaService.geocode(destinationAddress);
          eta = await this.#etaService.getRouteEta({
            origin,
            destination: geocode?.location
              ? { lat: geocode.location.lat, lng: geocode.location.lng }
              : { address: destinationAddress },
            departureTime: this.#now(),
          });
        } catch (error) {
          // Honest failure state (APEX-022/025): quote still lands in
          // Pending Review, ETA is null with the typed reason.
          eta = null;
          geocode = null;
          etaIssue = {
            code: error?.code ?? 'ROUTING_FAILED',
            message: 'Travel time could not be worked out for that address. Check the site address; no ETA has been invented.',
          };
        }
      }
    }

    const { quote } = await this.#service.createQuoteRecord(principal, {
      customer: input.customer ?? {},
      job: {
        trade: jobInput.trade,
        summary: intake.summary,
        siteAddress: jobInput.siteAddress,
        sitePostcode: jobInput.sitePostcode,
        appointmentAt: jobInput.appointmentAt ?? input.appointmentAt,
        appointmentTimeZone: jobInput.appointmentTimeZone ?? jobInput.timeZone ?? input.appointmentTimeZone,
        photoFilename: jobInput.photoFilename,
      },
      lines: Array.isArray(input.lines) ? input.lines : [],
    });

    const { settings } = await this.#service.getSettings(principal);
    const existingStarts = await this.#store.read((state) =>
      Object.values(state.quotes)
        .filter((record) => record.accountId === principal.accountId && record.id !== quote.id)
        .map((record) => record.appointment?.startsAt)
        .filter(Boolean),
    );
    const gateResult = appointment.valid
      ? evaluateDispatchGates({
          settings,
          appointment,
          sitePostcode: jobInput.sitePostcode,
          eta,
          existingAppointmentStartsAt: existingStarts,
          customer: input.customer ?? {},
          now: this.#now(),
        })
      : { gates: null, reasons: appointment.issues.map((issue) => issue.message) };

    // A gate failure on a valid appointment creates a provisional hold
    // (never a booking, never a customer message from dispatch).
    let hold = null;
    const gatesPass =
      gateResult.gates !== null &&
      Object.entries(gateResult.gates)
        .filter(([name]) => name !== 'autoConfirmEnabled')
        .every(([, value]) => value === true);
    if (appointment.valid && !gatesPass) {
      const slotMinutes = settings?.schedule?.slotDurationMinutes ?? 60;
      const startsAt = appointment.startsAt;
      const endsAt = new Date(Date.parse(startsAt) + slotMinutes * 60_000).toISOString();
      const created = await this.#service.createHoldRecord(principal, {
        quoteId: quote.id,
        slot: { startsAt, endsAt },
        idempotencyKey: `dispatch-hold-${intakeKey}`.slice(0, 128),
      });
      hold = created.hold;
    }

    const autoConfirm = appointment.valid
      ? evaluateAutoConfirm(
          { status: quote.status, lines: quote.lines },
          gateResult.gates ?? {},
        )
      : { eligible: false, reasons: gateResult.reasons };

    // Make quote-log enqueue (delivery is the outbox worker's job).
    const payload = buildMakeQuoteLogPayload({
      quote,
      intakeKey,
      branch,
      appointmentIssues: appointment.issues,
    });
    const outboxId = await this.#store.transact((state) => {
      const dedupeKey = `make-quote-log:${principal.accountId}:${intakeKey}`;
      const existingEntry = Object.values(state.outbox).find(
        (entry) => entry.dedupeKey === dedupeKey,
      );
      if (existingEntry) return existingEntry.id;
      const entry = {
        id: `out_${randomUUID()}`,
        accountId: principal.accountId,
        dedupeKey,
        kind: 'make-quote-log',
        entityId: quote.id,
        payload,
        status: 'pending',
        attempts: 0,
        createdAt: this.#now().toISOString(),
        lastAttemptAt: null,
        deliveredAt: null,
      };
      state.outbox[entry.id] = entry;
      return entry.id;
    });

    return {
      intakeKey,
      source: intake.source,
      branch,
      quote,
      appointment,
      eta: eta
        ? {
            provider: eta.provider,
            durationSeconds: eta.durationSeconds,
            staticDurationSeconds: eta.staticDurationSeconds,
            trafficDelaySeconds: eta.trafficDelaySeconds,
            distanceMeters: eta.distanceMeters,
            departureTime: eta.departureTime,
            estimatedArrivalTime: eta.estimatedArrivalTime,
            routeGeometry: eta.routeGeometry ?? null,
            attribution: eta.attribution ?? null,
          }
        : null,
      geocode: geocode
        ? {
            provider: geocode.provider,
            formattedAddress: geocode.formattedAddress ?? null,
            location: geocode.location ?? null,
            attribution: geocode.attribution ?? null,
          }
        : null,
      etaIssue,
      gates: gateResult.gates,
      gateReasons: gateResult.reasons,
      hold,
      autoConfirmEligible: autoConfirm.eligible,
      autoConfirmReasons: autoConfirm.reasons,
      // Dispatch itself never sends/confirms/books anything.
      customerSend: false,
      calendarEvent: false,
      mapsCallMade: branch !== 'hold' && this.#etaService !== null && etaIssue?.code !== 'ROUTE_INPUT_MISSING' && etaIssue?.code !== 'ROUTING_NOT_CONFIGURED',
      outbox: { id: outboxId, kind: 'make-quote-log', status: 'pending' },
    };
  }
}
