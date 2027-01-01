/**
 * Integration contracts (APEX-006/017/019/033/034/035) — local slice.
 *
 * Pure payload builders/validators for Make, ServiceM8, Xero and the
 * Levy & Loom payment route. Nothing here performs a network call,
 * holds a webhook URL/key/secret, or activates anything: every payload
 * is marked `live: false` / `activationRequired: true` where the real
 * scenario is OFF or founder-gated, and delivery only ever happens
 * through the outbox worker with an explicitly injected transport.
 *
 * Hard rules baked in:
 *  - A customer send payload can only be built for an Approved /
 *    Auto-confirmed quote. Pending Review / Change Requested / Rejected
 *    quotes throw — there is no code path that sends them.
 *  - ServiceM8 push and Xero draft only from an approved quote; Xero
 *    is DRAFT only, never sent, and range/variable/incomplete-price
 *    jobs produce no invoice at all (APEX-034).
 *  - Payments are Levy & Loom only, £495 setup + £79/month, no free
 *    plan, no discounts, Apex never holds customer money, never Stripe
 *    (APEX-035). A success page alone grants nothing: entitlement only
 *    follows a signature-verified callback with exact amount/currency.
 *  - No secret-shaped field (webhook URL, API key, token, password,
 *    Stripe reference) may appear anywhere in a built payload.
 */
import { APEX_PRICING, assertPaymentRoute } from '../../../core/src/pricing.js';
import { ApexError } from '../auth/errors.js';

export const MAKE_SCENARIOS = Object.freeze({
  coreQuote: '7717947',
  customerSend: '9388764',
  customerAutoReply: '8292591',
  // OFF today (filter fault). Contract only; activation is founder-gated.
  serviceM8Xero: '9046239',
});

export const INTEGRATION_ACTIVATION = Object.freeze({
  makeCoreQuote: Object.freeze({ live: false, activationRequired: true }),
  makeCustomerSend: Object.freeze({ live: false, activationRequired: true }),
  makeHolds: Object.freeze({ live: false, activationRequired: true }),
  serviceM8: Object.freeze({ live: false, activationRequired: true, scenarioState: 'OFF' }),
  xero: Object.freeze({ live: false, activationRequired: true, scenarioState: 'OFF', draftOnly: true }),
  levyAndLoom: Object.freeze({ live: false, activationRequired: true }),
  transcription: Object.freeze({ live: false, activationRequired: true }),
});

const SECRET_KEY_RE =
  /(webhook|api[-_]?key|secret|password|passwd|token|authorization|stripe|private[-_]?key)/i;

function fail(code, message, status = 422) {
  throw new ApexError(code, message, { status });
}

function requireObject(value, label) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    fail('INVALID_INPUT', `${label} must be an object.`);
  }
  return value;
}

/** Deep-scan: no secret-shaped key may ride in any integration payload. */
export function assertNoSecretsInPayload(value, path = 'payload') {
  if (value === null || typeof value !== 'object') return value;
  for (const [key, child] of Object.entries(value)) {
    if (SECRET_KEY_RE.test(key)) {
      fail(
        'SECRET_IN_PAYLOAD',
        `Refusing to build an integration payload containing "${path}.${key}": ` +
          'secrets and webhook URLs stay server-side and never travel in payloads.',
        500,
      );
    }
    assertNoSecretsInPayload(child, `${path}.${key}`);
  }
  return value;
}

function quoteStatusOf(quote) {
  return quote?.status ?? quote?.quote?.status ?? null;
}

function quoteIdOf(quote) {
  return quote?.id ?? quote?.quoteId ?? null;
}

function assertApproved(quote, what) {
  const status = quoteStatusOf(quote);
  if (!['Approved', 'Auto-confirmed'].includes(status)) {
    fail(
      'QUOTE_NOT_APPROVED',
      `${what} can only be built for an approved quote; this quote is ` +
        `"${String(status ?? 'unknown')}". Nothing is sent for a quote ` +
        'that has not been approved.',
      409,
    );
  }
}

