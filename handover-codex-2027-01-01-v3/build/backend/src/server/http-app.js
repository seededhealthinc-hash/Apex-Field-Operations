/**
 * Local HTTP wiring for the Apex auth/persistence slice (APEX-014/016).
 *
 * Framework-free: `createApexHttpHandler` takes a plain request object
 * and returns a plain response, so every route is testable without a
 * socket. `createApexHttpServer` adapts it to node:http for local use;
 * it refuses to bind a non-loopback host unless the caller explicitly
 * passes allowNonLoopback (production hosting is a founder-gated deploy
 * decision, not something this slice switches on).
 *
 * Auth transport:
 *  - Web/PWA: HttpOnly session cookie (Secure in production,
 *    SameSite=Lax) + CSRF token header on every mutation. The CSRF
 *    token is returned in JSON and held in memory by the client.
 *  - Native app: Authorization: Bearer <session token> (token kept in
 *    OS keychain/keystore, never web storage). Bearer requests are not
 *    cookie-ambient, so CSRF does not apply.
 * Public registration is closed by default (paid onboarding provisions
 * accounts); it can be enabled explicitly for local development only.
 */
import { createServer } from 'node:http';
import { ApexError } from '../auth/errors.js';
import { RateLimiter } from '../auth/rate-limit.js';
import { levyAndLoomPlan } from '../integrations/contracts.js';
import {
  Environment,
  resolveEffectiveEnvironment,
} from '../feature-flags.js';
import { ApexService, apexServiceStore } from '../domain/apex-service.js';
import { DispatchService, dispatchConfiguration } from '../domain/dispatch-service.js';

export const SESSION_COOKIE = 'apex_session';
const DEFAULT_MAX_BODY_BYTES = 64 * 1024;

function jsonResponse(status, body, extraHeaders = {}) {
  return {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      'x-frame-options': 'DENY',
      'referrer-policy': 'no-referrer',
      'content-security-policy': "default-src 'none'; frame-ancestors 'none'",
      ...extraHeaders,
    },
    body: JSON.stringify(body),
  };
}

function errorResponse(error) {
  if (error instanceof ApexError) {
    const headers = {};
    if (error.retryAfterSeconds) headers['retry-after'] = String(error.retryAfterSeconds);
    return jsonResponse(
      error.status,
      {
        error: {
          code: error.code,
          message: error.message,
          ...(error.issues ? { issues: error.issues } : {}),
        },
      },
      headers,
    );
  }
  // Never leak internals (paths, stack, upstream bodies) to clients.
  return jsonResponse(500, {
    error: { code: 'INTERNAL_ERROR', message: 'Something went wrong. Try again.' },
  });
}

function parseCookies(header) {
  const cookies = {};
  if (typeof header !== 'string') return cookies;
  for (const part of header.split(';')) {
    const index = part.indexOf('=');
    if (index <= 0) continue;
    const name = part.slice(0, index).trim();
    const value = part.slice(index + 1).trim();
    try {
      cookies[name] = decodeURIComponent(value);
    } catch {
      cookies[name] = value;
    }
  }
  return cookies;
}

function sessionCookie(token, { secure, maxAgeSeconds }) {
  const parts = [
    `${SESSION_COOKIE}=${encodeURIComponent(token)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${maxAgeSeconds}`,
  ];
  if (secure) parts.push('Secure');
  return parts.join('; ');
}

function clearedCookie({ secure }) {
  const parts = [
    `${SESSION_COOKIE}=`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    'Max-Age=0',
  ];
  if (secure) parts.push('Secure');
  return parts.join('; ');
}

const HANDLER_OPTIONS = [
  'service',
  'environment',
  'allowPublicRegistration',
  'allowedOrigins',
  'maxBodyBytes',
  'cookieSecure',
  'dispatchService',
];

function unsafeConfig(message) {
  return new ApexError('UNSAFE_CONFIGURATION', message, { status: 500 });
}

