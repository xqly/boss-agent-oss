import type { IncomingMessage } from 'node:http';
import { decoyHash, generatePassword, hashPassword, passwordProblem, verifyPassword } from './passwords.js';
import { HubStoreError, isUsername } from './store.js';
import type { HubStore, UserRole, UserRow } from './store.js';
import { generateToken, hashToken, tokenScope } from './tokens.js';

/**
 * Who is signed in to the Hub (ADR-0012).
 *
 * A User signs in with a username and password and gets a sign-in token, which is
 * what the page and the apps then carry. The token is kept only as a hash, lasts
 * thirty days from when it was issued, and dies at once on signing out, a password
 * change, or the Admin disabling its User.
 */

export const SIGNIN_TTL_MS = 30 * 24 * 60 * 60 * 1000;

/** Updating the Hub does not grant account management or access to anyone's Nodes. */
export function canUpdateHub(user: Pick<UserRow, 'role' | 'can_update'>): boolean {
  return user.role === 'admin' || user.can_update === 1;
}

export interface SignedIn {
  user: UserRow;
  /** The hash of the token they came with: the handle for signing just this one out. */
  tokenHash: string;
}

export type SignInResult =
  | { ok: true; token: string; user: UserRow; expiresAt: number }
  | { ok: false; reason: 'wrong' | 'throttled' };

export class AccountError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AccountError';
  }
}

export class Accounts {
  readonly throttle: SignInThrottle;
  private readonly ttlMs: number;
  private readonly now: () => number;

  constructor(
    private readonly store: HubStore,
    options: { ttlMs?: number; throttle?: SignInThrottle; now?: () => number } = {},
  ) {
    this.ttlMs = options.ttlMs ?? SIGNIN_TTL_MS;
    this.now = options.now ?? Date.now;
    this.throttle = options.throttle ?? new SignInThrottle({ now: this.now });
  }

  /**
   * Checks a username and password. A wrong password, an unknown username and a
   * disabled User all answer the same, in the same time, so none of them says which
   * usernames exist.
   */
  async signIn(username: string, password: string, address: string): Promise<SignInResult> {
    const key = username.toLowerCase();
    if (this.throttle.blocked(key, address)) return { ok: false, reason: 'throttled' };
    const user = isUsername(key) ? this.store.userByName(key) : null;
    const matches = await verifyPassword(password, user?.password_hash ?? (await decoyHash()));
    if (!user || !matches || user.disabled_at !== null) {
      this.throttle.failed(key, address);
      return { ok: false, reason: 'wrong' };
    }
    this.throttle.succeeded(key);
    const token = generateToken('user');
    const now = this.now();
    const expiresAt = now + this.ttlMs;
    this.store.addSignIn(hashToken(token), user.id, expiresAt, now);
    return { ok: true, token, user, expiresAt };
  }

  /** The User a sign-in token is for, while it is current and they are enabled. */
  authenticate(token: string | null): SignedIn | null {
    if (!token || tokenScope(token) !== 'user') return null;
    const tokenHash = hashToken(token);
    const found = this.store.signedIn(tokenHash, this.now());
    return found ? { user: found.user, tokenHash } : null;
  }

  /** Whether a sign-in the Hub accepted earlier is still good, by its hash. */
  stillSignedIn(tokenHash: string): boolean {
    return this.store.signedIn(tokenHash, this.now()) !== null;
  }

  signOut(tokenHash: string): void {
    this.store.removeSignIn(tokenHash);
  }

  /**
   * Changes a User's own password. Their other sign-ins end, this one carries on:
   * changing a password because another device may have it should lock that device out.
   */
  async changePassword(signedIn: SignedIn, current: string, next: string): Promise<boolean> {
    if (!(await verifyPassword(current, signedIn.user.password_hash))) return false;
    const problem = passwordProblem(next);
    if (problem) throw new AccountError(problem);
    this.store.setPassword(signedIn.user.id, await hashPassword(next), signedIn.tokenHash);
    return true;
  }
}

