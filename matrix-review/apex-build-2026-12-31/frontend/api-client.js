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
 */

export class ApexApiError extends Error {
  constructor(code, message, { status = 0, issues = undefined } = {}) {
    super(message);
    this.name = 'ApexApiError';
    this.code = code;
    this.status = status;
    if (issues !== undefined) this.issues = issues;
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

export function createApexApiClient({
  baseUrl,
  fetchImpl = (...args) => fetch(...args),
  timeoutMs = 15000,
  onUnauthenticated = null,
  // 'cookie' (web, default): token stays in the HttpOnly cookie and is
  // never returned to page script. 'bearer' (native): login returns the
  // token once so the shell can store it in the OS keychain/keystore.
  tokenDelivery = 'cookie',
} = {}) {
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
      throw new ApexApiError(
        error?.name === 'AbortError' ? 'REQUEST_TIMEOUT' : 'NETWORK_ERROR',
        'Could not reach Apex. Check your connection and try again — nothing was sent.',
        { status: 0 },
      );
    } finally {
      clearTimeout(timer);
    }
    let payload = null;
    const text = await response.text();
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
    /**
     * One tap = one decisionId. Pass decisionId explicitly to retry the
     * exact same tap after a network failure; omit it for a new tap.
     */
    decideQuote(quoteId, { type, note = null, decisionId = newIdempotencyKey('dec') } = {}) {
      return request('POST', `/quotes/${encodeURIComponent(quoteId)}/decision`, {
        decisionId,
        type,
        note,
      });
    },
    createHold(hold) {
      return request('POST', '/holds', hold);
    },
    listHolds() {
      return request('GET', '/holds');
    },
    decideHold(
      holdId,
      { action, alternativeSlot = null, transitionId = newIdempotencyKey('hold') } = {},
    ) {
      return request('POST', `/holds/${encodeURIComponent(holdId)}/decision`, {
        transitionId,
        action,
        alternativeSlot,
      });
    },
  });
}
