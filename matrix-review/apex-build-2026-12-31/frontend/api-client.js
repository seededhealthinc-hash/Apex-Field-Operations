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
 *  - Response loss is reported honestly (APEX-018 round 2): if a
 *    mutation's response never arrives, the outcome is UNKNOWN — the
 *    server may already have committed it. The error says so, carries
 *    outcomeUnknown plus the idempotency key, and the safe recovery
 *    is checking status / retrying with the SAME key, which the
 *    server reconciles to the original outcome with no duplicate
 *    send. It never claims nothing was sent.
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
    let payload = null;
    let text;
    try {
      text = await response.text();
    } catch {
      throw new ApexApiError(
        'NETWORK_ERROR',
        method !== 'GET'
          ? 'The response was lost and the outcome is unknown — this may ' +
            'already have been recorded. Check the current status, or retry ' +
            'with the same idempotency key.'
          : 'Could not read the Apex response. Try again.',
        { status: 0, outcomeUnknown: method !== 'GET' },
      );
    }
    if (text) {
      try {
        payload = JSON.parse(text);
      } catch {
        payload = null;
      }
    }
    if (!response.ok) {
      if (response.status === 401) {
        sessionToken = null;
        csrfToken = null;
        if (typeof onUnauthenticated === 'function') onUnauthenticated();
      }
      throw new ApexApiError(
        payload?.error?.code ?? 'REQUEST_FAILED',
        payload?.error?.message ?? 'That did not work. Try again.',
        { status: response.status, issues: payload?.error?.issues },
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
      try {
        return await request('POST', `/quotes/${encodeURIComponent(quoteId)}/decision`, {
          decisionId,
          type,
          note,
          ...(reviewedVersion !== undefined ? { reviewedVersion } : {}),
        });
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
        return await request('POST', `/holds/${encodeURIComponent(holdId)}/decision`, {
          transitionId,
          action,
          alternativeSlot,
        });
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