export function createApexHttpHandler(options = {}) {
  // Round 2 (APEX-014): unsafe/unknown auth configuration fails closed
  // at construction. An override this handler does not recognise
  // (disableCsrf, sessionSecret, …) is refused, never silently ignored.
  if (options === null || typeof options !== 'object' || Array.isArray(options)) {
    throw unsafeConfig('HTTP handler options must be an object.');
  }
  for (const key of Object.keys(options)) {
    if (!HANDLER_OPTIONS.includes(key)) {
      throw unsafeConfig(
        `Unknown HTTP handler option "${key}"; refusing to ignore configuration.`,
      );
    }
  }
  const {
    service,
    environment,
    allowPublicRegistration = false,
    allowedOrigins = [],
    maxBodyBytes = DEFAULT_MAX_BODY_BYTES,
    cookieSecure = undefined,
    dispatchService = null,
  } = options;
  if (!service) throw new TypeError('createApexHttpHandler requires an ApexService.');
  if (dispatchService !== null && typeof dispatchService.submitDispatch !== 'function') {
    throw unsafeConfig('dispatchService must be a DispatchService.');
  }
  if (typeof allowPublicRegistration !== 'boolean') {
    throw unsafeConfig('allowPublicRegistration must be true or false.');
  }
  if (cookieSecure !== undefined && typeof cookieSecure !== 'boolean') {
    throw unsafeConfig('cookieSecure must be true or false.');
  }
  const effectiveEnvironment = resolveEffectiveEnvironment({ environment });
  if (effectiveEnvironment === Environment.PRODUCTION && cookieSecure === false) {
    throw unsafeConfig(
      'Session cookies must be Secure in production; cookieSecure: false is refused.',
    );
  }
  const secureCookies = cookieSecure ?? effectiveEnvironment === Environment.PRODUCTION;
  if (allowPublicRegistration && effectiveEnvironment === Environment.PRODUCTION) {
    throw new ApexError(
      'PUBLIC_REGISTRATION_FORBIDDEN_IN_PRODUCTION',
      'Public registration cannot be enabled in production; accounts are provisioned through paid onboarding.',
      { status: 500 },
    );
  }
  if (!Array.isArray(allowedOrigins)) {
    throw new TypeError('allowedOrigins must be a list of exact origins (never "*").');
  }
  for (const origin of allowedOrigins) {
    // Exact origins only: https (http loopback in development/test
    // only), no wildcard, credentials, path, query or fragment.
    let url = null;
    try {
      url = typeof origin === 'string' ? new URL(origin) : null;
    } catch {
      url = null;
    }
    const loopback = url && ['localhost', '127.0.0.1', '::1'].includes(url.hostname);
    if (
      !url ||
      origin.includes('*') ||
      url.username ||
      url.password ||
      url.pathname !== '/' ||
      url.search ||
      url.hash ||
      url.origin !== origin ||
      (url.protocol !== 'https:' &&
        !(
          url.protocol === 'http:' &&
          loopback &&
          effectiveEnvironment !== Environment.PRODUCTION
        ))
    ) {
      throw unsafeConfig(
        `allowedOrigins entry "${String(origin)}" is not an exact secure origin; ` +
          'use https origins (http loopback only outside production), never "*".',
      );
    }
  }
  // Round 3 (APEX-014): fail closed across the composed app. A
  // production handler paired with a development/test/unnamed service
  // (in-memory store, weak scrypt, lax limiter) is refused at
  // construction, however safe each half looks alone. Any named
  // service environment that differs from the handler's effective
  // environment is a mismatch in either direction.
  const serviceConfig =
    service !== null && typeof service === 'object' ? service.configuration : undefined;
  const serviceEnvironment =
    serviceConfig?.environment ??
    (typeof service?.environment === 'string' ? service.environment : null);
  if (serviceEnvironment !== null && serviceEnvironment !== effectiveEnvironment) {
    throw unsafeConfig(
      `Environment mismatch: HTTP handler is "${effectiveEnvironment}" but the ` +
        `injected service is "${serviceEnvironment}". Compose both for the same ` +
        'environment; refusing to start.',
    );
  }
  if (effectiveEnvironment === Environment.PRODUCTION) {
    const productionSafe =
      serviceConfig !== undefined &&
      serviceConfig.environment === Environment.PRODUCTION &&
      serviceConfig.storePersistentEncrypted === true &&
      Number.isInteger(serviceConfig.scryptN) &&
      serviceConfig.scryptN >= 32768 &&
      Number.isInteger(serviceConfig.loginRateLimit?.maxAttempts) &&
      serviceConfig.loginRateLimit.maxAttempts <= 10 &&
      Number.isFinite(serviceConfig.loginRateLimit?.windowMs) &&
      serviceConfig.loginRateLimit.windowMs >= 60 * 1000;
    if (!productionSafe) {
      throw unsafeConfig(
        'Production HTTP handler requires a production-configured service ' +
          '(environment "production", encrypted persistent storage — never ' +
          'in-memory — scrypt N>=32768, strict login rate limiting). The ' +
          'injected service is not production-safe; refusing to start.',
      );
    }
    if (secureCookies !== true) {
      throw unsafeConfig('Session cookies must be Secure in production.');
    }
  }
  // Round 4 (APEX-014/022/052): dispatch composition is verified, not
  // trusted. The dispatch service must be a real DispatchService
  // composed on THIS service and store, in THIS environment; a
  // development fixture ETA can therefore never serve a production
  // handler, and a hand-rolled submitDispatch object is refused.
  if (dispatchService !== null) {
    const meta = dispatchConfiguration(dispatchService);
    if (meta === null) {
      throw unsafeConfig(
        'dispatchService must be a real DispatchService (verified composition); refusing an unverified dispatch object.',
      );
    }
    if (meta.service !== service) {
      throw unsafeConfig(
        'dispatchService was composed on a different ApexService; compose service, store, dispatch and provider together.',
      );
    }
    if (meta.store !== apexServiceStore(service)) {
      throw unsafeConfig(
        'dispatchService was composed on a different store than the service; intake cannot commit atomically across stores.',
      );
    }
    if (meta.environment !== effectiveEnvironment) {
      throw unsafeConfig(
        `Environment mismatch: HTTP handler is "${effectiveEnvironment}" but dispatch is "${meta.environment}"` +
          (meta.configuration.etaIsFixtureProvider
            ? ' with a development fixture ETA provider'
            : '') +
          '. Refusing to start.',
      );
    }
    if (
      effectiveEnvironment === Environment.PRODUCTION &&
      meta.configuration.etaConfigured &&
      meta.configuration.etaProviderKind !== 'google-maps'
    ) {
      throw unsafeConfig(
        'Production dispatch requires the Google Maps ETA provider; fixture/unverified routing is refused.',
      );
    }
  }
  if (!Number.isInteger(maxBodyBytes) || maxBodyBytes < 1024 || maxBodyBytes > 1024 * 1024) {
    throw new TypeError('maxBodyBytes must be between 1KB and 1MB.');
  }
  const mutationLimiter = new RateLimiter({ maxAttempts: 120, windowMs: 60 * 1000 });

  function corsHeaders(request) {
    const origin = request.headers.origin;
    if (typeof origin === 'string' && allowedOrigins.includes(origin)) {
      return {
        'access-control-allow-origin': origin,
        'access-control-allow-credentials': 'true',
        vary: 'Origin',
      };
    }
    return {};
  }

  function parseBody(request) {
    if (request.body === undefined || request.body === null || request.body === '') return {};
    const contentType = String(request.headers['content-type'] ?? '');
    if (!contentType.toLowerCase().startsWith('application/json')) {
      throw new ApexError('UNSUPPORTED_MEDIA_TYPE', 'Send JSON (application/json).', {
        status: 415,
      });
    }
    const text = Buffer.isBuffer(request.body)
      ? request.body.toString('utf8')
      : typeof request.body === 'string'
        ? request.body
        : JSON.stringify(request.body);
    if (Buffer.byteLength(text, 'utf8') > maxBodyBytes) {
      throw new ApexError('BODY_TOO_LARGE', 'That request is too large.', { status: 413 });
    }
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new ApexError('INVALID_JSON', 'That request was not valid JSON.', { status: 400 });
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new ApexError('INVALID_JSON', 'Send a JSON object.', { status: 400 });
    }
    return parsed;
  }

  function sessionTokenFrom(request) {
    const authorization = request.headers.authorization;
    if (typeof authorization === 'string' && authorization.startsWith('Bearer ')) {
      return { token: authorization.slice('Bearer '.length).trim(), via: 'bearer' };
    }
    const cookies = parseCookies(request.headers.cookie);
    if (cookies[SESSION_COOKIE]) return { token: cookies[SESSION_COOKIE], via: 'cookie' };
    return { token: null, via: null };
  }

  async function requireAuth(request, { mutation = false } = {}) {
    const { token, via } = sessionTokenFrom(request);
    const principal = await service.requirePrincipal(token);
    if (mutation && via === 'cookie') {
      // Cookie auth is ambient: require the CSRF header, and when an
      // Origin is present it must be allowlisted (or same-host).
      const origin = request.headers.origin;
      if (typeof origin === 'string' && origin !== '') {
        let originHost = null;
        try {
          originHost = new URL(origin).host;
        } catch {
          originHost = null;
        }
        const sameHost = originHost !== null && originHost === request.headers.host;
        if (!sameHost && !allowedOrigins.includes(origin)) {
          throw new ApexError('ORIGIN_FORBIDDEN', 'That origin cannot make changes.', {
            status: 403,
          });
        }
      }
      if (!service.verifyCsrf(principal, request.headers['x-apex-csrf'])) {
        throw new ApexError(
          'CSRF_TOKEN_INVALID',
          'Your session needs refreshing before that change can be made. Reload and try again.',
          { status: 403 },
        );
      }
    }
    return { principal, token, via };
  }

  function wantsBearerToken(request) {
    // The raw session token is only ever returned in JSON when a native
    // client explicitly asks for bearer delivery (to store in the OS
    // keychain/keystore). Web responses carry the HttpOnly cookie only,
    // so page script can never read the token.
    return request?.headers?.['x-apex-token-delivery'] === 'bearer';
  }

  function authSuccess(result, status = 200, request = null) {
    const maxAgeSeconds = Math.max(
      0,
      Math.floor((Date.parse(result.session.expiresAt) - Date.now()) / 1000),
    );
    return jsonResponse(
      status,
      {
        account: result.account,
        user: result.user,
        csrfToken: result.session.csrfToken,
        sessionExpiresAt: result.session.expiresAt,
        ...(wantsBearerToken(request) ? { sessionToken: result.session.token } : {}),
      },
      { 'set-cookie': sessionCookie(result.session.token, { secure: secureCookies, maxAgeSeconds }) },
    );
  }

  const routes = [
    {
      method: 'GET',
      pattern: /^\/health$/,
      handler: async () => jsonResponse(200, { ok: true }),
    },
    {
      method: 'POST',
      pattern: /^\/auth\/register$/,
      handler: async (request) => {
        if (!allowPublicRegistration) {
          throw new ApexError(
            'REGISTRATION_CLOSED',
            'Apex accounts are set up through onboarding. Sign in, or use your invite link.',
            { status: 403 },
          );
        }
        const result = await service.provisionAccount(parseBody(request));
        return authSuccess(result, 201, request);
      },
    },
    {
      method: 'POST',
      pattern: /^\/auth\/login$/,
      handler: async (request) => {
        const body = parseBody(request);
        const result = await service.login({
          email: body.email,
          password: body.password,
          ip: request.ip ?? 'unknown',
        });
        return authSuccess(result, 200, request);
      },
    },
    {
      method: 'POST',
      pattern: /^\/auth\/accept-invite$/,
      handler: async (request) => {
        const body = parseBody(request);
        const result = await service.acceptInvite({
          inviteToken: body.inviteToken,
          password: body.password,
        });
        return authSuccess(result, 201, request);
      },
    },
    {
      method: 'POST',
      pattern: /^\/auth\/logout$/,
      handler: async (request) => {
        const { token } = await requireAuth(request, { mutation: true });
        await service.logout(token);
        return jsonResponse(
          200,
          { ok: true },
          { 'set-cookie': clearedCookie({ secure: secureCookies }) },
        );
      },
    },
    {
      method: 'POST',
      pattern: /^\/auth\/revoke-sessions$/,
      handler: async (request) => {
        const { principal } = await requireAuth(request, { mutation: true });
        const result = await service.revokeAllSessions(principal);
        return jsonResponse(200, result, {
          'set-cookie': clearedCookie({ secure: secureCookies }),
        });
      },
    },
    {
      method: 'POST',
      pattern: /^\/auth\/change-password$/,
      handler: async (request) => {
        const { principal } = await requireAuth(request, { mutation: true });
        const body = parseBody(request);
        const result = await service.changePassword(principal, body);
        const maxAgeSeconds = Math.max(
          0,
          Math.floor((Date.parse(result.session.expiresAt) - Date.now()) / 1000),
        );
        return jsonResponse(
          200,
          {
            ok: true,
            csrfToken: result.session.csrfToken,
            sessionExpiresAt: result.session.expiresAt,
            ...(wantsBearerToken(request)
              ? { sessionToken: result.session.token }
              : {}),
          },
          {
            'set-cookie': sessionCookie(result.session.token, {
              secure: secureCookies,
              maxAgeSeconds,
            }),
          },
        );
      },
    },
    {
      method: 'GET',
      pattern: /^\/me$/,
      handler: async (request) => {
        const { principal } = await requireAuth(request);
        return jsonResponse(200, {
          user: {
            id: principal.userId,
            accountId: principal.accountId,
            email: principal.email,
            displayName: principal.displayName,
            role: principal.role,
          },
          account: { id: principal.accountId, businessName: principal.businessName },
          csrfToken: principal.csrfToken,
          sessionExpiresAt: principal.sessionExpiresAt,
        });
      },
    },
    {
      method: 'POST',
      pattern: /^\/invites$/,
      handler: async (request) => {
        const { principal } = await requireAuth(request, { mutation: true });
        return jsonResponse(201, await service.createInvite(principal, parseBody(request)));
      },
    },
    {
      method: 'GET',
      pattern: /^\/settings$/,
      handler: async (request) => {
        const { principal } = await requireAuth(request);
        return jsonResponse(200, await service.getSettings(principal));
      },
    },
    {
      method: 'PUT',
      pattern: /^\/settings$/,
      handler: async (request) => {
        const { principal } = await requireAuth(request, { mutation: true });
        return jsonResponse(200, await service.saveSettings(principal, parseBody(request)));
      },
    },
    {
      method: 'GET',
      pattern: /^\/rate-card$/,
      handler: async (request) => {
        const { principal } = await requireAuth(request);
        return jsonResponse(200, await service.getRateCard(principal));
      },
    },
    {
      method: 'PUT',
      pattern: /^\/rate-card$/,
      handler: async (request) => {
        const { principal } = await requireAuth(request, { mutation: true });
        return jsonResponse(200, await service.saveRateCard(principal, parseBody(request)));
      },
    },
    {
      method: 'POST',
      pattern: /^\/quotes$/,
      handler: async (request) => {
        const { principal } = await requireAuth(request, { mutation: true });
        return jsonResponse(201, await service.createQuoteRecord(principal, parseBody(request)));
      },
    },
    {
      method: 'GET',
      pattern: /^\/quotes$/,
      handler: async (request, _match, query) => {
        const { principal } = await requireAuth(request);
        const statusParam = query.get('status');
        return jsonResponse(
          200,
          await service.listQuotes(principal, {
            status: statusParam === 'all' ? null : (statusParam ?? 'Pending Review'),
            limit: query.has('limit') ? Number(query.get('limit')) : 50,
            offset: query.has('offset') ? Number(query.get('offset')) : 0,
          }),
        );
      },
    },
    {
      method: 'GET',
      pattern: /^\/quotes\/([^/]+)$/,
      handler: async (request, match) => {
        const { principal } = await requireAuth(request);
        return jsonResponse(200, await service.getQuote(principal, decodeURIComponent(match[1])));
      },
    },
    {
      method: 'PUT',
      pattern: /^\/quotes\/([^/]+)\/lines$/,
      handler: async (request, match) => {
        const { principal } = await requireAuth(request, { mutation: true });
        return jsonResponse(
          200,
          await service.reviseQuoteLines(
            principal,
            decodeURIComponent(match[1]),
            parseBody(request),
          ),
        );
      },
    },
    {
      method: 'PUT',
      pattern: /^\/quotes\/([^/]+)\/appointment$/,
      handler: async (request, match) => {
        const { principal } = await requireAuth(request, { mutation: true });
        return jsonResponse(
          200,
          await service.reviseQuoteAppointment(
            principal,
            decodeURIComponent(match[1]),
            parseBody(request),
          ),
        );
      },
    },
    {
      method: 'POST',
      pattern: /^\/quotes\/([^/]+)\/appointment-effects$/,
      handler: async (request, match) => {
        const { principal } = await requireAuth(request, { mutation: true });
        return jsonResponse(
          200,
          await service.enqueueAppointmentEffects(
            principal,
            decodeURIComponent(match[1]),
            parseBody(request),
          ),
        );
      },
    },
    {
      method: 'POST',
      pattern: /^\/quotes\/([^/]+)\/decision$/,
      handler: async (request, match) => {
        const { principal } = await requireAuth(request, { mutation: true });
        return jsonResponse(
          200,
          await service.decideQuote(principal, decodeURIComponent(match[1]), parseBody(request)),
        );
      },
    },
    {
      method: 'POST',
      pattern: /^\/holds$/,
      handler: async (request) => {
        const { principal } = await requireAuth(request, { mutation: true });
        return jsonResponse(201, await service.createHoldRecord(principal, parseBody(request)));
      },
    },
    {
      method: 'GET',
      pattern: /^\/holds$/,
      handler: async (request) => {
        const { principal } = await requireAuth(request);
        return jsonResponse(200, await service.listHolds(principal));
      },
    },
    {
      method: 'POST',
      pattern: /^\/holds\/([^/]+)\/decision$/,
      handler: async (request, match) => {
        const { principal } = await requireAuth(request, { mutation: true });
        return jsonResponse(
          200,
          await service.transitionHoldRecord(
            principal,
            decodeURIComponent(match[1]),
            parseBody(request),
          ),
        );
      },
    },
    {
      // Voice/manual dispatch (APEX-001/029/030). Without an injected
      // DispatchService the route is honestly unavailable, never a
      // silent fallback that skips appointment/ETA/gate checks.
      method: 'POST',
      pattern: /^\/dispatch$/,
      handler: async (request) => {
        const { principal } = await requireAuth(request, { mutation: true });
        if (!dispatchService) {
          throw new ApexError(
            'DISPATCH_NOT_CONFIGURED',
            'Dispatch is not switched on in this build yet. Nothing was submitted.',
            { status: 503 },
          );
        }
        const result = await dispatchService.submitDispatch(principal, parseBody(request));
        return jsonResponse(result.duplicate ? 200 : 201, result);
      },
    },
    {
      // Fixed Levy & Loom plan (APEX-035): £495 + £79/month, no free
      // plan/discounts. Read-only; checkout activation is founder-gated.
      method: 'GET',
      pattern: /^\/payments\/plan$/,
      handler: async (request) => {
        await requireAuth(request);
        return jsonResponse(200, { plan: levyAndLoomPlan() });
      },
    },
    {
      method: 'GET',
      pattern: /^\/outbox$/,
      handler: async (request) => {
        const { principal } = await requireAuth(request);
        return jsonResponse(200, await service.listOutbox(principal));
      },
    },
  ];

  return async function handle(request) {
    const normalized = {
      method: String(request.method ?? 'GET').toUpperCase(),
      url: String(request.url ?? '/'),
      headers: Object.fromEntries(
        Object.entries(request.headers ?? {}).map(([name, value]) => [
          name.toLowerCase(),
          value,
        ]),
      ),
      body: request.body,
      ip: request.ip,
    };
    const cors = corsHeaders(normalized);
    try {
      const url = new URL(normalized.url, 'http://apex.local');
      if (normalized.method === 'OPTIONS') {
        if (Object.keys(cors).length === 0) {
          throw new ApexError('ORIGIN_FORBIDDEN', 'That origin is not allowed.', { status: 403 });
        }
        return {
          status: 204,
          headers: {
            ...cors,
            'access-control-allow-methods': 'GET, POST, PUT, OPTIONS',
            'access-control-allow-headers': 'content-type, authorization, x-apex-csrf, x-apex-token-delivery',
            'access-control-max-age': '600',
          },
          body: '',
        };
      }
      const pathMatches = routes.filter((route) => route.pattern.test(url.pathname));
      if (pathMatches.length === 0) {
        throw new ApexError('NOT_FOUND', 'Not found.', { status: 404 });
      }
      const route = pathMatches.find((candidate) => candidate.method === normalized.method);
      if (!route) {
        throw new ApexError('METHOD_NOT_ALLOWED', 'That method is not allowed here.', {
          status: 405,
        });
      }
      if (normalized.method !== 'GET') {
        const key = `mutation:${normalized.ip ?? 'unknown'}:${url.pathname}`;
        mutationLimiter.assertAllowed(key);
        mutationLimiter.recordFailure(key); // counts attempts, success or not
      }
      const response = await route.handler(
        normalized,
        url.pathname.match(route.pattern),
        url.searchParams,
      );
      return { ...response, headers: { ...response.headers, ...cors } };
    } catch (error) {
      const response = errorResponse(error);
      return { ...response, headers: { ...response.headers, ...cors } };
    }
  };
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1', 'localhost']);

