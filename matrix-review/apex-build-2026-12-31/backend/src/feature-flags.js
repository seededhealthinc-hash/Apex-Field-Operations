import { RoutingError, RoutingErrorCode } from './routing/errors.js';

/**
 * Server-enforced feature flags.
 *
 * Rules:
 *  - P0 features are the product. `routing_eta` is P0, on by default, and
 *    NO entry point may switch a P0 feature off — not in production, not
 *    in development/test, not via env, not via a raw flag object, and not
 *    by naming an invalid/inherited environment (round 2).
 *  - P2 features are "Coming Soon": disabled by default, and a Coming Soon
 *    feature can never be classified P0 (registry validation enforces it).
 *  - Flags resolve on the server only, from server config / environment.
 *    Anything a client sends is ignored, so a client can never turn a
 *    P2 feature on for itself.
 *  - Enabling a P2 feature in production takes two explicit server-side
 *    settings: the feature flag itself plus allowP2InProduction.
 *  - Environment handling fails closed (Matrix D6 + round 2): the alias
 *    allowlist is a Map consulted by exact own key only, so inherited
 *    Object.prototype names (toString, constructor, hasOwnProperty,
 *    __proto__, …) are unknown environments and throw; only aliases in
 *    the allowlist canonicalise, to exactly production/development/test.
 *    Names are normalised
 *    ("Production", "PRODUCTION", "prod", "live", staging variants all mean
 *    production), an unknown/empty/non-string environment throws, an
 *    omitted environment derives from NODE_ENV and defaults to production
 *    (the safe side) when NODE_ENV is also unset, and a production
 *    NODE_ENV can never be overridden by passing a non-production
 *    environment. The production guard therefore cannot be bypassed by
 *    forgetting or mis-casing the environment.
 *  - The gate functions validate raw flag objects themselves: unknown
 *    keys, non-boolean values, a P0 switched off in production, or a P2
 *    switched on in production without the second opt-in all throw,
 *    even if the caller never went through resolveFeatureFlags.
 *  - A caller-supplied registry may extend the canonical registry but
 *    never reclassify or drop a canonical feature (Matrix R4):
 *    reclassifying routing_eta as P1/P2, defaulting it off, marking it
 *    Coming Soon, or passing an empty/partial registry all throw, so the
 *    P0 production guard cannot be defined away.
 *  - Environment reading is own-key only (Matrix PR3): only the env
 *    object's own properties count, so an inherited NODE_ENV cannot
 *    talk a production-safe process into development (and switch P0
 *    off), and inherited APEX_FEATURE_* values are not configuration.
 *    Any own key that looks like a feature flag but is not exactly a
 *    canonical APEX_FEATURE_<NAME> (typo, wrong case, extra suffix)
 *    fails as UNKNOWN_FEATURE instead of being silently ignored.
 */

export const FeaturePriority = Object.freeze({ P0: 'P0', P1: 'P1', P2: 'P2' });

export const FEATURE_REGISTRY = Object.freeze({
  routing_eta: Object.freeze({
    priority: 'P0',
    defaultEnabled: true,
    comingSoon: false,
    description: 'Traffic-aware travel time / ETA for a job (P0 core).',
  }),
  multi_stop_route_optimisation: Object.freeze({
    priority: 'P2',
    defaultEnabled: false,
    comingSoon: true,
    description: 'Coming Soon: optimise the order of multiple stops.',
  }),
  live_customer_tracking: Object.freeze({
    priority: 'P2',
    defaultEnabled: false,
    comingSoon: true,
    description: 'Coming Soon: share a live tracking link with the customer.',
  }),
  predictive_eta_alerts: Object.freeze({
    priority: 'P2',
    defaultEnabled: false,
    comingSoon: true,
    description: 'Coming Soon: proactive alerts when an ETA slips.',
  }),
});

export class FeatureFlagError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'FeatureFlagError';
    this.code = code;
  }
}

/**
 * Validate a feature registry's shape and invariants. Exported so config
 * loading (and tests) can prove a bad registry is rejected, in particular:
 * Coming Soon is never P0, P2 is never on by default, and canonical
 * features (routing_eta above all) cannot be reclassified or dropped.
 */
