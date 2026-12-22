import type { AgentAdapterFactory, AgentSpawnSpec } from '@boss/protocol';
import { ClaudePtyAdapter, type ClaudePtyAdapterOptions } from './pty-adapter.js';
import { limitClaudeTitler, requestClaudeTitle } from './title.js';

export * from './adapter.js';
export * from './auto-mode.js';
export * from './pty-adapter.js';
export * from './options.js';
export * from './skills.js';
export * from './settings.js';
export * from './terminal-host.js';
export * from './native-sessions.js';
export * from './stream.js';
export * from './title.js';
export * from './control-process.js';
export * from './transcript.js';
export * from './history.js';

/** How many title helpers a Node runs at once; each is a whole `claude` process. */
export const CLAUDE_TITLERS_AT_ONCE = 2;

export interface ClaudeAdapterFactoryOptions extends Omit<ClaudePtyAdapterOptions, 'bin'> {
  /** The executable, or how to find it at each start: one installed meanwhile is the one started (ADR-0050). */
  bin?: string | (() => string);
}

/** The factory the Daemon is handed at start-up. Its Sessions share one bounded titler. */
export function createClaudeAdapterFactory(options: ClaudeAdapterFactoryOptions = {}): AgentAdapterFactory {
  const bin = () => (typeof options.bin === 'function' ? options.bin() : options.bin) ?? 'claude';
  const titler = options.titler ?? limitClaudeTitler((request) => requestClaudeTitle(request, { bin: bin() }), CLAUDE_TITLERS_AT_ONCE);
  const shared = { ...options, titler };
  const factory: AgentAdapterFactory = (spec: AgentSpawnSpec) => new ClaudePtyAdapter(spec, { ...shared, bin: bin() });
  // A Claude agent an earlier release started, carried over by a live switch (ADR-0021).
  factory.takeOver = (from) => ClaudePtyAdapter.takeOver(from, { ...shared, bin: bin() });
  return factory;
}
