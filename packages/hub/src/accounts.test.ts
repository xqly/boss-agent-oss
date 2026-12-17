import assert from 'node:assert/strict';
import type { IncomingMessage } from 'node:http';
import { describe, it } from 'node:test';
import { Accounts, AccountError, SignInThrottle, clientAddress, createUser, resetPassword } from './accounts.js';
import { generatePassword, hashPassword, passwordProblem, verifyPassword } from './passwords.js';
import { HubStore } from './store.js';
import { generateToken } from './tokens.js';

/**
 * Signing in (ADR-0012). What matters: a password is only ever kept hashed; a wrong
 * one and an unknown username answer alike; guessing is slowed; and a sign-in ends
 * when it should — expiry, sign-out, a password change, the User disabled.
 */

describe('passwords', () => {
  it('hashes with scrypt, salted, and verifies only the right password', async () => {
    const a = await hashPassword('correct horse');
    const b = await hashPassword('correct horse');
    assert.match(a, /^scrypt\$16384\$8\$1\$[A-Za-z0-9_-]+\$[A-Za-z0-9_-]+$/);
    assert.notEqual(a, b, 'salted');
    assert.ok(await verifyPassword('correct horse', a));
    assert.equal(await verifyPassword('correct horsf', a), false);
    assert.equal(await verifyPassword('correct horse', 'unset'), false, 'an unreadable hash matches nothing');
  });

  it('generates passwords that pass its own rules, and states the rules', () => {
    const password = generatePassword();
    assert.equal(password.length, 16);
    assert.equal(passwordProblem(password), null);
    assert.match(passwordProblem('short') ?? '', /at least 8/);
    assert.match(passwordProblem('x'.repeat(257)) ?? '', /at most 256/);
    assert.match(passwordProblem(undefined) ?? '', /required/);
  });
});

describe('Accounts', () => {
  async function setup(now = { t: 1_000 }) {
    const store = new HubStore(':memory:');
    const accounts = new Accounts(store, { ttlMs: 10_000, now: () => now.t });
    const { user } = await createUser(store, { username: 'ann', role: 'user', password: 'ann-password' });
    return { store, accounts, user, now };
  }

  it('signs in with the right password, and the token then authenticates', async () => {
    const { accounts, user } = await setup();
    const result = await accounts.signIn('ann', 'ann-password', '10.0.0.1');
    assert.ok(result.ok);
    assert.match(result.token, /^bau_/);
    assert.equal(result.expiresAt, 11_000);
    assert.equal(accounts.authenticate(result.token)?.user.id, user.id);
  });

  it('takes the username in any case, and trims nothing from the password', async () => {
    const { accounts } = await setup();
    assert.ok((await accounts.signIn('Ann', 'ann-password', 'a')).ok);
    assert.equal((await accounts.signIn('ann', ' ann-password', 'a')).ok, false);
  });

  it('answers a wrong password, an unknown username and a disabled User alike', async () => {
    const { store, accounts, user } = await setup();
    assert.deepEqual(await accounts.signIn('ann', 'nope-nope', 'a'), { ok: false, reason: 'wrong' });
    assert.deepEqual(await accounts.signIn('nobody', 'ann-password', 'a'), { ok: false, reason: 'wrong' });
    assert.deepEqual(await accounts.signIn('Not A Name!', 'ann-password', 'a'), { ok: false, reason: 'wrong' });
    store.setDisabled(user.id, true);
    assert.deepEqual(await accounts.signIn('ann', 'ann-password', 'a'), { ok: false, reason: 'wrong' });
  });

  it('lets a sign-in lapse thirty days — here ten seconds — after it was issued', async () => {
    const { accounts, now } = await setup();
    const result = await accounts.signIn('ann', 'ann-password', 'a');
    assert.ok(result.ok);
    now.t = 10_999;
    assert.ok(accounts.authenticate(result.token));
    now.t = 11_000;
    assert.equal(accounts.authenticate(result.token), null);
  });

  it('accepts only sign-in tokens', async () => {
    const { accounts } = await setup();
    assert.equal(accounts.authenticate(null), null);
    assert.equal(accounts.authenticate(generateToken('node')), null);
    assert.equal(accounts.authenticate(generateToken('user')), null);
  });

  it('signs one token out and leaves the others', async () => {
    const { accounts } = await setup();
    const one = await accounts.signIn('ann', 'ann-password', 'a');
    const two = await accounts.signIn('ann', 'ann-password', 'a');
    assert.ok(one.ok && two.ok);
    accounts.signOut(accounts.authenticate(one.token)!.tokenHash);
    assert.equal(accounts.authenticate(one.token), null);
    assert.ok(accounts.authenticate(two.token));
  });

  it('changes a password with the current one, ending every other sign-in', async () => {
    const { accounts } = await setup();
    const here = await accounts.signIn('ann', 'ann-password', 'a');
    const elsewhere = await accounts.signIn('ann', 'ann-password', 'a');
    assert.ok(here.ok && elsewhere.ok);
    const signedIn = accounts.authenticate(here.token)!;
    assert.equal(await accounts.changePassword(signedIn, 'wrong-current', 'new-password'), false);
    await assert.rejects(accounts.changePassword(signedIn, 'ann-password', 'short'), AccountError);
    assert.equal(await accounts.changePassword(signedIn, 'ann-password', 'new-password'), true);
    assert.ok(accounts.authenticate(here.token), 'this sign-in carries on');
    assert.equal(accounts.authenticate(elsewhere.token), null);
    assert.equal((await accounts.signIn('ann', 'ann-password', 'a')).ok, false);
    assert.ok((await accounts.signIn('ann', 'new-password', 'a')).ok);
  });

  it('resets a password to a generated one, ending every sign-in', async () => {
    const { store, accounts, user } = await setup();
    const before = await accounts.signIn('ann', 'ann-password', 'a');
    assert.ok(before.ok);
    const password = await resetPassword(store, user.id);
    assert.equal(accounts.authenticate(before.token), null);
    assert.ok((await accounts.signIn('ann', password, 'a')).ok);
  });

  it('locks a username after five failures, whatever the password after', async () => {
    const { accounts } = await setup();
    for (let i = 0; i < 5; i++) await accounts.signIn('ann', `guess-${i}-xx`, `10.0.0.${i}`);
    assert.deepEqual(await accounts.signIn('ann', 'ann-password', '10.0.1.1'), { ok: false, reason: 'throttled' });
  });
});

