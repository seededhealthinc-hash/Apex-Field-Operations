import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  ApexService,
  EncryptedFileStore,
  MemoryStore,
  createSecureStore,
  decryptState,
  emptyState,
  encryptState,
  hashPassword,
  parseEncryptionKey,
  verifyPassword,
} from '../src/index.js';

const FAST_SCRYPT = { N: 16384 };
const OWNER = {
  businessName: 'Test Plumbing Ltd',
  displayName: 'Test Owner',
  email: 'Owner@Example.co.uk',
  password: 'correct horse battery staple',
};

function makeService(options = {}) {
  const store = options.store ?? new MemoryStore();
  const service = new ApexService({ store, scryptParams: FAST_SCRYPT, ...options.service });
  return { store, service };
}

async function provision(service, overrides = {}) {
  return service.provisionAccount({ ...OWNER, ...overrides });
}

async function principalFor(service, result) {
  const principal = await service.authenticate(result.session.token);
  assert.ok(principal, 'session should authenticate');
  return principal;
}

function validSettings() {
  return {
    serviceArea: { outwardPostcodes: ['SW6'] },
    schedule: { workingDays: [1, 2, 3, 4, 5], startTime: '08:00', endTime: '17:00' },
    capacity: { maxJobsPerDay: 4, maxOperatives: 2 },
    autoConfirmEnabled: false,
  };
}

function quoteInput(overrides = {}) {
  return {
    customer: { name: 'Customer One', email: 'customer@example.co.uk', phone: '07000000000' },
    job: { trade: 'Plumbing', summary: 'Fix the tap', sitePostcode: 'SW6', siteAddress: '1 Test Street' },
    lines: [{ description: 'Labour', quantity: 1, ratePence: 5000 }],
    ...overrides,
  };
}

test('passwords are scrypt-hashed, salted and verified in constant time shape', async () => {
  const first = await hashPassword('correct horse battery staple', { params: FAST_SCRYPT });
  const second = await hashPassword('correct horse battery staple', { params: FAST_SCRYPT });
  assert.match(first, /^apex-scrypt\$v1\$16384\$8\$1\$/);
  assert.notEqual(first, second, 'salts must differ');
  assert.ok(!first.includes('correct horse'));
  assert.equal(await verifyPassword('correct horse battery staple', first), true);
  assert.equal(await verifyPassword('wrong horse battery staple', first), false);
  // Tampered / malformed stored records fail closed, never throw.
  assert.equal(await verifyPassword('correct horse battery staple', 'garbage'), false);
  assert.equal(await verifyPassword('correct horse battery staple', first.replace('16384', '999999999')), false);
  assert.equal(await verifyPassword('correct horse battery staple', null), false);
  await assert.rejects(() => hashPassword('short'), /at least 12/);
  await assert.rejects(
    () => hashPassword('testowner123', { email: 'testowner123@example.co.uk' }),
    /first part of your email/,
  );
});

test('provision + login: normalised email, generic credential errors, hashed session at rest', async () => {
  const { store, service } = makeService();
  const created = await provision(service);
  assert.equal(created.user.email, 'owner@example.co.uk');
  assert.equal(created.user.role, 'owner');

  const state = store.read();
  const storedUser = Object.values(state.users)[0];
  assert.ok(!JSON.stringify(state).includes(OWNER.password), 'plaintext password must never persist');
  assert.ok(!JSON.stringify(state).includes(created.session.token), 'raw session token must never persist');
  assert.match(storedUser.passwordHash, /^apex-scrypt\$/);

  const loggedIn = await service.login({ email: ' OWNER@example.co.uk ', password: OWNER.password });
  assert.equal(loggedIn.user.id, created.user.id);
  assert.notEqual(loggedIn.session.token, created.session.token, 'login mints a fresh token');

  const wrongPassword = await service
    .login({ email: OWNER.email, password: 'wrong horse battery staple' })
    .catch((error) => error);
  const unknownEmail = await service
    .login({ email: 'nobody@example.co.uk', password: 'wrong horse battery staple' })
    .catch((error) => error);
  assert.equal(wrongPassword.code, 'INVALID_CREDENTIALS');
  assert.equal(unknownEmail.code, 'INVALID_CREDENTIALS');
  assert.equal(wrongPassword.message, unknownEmail.message, 'no account enumeration via message');

  await assert.rejects(() => provision(service), /cannot be registered/);
});

