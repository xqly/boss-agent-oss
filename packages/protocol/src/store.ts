/**
 * A tiny persistent key-value surface the Daemon lends to whatever runs above
 * it, so an upstream does not need a second database for its own bookkeeping
 * (a poll cursor, a bootstrapped operator identity).
 *
 * Deliberately untyped and unstructured: the Daemon must not learn what the
 * upstream keeps in here.
 */
export interface KeyValueStore {
  get(key: string): string | undefined;
  set(key: string, value: string): void;
  delete(key: string): void;
}

/** For tests and for running an upstream with nothing behind it. */
export function createMemoryStore(initial: Record<string, string> = {}): KeyValueStore {
  const map = new Map<string, string>(Object.entries(initial));
  return {
    get: (key) => map.get(key),
    set: (key, value) => void map.set(key, value),
    delete: (key) => void map.delete(key),
  };
}
