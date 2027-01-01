// Full fixture workflow through the integrated preview bundle:
// static pages + real backend API + frontend api-client, loopback only.
// Fixture Maps provider, in-memory store, nothing sent/charged/live.
import assert from 'node:assert/strict';
import { test, before, after } from 'node:test';
import { createPreviewServer } from '../server.mjs';
import { createApexApiClient } from '../../frontend/api-client.js';

const NOW = new Date('2027-01-04T08:00:00Z'); // Monday
let server;
let base;

before(async () => {
  server = createPreviewServer({ now: () => NOW });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());

test('preview bundle serves website + app pages', async () => {
  for (const page of ['/', '/how.html', '/who.html', '/get-started.html',
    '/app/dispatch.html', '/app/quotes.html', '/app/holds.html',
    '/app/route.html', '/app/settings.html', '/app/live.html', '/assets/style.css',
    '/assets/apex.js', '/assets/api-client.js', '/assets/app-api.js']) {
    const res = await fetch(base + page);
    assert.equal(res.status, 200, page);
    assert.ok((await res.text()).length > 0, page);
  }
  const traversal = await fetch(`${base}/../server.mjs`);
  assert.notEqual(traversal.status, 200);
});

test('fixture workflow: register, settings, dispatch, Pending Review, approve, one queued send', async () => {
  const registered = await fetch(`${base}/api/auth/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-apex-token-delivery': 'bearer' },
    body: JSON.stringify({
      businessName: 'Fixture Plumbing Ltd',
      displayName: 'Fixture Owner',
      email: 'owner@fixture.example.co.uk',
      password: 'fixture-password-123',
    }),
  });
  assert.equal(registered.status, 201);
  const { sessionToken } = await registered.json();
  assert.ok(sessionToken);

  const api = createApexApiClient({ baseUrl: `${base}/api`, tokenDelivery: 'bearer' });
  api.setSessionToken(sessionToken);

  await api.saveSettings({
    serviceArea: { outwardPostcodes: ['SW6'] },
    schedule: { workingDays: [1, 2, 3, 4, 5], startTime: '08:00', endTime: '17:00', bufferMinutes: 15 },
    capacity: { maxJobsPerDay: 4, maxOperatives: 2 },
    autoConfirmEnabled: false,
  });

  const plan = await api.getPaymentPlan();
  assert.equal(JSON.stringify(plan).includes('495'), true, 'Levy & Loom £495 in plan');

  const dispatch = {
    source: 'manual',
    customer: { name: 'Fixture Customer', email: 'customer@fixture.example.co.uk', phone: '07000000000' },
    job: {
      trade: 'Plumbing',
      summary: 'Fix the leaking tap (fixture)',
      siteAddress: '1 Fixture Street',
      sitePostcode: 'SW6 1AA',
      appointmentAt: '2027-01-05T09:00:00',
      appointmentTimeZone: 'Europe/London',
    },
    originAddress: '2 Fixture Base Road, SW6 2BB',
    lines: [{ description: 'Labour', quantity: 1, ratePence: 5000 }],
  };
  const submitted = await api.submitDispatch(dispatch, { intakeKey: 'intake-preview-0001' });
  const quote = submitted.dispatch.quote;
  assert.equal(quote.status, 'Pending Review');
  assert.equal(submitted.dispatch.eta.provider, 'fixture', 'ETA labelled fixture, not live Maps');
  assert.equal(submitted.dispatch.customerSend, false);

  // Same intake key again: same job, no duplicate.
  const duplicate = await api.submitDispatch(dispatch, { intakeKey: 'intake-preview-0001' });
  assert.equal(duplicate.duplicate, true);
  assert.equal(duplicate.dispatch.quote.id, quote.id);

  const { quotes } = await api.listQuotes();
  assert.equal(quotes.length, 1);
  assert.equal(quotes[0].status, 'Pending Review');

  const decided = await api.decideQuote(quote.id, {
    type: 'approve',
    decisionId: 'dec-preview-0001',
    reviewedVersion: quotes[0].quoteVersion,
  });
  assert.equal(decided.quote.status, 'Approved');

  // Replay same decision: duplicate, still exactly one queued customer send.
  const replay = await api.decideQuote(quote.id, {
    type: 'approve',
    decisionId: 'dec-preview-0001',
    reviewedVersion: quotes[0].quoteVersion,
  });
  assert.equal(replay.duplicate, true);

  const outbox = Object.values(server.apexPreview.store.read().outbox);
  const customerSends = outbox.filter((entry) => entry.kind === 'customer-quote-approved');
  assert.equal(customerSends.length, 1, 'exactly one queued customer send');
  assert.equal(customerSends[0].status, 'pending', 'queued only — nothing actually sent');
});

test('cookie session: register sets HttpOnly cookie, /me returns CSRF, mutations need it', async () => {
  const registered = await fetch(`${base}/api/auth/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      businessName: 'Cookie Fixture Ltd',
      displayName: 'Cookie Owner',
      email: 'cookie@fixture.example.co.uk',
      password: 'fixture-pass-1234',
    }),
  });
  assert.equal(registered.status, 201);
  const setCookie = registered.headers.get('set-cookie') || '';
  assert.match(setCookie, /HttpOnly/i, 'session cookie is HttpOnly (page script cannot read it)');
  const body = await registered.json();
  assert.equal(body.sessionToken, undefined, 'no token in JSON for web cookie delivery');
  assert.ok(body.csrfToken, 'CSRF token returned for memory-only use');
  const cookie = setCookie.split(';')[0];

  const me = await fetch(`${base}/api/me`, { headers: { cookie } });
  assert.equal(me.status, 200);
  assert.equal((await me.json()).account.businessName, 'Cookie Fixture Ltd');

  // Mutation with cookie but no CSRF header is refused.
  const noCsrf = await fetch(`${base}/api/settings`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json', cookie },
    body: JSON.stringify({
      serviceArea: { outwardPostcodes: ['SW6'] },
      schedule: { workingDays: [1, 2, 3, 4, 5], startTime: '08:00', endTime: '17:00', bufferMinutes: 15 },
      capacity: { maxJobsPerDay: 4, maxOperatives: 2 },
      autoConfirmEnabled: false,
    }),
  });
  assert.equal(noCsrf.status, 403, 'cookie mutation without CSRF refused');

  const withCsrf = await fetch(`${base}/api/settings`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json', cookie, 'x-apex-csrf': body.csrfToken },
    body: JSON.stringify({
      serviceArea: { outwardPostcodes: ['SW6'] },
      schedule: { workingDays: [1, 2, 3, 4, 5], startTime: '08:00', endTime: '17:00', bufferMinutes: 15 },
      capacity: { maxJobsPerDay: 4, maxOperatives: 2 },
      autoConfirmEnabled: false,
    }),
  });
  assert.equal(withCsrf.status, 200, 'cookie + CSRF mutation works (the app pages path)');
});