test('login rate limiting locks after repeated failures and clears on success', async () => {
  const { service } = makeService({
    service: { loginRateLimit: { maxAttempts: 3, windowMs: 60000 } },
  });
  await provision(service);
  for (let attempt = 0; attempt < 3; attempt += 1) {
    await assert.rejects(
      () => service.login({ email: OWNER.email, password: 'wrong horse battery staple', ip: '10.0.0.1' }),
      /incorrect/,
    );
  }
  await assert.rejects(
    () => service.login({ email: OWNER.email, password: OWNER.password, ip: '10.0.0.1' }),
    (error) => error.code === 'RATE_LIMITED' && error.status === 429 && error.retryAfterSeconds > 0,
  );
  // A different source is not locked out by the attacker's attempts.
  const ok = await service.login({ email: OWNER.email, password: OWNER.password, ip: '10.0.0.2' });
  assert.ok(ok.session.token);
});

test('sessions expire (idle + absolute), revoke, cap per user, and die on password change', async () => {
  let now = new Date('2026-12-31T09:00:00Z');
  const { service } = makeService({ service: { now: () => now } });
  const created = await provision(service);
  assert.ok(await service.authenticate(created.session.token));

  now = new Date(now.getTime() + 49 * 60 * 60 * 1000); // past 48h idle
  assert.equal(await service.authenticate(created.session.token), null);

  now = new Date('2026-12-31T09:00:00Z');
  const second = await service.login({ email: OWNER.email, password: OWNER.password });
  now = new Date(now.getTime() + 15 * 24 * 60 * 60 * 1000); // past 14d absolute
  assert.equal(await service.authenticate(second.session.token), null);

  now = new Date('2027-01-20T09:00:00Z');
  const third = await service.login({ email: OWNER.email, password: OWNER.password });
  const principal = await principalFor(service, third);
  const changed = await service.changePassword(principal, {
    currentPassword: OWNER.password,
    newPassword: 'a brand new passphrase',
  });
  assert.equal(await service.authenticate(third.session.token), null, 'old session revoked');
  assert.ok(await service.authenticate(changed.session.token), 'fresh session issued');
  await assert.rejects(
    () => service.login({ email: OWNER.email, password: OWNER.password }),
    /incorrect/,
  );
  assert.ok(
    await service.login({ email: OWNER.email, password: 'a brand new passphrase' }),
  );

  const toRevoke = await service.login({ email: OWNER.email, password: 'a brand new passphrase' });
  await service.logout(toRevoke.session.token);
  assert.equal(await service.authenticate(toRevoke.session.token), null);
  assert.deepEqual(await service.logout('apex_sess_not-a-real-token'), { revoked: false });
});

test('invites: owner-only, single-use, expiring, 1-5 user cap, operative role gates', async () => {
  let now = new Date('2026-12-31T09:00:00Z');
  const { service } = makeService({ service: { now: () => now } });
  const owner = await provision(service);
  const ownerPrincipal = await principalFor(service, owner);

  const invite = await service.createInvite(ownerPrincipal, {
    email: 'Operative@Example.co.uk',
    displayName: 'Op One',
  });
  assert.ok(invite.inviteToken.startsWith('apex_invite_'));
  const joined = await service.acceptInvite({
    inviteToken: invite.inviteToken,
    password: 'operative passphrase one',
  });
  assert.equal(joined.user.role, 'operative');
  assert.equal(joined.account.id, owner.account.id);
  await assert.rejects(
    () => service.acceptInvite({ inviteToken: invite.inviteToken, password: 'operative passphrase one' }),
    /not valid/,
    'invite is single-use',
  );

  const operativePrincipal = await principalFor(service, joined);
  await assert.rejects(() => service.saveSettings(operativePrincipal, validSettings()), /owner/);
  await assert.rejects(() => service.saveRateCard(operativePrincipal, {}), /owner/);
  await assert.rejects(
    () => service.createInvite(operativePrincipal, { email: 'x@example.co.uk', displayName: 'X' }),
    /owner/,
  );
  // Operatives can still work quotes/decisions.
  const quote = await service.createQuoteRecord(operativePrincipal, quoteInput());
  assert.equal(quote.quote.status, 'Pending Review');

  const expiring = await service.createInvite(ownerPrincipal, {
    email: 'late@example.co.uk',
    displayName: 'Late',
  });
  now = new Date(now.getTime() + 73 * 60 * 60 * 1000);
  await assert.rejects(
    () => service.acceptInvite({ inviteToken: expiring.inviteToken, password: 'late passphrase here' }),
    /not valid/,
  );

  // Fill to the 5-person cap (owner + operative + 3 invites), then refuse.
  now = new Date('2027-01-05T09:00:00Z');
  for (const name of ['two', 'three', 'four']) {
    await service.createInvite(ownerPrincipal, {
      email: `${name}@example.co.uk`,
      displayName: name,
    });
  }
  await assert.rejects(
    () => service.createInvite(ownerPrincipal, { email: 'six@example.co.uk', displayName: 'Six' }),
    /up to 5 people/,
  );
});

