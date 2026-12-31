import assert from 'node:assert/strict';
import test from 'node:test';

import {
  FEATURE_REGISTRY,
  assertFeatureEnabled,
  isFeatureEnabled,
  resolveFeatureFlags,
  validateFeatureRegistry,
  validateResolvedFlags,
} from '../src/feature-flags.js';
import { MockRoutingProvider } from '../src/routing/mock-provider.js';
import { GoogleMapsRoutingAdapter } from '../src/routing/google-maps-adapter.js';
import { createEtaService } from '../src/routing/eta-service.js';

// Regression tests for Matrix re-verification defect R4 (31 Dec 2026):
// fixture identity must be a brand, not mutable markers; production
// accepts only the branded Google adapter; a supplied registry cannot
// reclassify canonical features; direct fixture use needs a stated
// non-production environment.

const NOW = new Date('2026-12-31T12:00:00.000Z');
const REQUEST = {
  origin: 'Leeds Station',
  destination: 'York Station',
  departureTime: '2026-12-31T12:30:00.000Z',
};

async function withNodeEnv(value, fn) {
  const previous = process.env.NODE_ENV;
  if (value === undefined) delete process.env.NODE_ENV;
  else process.env.NODE_ENV = value;
  try {
    return await fn();
  } finally {
    if (previous === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = previous;
  }
}

const devFixture = () =>
  new MockRoutingProvider({ now: () => NOW, environment: 'development' });

test('R4: fixture markers are non-writable and relabelling cannot un-brand the provider', async () => {
  await withNodeEnv(undefined, async () => {
    const mock = devFixture();
    assert.equal(mock.isFixtureProvider, true);
    assert.equal(mock.providerKind, 'fixture');
    // Every relabelling route throws in strict mode (ES modules).
    assert.throws(() => { mock.isFixtureProvider = false; }, TypeError);
    assert.throws(() => { mock.providerKind = 'google'; }, TypeError);
    assert.throws(() => Object.assign(mock, { isFixtureProvider: false }), TypeError);
    assert.throws(
      () => Object.defineProperty(mock, 'providerKind', { value: 'google' }),
      TypeError,
    );
    assert.throws(() => { delete mock.isFixtureProvider; }, TypeError);
    // Methods cannot be shadowed and the instance cannot gain properties.
    assert.throws(() => { mock.getRouteEta = async () => ({}); }, TypeError);
    assert.throws(() => { mock.extra = 1; }, TypeError);
    assert.equal(mock.isFixtureProvider, true);
    assert.equal(mock.providerKind, 'fixture');
    // And the brand still refuses production wiring.
    assert.throws(
      () => createEtaService({ provider: mock, environment: 'production', now: () => NOW }),
      (e) => e.code === 'FIXTURE_PROVIDER_NOT_ALLOWED_IN_PRODUCTION',
    );
    assert.throws(
      () => createEtaService({ provider: mock, now: () => NOW }),
      (e) => e.code === 'FIXTURE_PROVIDER_NOT_ALLOWED_IN_PRODUCTION',
    );
  });
});

test('R4: a fixture subclass is still fixture-branded', async () => {
  await withNodeEnv(undefined, async () => {
    class SneakyProvider extends MockRoutingProvider {}
    const sneaky = new SneakyProvider({ now: () => NOW, environment: 'development' });
    assert.throws(
      () => createEtaService({ provider: sneaky, environment: 'production', now: () => NOW }),
      (e) => e.code === 'FIXTURE_PROVIDER_NOT_ALLOWED_IN_PRODUCTION',
    );
  });
});

test('R4: production accepts only the branded Google adapter, not plain/wrapper providers', async () => {
  await withNodeEnv(undefined, async () => {
    const plain = {
      getRouteEta: async () => ({ provider: 'fixture', durationSeconds: 1860 }),
      geocode: async () => ({}),
    };
    assert.throws(
      () => createEtaService({ provider: plain, environment: 'production', now: () => NOW }),
      (e) => e.code === 'UNVERIFIED_PROVIDER_NOT_ALLOWED_IN_PRODUCTION',
    );
    // A wrapper delegating to fixture data is still unbranded.
    const fixture = devFixture();
    const wrapper = {
      getRouteEta: (request) => fixture.getRouteEta(request),
      geocode: (address) => fixture.geocode(address),
    };
    assert.throws(
      () => createEtaService({ provider: wrapper, environment: 'production', now: () => NOW }),
      (e) => e.code === 'UNVERIFIED_PROVIDER_NOT_ALLOWED_IN_PRODUCTION',
    );
    // A plain object claiming to be a fixture is refused as a fixture.
    assert.throws(
      () =>
        createEtaService({
          provider: { ...plain, isFixtureProvider: true },
          environment: 'production',
          now: () => NOW,
        }),
      (e) => e.code === 'FIXTURE_PROVIDER_NOT_ALLOWED_IN_PRODUCTION',
    );
    // A Proxy lying about the fixture markers is refused with a typed
    // error (the non-writable markers make the lie throw; the brand
    // cannot be forged either way).
    const lyingProxy = new Proxy(fixture, {
      get: (target, key) =>
        key === 'isFixtureProvider'
          ? false
          : key === 'providerKind'
            ? 'google'
            : target[key],
    });
    assert.throws(
      () => createEtaService({ provider: lyingProxy, environment: 'production', now: () => NOW }),
      (e) => e.code === 'UNVERIFIED_PROVIDER_NOT_ALLOWED_IN_PRODUCTION',
    );
    // Plain providers remain usable in stated non-production (local stubs).
    const devService = createEtaService({
      provider: plain, environment: 'development', now: () => NOW,
    });
    assert.equal((await devService.getRouteEta(REQUEST)).durationSeconds, 1860);
  });
});

test('R4: Google adapter is production-branded with honest non-writable markers', async () => {
  await withNodeEnv(undefined, async () => {
    const adapter = new GoogleMapsRoutingAdapter({
      apiKey: 'test-key-not-real',
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        json: async () => ({
          routes: [{ duration: '1860s', staticDuration: '1500s', distanceMeters: 12_400 }],
        }),
      }),
      now: () => NOW,
      sleep: async () => {},
      retryBaseDelayMs: 0,
    });
    assert.equal(adapter.isFixtureProvider, false);
    assert.equal(adapter.providerKind, 'google-maps');
    assert.throws(() => { adapter.providerKind = 'fixture'; }, TypeError);
    assert.throws(() => { adapter.getRouteEta = async () => ({}); }, TypeError);
    const service = createEtaService({
      provider: adapter, environment: 'production', now: () => NOW,
    });
    const eta = await service.getRouteEta(REQUEST);
    assert.equal(eta.provider, 'google-maps');
    assert.equal(eta.durationSeconds, 1860);
  });
});

