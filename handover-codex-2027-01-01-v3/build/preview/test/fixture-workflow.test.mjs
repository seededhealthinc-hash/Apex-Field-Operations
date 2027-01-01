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
    '/assets/apex.js', '/assets/api-client.js']) {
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
