/**
 * Apex frontend API client (APEX-014/016 wiring, local slice).
 *
 * Security rules baked in:
 *  - No integration URLs, keys or secrets in client code or config.
 *    The client only knows the Apex API base URL.
 *  - Session + CSRF tokens live in memory only. Nothing is written to
 *    web storage, so an XSS bug or a shared device cannot lift a
 *    long-lived token from disk. Web uses the HttpOnly cookie set by
 *    the server; native passes a token retrieved from the OS
 *    keychain/keystore via setSessionToken().
 *  - Decision calls carry a client-generated decisionId idempotency
 *    key. A network retry of the same tap reuses the same key, so the
 *    server can never send the customer two quotes for one approval.
 *  - Response loss is reported honestly (APEX-018 rounds 2-3): if a
 *    mutation's response never arrives, is a proxy/gateway 5xx
 *    (502/503/504…), or arrives as a malformed/oversize HTTP 200, the
 *    outcome is UNKNOWN — the server may already have committed it.
 *    The error says so, carries outcomeUnknown plus the original
 *    idempotency/retry key, and the safe recovery is checking status
 *    / retrying with the SAME key, which the server reconciles to
 *    the original outcome with no duplicate send. It never claims
 *    nothing was sent for an ambiguous response, and a malformed 200
 *    is never returned as a successful null. Decision success
 *    requires a validated acknowledgement shape. Response bodies are
 *    read with a hard size cap; oversize is ambiguous, not success.
 *  - Approval carries the exact reviewedVersion from the visible
 *    review (APEX-016 round 3); approving without a valid one is
 *    refused locally before any request is sent.
 */

export class ApexApiError extends Error {
  constructor(
    code,
    message,
    { status = 0, issues = undefined, outcomeUnknown = false, idempotencyKey = undefined } = {},
  ) {
    super(message);
    this.name = 'ApexApiError';
    this.code = code;
    this.status = status;
    if (issues !== undefined) this.issues = issues;
    // True when a mutation may have committed server-side but its
    // response was lost: reconcile/retry with the same key.
    this.outcomeUnknown = outcomeUnknown;
    if (idempotencyKey !== undefined) this.idempotencyKey = idempotencyKey;
  }
}

/** Hard cap on response bodies; oversize is ambiguous, never success. */
export const MAX_RESPONSE_BYTES = 1024 * 1024;