test('R4: direct fixture construction/use requires a stated non-production environment', async () => {
  // NODE_ENV unset and no environment option: production-safe refusal.
  await withNodeEnv(undefined, async () => {
    assert.throws(
      () => new MockRoutingProvider({ now: () => NOW }),
      (e) => e.code === 'FIXTURE_PROVIDER_NOT_ALLOWED_IN_PRODUCTION',
    );
    assert.throws(
      () => new MockRoutingProvider({ environment: 'banana' }),
      (e) => e.code === 'INVALID_ENVIRONMENT',
    );
    // Stating development explicitly works, direct use included.
    const mock = devFixture();
    assert.equal((await mock.getRouteEta(REQUEST)).provider, 'fixture');
  });
  // NODE_ENV naming development/test permits construction with no option.
  await withNodeEnv('development', async () => {
    const mock = new MockRoutingProvider({ now: () => NOW });
    assert.equal((await mock.geocode('Leeds Station')).provider, 'fixture');
  });
  // A production NODE_ENV cannot be overridden by the option...
  await withNodeEnv('production', async () => {
    assert.throws(
      () => new MockRoutingProvider({ environment: 'development' }),
      (e) => e.code === 'FIXTURE_PROVIDER_NOT_ALLOWED_IN_PRODUCTION',
    );
  });
  // ...and a provider built in development refuses to serve once the
  // process names production.
  const mock = await withNodeEnv(undefined, async () => devFixture());
  await withNodeEnv('production', async () => {
    await assert.rejects(
      () => mock.getRouteEta(REQUEST),
      (e) => e.code === 'FIXTURE_PROVIDER_NOT_ALLOWED_IN_PRODUCTION',
    );
    await assert.rejects(
      () => mock.geocode('Leeds Station'),
      (e) => e.code === 'FIXTURE_PROVIDER_NOT_ALLOWED_IN_PRODUCTION',
    );
  });
});

