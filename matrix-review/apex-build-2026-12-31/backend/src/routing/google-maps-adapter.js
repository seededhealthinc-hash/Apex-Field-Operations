import { RoutingError, RoutingErrorCode } from './errors.js';
import { TtlCache } from './cache.js';
import { validateRouteRequest, validateWaypoint, waypointKey } from './validation.js';
import { defineProviderMarkers, registerProductionProvider } from './provider-brand.js';

/**
 * Server-side Google Maps adapter: Routes API (traffic-aware ETA) and
 * Geocoding API (address resolution).
 *
 * Provider interface (also implemented by the fixture provider):
 *   getRouteEta({ origin, destination, departureTime? }) -> RouteEta
 *   geocode(address) -> GeocodeResult
 *
 * Key handling: the API key comes only from the GOOGLE_MAPS_API_KEY
 * environment variable (or an explicit server-side constructor argument for
 * tests/secret-manager injection). It is never hardcoded, never returned,
 * and never logged — this module does no logging at all, and error messages
 * never include request URLs, headers, or upstream response bodies.
 *
 * Nothing here calls Google until a method is invoked with a key present.
 *
 * This is the only production-branded provider (Matrix R4): construction
 * records a WeakSet brand and non-writable identity markers, and the
 * instance is frozen so its methods cannot be shadowed. createEtaService
 * accepts only production-branded providers in production.
 */

const ROUTES_URL = 'https://routes.googleapis.com/directions/v2:computeRoutes';
const GEOCODING_URL = 'https://maps.googleapis.com/maps/api/geocode/json';

const GOOGLE_ATTRIBUTION = Object.freeze({
  provider: 'Google Maps',
  displayText: 'Google Maps',
  required: true,
});

