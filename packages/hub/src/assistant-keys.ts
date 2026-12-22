import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Each account's own DeepSeek key for its Secretary (ADR-0049): a file per account,
 * `assistant-keys/<account id>.key` beside hub.db, mode 0600 in a 0700 folder, as the
 * channels' secrets are kept. hub.db holds none, since every `boss hq` command opens it
 * and it is read whenever something goes wrong. A key is written by its own account on
 * the page and read for every request; HQ returns none of it but its last characters.
 */

/** An account id as HQ makes them, which is all a key's file name may be. */
const ACCOUNT_ID = /^[A-Za-z0-9_-]{1,100}$/;
/** What a pasted key may be: printable, with no spaces, and no longer than any key DeepSeek gives. */
const KEY_SHAPE = /^[\x21-\x7e]{8,200}$/;
/** Written once the key HQ's Secretary used to share has been dealt with, so it is never moved again. */
const MOVED_MARK = '.shared-key-moved';

export interface KeyInfo {
  /** The key's first and last characters, as the page shows it: `sk-…3f9a`. */
  tail: string;
  saved_at: number;
}

export class AssistantKeys {
  constructor(private readonly root: string | null) {}

  get available(): boolean {
    return this.root !== null;
  }

  /** The key, trimmed; null when the account has none. Read for every request, so a change applies at once. */
  read(userId: string): string | null {
    const path = this.path(userId);
    if (!path) return null;
    try {
      const key = readFileSync(path, 'utf8').trim();
      return key || null;
    } catch {
      return null;
    }
  }

  has(userId: string): boolean {
    return this.read(userId) !== null;
  }

  info(userId: string): KeyInfo | null {
    const path = this.path(userId);
    const key = this.read(userId);
    if (!path || !key) return null;
    try {
      return { tail: tailOf(key), saved_at: Math.round(statSync(path).mtimeMs) };
    } catch {
      return null;
    }
  }

  /** Whether `key` is the shape of one: the page's paste, trimmed, before DeepSeek is asked. */
  static wellFormed(key: string): boolean {
    return KEY_SHAPE.test(key);
  }

  /** Writes the key whole or not at all: a reader never sees half of it. */
  save(userId: string, key: string): KeyInfo {
    const path = this.path(userId);
    if (!path || !this.root) throw new Error('this HQ keeps no Secretary keys');
    mkdirSync(this.root, { recursive: true, mode: 0o700 });
    chmodSync(this.root, 0o700);
    const temporary = join(this.root, `.${userId}.${randomBytes(6).toString('hex')}.tmp`);
    try {
      writeFileSync(temporary, `${key}\n`, { mode: 0o600 });
      renameSync(temporary, path);
    } finally {
      rmSync(temporary, { force: true });
    }
    return this.info(userId) ?? { tail: tailOf(key), saved_at: Date.now() };
  }

  /** True when there was a key to remove. */
  remove(userId: string): boolean {
    const path = this.path(userId);
    if (!path || !existsSync(path)) return false;
    rmSync(path, { force: true });
    return true;
  }

  /**
   * Once, the first time HQ starts with keys of their own: the key its Secretary shared
   * (`assistant.keyPath`) becomes the account's of an HQ with exactly one User, as the
   * one who has been using it. With more Users, or none, nobody gets it. The file is left
   * where it is, read no more, so an older HQ put back still runs on it.
   */
  moveShared(sharedPath: string, users: Array<{ id: string; role: string }>): { moved: string | null } | null {
    if (!this.root) return null;
    const mark = join(this.root, MOVED_MARK);
    if (existsSync(mark)) return null;
    const ordinary = users.filter((user) => user.role === 'user');
    let moved: string | null = null;
    if (ordinary.length === 1 && !this.has(ordinary[0]!.id)) {
      let key: string;
      try {
        key = readFileSync(sharedPath, 'utf8').trim();
      } catch {
        key = '';
      }
      if (key && KEY_SHAPE.test(key)) {
        this.save(ordinary[0]!.id, key);
        moved = ordinary[0]!.id;
      }
    }
    mkdirSync(this.root, { recursive: true, mode: 0o700 });
    writeFileSync(mark, `${new Date().toISOString()}${moved ? ` ${moved}` : ''}\n`, { mode: 0o600 });
    return { moved };
  }

  private path(userId: string): string | null {
    return this.root && ACCOUNT_ID.test(userId) ? join(this.root, `${userId}.key`) : null;
  }
}

function tailOf(key: string): string {
  return key.length >= 12 ? `${key.slice(0, 3)}…${key.slice(-4)}` : `…${key.slice(-2)}`;
}