describe('createUser', () => {
  it('generates a password when given none, and returns it only then', async () => {
    const store = new HubStore(':memory:');
    const generated = await createUser(store, { username: 'ann', role: 'user' });
    assert.equal(generated.password?.length, 16);
    assert.ok(await verifyPassword(generated.password!, generated.user.password_hash));
    const chosen = await createUser(store, { username: 'bob', role: 'user', password: 'bob-password' });
    assert.equal(chosen.password, null);
  });

  it('refuses a bad username, a taken one, and a weak password', async () => {
    const store = new HubStore(':memory:');
    await createUser(store, { username: 'ann', role: 'user', password: 'ann-password' });
    await assert.rejects(createUser(store, { username: 'Ann Smith', role: 'user' }), AccountError);
    await assert.rejects(createUser(store, { username: 'ann', role: 'user' }), /already exists/);
    await assert.rejects(createUser(store, { username: 'bob', role: 'user', password: 'short' }), /at least 8/);
  });
});

describe('SignInThrottle', () => {
  it('locks a username after five failures, for fifteen minutes from the last', () => {
    const clock = { t: 0 };
    const throttle = new SignInThrottle({ now: () => clock.t });
    for (let i = 0; i < 4; i++) throttle.failed('ann', `ip${i}`);
    assert.equal(throttle.blocked('ann', 'elsewhere'), false);
    throttle.failed('ann', 'ip4');
    assert.equal(throttle.blocked('ann', 'elsewhere'), true);
    assert.equal(throttle.blocked('bob', 'elsewhere'), false, 'another username is not locked');
    clock.t = 15 * 60 * 1000 - 1;
    assert.equal(throttle.blocked('ann', 'elsewhere'), true);
    clock.t = 15 * 60 * 1000;
    assert.equal(throttle.blocked('ann', 'elsewhere'), false);
  });

  it('locks an address after twenty failures, across usernames', () => {
    const throttle = new SignInThrottle({ now: () => 0 });
    for (let i = 0; i < 20; i++) throttle.failed(`user${i}`, '10.0.0.9');
    assert.equal(throttle.blocked('someone-new', '10.0.0.9'), true);
    assert.equal(throttle.blocked('someone-new', '10.0.0.10'), false);
  });

  it('clears a username\'s count when it signs in', () => {
    const throttle = new SignInThrottle({ now: () => 0 });
    for (let i = 0; i < 4; i++) throttle.failed('ann', 'a');
    throttle.succeeded('ann');
    throttle.failed('ann', 'a');
    assert.equal(throttle.blocked('ann', 'b'), false);
  });
});

describe('clientAddress', () => {
  const req = (remoteAddress: string, forwarded?: string) =>
    ({ socket: { remoteAddress }, headers: forwarded === undefined ? {} : { 'x-forwarded-for': forwarded } }) as unknown as IncomingMessage;

  it('believes the proxy on loopback, and the last address it wrote', () => {
    assert.equal(clientAddress(req('127.0.0.1', '203.0.113.7')), '203.0.113.7');
    assert.equal(clientAddress(req('::1', 'spoofed, 203.0.113.7')), '203.0.113.7');
  });

  it('ignores the header from anywhere else', () => {
    assert.equal(clientAddress(req('198.51.100.2', '203.0.113.7')), '198.51.100.2');
    assert.equal(clientAddress(req('127.0.0.1')), '127.0.0.1');
  });
});