const sleepDefault = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export class GoogleMapsRoutingAdapter {
  #apiKey;
  #fetch;
  #timeoutMs;
  #maxRetries;
  #retryBaseDelayMs;
  #sleep;
  #cache;
  #now;

  constructor({
    apiKey = process.env.GOOGLE_MAPS_API_KEY,
    fetchImpl = globalThis.fetch,
    timeoutMs = 5_000,
    maxRetries = 2,
    retryBaseDelayMs = 200,
    sleep = sleepDefault,
    cache = new TtlCache(),
    now = () => new Date(),
  } = {}) {
    if (typeof fetchImpl !== 'function') throw new TypeError('fetchImpl must be a function.');
    if (!Number.isFinite(timeoutMs) || timeoutMs < 100 || timeoutMs > 30_000) {
      throw new TypeError('timeoutMs must be between 100 and 30000.');
    }
    if (!Number.isInteger(maxRetries) || maxRetries < 0 || maxRetries > 3) {
      throw new TypeError('maxRetries must be an integer between 0 and 3 (bounded retries).');
    }
    if (!Number.isFinite(retryBaseDelayMs) || retryBaseDelayMs < 0 || retryBaseDelayMs > 5_000) {
      throw new TypeError('retryBaseDelayMs must be between 0 and 5000.');
    }
    this.#apiKey = typeof apiKey === 'string' && apiKey.trim() !== '' ? apiKey.trim() : null;
    this.#fetch = fetchImpl;
    this.#timeoutMs = timeoutMs;
    this.#maxRetries = maxRetries;
    this.#retryBaseDelayMs = retryBaseDelayMs;
    this.#sleep = sleep;
    this.#cache = cache;
    this.#now = now;
    defineProviderMarkers(this, {
      isFixtureProvider: false,
      providerKind: 'google-maps',
    });
    registerProductionProvider(this);
    Object.freeze(this);
  }

  /** Whether a key is configured. Never exposes the key itself. */
  get configured() {
    return this.#apiKey !== null;
  }

  cacheStats() {
    return this.#cache.stats();
  }

  #requireKey() {
    if (!this.#apiKey) throw new RoutingError(RoutingErrorCode.NO_API_KEY);
  }

  async getRouteEta(request) {
    const { origin, destination, departureTime } = validateRouteRequest(request, {
      now: this.#now,
    });
    this.#requireKey();

    // "Leave now" ETAs are bucketed to the minute so repeat quotes inside
    // the cache TTL share one provider call; explicit departures key exactly.
    const explicitDeparture = request.departureTime !== undefined && request.departureTime !== null;
    const departureBucket = explicitDeparture
      ? departureTime.toISOString()
      : `now:${Math.floor(departureTime.getTime() / 60_000)}`;
    const cacheKey = `route:${waypointKey(origin)}->${waypointKey(destination)}@${departureBucket}`;

    const cached = this.#cache.get(cacheKey);
    if (cached) return { ...cached, cached: true };

    const body = {
      origin: toGoogleWaypoint(origin),
      destination: toGoogleWaypoint(destination),
      travelMode: 'DRIVE',
      routingPreference: 'TRAFFIC_AWARE',
      computeAlternativeRoutes: false,
      languageCode: 'en-GB',
      units: 'METRIC',
    };
    if (explicitDeparture) body.departureTime = departureTime.toISOString();

    const data = await this.#requestJson(ROUTES_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Goog-Api-Key': this.#apiKey,
        'X-Goog-FieldMask': 'routes.duration,routes.staticDuration,routes.distanceMeters',
      },
      body: JSON.stringify(body),
    });

    const route = Array.isArray(data?.routes) ? data.routes[0] : undefined;
    if (!route) throw new RoutingError(RoutingErrorCode.NO_ROUTE);

    const durationSeconds = parseGoogleDuration(route.duration);
    const staticDurationSeconds =
      route.staticDuration !== undefined ? parseGoogleDuration(route.staticDuration) : null;
    const distanceMeters = route.distanceMeters;
    if (
      durationSeconds === null ||
      typeof distanceMeters !== 'number' ||
      !Number.isFinite(distanceMeters) ||
      distanceMeters < 0
    ) {
      throw new RoutingError(RoutingErrorCode.INVALID_RESPONSE);
    }

    const result = buildRouteEta({
      provider: 'google-maps',
      origin,
      destination,
      departureTime,
      durationSeconds,
      staticDurationSeconds,
      distanceMeters,
      attribution: GOOGLE_ATTRIBUTION,
    });
    this.#cache.set(cacheKey, result);
    return { ...result, cached: false };
  }

  async geocode(address) {
    const waypoint = validateWaypoint(
      typeof address === 'string' ? address : address?.address,
      'address',
    );
    this.#requireKey();

    const cacheKey = `geocode:${waypointKey(waypoint)}`;
    const cached = this.#cache.get(cacheKey);
    if (cached) return { ...cached, cached: true };

    // Geocoding takes the key as a query parameter. The URL is built here and
    // never logged or placed in an error.
    const params = new URLSearchParams({ address: waypoint.address, key: this.#apiKey });
    const data = await this.#requestJson(`${GEOCODING_URL}?${params.toString()}`, {
      method: 'GET',
    });

    switch (data?.status) {
      case 'OK':
        break;
      case 'ZERO_RESULTS':
        throw new RoutingError(RoutingErrorCode.INVALID_ADDRESS);
      case 'OVER_QUERY_LIMIT':
      case 'OVER_DAILY_LIMIT':
        throw new RoutingError(RoutingErrorCode.QUOTA_EXCEEDED, { retryable: false });
      case 'REQUEST_DENIED':
        throw new RoutingError(RoutingErrorCode.AUTH_FAILED);
      case 'INVALID_REQUEST':
        throw new RoutingError(RoutingErrorCode.INVALID_ADDRESS);
      default:
        throw new RoutingError(RoutingErrorCode.INVALID_RESPONSE);
    }

    const first = Array.isArray(data.results) ? data.results[0] : undefined;
    const location = first?.geometry?.location;
    if (
      !first ||
      typeof first.formatted_address !== 'string' ||
      typeof location?.lat !== 'number' ||
      typeof location?.lng !== 'number'
    ) {
      throw new RoutingError(RoutingErrorCode.INVALID_RESPONSE);
    }

    const result = Object.freeze({
      provider: 'google-maps',
      formattedAddress: first.formatted_address,
      location: Object.freeze({ lat: location.lat, lng: location.lng }),
      placeId: typeof first.place_id === 'string' ? first.place_id : null,
      attribution: GOOGLE_ATTRIBUTION,
    });
    this.#cache.set(cacheKey, result);
    return { ...result, cached: false };
  }

  /**
   * One JSON request with a hard timeout and bounded retries.
   * Retries only retryable failures (network, timeout, 429, 5xx) with
   * capped exponential backoff; total attempts = 1 + maxRetries.
   */
  async #requestJson(url, init) {
    let lastError;
    for (let attempt = 0; attempt <= this.#maxRetries; attempt += 1) {
      if (attempt > 0) {
        const delay = Math.min(this.#retryBaseDelayMs * 2 ** (attempt - 1), 2_000);
        if (delay > 0) await this.#sleep(delay);
      }
      try {
        return await this.#attemptJson(url, init);
      } catch (error) {
        lastError = error;
        if (!(error instanceof RoutingError) || !error.retryable) throw error;
      }
    }
    throw lastError;
  }

  async #attemptJson(url, init) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.#timeoutMs);
    let response;
    try {
      response = await this.#fetch(url, { ...init, signal: controller.signal });
    } catch (error) {
      if (controller.signal.aborted || error?.name === 'AbortError') {
        throw new RoutingError(RoutingErrorCode.TIMEOUT, { retryable: true });
      }
      throw new RoutingError(RoutingErrorCode.NETWORK_ERROR, { retryable: true });
    } finally {
      clearTimeout(timer);
    }

    let data = null;
    try {
      data = await response.json();
    } catch {
      data = null;
    }

    if (response.ok) {
      if (data === null || typeof data !== 'object') {
        throw new RoutingError(RoutingErrorCode.INVALID_RESPONSE, {
          retryable: response.status >= 500,
          status: response.status,
        });
      }
      return data;
    }
    throw mapHttpError(response.status, data);
  }
}

