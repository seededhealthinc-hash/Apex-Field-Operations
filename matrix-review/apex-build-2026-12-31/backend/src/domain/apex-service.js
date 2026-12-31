/**
 * Apex domain service: auth + ownership + persisted decisions (APEX-014/016).
 *
 * Every read/write is scoped by the authenticated principal's accountId.
 * A record belonging to another account is indistinguishable from a
 * missing record (404), so ids cannot be probed across tradespeople.
 * Client-supplied accountId/status/totals/webhook URLs are rejected, not
 * trusted. Secrets (Make webhooks, Maps/Groq keys) never enter this
 * layer's inputs or outputs; customer sends are enqueued to a persisted
 * outbox in the same transaction as the decision that caused them, and
 * nothing here performs a live send.
 *
 * APEX-016 policy, enforced in core/decisions.js and again here: only
 * an applied Approve produces/enqueues a customer send;
 * needs-a-change and reject send the customer nothing.
 */
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import {
  applyDecision,
  createDecisionState,
  createHold,
  createQuote,
  parseStrictIsoInstant,
  reviseQuote,
  sameSlotInstant,
  slotsOverlap,
  transitionHold,
  validateSettings,
} from '../../../core/src/index.js';
import { ApexError } from '../auth/errors.js';
import {
  hashPassword,
  validatePassword,
  validateScryptParams,
  verifyPassword,
} from '../auth/passwords.js';
import { RateLimiter } from '../auth/rate-limit.js';
import { Environment, resolveEffectiveEnvironment } from '../feature-flags.js';
import { evaluateDispatchGates } from './booking-gates.js';

export const Role = Object.freeze({ OWNER: 'owner', OPERATIVE: 'operative' });
export const MAX_USERS_PER_ACCOUNT = 5; // Apex serves 1-5 operatives.

// Round 4 (APEX-014): internal composition registry mapping a real
// ApexService to the exact store it was built on, so HTTP/dispatch
// composition can verify service+store+dispatch+provider belong to
// one verified environment. Not exported from the package index.
const apexServiceStores = new WeakMap();
export function apexServiceStore(service) {
  if (service === null || (typeof service !== 'object' && typeof service !== 'function')) return null;
  return apexServiceStores.get(service) ?? null;
}
export const SESSION_POLICY = Object.freeze({
  absoluteMs: 14 * 24 * 60 * 60 * 1000,
  idleMs: 48 * 60 * 60 * 1000,
  maxSessionsPerUser: 5,
  lastSeenWriteThrottleMs: 5 * 60 * 1000,
});
const INVITE_TTL_MS = 72 * 60 * 60 * 1000;

const EMAIL_RE = /^[^\s@]{1,64}@[^\s@]{1,190}\.[^\s@]{2,}$/;
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{7,127}$/;

function fail(code, message, status = 400, issues) {
  throw new ApexError(code, message, { status, issues });
}

function requireObject(value, label) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    fail('INVALID_INPUT', `${label} must be an object.`, 422);
  }
  return value;
}

function rejectForbiddenFields(input, fields, label) {
  for (const field of fields) {
    if (Object.hasOwn(input, field)) {
      fail(
        'FORBIDDEN_FIELD',
        `${label} must not include "${field}"; the server sets it. Remove it and try again.`,
        422,
      );
    }
  }
}

function cleanString(value, { label, max = 200, required = false } = {}) {
  if (value === undefined || value === null) {
    if (required) fail('INVALID_INPUT', `${label} is required.`, 422);
    return null;
  }
  if (typeof value !== 'string') fail('INVALID_INPUT', `${label} must be text.`, 422);
  const trimmed = value.trim();
  if (required && trimmed === '') fail('INVALID_INPUT', `${label} is required.`, 422);
  if (trimmed.length > max) {
    fail('INVALID_INPUT', `${label} must be at most ${max} characters.`, 422);
  }
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(trimmed)) {
    fail('INVALID_INPUT', `${label} contains unsupported characters.`, 422);
  }
  return trimmed === '' ? null : trimmed;
}

export function normalizeEmail(email) {
  const value = cleanString(email, { label: 'Email', max: 254, required: true });
  const normalized = value.toLowerCase();
  if (!EMAIL_RE.test(normalized)) {
    fail('EMAIL_INVALID', 'Enter a valid email address.', 422);
  }
  return normalized;
}

function sha256Hex(value) {
  return createHash('sha256').update(value).digest('hex');
}

function newToken(prefix) {
  return `${prefix}${randomBytes(32).toString('base64url')}`;
}

/** CSRF token derived from the stored session-token hash (domain-separated). */
export function csrfTokenForSessionHash(sessionTokenHash) {
  return createHash('sha256')
    .update('apex-csrf-v1:')
    .update(Buffer.from(sessionTokenHash, 'hex'))
    .digest('base64url');
}

function constantTimeEqual(a, b) {
  const left = Buffer.from(String(a));
  const right = Buffer.from(String(b));
  return left.length === right.length && timingSafeEqual(left, right);
}

function audit(state, { accountId, actorUserId = null, action, entityId = null, outcome, at }) {
  state.audit.push({
    id: `aud_${randomUUID()}`,
    accountId,
    actorUserId,
    action,
    entityId,
    outcome,
    at,
  });
}

function publicUser(user) {
  return {
    id: user.id,
    accountId: user.accountId,
    email: user.email,
    displayName: user.displayName,
    role: user.role,
    status: user.status,
    createdAt: user.createdAt,
  };
}

function publicAccount(account) {
  return {
    id: account.id,
    businessName: account.businessName,
    status: account.status,
    createdAt: account.createdAt,
  };
}


// ---- Appointment validation (APEX-029, round 2) ----
//
// Strict, no silent rollover: an appointment is valid only as
//   - a strict ISO instant with Z or an explicit ±HH:MM offset, or
//   - a strict local date-time plus a valid IANA time zone (separate
//     field or a trailing [Zone] suffix),
// naming a real calendar date/time (30 Feb, 31 Apr, 24:00, leap
// seconds and DST-gap wall times are rejected, never rolled over),
// and strictly in the future relative to the injectable `now`.
// Anything else is not valid, carries an actionable reason, leaves the
// quote in Pending Review, and blocks Calendar/Maps effects.

const LOCAL_DATE_TIME = /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?$/;

function isValidIanaTimeZone(zone) {
  if (typeof zone !== 'string' || zone === '') return false;
  if (zone === 'UTC' || /^Etc\/GMT([+-]\d{1,2})?$/.test(zone)) return true;
  try {
    return Intl.supportedValuesOf('timeZone').includes(zone);
  } catch {
    return false;
  }
}

function zoneParts(instantMs, timeZone) {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(new Date(instantMs));
  const get = (type) => Number(parts.find((part) => part.type === type)?.value);
  return {
    year: get('year'),
    month: get('month'),
    day: get('day'),
    hour: get('hour') % 24,
    minute: get('minute'),
    second: get('second'),
  };
}

function wallTimeToInstants(wall, timeZone) {
  // Every instant whose wall time in `timeZone` equals `wall`:
  // 0 = DST gap (does not exist), 2 = fall-back ambiguity.
  const wallAsUtcMs = Date.UTC(
    wall.year, wall.month - 1, wall.day, wall.hour, wall.minute, wall.second,
  );
  const candidates = new Set();
  for (const guessOffsetMs of [-14 * 3600_000, 0, 14 * 3600_000]) {
    let candidate = wallAsUtcMs + guessOffsetMs;
    for (let i = 0; i < 3; i += 1) {
      const parts = zoneParts(candidate, timeZone);
      const partsAsUtcMs = Date.UTC(
        parts.year, parts.month - 1, parts.day,
        parts.hour, parts.minute, parts.second,
      );
      const next = candidate + (wallAsUtcMs - partsAsUtcMs);
      if (next === candidate) break;
      candidate = next;
    }
    const parts = zoneParts(candidate, timeZone);
    if (
      parts.year === wall.year && parts.month === wall.month &&
      parts.day === wall.day && parts.hour === wall.hour &&
      parts.minute === wall.minute && parts.second === wall.second
    ) {
      candidates.add(candidate);
    }
  }
  return [...candidates].sort((a, b) => a - b);
}

export function validateAppointment(appointmentAt, { now = new Date(), timeZone = null } = {}) {
  const nowMs =
    now instanceof Date ? now.getTime()
    : typeof now === 'number' ? now
    : Date.parse(now);
  if (!Number.isFinite(nowMs)) throw new TypeError('validateAppointment requires a valid now.');
  const issue = (code, message) => ({
    valid: false,
    startsAt: null,
    timeZone: typeof timeZone === 'string' ? timeZone : null,
    issues: [{ code, message }],
  });

  if (appointmentAt === null || appointmentAt === undefined ||
      (typeof appointmentAt === 'string' && appointmentAt.trim() === '')) {
    return issue(
      'APPOINTMENT_MISSING',
      'Add an appointment date and time with a timezone before this can be booked.',
    );
  }
  if (typeof appointmentAt !== 'string') {
    return issue('APPOINTMENT_INVALID', 'Appointment time must be text in ISO format with a timezone.');
  }
  let value = appointmentAt.trim();
  let zone = timeZone ?? null;
  const bracket = /^(.*)\[([^\[\]]+)\]$/.exec(value);
  if (bracket) {
    value = bracket[1];
    if (zone !== null && zone !== bracket[2]) {
      return issue(
        'APPOINTMENT_TIMEZONE_MISMATCH',
        'The appointment timezone is stated two different ways; keep one and check it.',
      );
    }
    zone = bracket[2];
  }
  if (zone !== null && !isValidIanaTimeZone(zone)) {
    return issue(
      'APPOINTMENT_TIMEZONE_INVALID',
      `"${String(zone)}" is not a valid timezone. Use an IANA name such as Europe/London, or an explicit offset such as +01:00.`,
    );
  }

  let startsAtMs = parseStrictIsoInstant(value);
  if (startsAtMs !== null) {
    if (zone !== null) {
      // Offset and zone must agree on the wall time.
      const local = LOCAL_DATE_TIME.exec(value.slice(0, 19));
      const parts = zoneParts(startsAtMs, zone);
      const [y, mo, d] = value.slice(0, 10).split('-').map(Number);
      if (
        !local || parts.year !== y || parts.month !== mo || parts.day !== d ||
        parts.hour !== Number(local[2]) || parts.minute !== Number(local[3]) ||
        parts.second !== Number(local[4] ?? 0)
      ) {
        return issue(
          'APPOINTMENT_TIMEZONE_MISMATCH',
          'The appointment offset does not match its timezone; check the date, time and timezone.',
        );
      }
    }
  } else {
    const local = LOCAL_DATE_TIME.exec(value);
    if (!local) {
      const datePart = /^(\d{4}-\d{2}-\d{2})T/.exec(value);
      if (datePart && parseStrictIsoInstant(`${datePart[1]}T00:00:00Z`) === null) {
        return issue(
          'APPOINTMENT_INVALID_DATE',
          'That appointment date does not exist; check the day and month.',
        );
      }
      return issue(
        'APPOINTMENT_INVALID',
        'Appointment must be a real date and time with a timezone, e.g. 2027-01-06T09:00:00Z, 2027-01-06T09:00:00+00:00, or 2027-01-06T09:00:00 with timezone Europe/London.',
      );
    }
    // Calendar reality check (no Feb-30 rollover) via the strict parser.
    if (
      parseStrictIsoInstant(
        `${local[1]}T${local[2]}:${local[3]}:${local[4] ?? '00'}Z`,
      ) === null
    ) {
      return issue(
        'APPOINTMENT_INVALID_DATE',
        'That appointment date does not exist; check the day, month and time.',
      );
    }
    if (zone === null) {
      return issue(
        'APPOINTMENT_TIMEZONE_MISSING',
        'Add a timezone to the appointment (for example Europe/London) or use an offset such as +00:00.',
      );
    }
    const [year, month, day] = local[1].split('-').map(Number);
    const wall = {
      year, month, day,
      hour: Number(local[2]), minute: Number(local[3]),
      second: Number(local[4] ?? 0),
    };
    const instants = wallTimeToInstants(wall, zone);
    if (instants.length === 0) {
      return issue(
        'APPOINTMENT_INVALID_DATE',
        'That appointment time does not exist in its timezone (clock change); choose a different time.',
      );
    }
    if (instants.length > 1) {
      return issue(
        'APPOINTMENT_AMBIGUOUS',
        'That appointment time happens twice in its timezone (clock change); use an explicit offset such as +00:00 or +01:00 to say which one.',
      );
    }
    [startsAtMs] = instants;
    if (local[5] !== undefined) {
      startsAtMs += Number((local[5] + '000').slice(0, 3));
    }
  }

  if (startsAtMs <= nowMs) {
    return {
      valid: false,
      startsAt: new Date(startsAtMs).toISOString(),
      timeZone: zone,
      issues: [{
        code: 'APPOINTMENT_IN_PAST',
        message: 'That appointment is in the past; choose a future date and time.',
      }],
    };
  }
  return {
    valid: true,
    startsAt: new Date(startsAtMs).toISOString(),
    timeZone: zone,
    issues: [],
  };
}