export function validateFeatureRegistry(registry = FEATURE_REGISTRY) {
  if (registry === null || typeof registry !== 'object' || Array.isArray(registry)) {
    throw new FeatureFlagError('INVALID_REGISTRY', 'Feature registry must be an object.');
  }
  for (const [name, feature] of Object.entries(registry)) {
    if (feature === null || typeof feature !== 'object') {
      throw new FeatureFlagError('INVALID_REGISTRY', `Feature "${name}" is malformed.`);
    }
    // Own classification only: inherited priority/default/comingSoon
    // (prototype chain) is not a registry declaration (round 2).
    if (
      !Object.hasOwn(feature, 'priority') ||
      !Object.hasOwn(feature, 'defaultEnabled') ||
      !Object.hasOwn(feature, 'comingSoon')
    ) {
      throw new FeatureFlagError(
        'INVALID_REGISTRY',
        `Feature "${name}" must declare its own priority, defaultEnabled and comingSoon.`,
      );
    }
    if (!Object.values(FeaturePriority).includes(feature.priority)) {
      throw new FeatureFlagError(
        'INVALID_REGISTRY',
        `Feature "${name}" has an unknown priority.`,
      );
    }
    if (typeof feature.defaultEnabled !== 'boolean' || typeof feature.comingSoon !== 'boolean') {
      throw new FeatureFlagError(
        'INVALID_REGISTRY',
        `Feature "${name}" must declare boolean defaultEnabled and comingSoon.`,
      );
    }
    if (feature.comingSoon && feature.priority === 'P0') {
      throw new FeatureFlagError(
        'COMING_SOON_CANNOT_BE_P0',
        `Feature "${name}" is Coming Soon and can never be P0.`,
      );
    }
    if (feature.priority === 'P2' && feature.defaultEnabled) {
      throw new FeatureFlagError(
        'P2_MUST_DEFAULT_OFF',
        `P2 feature "${name}" must be disabled by default.`,
      );
    }
    if (feature.comingSoon && feature.defaultEnabled) {
      throw new FeatureFlagError(
        'COMING_SOON_MUST_DEFAULT_OFF',
        `Coming Soon feature "${name}" must be disabled by default.`,
      );
    }
  }
  // R4: canonical features are not caller-redefinable. A supplied
  // registry must carry every canonical feature with its canonical
  // priority/default/comingSoon classification; extra features are
  // allowed, reclassification or omission (incl. an empty registry) is
  // not. The shipped registry trivially satisfies this.
  if (registry !== FEATURE_REGISTRY) {
    for (const [name, canonical] of Object.entries(FEATURE_REGISTRY)) {
      // Own key required: inheriting the canonical registry through a
      // prototype does not count as carrying the feature.
      const feature = Object.hasOwn(registry, name) ? registry[name] : undefined;
      if (
        feature === undefined ||
        feature.priority !== canonical.priority ||
        feature.defaultEnabled !== canonical.defaultEnabled ||
        feature.comingSoon !== canonical.comingSoon
      ) {
        throw new FeatureFlagError(
          'CANONICAL_FEATURE_RECLASSIFIED',
          `Feature "${name}" is canonical (${canonical.priority}, ` +
            `default ${canonical.defaultEnabled ? 'on' : 'off'}` +
            `${canonical.comingSoon ? ', Coming Soon' : ''}) and cannot ` +
            'be reclassified or dropped by a supplied registry.',
        );
      }
    }
  }
  return registry;
}

// Fail fast at import time if the shipped registry ever breaks its own rules.
validateFeatureRegistry();

export const Environment = Object.freeze({
  PRODUCTION: 'production',
  DEVELOPMENT: 'development',
  TEST: 'test',
});

const ENVIRONMENT_ALIASES = new Map(Object.entries({
  production: 'production',
  prod: 'production',
  live: 'production',
  staging: 'production',
  stage: 'production',
  preprod: 'production',
  'pre-prod': 'production',
  preproduction: 'production',
  'pre-production': 'production',
  development: 'development',
  dev: 'development',
  local: 'development',
  test: 'test',
  testing: 'test',
  ci: 'test',
}));

/**
 * Normalise one environment name to production/development/test.
 * Unknown, empty or non-string values throw — they must never silently
 * mean "not production".
 */
export function normalizeEnvironment(environment) {
  if (typeof environment !== 'string' || !environment.trim()) {
    throw new FeatureFlagError(
      'INVALID_ENVIRONMENT',
      'Environment must be a non-empty string naming production, development or test.',
    );
  }
  const canonical = ENVIRONMENT_ALIASES.get(environment.trim().toLowerCase());
  if (!canonical) {
    throw new FeatureFlagError(
      'INVALID_ENVIRONMENT',
      `Unknown environment "${environment}"; expected production, development or test. ` +
        'Refusing to guess: an unrecognised environment is treated as unsafe, not as non-production.',
    );
  }
  return canonical;
}