function unknownOutcomeError(status, detail) {
  return new ApexApiError(
    'OUTCOME_UNKNOWN',
    'The outcome is unknown — this may already have been recorded. ' +
      'Check the current status, or retry with the same idempotency key; ' +
      'do not start a new attempt with a different key.' +
      (detail ? ` (${detail})` : ''),
    { status, outcomeUnknown: true },
  );
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// Round 4 (APEX-018): action-specific acknowledgement validation. A
// 200 is success only when identity, status, version and effect all
// match the action that was sent; anything else is ambiguous
// (unknown outcome, retry with the ORIGINAL key), never success.
const QUOTE_STATUSES = [
  'Pending Review',
  'Change Requested',
  'Approved',
  'Auto-confirmed',
  'Rejected',
  'Sent',
];
const HOLD_STATUSES = ['Held', 'Alternative Offered', 'Confirmed', 'Cancelled'];
const OUTBOX_STATUSES = ['pending', 'sending', 'delivered', 'failed', 'unconfirmed'];

function validCustomerSend(value) {
  return (
    isPlainObject(value) &&
    typeof value.outboxId === 'string' &&
    value.outboxId !== '' &&
    OUTBOX_STATUSES.includes(value.status)
  );
}

function validDecisionAck(payload, { quoteId, type, decisionId, reviewedVersion }) {
  if (!isPlainObject(payload)) return false;
  if ((payload.applied === true) === (payload.duplicate === true)) return false;
  // Round 5 (APEX-018): exact identity is REQUIRED, never optional.
  // An acknowledgement lacking the quote id or the action identity
  // (decisionType) — however plausible its status/effect look — is
  // not evidence this decision landed; it is unknown-outcome.
  if (payload.decisionId !== decisionId) return false;
  if (payload.decisionType !== type) return false;
  if (payload.quoteId !== quoteId) return false;
  if (!QUOTE_STATUSES.includes(payload.status)) return false;
  if (!Number.isSafeInteger(payload.quoteVersion) || payload.quoteVersion < 1) return false;
  const expectedStatus = {
    approve: 'Approved',
    change: 'Change Requested',
    reject: 'Rejected',
  }[type];
  if (expectedStatus === undefined) return false;
  // Applied ack must show exactly this action's outcome status; a
  // duplicate replay may legitimately report a later status.
  if (payload.applied === true && payload.status !== expectedStatus) return false;
  if (type === 'approve') {
    // Approval binds to the reviewed version; an ack naming any other
    // version is inconsistent, and the send effect must be present.
    if (payload.quoteVersion !== reviewedVersion) return false;
    if (!validCustomerSend(payload.customerSend)) return false;
  } else if (payload.customerSend !== null) {
    // Change/reject send the customer nothing — ever.
    return false;
  }
  // The embedded quote must be present and consistent: same quote,
  // same status, same version, and its recorded decision history
  // must contain THIS decisionId with THIS action type.
  if (!isPlainObject(payload.quote)) return false;
  if (payload.quote.id !== quoteId) return false;
  if (payload.quote.status !== payload.status) return false;
  if (payload.quote.quoteVersion !== payload.quoteVersion) return false;
  const decision = payload.quote.decision;
  if (!isPlainObject(decision)) return false;
  if (
    !Array.isArray(decision.processedDecisionIds) ||
    !decision.processedDecisionIds.includes(decisionId)
  ) {
    return false;
  }
  if (!Array.isArray(decision.history)) return false;
  const recorded = decision.history.find(
    (entry) => isPlainObject(entry) && entry.decisionId === decisionId,
  );
  if (!recorded || recorded.type !== type) return false;
  return true;
}

function validDispatchAck(payload, { intakeKey }) {
  if (!isPlainObject(payload)) return false;
  if (typeof payload.duplicate !== 'boolean') return false;
  const dispatch = payload.dispatch;
  if (!isPlainObject(dispatch)) return false;
  if (dispatch.intakeKey !== intakeKey) return false;
  if (!['pending-review', 'hold'].includes(dispatch.branch)) return false;
  if (!isPlainObject(dispatch.quote)) return false;
  if (typeof dispatch.quote.id !== 'string' || dispatch.quote.id === '') return false;
  // Dispatch always lands Pending Review and sends/books nothing.
  if (dispatch.quote.status !== 'Pending Review') return false;
  if (dispatch.customerSend !== false || dispatch.calendarEvent !== false) return false;
  if (!isPlainObject(dispatch.outbox)) return false;
  if (dispatch.outbox.kind !== 'make-quote-log') return false;
  if (!OUTBOX_STATUSES.includes(dispatch.outbox.status)) return false;
  if (typeof dispatch.outbox.id !== 'string' || dispatch.outbox.id === '') return false;
  if (typeof dispatch.mapsCallMade !== 'boolean') return false;
  // Round 5: the routing log must be present and agree with
  // mapsCallMade (actual external attempt only; cache hits are
  // reported separately and never as a Maps call).
  if (!isPlainObject(dispatch.routing)) return false;
  if (dispatch.routing.attempted !== dispatch.mapsCallMade) return false;
  if (
    dispatch.routing.cacheHit !== undefined &&
    typeof dispatch.routing.cacheHit !== 'boolean'
  ) {
    return false;
  }
  if (dispatch.hold !== null && dispatch.hold !== undefined) {
    if (!isPlainObject(dispatch.hold) || !HOLD_STATUSES.includes(dispatch.hold.status)) {
      return false;
    }
    // The provisional hold must belong to THIS dispatch's quote.
    if (typeof dispatch.hold.id !== 'string' || dispatch.hold.id === '') return false;
    if (dispatch.hold.quoteId !== dispatch.quote.id) return false;
  }
  return true;
}

function validSlotShape(slot) {
  return (
    isPlainObject(slot) &&
    Number.isFinite(Date.parse(slot.startsAt)) &&
    Number.isFinite(Date.parse(slot.endsAt)) &&
    Date.parse(slot.endsAt) > Date.parse(slot.startsAt)
  );
}

function validHoldAck(payload, { holdId, action, transitionId, alternativeSlot }) {
  if (!isPlainObject(payload)) return false;
  if ((payload.applied === true) === (payload.duplicate === true)) return false;
  if (payload.transitionId !== transitionId) return false;
  // Round 5: action identity is required, not optional.
  if (payload.action !== action) return false;
  if (!isPlainObject(payload.hold)) return false;
  if (payload.hold.id !== holdId) return false;
  if (typeof payload.hold.quoteId !== 'string' || payload.hold.quoteId === '') return false;
  if (!HOLD_STATUSES.includes(payload.hold.status)) return false;
  if (!validSlotShape(payload.hold.slot)) return false;
  const expectedStatus = {
    confirm: 'Confirmed',
    alternative: 'Alternative Offered',
    cancel: 'Cancelled',
  }[action];
  if (expectedStatus === undefined) return false;
  // Round 6 (APEX-018/019): history is required on every hold ack,
  // and the hold's current status must agree with its last recorded
  // transition. A "duplicate cancel" ack whose hold is still
  // Confirmed with only a confirm in history is contradictory and
  // must never be accepted as success.
  if (!Array.isArray(payload.hold.history)) return false;
  const history = payload.hold.history;
  if (history.length > 0) {
    const last = history[history.length - 1];
    if (!isPlainObject(last)) return false;
    if (last.toStatus !== undefined && last.toStatus !== payload.hold.status) {
      return false;
    }
  }
  const slotMatches = (slot, expected) =>
    validSlotShape(slot) &&
    validSlotShape(expected) &&
    Date.parse(slot.startsAt) === Date.parse(expected.startsAt) &&
    Date.parse(slot.endsAt) === Date.parse(expected.endsAt);
  if (payload.applied === true) {
    if (payload.hold.status !== expectedStatus) return false;
    if (!validCustomerSend(payload.customerSend)) return false;
    // The recorded history must end with this action (and, when the
    // entry carries it, this transitionId).
    if (history.length === 0) return false;
    const last = history[history.length - 1];
    if (last.action !== action) return false;
    if (last.transitionId !== undefined && last.transitionId !== transitionId) {
      return false;
    }
    if (action === 'alternative' && alternativeSlot) {
      if (!slotMatches(payload.hold.alternativeSlot, alternativeSlot)) return false;
    }
  } else {
    // Duplicate acks: validate the recorded history and effect, not
    // just the echoed action. Two legitimate shapes:
    //  - reconciled replay of a processed transitionId: the server
    //    binding (originalTransition) must name THIS transitionId,
    //    THIS action and the requested alternative slot, the history
    //    must contain that transition, and the customer send must be
    //    the original effect (same outboxId as the binding).
    //  - state duplicate (fresh key, already in the target state):
    //    status must already be this action's outcome, history must
    //    contain this action, and no new send may be claimed.
    if (payload.customerSend !== null && !validCustomerSend(payload.customerSend)) {
      return false;
    }
    if (payload.reconciled === true) {
      const binding = payload.originalTransition;
      if (!isPlainObject(binding)) return false;
      if (binding.transitionId !== transitionId) return false;
      if (binding.action !== action) return false;
      if (action === 'alternative' || alternativeSlot) {
        if (!slotMatches(binding.alternativeSlot, alternativeSlot)) return false;
      } else if (binding.alternativeSlot !== null && binding.alternativeSlot !== undefined) {
        return false;
      }
      const recorded = history.find(
        (entry) =>
          isPlainObject(entry) &&
          entry.action === action &&
          (entry.transitionId === undefined || entry.transitionId === transitionId),
      );
      if (!recorded) return false;
      if (
        binding.toStatus !== undefined &&
        binding.toStatus !== null &&
        recorded.toStatus !== undefined &&
        recorded.toStatus !== binding.toStatus
      ) {
        return false;
      }
      if (!validCustomerSend(payload.customerSend)) return false;
      if (
        typeof binding.outboxId === 'string' &&
        binding.outboxId !== '' &&
        payload.customerSend.outboxId !== binding.outboxId
      ) {
        return false;
      }
    } else {
      if (payload.customerSend !== null) return false;
      if (action === 'alternative' && alternativeSlot) {
        // Already offered this slot, or it is the slot already held.
        const alreadyOffered =
          payload.hold.status === 'Alternative Offered' &&
          slotMatches(payload.hold.alternativeSlot, alternativeSlot) &&
          history.some((entry) => isPlainObject(entry) && entry.action === 'alternative');
        const alreadyHeld =
          payload.hold.status === 'Held' && slotMatches(payload.hold.slot, alternativeSlot);
        if (!alreadyOffered && !alreadyHeld) return false;
      } else {
        if (payload.hold.status !== expectedStatus) return false;
        if (!history.some((entry) => isPlainObject(entry) && entry.action === action)) {
          return false;
        }
      }
    }
  }
  return true;
}

function assertBaseUrl(baseUrl) {
  let url;
  try {
    url = new URL(baseUrl);
  } catch {
    throw new TypeError('Apex API baseUrl must be a valid URL.');
  }
  const isLoopback = ['localhost', '127.0.0.1', '::1'].includes(url.hostname);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && isLoopback)) {
    throw new TypeError(
      'Apex API baseUrl must use https (http is allowed for loopback development only).',
    );
  }
  if (url.username || url.password) {
    throw new TypeError('Apex API baseUrl must not contain credentials.');
  }
  return url.toString().replace(/\/$/, '');
}

