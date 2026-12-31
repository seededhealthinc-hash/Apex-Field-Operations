/**
 * Secure persistence (APEX-014/016) — local slice.
 *
 * One versioned state document, mutated only through serialised
 * transactions: the mutator runs against a deep clone, and the clone
 * becomes the state (and is persisted) only if the mutator returns.
 * A throwing mutator changes nothing. Serialisation is what makes a
 * double-tapped Approve safe even when both requests arrive together:
 * the second transaction sees the first one's committed decision state
 * and outbox entry, so exactly one customer send is ever enqueued.
 *
 * Two backends behind the same interface:
 *  - MemoryStore: explicit development/test only.
 *  - EncryptedFileStore: AES-256-GCM encrypted JSON file, atomic
 *    tmp+rename writes, 0600 file / 0700 directory, fsync before rename.
 *    Plaintext persistence is never offered. A corrupt file or wrong key
 *    fails closed at load and is never overwritten.
 *
 * Production posture (fail closed, same rules as feature-flags.js):
 * omitted environment resolves production-safe; production requires an
 * encrypted file + key; a file path without a key is refused in every
 * environment; memory storage is refused in production.
 *
 * Honest scope: this is a single-process store for local/pilot use.
 * Multi-instance production needs a transactional database (design doc:
 * Postgres, row locks / unique constraints on the same keys). The
 * service layer only uses read()/transact(), so the swap is contained.
 */
import {
  createCipheriv,
  createDecipheriv,
  randomBytes,
} from 'node:crypto';
import { chmod, mkdir, open, readFile, rename, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { ApexError } from '../auth/errors.js';
import {
  Environment,
  resolveEffectiveEnvironment,
} from '../feature-flags.js';

export const STATE_SCHEMA_VERSION = 1;
const ENVELOPE_FORMAT = 'apex-encrypted-state';
const ENVELOPE_VERSION = 1;
const AAD = Buffer.from(`${ENVELOPE_FORMAT}:v${ENVELOPE_VERSION}:schema${STATE_SCHEMA_VERSION}`);

export function emptyState() {
  return {
    schemaVersion: STATE_SCHEMA_VERSION,
    revision: 0,
    accounts: {},
    users: {},
    userIdByEmail: {},
    invites: {},
    sessions: {},
    quotes: {},
    holds: {},
    settingsByAccount: {},
    rateCardsByAccount: {},
    outbox: {},
    dispatches: {},
    audit: [],
  };
}

const COLLECTIONS = [
  'accounts',
  'users',
  'userIdByEmail',
  'invites',
  'sessions',
  'quotes',
  'holds',
  'settingsByAccount',
  'rateCardsByAccount',
  'outbox',
  'dispatches',
];

export function validateState(state) {
  const fail = (message) => {
    throw new ApexError('STATE_CORRUPT', `Persisted Apex state is invalid: ${message}`, {
      status: 500,
    });
  };
  if (state === null || typeof state !== 'object' || Array.isArray(state)) {
    fail('not an object.');
  }
  if (state.schemaVersion !== STATE_SCHEMA_VERSION) {
    fail(`schemaVersion ${String(state.schemaVersion)} is not supported.`);
  }
  if (!Number.isInteger(state.revision) || state.revision < 0) {
    fail('revision is not a non-negative integer.');
  }
  // Forward migration within schema v1: state written before the
  // dispatch slice has no dispatches collection; default it empty
  // rather than refusing to load a valid encrypted state.
  if (state.dispatches === undefined) state.dispatches = {};
  for (const name of COLLECTIONS) {
    const value = state[name];
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      fail(`collection "${name}" is missing or malformed.`);
    }
  }
  if (!Array.isArray(state.audit)) fail('audit log is missing or malformed.');
  return state;
}

/**
 * Reject degenerate keys (all-zero, one repeated byte, a passphrase
 * padded to length): a real random 32-byte key has many distinct bytes.
 * Round 2 (APEX-014): weak secrets fail closed at startup.
 */
function assertStrongKey(key) {
  if (new Set(key).size < 12) {
    throw new ApexError(
      'WEAK_ENCRYPTION_KEY',
      'APEX_DATA_ENCRYPTION_KEY is too weak: generate 32 random bytes (base64 or hex), not a repeated or padded value.',
      { status: 500 },
    );
  }
  return key;
}

