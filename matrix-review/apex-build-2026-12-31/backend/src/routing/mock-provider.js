import { RoutingError, RoutingErrorCode } from './errors.js';
import { validateRouteRequest, validateWaypoint, waypointKey } from './validation.js';
import { buildRouteEta } from './google-maps-adapter.js';
import {
  Environment,
  FeatureFlagError,
  resolveEffectiveEnvironment,
} from '../feature-flags.js';
import { defineProviderMarkers, registerFixtureProvider } from './provider-brand.js';

/**
 * Fixture/mock routing provider implementing the same interface as the
 * Google adapter. Deterministic, no network, no key — used by tests and by
 * local development before founder-approved billing activation.
 *
 * Failure fixtures: pass `failures` mapping a cache-style key (or the
 * destination address, lower-cased) to a RoutingErrorCode, or use the
 * built-in magic destination addresses below.
 *
 * Fixture data must never reach production (Matrix D6 + R4):
 *  - Identity is a WeakSet brand recorded here, not the mutable public
 *    markers: relabelling `isFixtureProvider`/`providerKind` cannot
 *    un-brand this provider, and the markers themselves are defined
 *    non-writable/non-configurable so relabelling throws. The instance
 *    is frozen, so its methods cannot be shadowed either.
 *  - Construction requires a stated non-production environment, via the
 *    `environment` option or NODE_ENV: omitted means production-safe
 *    (the D6 default), so direct fixture use in a process that never
 *    said "development"/"test" throws instead of serving invented data.
 *    A production NODE_ENV cannot be overridden by the option.
 *  - Every call re-checks the environment, so a provider constructed in
 *    development still refuses to serve if the process later names
 *    production.
 */

export const FIXTURE_ATTRIBUTION = Object.freeze({
  provider: 'Fixture',
  displayText: 'Fixture route data (not live)',
  required: false,
});

export const DEFAULT_FIXTURE_ROUTE = Object.freeze({
  distanceMeters: 12_400,
  durationSeconds: 1_860, // 31 min with traffic
  staticDurationSeconds: 1_500, // 25 min without
});

const MAGIC_FAILURES = Object.freeze({
  'no route fixture': RoutingErrorCode.NO_ROUTE,
  'quota fixture': RoutingErrorCode.QUOTA_EXCEEDED,
  'invalid address fixture': RoutingErrorCode.INVALID_ADDRESS,
});

export class MockRoutingProvider {
  #routes;
  #failures;
  #now;
  #environment;
  calls = [];

  /**
   * @param {object} [options]
   * @param {Map<string, object>|Record<string, object>} [options.routes]
   *   Fixture routes keyed by `${originKey}->${destinationKey}` (see waypointKey).
   * @param {Record<string, string>} [options.failures]
   *   Destination address (lower-cased) -> RoutingErrorCode to throw.
   * @param {() => Date} [options.now]
   * @param {string} [options.environment] Must name development/test
   *   (or NODE_ENV must): omitted resolves production-safe and refuses.
   */
  constructor({ routes = {}, failures = {}, now = () => new Date(), environment } = {}) {
    // R4: fixture data needs an explicitly stated non-production
    // environment. resolveEffectiveEnvironment defaults omitted to
    // production and lets a production NODE_ENV win over the option, so
    // both "forgot to say" and "said development in a production
    // process" refuse construction.
    const effectiveEnvironment = resolveEffectiveEnvironment({ environment });
    if (effectiveEnvironment === Environment.PRODUCTION) {
      throw new FeatureFlagError(
        'FIXTURE_PROVIDER_NOT_ALLOWED_IN_PRODUCTION',
        'The fixture routing provider returns invented route data and ' +
          'must never be used in production. State ' +
          "environment: 'development' or 'test' (or set NODE_ENV) for " +
          'local/test use.',
      );
    }
    this.#environment = effectiveEnvironment;
    this.#routes = routes instanceof Map ? routes : new Map(Object.entries(routes));
    this.#failures = failures;
    this.#now = now;
    defineProviderMarkers(this, { isFixtureProvider: true, providerKind: 'fixture' });
    registerFixtureProvider(this);
    Object.freeze(this);
  }

  #assertStillNonProduction() {
    if (
      resolveEffectiveEnvironment({ environment: this.#environment }) ===
      Environment.PRODUCTION
    ) {
      throw new FeatureFlagError(
        'FIXTURE_PROVIDER_NOT_ALLOWED_IN_PRODUCTION',
        'The fixture routing provider must never serve production (NODE_ENV).',
      );
    }
  }

  get configured() {
    return true;
  }

  async getRouteEta(request) {
    this.#assertStillNonProduction();
    const { origin, destination, departureTime } = validateRouteRequest(request, {
      now: this.#now,
    });
    this.calls.push({ method: 'getRouteEta', origin, destination });

    this.#maybeFail(destination);

    const fixture =
      this.#routes.get(`${waypointKey(origin)}->${waypointKey(destination)}`) ??
      DEFAULT_FIXTURE_ROUTE;

    return {
      ...buildRouteEta({
        provider: 'fixture',
        origin,
        destination,
        departureTime,
        durationSeconds: fixture.durationSeconds,
        staticDurationSeconds: fixture.staticDurationSeconds ?? null,
        distanceMeters: fixture.distanceMeters,
        attribution: FIXTURE_ATTRIBUTION,
      }),
      cached: false,
    };
  }

  async geocode(address) {
    this.#assertStillNonProduction();
    const waypoint = validateWaypoint(
      typeof address === 'string' ? address : address?.address,
      'address',
    );
    this.calls.push({ method: 'geocode', address: waypoint.address });
    this.#maybeFail(waypoint);

    return Object.freeze({
      provider: 'fixture',
      formattedAddress: waypoint.address,
      location: Object.freeze({ lat: 51.5074, lng: -0.1278 }),
      placeId: 'fixture-place-id',
      attribution: FIXTURE_ATTRIBUTION,
      cached: false,
    });
  }

  #maybeFail(waypoint) {
    if (waypoint.type !== 'address') return;
    const key = waypoint.address.toLowerCase();
    const code = this.#failures[key] ?? MAGIC_FAILURES[key];
    if (code) throw new RoutingError(code, { retryable: code === RoutingErrorCode.QUOTA_EXCEEDED });
  }
}