/**
 * Effective environment from every signal available (explicit option,
 * a supplied env object's NODE_ENV, and the process NODE_ENV).
 *  - Any signal naming production (or a prod alias) wins: production
 *    guards cannot be bypassed by passing environment:'development'
 *    in a production process, or vice versa.
 *  - Any provided-but-unknown signal throws (fail closed).
 *  - No signal at all defaults to production, the safe side: P0 cannot
 *    be switched off, P2 cannot be switched on, fixture data is refused.
 *    Local/dev/test callers must say so explicitly (or set NODE_ENV).
 */
export function resolveEffectiveEnvironment({ environment, nodeEnv } = {}) {
  const signals = [];
  if (environment !== undefined) signals.push(normalizeEnvironment(environment));
  if (nodeEnv !== undefined) signals.push(normalizeEnvironment(nodeEnv));
  if (process.env.NODE_ENV !== undefined) {
    signals.push(normalizeEnvironment(process.env.NODE_ENV));
  }
  if (signals.includes(Environment.PRODUCTION)) return Environment.PRODUCTION;
  return signals[0] ?? Environment.PRODUCTION;
}

function assertKnownOptions(options, allowed, label) {
  if (options === null || typeof options !== 'object' || Array.isArray(options)) {
    throw new FeatureFlagError('INVALID_OVERRIDES', `${label} options must be an object.`);
  }
  for (const key of Object.keys(options)) {
    if (!allowed.includes(key)) {
      throw new FeatureFlagError(
        'INVALID_OVERRIDES',
        `Unknown ${label} option "${key}"; refusing to ignore configuration.`,
      );
    }
  }
}

function assertAllowP2IsBoolean(allowP2InProduction) {
  if (allowP2InProduction !== undefined && typeof allowP2InProduction !== 'boolean') {
    throw new FeatureFlagError(
      'INVALID_OVERRIDES',
      'allowP2InProduction must be true or false.',
    );
  }
}

/**
 * Validate a flags object itself (raw or resolved): it must be an object,
 * every key a known feature, every value a real boolean. A string 'false'
 * is truthy in JS and must never read as enabled.
 */
function validateFlagsObject(flags, registry) {
  if (flags === null || typeof flags !== 'object' || Array.isArray(flags)) {
    throw new FeatureFlagError('INVALID_FLAGS', 'Feature flags must be an object.');
  }
  for (const [name, value] of Object.entries(flags)) {
    assertKnownFeature(name, registry);
    if (typeof value !== 'boolean') {
      throw new FeatureFlagError(
        'INVALID_FLAGS',
        `Feature "${name}" flag must be true or false, not ${typeof value}.`,
      );
    }
  }
}

function assertKnownFeature(name, registry) {
  if (!Object.hasOwn(registry, name)) {
    throw new FeatureFlagError('UNKNOWN_FEATURE', `Unknown feature "${name}".`);
  }
}

/**
 * Resolve effective flags from server-side overrides.
 *
 * @param {object} [options]
 * @param {Record<string, boolean>} [options.serverOverrides] Trusted server config.
 * @param {Record<string, boolean>} [options.clientOverrides] Untrusted; always ignored.
 * @param {string} [options.environment] Normalised; omitted derives from
 *   NODE_ENV and defaults to production (safe) when that is unset too.
 * @param {boolean} [options.allowP2InProduction] Second explicit server opt-in for P2 in prod.
 * @param {object} [options.registry]
 * @returns {Readonly<Record<string, boolean>>} Frozen effective flags.
 */
export function resolveFeatureFlags(options = {}) {
  assertKnownOptions(
    options,
    ['serverOverrides', 'clientOverrides', 'environment', 'allowP2InProduction', 'registry'],
    'feature-flag',
  );
  const {
    serverOverrides = {},
    // Deliberately unused: client-supplied flags must never enable anything.
    clientOverrides: _clientOverrides,
    environment,
    allowP2InProduction = false,
    registry = FEATURE_REGISTRY,
  } = options;

  validateFeatureRegistry(registry);
  assertAllowP2IsBoolean(allowP2InProduction);
  if (serverOverrides === null || typeof serverOverrides !== 'object' || Array.isArray(serverOverrides)) {
    throw new FeatureFlagError('INVALID_OVERRIDES', 'Server feature overrides must be an object.');
  }

  const flags = {};
  for (const [name, feature] of Object.entries(registry)) {
    flags[name] = feature.defaultEnabled;
  }
  for (const [name, value] of Object.entries(serverOverrides)) {
    assertKnownFeature(name, registry);
    if (typeof value !== 'boolean') {
      throw new FeatureFlagError(
        'INVALID_OVERRIDES',
        `Feature "${name}" override must be true or false.`,
      );
    }
    flags[name] = value;
  }

  validateResolvedFlags(flags, { environment, allowP2InProduction, registry });
  return Object.freeze(flags);
}

