import Database from 'better-sqlite3';
import type { KeyValueStore } from '@boss/protocol';

/** Gateway-owned namespaces use the stable KV table without migrating execution
 * state that may still be owned by an older pinned Runtime. */
export class UpstreamStore {
  private readonly db: Database.Database;
  constructor(path: string) { this.db = new Database(path, { fileMustExist: true }); this.db.pragma('busy_timeout=5000'); this.db.pragma('synchronous=FULL'); }
  keyValueStore(kind: string): KeyValueStore {
    const key = (name: string) => `${kind}:${name}`;
    return {
      get: (name) => (this.db.prepare('SELECT v FROM kv WHERE k=?').get(key(name)) as { v: string } | undefined)?.v,
      set: (name, value) => { this.db.prepare('INSERT INTO kv(k,v) VALUES (?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v').run(key(name), value); },
      delete: (name) => { this.db.prepare('DELETE FROM kv WHERE k=?').run(key(name)); },
    };
  }
  close(): void { this.db.close(); }
}