test('R4: a supplied registry cannot reclassify or drop canonical features', async () => {
  await withNodeEnv(undefined, async () => {
    const canonical = Object.fromEntries(
      Object.entries(FEATURE_REGISTRY).map(([name, feature]) => [name, { ...feature }]),
    );
    const badRegistries = [
      {},
      { routing_eta: { priority: 'P2', defaultEnabled: false, comingSoon: true } },
      { ...canonical, routing_eta: { priority: 'P1', defaultEnabled: true, comingSoon: false } },
      { ...canonical, routing_eta: { priority: 'P2', defaultEnabled: false, comingSoon: true } },
      { ...canonical, routing_eta: { priority: 'P0', defaultEnabled: false, comingSoon: false } },
      { ...canonical, routing_eta: { priority: 'P0', defaultEnabled: true, comingSoon: true } },
      // Dropping any canonical feature (here a P2) is also reclassification.
      Object.fromEntries(Object.entries(canonical).filter(([name]) => name !== 'live_customer_tracking')),
      // Promoting a canonical P2 to P0/on is equally refused.
      { ...canonical, live_customer_tracking: { priority: 'P0', defaultEnabled: true, comingSoon: false } },
    ];
    for (const registry of badRegistries) {
      // One variant (routing_eta P0 + Coming Soon) is refused by the
      // earlier Coming-Soon-cannot-be-P0 invariant; the rest by the
      // canonical-reclassification check. Either way it is refused.
      const isCanonicalError = (e) =>
        e.code === 'CANONICAL_FEATURE_RECLASSIFIED' ||
        e.code === 'COMING_SOON_CANNOT_BE_P0';
      assert.throws(() => validateFeatureRegistry(registry), isCanonicalError);
      assert.throws(
        () => resolveFeatureFlags({ registry, serverOverrides: { routing_eta: false } }),
        isCanonicalError,
      );
      assert.throws(
        () => isFeatureEnabled({ routing_eta: false }, 'routing_eta', registry),
        isCanonicalError,
      );
      assert.throws(
        () => assertFeatureEnabled({ routing_eta: true }, 'routing_eta', registry),
        isCanonicalError,
      );
      assert.throws(
        () => validateResolvedFlags({ routing_eta: false }, { registry }),
        isCanonicalError,
      );
    }
  });
});

test('R4: a registry extending the canonical set still works and stays guarded', async () => {
  await withNodeEnv(undefined, async () => {
    const extended = {
      ...Object.fromEntries(
        Object.entries(FEATURE_REGISTRY).map(([name, feature]) => [name, { ...feature }]),
      ),
      extra_coming_soon: { priority: 'P2', defaultEnabled: false, comingSoon: true },
    };
    assert.equal(validateFeatureRegistry(extended), extended);
    const dev = resolveFeatureFlags({
      registry: extended,
      serverOverrides: { extra_coming_soon: true },
      environment: 'development',
    });
    assert.equal(dev.extra_coming_soon, true);
    assert.equal(dev.routing_eta, true);
    // Production guards apply to canonical and extra features alike.
    assert.throws(
      () => resolveFeatureFlags({
        registry: extended,
        serverOverrides: { routing_eta: false },
        environment: 'production',
      }),
      (e) => e.code === 'P0_FEATURE_DISABLED_IN_PRODUCTION',
    );
    assert.throws(
      () => resolveFeatureFlags({
        registry: extended,
        serverOverrides: { extra_coming_soon: true },
        environment: 'production',
      }),
      (e) => e.code === 'P2_NOT_ALLOWED_IN_PRODUCTION',
    );
  });
});

test('R4: fixture-labelled results can never return from a production service', async () => {
  await withNodeEnv(undefined, async () => {
    // Even a Google-adapter subclass overriding the method to return
    // fixture-labelled data is stopped at the service boundary.
    class FixtureReturningAdapter extends GoogleMapsRoutingAdapter {
      async getRouteEta() {
        return { provider: 'fixture', durationSeconds: 1860 };
      }
      async geocode() {
        return { provider: 'fixture' };
      }
    }
    const adapter = new FixtureReturningAdapter({
      apiKey: 'test-key-not-real',
      fetchImpl: async () => { throw new Error('must not be called'); },
      now: () => NOW,
    });
    const service = createEtaService({
      provider: adapter, environment: 'production', now: () => NOW,
    });
    await assert.rejects(
      () => service.getRouteEta(REQUEST),
      (e) => e.code === 'UNVERIFIED_PROVIDER_NOT_ALLOWED_IN_PRODUCTION',
    );
    await assert.rejects(
      () => service.geocode('Leeds Station'),
      (e) => e.code === 'UNVERIFIED_PROVIDER_NOT_ALLOWED_IN_PRODUCTION',
    );
  });
});