test('ownership: another account cannot see, decide, or enumerate records', async () => {
  const { service } = makeService();
  const alice = await provision(service);
  const bob = await provision(service, {
    businessName: 'Bob Heating',
    email: 'bob@example.co.uk',
    displayName: 'Bob',
  });
  const alicePrincipal = await principalFor(service, alice);
  const bobPrincipal = await principalFor(service, bob);

  const { quote } = await service.createQuoteRecord(alicePrincipal, quoteInput());
  const hold = await service.createHoldRecord(alicePrincipal, {
    quoteId: quote.id,
    slot: { startsAt: '2027-01-06T09:00:00Z', endsAt: '2027-01-06T10:00:00Z' },
  });
  await service.saveSettings(alicePrincipal, validSettings());
  await service.saveRateCard(alicePrincipal, { hourlyRatePence: 6000 });

  for (const attempt of [
    () => service.getQuote(bobPrincipal, quote.id),
    () => service.decideQuote(bobPrincipal, quote.id, { decisionId: 'dec_bob_12345', type: 'approve' }),
    () => service.reviseQuoteLines(bobPrincipal, quote.id, { lines: [] }),
    () => service.transitionHoldRecord(bobPrincipal, hold.hold.id, { transitionId: 'hold_bob_123', action: 'confirm' }),
    () => service.createHoldRecord(bobPrincipal, { quoteId: quote.id, slot: { startsAt: '2027-01-07T09:00:00Z', endsAt: '2027-01-07T10:00:00Z' } }),
  ]) {
    await assert.rejects(attempt, (error) => error.code === 'NOT_FOUND' && error.status === 404);
  }
  assert.deepEqual((await service.listQuotes(bobPrincipal)).quotes, []);
  assert.deepEqual((await service.listHolds(bobPrincipal)).holds, []);
  assert.deepEqual((await service.listOutbox(bobPrincipal)).outbox, []);
  assert.equal((await service.getSettings(bobPrincipal)).settings, null);
  assert.equal((await service.getRateCard(bobPrincipal)).rateCard, null);
  // Alice's quote is untouched by Bob's attempts.
  assert.equal((await service.getQuote(alicePrincipal, quote.id)).quote.status, 'Pending Review');
});

test('client-supplied account/status/total/webhook fields are rejected, never trusted', async () => {
  const { service } = makeService();
  const owner = await provision(service);
  const principal = await principalFor(service, owner);
  for (const poisoned of [
    { ...quoteInput(), accountId: 'acct_someone_else' },
    { ...quoteInput(), status: 'Approved' },
    { ...quoteInput(), totalPence: 1 },
    { ...quoteInput(), webhookUrl: 'https://example.invalid/hook' },
  ]) {
    await assert.rejects(() => service.createQuoteRecord(principal, poisoned), /server sets it/);
  }
  const { quote } = await service.createQuoteRecord(principal, quoteInput());
  await assert.rejects(
    () => service.decideQuote(principal, quote.id, { decisionId: 'dec_12345678', type: 'approve', quote: { id: quote.id } }),
    /server sets it/,
  );
  await assert.rejects(
    () => service.saveSettings(principal, { ...validSettings(), webhookUrl: 'https://example.invalid' }),
    /server sets it/,
  );
});