/**
 * Make core / Sheet Quote Log payload (APEX-006/027/029). The branch
 * decides the logged status: a valid dispatch logs Pending Review; an
 * invalid/missing/past appointment logs Hold and must carry the
 * actionable appointment issues. Never carries a customer-send flag.
 */
export function buildMakeQuoteLogPayload({
  quote,
  intakeKey,
  branch,
  appointmentIssues = [],
  routingLog = null,
} = {}) {
  requireObject(quote, 'Quote');
  if (typeof intakeKey !== 'string' || intakeKey.trim() === '') {
    fail('INTAKE_KEY_REQUIRED', 'A Make quote-log payload needs the dispatch intake_key for duplicate detection.');
  }
  if (!['pending-review', 'hold'].includes(branch)) {
    fail('INVALID_INPUT', 'branch must be "pending-review" or "hold".');
  }
  let routing = null;
  if (routingLog !== null && routingLog !== undefined) {
    requireObject(routingLog, 'Routing log');
    // Round 5: attempted means an ACTUAL external provider attempt.
    // A cache hit (outcome 'cache-hit', cacheHit true) and a
    // validation/no-key refusal (outcome 'failed', attempted false)
    // are distinct from both a provider call and not-attempted.
    const outcomes = ['not-attempted', 'succeeded', 'failed', 'cache-hit'];
    if (
      typeof routingLog.attempted !== 'boolean' ||
      !outcomes.includes(routingLog.outcome) ||
      (routingLog.attempted === true &&
        !['succeeded', 'failed'].includes(routingLog.outcome)) ||
      (routingLog.outcome === 'cache-hit' && routingLog.attempted === true) ||
      (routingLog.outcome === 'succeeded' && routingLog.attempted === false)
    ) {
      fail(
        'ROUTING_LOG_INVALID',
        'Routing log must record attempted (actual external provider attempt) true/false with a consistent outcome (not-attempted/succeeded/failed/cache-hit).',
      );
    }
    routing = {
      attempted: routingLog.attempted,
      externalAttempted: routingLog.attempted,
      cacheHit: routingLog.cacheHit === true,
      outcome: routingLog.outcome,
      provider: typeof routingLog.provider === 'string' ? routingLog.provider : null,
      reasonCode: typeof routingLog.reasonCode === 'string' ? routingLog.reasonCode : null,
      geocodeAttempted: routingLog.geocodeAttempted === true,
      geocodeCacheHit: routingLog.geocodeCacheHit === true,
      geocodeOutcome: outcomes.includes(routingLog.geocodeOutcome)
        ? routingLog.geocodeOutcome
        : 'not-attempted',
      routeAttempted: routingLog.routeAttempted === true,
      routeCacheHit: routingLog.routeCacheHit === true,
      routeOutcome: outcomes.includes(routingLog.routeOutcome)
        ? routingLog.routeOutcome
        : 'not-attempted',
    };
  }
  const payload = {
    contract: 'apex.make.quote-log.v1',
    scenarioId: MAKE_SCENARIOS.coreQuote,
    ...INTEGRATION_ACTIVATION.makeCoreQuote,
    intake_key: intakeKey,
    quoteId: quoteIdOf(quote),
    // Sheet col K shape is APEX-{phone}-{timestamp} in the live log; the
    // local contract carries the stable quote id + intake_key instead of
    // inventing a phone/timestamp pair the server has not verified.
    status: branch === 'hold' ? 'Hold' : 'Pending Review',
    reviewStatus: 'Pending Review',
    customer: {
      name: quote.customer?.name ?? null,
      email: quote.customer?.email ?? null, // Sheet col P
      phone: quote.customer?.phone ?? null,
    },
    job: {
      trade: quote.job?.trade ?? null,
      summary: quote.job?.summary ?? null,
      siteAddress: quote.job?.siteAddress ?? null,
      sitePostcode: quote.job?.sitePostcode ?? null,
      appointmentAt: quote.job?.appointmentAt ?? null,
      appointmentTimeZone: quote.job?.appointmentTimeZone ?? null,
      photoFilename: quote.job?.photoFilename ?? null,
    },
    price: {
      isPriceComplete: quote.isPriceComplete === true,
      totalPence: quote.isPriceComplete === true ? (quote.totalPence ?? null) : null,
      currency: 'GBP',
    },
    appointmentIssues: structuredClone(appointmentIssues ?? []),
    customerSend: false,
    calendarEvent: false,
    // Rounds 4-5 (APEX-025/027): honest routing log. mapsCall records
    // whether a Maps/provider call was ACTUALLY attempted externally,
    // with the outcome — never inferred from the branch. Routing
    // unconfigured, missing origin/destination, the
    // invalid-appointment hold branch, validation/no-key refusals
    // and cache hits all log mapsCall: false (cache hits carry
    // routing.cacheHit: true / outcome 'cache-hit').
    mapsCall: routing?.attempted === true,
    routing: routing ?? {
      attempted: false,
      externalAttempted: false,
      cacheHit: false,
      outcome: 'not-attempted',
      provider: null,
      reasonCode: 'ROUTING_NOT_RECORDED',
      geocodeAttempted: false,
      geocodeCacheHit: false,
      geocodeOutcome: 'not-attempted',
      routeAttempted: false,
      routeCacheHit: false,
      routeOutcome: 'not-attempted',
    },
  };
  return assertNoSecretsInPayload(payload);
}