function newIdempotencyKey(prefix) {
  const random =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID()
      : `${Date.now()}-${Math.random().toString(16).slice(2)}`;
  return `${prefix}_${random}`;
}

export function createApexApiClient(options = {}) {
  for (const key of Object.keys(options ?? {})) {
    if (
      !['baseUrl', 'fetchImpl', 'timeoutMs', 'onUnauthenticated', 'tokenDelivery'].includes(key)
    ) {
      throw new TypeError(
        `Unknown Apex API client option "${key}"; refusing to ignore configuration.`,
      );
    }
  }
  const {
    baseUrl,
    fetchImpl = (...args) => fetch(...args),
    timeoutMs = 15000,
    onUnauthenticated = null,
    // 'cookie' (web, default): token stays in the HttpOnly cookie and is
    // never returned to page script. 'bearer' (native): login returns the
    // token once so the shell can store it in the OS keychain/keystore.
    tokenDelivery = 'cookie',
  } = options ?? {};
  if (typeof fetchImpl !== 'function') {
    throw new TypeError('fetchImpl must be a function.');
  }
  const root = assertBaseUrl(baseUrl);
  if (!Number.isFinite(timeoutMs) || timeoutMs < 10 || timeoutMs > 60000) {
    throw new TypeError('timeoutMs must be between 10 and 60000.');
  }
  // Memory only — deliberately never persisted by this module.
  let sessionToken = null;
  let csrfToken = null;

  if (!['cookie', 'bearer'].includes(tokenDelivery)) {
    throw new TypeError("tokenDelivery must be 'cookie' or 'bearer'.");
  }
  async function request(method, path, body = undefined, extraHeaders = {}) {
    const headers = { accept: 'application/json', ...extraHeaders };
    if (body !== undefined) headers['content-type'] = 'application/json';
    if (sessionToken) headers.authorization = `Bearer ${sessionToken}`;
    if (csrfToken && method !== 'GET') headers['x-apex-csrf'] = csrfToken;
    const controller = new AbortController();
    // Round 4 (APEX-018): ONE deadline covers the fetch AND consuming
    // the response body. A stalled body (headers arrived, body never
    // completes) times out as an ambiguous mutation outcome instead
    // of pending forever; the race also bounds mocked transports
    // that ignore the abort signal.
    let timer;
    const deadline = new Promise((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(
          Object.assign(new Error('Request timed out.'), {
            name: 'AbortError',
            code: 'REQUEST_TIMEOUT',
          }),
        );
      }, timeoutMs);
    });
    deadline.catch(() => {});
    const withDeadline = (promise) => Promise.race([promise, deadline]);
    let response;
    try {
      response = await withDeadline(
        fetchImpl(`${root}${path}`, {
          method,
          headers,
          credentials: 'include',
          body: body === undefined ? undefined : JSON.stringify(body),
          signal: controller.signal,
        }),
      );
    } catch (error) {
      clearTimeout(timer);
      // APEX-018 round 2: a lost response to a mutation means the
      // outcome is unknown — it may already be committed. Never claim
      // nothing was sent; tell the caller to reconcile / retry with
      // the same idempotency key.
      const mutation = method !== 'GET';
      throw new ApexApiError(
        error?.name === 'AbortError' ? 'REQUEST_TIMEOUT' : 'NETWORK_ERROR',
        mutation
          ? 'The connection was lost and the outcome is unknown — this may ' +
            'already have been recorded. Check the current status, or retry ' +
            'with the same idempotency key; do not start a new attempt with ' +
            'a different key.'
          : 'Could not reach Apex. Check your connection and try again.',
        { status: 0, outcomeUnknown: mutation },
      );
    }
    const mutation = method !== 'GET';
    // Bounded body read (APEX-018 round 3): stream when possible and
    // stop at the cap; otherwise read text and measure it. Oversize
    // is ambiguous for a mutation (it may have committed), never a
    // successful null/partial parse.
    let text;
    try {
      const declaredLength = Number(
        typeof response.headers?.get === 'function'
          ? response.headers.get('content-length')
          : response.headers?.['content-length'],
      );
      if (Number.isFinite(declaredLength) && declaredLength > MAX_RESPONSE_BYTES) {
        throw Object.assign(new Error('response too large'), { code: 'RESPONSE_TOO_LARGE' });
      }
      if (response.body && typeof response.body.getReader === 'function') {
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let received = 0;
        let bodyText = '';
        for (;;) {
          const { done, value } = await withDeadline(reader.read());
          if (done) break;
          received += value?.byteLength ?? value?.length ?? 0;
          if (received > MAX_RESPONSE_BYTES) {
            try { await reader.cancel(); } catch { /* already ambiguous */ }
            throw Object.assign(new Error('response too large'), {
              code: 'RESPONSE_TOO_LARGE',
            });
          }
          bodyText += decoder.decode(value, { stream: true });
        }
        bodyText += decoder.decode();
        text = bodyText;
      } else {
        text = await withDeadline(response.text());
        if (typeof text !== 'string') text = String(text ?? '');
        if (new TextEncoder().encode(text).byteLength > MAX_RESPONSE_BYTES) {
          throw Object.assign(new Error('response too large'), {
            code: 'RESPONSE_TOO_LARGE',
          });
        }
      }
    } catch (error) {
      clearTimeout(timer);
      if (mutation) {
        throw unknownOutcomeError(
          response.status ?? 0,
          error?.code === 'RESPONSE_TOO_LARGE'
            ? 'response was too large to verify'
            : 'response was lost while reading',
        );
      }
      throw new ApexApiError(
        error?.code === 'RESPONSE_TOO_LARGE' ? 'RESPONSE_TOO_LARGE' : 'NETWORK_ERROR',
        error?.code === 'RESPONSE_TOO_LARGE'
          ? 'The Apex response was too large to read safely. Try again.'
          : 'Could not read the Apex response. Try again.',
        { status: response.status ?? 0, outcomeUnknown: false },
      );
    }
    clearTimeout(timer);
    let payload = null;
    let parseFailed = false;
    if (text) {
      try {
        payload = JSON.parse(text);
      } catch {
        parseFailed = true;
        payload = null;
      }
    }
    if (!response.ok) {
      if (response.status === 401) {
        sessionToken = null;
        csrfToken = null;
        if (typeof onUnauthenticated === 'function') onUnauthenticated();
      }
      // Proxy/gateway and other 5xx answers to a mutation are
      // ambiguous: the request may have committed before the failure.
      // Keep the status, flag unknown, and let the decision wrapper
      // attach the original retry key.
      if (mutation && response.status >= 500) {
        throw unknownOutcomeError(response.status, `server/proxy returned ${response.status}`);
      }
      throw new ApexApiError(
        isPlainObject(payload) && typeof payload.error?.code === 'string'
          ? payload.error.code
          : 'REQUEST_FAILED',
        isPlainObject(payload) && typeof payload.error?.message === 'string'
          ? payload.error.message
          : 'That did not work. Try again.',
        {
          status: response.status,
          issues: isPlainObject(payload) ? payload.error?.issues : undefined,
        },
      );
    }
    // A 2xx is only success with a well-formed JSON object body. A
    // malformed/empty/non-object 200 to a mutation is ambiguous —
    // it may be a committed decision behind a broken proxy — and is
    // never returned as null success.
    if (parseFailed || !isPlainObject(payload)) {
      if (mutation) {
        throw unknownOutcomeError(response.status, 'response could not be verified');
      }
      throw new ApexApiError(
        'INVALID_RESPONSE',
        'The Apex response could not be verified. Try again.',
        { status: response.status, outcomeUnknown: false },
      );
    }
    if (payload && typeof payload.csrfToken === 'string') csrfToken = payload.csrfToken;
    return payload;
  }

  return Object.freeze({
    /** Native: pass the keychain/keystore token. Web: leave unset (cookie). */
    setSessionToken(token) {
      sessionToken = typeof token === 'string' && token !== '' ? token : null;
    },
    clearSession() {
      sessionToken = null;
      csrfToken = null;
    },
    hasSessionToken() {
      return sessionToken !== null;
    },

    /**
     * Preview/onboarding registration. The production handler refuses
     * public registration (403 REGISTRATION_CLOSED); accounts there are
     * provisioned through onboarding/invites. The password is sent once
     * over the API and never stored or logged by this client; web
     * sessions stay in the HttpOnly cookie (tokenDelivery 'cookie').
     */
    async register({ businessName, displayName, email, password } = {}) {
      return request(
        'POST',
        '/auth/register',
        { businessName, displayName, email, password },
        tokenDelivery === 'bearer' ? { 'x-apex-token-delivery': 'bearer' } : {},
      );
    },
    async login(email, password) {
      return request(
        'POST',
        '/auth/login',
        { email, password },
        tokenDelivery === 'bearer' ? { 'x-apex-token-delivery': 'bearer' } : {},
      );
    },
    async acceptInvite(inviteToken, password) {
      return request(
        'POST',
        '/auth/accept-invite',
        { inviteToken, password },
        tokenDelivery === 'bearer' ? { 'x-apex-token-delivery': 'bearer' } : {},
      );
    },
    async logout() {
      try {
        return await request('POST', '/auth/logout', {});
      } finally {
        sessionToken = null;
        csrfToken = null;
      }
    },
    me() {
      return request('GET', '/me');
    },
    getSettings() {
      return request('GET', '/settings');
    },
    saveSettings(settings) {
      return request('PUT', '/settings', settings);
    },
    getRateCard() {
      return request('GET', '/rate-card');
    },
    saveRateCard(rateCard) {
      return request('PUT', '/rate-card', rateCard);
    },
    createQuote(quote) {
      return request('POST', '/quotes', quote);
    },
    listQuotes({ status = 'Pending Review', limit = 50, offset = 0 } = {}) {
      const query = new URLSearchParams({
        status,
        limit: String(limit),
        offset: String(offset),
      });
      return request('GET', `/quotes?${query}`);
    },
    getQuote(quoteId) {
      return request('GET', `/quotes/${encodeURIComponent(quoteId)}`);
    },
    reviseQuoteLines(quoteId, lines) {
      return request('PUT', `/quotes/${encodeURIComponent(quoteId)}/lines`, { lines });
    },
    reviseQuoteAppointment(quoteId, appointment) {
      return request('PUT', `/quotes/${encodeURIComponent(quoteId)}/appointment`, appointment);
    },
    /**
     * One tap = one decisionId. Pass decisionId explicitly to retry the
     * exact same tap after a network failure; omit it for a new tap.
     */
    async decideQuote(
      quoteId,
      {
        type,
        note = null,
        decisionId = newIdempotencyKey('dec'),
        reviewedVersion = undefined,
      } = {},
    ) {
      // APEX-016 round 3: approval must carry the exact version from
      // the visible review. Refuse locally (no request sent) rather
      // than letting an older view approve blind.
      if (
        type === 'approve' &&
        (!Number.isSafeInteger(reviewedVersion) || reviewedVersion < 1)
      ) {
        throw new ApexApiError(
          'REVIEW_VERSION_REQUIRED',
          'Review the current quote before approving it, so the approval ' +
            'matches the version you are looking at.',
          { status: 0, outcomeUnknown: false, idempotencyKey: decisionId },
        );
      }
      try {
        const payload = await request(
          'POST',
          `/quotes/${encodeURIComponent(quoteId)}/decision`,
          {
            decisionId,
            type,
            note,
            ...(reviewedVersion !== undefined ? { reviewedVersion } : {}),
          },
        );
        // Validated acknowledgement shape (APEX-018 round 3): anything
        // else on a 200 is ambiguous, not success.
        const ackValid = validDecisionAck(payload, {
          quoteId,
          type,
          decisionId,
          reviewedVersion,
        });
        if (!ackValid) throw unknownOutcomeError(200, 'decision acknowledgement was malformed');
        return payload;
      } catch (error) {
        // Attach the key so a lost response can be retried safely with
        // the SAME decisionId (server reconciles, never double-sends).
        if (error instanceof ApexApiError && error.outcomeUnknown) {
          error.idempotencyKey = decisionId;
          error.decisionId = decisionId;
        }
        throw error;
      }
    },
    /**
     * Voice/manual dispatch. One submission = one intakeKey; retry a
     * lost response with the SAME key and the server reconciles to the
     * original job instead of creating it twice (APEX-030).
     */
    async submitDispatch(dispatch, { intakeKey = newIdempotencyKey('intake') } = {}) {
      try {
        const payload = await request('POST', '/dispatch', { ...dispatch, intakeKey });
        if (!validDispatchAck(payload, { intakeKey })) {
          throw unknownOutcomeError(200, 'dispatch acknowledgement was malformed');
        }
        return payload;
      } catch (error) {
        if (error instanceof ApexApiError && error.outcomeUnknown) {
          error.idempotencyKey = intakeKey;
          error.intakeKey = intakeKey;
        }
        throw error;
      }
    },
    getPaymentPlan() {
      return request('GET', '/payments/plan');
    },
    /** Queued customer/integration sends for this account (read-only). */
    listOutbox() {
      return request('GET', '/outbox');
    },
    async createHold(hold) {
      const payload = await request('POST', '/holds', hold);
      // Round 5: exact identity required — the acked hold must belong
      // to the requested quote and carry the requested slot; an ack
      // lacking quote/slot identity is unknown-outcome, not success.
      const ackValid =
        isPlainObject(payload) &&
        (payload.applied === true) !== (payload.duplicate === true) &&
        isPlainObject(payload.hold) &&
        typeof payload.hold.id === 'string' &&
        payload.hold.id !== '' &&
        HOLD_STATUSES.includes(payload.hold.status) &&
        typeof hold?.quoteId === 'string' &&
        payload.hold.quoteId === hold.quoteId &&
        validSlotShape(payload.hold.slot) &&
        validSlotShape(hold?.slot) &&
        // Requested slot must be the hold's slot, or (duplicate
        // reconciliation) its offered alternative slot.
        ((Date.parse(payload.hold.slot.startsAt) === Date.parse(hold.slot.startsAt) &&
          Date.parse(payload.hold.slot.endsAt) === Date.parse(hold.slot.endsAt)) ||
          (validSlotShape(payload.hold.alternativeSlot) &&
            Date.parse(payload.hold.alternativeSlot.startsAt) ===
              Date.parse(hold.slot.startsAt) &&
            Date.parse(payload.hold.alternativeSlot.endsAt) ===
              Date.parse(hold.slot.endsAt)));
      if (!ackValid) {
        const error = unknownOutcomeError(200, 'hold creation acknowledgement was malformed');
        if (hold?.idempotencyKey) error.idempotencyKey = hold.idempotencyKey;
        throw error;
      }
      return payload;
    },
    listHolds() {
      return request('GET', '/holds');
    },
    async decideHold(
      holdId,
      { action, alternativeSlot = null, transitionId = newIdempotencyKey('hold') } = {},
    ) {
      try {
        const payload = await request('POST', `/holds/${encodeURIComponent(holdId)}/decision`, {
          transitionId,
          action,
          alternativeSlot,
        });
        const ackValid = validHoldAck(payload, {
          holdId,
          action,
          transitionId,
          alternativeSlot,
        });
        if (!ackValid) throw unknownOutcomeError(200, 'hold acknowledgement was malformed');
        return payload;
      } catch (error) {
        if (error instanceof ApexApiError && error.outcomeUnknown) {
          error.idempotencyKey = transitionId;
          error.transitionId = transitionId;
        }
        throw error;
      }
    },
  });
}