/**
 * node:http adapter for local development. Non-loopback binding requires
 * an explicit allowNonLoopback opt-in so this slice can never quietly
 * become a production server.
 */
export function createApexHttpServer(handlerOptions, serverOptions = {}) {
  for (const key of Object.keys(serverOptions ?? {})) {
    if (!['host', 'allowNonLoopback'].includes(key)) {
      throw unsafeConfig(
        `Unknown HTTP server option "${key}"; refusing to ignore configuration.`,
      );
    }
  }
  const { host = '127.0.0.1', allowNonLoopback = false } = serverOptions ?? {};
  if (typeof allowNonLoopback !== 'boolean') {
    throw unsafeConfig('allowNonLoopback must be true or false.');
  }
  if (!LOOPBACK_HOSTS.has(host) && !allowNonLoopback) {
    throw new ApexError(
      'NON_LOOPBACK_BIND_REFUSED',
      `Refusing to bind ${host}: this local slice binds loopback only unless allowNonLoopback is set deliberately.`,
      { status: 500 },
    );
  }
  const handle = createApexHttpHandler(handlerOptions);
  const maxBodyBytes = handlerOptions.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  const server = createServer((req, res) => {
    const chunks = [];
    let received = 0;
    let tooLarge = false;
    req.on('data', (chunk) => {
      received += chunk.length;
      if (received > maxBodyBytes) {
        tooLarge = true;
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', async () => {
      const response = tooLarge
        ? errorResponse(
            new ApexError('BODY_TOO_LARGE', 'That request is too large.', { status: 413 }),
          )
        : await handle({
            method: req.method,
            url: req.url,
            headers: req.headers,
            body: Buffer.concat(chunks),
            ip: req.socket.remoteAddress,
          });
      res.writeHead(response.status, response.headers);
      res.end(response.body);
    });
    req.on('error', () => {
      if (!res.headersSent) {
        const response = errorResponse(new Error('request error'));
        res.writeHead(response.status, response.headers);
        res.end(response.body);
      }
    });
  });
  server.apexHost = host;
  return server;
}

const APPLICATION_OPTIONS = [
  'store',
  'now',
  'scryptParams',
  'loginRateLimit',
  'environment',
  'allowPublicRegistration',
  'allowedOrigins',
  'maxBodyBytes',
  'cookieSecure',
  'dispatchService',
  'etaService',
];

/**
 * Composed application factory (APEX-014 rounds 3-4): one environment
 * is passed to the service, dispatch and HTTP handler, so the halves
 * cannot drift into a production handler over a non-production
 * service or a development fixture provider. Unknown options are
 * refused, never ignored.
 *
 * Dispatch composition (round 4 — the supported dispatchService
 * option is honoured, never silently dropped):
 *  - etaService: the factory builds DispatchService on the factory
 *    service+store in the factory environment (fixture ETA therefore
 *    refuses a production factory at construction).
 *  - dispatchService: a prebuilt DispatchService is used with ITS
 *    service+store as the application service+store; conflicting
 *    store/scrypt/rate-limit options, a mismatched environment, or a
 *    different etaService alongside it are refused.
 *  - both/neither accordingly; neither leaves /dispatch honestly 503.
 * Returns { service, handle, environment, dispatchService } —
 * construction only; binding a socket / deploying remains a separate,
 * founder-gated step.
 */
export function createApexApplication(options = {}) {
  if (options === null || typeof options !== 'object' || Array.isArray(options)) {
    throw unsafeConfig('Application options must be an object.');
  }
  for (const key of Object.keys(options)) {
    if (!APPLICATION_OPTIONS.includes(key)) {
      throw unsafeConfig(
        `Unknown application option "${key}"; refusing to ignore configuration.`,
      );
    }
  }
  const {
    store,
    now,
    scryptParams,
    loginRateLimit,
    environment,
    allowPublicRegistration,
    allowedOrigins,
    maxBodyBytes,
    cookieSecure,
    dispatchService: suppliedDispatch = null,
    etaService = null,
  } = options;
  const effectiveEnvironment = resolveEffectiveEnvironment({ environment });
  let service;
  let dispatchService = null;
  if (suppliedDispatch !== null) {
    const meta = dispatchConfiguration(suppliedDispatch);
    if (meta === null) {
      throw unsafeConfig(
        'dispatchService must be a real DispatchService (verified composition); refusing an unverified dispatch object.',
      );
    }
    if (meta.environment !== effectiveEnvironment) {
      throw unsafeConfig(
        `Environment mismatch: application is "${effectiveEnvironment}" but dispatch is "${meta.environment}"` +
          (meta.configuration.etaIsFixtureProvider
            ? ' with a development fixture ETA provider'
            : '') +
          '. Refusing to start.',
      );
    }
    if (store !== undefined && store !== meta.store) {
      throw unsafeConfig(
        'dispatchService was composed on a different store than the supplied store; compose them together or omit one.',
      );
    }
    if (now !== undefined || scryptParams !== undefined || loginRateLimit !== undefined) {
      throw unsafeConfig(
        'now/scryptParams/loginRateLimit cannot be applied to a prebuilt dispatchService; compose the application from store+etaService instead.',
      );
    }
    if (etaService !== null && etaService !== meta.etaService) {
      throw unsafeConfig(
        'etaService does not match the ETA service the supplied dispatchService was composed with.',
      );
    }
    service = meta.service;
    dispatchService = suppliedDispatch;
  } else {
    service = new ApexService({
      store,
      ...(now !== undefined ? { now } : {}),
      ...(scryptParams !== undefined ? { scryptParams } : {}),
      ...(loginRateLimit !== undefined ? { loginRateLimit } : {}),
      environment: effectiveEnvironment,
    });
    if (etaService !== null) {
      dispatchService = new DispatchService({
        service,
        store,
        etaService,
        ...(now !== undefined ? { now } : {}),
        environment: effectiveEnvironment,
      });
    }
  }
  const handle = createApexHttpHandler({
    service,
    environment: effectiveEnvironment,
    ...(allowPublicRegistration !== undefined ? { allowPublicRegistration } : {}),
    ...(allowedOrigins !== undefined ? { allowedOrigins } : {}),
    ...(maxBodyBytes !== undefined ? { maxBodyBytes } : {}),
    ...(cookieSecure !== undefined ? { cookieSecure } : {}),
    ...(dispatchService !== null ? { dispatchService } : {}),
  });
  return Object.freeze({
    service,
    handle,
    environment: effectiveEnvironment,
    dispatchService,
  });
}
