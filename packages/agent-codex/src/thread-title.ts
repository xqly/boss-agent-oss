import { spawn } from 'node:child_process';
import { createLineDecoder } from '@boss/protocol';
import { METHOD, type ThreadItem, type ThreadResponse, type TurnPayload, type TurnStartResponse } from './app-server.js';
import { JsonRpcPeer } from './jsonrpc.js';
import { listCodexModels } from './options.js';

/**
 * A port of how Codex's own terminal names a thread (`tui/src/app/thread_title.rs` and
 * `tui/src/temporary_structured_request.rs`, rust-v0.166.0). The app-server never names
 * a thread by itself; its terminal client asks a hidden helper thread and saves the
 * answer with `thread/name/set`. Boss Agent, as an app-server client too, does the same for
 * the threads it starts (ADR-0021). Re-check against the source after a Codex upgrade.
 */
export const THREAD_TITLE_VERIFIED_AGAINST = '0.166.0';
export const THREAD_TITLE_MAX_CHARS = 36;
export const THREAD_TITLE_MODEL = 'gpt-5.6-luna';
export const THREAD_TITLE_PROMPT_MAX_BYTES = 960;
const STRUCTURED_RESPONSE_MAX_BYTES = 8 * 1024;
/** The built-in read-only permission profile. */
const READ_ONLY_PROFILE = ':read-only';
/** The terminal's answer to anything a helper thread asks of its client. */
const HELPER_REFUSAL = 'temporary structured threads cannot request tools or user interaction';
const REQUEST_MARKER = '## My request for Codex:';

/** Rust's `char::is_whitespace`, which `trim` and `split_whitespace` use; JavaScript's `\s` differs. */
const WS = '\\t\\n\\v\\f\\r \\u0085\\u00a0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000';
const LEADING_WS = new RegExp(`^[${WS}]+`, 'u');
const TRAILING_WS = new RegExp(`[${WS}]+$`, 'u');
const WS_RUNS = new RegExp(`[${WS}]+`, 'u');
const trim = (text: string) => text.replace(LEADING_WS, '').replace(TRAILING_WS, '');
const QUOTES = new Set(['"', "'", '`', '“', '”', '‘', '’']);

export function threadTitleInstructions(): string {
  return [
    `Generate a concise, single-line task title of at most ${THREAD_TITLE_MAX_CHARS} characters and under five words where possible.`,
    'Start with an imperative verb.',
    "Capitalize only the first word unless the user's language, proper nouns, acronyms, or code terms require otherwise.",
    'Preserve ticket references exactly.',
    "Write in the user's language.",
    'Do not use quotes, markdown, or trailing punctuation.',
    'Do not answer the request.',
  ].join(' ');
}

/** The instructions and the user's message, cut on a character so the whole fits 960 bytes. */
export function threadTitlePrompt(userMessage: string): string {
  const prefix = `${threadTitleInstructions()}\n\nUser prompt:\n`;
  let budget = THREAD_TITLE_PROMPT_MAX_BYTES - Buffer.byteLength(prefix);
  let kept = '';
  for (const char of trim(userMessage)) {
    const size = Buffer.byteLength(char);
    if (size > budget) break;
    kept += char;
    budget -= size;
  }
  return prefix + kept;
}

/** What a message asks for: the text after the last request marker, or all of it. */
export function promptRequest(text: string): string {
  const at = text.lastIndexOf(REQUEST_MARKER);
  return trim(at < 0 ? text : text.slice(at + REQUEST_MARKER.length));
}

export function threadTitleOutputSchema(): Record<string, unknown> {
  return {
    type: 'object',
    properties: { title: { type: 'string', minLength: 1, maxLength: THREAD_TITLE_MAX_CHARS } },
    required: ['title'],
    additionalProperties: false,
  };
}

/** The terminal's own reading of the helper's answer, step for step. Null means no title. */
export function parseThreadTitle(raw: string): string | null {
  const response = trim(raw);
  if (!response.startsWith('{')) return null;
  let parsed: unknown;
  try { parsed = JSON.parse(response); } catch { return null; }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const keys = Object.keys(parsed);
  const title = (parsed as { title?: unknown }).title;
  if (keys.length !== 1 || keys[0] !== 'title' || typeof title !== 'string') return null;
  const chars = [...trim(title)];
  while (chars.length && QUOTES.has(chars[0]!)) chars.shift();
  while (chars.length && QUOTES.has(chars.at(-1)!)) chars.pop();
  let text = trim(chars.join('')).split(WS_RUNS).filter(Boolean).join(' ');
  text = text.replace(/[.?!]+$/u, '').replace(TRAILING_WS, '');
  if (!text) return null;
  return [...text].slice(0, THREAD_TITLE_MAX_CHARS).join('');
}

