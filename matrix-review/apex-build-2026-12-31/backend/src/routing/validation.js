import { RoutingError, RoutingErrorCode } from './errors.js';

const MAX_ADDRESS_LENGTH = 500;
const MIN_ADDRESS_LENGTH = 3;
const MAX_PLACE_ID_LENGTH = 300;
// Control characters have no place in an address and are a log-injection risk.
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

function invalid(message) {
  return new RoutingError(RoutingErrorCode.INVALID_ADDRESS, { message, providerAttempted: false });
}

/**
 * Normalise an origin/destination into one of:
 *   { type: 'address', address }
 *   { type: 'coordinates', lat, lng }
 *   { type: 'place_id', placeId }
 *
 * Accepts a plain address string, { address }, { placeId },
 * { lat, lng } or { latitude, longitude }. Anything ambiguous or
 * out of range is rejected before any provider call is made.
 */
export function validateWaypoint(value, label = 'waypoint') {
  if (typeof value === 'string') {
    return validateAddress(value, label);
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw invalid(`The ${label} is required and must be an address, coordinates, or a place ID.`);
  }

  const hasAddress = value.address !== undefined;
  const hasPlaceId = value.placeId !== undefined;
  const lat = value.lat ?? value.latitude;
  const lng = value.lng ?? value.longitude;
  const hasCoordinates = lat !== undefined || lng !== undefined;

  const kinds = [hasAddress, hasPlaceId, hasCoordinates].filter(Boolean).length;
  if (kinds === 0) {
    throw invalid(`The ${label} is required and must be an address, coordinates, or a place ID.`);
  }
  if (kinds > 1) {
    throw invalid(`The ${label} is ambiguous: supply only one of address, coordinates, or place ID.`);
  }

  if (hasAddress) return validateAddress(value.address, label);

  if (hasPlaceId) {
    if (
      typeof value.placeId !== 'string' ||
      value.placeId.trim().length === 0 ||
      value.placeId.length > MAX_PLACE_ID_LENGTH ||
      CONTROL_CHARS.test(value.placeId)
    ) {
      throw invalid(`The ${label} place ID is invalid.`);
    }
    return Object.freeze({ type: 'place_id', placeId: value.placeId.trim() });
  }

  if (
    typeof lat !== 'number' ||
    typeof lng !== 'number' ||
    !Number.isFinite(lat) ||
    !Number.isFinite(lng) ||
    lat < -90 ||
    lat > 90 ||
    lng < -180 ||
    lng > 180
  ) {
    throw invalid(`The ${label} coordinates are invalid.`);
  }
  return Object.freeze({ type: 'coordinates', lat, lng });
}

function validateAddress(address, label) {
  if (typeof address !== 'string') {
    throw invalid(`The ${label} address must be text.`);
  }
  if (CONTROL_CHARS.test(address)) {
    throw invalid(`The ${label} address contains invalid characters.`);
  }
  const trimmed = address.trim().replace(/\s+/g, ' ');
  if (trimmed.length < MIN_ADDRESS_LENGTH || trimmed.length > MAX_ADDRESS_LENGTH) {
    throw invalid(`The ${label} address is invalid.`);
  }
  return Object.freeze({ type: 'address', address: trimmed });
}

/**
 * Validate a full route request. Returns normalised waypoints and a
 * departure Date (defaults to `now`). A departure in the past is rejected:
 * traffic-aware routing needs a present/future departure.
 */
export function validateRouteRequest(request, { now = () => new Date() } = {}) {
  if (request === null || typeof request !== 'object' || Array.isArray(request)) {
    throw new RoutingError(RoutingErrorCode.INVALID_REQUEST, {
      message: 'A route request with an origin and destination is required.',
      providerAttempted: false,
    });
  }
  const origin = validateWaypoint(request.origin, 'origin');
  const destination = validateWaypoint(request.destination, 'destination');

  if (waypointKey(origin) === waypointKey(destination)) {
    throw new RoutingError(RoutingErrorCode.INVALID_REQUEST, {
      message: 'The origin and destination must be different.',
      providerAttempted: false,
    });
  }

  const current = now();
  let departureTime = current;
  if (request.departureTime !== undefined && request.departureTime !== null) {
    departureTime =
      request.departureTime instanceof Date
        ? request.departureTime
        : new Date(request.departureTime);
    if (Number.isNaN(departureTime.getTime())) {
      throw new RoutingError(RoutingErrorCode.INVALID_REQUEST, {
        message: 'The departure time is invalid.',
        providerAttempted: false,
      });
    }
    // Small grace window for clock skew / "leave now" requests.
    if (departureTime.getTime() < current.getTime() - 60_000) {
      throw new RoutingError(RoutingErrorCode.INVALID_REQUEST, {
        message: 'The departure time must not be in the past.',
        providerAttempted: false,
      });
    }
    if (departureTime.getTime() < current.getTime()) departureTime = current;
  }

  return Object.freeze({ origin, destination, departureTime });
}

/** Stable string key for a normalised waypoint (cache keys, equality). */
export function waypointKey(waypoint) {
  switch (waypoint.type) {
    case 'address':
      return `address:${waypoint.address.toLowerCase()}`;
    case 'coordinates':
      return `coords:${waypoint.lat.toFixed(6)},${waypoint.lng.toFixed(6)}`;
    case 'place_id':
      return `place:${waypoint.placeId}`;
    default:
      throw invalid('Unknown waypoint type.');
  }
}
