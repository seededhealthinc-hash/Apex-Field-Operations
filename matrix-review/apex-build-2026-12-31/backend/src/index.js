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
  ROUTING_RESPONSE_LIMITS,
  decodeEncodedPolyline,
  parseGoogleDuration,
} from './routing/google-maps-adapter.js';
export {
  DEFAULT_FIXTURE_ROUTE,
  FIXTURE_ATTRIBUTION,
  MockRoutingProvider,
} from './routing/mock-provider.js';
export { createEtaService } from './routing/eta-service.js';

// APEX-014/016 local slice: auth, secure persistence, domain service,
// HTTP wiring. Local only — nothing here activates a live service.
export { ApexError } from './auth/errors.js';
export {
  DEFAULT_SCRYPT_PARAMS,
  PASSWORD_POLICY,
  hashPassword,
  validatePassword,
  validateScryptParams,
  verifyPassword,
} from './auth/passwords.js';
export { RateLimiter } from './auth/rate-limit.js';
export {
  EncryptedFileStore,
  MemoryStore,
  STATE_SCHEMA_VERSION,
  createSecureStore,
  decryptState,
  emptyState,
  encryptState,
  parseEncryptionKey,
  validateState,
} from './persistence/secure-store.js';
export {
  ApexService,
  MAX_USERS_PER_ACCOUNT,
  Role,
  SESSION_POLICY,
  csrfTokenForSessionHash,
  normalizeEmail,
  validateAppointment,
  validateRateCard,
} from './domain/apex-service.js';
export {
  SESSION_COOKIE,
  createApexApplication,
  createApexHttpHandler,
  createApexHttpServer,
} from './server/http-app.js';

// Dispatch + integration contracts + outbox worker (local slice):
// voice/manual intake, APEX-029 hold branch, ETA/gates, Make/ServiceM8/
// Xero contracts, Levy & Loom £495+£79. Nothing here is live.
export { DispatchService, evaluateDispatchGates } from './domain/dispatch-service.js';
export {
  INTEGRATION_ACTIVATION,
  MAKE_SCENARIOS,
  TRANSCRIPTION_LIMITS,
  assertNoSecretsInPayload,
  buildCustomerSendPayload,
  buildHoldMessagePayload,
  buildLevyAndLoomCheckoutIntent,
  buildMakeQuoteLogPayload,
  buildServiceM8JobPayload,
  buildXeroDraftInvoicePayload,
  evaluateLevyAndLoomCallback,
  levyAndLoomPlan,
  normalizeDispatchIntake,
  transcriptionAvailability,
  validateXeroDraftPayload,
} from './integrations/contracts.js';
export {
  OUTBOX_KINDS,
  OutboxWorker,
  RECONCILIATION_PROOF_MAX_AGE_MS,
  RECONCILIATION_PROOF_SOURCES,
  ReconciliationAuthority,
  generateReconciliationSecret,
} from './integrations/outbox-worker.js';
