import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  ApexService,
  EncryptedFileStore,
  MemoryStore,
  createApexApplication,
  createApexHttpHandler,
  createApexHttpServer,
} from '../src/index.js';

const OWNER = {
  businessName: 'Test Plumbing Ltd',
  displayName: 'Test Owner',
  email: 'owner@example.co.uk',
  password: 'correct horse battery staple',
};

function makeHandler(options = {}) {
  const service = new ApexService({
    store: new MemoryStore(),
    scryptParams: { N: 16384 },
  });
  const handle = createApexHttpHandler({
    service,
    environment: 'development',
    allowPublicRegistration: true,
    allowedOrigins: ['https://app.example.co.uk'],
    ...options,
  });
  return { service, handle };
}

async function call(handle, method, url, { body, headers = {}, ip = '127.0.0.1' } = {}) {
  const response = await handle({
    method,
    url,
    ip,
    headers: { 'content-type': 'application/json', ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { ...response, json: response.body ? JSON.parse(response.body) : null };
}

async function register(handle, overrides = {}) {
  const response = await call(handle, 'POST', '/auth/register', {
    body: { ...OWNER, ...overrides },
    headers: { 'x-apex-token-delivery': 'bearer' },
  });
  assert.equal(response.status, 201, response.body);
  return response;
}

function bearer(response) {
  return { authorization: `Bearer ${response.json.sessionToken}` };
}

function quoteBody() {
  return {
    customer: { name: 'Customer One', email: 'customer@example.co.uk', phone: '07000000000' },
    job: { trade: 'Plumbing', summary: 'Fix the tap', sitePostcode: 'SW6', siteAddress: '1 Test Street' },
    lines: [{ description: 'Labour', quantity: 1, ratePence: 5000 }],
  };
}

test('registration is closed by default and forbidden in production', async () => {
  const { handle } = makeHandler({ allowPublicRegistration: false });
  const closed = await call(handle, 'POST', '/auth/register', { body: OWNER });
  assert.equal(closed.status, 403);
  assert.equal(closed.json.error.code, 'REGISTRATION_CLOSED');

  const service = new ApexService({ store: new MemoryStore(), scryptParams: { N: 16384 } });
  assert.throws(
    () =>
      createApexHttpHandler({
        service,
        environment: 'production',
        allowPublicRegistration: true,
      }),
    /cannot be enabled in production/,
  );
  assert.throws(
    () => createApexHttpHandler({ service, environment: 'development', allowedOrigins: ['*'] }),
    /never "\*"/,
  );
});

test('cookie auth: HttpOnly cookie, CSRF required for mutations, origin checked', async () => {
  const { handle } = makeHandler();
  const registered = await register(handle);
  const cookie = registered.headers['set-cookie'];
  assert.match(cookie, /apex_session=/);
  assert.match(cookie, /HttpOnly/);
  assert.match(cookie, /SameSite=Lax/);
  assert.doesNotMatch(cookie, /Secure/, 'loopback development cookie is not Secure-only');
  const cookieHeader = { cookie: cookie.split(';')[0] };

  const me = await call(handle, 'GET', '/me', { headers: cookieHeader });
  assert.equal(me.status, 200);
  assert.equal(me.json.csrfToken, registered.json.csrfToken);

  const noCsrf = await call(handle, 'POST', '/quotes', { body: quoteBody(), headers: cookieHeader });
  assert.equal(noCsrf.status, 403);
  assert.equal(noCsrf.json.error.code, 'CSRF_TOKEN_INVALID');

  const badOrigin = await call(handle, 'POST', '/quotes', {
    body: quoteBody(),
    headers: {
      ...cookieHeader,
      'x-apex-csrf': registered.json.csrfToken,
      origin: 'https://evil.example',
      host: 'apex.local',
    },
  });
  assert.equal(badOrigin.status, 403);
  assert.equal(badOrigin.json.error.code, 'ORIGIN_FORBIDDEN');

  const ok = await call(handle, 'POST', '/quotes', {
    body: quoteBody(),
    headers: { ...cookieHeader, 'x-apex-csrf': registered.json.csrfToken },
  });
  assert.equal(ok.status, 201, ok.body);

  // Bearer (native) mutations need no CSRF token.
  const bearerOk = await call(handle, 'POST', '/quotes', {
    body: quoteBody(),
    headers: bearer(registered),
  });
  assert.equal(bearerOk.status, 201);
});

test('production cookies are Secure; unauthenticated and bad tokens get 401', async () => {
  // Round 3: a production handler requires a production-safe service,
  // so compose one properly (encrypted store, production scrypt).
  const dir = await mkdtemp(path.join(tmpdir(), 'apex-prod-'));
  const store = await EncryptedFileStore.open({
    filePath: path.join(dir, 'state.enc'),
    encryptionKey: Buffer.from(
      Array.from({ length: 32 }, (_, i) => (i * 37 + 11) % 256),
    ).toString('base64'),
  });
  const { service, handle } = createApexApplication({
    store,
    environment: 'production',
    scryptParams: { N: 32768 },
    allowedOrigins: ['https://app.example.co.uk'],
  });
  await service.provisionAccount(OWNER);
  const login = await call(handle, 'POST', '/auth/login', {
    body: { email: OWNER.email, password: OWNER.password },
  });
  assert.equal(login.status, 200);
  assert.ok(!('sessionToken' in login.json), 'web login never returns the raw token to page script');
  assert.match(login.headers['set-cookie'], /Secure/);
  assert.match(login.headers['set-cookie'], /HttpOnly/);

  for (const headers of [{}, { authorization: 'Bearer apex_sess_forged' }, { cookie: 'apex_session=forged' }]) {
    const response = await call(handle, 'GET', '/me', { headers });
    assert.equal(response.status, 401);
    assert.equal(response.json.error.code, 'UNAUTHENTICATED');
  }
  await rm(dir, { recursive: true, force: true });
});

test('full wiring flow: settings/rate-card/quotes/decision/outbox over HTTP', async () => {
  const { handle } = makeHandler();
  const registered = await register(handle);
  const auth = bearer(registered);

  const settings = await call(handle, 'PUT', '/settings', {
    headers: auth,
    body: {
      serviceArea: { outwardPostcodes: ['SW6'] },
      schedule: { workingDays: [1, 2, 3, 4, 5], startTime: '08:00', endTime: '17:00' },
      capacity: { maxJobsPerDay: 4, maxOperatives: 2 },
    },
  });
  assert.equal(settings.status, 200, settings.body);
  assert.equal(settings.json.settings.autoConfirmEnabled, false, 'auto-confirm defaults OFF');

  const rateCard = await call(handle, 'PUT', '/rate-card', {
    headers: auth,
    body: { hourlyRatePence: 6000, calloutFeePence: null },
  });
  assert.equal(rateCard.json.rateCard.calloutFeePence, null);

  const created = await call(handle, 'POST', '/quotes', { headers: auth, body: quoteBody() });
  assert.equal(created.status, 201);
  const quoteId = created.json.quote.id;
  assert.equal(created.json.quote.status, 'Pending Review', 'never Sent by default');

  const list = await call(handle, 'GET', '/quotes', { headers: auth });
  assert.equal(list.json.quotes.length, 1);
  const item = list.json.quotes[0];
  assert.equal(item.customerName, 'Customer One');
  assert.ok(!('customer' in item), 'list is whitelisted');
  assert.ok(!JSON.stringify(item).includes('customer@example.co.uk'), 'no email leak in list');
  assert.ok(!JSON.stringify(item).includes('07000000000'), 'no phone leak in list');
  assert.ok(!JSON.stringify(item).includes('1 Test Street'), 'no full address in list');

  const decision = await call(handle, 'POST', `/quotes/${quoteId}/decision`, {
    headers: auth,
    body: { decisionId: 'dec_http_001', type: 'approve', reviewedVersion: created.json.quote.quoteVersion },
  });
  assert.equal(decision.json.applied, true);
  const replay = await call(handle, 'POST', `/quotes/${quoteId}/decision`, {
    headers: auth,
    body: { decisionId: 'dec_http_001', type: 'approve', reviewedVersion: created.json.quote.quoteVersion },
  });
  assert.equal(replay.json.duplicate, true);
  const outbox = await call(handle, 'GET', '/outbox', { headers: auth });
  assert.equal(outbox.json.outbox.length, 1);
  assert.equal(outbox.json.outbox[0].status, 'pending');
  assert.ok(!JSON.stringify(outbox.json).includes('customer@example.co.uk'));
});

test('cross-account HTTP access is 404 and lists stay empty', async () => {
  const { handle } = makeHandler();
  const alice = await register(handle);
  const bob = await register(handle, { email: 'bob@example.co.uk', businessName: 'Bob Heating' });
  const created = await call(handle, 'POST', '/quotes', { headers: bearer(alice), body: quoteBody() });
  const quoteId = created.json.quote.id;
  for (const [method, url, body] of [
    ['GET', `/quotes/${quoteId}`, undefined],
    ['POST', `/quotes/${quoteId}/decision`, { decisionId: 'dec_bob_http1', type: 'approve' }],
    ['PUT', `/quotes/${quoteId}/lines`, { lines: [] }],
  ]) {
    const response = await call(handle, method, url, { headers: bearer(bob), body });
    assert.equal(response.status, 404, `${method} ${url}`);
  }
  const bobList = await call(handle, 'GET', '/quotes?status=all', { headers: bearer(bob) });
  assert.deepEqual(bobList.json.quotes, []);
});

test('request hygiene: JSON only, size cap, unknown routes, methods, security headers', async () => {
  const { handle } = makeHandler({ maxBodyBytes: 1024 });
  const registered = await register(handle);
  const auth = bearer(registered);

  const wrongType = await handle({
    method: 'POST',
    url: '/quotes',
    ip: '127.0.0.1',
    headers: { 'content-type': 'text/plain', ...auth },
    body: 'hello',
  });
  assert.equal(wrongType.status, 415);

  const badJson = await handle({
    method: 'POST',
    url: '/quotes',
    ip: '127.0.0.1',
    headers: { 'content-type': 'application/json', ...auth },
    body: '{nope',
  });
  assert.equal(badJson.status, 400);

  const tooLarge = await call(handle, 'POST', '/quotes', {
    headers: auth,
    body: { ...quoteBody(), job: { summary: 'x'.repeat(5000) } },
  });
  assert.equal(tooLarge.status, 413);

  assert.equal((await call(handle, 'GET', '/nope', { headers: auth })).status, 404);
  assert.equal((await call(handle, 'DELETE', '/quotes', { headers: auth })).status, 405);

  const health = await call(handle, 'GET', '/health');
  assert.equal(health.status, 200);
  assert.equal(health.headers['x-content-type-options'], 'nosniff');
  assert.equal(health.headers['cache-control'], 'no-store');
  assert.match(health.headers['content-security-policy'], /default-src 'none'/);
});

test('CORS: exact allowlist only, never wildcard, preflight gated', async () => {
  const { handle } = makeHandler();
  const allowed = await handle({
    method: 'OPTIONS',
    url: '/quotes',
    ip: '127.0.0.1',
    headers: { origin: 'https://app.example.co.uk' },
  });
  assert.equal(allowed.status, 204);
  assert.equal(allowed.headers['access-control-allow-origin'], 'https://app.example.co.uk');
  assert.equal(allowed.headers['access-control-allow-credentials'], 'true');

  const denied = await handle({
    method: 'OPTIONS',
    url: '/quotes',
    ip: '127.0.0.1',
    headers: { origin: 'https://evil.example' },
  });
  assert.equal(denied.status, 403);
  assert.ok(!('access-control-allow-origin' in denied.headers));
});

test('logout revokes the session and clears the cookie', async () => {
  const { handle } = makeHandler();
  const registered = await register(handle);
  const auth = bearer(registered);
  const logout = await call(handle, 'POST', '/auth/logout', { headers: auth, body: {} });
  assert.equal(logout.status, 200);
  assert.match(logout.headers['set-cookie'], /Max-Age=0/);
  assert.equal((await call(handle, 'GET', '/me', { headers: auth })).status, 401);
});

test('real socket: loopback server serves the handler; non-loopback refused', async () => {
  const service = new ApexService({ store: new MemoryStore(), scryptParams: { N: 16384 } });
  assert.throws(
    () =>
      createApexHttpServer(
        { service, environment: 'development' },
        { host: '0.0.0.0' },
      ),
    /loopback only/,
  );
  const server = createApexHttpServer(
    { service, environment: 'development', allowPublicRegistration: true },
    { host: '127.0.0.1' },
  );
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const { port } = server.address();
    const response = await fetch(`http://127.0.0.1:${port}/health`);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { ok: true });
    const registered = await fetch(`http://127.0.0.1:${port}/auth/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(OWNER),
    });
    assert.equal(registered.status, 201);
    assert.match(registered.headers.get('set-cookie'), /HttpOnly/);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
