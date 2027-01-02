/**
 * Password hashing (APEX-014). scrypt from node:crypto — zero dependencies.
 *
 * Stored format: apex-scrypt$v1$N$r$p$<salt b64url>$<derived key b64url>
 * Plaintext passwords are never stored, logged or returned. Verification
 * re-derives with the stored parameters and compares in constant time.
 * Stored parameters are bounds-checked before use so a tampered record
 * cannot turn verification into a CPU/memory denial of service.
 */
import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { ApexError } from './errors.js';

const scryptAsync = promisify(scrypt);

export const PASSWORD_POLICY = Object.freeze({
  minLength: 12,
  maxLength: 128,
});

export const DEFAULT_SCRYPT_PARAMS = Object.freeze({
  N: 32768,
  r: 8,
  p: 1,
  keyLength: 64,
  saltLength: 16,
});

// Bounds accepted from a stored record (and from configuration).
const PARAM_BOUNDS = Object.freeze({
  N: [16384, 65536],
  r: [8, 16],
  p: [1, 4],
  keyLength: [32, 64],
  saltLength: [16, 32],
});

export function validateScryptParams(params = {}) {
  if (params === null || typeof params !== 'object' || Array.isArray(params)) {
    throw new ApexError('INVALID_SCRYPT_PARAMS', 'scrypt parameters must be an object.', {
      status: 500,
    });
  }
  for (const key of Object.keys(params)) {
    if (!Object.hasOwn(PARAM_BOUNDS, key)) {
      throw new ApexError(
        'INVALID_SCRYPT_PARAMS',
        `Unknown scrypt parameter "${key}"; refusing to ignore configuration.`,
        { status: 500 },
      );
    }
  }
  const merged = { ...DEFAULT_SCRYPT_PARAMS, ...params };
  for (const [name, [min, max]] of Object.entries(PARAM_BOUNDS)) {
    const value = merged[name];
    if (!Number.isInteger(value) || value < min || value > max) {
      throw new ApexError(
        'INVALID_SCRYPT_PARAMS',
        `scrypt parameter ${name} must be an integer between ${min} and ${max}.`,
        { status: 500 },
      );
    }
  }
  if ((merged.N & (merged.N - 1)) !== 0) {
    throw new ApexError('INVALID_SCRYPT_PARAMS', 'scrypt N must be a power of two.', {
      status: 500,
    });
  }
  return Object.freeze(merged);
}

export function validatePassword(password, { email = null } = {}) {
  if (typeof password !== 'string') {
    throw new ApexError('PASSWORD_INVALID', 'Enter a password.', { status: 422 });
  }
  if (password.length < PASSWORD_POLICY.minLength) {
    throw new ApexError(
      'PASSWORD_TOO_SHORT',
      `Use a password of at least ${PASSWORD_POLICY.minLength} characters. A short phrase you can remember works well.`,
      { status: 422 },
    );
  }
  if (password.length > PASSWORD_POLICY.maxLength) {
    throw new ApexError(
      'PASSWORD_TOO_LONG',
      `Use a password of at most ${PASSWORD_POLICY.maxLength} characters.`,
      { status: 422 },
    );
  }
  if (/[\u0000-\u001f\u007f]/.test(password)) {
    throw new ApexError('PASSWORD_INVALID', 'The password contains unsupported characters.', {
      status: 422,
    });
  }
  const localPart =
    typeof email === 'string' && email.includes('@')
      ? email.split('@')[0].toLowerCase()
      : null;
  if (localPart && localPart.length >= 4 && password.toLowerCase() === localPart) {
    throw new ApexError(
      'PASSWORD_TOO_WEAK',
      'Do not use the first part of your email address as your password.',
      { status: 422 },
    );
  }
  return true;
}

async function derive(password, salt, params) {
  return scryptAsync(password, salt, params.keyLength, {
    N: params.N,
    r: params.r,
    p: params.p,
    // 128 * N * r bytes plus headroom; Node's 32MB default is too small
    // for N=32768, r=8.
    maxmem: 128 * params.N * params.r + 32 * 1024 * 1024,
  });
}

export async function hashPassword(password, { params, email = null } = {}) {
  validatePassword(password, { email });
  const effective = validateScryptParams(params);
  const salt = randomBytes(effective.saltLength);
  const key = await derive(password, salt, effective);
  return [
    'apex-scrypt',
    'v1',
    effective.N,
    effective.r,
    effective.p,
    salt.toString('base64url'),
    key.toString('base64url'),
  ].join('$');
}

function parseStoredHash(stored) {
  if (typeof stored !== 'string' || stored.length > 512) return null;
  const parts = stored.split('$');
  if (parts.length !== 7 || parts[0] !== 'apex-scrypt' || parts[1] !== 'v1') return null;
  const [N, r, p] = parts.slice(2, 5).map(Number);
  let salt;
  let key;
  try {
    salt = Buffer.from(parts[5], 'base64url');
    key = Buffer.from(parts[6], 'base64url');
  } catch {
    return null;
  }
  try {
    validateScryptParams({ N, r, p, keyLength: key.length, saltLength: salt.length });
  } catch {
    return null;
  }
  // Reject non-canonical encodings (e.g. padded/truncated lookalikes).
  if (salt.toString('base64url') !== parts[5] || key.toString('base64url') !== parts[6]) {
    return null;
  }
  return { params: { N, r, p, keyLength: key.length, saltLength: salt.length }, salt, key };
}

/**
 * Constant-time verification. Returns false (never throws) for a wrong
 * password or a malformed/tampered stored record.
 */
export async function verifyPassword(password, stored) {
  if (typeof password !== 'string' || password.length > PASSWORD_POLICY.maxLength) {
    return false;
  }
  const parsed = parseStoredHash(stored);
  if (!parsed) return false;
  const candidate = await derive(password, parsed.salt, parsed.params);
  return candidate.length === parsed.key.length && timingSafeEqual(candidate, parsed.key);
}
