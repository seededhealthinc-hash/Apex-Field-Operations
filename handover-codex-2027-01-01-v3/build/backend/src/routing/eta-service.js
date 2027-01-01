import {
  Environment,
  FeatureFlagError,
  assertFeatureEnabled,
  resolveEffectiveEnvironment,
  resolveFeatureFlags,
} from '../feature-flags.js';
import { validateRouteRequest } from './validation.js';
import { isFixtureBranded, isProductionBranded } from './provider-brand.js';

/**
 * Facade the rest of the backend calls. Enforces the routing_eta feature
 * flag on the server before any provider work, validates the request, then
 * delegates to whichever provider was injected (Google adapter in
 * production after activation, fixture provider in tests/local dev).
 *
 * Fail-closed environment handling (Matrix D6): the environment is
 * normalised, unknown values throw, an omitted environment derives from
 * NODE_ENV and defaults to production-safe, and a production NODE_ENV
 * cannot be overridden. A fixture provider can therefore never be wired
 * into production by forgetting/mis-casing the environment — construction
 * throws FIXTURE_PROVIDER_NOT_ALLOWED_IN_PRODUCTION instead.
 *
 * Provider identity is brand-based, not marker-based (Matrix R4): the
 * fixture provider's WeakSet brand survives any marker mutation, and in
 * production only a production-branded provider (the Google Maps
 * adapter) is accepted at all — an unmarked plain-object provider, or a
 * wrapper around fixture data, is refused with
 * UNVERIFIED_PROVIDER_NOT_ALLOWED_IN_PRODUCTION. Public markers are
 * still honoured as a secondary signal: a plain object claiming to be a
 * fixture is refused as a fixture. As a final belt, production results
 * must be labelled provider:'google-maps' — fixture-labelled data can
 * never be returned from a production service, however it was produced.
 */
// Marker/method reads go through here so a hostile getter or a Proxy
// that lies about the non-writable markers (which throws a TypeError
// from the proxy invariants) surfaces as our typed refusal, not a raw
// throw. An unreadable marker is never trusted as "not a fixture":
// production still requires the brand, which a proxy cannot forge.
// Round 4 (APEX-014/022/052): ETA services carry a verified
// composition identity (environment + provider kind) in a WeakMap
// recorded by createEtaService itself. Dispatch/HTTP composition
// checks read this internal registry — a hand-rolled object with
// getRouteEta/geocode methods has no entry and is refused, so a
// development fixture can never be relabelled into production by
// wrapping it. Deliberately not exported from the package index.
const etaServiceMeta = new WeakMap();

export function etaServiceConfiguration(etaService) {
  if (etaService === null || (typeof etaService !== 'object' && typeof etaService !== 'function')) {
    return null;
  }
  return etaServiceMeta.get(etaService) ?? null;
}

function safeRead(provider, key) {
  try {
    return provider?.[key];
  } catch {
    return undefined;
  }
}

export function createEtaService({
  provider,
  flags,
  environment,
  allowP2InProduction = false,
  now = () => new Date(),
} = {}) {
  if (
    !provider ||
    typeof safeRead(provider, 'getRouteEta') !== 'function' ||
    typeof safeRead(provider, 'geocode') !== 'function'
  ) {
    throw new TypeError(
      'createEtaService requires a routing provider with getRouteEta and geocode.',
    );
  }
  const effectiveEnvironment = resolveEffectiveEnvironment({ environment });
  // Resolving here re-runs config validation, so a production service can
  // never be constructed with P0 routing switched off.
  const effectiveFlags = resolveFeatureFlags({
    serverOverrides: flags ?? {},
    environment: effectiveEnvironment,
    allowP2InProduction,
  });

  const isFixtureProvider =
    isFixtureBranded(provider) ||
    safeRead(provider, 'isFixtureProvider') === true ||
    safeRead(provider, 'providerKind') === 'fixture' ||
    safeRead(provider, 'provider') === 'fixture';
  if (effectiveEnvironment === Environment.PRODUCTION && isFixtureProvider) {
    throw new FeatureFlagError(
      'FIXTURE_PROVIDER_NOT_ALLOWED_IN_PRODUCTION',
      'The fixture routing provider returns invented route data and must ' +
        'never serve production. Inject the Google Maps adapter in ' +
        'production, or state a non-production environment explicitly ' +
        'for local/test use.',
    );
  }
  if (
    effectiveEnvironment === Environment.PRODUCTION &&
    !isProductionBranded(provider)
  ) {
    throw new FeatureFlagError(
      'UNVERIFIED_PROVIDER_NOT_ALLOWED_IN_PRODUCTION',
      'Only the Google Maps adapter may serve production routing. ' +
        'Inject GoogleMapsRoutingAdapter in production, or state a ' +
        'non-production environment explicitly for local/test use.',
    );
  }

  function assertProductionResult(result) {
    if (
      effectiveEnvironment === Environment.PRODUCTION &&
      result?.provider !== 'google-maps'
    ) {
      throw new FeatureFlagError(
        'UNVERIFIED_PROVIDER_NOT_ALLOWED_IN_PRODUCTION',
        'Production routing results must come from the Google Maps ' +
          'adapter; refusing to return unverified/fixture-labelled data.',
      );
    }
    return result;
  }

  // Round 5 (APEX-025/027): classify whether a provider failure
  // involved an actual external attempt, for honest mapsCall
  // accounting. Validation/no-key refusals are marked false at the
  // throw site; anything else thrown by the provider itself involved
  // the provider (a fetch, or the fixture) and is an attempt.
  async function callProvider(fn) {
    try {
      return await fn();
    } catch (error) {
      if (error && typeof error === 'object' && error.providerAttempted === undefined) {
        try {
          error.providerAttempted = !['NO_API_KEY', 'FEATURE_DISABLED'].includes(error.code);
        } catch {
          // Frozen error object: leave unclassified; dispatch treats
          // an unclassified provider error as an attempt.
        }
      }
      throw error;
    }
  }

  const service = Object.freeze({
    flags: effectiveFlags,
    environment: effectiveEnvironment,

    async getRouteEta(request) {
      assertFeatureEnabled(effectiveFlags, 'routing_eta', undefined, { environment: effectiveEnvironment });
      validateRouteRequest(request, { now });
      return assertProductionResult(await callProvider(() => provider.getRouteEta(request)));
    },

    async geocode(address) {
      assertFeatureEnabled(effectiveFlags, 'routing_eta', undefined, { environment: effectiveEnvironment });
      return assertProductionResult(await callProvider(() => provider.geocode(address)));
    },
  });
  etaServiceMeta.set(
    service,
    Object.freeze({
      environment: effectiveEnvironment,
      providerKind: isFixtureProvider
        ? 'fixture'
        : isProductionBranded(provider)
          ? 'google-maps'
          : 'unverified',
      isFixtureProvider,
    }),
  );
  return service;
}
