/**
 * Dispatch orchestration (APEX-001/002/005/025/026/029/030) — local slice.
 *
 * One entry point for a spoken or typed job:
 *   intake (manual text or editable voice transcript)
 *   -> appointment validation (APEX-029: missing/invalid/past time goes
 *      to the hold branch — quote logged Hold/Pending Review, NO Maps
 *      call, NO Calendar effect, actionable reason returned)
 *   -> geocode + route/ETA via the injected ETA service (APEX-022–025;
 *      fixture provider in development/tests only, Google adapter only
 *      after founder billing approval; ETA failure is honest, never
 *      invented, and the routing log records what was actually
 *      attempted — APEX-025/027 round 4)
 *   -> service-area / hours / capacity / travel-gap gates (APEX-026;
 *      a failed gate creates a provisional hold carrying its gate
 *      evidence, never a booking; confirm rechecks current evidence)
 *   -> quote created Pending Review, always (APEX-008). Dispatch never
 *      sends anything to the customer and never auto-confirms; it only
 *      reports auto-confirm eligibility for the gated live path.
 *   -> Make quote-log payload enqueued to the persisted outbox
 *      (APEX-006/027) for the outbox worker; nothing is delivered here.
 *
 * Composition (APEX-014/022/052 round 4): service, store, dispatch and
 * ETA provider must belong to ONE verified environment. The service
 * must name that environment, the ETA service must be a branded
 * createEtaService result for the same environment (a hand-rolled
 * wrapper is refused), and production additionally requires encrypted
 * persistent storage, production service configuration and a
 * google-maps provider — a development fixture can never serve a
 * production dispatch, however it is wrapped.
 *
 * Duplicate detection (APEX-030 round 4): the account+intake_key
 * identity is durably RESERVED in its own transaction before any
 * quote exists, then quote + hold + outbox + registry completion
 * commit in ONE serialised transaction (ApexService.commitDispatch).
 * Two DispatchService instances sharing one store, a same-key retry
 * after an interruption, and a retry after restart therefore produce
 * exactly one quote/hold/outbox entry; the loser/retry reconciles to
 * the original dispatch. A different key is a legitimate new job.
 */
import { evaluateAutoConfirm } from '../../../core/src/quote.js';
import { ApexError } from '../auth/errors.js';
import { Environment, resolveEffectiveEnvironment } from '../feature-flags.js';
import {
  buildMakeQuoteLogPayload,
  normalizeDispatchIntake,
} from '../integrations/contracts.js';
import { etaServiceConfiguration } from '../routing/eta-service.js';
import { apexServiceStore, validateAppointment } from './apex-service.js';
import { evaluateDispatchGates } from './booking-gates.js';

export { evaluateDispatchGates };

const INTAKE_KEY_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{7,127}$/;

// Internal composition registry (not exported from the package index):
// maps a real DispatchService to the exact service/store/ETA service
// and verified environment it was composed with, so the HTTP handler
// and application factory can refuse mismatched/fixture compositions.
const dispatchMeta = new WeakMap();
export function dispatchConfiguration(dispatchService) {
  if (
    dispatchService === null ||
    (typeof dispatchService !== 'object' && typeof dispatchService !== 'function')
  ) {
    return null;
  }
  return dispatchMeta.get(dispatchService) ?? null;
}

// Round 5 (APEX-030/025/027): in-process single-flight for routing
// work, keyed by store identity then account+intake_key, so concurrent
// same-key submissions — including through two DispatchService
// instances sharing one store in this process — run at most one
// geocode+route sequence; the loser waits, then reconciles to the
// completed dispatch with no extra provider call. This does NOT span
// processes: two processes sharing one store can still both route
// before either commits (the durable reservation/commit still yields
// exactly one quote/hold/outbox, and a recorded routing outcome is
// reused on resume). Multi-process single-flight needs a store-level
// lease/lock in the production persistence layer — not claimed here.
const dispatchInFlight = new WeakMap(); // store -> Map<registryKey, Promise>
function inFlightFor(store) {
  let map = dispatchInFlight.get(store);
  if (!map) {
    map = new Map();
    dispatchInFlight.set(store, map);
  }
  return map;
}

function fail(code, message, status = 422) {
  throw new ApexError(code, message, { status });
}

function unsafeConfig(message) {
  return new ApexError('UNSAFE_CONFIGURATION', message, { status: 500 });
}

/** Routing outcomes are recorded durably on the reservation (round 5);
 * keep only JSON-safe evidence (Dates become ISO strings). */
function serializeRouting(routing) {
  return JSON.parse(
    JSON.stringify(routing, (key, value) =>
      value instanceof Date ? value.toISOString() : value,
    ),
  );
}

