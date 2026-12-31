import assert from 'node:assert/strict';
import test from 'node:test';

import {
  FEATURE_REGISTRY,
  assertFeatureEnabled,
  featureFlagsFromEnv,
  isFeatureEnabled,
  resolveFeatureFlags,
  validateFeatureRegistry,
} from '../src/feature-flags.js';

test('P0 routing is on by default; every P2 Coming Soon feature is off by default', () => {
  const flags = resolveFeatureFlags();
  assert.equal(flags.routing_eta, true);
  for (const [name, feature] of Object.entries(FEATURE_REGISTRY)) {
    if (feature.priority === 'P2') {
      assert.equal(feature.comingSoon, true, name);
      assert.equal(flags[name], false, name);
    }
  }
});

test('server gate blocks P2 features (server-enforced, not just hidden in UI)', () => {
  const flags = resolveFeatureFlags();
  assert.throws(
    () => assertFeatureEnabled(flags, 'live_customer_tracking'),
    (e) => e.code === 'FEATURE_DISABLED' && /Coming Soon/.test(e.message),
  );
  assert.doesNotThrow(() => assertFeatureEnabled(flags, 'routing_eta'));
});

test('client-supplied flags can never enable anything', () => {
  const flags = resolveFeatureFlags({
    clientOverrides: { live_customer_tracking: true, routing_eta: false },
  });
  assert.equal(flags.live_customer_tracking, false);
  assert.equal(flags.routing_eta, true);
});

test('Coming Soon can never be classified P0', () => {
  assert.throws(
    () =>
      validateFeatureRegistry({
        shiny: { priority: 'P0', defaultEnabled: false, comingSoon: true },
      }),
    (e) => e.code === 'COMING_SOON_CANNOT_BE_P0',
  );
  assert.throws(
    () =>
      validateFeatureRegistry({
        shiny: { priority: 'P2', defaultEnabled: true, comingSoon: true },
      }),
    (e) => e.code === 'P2_MUST_DEFAULT_OFF',
  );
});

test('production validation: routing flag cannot hide P0', () => {
  assert.throws(
    () =>
      resolveFeatureFlags({
        serverOverrides: { routing_eta: false },
        environment: 'production',
      }),
    (e) => e.code === 'P0_FEATURE_DISABLED_IN_PRODUCTION',
  );
  // Round 2: P0 cannot be switched off in ANY environment/entry point.
  for (const environment of ['development', 'test']) {
    assert.throws(
      () =>
        resolveFeatureFlags({
          serverOverrides: { routing_eta: false },
          environment,
        }),
      (e) => e.code === 'P0_FEATURE_DISABLED_IN_PRODUCTION',
      environment,
    );
  }
});

test('production validation: P2 needs the second explicit server opt-in', () => {
  assert.throws(
    () =>
      resolveFeatureFlags({
        serverOverrides: { multi_stop_route_optimisation: true },
        environment: 'production',
      }),
    (e) => e.code === 'P2_NOT_ALLOWED_IN_PRODUCTION',
  );
  const flags = resolveFeatureFlags({
    serverOverrides: { multi_stop_route_optimisation: true },
    environment: 'production',
    allowP2InProduction: true,
  });
  assert.equal(flags.multi_stop_route_optimisation, true);
});

test('unknown features and non-boolean overrides fail closed', () => {
  assert.throws(
    () => resolveFeatureFlags({ serverOverrides: { nope: true } }),
    (e) => e.code === 'UNKNOWN_FEATURE',
  );
  assert.throws(
    () => resolveFeatureFlags({ serverOverrides: { routing_eta: 'yes' } }),
    (e) => e.code === 'INVALID_OVERRIDES',
  );
  assert.throws(() => isFeatureEnabled({}, 'nope'), (e) => e.code === 'UNKNOWN_FEATURE');
});

test('flags resolve from server environment variables only', () => {
  const flags = featureFlagsFromEnv(
    { NODE_ENV: 'production', APEX_FEATURE_ROUTING_ETA: 'true' },
    {},
  );
  assert.equal(flags.routing_eta, true);
  assert.equal(flags.predictive_eta_alerts, false);

  assert.throws(
    () => featureFlagsFromEnv({ APEX_FEATURE_TYPO_FEATURE: 'true' }),
    (e) => e.code === 'UNKNOWN_FEATURE',
  );
  assert.throws(
    () => featureFlagsFromEnv({ APEX_FEATURE_ROUTING_ETA: 'maybe' }),
    (e) => e.code === 'INVALID_OVERRIDES',
  );
  // Env cannot hide P0 in production either.
  assert.throws(
    () =>
      featureFlagsFromEnv({
        NODE_ENV: 'production',
        APEX_FEATURE_ROUTING_ETA: 'false',
      }),
    (e) => e.code === 'P0_FEATURE_DISABLED_IN_PRODUCTION',
  );
});
