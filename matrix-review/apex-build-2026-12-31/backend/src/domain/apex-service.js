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
  transitionHold,
  validateSettings,
} from '../../../core/src/index.js';
import { ApexError } from '../auth/errors.js';
import { hashPassword, validatePassword, verifyPassword } from '../auth/passwords.js';
import { RateLimiter } from '../auth/rate-limit.js';

export const Role = Object.freeze({ OWNER: 'owner', OPERATIVE: 'operative' });
export const MAX_USERS_PER_ACCOUNT = 5; // Apex serves 1-5 operatives.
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

export class ApexService {
  #store;
  #now;
  #scryptParams;
  #loginLimiter;
  #dummyHashPromise = null;

  constructor({
    store,
    now = () => new Date(),
    scryptParams = undefined,
    loginRateLimit = undefined,
  } = {}) {
    if (!store || typeof store.transact !== 'function' || typeof store.read !== 'function') {
      throw new TypeError('ApexService requires a secure store (read/transact).');
    }
    this.#store = store;
    this.#now = now;
    this.#scryptParams = scryptParams;
    this.#loginLimiter = new RateLimiter({
      maxAttempts: 5,
      windowMs: 15 * 60 * 1000,
      ...(loginRateLimit ?? {}),
      now: () => this.#now().getTime(),
    });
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

  async createQuoteRecord(principal, input = {}) {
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
      appointmentAt: cleanString(jobInput.appointmentAt, { label: 'Appointment time', max: 64 }),
      photoFilename: cleanString(jobInput.photoFilename, { label: 'Photo filename', max: 200 }),
    };
    // APEX-029 direction: a missing/invalid appointment never blocks the
    // quote reaching Pending Review, but it is flagged and nothing may
    // create a calendar event or route for it until it is fixed.
    const appointmentValid =
      job.appointmentAt !== null && !Number.isNaN(Date.parse(job.appointmentAt));
    if (!Array.isArray(input.lines)) {
      fail('INVALID_INPUT', 'Quote lines must be a list.', 422);
    }
    const id = `qte_${randomUUID()}`;
    let quote;
    try {
      quote = createQuote({ id, customerId: null, lines: input.lines });
    } catch (error) {
      fail('QUOTE_INVALID', error.message, 422);
    }
    const at = this.#nowIso();
    return this.#store.transact((state) => {
      const record = {
        id,
        accountId: principal.accountId,
        createdBy: principal.userId,
        customer,
        job,
        appointmentValid,
        quote: structuredClone(quote),
        decisionState: structuredClone(createDecisionState({ quoteId: id })),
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
      return { quote: quoteDetail(record) };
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

  async getQuote(principal, quoteId) {
    return this.#store.read((state) => ({
      quote: quoteDetail(this.#ownQuote(state, principal, quoteId)),
    }));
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
        revised = createQuote({ id: record.id, customerId: null, lines: input.lines });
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
      return { quote: quoteDetail(record) };
    });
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
    const cleanNote = cleanString(note, { label: 'Change note', max: 1000 });
    const at = this.#nowIso();
    const outcome = await this.#store.transact((state) => {
      const record = this.#ownQuote(state, principal, quoteId);
      const result = applyDecision(record.decisionState, {
        decisionId,
        type,
        quote: record.quote,
        note: cleanNote,
        at,
      });
      if (result.blocked) {
        // Blocked: nothing persisted, decisionId not consumed (core
        // guarantee), so fixing the price and retrying the same key works.
        return {
          blocked: true,
          code: result.code ?? 'DECISION_BLOCKED',
          reason: result.reason,
          issues: result.issues ?? [],
          quote: quoteDetail(record),
        };
      }
      if (result.duplicate) {
        return { duplicate: true, reason: result.reason, quote: quoteDetail(record) };
      }
      record.decisionState = structuredClone(result.state);
      record.quote = { ...record.quote, status: result.state.status };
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
            template: 'quote-approved',
            totalPence: record.quote.totalPence,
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
        quote: quoteDetail(record),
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
    rejectForbiddenFields(input, ['accountId', 'status'], 'Hold');
    const at = this.#nowIso();
    return this.#store.transact((state) => {
      const quote = this.#ownQuote(state, principal, input.quoteId);
      const id = `hold_${randomUUID()}`;
      let hold;
      try {
        hold = createHold({ id, quoteId: quote.id, slot: input.slot });
      } catch (error) {
        fail('HOLD_INVALID', error.message, 422);
      }
      const record = {
        id,
        accountId: principal.accountId,
        createdBy: principal.userId,
        hold: structuredClone(hold),
        processedTransitionIds: [],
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
      return { hold: holdDetail(record) };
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
    rejectForbiddenFields(input, ['accountId', 'status'], 'Hold decision');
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
        return {
          duplicate: true,
          reason: 'That hold decision was already processed; no duplicate customer send.',
          hold: holdDetail(record),
        };
      }
      const result = transitionHold(record.hold, { action, alternativeSlot, at });
      if (result.blocked) {
        return {
          blocked: true,
          code: result.code ?? 'HOLD_BLOCKED',
          reason: result.reason,
          hold: holdDetail(record),
        };
      }
      if (result.duplicate) {
        return { duplicate: true, reason: result.reason, hold: holdDetail(record) };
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
        hold: holdDetail(record),
        customerSend: { outboxId, status: 'pending' },
      };
    });
    if (outcome.blocked) fail(outcome.code, outcome.reason, 409);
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
    appointmentValid: record.appointmentValid,
    isPriceComplete: record.quote.isPriceComplete,
    totalPence: record.quote.totalPence,
    priceIssues: structuredClone(record.quote.priceIssues),
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    version: record.version,
  };
}

function quoteDetail(record) {
  return {
    ...quoteListItem(record),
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

function holdDetail(record) {
  return {
    id: record.id,
    quoteId: record.hold.quoteId,
    status: record.hold.status,
    slot: structuredClone(record.hold.slot),
    alternativeSlot: structuredClone(record.hold.alternativeSlot),
    history: structuredClone(record.hold.history),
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