/** Parse a 32-byte key given as base64, base64url or hex. Never logged. */
export function parseEncryptionKey(raw) {
  if (Buffer.isBuffer(raw)) {
    if (raw.length !== 32) {
      throw new ApexError('INVALID_ENCRYPTION_KEY', 'Encryption key must be 32 bytes.', {
        status: 500,
      });
    }
    return assertStrongKey(Buffer.from(raw));
  }
  if (typeof raw !== 'string' || raw.trim() === '') {
    throw new ApexError(
      'ENCRYPTION_KEY_REQUIRED',
      'APEX_DATA_ENCRYPTION_KEY is required for encrypted persistence (32 bytes, base64 or hex).',
      { status: 500 },
    );
  }
  const value = raw.trim();
  let key = null;
  if (/^[0-9a-fA-F]{64}$/.test(value)) key = Buffer.from(value, 'hex');
  else if (/^[A-Za-z0-9+/=_-]+$/.test(value)) key = Buffer.from(value, 'base64url');
  if (!key || key.length !== 32) {
    throw new ApexError(
      'INVALID_ENCRYPTION_KEY',
      'APEX_DATA_ENCRYPTION_KEY must decode to exactly 32 bytes (base64 or hex).',
      { status: 500 },
    );
  }
  return assertStrongKey(key);
}

export function encryptState(state, key) {
  validateState(state);
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(AAD);
  const ciphertext = Buffer.concat([
    cipher.update(JSON.stringify(state), 'utf8'),
    cipher.final(),
  ]);
  return JSON.stringify({
    format: ENVELOPE_FORMAT,
    version: ENVELOPE_VERSION,
    algorithm: 'aes-256-gcm',
    iv: iv.toString('base64url'),
    tag: cipher.getAuthTag().toString('base64url'),
    ciphertext: ciphertext.toString('base64url'),
  });
}

export function decryptState(envelopeText, key) {
  const fail = () => {
    throw new ApexError(
      'STATE_DECRYPT_FAILED',
      'Persisted Apex state could not be decrypted or verified. Refusing to start from an empty state; check APEX_DATA_ENCRYPTION_KEY and restore from backup if needed.',
      { status: 500 },
    );
  };
  let envelope;
  try {
    envelope = JSON.parse(envelopeText);
  } catch {
    fail();
  }
  if (
    envelope === null ||
    typeof envelope !== 'object' ||
    envelope.format !== ENVELOPE_FORMAT ||
    envelope.version !== ENVELOPE_VERSION ||
    envelope.algorithm !== 'aes-256-gcm' ||
    typeof envelope.iv !== 'string' ||
    typeof envelope.tag !== 'string' ||
    typeof envelope.ciphertext !== 'string'
  ) {
    fail();
  }
  let plaintext;
  try {
    const decipher = createDecipheriv(
      'aes-256-gcm',
      key,
      Buffer.from(envelope.iv, 'base64url'),
    );
    decipher.setAAD(AAD);
    decipher.setAuthTag(Buffer.from(envelope.tag, 'base64url'));
    plaintext = Buffer.concat([
      decipher.update(Buffer.from(envelope.ciphertext, 'base64url')),
      decipher.final(),
    ]).toString('utf8');
  } catch {
    fail();
  }
  let state;
  try {
    state = JSON.parse(plaintext);
  } catch {
    fail();
  }
  return validateState(state);
}

class BaseStore {
  #state;
  #queue = Promise.resolve();

  constructor(initialState) {
    this.#state = validateState(structuredClone(initialState));
  }

  get revision() {
    return this.#state.revision;
  }