/**
 * Creates a User. With no password given, one is generated and returned — the only
 * time it is ever seen.
 */
export async function createUser(
  store: HubStore,
  input: { username: string; role: UserRole; password?: string | null },
): Promise<{ user: UserRow; password: string | null }> {
  if (!isUsername(input.username)) {
    throw new AccountError('a username is 1–32 characters: lower-case letters, digits, ".", "_" and "-", starting with a letter or digit');
  }
  if (store.userByName(input.username)) throw new AccountError(`a User named "${input.username}" already exists`);
  const generated = input.password == null ? generatePassword() : null;
  const password = input.password ?? generated!;
  const problem = passwordProblem(password);
  if (problem) throw new AccountError(problem);
  try {
    const user = store.addUser({ username: input.username, role: input.role, passwordHash: await hashPassword(password) });
    return { user, password: generated };
  } catch (error) {
    // Lost a race with another process creating the same name.
    if (error instanceof HubStoreError) throw new AccountError(error.message);
    throw error;
  }
}

/** Gives a User a new, generated password and ends every sign-in they had. */
export async function resetPassword(store: HubStore, userId: string): Promise<string> {
  const password = generatePassword();
  store.setPassword(userId, await hashPassword(password));
  return password;
}

/**
 * Slows down guessing at `POST /api/v1/signin`. Too many failures for one username
 * locks that username; too many from one address locks that address. Either lock
 * lifts `windowMs` after the last failure. In memory only: a restart forgets it,
 * which costs a guesser a restart they cannot cause.
 */
export class SignInThrottle {
  private readonly perUser: number;
  private readonly perAddress: number;
  private readonly windowMs: number;
  private readonly now: () => number;
  private readonly users = new Map<string, Strikes>();
  private readonly addresses = new Map<string, Strikes>();

  constructor(options: { perUser?: number; perAddress?: number; windowMs?: number; now?: () => number } = {}) {
    this.perUser = options.perUser ?? 5;
    this.perAddress = options.perAddress ?? 20;
    this.windowMs = options.windowMs ?? 15 * 60 * 1000;
    this.now = options.now ?? Date.now;
  }

  blocked(username: string, address: string): boolean {
    return this.over(this.users, username, this.perUser) || this.over(this.addresses, address, this.perAddress);
  }

  failed(username: string, address: string): void {
    this.strike(this.users, username);
    this.strike(this.addresses, address);
  }

  /** The right password clears its username's count; its address keeps its own. */
  succeeded(username: string): void {
    this.users.delete(username);
  }

  private over(map: Map<string, Strikes>, key: string, limit: number): boolean {
    const strikes = map.get(key);
    if (!strikes) return false;
    if (this.now() - strikes.last >= this.windowMs) {
      map.delete(key);
      return false;
    }
    return strikes.count >= limit;
  }

  private strike(map: Map<string, Strikes>, key: string): void {
    const now = this.now();
    const strikes = map.get(key);
    if (strikes && now - strikes.last < this.windowMs) {
      strikes.count += 1;
      strikes.last = now;
    } else {
      map.set(key, { count: 1, last: now });
    }
    if (map.size > 10_000) {
      for (const [k, s] of map) if (now - s.last >= this.windowMs) map.delete(k);
    }
  }
}

interface Strikes {
  count: number;
  last: number;
}

/**
 * The address a request came from, for the throttle. Behind a reverse proxy on the
 * same machine every request arrives from loopback, so there the proxy's
 * `X-Forwarded-For` is believed — its last entry, the one the proxy itself wrote.
 * From anywhere else the header is the client's own claim and is ignored.
 */
export function clientAddress(req: IncomingMessage): string {
  const peer = req.socket.remoteAddress ?? 'unknown';
  const loopback = peer === '127.0.0.1' || peer === '::1' || peer === '::ffff:127.0.0.1';
  const forwarded = req.headers['x-forwarded-for'];
  if (loopback && typeof forwarded === 'string') {
    const last = forwarded.split(',').at(-1)?.trim();
    if (last) return last;
  }
  return peer;
}