/** Customer quote send (APEX-017): approved only, price verbatim. */
export function buildCustomerSendPayload({ quote } = {}) {
  requireObject(quote, 'Quote');
  assertApproved(quote, 'A customer quote send');
  const email = quote.customer?.email ?? null;
  if (!email) {
    // Honest no_email state (APEX-018), never a fake "sent".
    return Object.freeze({
      contract: 'apex.make.customer-send.v1',
      scenarioId: MAKE_SCENARIOS.customerSend,
      ...INTEGRATION_ACTIVATION.makeCustomerSend,
      quoteId: quoteIdOf(quote),
      deliveryState: 'no_email',
      customerSend: false,
    });
  }
  const payload = {
    contract: 'apex.make.customer-send.v1',
    scenarioId: MAKE_SCENARIOS.customerSend,
    ...INTEGRATION_ACTIVATION.makeCustomerSend,
    quoteId: quoteIdOf(quote),
    dedupeKey: `customer-send:${quoteIdOf(quote)}`,
    to: email,
    price: {
      isPriceComplete: quote.isPriceComplete === true,
      totalPence: quote.isPriceComplete === true ? (quote.totalPence ?? null) : null,
      currency: 'GBP',
    },
    lines: structuredClone(quote.lines ?? []),
    appointmentStartsAt: quote.appointmentStartsAt ?? null,
    customerSend: true,
  };
  return assertNoSecretsInPayload(payload);
}

/** Provisional-hold customer message contract (APEX-019). */
export function buildHoldMessagePayload({ hold, action } = {}) {
  requireObject(hold, 'Hold');
  if (!['confirm', 'offer-alternative', 'cancel'].includes(action)) {
    fail('INVALID_INPUT', 'Hold action must be confirm, offer-alternative or cancel.');
  }
  const payload = {
    contract: 'apex.make.hold-message.v1',
    ...INTEGRATION_ACTIVATION.makeHolds,
    holdId: hold.id ?? null,
    quoteId: hold.quoteId ?? null,
    action,
    slot: structuredClone(hold.slot ?? null),
    alternativeSlot: structuredClone(hold.alternativeSlot ?? null),
    dedupeKey: `hold-message:${hold.id}:${action}:${JSON.stringify(hold.slot ?? null)}`,
  };
  return assertNoSecretsInPayload(payload);
}