/**
 * Production/config validation over already-resolved flags.
 *  - No P0 feature may be off in production (the routing flag cannot hide P0).
 *  - No P2 / Coming Soon feature may be on in production without the second
 *    explicit server opt-in.
 */
export function validateResolvedFlags(flags, options = {}) {
  assertKnownOptions(
    options,
    ['environment', 'nodeEnv', 'allowP2InProduction', 'registry'],
    'feature-flag validation',
  );
  const {
    environment,
    nodeEnv,
    allowP2InProduction = false,
    registry = FEATURE_REGISTRY,
  } = options;
  validateFeatureRegistry(registry);
  assertAllowP2IsBoolean(allowP2InProduction);
  validateFlagsObject(flags, registry);
  const effectiveEnvironment = resolveEffectiveEnvironment({ environment, nodeEnv });

  for (const [name, feature] of Object.entries(registry)) {
    // Own keys only: an inherited flag value is not configuration.
    const enabled = Object.hasOwn(flags, name) ? flags[name] : feature.defaultEnabled;
    // Round 2: P0 cannot be disabled through any entry point, in any
    // environment. (Code kept for compatibility with earlier rounds.)
    if (feature.priority === 'P0' && !enabled) {
      throw new FeatureFlagError(
        'P0_FEATURE_DISABLED_IN_PRODUCTION',
        `P0 feature "${name}" cannot be disabled.`,
      );
    }
    if (
      effectiveEnvironment === Environment.PRODUCTION &&
      (feature.priority === 'P2' || feature.comingSoon) &&
      enabled &&
      allowP2InProduction !== true
    ) {
      throw new FeatureFlagError(
        'P2_NOT_ALLOWED_IN_PRODUCTION',
        `P2 feature "${name}" cannot be enabled in production without explicit server opt-in.`,
      );
    }
  }
  return flags;
}

/**
 * Read flags from server environment variables:
 *   APEX_FEATURE_ROUTING_ETA=true|false
 *   APEX_FEATURE_MULTI_STOP_ROUTE_OPTIMISATION=true|false  (etc.)
 *   APEX_ALLOW_P2_FEATURES_IN_PRODUCTION=true|false
 *
 * Own-key only (Matrix PR3): only the env object's OWN properties are
 * configuration — an inherited NODE_ENV/APEX_FEATURE_* (prototype chain)
 * is ignored, so it can neither switch P0 off nor talk the process out
 * of production-safe defaults. Unknown or misspelled flag variables
 * (any own key resembling APEX_FEATURE_… / APEX_ALLOW_P2_… that is not
 * exactly canonical, wrong case included) are rejected rather than
 * silently ignored, so a typo cannot look like a successful enable.
 * Unrelated variables (PATH, GOOGLE_MAPS_API_KEY, …) are ignored.
 */
const CANONICAL_ENV_FLAG_NAMES = Object.freeze(
  Object.fromEntries(
    Object.keys(FEATURE_REGISTRY).map((name) => [
      `APEX_FEATURE_${name.toUpperCase()}`,
      name,
    ]),
  ),
);

