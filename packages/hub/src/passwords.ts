import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto';

/**
 * Users' passwords (ADR-0012), kept as scrypt hashes and nothing else.
 *
 * The stored form names its own parameters, `scrypt$N$r$p$salt$hash`, so they can be
 * raised later without locking out anyone hashed under the old ones.
 */

const N = 16_384;
const R = 8;
const P = 1;
const KEY_BYTES = 64;

export const MIN_PASSWORD_LENGTH = 8;
/** scrypt takes any length; this only stops a request making the Hub hash a megabyte. */
export const MAX_PASSWORD_LENGTH = 256;

/** Why a password is unacceptable, or null when it will do. */
export function passwordProblem(password: unknown): string | null {
  if (typeof password !== 'string') return 'a password is required';
  if (password.length < MIN_PASSWORD_LENGTH) return `a password must be at least ${MIN_PASSWORD_LENGTH} characters`;
  if (password.length > MAX_PASSWORD_LENGTH) return `a password must be at most ${MAX_PASSWORD_LENGTH} characters`;
  return null;
}

/** 16 characters a person can type from the screen they were shown on. */
export function generatePassword(): string {
  return randomBytes(12).toString('base64url');
}

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const key = await derive(password, salt, N, R, P);
  return `scrypt$${N}$${R}$${P}$${salt.toString('base64url')}$${key.toString('base64url')}`;
}

/** False for a wrong password and for a stored hash this code cannot read. */
export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const parts = stored.split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
  const [n, r, p] = parts.slice(1, 4).map(Number) as [number, number, number];
  if (![n, r, p].every((value) => Number.isInteger(value) && value > 0)) return false;
  const salt = Buffer.from(parts[4]!, 'base64url');
  const expected = Buffer.from(parts[5]!, 'base64url');
  if (expected.length !== KEY_BYTES) return false;
  const key = await derive(password, salt, n, r, p);
  return timingSafeEqual(key, expected);
}

/**
 * A hash of nothing in particular, for signing in as a User who does not exist: the
 * answer then takes as long as a wrong password does, and does not say which it was.
 */
let decoy: Promise<string> | null = null;
export function decoyHash(): Promise<string> {
  decoy ??= hashPassword(generatePassword());
  return decoy;
}

function derive(password: string, salt: Buffer, n: number, r: number, p: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    // maxmem must cover 128·N·r; Node's default of 32 MiB is exactly enough for N=2^14, r=8.
    scrypt(password.normalize('NFC'), salt, KEY_BYTES, { N: n, r, p, maxmem: 256 * n * r }, (error, key) => {
      if (error) reject(error);
      else resolve(key);
    });
  });
}