async function fixtureApi(email) {
  const registered = await fetch(`${base}/api/auth/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-apex-token-delivery': 'bearer' },
    body: JSON.stringify({
      businessName: 'Fixture Plumbing Ltd', displayName: 'Fixture Owner',
      email, password: 'fixture-pass-1234',
    }),
  });
  assert.equal(registered.status, 201);
  const { sessionToken } = await registered.json();
  const api = createApexApiClient({ baseUrl: `${base}/api`, tokenDelivery: 'bearer' });
  api.setSessionToken(sessionToken);
  await api.saveSettings({
    serviceArea: { outwardPostcodes: ['SW6'] },
    schedule: { workingDays: [1, 2, 3, 4, 5], startTime: '08:00', endTime: '17:00', bufferMinutes: 15 },
    capacity: { maxJobsPerDay: 4, maxOperatives: 2 },
    autoConfirmEnabled: false,
  });
  return api;
}

test('incomplete price blocks approval; fixing lines then approving queues exactly one send', async () => {
  const api = await fixtureApi('incomplete@fixture.example.co.uk');
  const submitted = await api.submitDispatch({
    source: 'manual',
    customer: { name: 'Fixture Customer', email: 'customer@fixture.example.co.uk', phone: '07000000000' },
    job: {
      trade: 'Plumbing', summary: 'Replace tap, parts unpriced (fixture)',
      siteAddress: '1 Fixture Street', sitePostcode: 'SW6 1AA',
      appointmentAt: '2027-01-05T09:00:00', appointmentTimeZone: 'Europe/London',
    },
    originAddress: '2 Fixture Base Road, SW6 2BB',
    lines: [
      { description: 'Labour', quantity: 1, ratePence: 5000 },
      { description: 'Parts', quantity: 1, ratePence: null },
    ],
  }, { intakeKey: 'intake-incomplete-1' });
  const quote = submitted.dispatch.quote;
  assert.equal(quote.status, 'Pending Review');
  assert.equal(quote.isPriceComplete, false, 'blank rate = incomplete, never invented');
  assert.equal(quote.totalPence, null);

  await assert.rejects(
    api.decideQuote(quote.id, { type: 'approve', decisionId: 'dec-incomplete-1', reviewedVersion: quote.quoteVersion }),
    (error) => error.status === 409,
    'backend blocks approval while price incomplete',
  );
  let { outbox } = await api.listOutbox();
  assert.equal(outbox.filter((e) => e.kind === 'customer-quote-approved').length, 0, 'blocked approval queues nothing');

  const revised = await api.reviseQuoteLines(quote.id, [
    { description: 'Labour', quantity: 1, ratePence: 5000 },
    { description: 'Parts', quantity: 1, ratePence: 1400 },
  ]);
  assert.equal(revised.quote.isPriceComplete, true);
  assert.equal(revised.quote.totalPence, 6400);

  // Same decisionId as the blocked attempt: it was not consumed.
  const decided = await api.decideQuote(quote.id, {
    type: 'approve', decisionId: 'dec-incomplete-1', reviewedVersion: revised.quote.quoteVersion,
  });
  assert.equal(decided.status, 'Approved');
  ({ outbox } = await api.listOutbox());
  const sends = outbox.filter((e) => e.kind === 'customer-quote-approved');
  assert.equal(sends.length, 1, 'exactly one queued customer send');
  assert.equal(sends[0].status, 'pending', 'queued only — nothing sent');
});

test('holds flow: gate-failed dispatch -> provisional hold -> alternative -> cancel, nothing sent', async () => {
  const api = await fixtureApi('holds@fixture.example.co.uk');
  const submitted = await api.submitDispatch({
    source: 'manual',
    customer: { name: 'Fixture Customer', email: 'customer@fixture.example.co.uk', phone: '07000000000' },
    job: {
      trade: 'Plumbing', summary: 'Boiler service outside area (fixture)',
      siteAddress: '1 Fixture Street', sitePostcode: 'W6 1AA',
      appointmentAt: '2027-01-05T09:00:00', appointmentTimeZone: 'Europe/London',
    },
    originAddress: '2 Fixture Base Road, SW6 2BB',
    lines: [{ description: 'Labour', quantity: 1, ratePence: 5000 }],
  }, { intakeKey: 'intake-holds-0001' });
  assert.equal(submitted.dispatch.quote.status, 'Pending Review');

  const { holds } = await api.listHolds();
  assert.equal(holds.length, 1, 'dispatch created one provisional hold');
  assert.equal(holds[0].status, 'Held');

  const alternativeSlot = { startsAt: '2027-01-06T09:00:00.000Z', endsAt: '2027-01-06T10:00:00.000Z' };
  const offered = await api.decideHold(holds[0].id, {
    action: 'alternative', alternativeSlot, transitionId: 'hold-alt-0001',
  });
  assert.equal(offered.hold.status, 'Alternative Offered');

  const cancelled = await api.decideHold(holds[0].id, {
    action: 'cancel', transitionId: 'hold-cancel-0001',
  });
  assert.equal(cancelled.hold.status, 'Cancelled');

  const { outbox } = await api.listOutbox();
  assert.ok(outbox.length > 0, 'hold messages queued in outbox');
  assert.ok(outbox.every((e) => e.status === 'pending'), 'every outbox entry still pending — nothing sent');
});
