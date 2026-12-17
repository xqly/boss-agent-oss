import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { Logger } from '@boss/protocol';

/**
 * The Hub's two kinds of bearer token.
 *
 * - A **sign-in token** (`bau_…`) is what a User gets for signing in with their
 *   password. It opens the Client API for that User alone: the web page, and later the
 *   phone apps. It expires, and signing out or a password change revokes it (ADR-0012).
 * - A **badge** (`bal_…`) lets one Leader dial in, and names it. It opens nothing
 *   in the Client API.
 *
 * The prefix makes the scope visible to a human and checkable before any lookup, so a
 * token pasted into the wrong place is refused rather than compared. Neither kind
 * is stored: the Hub keeps a sha256 of each, which is enough for 256 random bits.
 */
export type TokenScope = 'node' | 'user';

/** The prefix a token of each scope carries. */
const PREFIX: Record<TokenScope, string> = { node: 'bal_', user: 'bau_' };

/** 32 random bytes in base64url: 43 characters. */
const BODY = /^[A-Za-z0-9_-]{43}$/;

export class TokenError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TokenError';
  }
}

export function generateToken(scope: TokenScope): string {
  return `${PREFIX[scope]}${randomBytes(32).toString('base64url')}`;
}

/** The scope a token claims by its shape, or null when it has no recognisable shape. */
export function tokenScope(token: string): TokenScope | null {
  for (const scope of ['node', 'user'] as const) {
    if (token.startsWith(PREFIX[scope]) && BODY.test(token.slice(PREFIX[scope].length))) return scope;
  }
  return null;
}

export function hashToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

/**
 * Constant-time equality. Both sides are hashed first so the comparison is always of
 * equal lengths, and so the length of the secret is not what leaks either.
 */
export function tokensEqual(presented: string, expected: string): boolean {
  const a = createHash('sha256').update(presented, 'utf8').digest();
  const b = createHash('sha256').update(expected, 'utf8').digest();
  return timingSafeEqual(a, b);
}

/** The token from an `Authorization: Bearer …` header, or null. */
export function bearerToken(header: string | string[] | undefined): string | null {
  const value = Array.isArray(header) ? header[0] : header;
  if (!value) return null;
  const match = /^Bearer\s+(\S+)\s*$/i.exec(value);
  return match ? match[1]! : null;
}

/**
 * Reads a token file, insisting on the scope it is meant to hold.
 *
 * A file others can read is warned about rather than refused, as the IM Connectors do
 * for their bot tokens: the fix is one `chmod`, and refusing to start over it would
 * take the Operator's only channel down with it.
 */
export function readTokenFile(path: string, scope: TokenScope, logger: Logger): string {
  let contents: string;
  try {
    contents = readFileSync(path, 'utf8');
  } catch (error) {
    throw new TokenError(`cannot read the ${scope} token from ${path}: ${(error as Error).message}`);
  }
  const token = contents.trim();
  if (tokenScope(token) !== scope) {
    throw new TokenError(`${path} does not hold a ${scope} token (expected one starting "${PREFIX[scope]}")`);
  }
  warnIfLoose(path, `the ${scope} token file`, logger);
  return token;
}

export function parseTokenValue(token: string, scope: TokenScope, source: string): string {
  const trimmed = token.trim();
  if (tokenScope(trimmed) !== scope) {
    throw new TokenError(`${source} does not hold a ${scope} token (expected one starting "${PREFIX[scope]}")`);
  }
  return trimmed;
}

/** Writes a secret 0600 inside a 0700 directory. Never logs it. */
export function writeTokenFile(path: string, token: string): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, `${token}\n`, { mode: 0o600 });
  // `mode` only applies when the file is created; an existing one keeps its own.
  chmodSync(path, 0o600);
}

export function warnIfLoose(path: string, what: string, logger: Logger): void {
  try {
    const mode = statSync(path).mode & 0o777;
    if ((mode & 0o077) !== 0) {
      logger.warn(`${what} is readable by others; tighten it`, {
        path,
        mode: mode.toString(8),
        fix: `chmod 600 ${path}`,
      });
    }
  } catch {
    // Unreadable metadata is not worth failing a start-up over.
  }
}