export class ApexService {
  #store;
  #now;
  #scryptParams;
  #loginLimiter;
  #dummyHashPromise = null;
  #environment;
  #configuration;

  constructor(options = {}) {
    // Round 2 (APEX-014): unsafe/unknown auth configuration fails
    // closed at construction. Unknown overrides (sessionSecret,
    // disableCsrf, cookieSecure, …) are refused, never ignored; weak
    // scrypt parameters throw immediately in every environment; and
    // when production is named (option or NODE_ENV) the store must be
    // encrypted-persistent, scrypt must meet the production floor and
    // the login limiter must stay strict.
    if (options === null || typeof options !== 'object' || Array.isArray(options)) {
      throw new ApexError('UNSAFE_CONFIGURATION', 'ApexService options must be an object.', {
        status: 500,
      });
    }
    for (const key of Object.keys(options)) {
      if (!['store', 'now', 'scryptParams', 'loginRateLimit', 'environment'].includes(key)) {
        throw new ApexError(
          'UNSAFE_CONFIGURATION',
          `Unknown ApexService option "${key}"; refusing to ignore configuration.`,
          { status: 500 },
        );
      }
    }
    const {
      store,
      now = () => new Date(),
      scryptParams = undefined,
      loginRateLimit = undefined,
      environment = undefined,
    } = options;
    if (!store || typeof store.transact !== 'function' || typeof store.read !== 'function') {
      throw new TypeError('ApexService requires a secure store (read/transact).');
    }
    if (typeof now !== 'function') {
      throw new ApexError('UNSAFE_CONFIGURATION', 'now must be a function.', { status: 500 });
    }
    const environmentNamed =
      environment !== undefined || process.env.NODE_ENV !== undefined;
    this.#environment = environmentNamed
      ? resolveEffectiveEnvironment({ environment })
      : null;
    const production = this.#environment === Environment.PRODUCTION;
    // Validates bounds + unknown keys now, not at first login.
    const effectiveScrypt = validateScryptParams(scryptParams ?? {});
    if (production && effectiveScrypt.N < 32768) {
      throw new ApexError(
        'UNSAFE_CONFIGURATION',
        'Production password hashing requires scrypt N of at least 32768.',
        { status: 500 },
      );
    }
    if (production && store.persistentEncrypted !== true) {
      throw new ApexError(
        'SECURE_STORE_REQUIRED_IN_PRODUCTION',
        'Production requires encrypted persistent storage; in-memory state is refused.',
        { status: 500 },
      );
    }
    if (
      loginRateLimit !== undefined &&
      (loginRateLimit === null ||
        typeof loginRateLimit !== 'object' ||
        Array.isArray(loginRateLimit))
    ) {
      throw new ApexError('UNSAFE_CONFIGURATION', 'loginRateLimit must be an object.', {
        status: 500,
      });
    }
    for (const key of Object.keys(loginRateLimit ?? {})) {
      if (!['maxAttempts', 'windowMs', 'maxEntries'].includes(key)) {
        throw new ApexError(
          'UNSAFE_CONFIGURATION',
          `Unknown loginRateLimit option "${key}"; refusing to ignore configuration.`,
          { status: 500 },
        );
      }
    }
    const maxAttempts = loginRateLimit?.maxAttempts ?? 5;
    const windowMs = loginRateLimit?.windowMs ?? 15 * 60 * 1000;
    if (!Number.isInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 20) {
      throw new ApexError(
        'UNSAFE_CONFIGURATION',
        'Login rate limit maxAttempts must be between 1 and 20; it cannot be effectively disabled.',
        { status: 500 },
      );
    }
    if (production && (maxAttempts > 10 || windowMs < 60 * 1000)) {
      throw new ApexError(
        'UNSAFE_CONFIGURATION',
        'Production login rate limiting requires at most 10 attempts per window of at least 60 seconds.',
        { status: 500 },
      );
    }
    if (
      production &&
      loginRateLimit?.maxEntries !== undefined &&
      (!Number.isInteger(loginRateLimit.maxEntries) || loginRateLimit.maxEntries < 1000)
    ) {
      throw new ApexError(
        'UNSAFE_CONFIGURATION',
        'Production login rate limiter must retain at least 1000 entries.',
        { status: 500 },
      );
    }
    this.#store = store;
    apexServiceStores.set(this, store);
    // Round 3 (APEX-014): non-secret configuration summary so the HTTP
    // composition can verify a production handler is not paired with a
    // non-production service. No keys/tokens are exposed.
    this.#configuration = Object.freeze({
      environment: this.#environment,
      storePersistentEncrypted: store.persistentEncrypted === true,
      scryptN: effectiveScrypt.N,
      loginRateLimit: Object.freeze({ maxAttempts, windowMs }),
    });
    this.#now = now;
    this.#scryptParams = scryptParams;
    this.#loginLimiter = new RateLimiter({
      maxAttempts: 5,
      windowMs: 15 * 60 * 1000,
      ...(loginRateLimit ?? {}),
      now: () => this.#now().getTime(),
    });
  }

  get environment() {
    return this.#environment;
  }

  /** Non-secret config summary for composition checks (APEX-014). */
  get configuration() {
    return this.#configuration;
  }

  #nowIso() {
    return this.#now().toISOString();
  }

  async #dummyHash() {
    if (!this.#dummyHashPromise) {
      // A real hash of a random password, so unknown-email logins do the
      // same scrypt work as wrong-password logins.
      this.#dummyHashPromise = hashPassword(randomBytes(24).toString('base64url'), {
        params: this.#scryptParams,
      });
    }
    return this.#dummyHashPromise;
  }

  #createSession(state, user, at) {
    const token = newToken('apex_sess_');
    const tokenHash = sha256Hex(token);
    const nowMs = Date.parse(at);
    const session = {
      id: `ses_${randomUUID()}`,
      userId: user.id,
      accountId: user.accountId,
      tokenHash,
      createdAt: at,
      lastSeenAt: at,
      idleExpiresAt: new Date(nowMs + SESSION_POLICY.idleMs).toISOString(),
      absoluteExpiresAt: new Date(nowMs + SESSION_POLICY.absoluteMs).toISOString(),
      revokedAt: null,
      credentialVersion: user.credentialVersion,
    };
    state.sessions[tokenHash] = session;
    // Cap concurrent sessions per user; revoke the oldest beyond the cap.
    const mine = Object.values(state.sessions)
      .filter((s) => s.userId === user.id && !s.revokedAt)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    while (mine.length > SESSION_POLICY.maxSessionsPerUser) {
      const oldest = mine.shift();
      if (oldest.id !== session.id) oldest.revokedAt = at;
    }
    return {
      token,
      csrfToken: csrfTokenForSessionHash(tokenHash),
      expiresAt: session.absoluteExpiresAt,
      sessionId: session.id,
    };
  }

  /**
   * Provision a new tradesperson account + owner. This is the service
   * primitive behind paid onboarding/invite acceptance; the HTTP layer
   * keeps public registration closed unless explicitly enabled locally.
   */
  async provisionAccount(input = {}) {
    requireObject(input, 'Registration');
    rejectForbiddenFields(input, ['accountId', 'role', 'status', 'webhookUrl'], 'Registration');
    const businessName = cleanString(input.businessName, {
      label: 'Business name',
      max: 120,
      required: true,
    });
    const displayName = cleanString(input.displayName, {
      label: 'Your name',
      max: 120,
      required: true,
    });
    const email = normalizeEmail(input.email);
    validatePassword(input.password, { email });
    const passwordHash = await hashPassword(input.password, {
      params: this.#scryptParams,
      email,
    });
    const at = this.#nowIso();
    return this.#store.transact((state) => {
      if (state.userIdByEmail[email]) {
        fail('EMAIL_UNAVAILABLE', 'That email cannot be registered. Try signing in instead.', 409);
      }
      const account = {
        id: `acct_${randomUUID()}`,
        businessName,
        status: 'active',
        createdAt: at,
      };
      const user = {
        id: `usr_${randomUUID()}`,
        accountId: account.id,
        email,
        displayName,
        role: Role.OWNER,
        status: 'active',
        passwordHash,
        credentialVersion: 1,
        createdAt: at,
      };
      state.accounts[account.id] = account;
      state.users[user.id] = user;
      state.userIdByEmail[email] = user.id;
      const session = this.#createSession(state, user, at);
      audit(state, {
        accountId: account.id,
        actorUserId: user.id,
        action: 'account.provisioned',
        entityId: account.id,
        outcome: 'applied',
        at,
      });
      return { account: publicAccount(account), user: publicUser(user), session };
    });
  }

  async login({ email, password, ip = 'unknown' } = {}) {
    let normalized;
    try {
      normalized = normalizeEmail(email);
    } catch {
      // Same outward error as a wrong password: no account probing.
      fail('INVALID_CREDENTIALS', 'Email or password is incorrect.', 401);
    }
    if (typeof password !== 'string' || password.length > 128) {
      fail('INVALID_CREDENTIALS', 'Email or password is incorrect.', 401);
    }
    const limitKey = `login:${normalized}:${String(ip).slice(0, 64)}`;
    this.#loginLimiter.assertAllowed(limitKey);
    const user = this.#store.read((state) => {
      const id = state.userIdByEmail[normalized];
      return id ? state.users[id] : null;
    });
    const hashToCheck = user?.passwordHash ?? (await this.#dummyHash());
    const passwordOk = await verifyPassword(password, hashToCheck);
    if (!user || !passwordOk || user.status !== 'active') {
      this.#loginLimiter.recordFailure(limitKey);
      fail('INVALID_CREDENTIALS', 'Email or password is incorrect.', 401);
    }
    const at = this.#nowIso();
    const result = await this.#store.transact((state) => {
      const current = state.users[user.id];
      const account = state.accounts[user.accountId];
      // Re-check inside the transaction: a password change, suspension
      // or deactivation between verify and commit must not mint a session.
      if (
        !current ||
        current.status !== 'active' ||
        current.credentialVersion !== user.credentialVersion ||
        !account ||
        account.status !== 'active'
      ) {
        fail('INVALID_CREDENTIALS', 'Email or password is incorrect.', 401);
      }
      const session = this.#createSession(state, current, at);
      audit(state, {
        accountId: account.id,
        actorUserId: current.id,
        action: 'auth.login',
        entityId: session.sessionId,
        outcome: 'applied',
        at,
      });
      return { account: publicAccount(account), user: publicUser(current), session };
    });
    this.#loginLimiter.recordSuccess(limitKey);
    return result;
  }

  /**
   * Resolve a session token to a principal. Returns null for unknown,
   * expired, revoked, deactivated or suspended credentials alike.
   */
  async authenticate(token) {
    if (typeof token !== 'string' || !token.startsWith('apex_sess_') || token.length > 200) {
      return null;
    }
    const tokenHash = sha256Hex(token);
    const nowMs = this.#now().getTime();
    const snapshot = this.#store.read((state) => {
      const session = state.sessions[tokenHash];
      if (!session) return null;
      const user = state.users[session.userId];
      const account = state.accounts[session.accountId];
      return { session, user, account };
    });
    if (!snapshot) return null;
    const { session, user, account } = snapshot;
    if (
      session.revokedAt ||
      Date.parse(session.absoluteExpiresAt) <= nowMs ||
      Date.parse(session.idleExpiresAt) <= nowMs ||
      !user ||
      user.status !== 'active' ||
      user.credentialVersion !== session.credentialVersion ||
      !account ||
      account.status !== 'active'
    ) {
      return null;
    }
    // Slide the idle window, throttled so reads do not rewrite the store.
    if (nowMs - Date.parse(session.lastSeenAt) >= SESSION_POLICY.lastSeenWriteThrottleMs) {
      const at = this.#nowIso();
      await this.#store.transact((state) => {
        const current = state.sessions[tokenHash];
        if (current && !current.revokedAt) {
          current.lastSeenAt = at;
          current.idleExpiresAt = new Date(
            Math.min(nowMs + SESSION_POLICY.idleMs, Date.parse(current.absoluteExpiresAt)),
          ).toISOString();
        }
      });
    }
    return Object.freeze({
      userId: user.id,
      accountId: account.id,
      role: user.role,
      email: user.email,
      displayName: user.displayName,
      businessName: account.businessName,
      sessionId: session.id,
      csrfToken: csrfTokenForSessionHash(tokenHash),
      sessionExpiresAt: session.absoluteExpiresAt,
    });
  }

  async requirePrincipal(token) {
    const principal = await this.authenticate(token);
    if (!principal) fail('UNAUTHENTICATED', 'Sign in to continue.', 401);
    return principal;
  }

  verifyCsrf(principal, supplied) {
    return (
      typeof supplied === 'string' &&
      supplied.length > 0 &&
      constantTimeEqual(supplied, principal.csrfToken)
    );
  }

  async logout(token) {
    if (typeof token !== 'string') return { revoked: false };
    const tokenHash = sha256Hex(token);
    const at = this.#nowIso();
    return this.#store.transact((state) => {
      const session = state.sessions[tokenHash];
      if (!session || session.revokedAt) return { revoked: false };
      session.revokedAt = at;
      audit(state, {
        accountId: session.accountId,
        actorUserId: session.userId,
        action: 'auth.logout',
        entityId: session.id,
        outcome: 'applied',
        at,
      });
      return { revoked: true };
    });
  }

  async revokeAllSessions(principal) {
    const at = this.#nowIso();
    return this.#store.transact((state) => {
      let revoked = 0;
      for (const session of Object.values(state.sessions)) {
        if (session.userId === principal.userId && !session.revokedAt) {
          session.revokedAt = at;
          revoked += 1;
        }
      }
      audit(state, {
        accountId: principal.accountId,
        actorUserId: principal.userId,
        action: 'auth.sessions_revoked',
        outcome: 'applied',
        at,
      });
      return { revoked };
    });
  }

  async changePassword(principal, { currentPassword, newPassword } = {}) {
    const user = this.#store.read((state) => state.users[principal.userId] ?? null);
    if (!user) fail('UNAUTHENTICATED', 'Sign in to continue.', 401);
    const ok =
      typeof currentPassword === 'string' &&
      (await verifyPassword(currentPassword, user.passwordHash));
    if (!ok) fail('INVALID_CREDENTIALS', 'Current password is incorrect.', 401);
    validatePassword(newPassword, { email: user.email });
    if (newPassword === currentPassword) {
      fail('PASSWORD_UNCHANGED', 'Choose a different password from your current one.', 422);
    }
    const passwordHash = await hashPassword(newPassword, {
      params: this.#scryptParams,
      email: user.email,
    });
    const at = this.#nowIso();
    return this.#store.transact((state) => {
      const current = state.users[principal.userId];
      if (!current || current.credentialVersion !== user.credentialVersion) {
        fail('INVALID_CREDENTIALS', 'Current password is incorrect.', 401);
      }
      current.passwordHash = passwordHash;
      current.credentialVersion += 1;
      // Every existing session dies; a fresh one is issued for this device.
      for (const session of Object.values(state.sessions)) {
        if (session.userId === current.id && !session.revokedAt) session.revokedAt = at;
      }
      const session = this.#createSession(state, current, at);
      audit(state, {
        accountId: current.accountId,
        actorUserId: current.id,
        action: 'auth.password_changed',
        outcome: 'applied',
        at,
      });
      return { session };
    });
  }

  #requireOwner(principal) {
    if (principal.role !== Role.OWNER) {
      fail('FORBIDDEN', 'Only the account owner can do that.', 403);
    }
  }

  /** Owner invites an operative (1-5 users per account). Token shown once. */
  async createInvite(principal, input = {}) {
    this.#requireOwner(principal);
    requireObject(input, 'Invite');
    rejectForbiddenFields(input, ['accountId', 'role', 'status'], 'Invite');
    const email = normalizeEmail(input.email);
    const displayName = cleanString(input.displayName, {
      label: 'Name',
      max: 120,
      required: true,
    });
    const at = this.#nowIso();
    const token = newToken('apex_invite_');
    const tokenHash = sha256Hex(token);
    return this.#store.transact((state) => {
      if (state.userIdByEmail[email]) {
        fail('EMAIL_UNAVAILABLE', 'That email already has an Apex sign-in.', 409);
      }
      const activeUsers = Object.values(state.users).filter(
        (u) => u.accountId === principal.accountId && u.status === 'active',
      ).length;
      const pendingInvites = Object.values(state.invites).filter(
        (i) =>
          i.accountId === principal.accountId &&
          !i.acceptedAt &&
          !i.revokedAt &&
          Date.parse(i.expiresAt) > Date.parse(at),
      ).length;
      if (activeUsers + pendingInvites >= MAX_USERS_PER_ACCOUNT) {
        fail(
          'USER_LIMIT_REACHED',
          `Apex accounts cover up to ${MAX_USERS_PER_ACCOUNT} people. Remove someone before inviting another.`,
          409,
        );
      }
      const invite = {
        id: `inv_${randomUUID()}`,
        accountId: principal.accountId,
        email,
        displayName,
        role: Role.OPERATIVE,
        tokenHash,
        createdBy: principal.userId,
        createdAt: at,
        expiresAt: new Date(Date.parse(at) + INVITE_TTL_MS).toISOString(),
        acceptedAt: null,
        revokedAt: null,
      };
      state.invites[invite.id] = invite;
      audit(state, {
        accountId: principal.accountId,
        actorUserId: principal.userId,
        action: 'invite.created',
        entityId: invite.id,
        outcome: 'applied',
        at,
      });
      // The raw token leaves the server exactly once, to the owner.
      return {
        invite: { id: invite.id, email, displayName, expiresAt: invite.expiresAt },
        inviteToken: token,
      };
    });
  }

  async acceptInvite({ inviteToken, password } = {}) {
    if (typeof inviteToken !== 'string' || !inviteToken.startsWith('apex_invite_')) {
      fail('INVITE_INVALID', 'This invite link is not valid. Ask the account owner for a new one.', 400);
    }
    const tokenHash = sha256Hex(inviteToken);
    const invite = this.#store.read(
      (state) => Object.values(state.invites).find((i) => i.tokenHash === tokenHash) ?? null,
    );
    const nowMs = this.#now().getTime();
    if (!invite || invite.acceptedAt || invite.revokedAt || Date.parse(invite.expiresAt) <= nowMs) {
      fail('INVITE_INVALID', 'This invite link is not valid. Ask the account owner for a new one.', 400);
    }
    validatePassword(password, { email: invite.email });
    const passwordHash = await hashPassword(password, {
      params: this.#scryptParams,
      email: invite.email,
    });
    const at = this.#nowIso();
    return this.#store.transact((state) => {
      const current = state.invites[invite.id];
      const account = state.accounts[invite.accountId];
      if (
        !current ||
        current.acceptedAt ||
        current.revokedAt ||
        Date.parse(current.expiresAt) <= Date.parse(at) ||
        !account ||
        account.status !== 'active' ||
        state.userIdByEmail[current.email]
      ) {
        fail('INVITE_INVALID', 'This invite link is not valid. Ask the account owner for a new one.', 400);
      }
      const activeUsers = Object.values(state.users).filter(
        (u) => u.accountId === account.id && u.status === 'active',
      ).length;
      if (activeUsers >= MAX_USERS_PER_ACCOUNT) {
        fail('USER_LIMIT_REACHED', `This account already has ${MAX_USERS_PER_ACCOUNT} people.`, 409);
      }
      const user = {
        id: `usr_${randomUUID()}`,
        accountId: account.id,
        email: current.email,
        displayName: current.displayName,
        role: Role.OPERATIVE,
        status: 'active',
        passwordHash,
        credentialVersion: 1,
        createdAt: at,
      };
      current.acceptedAt = at;
      state.users[user.id] = user;
      state.userIdByEmail[user.email] = user.id;
      const session = this.#createSession(state, user, at);
      audit(state, {
        accountId: account.id,
        actorUserId: user.id,
        action: 'invite.accepted',
        entityId: current.id,
        outcome: 'applied',
        at,
      });
      return { account: publicAccount(account), user: publicUser(user), session };
    });
  }

  /** Internal/admin operation (not exposed over HTTP in this slice). */
  async setAccountStatus(accountId, status) {
    if (!['active', 'suspended'].includes(status)) {
      fail('INVALID_INPUT', 'Account status must be active or suspended.', 422);
    }
    const at = this.#nowIso();
    return this.#store.transact((state) => {
      const account = state.accounts[accountId];
      if (!account) fail('NOT_FOUND', 'Account not found.', 404);
      account.status = status;
      if (status === 'suspended') {
        for (const session of Object.values(state.sessions)) {
          if (session.accountId === accountId && !session.revokedAt) {
            session.revokedAt = at;
          }
        }
      }
      audit(state, {
        accountId,
        action: `account.${status}`,
        entityId: accountId,
        outcome: 'applied',
        at,
      });
      return { account: publicAccount(account) };
    });
  }

  // ---- Settings & rate card (APEX-013/012, server-side per account) ----

  async getSettings(principal) {
    return this.#store.read((state) => ({
      settings: state.settingsByAccount[principal.accountId]?.value ?? null,
      updatedAt: state.settingsByAccount[principal.accountId]?.updatedAt ?? null,
    }));
  }

  async saveSettings(principal, settings) {
    this.#requireOwner(principal);
    requireObject(settings, 'Settings');
    rejectForbiddenFields(settings, ['accountId', 'webhookUrl', 'apiKey'], 'Settings');
    const { valid, errors, value } = validateSettings(settings);
    if (!valid) {
      fail('SETTINGS_INVALID', 'Settings need fixing before they can be saved.', 422, errors);
    }
    const at = this.#nowIso();
    return this.#store.transact((state) => {
      state.settingsByAccount[principal.accountId] = {
        value: structuredClone(value),
        updatedAt: at,
        updatedBy: principal.userId,
      };
      audit(state, {
        accountId: principal.accountId,
        actorUserId: principal.userId,
        action: 'settings.saved',
        outcome: 'applied',
        at,
      });
      return { settings: structuredClone(value), updatedAt: at };
    });
  }

  async getRateCard(principal) {
    return this.#store.read((state) => ({
      rateCard: state.rateCardsByAccount[principal.accountId]?.value ?? null,
      updatedAt: state.rateCardsByAccount[principal.accountId]?.updatedAt ?? null,
    }));
  }

  async saveRateCard(principal, rateCard) {
    this.#requireOwner(principal);
    const value = validateRateCard(rateCard);
    const at = this.#nowIso();
    return this.#store.transact((state) => {
      state.rateCardsByAccount[principal.accountId] = {
        value,
        updatedAt: at,
        updatedBy: principal.userId,
      };
      audit(state, {
        accountId: principal.accountId,
        actorUserId: principal.userId,
        action: 'rate_card.saved',
        outcome: 'applied',
        at,
      });
      return { rateCard: structuredClone(value), updatedAt: at };
    });
  }

  // ---- Quotes & decisions (APEX-015/016) ----

  /**
   * Validate a quote input without persisting anything (APEX-030
   * round 4): dispatch pre-validates before reserving its intake
   * identity, so an invalid submission never leaves a poisoned
   * reservation that a same-key retry cannot complete.
   */
  validateQuoteInput(input = {}) {
    prepareQuoteInput(input, this.#now());
    return true;
  }

  async createQuoteRecord(principal, input = {}) {
    const prepared = prepareQuoteInput(input, this.#now());
    const id = `qte_${randomUUID()}`;
    const at = this.#nowIso();
    return this.#store.transact((state) => {
      const record = createQuoteRecordInState(state, principal, prepared, { id, at });
      return { quote: quoteDetail(record, principal) };
    });
  }

  /**
   * APEX-030 round 4: durably reserve the unique account+intake
   * identity BEFORE any quote/hold/outbox exists. The reservation
   * (with the full normalised submission and a preallocated quote id)
   * is committed in its own transaction, so an interruption after
   * this point is resumable by a same-key retry — including from a
   * different DispatchService instance sharing the store, or after a
   * restart — and can never create a second quote. A completed
   * identity returns the original result.
   */
  async reserveDispatch(principal, { registryKey, intakeKey, reservation } = {}) {
    const at = this.#nowIso();
    return this.#store.transact((state) => {
      state.dispatches ??= {};
      const existing = state.dispatches[registryKey];
      if (existing) {
        if (existing.accountId !== principal.accountId) {
          fail('NOT_FOUND', 'Dispatch not found.', 404);
        }
        if (existing.status === 'completed' || existing.result) {
          return {
            status: 'completed',
            quoteId: existing.quoteId,
            dispatch: structuredClone(existing.result),
          };
        }
        return {
          status: 'reserved',
          quoteId: existing.quoteId,
          reservation: structuredClone(existing.reservation),
          resumed: true,
        };
      }
      const entry = {
        accountId: principal.accountId,
        intakeKey,
        status: 'reserved',
        quoteId: `qte_${randomUUID()}`,
        branch: null,
        createdAt: at,
        updatedAt: at,
        reservation: structuredClone(reservation),
        result: null,
      };
      state.dispatches[registryKey] = entry;
      audit(state, {
        accountId: principal.accountId,
        actorUserId: principal.userId,
        action: 'dispatch.reserved',
        entityId: entry.quoteId,
        outcome: 'applied',
        at,
      });
      return {
        status: 'reserved',
        quoteId: entry.quoteId,
        reservation: structuredClone(entry.reservation),
        resumed: false,
      };
    });
  }

  /**
   * APEX-030 round 5: durably record the routing outcome on the
   * reservation BEFORE commit, so an interruption after routing (or a
   * same-key retry from another instance/after restart) resumes from
   * the recorded geocode/ETA/routing-log instead of calling the
   * provider a second time for the same intake. Returns the stored
   * routing, or null when the identity already completed (the caller
   * then reconciles to the completed result) — first writer wins, so
   * a racing writer can never overwrite the recorded evidence.
   */
  async recordDispatchRouting(principal, { registryKey, routing } = {}) {
    const at = this.#nowIso();
    return this.#store.transact((state) => {
      state.dispatches ??= {};
      const existing = state.dispatches[registryKey];
      if (!existing || existing.accountId !== principal.accountId) {
        fail(
          'DISPATCH_RESERVATION_MISSING',
          'That dispatch was not reserved; submit it again with the same intake_key.',
          409,
        );
      }
      if (existing.status === 'completed' || existing.result) return null;
      if (existing.reservation?.routing) {
        return structuredClone(existing.reservation.routing);
      }
      existing.reservation = {
        ...existing.reservation,
        routing: structuredClone(routing),
      };
      existing.updatedAt = at;
      return structuredClone(routing);
    });
  }

  /**
   * APEX-030 round 4: commit quote + provisional hold + outbox entry
   * + registry completion in ONE serialised store transaction. Two
   * DispatchService instances racing the same intake key therefore
   * produce exactly one quote/hold/outbox entry: the loser observes
   * the completed registry entry inside its transaction and returns
   * the original dispatch as a duplicate. `finalize` runs inside the
   * transaction with the created quote, current settings and existing
   * appointment starts, and returns the hold/outbox plan plus a
   * result builder; if it throws, nothing in this transaction
   * commits and the reservation stays resumable.
   */
  async commitDispatch(principal, { registryKey, intakeKey, finalize } = {}) {
    if (typeof finalize !== 'function') {
      throw new TypeError('commitDispatch requires a finalize callback.');
    }
    const at = this.#nowIso();
    return this.#store.transact((state) => {
      state.dispatches ??= {};
      const existing = state.dispatches[registryKey];
      if (!existing || existing.accountId !== principal.accountId) {
        fail(
          'DISPATCH_RESERVATION_MISSING',
          'That dispatch was not reserved; submit it again with the same intake_key.',
          409,
        );
      }
      if (existing.status === 'completed' || existing.result) {
        return { duplicate: true, reconciled: true, dispatch: structuredClone(existing.result) };
      }
      const prepared = prepareQuoteInput(existing.reservation.quoteInput, this.#now());
      const record = createQuoteRecordInState(state, principal, prepared, {
        id: existing.quoteId,
        at,
      });
      // Round 5: recorded travel evidence lives on the quote itself
      // (set from the plan below), so a later manual/legacy hold for
      // this quote confirms against the same authoritative evidence
      // as the dispatch hold — never against no evidence at all.
      const settings = state.settingsByAccount[principal.accountId]?.value ?? null;
      const existingAppointmentStartsAt = Object.values(state.quotes)
        .filter(
          (quoteRecord) =>
            quoteRecord.accountId === principal.accountId && quoteRecord.id !== record.id,
        )
        .map((quoteRecord) => quoteRecord.appointment?.startsAt)
        .filter(Boolean);
      const plan = finalize({
        quote: quoteDetail(record, principal),
        appointment: structuredClone(prepared.appointment),
        settings: settings ? structuredClone(settings) : null,
        existingAppointmentStartsAt,
      });
      if (plan?.travelEvidence) {
        record.travelEvidence = structuredClone(plan.travelEvidence);
      }
      let holdRecord = null;
      if (plan?.hold) {
        const holdId = `hold_${randomUUID()}`;
        const hold = createHold({ id: holdId, quoteId: record.id, slot: plan.hold.slot });
        holdRecord = {
          id: holdId,
          accountId: principal.accountId,
          createdBy: principal.userId,
          createIdempotencyKey: plan.hold.idempotencyKey ?? null,
          hold: structuredClone(hold),
          // Gate evidence that created this provisional hold; confirm
          // rechecks current evidence against it (APEX-019/020/026).
          gateSnapshot: plan.hold.gateSnapshot
            ? structuredClone(plan.hold.gateSnapshot)
            : null,
          lastGateCheck: null,
          processedTransitionIds: [],
          processedTransitions: {},
          version: 1,
          createdAt: at,
          updatedAt: at,
        };
        state.holds[holdId] = holdRecord;
        audit(state, {
          accountId: principal.accountId,
          actorUserId: principal.userId,
          action: 'hold.created',
          entityId: holdId,
          outcome: 'applied',
          at,
        });
      }
      const outboxId = plan?.outbox
        ? enqueueOutbox(state, {
            accountId: principal.accountId,
            dedupeKey: plan.outbox.dedupeKey,
            kind: plan.outbox.kind,
            entityId: record.id,
            payload: plan.outbox.payload,
            at,
          })
        : null;
      const result = plan.buildResult({
        quote: quoteDetail(record, principal),
        hold: holdRecord ? holdDetail(holdRecord) : null,
        outboxId,
      });
      existing.status = 'completed';
      existing.branch = result.branch ?? null;
      existing.completedAt = at;
      existing.updatedAt = at;
      existing.result = structuredClone(result);
      // The submission itself now lives on the quote record; the
      // registry keeps only the identity + outcome.
      existing.reservation = { source: existing.reservation?.source ?? null, completed: true };
      audit(state, {
        accountId: principal.accountId,
        actorUserId: principal.userId,
        action: 'dispatch.completed',
        entityId: record.id,
        outcome: 'applied',
        at,
      });
      return { duplicate: false, dispatch: structuredClone(result) };
    });
  }

  #ownQuote(state, principal, quoteId) {
    const record = typeof quoteId === 'string' ? state.quotes[quoteId] : undefined;
    if (!record || record.accountId !== principal.accountId) {
      fail('NOT_FOUND', 'Quote not found.', 404);
    }
    return record;
  }

  async listQuotes(principal, { status = 'Pending Review', limit = 50, offset = 0 } = {}) {
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
      fail('INVALID_INPUT', 'Limit must be between 1 and 100.', 422);
    }
    if (!Number.isInteger(offset) || offset < 0 || offset > 100000) {
      fail('INVALID_INPUT', 'Offset must be a non-negative number.', 422);
    }
    return this.#store.read((state) => {
      const mine = Object.values(state.quotes)
        .filter(
          (record) =>
            record.accountId === principal.accountId &&
            (status === null || record.quote.status === status),
        )
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
      return {
        quotes: mine.slice(offset, offset + limit).map(quoteListItem),
        total: mine.length,
        limit,
        offset,
      };
    });
  }

  /**
   * Opening a quote is the deliberate fresh review (APEX-016 round 2):
   * it records the version this user saw, which approval then binds to.
   */
  async getQuote(principal, quoteId) {
    return this.#store.transact((state) => {
      const record = this.#ownQuote(state, principal, quoteId);
      record.reviewedVersionByUser = {
        ...(record.reviewedVersionByUser ?? {}),
        [principal.userId]: quoteVersionOf(record),
      };
      return { quote: quoteDetail(record, principal) };
    });
  }

  /** Revise lines while Pending Review / Change Requested; back to Pending. */
  async reviseQuoteLines(principal, quoteId, input = {}) {
    requireObject(input, 'Quote revision');
    rejectForbiddenFields(input, ['accountId', 'status', 'totalPence'], 'Quote revision');
    if (!Array.isArray(input.lines)) fail('INVALID_INPUT', 'Quote lines must be a list.', 422);
    const at = this.#nowIso();
    return this.#store.transact((state) => {
      const record = this.#ownQuote(state, principal, quoteId);
      if (!['Pending Review', 'Change Requested'].includes(record.quote.status)) {
        fail(
          'QUOTE_NOT_REVISABLE',
          `This quote is "${record.quote.status}" and cannot be revised. Start a new quote instead.`,
          409,
        );
      }
      let revised;
      try {
        // Core revision bumps quote.version when lines/amount change,
        // which stales every earlier review (round 2). Revising is not
        // itself a review: approval needs a fresh getQuote or the new
        // reviewed version carried explicitly.
        revised = reviseQuote(record.quote, input.lines);
      } catch (error) {
        fail('QUOTE_INVALID', error.message, 422);
      }
      record.quote = structuredClone(revised);
      // Decision history/idempotency keys survive a revision; only the
      // status returns to Pending Review for a fresh decision.
      record.decisionState = { ...record.decisionState, status: 'Pending Review' };
      record.version += 1;
      record.updatedAt = at;
      audit(state, {
        accountId: principal.accountId,
        actorUserId: principal.userId,
        action: 'quote.revised',
        entityId: record.id,
        outcome: 'applied',
        at,
      });
      return { quote: quoteDetail(record, principal) };
    });
  }

  /** Fix/replace the appointment while reviewable; revalidates strictly. */
  async reviseQuoteAppointment(principal, quoteId, input = {}) {
    requireObject(input, 'Appointment revision');
    rejectForbiddenFields(input, ['accountId', 'status'], 'Appointment revision');
    const appointmentAt = cleanString(input.appointmentAt, {
      label: 'Appointment time',
      max: 96,
    });
    const appointmentTimeZone = cleanString(
      input.appointmentTimeZone ?? input.timeZone ?? input.timezone,
      { label: 'Appointment timezone', max: 64 },
    );
    const appointment = validateAppointment(appointmentAt, {
      now: this.#now(),
      timeZone: appointmentTimeZone,
    });
    const at = this.#nowIso();
    return this.#store.transact((state) => {
      const record = this.#ownQuote(state, principal, quoteId);
      if (!['Pending Review', 'Change Requested'].includes(record.quote.status)) {
        fail(
          'QUOTE_NOT_REVISABLE',
          `This quote is "${record.quote.status}" and its appointment cannot be revised.`,
          409,
        );
      }
      // Round 3 (APEX-016): appointment is customer-facing, so any
      // change to it bumps the quote review version exactly like a
      // line/price revision — a pre-edit reviewedVersion is stale and
      // cannot approve. A byte-identical re-save changes nothing.
      const appointmentChanged =
        record.job.appointmentAt !== appointmentAt ||
        (record.job.appointmentTimeZone ?? null) !== appointmentTimeZone;
      record.job = { ...record.job, appointmentAt, appointmentTimeZone };
      record.appointment = structuredClone(appointment);
      record.appointmentValid = appointment.valid;
      if (appointmentChanged) {
        record.quote = { ...record.quote, version: quoteVersionOf(record) + 1 };
      }
      record.version += 1;
      record.updatedAt = at;
      audit(state, {
        accountId: principal.accountId,
        actorUserId: principal.userId,
        action: 'quote.appointment_revised',
        entityId: record.id,
        outcome: appointment.valid ? 'applied' : 'flagged-invalid',
        at,
      });
      return { quote: quoteDetail(record, principal) };
    });
  }

  /**
   * Downstream Calendar/Maps effects for an approved quote's
   * appointment (APEX-029 round 2). Revalidates at enqueue time: an
   * invalid/past/missing appointment enqueues nothing and throws a
   * typed, actionable error. Valid effects dedupe by quote+start, so
   * retries never duplicate them.
   */
  async enqueueAppointmentEffects(principal, quoteId, input = {}) {
    requireObject(input, 'Appointment effects');
    const at = this.#nowIso();
    const outcome = await this.#store.transact((state) => {
      const record = this.#ownQuote(state, principal, quoteId);
      const appointment = validateAppointment(record.job.appointmentAt, {
        now: this.#now(),
        timeZone: record.job.appointmentTimeZone ?? null,
      });
      record.appointment = structuredClone(appointment);
      record.appointmentValid = appointment.valid;
      if (!appointment.valid) {
        return { blocked: true, appointment, quote: quoteDetail(record, principal) };
      }
      if (!['Approved', 'Auto-confirmed'].includes(record.quote.status)) {
        return {
          blocked: true,
          code: 'QUOTE_NOT_APPROVED',
          reason:
            'Calendar and route effects are only created once the quote is approved; ' +
            `this quote is "${record.quote.status}".`,
          appointment,
          quote: quoteDetail(record, principal),
        };
      }
      const effects = ['calendar-event', 'maps-route'].map((kind) => ({
        kind,
        outboxId: enqueueOutbox(state, {
          accountId: principal.accountId,
          dedupeKey: `appointment:${kind}:${record.id}:${appointment.startsAt}`,
          kind,
          entityId: record.id,
          payload: {
            quoteId: record.id,
            appointmentStartsAt: appointment.startsAt,
            appointmentTimeZone: appointment.timeZone,
            sitePostcode: record.job.sitePostcode,
          },
          at,
        }),
        status: 'pending',
      }));
      audit(state, {
        accountId: principal.accountId,
        actorUserId: principal.userId,
        action: 'quote.appointment_effects_enqueued',
        entityId: record.id,
        outcome: 'applied',
        at,
      });
      return { applied: true, appointment, effects, quote: quoteDetail(record, principal) };
    });
    if (outcome.blocked) {
      fail(
        outcome.code ?? 'APPOINTMENT_INVALID',
        outcome.reason ??
          outcome.appointment.issues.map((entry) => entry.message).join(' '),
        409,
        outcome.appointment.issues,
      );
    }
    return outcome;
  }

  /**
   * APEX-016: persisted, idempotent approve/change/reject. The server
   * supplies the stored quote to core (a client quote is never trusted),
   * and the decision state + quote status + outbox entry + audit row
   * commit in one transaction.
   */
  async decideQuote(principal, quoteId, input = {}) {
    requireObject(input, 'Decision');
    rejectForbiddenFields(input, ['accountId', 'quote', 'status'], 'Decision');
    const { decisionId, type, note = null } = input;
    if (typeof decisionId !== 'string' || !ID_RE.test(decisionId)) {
      fail(
        'DECISION_ID_INVALID',
        'A decisionId (idempotency key, 8-128 letters/numbers/-/_) is required so a repeat tap cannot send twice.',
        422,
      );
    }
    // APEX-016 round 3: only the exact reviewedVersion carried from
    // the visible review counts. Aliases and the server-recorded
    // review (which another tab may have refreshed) never substitute:
    // omitted/missing/wrong-type/stale approval is blocked by core.
    const carriedReviewedVersion = input.reviewedVersion;
    const cleanNote = cleanString(note, { label: 'Change note', max: 1000 });
    const at = this.#nowIso();
    const outcome = await this.#store.transact((state) => {
      const record = this.#ownQuote(state, principal, quoteId);
      const currentVersion = quoteVersionOf(record);
      const reviewedVersion = carriedReviewedVersion;
      const alreadyProcessed =
        record.decisionState.processedDecisionIds.includes(decisionId);
      const duplicateOutcome = type === 'approve' && record.quote.status === 'Approved';
      // Round 6 (APEX-018, same pattern as hold transitions): a
      // decisionId is bound to the decision type it first applied.
      // Reusing it for a different type (approve then reject) is a
      // conflict, never a duplicate acknowledgement for a decision
      // that did not happen. Nothing changes; use a fresh decisionId.
      if (alreadyProcessed) {
        const original = record.decisionState.history.find(
          (entry) => entry.decisionId === decisionId,
        );
        if (!original || original.type !== type) {
          return {
            blocked: true,
            code: 'DECISION_ID_CONFLICT',
            reason: original
              ? `That decisionId was already used for "${original.type}" on this ` +
                'quote, so it cannot also be used for a different decision. ' +
                'Nothing was changed or sent; use a new decisionId.'
              : 'That decisionId was already processed but its original ' +
                'decision cannot be verified, so this reuse is refused. ' +
                'Nothing was changed or sent; use a new decisionId.',
            quote: quoteDetail(record, principal),
          };
        }
      }

      // APEX-029 round 2: a present-but-invalid/past appointment blocks
      // approval (quote stays Pending Review, no send, decisionId not
      // consumed) until the appointment is fixed. A missing appointment
      // does not block quoting. Replays/duplicates reconcile first.
      if (type === 'approve' && !alreadyProcessed && !duplicateOutcome &&
          record.job.appointmentAt) {
        const appointment = validateAppointment(record.job.appointmentAt, {
          now: this.#now(),
          timeZone: record.job.appointmentTimeZone ?? null,
        });
        record.appointment = structuredClone(appointment);
        record.appointmentValid = appointment.valid;
        if (!appointment.valid) {
          return {
            blocked: true,
            code: 'APPOINTMENT_INVALID',
            reason:
              'This quote cannot be approved yet: ' +
              appointment.issues.map((entry) => entry.message).join(' '),
            issues: appointment.issues,
            quote: quoteDetail(record, principal),
          };
        }
      }

      const result = applyDecision(record.decisionState, {
        decisionId,
        type,
        quote: { ...record.quote, version: currentVersion },
        note: cleanNote,
        at,
        reviewedVersion,
      });
      if (result.blocked) {
        // Blocked: nothing persisted, decisionId not consumed (core
        // guarantee), so fixing the price/appointment, or freshly
        // reviewing the new version, and retrying the same key works.
        return {
          blocked: true,
          code: result.code ?? 'DECISION_BLOCKED',
          reason: result.reason,
          issues: result.issues ?? [],
          quote: quoteDetail(record, principal),
        };
      }
      if (result.duplicate) {
        // APEX-018 round 2: a replay reconciles to the committed
        // outcome — including the original pending customer send — so
        // a client that lost the first response learns the truth and
        // never sends twice.
        // Round 4 (APEX-018): the acknowledgement must be consistent
        // with the ORIGINAL decision's effect. A replayed change/
        // reject never claims a customer send, even if the quote was
        // approved later by a different decision.
        const original = record.decisionState.history.find(
          (entry) => entry.decisionId === decisionId,
        );
        const originalType = original?.type ?? type;
        const existingSend =
          originalType === 'approve'
            ? Object.values(state.outbox).find(
                (entry) =>
                  entry.accountId === principal.accountId &&
                  entry.kind === 'customer-quote-approved' &&
                  entry.entityId === record.id,
              )
            : null;
        return {
          duplicate: true,
          reconciled: true,
          decisionId,
          decisionType: originalType,
          quoteId: record.id,
          status: record.quote.status,
          quoteVersion: currentVersion,
          reason: result.reason,
          quote: quoteDetail(record, principal),
          customerSend: existingSend
            ? { outboxId: existingSend.id, status: existingSend.status }
            : null,
        };
      }
      record.decisionState = structuredClone(result.state);
      record.quote = { ...record.quote, status: result.state.status, version: currentVersion };
      record.version += 1;
      record.updatedAt = at;
      let outboxId = null;
      if (type === 'approve') {
        // Exactly one customer send, deduped by decisionId in the outbox.
        outboxId = enqueueOutbox(state, {
          accountId: principal.accountId,
          dedupeKey: `quote-decision:${record.id}:${decisionId}`,
          kind: 'customer-quote-approved',
          entityId: record.id,
          payload: {
            quoteId: record.id,
            quoteVersion: currentVersion,
            template: 'quote-approved',
            totalPence: record.quote.totalPence,
            appointmentStartsAt: record.appointment?.startsAt ?? null,
            // Recipient is resolved by the sender from the stored record
            // at delivery time, never from client input.
            recipientSource: 'stored-customer-email',
            hasCustomerEmail: Boolean(record.customer.email),
          },
          at,
        });
      }
      audit(state, {
        accountId: principal.accountId,
        actorUserId: principal.userId,
        action: `quote.decision.${String(type)}`,
        entityId: record.id,
        outcome: 'applied',
        at,
      });
      return {
        applied: true,
        decisionId,
        decisionType: type,
        quoteId: record.id,
        status: record.quote.status,
        quoteVersion: currentVersion,
        quote: quoteDetail(record, principal),
        customerSend: type === 'approve' ? { outboxId, status: 'pending' } : null,
      };
    });
    if (outcome.blocked) {
      fail(outcome.code, outcome.reason, 409, outcome.issues);
    }
    return outcome;
  }

  // ---- Holds (APEX-019 direction, persisted + idempotent) ----

  async createHoldRecord(principal, input = {}) {
    requireObject(input, 'Hold');
    // Gate evidence is server-recorded by dispatch only; a client can
    // never supply or clear it, and there is no override flag.
    rejectForbiddenFields(
      input,
      ['accountId', 'status', 'gateSnapshot', 'gateOverride', 'manualOverride', 'forceConfirm'],
      'Hold',
    );
    const createKey = input.idempotencyKey ?? input.createId ?? null;
    if (createKey !== null && (typeof createKey !== 'string' || !ID_RE.test(createKey))) {
      fail(
        'HOLD_CREATE_ID_INVALID',
        'A hold idempotencyKey (8-128 letters/numbers/-/_) is required to be valid when supplied.',
        422,
      );
    }
    const at = this.#nowIso();
    return this.#store.transact((state) => {
      const quote = this.#ownQuote(state, principal, input.quoteId);
      // Validate the slot before identity checks (typed, no state change).
      let probe;
      try {
        probe = createHold({ id: 'hold_probe', quoteId: quote.id, slot: input.slot });
      } catch (error) {
        fail('HOLD_INVALID', error.message, 422);
      }
      const mine = Object.values(state.holds).filter(
        (record) => record.accountId === principal.accountId,
      );
      // APEX-019/020 round 2: atomic booking identity. The same create
      // key, or the same draft+slot while a hold is still active,
      // returns the SAME hold — never a second confirmable hold that
      // could enqueue a second customer message.
      const byKey = createKey
        ? mine.find((record) => record.createIdempotencyKey === createKey)
        : null;
      if (byKey) {
        return {
          duplicate: true,
          reconciled: true,
          reason: 'That hold was already created; returning the existing hold.',
          hold: holdDetail(byKey),
        };
      }
      const duplicate = mine.find(
        (record) =>
          record.hold.quoteId === quote.id &&
          record.hold.status !== 'Cancelled' &&
          (sameSlotInstant(record.hold.slot, probe.slot) ||
            (record.hold.alternativeSlot &&
              sameSlotInstant(record.hold.alternativeSlot, probe.slot))),
      );
      if (duplicate) {
        return {
          duplicate: true,
          reconciled: true,
          reason:
            'A hold already exists for this quote and slot; returning it ' +
            'instead of creating a second one.',
          hold: holdDetail(duplicate),
        };
      }
      const id = `hold_${randomUUID()}`;
      const hold = createHold({ id, quoteId: quote.id, slot: input.slot });
      // Round 5: a manual hold carries the quote's recorded travel
      // evidence (derived server-side, never client-supplied) so its
      // confirm is gate-checked exactly like a dispatch hold. When
      // no evidence exists the snapshot stays null — and confirm
      // still derives/checks gates and blocks on the missing
      // evidence; null never means "no gates".
      const travelEvidence = deriveTravelEvidence(state, principal, quote.id);
      const record = {
        id,
        accountId: principal.accountId,
        createdBy: principal.userId,
        createIdempotencyKey: createKey,
        hold: structuredClone(hold),
        gateSnapshot: travelEvidence
          ? {
              source: 'manual-derived',
              sitePostcode: quote.job.sitePostcode ?? null,
              appointmentTimeZone: quote.job.appointmentTimeZone ?? null,
              eta: travelEvidence,
              evaluatedAt: travelEvidence.evaluatedAt ?? null,
            }
          : null,
        lastGateCheck: null,
        processedTransitionIds: [],
        processedTransitions: {},
        version: 1,
        createdAt: at,
        updatedAt: at,
      };
      state.holds[id] = record;
      audit(state, {
        accountId: principal.accountId,
        actorUserId: principal.userId,
        action: 'hold.created',
        entityId: id,
        outcome: 'applied',
        at,
      });
      return { applied: true, hold: holdDetail(record) };
    });
  }

  #ownHold(state, principal, holdId) {
    const record = typeof holdId === 'string' ? state.holds[holdId] : undefined;
    if (!record || record.accountId !== principal.accountId) {
      fail('NOT_FOUND', 'Hold not found.', 404);
    }
    return record;
  }

  async listHolds(principal) {
    return this.#store.read((state) => ({
      holds: Object.values(state.holds)
        .filter((record) => record.accountId === principal.accountId)
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
        .map(holdDetail),
    }));
  }

  async transitionHoldRecord(principal, holdId, input = {}) {
    requireObject(input, 'Hold decision');
    // Round 4 (APEX-019/020/026): no approved manual-override criteria
    // exist in the requirements/docs, so no client-supplied override
    // is accepted. A gate-failed dispatch hold confirms only when the
    // current area/hours/travel evidence actually passes.
    rejectForbiddenFields(
      input,
      ['accountId', 'status', 'gateSnapshot', 'gateOverride', 'manualOverride', 'overrideGates', 'forceConfirm'],
      'Hold decision',
    );
    const { transitionId, action, alternativeSlot = null } = input;
    if (typeof transitionId !== 'string' || !ID_RE.test(transitionId)) {
      fail(
        'TRANSITION_ID_INVALID',
        'A transitionId (idempotency key, 8-128 letters/numbers/-/_) is required so a repeat tap cannot send twice.',
        422,
      );
    }
    const at = this.#nowIso();
    const outcome = await this.#store.transact((state) => {
      const record = this.#ownHold(state, principal, holdId);
      if (record.processedTransitionIds.includes(transitionId)) {
        // Round 6 (APEX-018/019): a transitionId is bound to the
        // exact action + requested alternative slot it first
        // applied. Reusing it for a DIFFERENT decision (confirm then
        // cancel, a different alternative slot, an added slot
        // payload) is a conflict — never a successful duplicate
        // acknowledgement for an action that did not happen. The
        // hold, its history and the outbox are left untouched; the
        // caller must use a fresh transitionId for a new decision.
        const binding = transitionBindingFor(state, record, transitionId);
        const requestedSlot = requestedAlternativeSlot(action, alternativeSlot);
        if (
          !binding ||
          binding.action !== action ||
          !sameSlotPayload(binding.alternativeSlot, requestedSlot)
        ) {
          return {
            blocked: true,
            code: 'TRANSITION_ID_CONFLICT',
            reason: binding
              ? `That transitionId was already used for "${binding.action}" on this ` +
                'hold, so it cannot also be used for a different decision. ' +
                'Nothing was changed or sent; use a new transitionId for the ' +
                'new decision.'
              : 'That transitionId was already processed but its original ' +
                'decision cannot be verified, so this reuse is refused. ' +
                'Nothing was changed or sent; use a new transitionId.',
            hold: holdDetail(record),
          };
        }
        const existingSend = Object.values(state.outbox).find(
          (entry) => entry.dedupeKey === `hold-transition:${record.id}:${transitionId}`,
        );
        return {
          duplicate: true,
          reconciled: true,
          transitionId,
          action: binding.action,
          originalTransition: structuredClone(binding),
          reason: 'That hold decision was already processed; no duplicate customer send.',
          hold: holdDetail(record),
          customerSend: existingSend
            ? { outboxId: existingSend.id, status: existingSend.status }
            : null,
        };
      }
      const result = transitionHold(record.hold, {
        action,
        alternativeSlot,
        at,
        now: this.#now(),
        transitionId,
      });
      if (result.blocked) {
        return {
          blocked: true,
          code: result.code ?? 'HOLD_BLOCKED',
          reason: result.reason,
          hold: holdDetail(record),
        };
      }
      if (result.duplicate) {
        return {
          duplicate: true,
          transitionId,
          action,
          reason: result.reason,
          hold: holdDetail(record),
          customerSend: null,
        };
      }
      // APEX-019/020 rounds 2-3: booking guards are enforced
      // atomically in the same (serialised) transaction. The loser
      // stays Held, its transitionId is not consumed, and nothing is
      // enqueued. Past-slot confirmation is blocked in core via the
      // injectable now above (HOLD_SLOT_IN_PAST).
      let gateCheck = null;
      if (action === 'confirm') {
        const bookedSlot = result.hold.slot;
        const others = Object.values(state.holds).filter(
          (other) => other.id !== record.id && other.accountId === principal.accountId,
        );
        // Round 3: one confirmed booking per quote. A second distinct
        // slot for the same quote cannot also confirm; there is no
        // client-supplied override flag (none exists in the product),
        // so this always blocks until the confirmed booking is
        // cancelled.
        const alreadyBooked = others.find(
          (other) =>
            other.hold.quoteId === record.hold.quoteId &&
            other.hold.status === 'Confirmed',
        );
        if (alreadyBooked) {
          return {
            blocked: true,
            code: 'HOLD_QUOTE_ALREADY_BOOKED',
            reason:
              'This quote already has a confirmed booking, so another slot ' +
              'cannot also be confirmed for it. Cancel the confirmed booking ' +
              'first if it needs to move; nothing was sent.',
            hold: holdDetail(record),
          };
        }
        // Review gate: existing rules allow a hold to be created and
        // confirmed before quote approval (Pending Review / Change
        // Requested), so no approval gate is added here; a terminally
        // Rejected quote is not eligible to confirm a booking.
        const quoteRecord = state.quotes[record.hold.quoteId];
        if (quoteRecord && quoteRecord.quote.status === 'Rejected') {
          return {
            blocked: true,
            code: 'HOLD_QUOTE_NOT_ELIGIBLE',
            reason:
              'This quote was rejected, so its booking cannot be confirmed. ' +
              'Start a new quote instead; nothing was sent.',
            hold: holdDetail(record),
          };
        }
        // Rounds 4-5 (APEX-019/020/026): EVERY confirm path is
        // gate-checked — dispatch holds, manual holds, alternative
        // slots and legacy holds with no gate snapshot alike. "No
        // snapshot" never means "no gates": evidence is derived from
        // current settings, the quote's site/customer and the
        // recorded travel evidence for the quote; missing/stale
        // travel evidence blocks. The ACTUAL booked interval
        // (startsAt..endsAt) is checked against working hours, not
        // the configured nominal slot duration. Blocked: no outbox
        // entry, transitionId unconsumed, reasons returned. Fixing
        // the evidence (widening area/hours, a slot travel fits,
        // fresh routing) is the only route to confirm; there is no
        // override flag. Capacity is enforced by the specific
        // slot-conflict/daily-limit guards below (actual intervals),
        // so it is reported in gateCheck but not double-blocked here.
        const travelEvidence = deriveTravelEvidence(
          state,
          principal,
          record.hold.quoteId,
          record,
        );
        const gateResult = evaluateDispatchGates({
          settings: state.settingsByAccount[principal.accountId]?.value ?? null,
          appointment: {
            startsAt: bookedSlot.startsAt,
            endsAt: bookedSlot.endsAt,
            timeZone:
              record.gateSnapshot?.appointmentTimeZone ??
              quoteRecord?.job.appointmentTimeZone ??
              'Europe/London',
          },
          sitePostcode:
            quoteRecord?.job.sitePostcode ?? record.gateSnapshot?.sitePostcode ?? null,
          eta: travelEvidence,
          existingAppointmentIntervals: others
            .filter((other) => other.hold.status === 'Confirmed')
            .map((other) => other.hold.slot),
          customer: quoteRecord?.customer ?? {},
          now: this.#now(),
        });
        const failedGates = Object.entries(gateResult.gates)
          .filter(
            ([name, value]) =>
              name !== 'autoConfirmEnabled' &&
              name !== 'capacityAvailable' &&
              value !== true,
          )
          .map(([name]) => name);
        gateCheck = {
          gates: gateResult.gates,
          reasons: gateResult.reasons,
          failedGates,
          // Round 6: neighbouring-slot travel-gap evidence (required
          // gap, operative count, too-close neighbour counts).
          travelDetail: gateResult.travelDetail ?? null,
          checkedAt: at,
          travelEvidence: travelEvidence
            ? {
                durationSeconds: travelEvidence.durationSeconds,
                provider: travelEvidence.provider ?? null,
                evaluatedAt: travelEvidence.evaluatedAt ?? null,
              }
            : null,
        };
        record.lastGateCheck = structuredClone(gateCheck);
        if (failedGates.length > 0) {
          return {
            blocked: true,
            code: 'HOLD_GATE_FAILED',
            reason:
              'This booking cannot be confirmed yet: ' +
              gateResult.reasons.join(' ') +
              ' Nothing was sent.',
            issues: gateResult.reasons.map((message) => ({
              code: 'BOOKING_GATE_FAILED',
              message,
            })),
            gateCheck,
            hold: holdDetail(record),
          };
        }
        const capacityValue =
          state.settingsByAccount[principal.accountId]?.value?.capacity;
        const capacity =
          Number.isInteger(capacityValue?.maxConcurrentJobs) &&
          capacityValue.maxConcurrentJobs >= 1
            ? capacityValue.maxConcurrentJobs
            : Number.isInteger(capacityValue?.maxOperatives) &&
                capacityValue.maxOperatives >= 1
              ? capacityValue.maxOperatives
              : 1;
        const overlappingConfirmed = others.filter(
          (other) =>
            other.hold.status === 'Confirmed' &&
            slotsOverlap(other.hold.slot, bookedSlot),
        );
        if (overlappingConfirmed.length >= capacity) {
          return {
            blocked: true,
            code: 'HOLD_SLOT_CONFLICT',
            reason:
              'That slot is already booked at full capacity for this account. ' +
              'Offer an alternative slot instead; nothing was sent.',
            hold: holdDetail(record),
          };
        }
        // Daily limit: settings capacity.maxJobsPerDay exists, so it
        // is enforced (no limit is invented when settings are absent).
        // "Day" is the Europe/London calendar day of the slot start —
        // Apex serves UK tradespeople and settings carry no timezone.
        const maxJobsPerDay = capacityValue?.maxJobsPerDay;
        if (Number.isInteger(maxJobsPerDay) && maxJobsPerDay >= 1) {
          const bookedDay = londonDayKey(bookedSlot.startsAt);
          const confirmedThatDay = others.filter(
            (other) =>
              other.hold.status === 'Confirmed' &&
              londonDayKey(other.hold.slot.startsAt) === bookedDay,
          );
          if (confirmedThatDay.length >= maxJobsPerDay) {
            return {
              blocked: true,
              code: 'HOLD_DAILY_LIMIT_REACHED',
              reason:
                `That day already has ${maxJobsPerDay} confirmed job(s), the ` +
                'daily limit in settings. Offer a different day instead; ' +
                'nothing was sent.',
              hold: holdDetail(record),
            };
          }
        }
      }
      record.hold = structuredClone(result.hold);
      record.processedTransitionIds.push(transitionId);
      record.version += 1;
      record.updatedAt = at;
      const outboxId = enqueueOutbox(state, {
        accountId: principal.accountId,
        dedupeKey: `hold-transition:${record.id}:${transitionId}`,
        kind: `customer-hold-${String(action)}`,
        entityId: record.id,
        payload: {
          holdId: record.id,
          quoteId: record.hold.quoteId,
          template: result.effects[0]?.template ?? null,
          recipientSource: 'stored-customer-email',
        },
        at,
      });
      // Round 6: durably bind this transitionId to the exact action
      // + requested alternative slot + effect it applied, in the
      // same transaction, so any later reuse can be checked against
      // what actually happened (see replay handling above).
      record.processedTransitions ??= {};
      const binding = {
        transitionId,
        action,
        alternativeSlot: requestedAlternativeSlot(action, alternativeSlot),
        slot: structuredClone(record.hold.slot),
        toStatus: record.hold.status,
        outboxId,
        at,
      };
      record.processedTransitions[transitionId] = structuredClone(binding);
      audit(state, {
        accountId: principal.accountId,
        actorUserId: principal.userId,
        action: `hold.${String(action)}`,
        entityId: record.id,
        outcome: 'applied',
        at,
      });
      return {
        applied: true,
        transitionId,
        action,
        originalTransition: structuredClone(binding),
        ...(gateCheck ? { gateCheck } : {}),
        hold: holdDetail(record),
        customerSend: { outboxId, status: 'pending' },
      };
    });
    if (outcome.blocked) fail(outcome.code, outcome.reason, 409, outcome.issues);
    return outcome;
  }

  /** Outbox visibility for the owning account (delivery worker is separate). */
  async listOutbox(principal) {
    return this.#store.read((state) => ({
      outbox: Object.values(state.outbox)
        .filter((entry) => entry.accountId === principal.accountId)
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
        .map((entry) => structuredClone(entry)),
    }));
  }
}

