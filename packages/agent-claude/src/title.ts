import { ControlProcess } from './control-process.js';

/**
 * Claude Code titles nothing shorter than this (`trim().length`, read from 2.1.316). Its
 * null does not say whether a prompt was too short or the model call failed, so the
 * length is checked here, before any process starts.
 */
export const CLAUDE_TITLE_MIN_CHARS = 10;

export type ClaudeTitleOutcome =
  | { kind: 'titled'; title: string }
  /** Claude Code's own terminal titler is on for this Session; its transcript will say. */
  | { kind: 'native' }
  /** Claude made no title: a prompt it would not title, or a failed model call. */
  | { kind: 'none' }
  /** The helper could not ask. `detail` is Boss Agent's own wording, never Claude's. */
  | { kind: 'failed'; detail: string };

export interface ClaudeTitleRequest {
  cwd: string;
  /** The prompt to title, as the Session received it. */
  description: string;
  env?: Record<string, string>;
  model?: string | null;
  signal?: AbortSignal;
}

export type ClaudeTitler = (request: ClaudeTitleRequest) => Promise<ClaudeTitleOutcome>;

export interface ClaudeTitlerOptions {
  bin?: string;
  /** For `initialize` and `get_settings`. */
  setupTimeoutMs?: number;
  /** For the title itself, which is a model call. */
  titleTimeoutMs?: number;
}

export function claudeTitleUsable(description: string): boolean {
  return description.trim().length >= CLAUDE_TITLE_MIN_CHARS;
}

/**
 * Whether Claude Code's interactive terminal will title the Session itself. Read from
 * 2.1.316: it does unless `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC` is any non-empty
 * string, or `CLAUDE_CODE_DISABLE_TERMINAL_TITLE` is truthy (`1`, `true`, `yes`, `on`).
 *
 * Claude copies its settings' `env` over the process environment, so a key the settings
 * name wins even when its value is empty.
 */
export function claudeNativeTitlerActive(settingsEnv: Record<string, unknown>, env: NodeJS.ProcessEnv): boolean {
  const value = (name: string): string | undefined => {
    if (Object.hasOwn(settingsEnv, name)) {
      const setting = settingsEnv[name];
      if (setting === null || setting === undefined) return undefined;
      return typeof setting === 'boolean' ? (setting ? '1' : '0') : String(setting);
    }
    return env[name];
  };
  if (value('CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC')) return false;
  const terminalTitle = value('CLAUDE_CODE_DISABLE_TERMINAL_TITLE')?.trim().toLowerCase();
  return !['1', 'true', 'yes', 'on'].includes(terminalTitle ?? '');
}

/**
 * Asks Claude Code's own titler to name a Session Boss Agent started, through a separate
 * short-lived headless process (`generate_session_title` without `persist`), because an
 * interactive terminal offers no control request (ADR-0021). The process sends no
 * prompt, starts no hook and MCP server, and saves no transcript. It asks nothing when
 * the terminal's own titler is on, so a Session is never titled twice.
 */
export async function requestClaudeTitle(request: ClaudeTitleRequest, options: ClaudeTitlerOptions = {}): Promise<ClaudeTitleOutcome> {
  if (request.signal?.aborted) return { kind: 'failed', detail: 'cancelled' };
  const env: NodeJS.ProcessEnv = { ...process.env, ...request.env, BOSS_HELPER: 'title' };
  // The helper is not the owned terminal; its hooks, were any to run, must not be routed there.
  delete env.BOSS_PTY_SESSION;
  delete env.BOSS_PTY_SOCKET;
  const helper = new ControlProcess({
    bin: options.bin ?? 'claude',
    cwd: request.cwd,
    env,
    args: request.model ? ['--model', request.model] : [],
    requestPrefix: 'boss_title_',
    refused: 'Claude refused the title request',
    exited: 'the Claude title process exited',
  });
  let deadline = setTimeout(() => helper.terminate(new Error('the Claude title process did not start in time')), options.setupTimeoutMs ?? 10_000);
  const abort = () => helper.terminate(new Error('cancelled'));
  request.signal?.addEventListener('abort', abort, { once: true });
  try {
    await helper.request('initialize');
    let settingsEnv: Record<string, unknown> = {};
    try {
      const settings = await helper.request('get_settings');
      if (record(settings.effective) && record(settings.effective.env)) settingsEnv = settings.effective.env;
    } catch {
      // Without settings, the process environment decides; a dead process fails below.
    }
    if (claudeNativeTitlerActive(settingsEnv, env)) return { kind: 'native' };
    clearTimeout(deadline);
    deadline = setTimeout(() => helper.terminate(new Error('Claude did not title the Session in time')), options.titleTimeoutMs ?? 30_000);
    const answer = await helper.request('generate_session_title', { description: request.description, persist: false });
    const title = typeof answer.title === 'string' ? answer.title.trim() : '';
    return title ? { kind: 'titled', title } : { kind: 'none' };
  } catch (error) {
    return { kind: 'failed', detail: error instanceof Error ? error.message : String(error) };
  } finally {
    clearTimeout(deadline);
    request.signal?.removeEventListener('abort', abort);
    await helper.close();
  }
}

/** Runs at most `max` titlers at once across a Node's Sessions; the rest wait their turn. */
export function limitClaudeTitler(titler: ClaudeTitler, max: number): ClaudeTitler {
  let running = 0;
  const waiting: Array<() => void> = [];
  return async (request) => {
    if (running >= max) await new Promise<void>((resolve) => waiting.push(resolve));
    running++;
    try {
      if (request.signal?.aborted) return { kind: 'failed', detail: 'cancelled' };
      return await titler(request);
    } finally {
      running--;
      waiting.shift()?.();
    }
  };
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
