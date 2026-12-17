import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { createLogger } from '@boss/protocol';
import {
  TokenError,
  bearerToken,
  generateToken,
  hashToken,
  parseTokenValue,
  readTokenFile,
  tokenScope,
  tokensEqual,
  writeTokenFile,
} from './tokens.js';

/**
 * The two scopes must never cross: a Node token opens nothing in the Client API, and
 * a sign-in token cannot pose as a Node. The prefix is what lets that be checked
 * before any lookup.
 */

function recordingLogger(): { logger: ReturnType<typeof createLogger>; lines: string[] } {
  const lines: string[] = [];
  return { logger: createLogger({ level: 'debug', json: true, write: (line) => lines.push(line) }), lines };
}

describe('token shapes', () => {
  it('generates distinct tokens with the scope in the prefix', () => {
    const node = generateToken('node');
    const user = generateToken('user');
    assert.match(node, /^bal_[A-Za-z0-9_-]{43}$/);
    assert.match(user, /^bau_[A-Za-z0-9_-]{43}$/);
    assert.notEqual(generateToken('node'), node);
    assert.equal(tokenScope(node), 'node');
    assert.equal(tokenScope(user), 'user');
  });

  it('recognises no scope in anything else, the retired Operator token included', () => {
    const body = generateToken('node').slice(4);
    for (const token of ['', body, `gsx_${body}`, `bal_${body}x`, `bal_${body.slice(1)}`, `bau_${body.slice(0, -1)}!`, `gso_${body}`]) {
      assert.equal(tokenScope(token), null, token);
    }
  });

  it('hashes to sha256 hex and compares in constant time', () => {
    const token = generateToken('user');
    assert.match(hashToken(token), /^[0-9a-f]{64}$/);
    assert.equal(hashToken(token), hashToken(token));
    assert.ok(tokensEqual(token, token));
    assert.equal(tokensEqual(token, generateToken('user')), false);
    // Different lengths must not throw, as a bare timingSafeEqual would.
    assert.equal(tokensEqual('short', token), false);
  });

  it('reads a bearer header', () => {
    assert.equal(bearerToken('Bearer bau_abc'), 'bau_abc');
    assert.equal(bearerToken('bearer   bau_abc  '), 'bau_abc');
    assert.equal(bearerToken(['Bearer one', 'Bearer two']), 'one');
    assert.equal(bearerToken('Basic abc'), null);
    assert.equal(bearerToken('Bearer a b'), null);
    assert.equal(bearerToken(undefined), null);
  });
});

describe('token files', () => {
  it('writes 0600 and reads back the same token, even over a looser file', () => {
    const dir = mkdtempSync(join(tmpdir(), 'boss-tokens-'));
    const path = join(dir, 'nested', 'signin.token');
    writeFileSync(join(dir, 'loose.token'), 'x', { mode: 0o644 });
    const token = generateToken('user');
    writeTokenFile(path, token);
    assert.equal(statSync(path).mode & 0o777, 0o600);
    assert.equal(statSync(join(dir, 'nested')).mode & 0o777, 0o700);
    assert.equal(readFileSync(path, 'utf8'), `${token}\n`);

    const loose = join(dir, 'loose.token');
    writeTokenFile(loose, token);
    assert.equal(statSync(loose).mode & 0o777, 0o600);

    const { logger, lines } = recordingLogger();
    assert.equal(readTokenFile(path, 'user', logger), token);
    assert.equal(lines.length, 0);
  });

  it('refuses a token of the other scope', () => {
    const dir = mkdtempSync(join(tmpdir(), 'boss-tokens-'));
    const path = join(dir, 'hub-node.token');
    writeTokenFile(path, generateToken('user'));
    assert.throws(() => readTokenFile(path, 'node', recordingLogger().logger), TokenError);
    assert.throws(() => parseTokenValue(generateToken('node'), 'user', '$X'), /\$X does not hold an? user token/);
    assert.equal(parseTokenValue(`  ${readFileSync(path, 'utf8')}`, 'user', '$X'), readFileSync(path, 'utf8').trim());
  });

  it('warns about a file others can read, but still reads it', () => {
    const dir = mkdtempSync(join(tmpdir(), 'boss-tokens-'));
    const path = join(dir, 'hub-node.token');
    const token = generateToken('node');
    writeFileSync(path, `${token}\n`, { mode: 0o644 });
    const { logger, lines } = recordingLogger();
    assert.equal(readTokenFile(path, 'node', logger), token);
    assert.equal(lines.length, 1);
    assert.match(lines[0]!, /readable by others/);
    assert.doesNotMatch(lines[0]!, new RegExp(token));
  });
});