/**
 * Normalise + validate a quote submission (customer, job, strict
 * appointment, priced lines) without persisting. Shared by direct
 * quote creation and dispatch reservation/commit so both enforce the
 * identical rules. A missing/invalid/past appointment never blocks
 * the quote reaching Pending Review, but it is flagged with an
 * actionable reason (APEX-029).
 */
function prepareQuoteInput(input, now) {
  requireObject(input, 'Quote');
  rejectForbiddenFields(
    input,
    ['accountId', 'status', 'totalPence', 'decisionState', 'customerSends', 'webhookUrl'],
    'Quote',
  );
  const customerInput = requireObject(input.customer ?? {}, 'Customer');
  const customer = {
    name: cleanString(customerInput.name, { label: 'Customer name', max: 120, required: true }),
    email: customerInput.email ? normalizeEmail(customerInput.email) : null,
    phone: cleanString(customerInput.phone, { label: 'Customer phone', max: 32 }),
  };
  const jobInput = requireObject(input.job ?? {}, 'Job');
  const job = {
    trade: cleanString(jobInput.trade, { label: 'Trade', max: 80 }),
    summary: cleanString(jobInput.summary, { label: 'Job summary', max: 2000, required: true }),
    siteAddress: cleanString(jobInput.siteAddress, { label: 'Site address', max: 300 }),
    sitePostcode: cleanString(jobInput.sitePostcode, { label: 'Site postcode', max: 12 }),
    appointmentAt: cleanString(jobInput.appointmentAt, { label: 'Appointment time', max: 96 }),
    appointmentTimeZone: cleanString(
      jobInput.appointmentTimeZone ?? jobInput.timeZone ?? jobInput.timezone,
      { label: 'Appointment timezone', max: 64 },
    ),
    photoFilename: cleanString(jobInput.photoFilename, { label: 'Photo filename', max: 200 }),
  };
  const appointment = validateAppointment(job.appointmentAt, {
    now,
    timeZone: job.appointmentTimeZone,
  });
  if (!Array.isArray(input.lines)) {
    fail('INVALID_INPUT', 'Quote lines must be a list.', 422);
  }
  try {
    // Probe construction so invalid lines fail before any reservation.
    createQuote({ id: 'qte_probe', customerId: null, lines: input.lines });
  } catch (error) {
    fail('QUOTE_INVALID', error.message, 422);
  }
  return { customer, job, appointment, lines: structuredClone(input.lines) };
}

