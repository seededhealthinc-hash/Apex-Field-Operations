/**
 * Typed routing failures. Messages are deliberately generic: upstream response
 * bodies and request URLs are never copied into an error, so an API key can
 * never leak through an error message or a log line built from one.
 */
export const RoutingErrorCode = Object.freeze({
  NO_API_KEY: 'NO_API_KEY',
  AUTH_FAILED: 'AUTH_FAILED',
  QUOTA_EXCEEDED: 'QUOTA_EXCEEDED',
  NO_ROUTE: 'NO_ROUTE',
  INVALID_ADDRESS: 'INVALID_ADDRESS',
  INVALID_REQUEST: 'INVALID_REQUEST',
  INVALID_RESPONSE: 'INVALID_RESPONSE',
  TIMEOUT: 'TIMEOUT',
  NETWORK_ERROR: 'NETWORK_ERROR',
  UPSTREAM_ERROR: 'UPSTREAM_ERROR',
  FEATURE_DISABLED: 'FEATURE_DISABLED',
});

const DEFAULT_MESSAGES = Object.freeze({
  NO_API_KEY:
    'GOOGLE_MAPS_API_KEY is not set on the server. Routing is unavailable until a key is provisioned.',
  AUTH_FAILED: 'The routing provider rejected the server credentials.',
  QUOTA_EXCEEDED: 'The routing provider quota has been exceeded.',
  NO_ROUTE: 'No route was found between the origin and destination.',
  INVALID_ADDRESS: 'The origin or destination address could not be resolved.',
  INVALID_REQUEST: 'The routing request was invalid.',
  INVALID_RESPONSE: 'The routing provider returned an unreadable response.',
  TIMEOUT: 'The routing provider did not respond in time.',
  NETWORK_ERROR: 'The routing provider could not be reached.',
  UPSTREAM_ERROR: 'The routing provider returned an error.',
  FEATURE_DISABLED: 'This feature is not enabled on the server.',
});

export class RoutingError extends Error {
  /**
   * @param {string} code One of RoutingErrorCode.
   * @param {{ message?: string, retryable?: boolean, status?: number }} [options]
   */
  constructor(code, options = {}) {
    super(options.message ?? DEFAULT_MESSAGES[code] ?? 'Routing failed.');
    this.name = 'RoutingError';
    this.code = code;
    this.retryable = options.retryable ?? false;
    // Round 5 (APEX-025/027): did this failure involve an actual
    // external provider attempt? Validation / no-key refusals are
    // false; provider responses/failures are true. Undefined means
    // "not classified at the throw site" — the ETA facade classifies
    // provider-thrown errors. Honest mapsCall accounting reads this.
    this.providerAttempted =
      typeof options.providerAttempted === 'boolean' ? options.providerAttempted : undefined;
    if (options.status !== undefined) this.status = options.status;
  }
}