export function featureFlagsFromEnv(env = process.env, options = {}) {
  if (env === null || typeof env !== 'object' || Array.isArray(env)) {
    throw new FeatureFlagError(
      'INVALID_OVERRIDES',
      'Environment must be an object of environment variables.',
    );
  }
  assertKnownOptions(options ?? {}, ['environment'], 'feature-flag env');
  const { environment } = options ?? {};
  const overrides = {};
  let allowP2InProduction = false;

  for (const key of Object.getOwnPropertyNames(env)) {
    if (key === 'APEX_ALLOW_P2_FEATURES_IN_PRODUCTION') {
      allowP2InProduction = parseEnvBoolean(key, env[key]);
      continue;
    }
    if (Object.hasOwn(CANONICAL_ENV_FLAG_NAMES, key)) {
      overrides[CANONICAL_ENV_FLAG_NAMES[key]] = parseEnvBoolean(key, env[key]);
      continue;
    }
    if (/^apex_feature/i.test(key) || /^apex_allow_p2/i.test(key)) {
      throw new FeatureFlagError(
        'UNKNOWN_FEATURE',
        `Unknown feature flag environment variable "${key}". ` +
          'Expected exactly APEX_FEATURE_<FEATURE_NAME> for a known feature, ' +
          'or APEX_ALLOW_P2_FEATURES_IN_PRODUCTION.',
      );
    }
  }

  // environment/NODE_ENV go through the same fail-closed resolution as
  // everywhere else: prod variants mean production, unknown throws,
  // omitted defaults to production-safe, and a production NODE_ENV
  // (from the supplied env or the process) cannot be overridden.
  // NODE_ENV counts only as an own property of the supplied env.
  const effectiveEnvironment = resolveEffectiveEnvironment({
    environment,
    nodeEnv: Object.hasOwn(env, 'NODE_ENV') ? env.NODE_ENV : undefined,
  });
  return resolveFeatureFlags({
    serverOverrides: overrides,
    environment: effectiveEnvironment,
    allowP2InProduction,
  });
}

function parseEnvBoolean(key, raw) {
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  throw new FeatureFlagError(
    'INVALID_OVERRIDES',
    `Environment variable ${key} must be "true" or "false".`,
  );
}

/**
 * Fail closed on raw flag objects too (Matrix D6): unknown features,
 * unknown keys and non-boolean values throw; in production (the default
 * when no environment is stated) a P0 switched off or a P2 switched on
 * without the second opt-in throws instead of being honoured. Callers
 * with legitimately resolved non-production flags pass
 * `{ environment: 'development' }` (or allowP2InProduction) explicitly.
 */
export function isFeatureEnabled(flags, name, registry = FEATURE_REGISTRY, options = {}) {
  validateFeatureRegistry(registry);
  assertKnownFeature(name, registry);
  validateFlagsObject(flags, registry);
  assertKnownOptions(
    options ?? {},
    ['environment', 'nodeEnv', 'allowP2InProduction'],
    'feature-flag gate',
  );
  const { environment, nodeEnv, allowP2InProduction = false } = options ?? {};
  assertAllowP2IsBoolean(allowP2InProduction);
  const effectiveEnvironment = resolveEffectiveEnvironment({ environment, nodeEnv });
  const feature = registry[name];
  // Own keys only, and P0-off throws in every environment (round 2).
  // Checking the whole registry (not just `name`) means a raw object
  // with any P0 switched off fails closed at every gate.
  for (const [flagName, flagFeature] of Object.entries(registry)) {
    const flagEnabled = Object.hasOwn(flags, flagName)
      ? flags[flagName]
      : flagFeature.defaultEnabled;
    if (flagFeature.priority === 'P0' && !flagEnabled) {
      throw new FeatureFlagError(
        'P0_FEATURE_DISABLED_IN_PRODUCTION',
        `P0 feature "${flagName}" cannot be disabled.`,
      );
    }
  }
  const enabled = Object.hasOwn(flags, name) ? flags[name] : feature.defaultEnabled;
  if (
    effectiveEnvironment === Environment.PRODUCTION &&
    (feature.priority === 'P2' || feature.comingSoon) &&
    enabled &&
    allowP2InProduction !== true
  ) {
    throw new FeatureFlagError(
      'P2_NOT_ALLOWED_IN_PRODUCTION',
      `P2 feature "${name}" cannot be enabled in production without explicit server opt-in.`,
    );
  }
  return enabled;
}

/**
 * Server-side gate to call before doing any feature work. Throws
 * RoutingError FEATURE_DISABLED when the feature is off, so P2 code paths
 * stay unreachable even if a client asks for them directly. Raw,
 * unvalidated flag objects get the same fail-closed checks as
 * isFeatureEnabled — this gate never trusts its input.
 */
export function assertFeatureEnabled(flags, name, registry = FEATURE_REGISTRY, options = {}) {
  if (!isFeatureEnabled(flags, name, registry, options)) {
    const feature = registry[name];
    throw new RoutingError(RoutingErrorCode.FEATURE_DISABLED, {
      message: feature.comingSoon
        ? `Feature "${name}" is Coming Soon and is not enabled on the server.`
        : `Feature "${name}" is not enabled on the server.`,
    });
  }
}