function createQuoteRecordInState(state, principal, prepared, { id, at }) {
  let quote;
  try {
    quote = createQuote({ id, customerId: null, lines: prepared.lines });
  } catch (error) {
    fail('QUOTE_INVALID', error.message, 422);
  }
  const record = {
    id,
    accountId: principal.accountId,
    createdBy: principal.userId,
    customer: structuredClone(prepared.customer),
    job: structuredClone(prepared.job),
    appointmentValid: prepared.appointment.valid,
    appointment: structuredClone(prepared.appointment),
    quote: structuredClone(quote),
    decisionState: structuredClone(createDecisionState({ quoteId: id })),
    reviewedVersionByUser: { [principal.userId]: quote.version },
    version: 1,
    createdAt: at,
    updatedAt: at,
  };
  state.quotes[id] = record;
  audit(state, {
    accountId: principal.accountId,
    actorUserId: principal.userId,
    action: 'quote.created',
    entityId: id,
    outcome: 'applied',
    at,
  });
  return record;
}


function enqueueOutbox(state, { accountId, dedupeKey, kind, entityId, payload, at }) {
  const existing = Object.values(state.outbox).find((entry) => entry.dedupeKey === dedupeKey);
  if (existing) return existing.id;
  const entry = {
    id: `out_${randomUUID()}`,
    accountId,
    dedupeKey,
    kind,
    entityId,
    payload,
    status: 'pending', // honest state: enqueued, NOT sent
    attempts: 0,
    createdAt: at,
    lastAttemptAt: null,
    deliveredAt: null,
  };
  state.outbox[entry.id] = entry;
  return entry.id;
}

