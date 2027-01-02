import assert from 'node:assert/strict';
import test from 'node:test';

import {
  assertFeatureEnabled,
  featureFlagsFromEnv,
  isFeatureEnabled,
  normalizeEnvironment,
  resolveEffectiveEnvironment,
  resolveFeatureFlags,
  validateResolvedFlags,
} from '../src/feature-flags.js';
import { MockRoutingProvider } from '../src/routing/mock-provider.js';
import { createEtaService } from '../src/routing/eta-service.js';

// Regression tests for Matrix defect D6 (31 Dec 2026 report): the
// production P0 guard must not be bypassable by a missing, mis-cased or
// variant environment, raw flag objects must fail closed, and the
// fixture provider must never serve production.

const NOW = new Date('2026-12-31T12:00:00.000Z');
const REQUEST = {
  origin: 'Leeds Station',
  destination: 'York Station',
  departureTime: '2026-12-31T12:30:00.000Z',
};
const PROD_VARIANTS = [
  'production', 'Production', 'PRODUCTION', ' prod ', 'PROD', 'live',
  'staging', 'Stage', 'pre-production',
];

function withNodeEnv(value, fn) {
  const previous = process.env.NODE_ENV;
  if (value === undefined) delete process.env.NODE_ENV;
  else process.env.NODE_ENV = value;
  try {
    return fn();
  } finally {
    if (previous === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = previous;
  }
}

test('D6: environment names normalise; unknown/empty/non-string throw', () => {
  for (const variant of PROD_VARIANTS) {
    assert.equal(normalizeEnvironment(variant), 'production', variant);
  }
  assert.equal(normalizeEnvironment('Development'), 'development');
  assert.equal(normalizeEnvironment('dev'), 'development');
  assert.equal(normalizeEnvironment('TEST'), 'test');
  for (const bad of ['banana', 'prodction', '', '   ', null, undefined, 42, {}]) {
    assert.throws(
      () => normalizeEnvironment(bad),
      (e) => e.code === 'INVALID_ENVIRONMENT',
      String(bad),
    );
  }
});

test('D6: omitted environment defaults production-safe; NODE_ENV production cannot be overridden', () => {
  withNodeEnv(undefined, () => {
    assert.equal(resolveEffectiveEnvironment({}), 'production');
    assert.equal(resolveEffectiveEnvironment({ environment: 'development' }), 'development');
  });
  withNodeEnv('production', () => {
    assert.equal(resolveEffectiveEnvironment({}), 'production');
    // Passing development in a production process does not bypass guards.
    assert.equal(resolveEffectiveEnvironment({ environment: 'development' }), 'production');
    assert.equal(resolveEffectiveEnvironment({ environment: 'test' }), 'production');
  });
  withNodeEnv('Prod', () => {
    assert.equal(resolveEffectiveEnvironment({ environment: 'development' }), 'production');
  });
  withNodeEnv('development', () => {
    assert.equal(resolveEffectiveEnvironment({}), 'development');
    assert.equal(resolveEffectiveEnvironment({ environment: 'production' }), 'production');
  });
  withNodeEnv('banana', () => {
    assert.throws(
      () => resolveEffectiveEnvironment({ environment: 'development' }),
      (e) => e.code === 'INVALID_ENVIRONMENT',
    );
  });
});

test('D6: P0 cannot be switched off under any prod variant, omitted env, or unknown env', () => {
  withNodeEnv(undefined, () => {
    for (const environment of PROD_VARIANTS) {
      assert.throws(
        () => resolveFeatureFlags({ serverOverrides: { routing_eta: false }, environment }),
        (e) => e.code === 'P0_FEATURE_DISABLED_IN_PRODUCTION',
        environment,
      );
    }
    // Omitted environment: production-safe default, guard still applies.
    assert.throws(
      () => resolveFeatureFlags({ serverOverrides: { routing_eta: false } }),
      (e) => e.code === 'P0_FEATURE_DISABLED_IN_PRODUCTION',
    );
    // Unknown environment throws rather than meaning "not production".
    assert.throws(
      () => resolveFeatureFlags({ serverOverrides: { routing_eta: false }, environment: 'banana' }),
      (e) => e.code === 'INVALID_ENVIRONMENT',
    );
    // Defaults still resolve fine with no environment stated.
    assert.equal(resolveFeatureFlags().routing_eta, true);
    // Round 2: explicit non-production cannot switch P0 off either.
    assert.throws(
      () =>
        resolveFeatureFlags({
          serverOverrides: { routing_eta: false },
          environment: 'development',
        }),
      (e) => e.code === 'P0_FEATURE_DISABLED_IN_PRODUCTION',
    );
  });
  withNodeEnv('production', () => {
    assert.throws(
      () => resolveFeatureFlags({ serverOverrides: { routing_eta: false }, environment: 'development' }),
      (e) => e.code === 'P0_FEATURE_DISABLED_IN_PRODUCTION',
    );
  });
});

test('D6: P2 cannot be switched on in production variants/omitted without second opt-in', () => {
  withNodeEnv(undefined, () => {
    for (const environment of [...PROD_VARIANTS, undefined]) {
      assert.throws(
        () => resolveFeatureFlags({
          serverOverrides: { multi_stop_route_optimisation: true },
          environment,
        }),
        (e) => e.code === 'P2_NOT_ALLOWED_IN_PRODUCTION',
        String(environment),
      );
    }
    const flags = resolveFeatureFlags({
      serverOverrides: { multi_stop_route_optimisation: true },
      environment: 'production',
      allowP2InProduction: true,
    });
    assert.equal(flags.multi_stop_route_optimisation, true);
    // A truthy non-boolean opt-in does not count.
    assert.throws(
      () => resolveFeatureFlags({
        serverOverrides: { multi_stop_route_optimisation: true },
        environment: 'production',
        allowP2InProduction: 'true',
      }),
      (e) => e.code === 'INVALID_OVERRIDES',
    );
  });
});

test('D6: featureFlagsFromEnv is fail-closed on NODE_ENV variants/omitted/unknown', () => {
  withNodeEnv(undefined, () => {
    for (const nodeEnv of ['Production', 'prod', undefined]) {
      assert.throws(
        () => featureFlagsFromEnv({ NODE_ENV: nodeEnv, APEX_FEATURE_ROUTING_ETA: 'false' }),
        (e) => e.code === 'P0_FEATURE_DISABLED_IN_PRODUCTION',
        String(nodeEnv),
      );
    }
    assert.throws(
      () => featureFlagsFromEnv({ NODE_ENV: 'banana', APEX_FEATURE_ROUTING_ETA: 'false' }),
      (e) => e.code === 'INVALID_ENVIRONMENT',
    );
    // Round 2: explicit development NODE_ENV cannot switch P0 off.
    assert.throws(
      () =>
        featureFlagsFromEnv({ NODE_ENV: 'development', APEX_FEATURE_ROUTING_ETA: 'false' }),
      (e) => e.code === 'P0_FEATURE_DISABLED_IN_PRODUCTION',
    );
    // Explicit environment option cannot override a production NODE_ENV.
    assert.throws(
      () => featureFlagsFromEnv(
        { NODE_ENV: 'production', APEX_FEATURE_ROUTING_ETA: 'false' },
        { environment: 'development' },
      ),
      (e) => e.code === 'P0_FEATURE_DISABLED_IN_PRODUCTION',
    );
  });
});

test('D6: raw flag objects fail closed in gate functions', () => {
  withNodeEnv(undefined, () => {
    // Raw P2-on object no longer passes the gate (Matrix probe).
    assert.throws(
      () => assertFeatureEnabled({ multi_stop_route_optimisation: true }, 'multi_stop_route_optimisation'),
      (e) => e.code === 'P2_NOT_ALLOWED_IN_PRODUCTION',
    );
    assert.throws(
      () => isFeatureEnabled({ multi_stop_route_optimisation: true }, 'multi_stop_route_optimisation'),
      (e) => e.code === 'P2_NOT_ALLOWED_IN_PRODUCTION',
    );
    // String 'false' is not a boolean and never reads as enabled.
    assert.throws(
      () => isFeatureEnabled({ routing_eta: 'false' }, 'routing_eta'),
      (e) => e.code === 'INVALID_FLAGS',
    );
    assert.throws(
      () => assertFeatureEnabled({ routing_eta: 'true' }, 'routing_eta'),
      (e) => e.code === 'INVALID_FLAGS',
    );
    // Unknown keys, non-objects, P0-off in production all throw.
    assert.throws(
      () => isFeatureEnabled({ nope: true }, 'routing_eta'),
      (e) => e.code === 'UNKNOWN_FEATURE',
    );
    for (const bad of [null, undefined, 'routing_eta', [true]]) {
      assert.throws(
        () => isFeatureEnabled(bad, 'routing_eta'),
        (e) => e.code === 'INVALID_FLAGS',
        String(bad),
      );
    }
    assert.throws(
      () => isFeatureEnabled({ routing_eta: false }, 'routing_eta'),
      (e) => e.code === 'P0_FEATURE_DISABLED_IN_PRODUCTION',
    );
    assert.throws(
      () => validateResolvedFlags({ routing_eta: false }),
      (e) => e.code === 'P0_FEATURE_DISABLED_IN_PRODUCTION',
    );
    assert.throws(
      () => validateResolvedFlags({ routing_eta: 'false' }, { environment: 'development' }),
      (e) => e.code === 'INVALID_FLAGS',
    );
    // Legitimate resolved flags still gate correctly, with explicit context.
    const devFlags = resolveFeatureFlags({
      serverOverrides: { multi_stop_route_optimisation: true },
      environment: 'development',
    });
    assert.equal(
      isFeatureEnabled(devFlags, 'multi_stop_route_optimisation', undefined, { environment: 'development' }),
      true,
    );
    assert.doesNotThrow(() => assertFeatureEnabled(resolveFeatureFlags(), 'routing_eta'));
    assert.throws(
      () => assertFeatureEnabled(resolveFeatureFlags(), 'live_customer_tracking'),
      (e) => e.code === 'FEATURE_DISABLED',
    );
  });
});

test('D6: fixture provider cannot be wired into production under any env spelling/omission', () => {
  withNodeEnv(undefined, () => {
    for (const environment of [...PROD_VARIANTS, undefined]) {
      const provider = new MockRoutingProvider({ now: () => NOW, environment: 'development' });
      assert.throws(
        () => createEtaService({ provider, environment, now: () => NOW }),
        (e) => e.code === 'FIXTURE_PROVIDER_NOT_ALLOWED_IN_PRODUCTION',
        String(environment),
      );
    }
    // P0-off construction with no environment is refused too (Matrix probe).
    assert.throws(
      () => createEtaService({
        provider: new MockRoutingProvider({ now: () => NOW, environment: 'development' }),
        flags: { routing_eta: false },
        now: () => NOW,
      }),
      (e) => e.code === 'P0_FEATURE_DISABLED_IN_PRODUCTION',
    );
    // Unknown environment throws at construction.
    assert.throws(
      () => createEtaService({
        provider: new MockRoutingProvider({ now: () => NOW, environment: 'development' }),
        environment: 'banana',
        now: () => NOW,
      }),
      (e) => e.code === 'INVALID_ENVIRONMENT',
    );
  });
  withNodeEnv('production', () => {
    // Even explicitly claiming development cannot wire fixtures into prod.
    assert.throws(
      () => createEtaService({
        provider: { getRouteEta: async () => ({}), geocode: async () => ({}), isFixtureProvider: true },
        environment: 'development',
        now: () => NOW,
      }),
      (e) => e.code === 'FIXTURE_PROVIDER_NOT_ALLOWED_IN_PRODUCTION',
    );
    // Constructing the fixture provider itself in a production process throws.
    assert.throws(
      () => new MockRoutingProvider(),
      (e) => e.code === 'FIXTURE_PROVIDER_NOT_ALLOWED_IN_PRODUCTION',
    );
  });
});

test('D6: fixture provider still works when non-production is stated explicitly', async () => {
  await withNodeEnv(undefined, async () => {
    const provider = new MockRoutingProvider({ now: () => NOW, environment: 'development' });
    assert.equal(provider.isFixtureProvider, true);
    const service = createEtaService({ provider, environment: 'development', now: () => NOW });
    const eta = await service.getRouteEta(REQUEST);
    assert.equal(eta.provider, 'fixture');
    assert.equal(service.environment, 'development');
  });
});

test('D6: provider missing geocode fails at construction with a typed message', () => {
  withNodeEnv(undefined, () => {
    assert.throws(
      () => createEtaService({
        provider: { getRouteEta: async () => ({}) },
        environment: 'development',
      }),
      (e) => e instanceof TypeError && /getRouteEta and geocode/.test(e.message),
    );
  });
});