test('APEX-016 persisted decisions: approve once, duplicates safe, change/reject send nothing', async () => {
  const { service } = makeService();
  const owner = await provision(service);
  const principal = await principalFor(service, owner);

  const { quote } = await service.createQuoteRecord(principal, quoteInput());
  const approved = await service.decideQuote(principal, quote.id, {
    decisionId: 'dec_tap_0001',
    type: 'approve',
    reviewedVersion: quote.quoteVersion,
  });
  assert.equal(approved.applied, true);
  assert.equal(approved.quote.status, 'Approved');
  assert.equal(approved.customerSend.status, 'pending', 'enqueued honestly, not claimed sent');

  const replay = await service.decideQuote(principal, quote.id, {
    decisionId: 'dec_tap_0001',
    type: 'approve',
  });
  assert.equal(replay.duplicate, true);
  const doubleTap = await service.decideQuote(principal, quote.id, {
    decisionId: 'dec_tap_0002',
    type: 'approve',
  });
  assert.equal(doubleTap.duplicate, true, 'fresh key, same outcome: still no second send');
  await assert.rejects(
    () => service.decideQuote(principal, quote.id, { decisionId: 'dec_tap_0003', type: 'reject' }),
    (error) => error.status === 409,
  );
  assert.equal((await service.listOutbox(principal)).outbox.length, 1, 'exactly one customer send');

  const { quote: changeQuote } = await service.createQuoteRecord(principal, quoteInput());
  const changed = await service.decideQuote(principal, changeQuote.id, {
    decisionId: 'dec_change_1',
    type: 'change',
    note: 'Add the parts cost',
  });
  assert.equal(changed.applied, true);
  assert.equal(changed.customerSend, null, 'needs-a-change sends the customer nothing');
  const revised = await service.reviseQuoteLines(principal, changeQuote.id, {
    lines: [
      { description: 'Labour', quantity: 1, ratePence: 5000 },
      { description: 'Parts', quantity: 1, ratePence: 2500 },
    ],
  });
  assert.equal(revised.quote.status, 'Pending Review');
  assert.equal(revised.quote.totalPence, 7500);
  // Round 2: revision stales the earlier review; a fresh review of the
  // new version is required before approval.
  await service.getQuote(principal, changeQuote.id);
  const approvedAfterChange = await service.decideQuote(principal, changeQuote.id, {
    decisionId: 'dec_change_2',
    type: 'approve',
    reviewedVersion: revised.quote.quoteVersion,
  });
  assert.equal(approvedAfterChange.applied, true);

  const { quote: rejectQuote } = await service.createQuoteRecord(principal, quoteInput());
  const rejected = await service.decideQuote(principal, rejectQuote.id, {
    decisionId: 'dec_reject_1',
    type: 'reject',
  });
  assert.equal(rejected.customerSend, null, 'reject sends the customer nothing');
  assert.equal((await service.listOutbox(principal)).outbox.length, 2);
});

test('blocked approval (incomplete price) persists nothing and does not consume the decisionId', async () => {
  const { store, service } = makeService();
  const owner = await provision(service);
  const principal = await principalFor(service, owner);
  const { quote } = await service.createQuoteRecord(
    principal,
    quoteInput({ lines: [{ description: 'Materials', quantity: 1, ratePence: null }] }),
  );
  assert.equal(quote.isPriceComplete, false);
  assert.equal(quote.totalPence, null, 'blank rate = no price, never £0');
  const revisionBefore = store.revision;
  await assert.rejects(
    () => service.decideQuote(principal, quote.id, { decisionId: 'dec_retry_01', type: 'approve', reviewedVersion: quote.quoteVersion }),
    (error) => error.status === 409 && /Materials/.test(error.message),
  );
  assert.equal(store.revision, revisionBefore, 'blocked decision writes nothing');
  assert.equal((await service.listOutbox(principal)).outbox.length, 0);
  await service.reviseQuoteLines(principal, quote.id, {
    lines: [{ description: 'Materials', quantity: 1, ratePence: 3000 }],
  });
  await service.getQuote(principal, quote.id); // fresh review of revised version
  const retried = await service.decideQuote(principal, quote.id, {
    decisionId: 'dec_retry_01',
    type: 'approve',
    reviewedVersion: 2, // revised lines bumped the review version
  });
  assert.equal(retried.applied, true, 'same decisionId works after the price is fixed');
});

test('concurrent double-approve commits exactly one decision and one outbox entry', async () => {
  const { service } = makeService();
  const owner = await provision(service);
  const principal = await principalFor(service, owner);
  const { quote } = await service.createQuoteRecord(principal, quoteInput());
  const results = await Promise.all([
    service.decideQuote(principal, quote.id, { decisionId: 'dec_race_001', type: 'approve', reviewedVersion: quote.quoteVersion }),
    service.decideQuote(principal, quote.id, { decisionId: 'dec_race_002', type: 'approve', reviewedVersion: quote.quoteVersion }),
    service.decideQuote(principal, quote.id, { decisionId: 'dec_race_001', type: 'approve', reviewedVersion: quote.quoteVersion }),
  ]);
  assert.equal(results.filter((r) => r.applied).length, 1);
  assert.equal(results.filter((r) => r.duplicate).length, 2);
  assert.equal((await service.listOutbox(principal)).outbox.length, 1);
});