const LONDON_DAY_FORMAT = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Europe/London',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

function londonDayKey(isoInstant) {
  const ms = parseStrictIsoInstant(isoInstant);
  if (ms === null) return null;
  return LONDON_DAY_FORMAT.format(new Date(ms));
}

function quoteVersionOf(record) {
  return Number.isSafeInteger(record.quote?.version) && record.quote.version >= 1
    ? record.quote.version
    : 1;
}

/** APEX-015 whitelist: no customer phone/email or full address in lists. */
function quoteListItem(record) {
  return {
    id: record.id,
    status: record.quote.status,
    customerName: record.customer.name,
    trade: record.job.trade,
    summary: record.job.summary,
    sitePostcode: record.job.sitePostcode,
    appointmentAt: record.job.appointmentAt,
    appointmentTimeZone: record.job.appointmentTimeZone ?? null,
    appointmentValid: record.appointmentValid,
    appointmentStartsAt: record.appointment?.startsAt ?? null,
    appointmentIssues: structuredClone(record.appointment?.issues ?? []),
    quoteVersion: quoteVersionOf(record),
    isPriceComplete: record.quote.isPriceComplete,
    totalPence: record.quote.totalPence,
    priceIssues: structuredClone(record.quote.priceIssues),
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    version: record.version,
  };
}