/** ServiceM8 client+job push (APEX-033): approved only, scenario OFF. */
export function buildServiceM8JobPayload({ quote } = {}) {
  requireObject(quote, 'Quote');
  assertApproved(quote, 'A ServiceM8 job push');
  const payload = {
    contract: 'apex.servicem8.job-push.v1',
    scenarioId: MAKE_SCENARIOS.serviceM8Xero,
    ...INTEGRATION_ACTIVATION.serviceM8,
    dedupeKey: `servicem8:quote:${quoteIdOf(quote)}`,
    client: {
      name: quote.customer?.name ?? null,
      email: quote.customer?.email ?? null,
      phone: quote.customer?.phone ?? null,
    },
    job: {
      quoteId: quoteIdOf(quote),
      trade: quote.job?.trade ?? null,
      summary: quote.job?.summary ?? null,
      siteAddress: quote.job?.siteAddress ?? null,
      sitePostcode: quote.job?.sitePostcode ?? null,
      appointmentStartsAt: quote.appointmentStartsAt ?? null,
    },
  };
  return assertNoSecretsInPayload(payload);
}

/**
 * Xero DRAFT invoice (APEX-034). Returns a blocked result (no invoice)
 * for range/variable/incomplete prices; throws for unapproved quotes.
 * The draft is never sent: `send: false` is part of the contract and
 * any attempt to flip it is refused by validateXeroDraftPayload.
 */
export function buildXeroDraftInvoicePayload({ quote } = {}) {
  requireObject(quote, 'Quote');
  assertApproved(quote, 'A Xero draft invoice');
  const lines = Array.isArray(quote.lines) ? quote.lines : [];
  const variable = lines.some((line) => (line?.rateType ?? 'fixed') !== 'fixed');
  if (quote.isPriceComplete !== true || variable || lines.length === 0) {
    return Object.freeze({
      contract: 'apex.xero.draft-invoice.v1',
      scenarioId: MAKE_SCENARIOS.serviceM8Xero,
      ...INTEGRATION_ACTIVATION.xero,
      quoteId: quoteIdOf(quote),
      blocked: true,
      reason:
        'Range, variable or incomplete-price jobs create no Xero invoice. ' +
        'Enter a fixed complete price first; Apex will not invent a figure.',
      invoice: null,
    });
  }
  const payload = {
    contract: 'apex.xero.draft-invoice.v1',
    scenarioId: MAKE_SCENARIOS.serviceM8Xero,
    ...INTEGRATION_ACTIVATION.xero,
    quoteId: quoteIdOf(quote),
    dedupeKey: `xero-draft:quote:${quoteIdOf(quote)}`,
    blocked: false,
    invoice: {
      status: 'DRAFT',
      send: false,
      currency: 'GBP',
      contact: { name: quote.customer?.name ?? null, email: quote.customer?.email ?? null },
      lineItems: lines.map((line) => ({
        description: line.description,
        quantity: line.quantity ?? 1,
        unitAmountPence: line.ratePence,
        lineTotalPence: line.lineTotalPence ?? null,
      })),
      totalPence: quote.totalPence ?? null,
    },
  };
  return assertNoSecretsInPayload(payload);
}

export function validateXeroDraftPayload(payload) {
  requireObject(payload, 'Xero payload');
  if (payload.blocked === true) return payload;
  if (payload.invoice?.status !== 'DRAFT' || payload.invoice?.send !== false) {
    fail(
      'XERO_DRAFT_ONLY',
      'Xero invoices from Apex are draft-only and are never sent. Refusing a payload that says otherwise.',
      500,
    );
  }
  return assertNoSecretsInPayload(payload);
}

/** Levy & Loom plan (APEX-035): fixed £495 + £79/month, nothing else. */
export function levyAndLoomPlan() {
  assertPaymentRoute(APEX_PRICING.paymentRoute);
  return Object.freeze({
    contract: 'apex.levy-and-loom.plan.v1',
    ...INTEGRATION_ACTIVATION.levyAndLoom,
    paymentRoute: APEX_PRICING.paymentRoute,
    currency: APEX_PRICING.currency,
    setupPence: APEX_PRICING.setupPence,
    monthlyPence: APEX_PRICING.monthlyPence,
    freePlan: false,
    discounts: false,
    apexHoldsCustomerMoney: false,
    // £79 auto-starts week 3 unless cancelled 48h+ before renewal
    // (APEX-036 pilot terms); the portal itself is not built here.
    monthlyStartsWeek: 3,
    cancelBeforeRenewalHours: 48,
  });
}