  /** Read a deep-cloned snapshot; callers can never mutate stored state. */
  read(reader = (state) => state) {
    return reader(structuredClone(this.#state));
  }

  /**
   * Serialised transaction. `mutator(draft)` may return a result; the
   * draft commits (revision + 1, persisted) only on success.
   */
  transact(mutator) {
    const run = async () => {
      const draft = structuredClone(this.#state);
      const result = await mutator(draft);
      validateState(draft);
      if (JSON.stringify(draft) === JSON.stringify(this.#state)) {
        // No-op transaction (duplicate/blocked decision, idempotent
        // replay): no revision bump, no file rewrite.
        return structuredClone(result);
      }
      draft.revision = this.#state.revision + 1;
      await this._persist(draft);
      this.#state = draft;
      return structuredClone(result);
    };
    const outcome = this.#queue.then(run, run);
    // Keep the queue alive after a failed transaction without leaking
    // the failure into the next one.
    this.#queue = outcome.then(
      () => undefined,
      () => undefined,
    );
    return outcome;
  }

  async _persist(_state) {}
}

export class MemoryStore extends BaseStore {
  // Explicit marker the service checks in production (round 2).
  persistentEncrypted = false;

  constructor(initialState = emptyState(), { environment } = {}) {
    if (
      environment !== undefined &&
      resolveEffectiveEnvironment({ environment }) === Environment.PRODUCTION
    ) {
      throw new ApexError(
        'SECURE_STORE_REQUIRED_IN_PRODUCTION',
        'In-memory state is refused in production; use encrypted file persistence.',
        { status: 500 },
      );
    }
    super(initialState);
  }
}

export class EncryptedFileStore extends BaseStore {
  persistentEncrypted = true;
  #filePath;
  #key;

  constructor(filePath, key, initialState) {
    super(initialState);
    this.#filePath = filePath;
    this.#key = key;
  }

  get filePath() {
    return this.#filePath;
  }

  static async open(options = {}) {
    for (const key of Object.keys(options ?? {})) {
      if (!['filePath', 'encryptionKey'].includes(key)) {
        throw new ApexError(
          'UNSAFE_CONFIGURATION',
          `Unknown EncryptedFileStore option "${key}"; refusing to ignore configuration.`,
          { status: 500 },
        );
      }
    }
    const { filePath, encryptionKey } = options ?? {};
    if (typeof filePath !== 'string' || filePath.trim() === '') {
      throw new ApexError('STATE_PATH_REQUIRED', 'A state file path is required.', {
        status: 500,
      });
    }
    const key = parseEncryptionKey(encryptionKey);
    const resolved = path.resolve(filePath);
    let initialState;
    try {
      const existing = await readFile(resolved, 'utf8');
      // Any existing file must decrypt and validate; never silently
      // replace unreadable state with an empty one.
      initialState = decryptState(existing, key);
    } catch (error) {
      if (error && error.code === 'ENOENT') {
        initialState = emptyState();
      } else {
        throw error;
      }
    }
    const store = new EncryptedFileStore(resolved, key, initialState);
    if (initialState.revision === 0) {
      // Create the file eagerly so path/permission problems surface at
      // startup, not on the first customer decision.
      await store._persist(initialState);
    }
    return store;
  }

  async _persist(state) {
    const directory = path.dirname(this.#filePath);
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await chmod(directory, 0o700).catch(() => undefined);
    const tmpPath = `${this.#filePath}.tmp-${process.pid}-${randomBytes(6).toString('hex')}`;
    const envelope = encryptState(state, this.#key);
    let handle;
    try {
      handle = await open(tmpPath, 'wx', 0o600);
      await handle.writeFile(envelope, 'utf8');
      await handle.sync();
      await handle.close();
      handle = undefined;
      await rename(tmpPath, this.#filePath);
      await chmod(this.#filePath, 0o600);
      // fsync the directory so the rename itself is durable.
      const dirHandle = await open(directory, 'r').catch(() => null);
      if (dirHandle) {
        await dirHandle.sync().catch(() => undefined);
        await dirHandle.close();
      }
    } catch (error) {
      if (handle) await handle.close().catch(() => undefined);
      await rm(tmpPath, { force: true }).catch(() => undefined);
      throw error;
    }
  }

  async fileMode() {
    const info = await stat(this.#filePath);
    return info.mode & 0o777;
  }
}

/**
 * Environment-aware factory. Fails closed:
 *  - production (incl. omitted/unknown-safe resolution): encrypted file
 *    + key required; memory storage refused.
 *  - development/test: memory allowed only when explicitly requested
 *    (no filePath); a filePath always requires a key.
 */
export async function createSecureStore(options = {}) {
  for (const key of Object.keys(options ?? {})) {
    if (!['environment', 'filePath', 'encryptionKey'].includes(key)) {
      throw new ApexError(
        'UNSAFE_CONFIGURATION',
        `Unknown secure-store option "${key}"; refusing to ignore configuration.`,
        { status: 500 },
      );
    }
  }
  const {
    environment,
    filePath = null,
    encryptionKey = process.env.APEX_DATA_ENCRYPTION_KEY,
  } = options ?? {};
  const effective = resolveEffectiveEnvironment({ environment });
  if (effective === Environment.PRODUCTION) {
    if (!filePath) {
      throw new ApexError(
        'SECURE_STORE_REQUIRED_IN_PRODUCTION',
        'Production requires encrypted file persistence (APEX_STATE_FILE + APEX_DATA_ENCRYPTION_KEY); in-memory state is refused.',
        { status: 500 },
      );
    }
    return EncryptedFileStore.open({ filePath, encryptionKey });
  }
  if (filePath) {
    return EncryptedFileStore.open({ filePath, encryptionKey });
  }
  return new MemoryStore();
}