function quoteDetail(record, principal = null) {
  return {
    ...quoteListItem(record),
    reviewedVersion: principal
      ? (record.reviewedVersionByUser?.[principal.userId] ?? null)
      : null,
    customer: structuredClone(record.customer),
    job: structuredClone(record.job),
    lines: structuredClone(record.quote.lines),
    decision: {
      status: record.decisionState.status,
      processedDecisionIds: [...record.decisionState.processedDecisionIds],
      history: structuredClone(record.decisionState.history),
    },
  };
}

/**
 * Round 5 (APEX-019/020/026): authoritative travel evidence for a
 * quote, wherever it was recorded — the hold's own dispatch gate
 * snapshot, the quote's recorded travel evidence, a sibling hold's
 * snapshot for the same quote, or the completed dispatch registry
 * result for the quote (legacy records). Newest timestamp wins.
 * Returns null when nothing was ever recorded: confirm then blocks
 * on missing evidence instead of treating "no snapshot" as "no
 * gates". Client input can never supply this (forbidden fields).
 */
function deriveTravelEvidence(state, principal, quoteId, ownRecord = null) {
  const candidates = [];
  const push = (eta, evaluatedAt) => {
    if (eta && Number.isFinite(eta.durationSeconds)) {
      candidates.push({
        provider: eta.provider ?? null,
        durationSeconds: eta.durationSeconds,
        departureTime: eta.departureTime ?? null,
        estimatedArrivalTime: eta.estimatedArrivalTime ?? null,
        evaluatedAt: eta.evaluatedAt ?? evaluatedAt ?? eta.departureTime ?? null,
      });
    }
  };
  if (ownRecord?.gateSnapshot?.eta) {
    push(ownRecord.gateSnapshot.eta, ownRecord.gateSnapshot.evaluatedAt);
  }
  const quoteRecord = state.quotes[quoteId];
  if (quoteRecord?.travelEvidence) {
    push(quoteRecord.travelEvidence, quoteRecord.travelEvidence.evaluatedAt);
  }
  for (const other of Object.values(state.holds)) {
    if (
      other.accountId === principal.accountId &&
      other.hold?.quoteId === quoteId &&
      other.gateSnapshot?.eta
    ) {
      push(other.gateSnapshot.eta, other.gateSnapshot.evaluatedAt);
    }
  }
  for (const entry of Object.values(state.dispatches ?? {})) {
    if (
      entry.accountId === principal.accountId &&
      entry.result?.quote?.id === quoteId &&
      entry.result?.eta
    ) {
      push(entry.result.eta, entry.completedAt ?? entry.updatedAt ?? null);
    }
  }
  if (candidates.length === 0) return null;
  candidates.sort(
    (a, b) =>
      (Date.parse(b.evaluatedAt ?? '') || 0) - (Date.parse(a.evaluatedAt ?? '') || 0),
  );
  return candidates[0];
}

