import assert from 'node:assert/strict';
import test from 'node:test';

import { MockRoutingProvider } from '../src/routing/mock-provider.js';
import { createEtaService } from '../src/routing/eta-service.js';

const NOW = new Date('2026-12-31T12:00:00.000Z');
const REQUEST = {
  origin: 'Leeds Station',
  destination: 'York Station',
  departureTime: '2026-12-31T12:30:00.000Z',
};

test('fixture provider returns a deterministic traffic-aware ETA with fixture attribution', async () => {
  const provider = new MockRoutingProvider({ now: () => NOW, environment: 'development' });
  const eta = await provider.getRouteEta(REQUEST);
  assert.equal(eta.provider, 'fixture');
  assert.equal(eta.distanceMeters, 12_400);
  assert.equal(eta.durationSeconds, 1860);
  assert.equal(eta.staticDurationSeconds, 1500);
  assert.equal(eta.trafficDelaySeconds, 360);
  assert.equal(eta.estimatedArrivalTime, '2026-12-31T13:01:00.000Z');
  assert.equal(eta.attribution.provider, 'Fixture');
  assert.equal(eta.attribution.required, false);
});

test('fixture provider supports custom routes and failure fixtures', async () => {
  const provider = new MockRoutingProvider({
    environment: 'development',
    now: () => NOW,
    routes: {
      'address:leeds station->address:york station': {
        distanceMeters: 40_000,
        durationSeconds: 2_700,
        staticDurationSeconds: 2_400,
      },
    },
  });
  const eta = await provider.getRouteEta(REQUEST);
  assert.equal(eta.distanceKm, 40);
  assert.equal(eta.durationSeconds, 2_700);

  await assert.rejects(
    () => provider.getRouteEta({ ...REQUEST, destination: 'No Route Fixture' }),
    (e) => e.code === 'NO_ROUTE',
  );
  await assert.rejects(
    () => provider.getRouteEta({ ...REQUEST, destination: 'Quota Fixture' }),
    (e) => e.code === 'QUOTA_EXCEEDED',
  );
  await assert.rejects(
    () => provider.getRouteEta({ ...REQUEST, destination: 'Invalid Address Fixture' }),
    (e) => e.code === 'INVALID_ADDRESS',
  );
});

test('fixture geocode returns a deterministic result', async () => {
  const provider = new MockRoutingProvider({ now: () => NOW, environment: 'development' });
  const result = await provider.geocode('Leeds Station');
  assert.equal(result.formattedAddress, 'Leeds Station');
  assert.deepEqual(result.location, { lat: 51.5074, lng: -0.1278 });
});

test('ETA service delegates to the provider when routing is enabled', async () => {
  const provider = new MockRoutingProvider({ now: () => NOW, environment: 'development' });
  const service = createEtaService({ provider, environment: 'development', now: () => NOW });
  const eta = await service.getRouteEta(REQUEST);
  assert.equal(eta.durationSeconds, 1860);
  assert.equal(service.flags.routing_eta, true);
  assert.equal(service.flags.live_customer_tracking, false);
});

test('ETA service enforces the flag on the server before calling the provider', () => {
  const provider = new MockRoutingProvider({ now: () => NOW, environment: 'development' });
  // Round 2: P0 routing cannot be switched off in any environment, so
  // construction itself refuses — the provider is never called.
  assert.throws(
    () =>
      createEtaService({
        provider,
        flags: { routing_eta: false },
        environment: 'development',
        now: () => NOW,
      }),
    (e) => e.code === 'P0_FEATURE_DISABLED_IN_PRODUCTION',
  );
  assert.equal(provider.calls.length, 0);
});

test('ETA service cannot be constructed with P0 routing off in production', () => {
  const provider = new MockRoutingProvider({ now: () => NOW, environment: 'development' });
  assert.throws(
    () =>
      createEtaService({
        provider,
        flags: { routing_eta: false },
        environment: 'production',
      }),
    (e) => e.code === 'P0_FEATURE_DISABLED_IN_PRODUCTION',
  );
});