test('holds persist with idempotent transitions and one customer message each', async () => {
  const { store, service } = makeService();
  const owner = await provision(service);
  const principal = await principalFor(service, owner);
  const { quote } = await service.createQuoteRecord(principal, quoteInput());
  // Round 5: confirm is gate-checked on every path, so this manual
  // hold needs current settings + recorded fresh travel evidence.
  await service.saveSettings(principal, validSettings());
  await store.transact((state) => {
    state.quotes[quote.id].travelEvidence = {
      provider: 'fixture', durationSeconds: 600,
      evaluatedAt: new Date().toISOString(),
    };
  });
  const { hold } = await service.createHoldRecord(principal, {
    quoteId: quote.id,
    slot: { startsAt: '2027-01-06T09:00:00Z', endsAt: '2027-01-06T10:00:00Z' },
  });
  const offered = await service.transitionHoldRecord(principal, hold.id, {
    transitionId: 'hold_tap_001',
    action: 'alternative',
    alternativeSlot: { startsAt: '2027-01-06T11:00:00Z', endsAt: '2027-01-06T12:00:00Z' },
  });
  assert.equal(offered.applied, true);
  const replay = await service.transitionHoldRecord(principal, hold.id, {
    transitionId: 'hold_tap_001',
    action: 'alternative',
    alternativeSlot: { startsAt: '2027-01-06T11:00:00Z', endsAt: '2027-01-06T12:00:00Z' },
  });
  assert.equal(replay.duplicate, true);
  const confirmed = await service.transitionHoldRecord(principal, hold.id, {
    transitionId: 'hold_tap_002',
    action: 'confirm',
  });
  assert.equal(confirmed.hold.status, 'Confirmed');
  assert.equal(confirmed.hold.slot.startsAt, '2027-01-06T11:00:00Z', 'alternative slot booked');
  assert.equal((await service.listOutbox(principal)).outbox.length, 2);
});

test('settings and rate card persist server-side per account; blanks stay blank', async () => {
  const { service } = makeService();
  const owner = await provision(service);
  const principal = await principalFor(service, owner);
  await service.saveSettings(principal, validSettings());
  const saved = await service.saveRateCard(principal, {
    hourlyRatePence: 6000,
    calloutFeePence: null,
    fixedPriceJobs: [{ name: 'Tap washer', pricePence: 4500 }],
  });
  assert.equal(saved.rateCard.hourlyRatePence, 6000);
  assert.equal(saved.rateCard.calloutFeePence, null, 'blank = no price, no default invented');
  assert.equal(saved.rateCard.emergencyRatePence, null);
  await assert.rejects(
    () => service.saveRateCard(principal, { hourlyRatePence: -5 }),
    /whole number of pence/,
  );
  await assert.rejects(
    () => service.saveSettings(principal, { serviceArea: {}, schedule: {}, capacity: {} }),
    (error) => error.code === 'SETTINGS_INVALID' && Array.isArray(error.issues),
  );
  // A fresh login (another device) sees the same server-side values.
  const relogin = await service.login({ email: OWNER.email, password: OWNER.password });
  const principal2 = await principalFor(service, relogin);
  assert.equal((await service.getRateCard(principal2)).rateCard.hourlyRatePence, 6000);
  assert.equal((await service.getSettings(principal2)).settings.capacity.maxOperatives, 2);
});

test('suspended account: sessions revoked, login and auth refused', async () => {
  const { service } = makeService();
  const owner = await provision(service);
  await service.setAccountStatus(owner.account.id, 'suspended');
  assert.equal(await service.authenticate(owner.session.token), null);
  await assert.rejects(
    () => service.login({ email: OWNER.email, password: OWNER.password }),
    /incorrect/,
  );
});