/**
 * Round 6 (APEX-018/019): the requested alternative-slot payload a
 * transitionId binds to. Only an 'alternative' action carries a
 * slot; a slot supplied with confirm/cancel is part of the payload
 * too, so adding one on replay is a different payload. Returns a
 * plain { startsAt, endsAt } copy, or null when no slot was
 * supplied. Malformed slots are returned as-is (they can never
 * equal a stored valid slot, so replay conflicts; a fresh malformed
 * alternative is rejected by core as before).
 */
function requestedAlternativeSlot(action, alternativeSlot) {
  if (alternativeSlot === null || alternativeSlot === undefined) return null;
  if (typeof alternativeSlot === 'object' && !Array.isArray(alternativeSlot)) {
    return {
      startsAt: alternativeSlot.startsAt ?? null,
      endsAt: alternativeSlot.endsAt ?? null,
    };
  }
  return { startsAt: null, endsAt: null, malformed: true };
}

/** Slot payload equality by instant (same time, any ISO format). */
function sameSlotPayload(a, b) {
  if (a === null && b === null) return true;
  if (!a || !b) return false;
  const aStart = parseStrictIsoInstant(a.startsAt);
  const aEnd = parseStrictIsoInstant(a.endsAt);
  const bStart = parseStrictIsoInstant(b.startsAt);
  const bEnd = parseStrictIsoInstant(b.endsAt);
  if (aStart === null || aEnd === null || bStart === null || bEnd === null) {
    return false;
  }
  return aStart === bStart && aEnd === bEnd;
}