export class DispatchService {
  #service;
  #store;
  #etaService;
  #now;
  #environment;
  #configuration;

  constructor(options = {}) {
    if (options === null || typeof options !== 'object' || Array.isArray(options)) {
      throw unsafeConfig('DispatchService options must be an object.');
    }
    for (const key of Object.keys(options)) {
      if (!['service', 'store', 'etaService', 'now', 'environment'].includes(key)) {
        throw unsafeConfig(
          `Unknown DispatchService option "${key}"; refusing to ignore configuration.`,
        );
      }
    }
    const {
      service,
      store,
      etaService = null,
      now = () => new Date(),
      environment = undefined,
    } = options;
    if (!service || typeof service.createQuoteRecord !== 'function') {
      throw new TypeError('DispatchService requires an ApexService.');
    }
    if (!store || typeof store.transact !== 'function' || typeof store.read !== 'function') {
      throw new TypeError('DispatchService requires the secure store (shared with ApexService).');
    }
    if (typeof now !== 'function') {
      throw unsafeConfig('now must be a function.');
    }
    // The dispatch store must be the very store the service persists
    // to; otherwise reservation/quote/hold/outbox cannot commit
    // atomically together.
    const serviceStore = apexServiceStore(service);
    if (serviceStore === null) {
      throw unsafeConfig(
        'DispatchService requires a real ApexService (verified composition); refusing an unverified service object.',
      );
    }
    if (serviceStore !== store) {
      throw unsafeConfig(
        'DispatchService store does not match the ApexService store; compose dispatch on the same store so intake commits atomically.',
      );
    }
    const etaMeta = etaService === null ? null : etaServiceConfiguration(etaService);
    if (etaService !== null && etaMeta === null) {
      throw unsafeConfig(
        'etaService must come from createEtaService (verified environment/provider); hand-rolled or wrapped providers are refused.',
      );
    }
    const serviceConfig = service.configuration;
    const serviceEnvironment = serviceConfig?.environment ?? null;
    // One verified environment: explicit option wins, then the ETA
    // service's, then the service's, then the production-safe default.
    const effectiveEnvironment =
      environment !== undefined
        ? resolveEffectiveEnvironment({ environment })
        : (etaMeta?.environment ??
          serviceEnvironment ??
          resolveEffectiveEnvironment({}));
    if (serviceEnvironment === null) {
      throw unsafeConfig(
        'DispatchService requires an ApexService that names its environment; compose service, store, dispatch and provider under one verified environment.',
      );
    }
    if (serviceEnvironment !== effectiveEnvironment) {
      throw unsafeConfig(
        `Environment mismatch: dispatch is "${effectiveEnvironment}" but the service is "${serviceEnvironment}". Compose both for the same environment; refusing to start.`,
      );
    }
    if (etaMeta && etaMeta.environment !== effectiveEnvironment) {
      throw unsafeConfig(
        `Environment mismatch: dispatch is "${effectiveEnvironment}" but the ETA service is "${etaMeta.environment}"` +
          (etaMeta.isFixtureProvider ? ' (development fixture provider)' : '') +
          '. A fixture/mismatched provider can never serve another environment; refusing to start.',
      );
    }
    if (effectiveEnvironment === Environment.PRODUCTION) {
      if (etaMeta && (etaMeta.isFixtureProvider || etaMeta.providerKind !== 'google-maps')) {
        throw unsafeConfig(
          'Production dispatch requires the Google Maps ETA provider; fixture/unverified routing is refused.',
        );
      }
      const productionSafe =
        store.persistentEncrypted === true &&
        serviceConfig?.storePersistentEncrypted === true &&
        Number.isInteger(serviceConfig?.scryptN) &&
        serviceConfig.scryptN >= 32768 &&
        Number.isInteger(serviceConfig?.loginRateLimit?.maxAttempts) &&
        serviceConfig.loginRateLimit.maxAttempts <= 10 &&
        Number.isFinite(serviceConfig?.loginRateLimit?.windowMs) &&
        serviceConfig.loginRateLimit.windowMs >= 60 * 1000;
      if (!productionSafe) {
        throw unsafeConfig(
          'Production dispatch requires a production-configured service on encrypted persistent storage (never in-memory, scrypt N>=32768, strict login rate limiting); refusing to start.',
        );
      }
    }
    this.#service = service;
    this.#store = store;
    this.#etaService = etaService;
    this.#now = now;
    this.#environment = effectiveEnvironment;
    this.#configuration = Object.freeze({
      environment: effectiveEnvironment,
      etaConfigured: etaService !== null,
      etaProviderKind: etaMeta?.providerKind ?? null,
      etaIsFixtureProvider: etaMeta?.isFixtureProvider === true,
      storePersistentEncrypted: store.persistentEncrypted === true,
      serviceEnvironment,
    });
    dispatchMeta.set(
      this,
      Object.freeze({
        service,
        store,
        etaService,
        environment: effectiveEnvironment,
        configuration: this.#configuration,
      }),
    );
  }

  get environment() {
    return this.#environment;
  }

  /** Non-secret composition summary for handler/factory checks. */
  get configuration() {
    return this.#configuration;
  }

  async submitDispatch(principal, input = {}) {
    if (!principal?.accountId) fail('UNAUTHICATED', 'Sign in first.', 401);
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
    const registryKey = `${principal.accountId}:${intakeKey}`;
    const inFlight = inFlightFor(this.#store);
    const leader = inFlight.get(registryKey);
    if (leader) {
      // Concurrent same-key submission: wait for the leader, then run
      // the normal path, which reconciles to the completed dispatch
      // (or resumes the reservation if the leader was interrupted)
      // without a second routing sequence.
      try {
        await leader;
      } catch {
        // Leader failed/interrupted: fall through and resume.
      }
      return this.submitDispatch(principal, input);
    }
    const work = this.#submitDispatchOnce(principal, input, intakeKey, registryKey);
    inFlight.set(registryKey, work);
    try {
      return await work;
    } finally {
      if (inFlight.get(registryKey) === work) inFlight.delete(registryKey);
    }
  }

  async #submitDispatchOnce(principal, input, intakeKey, registryKey) {
    const intake = normalizeDispatchIntake(input);
    const quoteInput = {
      customer: input.customer ?? {},
      job: {
        trade: input.job?.trade,
        summary: intake.summary,
        siteAddress: input.job?.siteAddress,
        sitePostcode: input.job?.sitePostcode,
        appointmentAt: input.job?.appointmentAt ?? input.appointmentAt,
        appointmentTimeZone:
          input.job?.appointmentTimeZone ??
          input.job?.timeZone ??
          input.appointmentTimeZone,
        photoFilename: input.job?.photoFilename,
      },
      lines: Array.isArray(input.lines) ? input.lines : [],
    };
    // Validate before reserving so a malformed submission cannot leave
    // a poisoned reservation; a corrected same-key retry still works.
    this.#service.validateQuoteInput(quoteInput);

    // Durable reservation of the unique account+intake identity. A
    // completed identity reconciles immediately; a reserved identity
    // (interruption/restart/concurrent instance) resumes from the
    // STORED submission, never from a possibly-different retry body.
    const reservation = await this.#service.reserveDispatch(principal, {
      registryKey,
      intakeKey,
      reservation: {
        source: intake.source,
        quoteInput,
        origin: input.origin ?? null,
        originAddress: input.originAddress ?? null,
        customer: input.customer ?? {},
      },
    });
    if (reservation.status === 'completed') {
      return { duplicate: true, reconciled: true, dispatch: reservation.dispatch };
    }
    const stored = reservation.reservation;
    const storedInput = {
      customer: stored.customer ?? {},
      job: stored.quoteInput.job ?? {},
      origin: stored.origin ?? null,
      originAddress: stored.originAddress ?? null,
    };
    // Round 5: reuse a durably recorded routing outcome on resume
    // (interruption after routing, restart, another instance) instead
    // of calling the provider again for the same intake; otherwise
    // route once and record the outcome before committing, so a
    // commit interruption still resumes without a second provider
    // sequence. A crash DURING the provider call itself cannot be
    // recorded and a retry may re-call — stated honestly in docs.
    let routing = stored.routing ?? null;
    if (!routing) {
      routing = await this.#route(storedInput);
      const recorded = await this.#service.recordDispatchRouting(principal, {
        registryKey,
        routing: serializeRouting(routing),
      });
      if (recorded === null) {
        // Completed by a racing writer while we routed: reconcile.
        const done = await this.#service.reserveDispatch(principal, {
          registryKey,
          intakeKey,
          reservation: { source: stored.source },
        });
        if (done.status === 'completed') {
          return { duplicate: true, reconciled: true, dispatch: done.dispatch };
        }
      } else {
        routing = recorded;
      }
    }
    const committed = await this.#service.commitDispatch(principal, {
      registryKey,
      intakeKey,
      finalize: ({ quote, appointment, settings, existingAppointmentStartsAt }) =>
        this.#planCommit({
          principal,
          intakeKey,
          source: stored.source,
          storedInput,
          appointment,
          settings,
          existingAppointmentStartsAt,
          routing,
          quote,
        }),
    });
    return committed;
  }

  /**
   * Geocode + ETA with an honest routing log (APEX-025/027, round 5):
   * records what was ACTUALLY attempted externally and each stage's
   * outcome. `attempted`/`externalAttempted` and the per-stage
   * `*Attempted` flags are true only on an actual provider attempt;
   * a cache hit (`cached: true` from the adapter) is recorded as
   * `cacheHit`/`*CacheHit` with stage outcome 'cache-hit' and is NOT
   * an external attempt; validation/no-key refusals
   * (providerAttempted: false) attempt nothing. Overall outcome is
   * 'cache-hit' only when routing succeeded with no external attempt.
   * Invalid appointment, unconfigured routing and missing
   * origin/destination attempt nothing; a failed geocode attempts no
   * route; a failed route keeps the successful geocode.
   */
  async #route(storedInput) {
    const jobInput = storedInput.job ?? {};
    const appointment = validateAppointment(jobInput.appointmentAt, {
      now: this.#now(),
      timeZone: jobInput.appointmentTimeZone ?? null,
    });
    const log = {
      attempted: false,
      externalAttempted: false,
      cacheHit: false,
      outcome: 'not-attempted',
      provider: null,
      reasonCode: null,
      geocodeAttempted: false,
      geocodeCacheHit: false,
      geocodeOutcome: 'not-attempted',
      routeAttempted: false,
      routeCacheHit: false,
      routeOutcome: 'not-attempted',
    };
    const syncAttempted = () => {
      log.attempted = log.geocodeAttempted || log.routeAttempted;
      log.externalAttempted = log.attempted;
      log.cacheHit = log.geocodeCacheHit || log.routeCacheHit;
    };
    if (!appointment.valid) {
      // APEX-029: invalid/missing/past appointment => NO Maps call.
      log.reasonCode = appointment.issues[0]?.code ?? 'APPOINTMENT_INVALID';
      return { appointment, eta: null, geocode: null, etaIssue: null, routingLog: log };
    }
    const origin =
      storedInput.origin ??
      (storedInput.originAddress ? { address: storedInput.originAddress } : null);
    const destinationAddress = [jobInput.siteAddress, jobInput.sitePostcode]
      .filter(Boolean)
      .join(', ');
    if (!this.#etaService) {
      log.reasonCode = 'ROUTING_NOT_CONFIGURED';
      return {
        appointment,
        eta: null,
        geocode: null,
        etaIssue: {
          code: 'ROUTING_NOT_CONFIGURED',
          message:
            'Maps routing is not switched on yet, so no travel time is shown. Nothing has been invented.',
        },
        routingLog: log,
      };
    }
    if (!origin || !destinationAddress) {
      log.reasonCode = 'ROUTE_INPUT_MISSING';
      return {
        appointment,
        eta: null,
        geocode: null,
        etaIssue: {
          code: 'ROUTE_INPUT_MISSING',
          message: 'Add a base/previous-job address and the site address to get travel time.',
        },
        routingLog: log,
      };
    }
    let geocode = null;
    try {
      geocode = await this.#etaService.geocode(destinationAddress);
      if (geocode?.cached === true) {
        log.geocodeCacheHit = true;
        log.geocodeOutcome = 'cache-hit';
      } else {
        log.geocodeAttempted = true;
        log.geocodeOutcome = 'succeeded';
      }
      log.provider = geocode?.provider ?? log.provider;
    } catch (error) {
      // Validation/no-key refusal: no external attempt was made.
      log.geocodeAttempted = error?.providerAttempted !== false;
      log.geocodeOutcome = 'failed';
      log.outcome = 'failed';
      log.reasonCode = error?.code ?? 'ROUTING_FAILED';
      syncAttempted();
      return {
        appointment,
        eta: null,
        geocode: null,
        etaIssue: {
          code: log.reasonCode,
          message:
            'Travel time could not be worked out for that address. Check the site address; no ETA has been invented.',
        },
        routingLog: log,
      };
    }
    syncAttempted();
    try {
      const eta = await this.#etaService.getRouteEta({
        origin,
        destination: geocode?.location
          ? { lat: geocode.location.lat, lng: geocode.location.lng }
          : { address: destinationAddress },
        departureTime: this.#now(),
      });
      if (eta?.cached === true) {
        log.routeCacheHit = true;
        log.routeOutcome = 'cache-hit';
      } else {
        log.routeAttempted = true;
        log.routeOutcome = 'succeeded';
      }
      syncAttempted();
      log.outcome = log.attempted ? 'succeeded' : 'cache-hit';
      log.provider = eta?.provider ?? log.provider;
      return { appointment, eta, geocode, etaIssue: null, routingLog: log };
    } catch (error) {
      log.routeAttempted = error?.providerAttempted !== false;
      log.routeOutcome = 'failed';
      log.outcome = 'failed';
      log.reasonCode = error?.code ?? 'ROUTING_FAILED';
      syncAttempted();
      return {
        appointment,
        eta: null,
        geocode,
        etaIssue: {
          code: log.reasonCode,
          message:
            'Travel time could not be worked out for that address. Check the site address; no ETA has been invented.',
        },
        routingLog: log,
      };
    }
  }

  /** Build the atomic commit plan inside the store transaction. */
  #planCommit({
    principal,
    intakeKey,
    source,
    storedInput,
    appointment,
    settings,
    existingAppointmentStartsAt,
    routing,
    quote,
  }) {
    const { eta, geocode, etaIssue, routingLog } = routing;
    const branch = appointment.valid ? 'pending-review' : 'hold';
    const gateResult = appointment.valid
      ? evaluateDispatchGates({
          settings,
          appointment,
          sitePostcode: storedInput.job?.sitePostcode,
          eta,
          existingAppointmentStartsAt,
          customer: storedInput.customer ?? {},
          now: this.#now(),
        })
      : { gates: null, reasons: appointment.issues.map((issue) => issue.message) };
    const gatesPass =
      gateResult.gates !== null &&
      Object.entries(gateResult.gates)
        .filter(([name]) => name !== 'autoConfirmEnabled')
        .every(([, value]) => value === true);
    let holdPlan = null;
    if (appointment.valid && !gatesPass) {
      const slotMinutes = settings?.schedule?.slotDurationMinutes ?? 60;
      const startsAt = appointment.startsAt;
      const endsAt = new Date(Date.parse(startsAt) + slotMinutes * 60_000).toISOString();
      holdPlan = {
        slot: { startsAt, endsAt },
        idempotencyKey: `dispatch-hold-${intakeKey}`.slice(0, 128),
        // Evidence confirm will recheck against current settings/slot.
        gateSnapshot: {
          source: 'dispatch',
          gates: gateResult.gates,
          gateReasons: gateResult.reasons,
          sitePostcode: storedInput.job?.sitePostcode ?? null,
          appointmentTimeZone: appointment.timeZone ?? null,
          eta: eta
            ? {
                provider: eta.provider ?? null,
                durationSeconds: eta.durationSeconds,
                departureTime: eta.departureTime ?? null,
                estimatedArrivalTime: eta.estimatedArrivalTime ?? null,
              }
            : null,
          etaIssueCode: etaIssue?.code ?? null,
          evaluatedAt: this.#now().toISOString(),
        },
      };
    }
    const autoConfirm = appointment.valid
      ? evaluateAutoConfirm({ status: quote.status, lines: quote.lines }, gateResult.gates ?? {})
      : { eligible: false, reasons: gateResult.reasons };
    const payload = buildMakeQuoteLogPayload({
      quote,
      intakeKey,
      branch,
      appointmentIssues: appointment.issues,
      routingLog,
    });
    return {
      // Round 5: recorded on the quote at commit so manual/legacy
      // holds confirm against this same travel evidence.
      travelEvidence: eta
        ? {
            provider: eta.provider ?? null,
            durationSeconds: eta.durationSeconds,
            departureTime: eta.departureTime ?? null,
            estimatedArrivalTime: eta.estimatedArrivalTime ?? null,
            evaluatedAt: this.#now().toISOString(),
          }
        : null,
      hold: holdPlan,
      outbox: {
        dedupeKey: `make-quote-log:${principal.accountId}:${intakeKey}`,
        kind: 'make-quote-log',
        payload,
      },
      buildResult: ({ quote: committedQuote, hold, outboxId }) => ({
        intakeKey,
        source,
        branch,
        quote: committedQuote,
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
        routing: routingLog,
        gates: gateResult.gates,
        gateReasons: gateResult.reasons,
        hold,
        autoConfirmEligible: autoConfirm.eligible,
        autoConfirmReasons: autoConfirm.reasons,
        // Dispatch itself never sends/confirms/books anything.
        customerSend: false,
        calendarEvent: false,
        // Round 5: true only on an actual external provider attempt;
        // a cache hit is reported separately, never as a Maps call.
        mapsCallMade: routingLog.attempted === true,
        routingCacheHit: routingLog.cacheHit === true,
        outbox: { id: outboxId, kind: 'make-quote-log', status: 'pending' },
      }),
    };
  }
}
