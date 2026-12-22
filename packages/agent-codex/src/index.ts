import type { AgentAdapterFactory, AgentSpawnSpec } from '@boss/protocol';
import { CodexAdapter, type CodexAdapterOptions } from './adapter.js';
import { limitCodexThreadTitler, requestCodexThreadTitle } from './thread-title.js';

export * from './adapter.js';
export * from './app-server.js';
export * from './jsonrpc.js';
export * from './session-title.js';
export * from './history.js';
export * from './terminal-requests.js';
export * from './options.js';
export * from './skills.js';
export * from './thread-title.js';
export * from './hook-trust.js';

/** How many title helpers a Node runs at once. */
export const CODEX_TITLERS_AT_ONCE = 2;

export interface CodexAdapterFactoryOptions extends Omit<CodexAdapterOptions, 'bin'> {
  /** The executable, or how to find it at each start: one installed meanwhile is the one started (ADR-0050). */
  bin?: string | (() => string);
}

/** The factory the Daemon is handed at start-up, for Projects that run on Codex. Its Sessions share one bounded titler. */
export function createCodexAdapterFactory(options: CodexAdapterFactoryOptions = {}): AgentAdapterFactory {
  const bin = () => (typeof options.bin === 'function' ? options.bin() : options.bin) ?? 'codex';
  const titleThread = options.titleThread ?? limitCodexThreadTitler((request) => requestCodexThreadTitle(request, { bin: bin() }), CODEX_TITLERS_AT_ONCE);
  const shared = { ...options, titleThread };
  return (spec: AgentSpawnSpec) => new CodexAdapter(spec, { ...shared, bin: bin() });
}