/**
 * Round 6: the stored binding for a processed transitionId. New
 * records carry `processedTransitions` written in the applying
 * transaction. Legacy records (pre-round-6) derive the action from
 * the outbox entry the transition enqueued (`customer-hold-<action>`
 * under the transition's dedupe key) — that entry exists for every
 * applied transition — and the alternative slot from the hold's
 * current alternative when the action was 'alternative'. When
 * neither exists the binding is unverifiable and replay fails
 * closed (null).
 */
function transitionBindingFor(state, record, transitionId) {
  const stored = record.processedTransitions?.[transitionId];
  if (stored && typeof stored.action === 'string') {
    return {
      transitionId,
      action: stored.action,
      alternativeSlot: stored.alternativeSlot ?? null,
      slot: stored.slot ?? null,
      toStatus: stored.toStatus ?? null,
      outboxId: stored.outboxId ?? null,
      at: stored.at ?? null,
    };
  }
  const entry = Object.values(state.outbox).find(
    (candidate) => candidate.dedupeKey === `hold-transition:${record.id}:${transitionId}`,
  );
  const match =
    typeof entry?.kind === 'string'
      ? /^customer-hold-(confirm|alternative|cancel)$/.exec(entry.kind)
      : null;
  if (!match) return null;
  const action = match[1];
  return {
    transitionId,
    action,
    alternativeSlot:
      action === 'alternative' && record.hold.alternativeSlot
        ? structuredClone(record.hold.alternativeSlot)
        : null,
    slot: structuredClone(record.hold.slot),
    toStatus: null,
    outboxId: entry.id,
    at: entry.createdAt ?? null,
    legacy: true,
  };
}

function holdDetail(record) {
  return {
    id: record.id,
    quoteId: record.hold.quoteId,
    status: record.hold.status,
    slot: structuredClone(record.hold.slot),
    alternativeSlot: structuredClone(record.hold.alternativeSlot),
    history: structuredClone(record.hold.history),
    gateSnapshot: record.gateSnapshot ? structuredClone(record.gateSnapshot) : null,
    lastGateCheck: record.lastGateCheck ? structuredClone(record.lastGateCheck) : null,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    version: record.version,
  };
}

const RATE_CARD_MONEY_FIELDS = [
  'hourlyRatePence',
  'calloutFeePence',
  'firstHourRatePence',
  'emergencyRatePence',
];

/**
 * Rate-card shape (APEX-011): blank (null/absent) = no price for that
 * item, never a default. Money is integer pence with sane bounds.
 */
export function validateRateCard(rateCard) {
  requireObject(rateCard, 'Rate card');
  rejectForbiddenFields(rateCard, ['accountId', 'webhookUrl', 'apiKey'], 'Rate card');
  const value = {};
  for (const field of RATE_CARD_MONEY_FIELDS) {
    const raw = rateCard[field];
    if (raw === undefined || raw === null) {
      value[field] = null;
    } else if (Number.isInteger(raw) && raw >= 0 && raw <= 100_000_000) {
      value[field] = raw;
    } else {
      fail(
        'RATE_CARD_INVALID',
        `${field} must be a whole number of pence between 0 and 100000000, or blank for no price.`,
        422,
      );
    }
  }
  if (rateCard.calloutPayable === undefined || rateCard.calloutPayable === null) {
    value.calloutPayable = null;
  } else if (typeof rateCard.calloutPayable === 'boolean') {
    value.calloutPayable = rateCard.calloutPayable;
  } else {
    fail('RATE_CARD_INVALID', 'calloutPayable must be true, false or blank.', 422);
  }
  const markup = rateCard.partsMarkupPercent;
  if (markup === undefined || markup === null) {
    value.partsMarkupPercent = null;
  } else if (typeof markup === 'number' && Number.isFinite(markup) && markup >= 0 && markup <= 500) {
    value.partsMarkupPercent = markup;
  } else {
    fail('RATE_CARD_INVALID', 'partsMarkupPercent must be between 0 and 500, or blank.', 422);
  }
  const fixedJobs = rateCard.fixedPriceJobs ?? [];
  if (!Array.isArray(fixedJobs) || fixedJobs.length > 200) {
    fail('RATE_CARD_INVALID', 'fixedPriceJobs must be a list of at most 200 jobs.', 422);
  }
  value.fixedPriceJobs = fixedJobs.map((job, index) => {
    requireObject(job, `Fixed-price job ${index + 1}`);
    const name = cleanString(job.name, {
      label: `Fixed-price job ${index + 1} name`,
      max: 120,
      required: true,
    });
    if (!Number.isInteger(job.pricePence) || job.pricePence < 0 || job.pricePence > 1_000_000_000) {
      fail(
        'RATE_CARD_INVALID',
        `Fixed-price job "${name}" needs a whole number of pence between 0 and 1000000000.`,
        422,
      );
    }
    return { name, pricePence: job.pricePence };
  });
  return value;
}