test('encrypted file store: round-trip, no plaintext, 0600, atomic, restart-safe decisions', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'apex-store-'));
  const filePath = path.join(dir, 'state.enc');
  const key = Buffer.from(Array.from({ length: 32 }, (_, i) => (i * 37 + 11) % 256)).toString('base64');
  try {
    const store = await EncryptedFileStore.open({ filePath, encryptionKey: key });
    const service = new ApexService({ store, scryptParams: FAST_SCRYPT });
    const owner = await provision(service);
    const principal = await principalFor(service, owner);
    const { quote } = await service.createQuoteRecord(principal, quoteInput());
    await service.decideQuote(principal, quote.id, { decisionId: 'dec_restart1', type: 'approve', reviewedVersion: quote.quoteVersion });

    const onDisk = await readFile(filePath, 'utf8');
    for (const secret of [OWNER.password, owner.session.token, 'customer@example.co.uk', '07000000000']) {
      assert.ok(!onDisk.includes(secret), `state file must not contain ${secret}`);
    }
    assert.equal((await stat(filePath)).mode & 0o777, 0o600);
    assert.deepEqual(await readdir(dir), ['state.enc'], 'no tmp files left behind');

    // Restart: same key reopens, decision replay is still a duplicate.
    const reopened = await EncryptedFileStore.open({ filePath, encryptionKey: key });
    const service2 = new ApexService({ store: reopened, scryptParams: FAST_SCRYPT });
    const principal2 = await service2.authenticate(owner.session.token);
    assert.ok(principal2, 'session survives restart');
    const replay = await service2.decideQuote(principal2, quote.id, {
      decisionId: 'dec_restart1',
      type: 'approve',
    });
    assert.equal(replay.duplicate, true);
    assert.equal((await service2.listOutbox(principal2)).outbox.length, 1);

    // Wrong key and corruption fail closed and never overwrite the file.
    const before = await readFile(filePath, 'utf8');
    await assert.rejects(
      () => EncryptedFileStore.open({ filePath, encryptionKey: Buffer.from(Array.from({ length: 32 }, (_, i) => (i * 53 + 7) % 256)).toString('base64') }),
      /could not be decrypted/,
    );
    assert.equal(await readFile(filePath, 'utf8'), before);
    await writeFile(filePath, '{"format":"apex-encrypted-state","version":1}');
    await assert.rejects(
      () => EncryptedFileStore.open({ filePath, encryptionKey: key }),
      /could not be decrypted/,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('store factory fails closed: production needs encrypted file + key', async () => {
  await assert.rejects(() => createSecureStore({ environment: 'production' }), /Production requires/);
  await assert.rejects(() => createSecureStore({}), /Production requires/, 'omitted env is production-safe');
  const dir = await mkdtemp(path.join(tmpdir(), 'apex-store-'));
  try {
    await assert.rejects(
      () => createSecureStore({ environment: 'development', filePath: path.join(dir, 's.enc'), encryptionKey: '' }),
      /required/,
      'a file path without a key is refused in every environment',
    );
    const memory = await createSecureStore({ environment: 'development' });
    assert.ok(memory instanceof MemoryStore);
    const encrypted = await createSecureStore({
      environment: 'production',
      filePath: path.join(dir, 'prod.enc'),
      encryptionKey: Buffer.from(Array.from({ length: 32 }, (_, i) => (i * 29 + 3) % 256)).toString('hex'),
    });
    assert.ok(encrypted instanceof EncryptedFileStore);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('encryption helpers: tampering is detected, keys are strictly 32 bytes', () => {
  const key = parseEncryptionKey(Buffer.from(Array.from({ length: 32 }, (_, i) => (i * 41 + 1) % 256)).toString('base64'));
  const envelope = encryptState(emptyState(), key);
  assert.equal(decryptState(envelope, key).schemaVersion, 1);
  const tampered = JSON.parse(envelope);
  tampered.ciphertext = Buffer.from('tampered-ciphertext').toString('base64url');
  assert.throws(() => decryptState(JSON.stringify(tampered), key), /could not be decrypted/);
  assert.throws(() => parseEncryptionKey('too-short'), /32 bytes/);
  assert.throws(() => parseEncryptionKey(''), /required/);
});

test('failed transactions commit nothing (no partial decision/outbox)', async () => {
  const { store, service } = makeService();
  const owner = await provision(service);
  const principal = await principalFor(service, owner);
  const { quote } = await service.createQuoteRecord(principal, quoteInput());
  const revisionBefore = store.revision;
  await assert.rejects(
    () =>
      store.transact((state) => {
        state.outbox.out_fake = { id: 'out_fake' };
        throw new Error('boom');
      }),
    /boom/,
  );
  assert.equal(store.revision, revisionBefore);
  assert.equal((await service.listOutbox(principal)).outbox.length, 0);
  assert.equal((await service.getQuote(principal, quote.id)).quote.status, 'Pending Review');
});
