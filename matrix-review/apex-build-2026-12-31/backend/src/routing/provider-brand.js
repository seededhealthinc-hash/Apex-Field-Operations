/**
 * Provider brand registry (Matrix R4) — internal, deliberately NOT
 * exported from the package index.
 *
 * Fixture/production identity used to rest on mutable public markers
 * (`isFixtureProvider`, `providerKind`), so server code could relabel a
 * fixture provider as "google" and wire invented ETA data into
 * production. Identity now rests on WeakSet membership recorded by the
 * provider constructors themselves: a brand cannot be forged by setting
 * properties, cannot be removed by mutating markers, and does not keep
 * providers alive. Public markers remain as a secondary signal (a plain
 * object claiming to be a fixture is still refused in production), but
 * they are never the load-bearing check.
 *
 * Only the fixture provider constructor registers a fixture brand and
 * only the Google Maps adapter constructor registers a production
 * brand. createEtaService refuses fixture-branded providers in
 * production and, in production, accepts only production-branded
 * providers — an unmarked plain-object provider cannot serve production
 * either.
 */

const fixtureProviders = new WeakSet();
const productionProviders = new WeakSet();

export function registerFixtureProvider(provider) {
  fixtureProviders.add(provider);
}

export function registerProductionProvider(provider) {
  productionProviders.add(provider);
}

export function isFixtureBranded(provider) {
  return (
    provider !== null &&
    (typeof provider === 'object' || typeof provider === 'function') &&
    fixtureProviders.has(provider)
  );
}

export function isProductionBranded(provider) {
  return (
    provider !== null &&
    (typeof provider === 'object' || typeof provider === 'function') &&
    productionProviders.has(provider)
  );
}

/**
 * Define the public identity markers as non-writable, non-configurable,
 * so `provider.isFixtureProvider = false` / `provider.providerKind =
 * 'google'` throw in strict mode (all ES modules) instead of relabelling
 * the provider. The WeakSet brand above is the real check; this makes
 * the visible markers honest too.
 */
export function defineProviderMarkers(provider, { isFixtureProvider, providerKind }) {
  Object.defineProperties(provider, {
    isFixtureProvider: {
      value: isFixtureProvider,
      writable: false,
      configurable: false,
      enumerable: true,
    },
    providerKind: {
      value: providerKind,
      writable: false,
      configurable: false,
      enumerable: true,
    },
  });
}