/**
 * Checkout intent: what the server asks Levy & Loom to collect. Any
 * caller-supplied amount/route/discount that differs from the fixed
 * plan is refused, not honoured.
 */
export function buildLevyAndLoomCheckoutIntent({ accountId, amountPence, paymentRoute, discountPence } = {}) {
  if (typeof accountId !== 'string' || accountId.trim() === '') {
    fail('INVALID_INPUT', 'A checkout intent needs the Apex account id.');
  }
  if (paymentRoute !== undefined) assertPaymentRoute(paymentRoute);
  if (discountPence !== undefined && discountPence !== 0 && discountPence !== null) {
    fail('DISCOUNT_NOT_ALLOWED', 'Apex has no discounts: £495 setup + £79/month via Levy & Loom.', 409);
  }
  if (amountPence !== undefined && amountPence !== APEX_PRICING.setupPence) {
    fail(
      'AMOUNT_MISMATCH',
      `Setup is exactly £495 (${APEX_PRICING.setupPence} pence); refusing a checkout for ${String(amountPence)} pence.`,
      409,
    );
  }
  const payload = {
    contract: 'apex.levy-and-loom.checkout-intent.v1',
    ...INTEGRATION_ACTIVATION.levyAndLoom,
    accountId,
    paymentRoute: APEX_PRICING.paymentRoute,
    currency: APEX_PRICING.currency,
    setupPence: APEX_PRICING.setupPence,
    monthlyPence: APEX_PRICING.monthlyPence,
    apexHoldsCustomerMoney: false,
  };
  return assertNoSecretsInPayload(payload);
}

/**
 * Callback evaluation (APEX-035): entitlement follows ONLY a
 * signature-verified callback (verified server-side by the caller with
 * the Levy & Loom secret, which never enters this module) carrying the
 * exact setup amount/currency for the account, once per event id.
 * A browser success page (`source: 'success-page'`) grants nothing.
 */
export function evaluateLevyAndLoomCallback({
  source,
  signatureVerified,
  accountId,
  expectedAccountId,
  amountPence,
  currency,
  eventId,
  processedEventIds = [],
} = {}) {
  const deny = (code, reason) => Object.freeze({ granted: false, code, reason });
  if (source !== 'signed-callback') {
    return deny('SUCCESS_PAGE_GRANTS_NOTHING', 'A success page alone grants nothing; only a signed Levy & Loom callback activates an account.');
  }
  if (signatureVerified !== true) {
    return deny('SIGNATURE_NOT_VERIFIED', 'The callback signature was not verified; refusing to activate.');
  }
  if (typeof eventId !== 'string' || eventId.trim() === '') {
    return deny('EVENT_ID_REQUIRED', 'The callback needs an event id so replays can be refused.');
  }
  if (processedEventIds.includes(eventId)) {
    return deny('DUPLICATE_EVENT', 'That payment event was already processed; not granting twice.');
  }
  if (!accountId || accountId !== expectedAccountId) {
    return deny('ACCOUNT_MISMATCH', 'The callback is for a different account; refusing to activate this one.');
  }
  if (amountPence !== APEX_PRICING.setupPence || currency !== APEX_PRICING.currency) {
    return deny('AMOUNT_MISMATCH', 'The callback amount/currency is not exactly £495 GBP; refusing to activate.');
  }
  return Object.freeze({
    granted: true,
    code: 'ACTIVATED',
    reason: 'Signed Levy & Loom callback for exactly £495 GBP; account may be activated and £79/month scheduled from week 3.',
    eventId,
    monthlyPence: APEX_PRICING.monthlyPence,
    monthlyStartsWeek: 3,
  });
}

