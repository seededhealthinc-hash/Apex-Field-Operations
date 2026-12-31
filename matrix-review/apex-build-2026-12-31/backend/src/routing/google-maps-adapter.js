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
 *
 * Upstream payloads are never trusted (Matrix PR3): geocoding refuses
 * to guess between multiple results or accept a partial match (typed
 * INVALID_ADDRESS — the caller must disambiguate, the first result is
 * never silently picked), coordinates must be finite and in range,
 * durations/distances must be finite and bounded (a huge duration is a
 * typed INVALID_RESPONSE, never a raw RangeError from Date), and route
 * geometry (encoded polyline, for the Route line APEX-024) is requested
 * and returned validated, or null when the provider omits it.
 *
 * Round 2 (APEX-024): geometry is fully decoded before it is accepted.
 * A truncated polyline (dangling continuation byte, latitude with no
 * longitude), an out-of-range coordinate, an over-long value or a
 * single point is a typed INVALID_RESPONSE — never accepted geometry
 * and never a raw throw. Absent geometry stays an honest null with a
 * reason on the ETA; no line is ever invented.
 */

/** Finite bounds for upstream route values; beyond these is unreadable. */
export const ROUTING_RESPONSE_LIMITS = Object.freeze({
  maxDurationSeconds: 7 * 24 * 60 * 60, // 7 days: no trades route is longer
  maxDistanceMeters: 40_075_000, // Earth's circumference: no route is longer
  maxEncodedPolylineLength: 1_000_000,
});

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
    if (!this.#apiKey) throw new RoutingError(RoutingErrorCode.NO_API_KEY, { providerAttempted: false });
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
      // Route line geometry for the Route view (APEX-024): encoded
      // polyline at overview quality is enough to draw the line.
      polylineQuality: 'OVERVIEW',
      polylineEncoding: 'ENCODED_POLYLINE',
      languageCode: 'en-GB',
      units: 'METRIC',
    };
    if (explicitDeparture) body.departureTime = departureTime.toISOString();

    const data = await this.#requestJson(ROUTES_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Goog-Api-Key': this.#apiKey,
        'X-Goog-FieldMask':
          'routes.duration,routes.staticDuration,routes.distanceMeters,routes.polyline.encodedPolyline',
      },
      body: JSON.stringify(body),
    });

    if (!Array.isArray(data?.routes)) {
      throw new RoutingError(RoutingErrorCode.INVALID_RESPONSE);
    }
    const route = data.routes[0];
    if (route === undefined) throw new RoutingError(RoutingErrorCode.NO_ROUTE);
    if (route === null || typeof route !== 'object' || Array.isArray(route)) {
      throw new RoutingError(RoutingErrorCode.INVALID_RESPONSE);
    }

    const durationSeconds = parseGoogleDuration(route.duration);
    // A present-but-unreadable static duration is an invalid response,
    // not silently "unknown": only a genuinely absent one is null.
    const staticDurationSeconds =
      route.staticDuration !== undefined ? parseGoogleDuration(route.staticDuration) : null;
    const distanceMeters = route.distanceMeters;
    if (
      durationSeconds === null ||
      (route.staticDuration !== undefined && staticDurationSeconds === null) ||
      typeof distanceMeters !== 'number' ||
      !Number.isFinite(distanceMeters) ||
      distanceMeters < 0 ||
      distanceMeters > ROUTING_RESPONSE_LIMITS.maxDistanceMeters
    ) {
      throw new RoutingError(RoutingErrorCode.INVALID_RESPONSE);
    }
    const routeGeometry = parseRouteGeometry(route.polyline);

    const result = buildRouteEta({
      provider: 'google-maps',
      origin,
      destination,
      departureTime,
      durationSeconds,
      staticDurationSeconds,
      distanceMeters,
      routeGeometry,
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

    if (!Array.isArray(data.results) || data.results.length === 0) {
      // Status OK with no results is an unreadable response, not a place.
      throw new RoutingError(RoutingErrorCode.INVALID_RESPONSE);
    }
    if (data.results.length > 1) {
      // Ambiguous: never silently pick the first match — a wrong pin is
      // worse than no pin. The caller must disambiguate (fuller address
      // / postcode) and ask again. Typed invalid, nothing cached.
      throw new RoutingError(RoutingErrorCode.INVALID_ADDRESS, {
        message:
          'That address matches more than one place. Add the town or ' +
          'postcode so the exact place can be identified.',
      });
    }
    const first = data.results[0];
    if (first === null || typeof first !== 'object' || Array.isArray(first)) {
      throw new RoutingError(RoutingErrorCode.INVALID_RESPONSE);
    }
    if (first.partial_match !== undefined && typeof first.partial_match !== 'boolean') {
      throw new RoutingError(RoutingErrorCode.INVALID_RESPONSE);
    }
    if (first.partial_match === true) {
      // The provider only matched part of the address: its pin may be a
      // different place entirely. Refuse rather than fabricate certainty.
      throw new RoutingError(RoutingErrorCode.INVALID_ADDRESS, {
        message:
          'That address only partially matches a known place. Check it ' +
          'and add the town or postcode so the exact place can be identified.',
      });
    }
    const location = first.geometry?.location;
    if (
      typeof first.formatted_address !== 'string' ||
      first.formatted_address.trim() === '' ||
      (first.place_id !== undefined &&
        (typeof first.place_id !== 'string' || first.place_id.trim() === '')) ||
      typeof location?.lat !== 'number' ||
      typeof location?.lng !== 'number' ||
      !Number.isFinite(location.lat) ||
      !Number.isFinite(location.lng) ||
      location.lat < -90 ||
      location.lat > 90 ||
      location.lng < -180 ||
      location.lng > 180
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

/**
 * Google durations are strings like "1234s" (optionally fractional).
 * Returns whole seconds, or null when unreadable, non-finite or beyond
 * the bounded maximum — a huge duration must surface as a typed
 * INVALID_RESPONSE upstream, never as an arrival Date that throws a
 * raw RangeError from toISOString().
 */
export function parseGoogleDuration(value) {
  if (typeof value !== 'string') return null;
  const match = /^(\d+(?:\.\d+)?)s$/.exec(value.trim());
  if (!match) return null;
  const seconds = Number(match[1]);
  if (!Number.isFinite(seconds) || seconds > ROUTING_RESPONSE_LIMITS.maxDurationSeconds) {
    return null;
  }
  const rounded = Math.round(seconds);
  return rounded <= ROUTING_RESPONSE_LIMITS.maxDurationSeconds ? rounded : null;
}

/**
 * Fully decode an encoded polyline (Google's algorithm, 1e5 precision)
 * to [{ lat, lng }, …], or return null when it is not complete, valid
 * geometry: dangling continuation bytes (truncation), an odd number of
 * values (latitude without longitude), characters outside '?'..'~',
 * non-canonical/over-long values, cumulative coordinates out of range,
 * or fewer than two points all fail. Pure; never throws.
 */
export function decodeEncodedPolyline(encoded) {
  if (
    typeof encoded !== 'string' ||
    encoded.length === 0 ||
    encoded.length > ROUTING_RESPONSE_LIMITS.maxEncodedPolylineLength
  ) {
    return null;
  }
  const values = [];
  let index = 0;
  while (index < encoded.length) {
    let result = 0;
    let shift = 0;
    let byte;
    let chunks = 0;
    do {
      if (index >= encoded.length) return null; // truncated continuation
      const code = encoded.charCodeAt(index);
      index += 1;
      if (code < 63 || code > 126) return null;
      byte = code - 63;
      chunks += 1;
      // A coordinate delta fits in 6 chunks (30 bits); more is malformed.
      if (chunks > 6 || shift >= 30) return null;
      result |= (byte & 0x1f) << shift;
      shift += 5;
    } while ((byte & 0x20) !== 0);
    // Non-canonical padding: a final zero chunk could simply be dropped.
    if (chunks > 1 && (byte & 0x1f) === 0) return null;
    // Zig-zag decode; >>> keeps this in unsigned 32-bit land.
    values.push(result & 1 ? ~(result >>> 1) : result >>> 1);
  }
  if (values.length < 4 || values.length % 2 !== 0) return null;
  const points = [];
  let latE5 = 0;
  let lngE5 = 0;
  for (let i = 0; i < values.length; i += 2) {
    latE5 += values[i];
    lngE5 += values[i + 1];
    if (latE5 < -9_000_000 || latE5 > 9_000_000) return null;
    if (lngE5 < -18_000_000 || lngE5 > 18_000_000) return null;
    points.push(Object.freeze({ lat: latE5 / 1e5, lng: lngE5 / 1e5 }));
  }
  return Object.freeze(points);
}

/**
 * Route geometry from routes.polyline: absent means the provider gave
 * no line (null — ETA/distance still stand, no line is invented);
 * present-but-malformed/truncated is a typed invalid response. The
 * encoded string is fully decoded and range-checked before the
 * geometry is accepted (round 2).
 */
function parseRouteGeometry(polyline) {
  if (polyline === undefined) return null;
  const encoded = polyline?.encodedPolyline;
  if (
    polyline === null ||
    typeof polyline !== 'object' ||
    Array.isArray(polyline) ||
    typeof encoded !== 'string' ||
    decodeEncodedPolyline(encoded) === null
  ) {
    throw new RoutingError(RoutingErrorCode.INVALID_RESPONSE, {
      message:
        'The routing provider returned route geometry that is incomplete ' +
        'or invalid, so no route line can be drawn from it.',
    });
  }
  return Object.freeze({ encodedPolyline: encoded, encoding: 'ENCODED_POLYLINE' });
}

function isBoundedDuration(value) {
  return (
    Number.isSafeInteger(value) &&
    value >= 0 &&
    value <= ROUTING_RESPONSE_LIMITS.maxDurationSeconds
  );
}

export function buildRouteEta({
  provider,
  origin,
  destination,
  departureTime,
  durationSeconds,
  staticDurationSeconds,
  distanceMeters,
  routeGeometry = null,
  attribution,
}) {
  // Defence in depth (also covers fixture values): every numeric input
  // finite and bounded, departure a real Date, arrival representable —
  // otherwise a typed INVALID_RESPONSE, never a raw RangeError/TypeError.
  const departureMs =
    departureTime instanceof Date ? departureTime.getTime() : Number.NaN;
  const arrivalMs = departureMs + durationSeconds * 1000;
  if (
    !isBoundedDuration(durationSeconds) ||
    (staticDurationSeconds !== null &&
      staticDurationSeconds !== undefined &&
      !isBoundedDuration(staticDurationSeconds)) ||
    typeof distanceMeters !== 'number' ||
    !Number.isFinite(distanceMeters) ||
    distanceMeters < 0 ||
    distanceMeters > ROUTING_RESPONSE_LIMITS.maxDistanceMeters ||
    !Number.isFinite(departureMs) ||
    !Number.isFinite(arrivalMs) ||
    Number.isNaN(new Date(arrivalMs).getTime())
  ) {
    throw new RoutingError(RoutingErrorCode.INVALID_RESPONSE);
  }
  // Direct callers get the same geometry validation as the adapter:
  // present-but-truncated/malformed geometry is typed invalid here too.
  if (routeGeometry !== null && routeGeometry !== undefined) {
    if (
      typeof routeGeometry !== 'object' ||
      Array.isArray(routeGeometry) ||
      routeGeometry.encoding !== 'ENCODED_POLYLINE' ||
      decodeEncodedPolyline(routeGeometry.encodedPolyline) === null
    ) {
      throw new RoutingError(RoutingErrorCode.INVALID_RESPONSE, {
        message:
          'Route geometry is incomplete or invalid, so no route line ' +
          'can be drawn from it.',
      });
    }
  }
  const arrival = new Date(arrivalMs);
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
    // Encoded-polyline route line when the provider supplied a valid
    // one; null means no line (never an invented one), with the reason.
    routeGeometry: routeGeometry ?? null,
    routeGeometryReason:
      routeGeometry === null || routeGeometry === undefined
        ? 'provider-omitted-geometry'
        : null,
    departureTime: departureTime.toISOString(),
    estimatedArrivalTime: arrival.toISOString(),
    attribution,
  });
}
