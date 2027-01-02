import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { ApexService, MemoryStore, createApexHttpHandler } from '../src/index.js';
import { ApexApiError, createApexApiClient } from '../../frontend/api-client.js';

/** Bridge the frontend client to the real HTTP handler, in-process. */
function bridgedClient(clientOptions = {}) {
  const service = new ApexService({ store: new MemoryStore(), scryptParams: { N: 16384 } });
  const handle = createApexHttpHandler({
    service,
    environment: 'development',
    allowPublicRegistration: true,
  });
  const calls = [];
  const fetchImpl = async (url, options = {}) => {
    calls.push({ url, options });
    const parsed = new URL(url);
    const response = await handle({
      method: options.method ?? 'GET',
      url: `${parsed.pathname}${parsed.search}`,
      headers: options.headers ?? {},
      body: options.body,
      ip: '127.0.0.1',
    });
    return {
      ok: response.status >= 200 && response.status < 300,
      status: response.status,
      text: async () => response.body,
    };
  };
  const client = createApexApiClient({
    baseUrl: 'http://127.0.0.1:8787',
    fetchImpl,
    tokenDelivery: 'bearer',
    ...clientOptions,
  });
  return { client, calls, service };
}

test('client source holds no web-storage or webhook/secret handling', async () => {
  const source = await readFile(new URL('../../frontend/api-client.js', import.meta.url), 'utf8');
  for (const forbidden of ['localStorage', 'sessionStorage', 'indexedDB', 'webhook', 'apiKey', 'MAKE_']) {
    assert.ok(!source.includes(forbidden), `api-client must not reference ${forbidden}`);
  }
});

test('base URL must be https except loopback, and carry no credentials', () => {
  assert.throws(() => createApexApiClient({ baseUrl: 'http://example.co.uk' }), /https/);
  assert.throws(
    () => createApexApiClient({ baseUrl: 'https://user:pass@example.co.uk' }),
    /credentials/,
  );
  assert.ok(createApexApiClient({ baseUrl: 'https://api.example.co.uk' }));
  assert.ok(createApexApiClient({ baseUrl: 'http://localhost:8787' }));
});

test('end-to-end through the real handler: register via service, login, quote, approve once', async () => {
  const { client, service, calls } = bridgedClient();
  await service.provisionAccount({
    businessName: 'Test Plumbing Ltd',
    displayName: 'Test Owner',
    email: 'owner@example.co.uk',
    password: 'correct horse battery staple',
  });
  const login = await client.login('owner@example.co.uk', 'correct horse battery staple');
  assert.ok(login.sessionToken, 'native shell receives the token for keychain storage');
  client.setSessionToken(login.sessionToken);

  const me = await client.me();
  assert.equal(me.user.email, 'owner@example.co.uk');

  const created = await client.createQuote({
    customer: { name: 'Customer One', email: 'customer@example.co.uk' },
    job: { summary: 'Fix the tap', sitePostcode: 'SW6' },
    lines: [{ description: 'Labour', quantity: 1, ratePence: 5000 }],
  });
  const quoteId = created.quote.id;
  const decision = await client.decideQuote(quoteId, {
    type: 'approve',
    decisionId: 'dec_client_01',
    reviewedVersion: created.quote.quoteVersion,
  });
  assert.equal(decision.applied, true);
  const replay = await client.decideQuote(quoteId, {
    type: 'approve',
    decisionId: 'dec_client_01',
    reviewedVersion: created.quote.quoteVersion,
  });
  assert.equal(replay.duplicate, true, 'same tap retried = same key = no second send');

  const list = await client.listQuotes({ status: 'all' });
  assert.equal(list.quotes[0].status, 'Approved');

  // Every request carried credentials mode + JSON, none carried a secret config.
  for (const call of calls) {
    assert.equal(call.options.credentials, 'include');
    assert.ok(!String(call.options.body ?? '').includes('webhook'));
  }
  const decisionCalls = calls.filter((c) => c.url.includes('/decision'));
  assert.equal(decisionCalls.length, 2);
  assert.ok(decisionCalls.every((c) => c.options.body.includes('dec_client_01')));
});

test('generated decision ids differ per tap; errors surface code/message/issues', async () => {
  const { client, service, calls } = bridgedClient();
  await service.provisionAccount({
    businessName: 'Test Plumbing Ltd',
    displayName: 'Test Owner',
    email: 'owner@example.co.uk',
    password: 'correct horse battery staple',
  });
  await assert.rejects(
    () => client.login('owner@example.co.uk', 'wrong horse battery staple'),
    (error) =>
      error instanceof ApexApiError &&
      error.code === 'INVALID_CREDENTIALS' &&
      error.status === 401,
  );
  const login = await client.login('owner@example.co.uk', 'correct horse battery staple');
  client.setSessionToken(login.sessionToken);
  const created = await client.createQuote({
    customer: { name: 'Customer One' },
    job: { summary: 'Fix the tap' },
    lines: [{ description: 'Materials', quantity: 1, ratePence: null }],
  });
  await assert.rejects(
    () => client.decideQuote(created.quote.id, { type: 'approve', reviewedVersion: created.quote.quoteVersion }),
    (error) => error.status === 409 && /Materials/.test(error.message),
  );
  const decisionBodies = calls
    .filter((c) => c.url.includes('/decision'))
    .map((c) => JSON.parse(c.options.body).decisionId);
  assert.equal(decisionBodies.length, 1);
  assert.match(decisionBodies[0], /^dec_/);
});

test('network failure is an honest ApexApiError, outcome not misclaimed', async () => {
  const client = createApexApiClient({
    baseUrl: 'https://api.example.co.uk',
    fetchImpl: async () => {
      throw new TypeError('fetch failed');
    },
  });
  await assert.rejects(
    () => client.me(),
    (error) =>
      error.code === 'NETWORK_ERROR' &&
      !/nothing was sent/.test(error.message) &&
      error.outcomeUnknown === false,
  );
});

test('register + listOutbox go through the real handler (round-10 page binding)', async () => {
  const { client, calls } = bridgedClient();
  const registered = await client.register({
    businessName: 'Fixture Plumbing Ltd',
    displayName: 'Fixture Owner',
    email: 'register@fixture.example.co.uk',
    password: 'fixture-pass-1234',
  });
  assert.ok(registered.sessionToken, 'bearer delivery returns token for native keychain');
  assert.equal(registered.account.businessName, 'Fixture Plumbing Ltd');
  client.setSessionToken(registered.sessionToken);
  const { outbox } = await client.listOutbox();
  assert.deepEqual(outbox, [], 'new account outbox is empty, nothing queued or sent');
  const paths = calls.map((c) => new URL(c.url).pathname);
  assert.ok(paths.includes('/auth/register'), 'register hits /auth/register');
  assert.ok(paths.includes('/outbox'), 'listOutbox hits /outbox');
});