/**
 * Voice/manual dispatch intake normalisation (APEX-001/002/003/005).
 * Voice arrives as an EDITABLE transcript (the tradesperson's edited
 * text is what submits); raw audio never enters this layer, is never
 * logged, and a missing transcription provider is an honest
 * "type instead" state, never a fake transcript.
 */
export const TRANSCRIPTION_LIMITS = Object.freeze({
  maxAudioSeconds: 180,
  maxAudioBytes: 10 * 1024 * 1024,
  maxTranscriptChars: 4000,
});

export function normalizeDispatchIntake(input = {}) {
  requireObject(input, 'Dispatch');
  for (const field of ['accountId', 'status', 'totalPence', 'webhookUrl', 'apiKey', 'audio', 'audioBase64']) {
    if (Object.hasOwn(input, field)) {
      fail(
        'FORBIDDEN_FIELD',
        `Dispatch must not carry "${field}": account/status/totals are server-side, secrets never come from the client, and raw audio is transcribed server-side, never stored or logged here.`,
      );
    }
  }
  const source = input.source ?? 'manual';
  if (!['manual', 'voice'].includes(source)) {
    fail('INVALID_INPUT', 'Dispatch source must be "manual" or "voice".');
  }
  const summaryRaw =
    source === 'voice'
      ? (input.editedTranscript ?? input.transcript ?? input.job?.summary)
      : (input.job?.summary ?? input.summary);
  const summary = typeof summaryRaw === 'string' ? summaryRaw.trim() : '';
  if (summary === '') {
    fail(
      source === 'voice' ? 'TRANSCRIPT_REQUIRED' : 'SUMMARY_REQUIRED',
      source === 'voice'
        ? 'No transcript to submit. Check the recording, edit the transcript, or type the job instead.'
        : 'Type the job scope before submitting.',
    );
  }
  if (summary.length > TRANSCRIPTION_LIMITS.maxTranscriptChars) {
    fail('SUMMARY_TOO_LONG', `Job scope must be at most ${TRANSCRIPTION_LIMITS.maxTranscriptChars} characters.`);
  }
  let voice = null;
  if (source === 'voice') {
    const meta = requireObject(input.voice ?? {}, 'Voice metadata');
    const duration = meta.durationSeconds ?? null;
    const bytes = meta.sizeBytes ?? null;
    if (duration !== null && (!Number.isFinite(duration) || duration <= 0 || duration > TRANSCRIPTION_LIMITS.maxAudioSeconds)) {
      fail('AUDIO_TOO_LONG', `Voice notes must be at most ${TRANSCRIPTION_LIMITS.maxAudioSeconds} seconds. Split the job or type the rest.`);
    }
    if (bytes !== null && (!Number.isInteger(bytes) || bytes <= 0 || bytes > TRANSCRIPTION_LIMITS.maxAudioBytes)) {
      fail('AUDIO_TOO_LARGE', 'That recording is too large to transcribe. Record a shorter note or type the job.');
    }
    voice = Object.freeze({
      provider: typeof meta.provider === 'string' ? meta.provider : null,
      durationSeconds: duration,
      sizeBytes: bytes,
      editedByTradesperson: input.editedTranscript !== undefined,
      audioStored: false,
      transcriptLogged: false,
    });
  }
  return Object.freeze({ source, summary, voice });
}

/** Honest transcription availability (APEX-005): no provider, no fake. */
export function transcriptionAvailability({ providerConfigured = false } = {}) {
  return Object.freeze(
    providerConfigured === true
      ? { available: true, fallback: 'manual', message: 'Voice transcription is configured; the transcript stays editable before submit.' }
      : {
          available: false,
          code: 'TRANSCRIPTION_NOT_CONFIGURED',
          fallback: 'manual',
          message: 'Voice transcription is not switched on yet. Type the job instead — nothing is lost.',
        },
  );
}