function mapHttpError(status, data) {
  const upstreamStatus = data?.error?.status;
  if (status === 429 || upstreamStatus === 'RESOURCE_EXHAUSTED') {
    return new RoutingError(RoutingErrorCode.QUOTA_EXCEEDED, { retryable: true, status });
  }
  if (status === 401 || status === 403 || upstreamStatus === 'PERMISSION_DENIED' || upstreamStatus === 'UNAUTHENTICATED') {
    return new RoutingError(RoutingErrorCode.AUTH_FAILED, { status });
  }
  if (status === 400 || upstreamStatus === 'INVALID_ARGUMENT') {
    // A 400 from Routes/Geocoding on a validated request almost always means
    // an address the provider cannot resolve.
    return new RoutingError(RoutingErrorCode.INVALID_ADDRESS, { status });
  }
  if (status === 404 || upstreamStatus === 'NOT_FOUND') {
    return new RoutingError(RoutingErrorCode.NO_ROUTE, { status });
  }
  return new RoutingError(RoutingErrorCode.UPSTREAM_ERROR, {
    retryable: status >= 500,
    status,
  });
}

function toGoogleWaypoint(waypoint) {
  switch (waypoint.type) {
    case 'address':
      return { address: waypoint.address };
    case 'coordinates':
      return { location: { latLng: { latitude: waypoint.lat, longitude: waypoint.lng } } };
    case 'place_id':
      return { placeId: waypoint.placeId };
    default:
      throw new RoutingError(RoutingErrorCode.INVALID_ADDRESS);
  }
}

/** Google durations are strings like "1234s" (optionally fractional). */
export function parseGoogleDuration(value) {
  if (typeof value !== 'string') return null;
  const match = /^(\d+(?:\.\d+)?)s$/.exec(value.trim());
  if (!match) return null;
  return Math.round(Number(match[1]));
}

export function buildRouteEta({
  provider,
  origin,
  destination,
  departureTime,
  durationSeconds,
  staticDurationSeconds,
  distanceMeters,
  attribution,
}) {
  const arrival = new Date(departureTime.getTime() + durationSeconds * 1000);
  return Object.freeze({
    provider,
    origin,
    destination,
    distanceMeters,
    distanceKm: Math.round((distanceMeters / 1000) * 100) / 100,
    // durationSeconds is the traffic-aware duration; staticDurationSeconds is
    // the same route without current traffic, when the provider supplies it.
    durationSeconds,
    staticDurationSeconds: staticDurationSeconds ?? null,
    trafficDelaySeconds:
      staticDurationSeconds === null || staticDurationSeconds === undefined
        ? null
        : Math.max(0, durationSeconds - staticDurationSeconds),
    trafficAware: true,
    departureTime: departureTime.toISOString(),
    estimatedArrivalTime: arrival.toISOString(),
    attribution,
  });
}
