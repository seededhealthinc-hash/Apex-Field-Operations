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
  if (!Number.isFinite(timeoutMs) || timeoutMs < 1000 || timeoutMs > 60000) {
    throw new TypeError('timeoutMs must be between 1000 and 60000.');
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
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let response;
    try {
      response = await fetchImpl(`${root}${path}`, {
        method,
        headers,
        credentials: 'include',
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: controller.signal,
      });
    } catch (error) {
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
    } finally {
      clearTimeout(timer);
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
          const { done, value } = await reader.read();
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
        text = await response.text();
        if (typeof text !== 'string') text = String(text ?? '');
        if (new TextEncoder().encode(text).byteLength > MAX_RESPONSE_BYTES) {
          throw Object.assign(new Error('response too large'), {
            code: 'RESPONSE_TOO_LARGE',
          });
        }
      }
    } catch (error) {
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
        const ackValid =
          isPlainObject(payload) &&
          (payload.applied === true) !== (payload.duplicate === true) &&
          payload.decisionId === decisionId &&
          typeof payload.status === 'string' &&
          payload.status !== '' &&
          Number.isSafeInteger(payload.quoteVersion) &&
          payload.quoteVersion >= 1 &&
          (payload.customerSend === null || isPlainObject(payload.customerSend));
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
        return await request('POST', '/dispatch', { ...dispatch, intakeKey });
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
    createHold(hold) {
      return request('POST', '/holds', hold);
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
        const ackValid =
          isPlainObject(payload) &&
          (payload.applied === true) !== (payload.duplicate === true) &&
          isPlainObject(payload.hold) &&
          payload.hold.id === holdId &&
          typeof payload.hold.status === 'string' &&
          payload.hold.status !== '' &&
          (payload.customerSend === undefined ||
            payload.customerSend === null ||
            isPlainObject(payload.customerSend));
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
