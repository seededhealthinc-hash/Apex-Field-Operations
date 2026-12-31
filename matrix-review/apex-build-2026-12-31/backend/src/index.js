export {
  Environment,
  FEATURE_REGISTRY,
  FeatureFlagError,
  FeaturePriority,
  assertFeatureEnabled,
  featureFlagsFromEnv,
  isFeatureEnabled,
  normalizeEnvironment,
  resolveEffectiveEnvironment,
  resolveFeatureFlags,
  validateFeatureRegistry,
  validateResolvedFlags,
} from './feature-flags.js';

export { RoutingError, RoutingErrorCode } from './routing/errors.js';
export { validateRouteRequest, validateWaypoint, waypointKey } from './routing/validation.js';
export { TtlCache } from './routing/cache.js';
export {
  GoogleMapsRoutingAdapter,
  parseGoogleDuration,
} from './routing/google-maps-adapter.js';
export {
  DEFAULT_FIXTURE_ROUTE,
  FIXTURE_ATTRIBUTION,
  MockRoutingProvider,
} from './routing/mock-provider.js';
export { createEtaService } from './routing/eta-service.js';