export interface CodexTitleRequest {
  cwd: string;
  /** The Turn's prompt, as the Operator sent it. */
  userMessage: string;
  env?: Record<string, string>;
  /** The Session's model, used unless the terminal's own titling model applies. */
  model: string | null;
  modelProvider: string | null;
  /** The Session's permission profile; a custom one is kept, as the terminal keeps it. */
  activePermissionProfile?: string | null;
  signal?: AbortSignal;
}

/** Resolves to a title, or null when there is nothing to name from. Throws when asking failed. */
export type CodexThreadTitler = (request: CodexTitleRequest) => Promise<string | null>;

export interface CodexThreadTitlerOptions {
  bin?: string;
  /** For reading the configuration and starting the helper thread. */
  startTimeoutMs?: number;
  /** For the helper's Turn, which is a model call. */
  turnTimeoutMs?: number;
}

/**
 * Asks a hidden helper thread for a name, in its own short-lived `codex app-server`:
 * the Session's server raises every notification as the Session's own. The helper is
 * ephemeral and read-only, with hooks, tools, skills, web search and MCP servers off,
 * exactly as Codex's terminal starts its own, and it is refused anything it asks for.
 */
export async function requestCodexThreadTitle(request: CodexTitleRequest, options: CodexThreadTitlerOptions = {}): Promise<string | null> {
  const message = promptRequest(request.userMessage);
  if (!message) return null;
  if (request.signal?.aborted) throw new Error('cancelled');
  const child = spawn(options.bin ?? 'codex', ['app-server'], {
    cwd: request.cwd,
    env: { ...process.env, ...request.env, BOSS_HELPER: 'title' },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const closed = new Promise<void>((resolve) => child.once('close', () => resolve()));
  let threadId: string | null = null;
  let turnId: string | null = null;
  let answer: string | null = null;
  let finish!: { resolve(turn: TurnPayload): void; reject(error: Error): void };
  const finished = new Promise<TurnPayload>((resolve, reject) => { finish = { resolve, reject }; });
  finished.catch(() => {});
  const peer = new JsonRpcPeer((line) => child.stdin.write(line), {
    onNotification: (method, params) => {
      const p = (params && typeof params === 'object' ? params : {}) as { threadId?: string; turnId?: string; item?: ThreadItem; turn?: TurnPayload };
      if (!threadId || p.threadId !== threadId) return;
      if (method === METHOD.itemCompleted && p.item?.type === 'agentMessage' && (!turnId || !p.turnId || p.turnId === turnId)) {
        const text = typeof p.item.text === 'string' ? p.item.text : '';
        if (Buffer.byteLength(text) > STRUCTURED_RESPONSE_MAX_BYTES) finish.reject(new Error('the title helper answered at too great a length'));
        else answer = text;
      } else if (method === METHOD.turnCompleted && (!turnId || p.turn?.id === turnId)) {
        finish.resolve(p.turn ?? {});
      }
    },
    onRequest: (id) => peer.fail(id, -32000, HELPER_REFUSAL),
    onGarbage: () => {},
  });
  const fail = (error: Error) => { peer.close(error); finish.reject(error); };
  child.on('error', (error) => fail(error));
  child.once('close', () => fail(new Error('the Codex title helper exited')));
  child.stdin.on('error', () => {});
  child.stderr.resume();
  const decoder = createLineDecoder();
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => {
    try { for (const line of decoder.push(chunk)) peer.receive(line); }
    catch (error) { fail(error instanceof Error ? error : new Error(String(error))); }
  });
  let deadline = setTimeout(() => fail(new Error('the Codex title helper did not start in time')), options.startTimeoutMs ?? 30_000);
  const abort = () => fail(new Error('cancelled'));
  request.signal?.addEventListener('abort', abort, { once: true });
  try {
    await peer.request(METHOD.initialize, {
      clientInfo: { name: 'boss-agent', title: 'Boss Agent', version: '0.1.0' },
      capabilities: { experimentalApi: true, requestAttestation: false },
    });
    peer.notify(METHOD.initialized);
    const [config, account, models] = await Promise.allSettled([
      peer.request<{ config?: { model_provider?: string | null; mcp_servers?: unknown } }>(METHOD.configRead, { cwd: request.cwd, includeLayers: false }),
      peer.request<{ account?: { type?: string } | null }>(METHOD.accountRead, {}),
      listCodexModels(peer, true),
    ]);
    // The terminal will not start a helper whose MCP servers it cannot switch off.
    if (config.status === 'rejected') throw new Error('could not read the Codex configuration for the title helper');
    const provider = request.modelProvider ?? config.value.config?.model_provider ?? 'openai';
    const luna = provider === 'openai'
      && account.status === 'fulfilled' && account.value.account?.type === 'chatgpt'
      && models.status === 'fulfilled' && models.value.some((model) => model.model === THREAD_TITLE_MODEL);
    const model = luna ? THREAD_TITLE_MODEL : request.model;
    const servers = config.value.config?.mcp_servers;
    const custom = request.activePermissionProfile && !request.activePermissionProfile.startsWith(':') ? request.activePermissionProfile : null;
    const settings: Record<string, unknown> = {
      ...Object.fromEntries(HELPER_FEATURES_OFF.map((key) => [key, false])),
      web_search: 'disabled',
      ...(custom ? {} : { default_permissions: READ_ONLY_PROFILE }),
      ...(servers && typeof servers === 'object' && !Array.isArray(servers) && Object.keys(servers).length
        ? { mcp_servers: Object.fromEntries(Object.keys(servers).sort().map((name) => [name, { enabled: false }])) } : {}),
    };
    const started = await peer.request<ThreadResponse>(METHOD.threadStart, {
      ...(model ? { model } : {}),
      modelProvider: provider,
      cwd: request.cwd,
      ...(custom ? { permissions: custom } : { sandbox: 'read-only' }),
      runtimeWorkspaceRoots: [],
      ephemeral: true,
      environments: [],
      dynamicTools: [],
      selectedCapabilityRoots: [],
      config: settings,
    });
    threadId = started.thread?.id ?? null;
    if (!threadId) throw new Error('the Codex title helper started no thread');
    const confined = custom ? started.activePermissionProfile?.id === custom : started.sandbox?.type === 'readOnly';
    if (!confined) throw new Error('the Codex title helper did not start read-only');
    clearTimeout(deadline);
    deadline = setTimeout(() => fail(new Error('the Codex title helper did not answer in time')), options.turnTimeoutMs ?? 30_000);
    const turn = await peer.request<TurnStartResponse>(METHOD.turnStart, {
      threadId,
      input: [{ type: 'text', text: threadTitlePrompt(message), text_elements: [] }],
      outputSchema: threadTitleOutputSchema(),
      ...(luna ? { effort: 'low' } : {}),
    });
    turnId = turn.turn?.id ?? null;
    const completed = await finished;
    if (completed.status !== 'completed') throw new Error(`the Codex title helper's Turn ended ${completed.status ?? 'without a status'}`);
    if (answer === null) throw new Error('the Codex title helper completed without a response');
    return parseThreadTitle(answer);
  } finally {
    clearTimeout(deadline);
    request.signal?.removeEventListener('abort', abort);
    if (threadId && child.exitCode === null && child.signalCode === null) {
      const quick = <T>(work: Promise<T>) => Promise.race([work.catch(() => undefined), new Promise((resolve) => setTimeout(resolve, 2_000))]);
      if (request.signal?.aborted && turnId) await quick(peer.request(METHOD.turnInterrupt, { threadId, turnId }));
      await quick(peer.request(METHOD.threadUnsubscribe, { threadId }));
    }
    peer.close(new Error('the Codex title helper finished'));
    child.stdin.end();
    const terminate = setTimeout(() => child.kill('SIGTERM'), 500);
    const force = setTimeout(() => child.kill('SIGKILL'), 1_000);
    try { await closed; }
    finally { clearTimeout(terminate); clearTimeout(force); }
  }
}

/** Everything Codex's terminal switches off for its helper threads, as 0.166.0 lists it. */
const HELPER_FEATURES_OFF: readonly string[] = [
  ...['apps', 'code_mode', 'code_mode_only', 'context_management', 'current_time_reminder', 'deferred_executor',
    'enable_fanout', 'goals', 'hooks', 'image_generation', 'memories', 'multi_agent', 'multi_agent_v2', 'plugins',
    'request_permissions_tool', 'shell_snapshot', 'shell_tool', 'standalone_web_search', 'token_budget', 'tool_suggest',
    'unified_exec', 'view_image'].map((feature) => `features.${feature}`),
  'cloud.skills.enabled',
  'skills.include_instructions',
  'tools.experimental_request_user_input.enabled',
  'tools.update_plan.enabled',
];

/** Runs at most `max` helpers at once across a Node's Sessions; the rest wait their turn. */
export function limitCodexThreadTitler(titler: CodexThreadTitler, max: number): CodexThreadTitler {
  let running = 0;
  const waiting: Array<() => void> = [];
  return async (request) => {
    if (running >= max) await new Promise<void>((resolve) => waiting.push(resolve));
    running++;
    try {
      if (request.signal?.aborted) throw new Error('cancelled');
      return await titler(request);
    } finally {
      running--;
      waiting.shift()?.();
    }
  };
}
