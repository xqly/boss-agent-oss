import { spawn } from 'node:child_process';
import { createLineDecoder, type AgentModelOption, type AgentOptions } from '@boss/protocol';
import { METHOD } from './app-server.js';
import { JsonRpcPeer } from './jsonrpc.js';

/** The native work modes, independent of the /approvals permission presets. */
export const CODEX_WORK_MODES: readonly string[] = ['default', 'plan'];

export interface CodexModel {
  model?: string;
  displayName?: string;
  hidden?: boolean;
  isDefault?: boolean;
  supportedReasoningEfforts?: Array<{ reasoningEffort?: string }>;
  defaultReasoningEffort?: string | null;
}

/**
 * Reads only native metadata. No thread is opened, no prompt is submitted, and the
 * server is always reaped, including when initialization or discovery times out.
 */
export async function withCodexMetadata<T>(cwd: string, options: { bin?: string; timeoutMs?: number }, read: (peer: JsonRpcPeer) => Promise<T>): Promise<T> {
  const child = spawn(options.bin ?? 'codex', ['app-server'], { cwd, stdio: ['pipe', 'pipe', 'pipe'] });
  const closed = new Promise<void>((resolve) => child.once('close', () => resolve()));
  const peer = new JsonRpcPeer((line) => child.stdin.write(line), {
    onNotification: () => {},
    onRequest: (id) => peer.fail(id, -32601, 'metadata discovery cannot answer requests'),
    onGarbage: () => {},
  });
  child.on('error', (error) => peer.close(error));
  child.once('close', () => peer.close(new Error('Codex metadata server exited')));
  child.stdin.on('error', () => {});
  child.stderr.resume();
  const decoder = createLineDecoder();
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => {
    try {
      for (const line of decoder.push(chunk)) peer.receive(line);
    } catch (error) {
      peer.close(error instanceof Error ? error : new Error(String(error)));
    }
  });
  const deadline = setTimeout(() => {
    peer.close(new Error('Codex metadata discovery timed out'));
    child.kill('SIGTERM');
  }, options.timeoutMs ?? 5_000);

  try {
    await peer.request(METHOD.initialize, {
      clientInfo: { name: 'boss-agent', title: 'Boss Agent', version: '0.1.0' },
      capabilities: { experimentalApi: true },
    });
    peer.notify(METHOD.initialized);
    return await read(peer);
  } finally {
    clearTimeout(deadline);
    peer.close(new Error('metadata discovery finished'));
    child.stdin.end();
    const force = setTimeout(() => child.kill('SIGKILL'), 500);
    try { await closed; }
    finally { clearTimeout(force); }
  }
}

/** Every page of Codex's model catalog; `includeHidden` adds models its picker leaves out. */
export async function listCodexModels(peer: JsonRpcPeer, includeHidden = false): Promise<CodexModel[]> {
  const models: CodexModel[] = [];
  const cursors = new Set<string>();
  let cursor: string | null = null;
  do {
    const page: { data?: CodexModel[]; nextCursor?: string | null } = await peer.request(METHOD.modelList, { cursor, limit: 100, includeHidden });
    if (!Array.isArray(page.data)) throw new Error('Codex returned no model catalog');
    models.push(...page.data);
    cursor = page.nextCursor ?? null;
    if (cursor && (cursors.has(cursor) || cursors.size >= 20)) throw new Error('Codex model pagination did not finish');
    if (cursor) cursors.add(cursor);
  } while (cursor);
  return models;
}

export async function readCodexOptions(cwd: string, options: { bin?: string; timeoutMs?: number } = {}): Promise<AgentOptions> {
  return withCodexMetadata(cwd, options, async (peer) => {
    const [modelsResult, configResult, modesResult] = await Promise.allSettled([
      listCodexModels(peer),
      peer.request<{ config?: { model?: string | null; model_reasoning_effort?: string | null } }>(METHOD.configRead, { cwd, includeLayers: false }),
      peer.request<{ data?: Array<{ mode?: string | null }> }>(METHOD.collaborationModeList, {}),
    ]);
    // A failed model catalog must be visible; inventing a list would hide access or
    // provider differences. The page can still accept a manually entered model.
    if (modelsResult.status === 'rejected') throw modelsResult.reason;
    const native = modelsResult.value;
    const config = configResult.status === 'fulfilled' ? configResult.value.config : null;
    const modes = modesResult.status === 'fulfilled'
      ? modesResult.value.data?.flatMap((entry) => entry.mode && CODEX_WORK_MODES.includes(entry.mode) ? [entry.mode] : []) ?? []
      : [...CODEX_WORK_MODES];
    const models: AgentModelOption[] = native.flatMap((model) => typeof model.model === 'string' && model.model && !model.hidden ? [{
      id: model.model,
      label: model.displayName || model.model,
      reasoning_efforts: [...new Set((model.supportedReasoningEfforts ?? []).flatMap((entry) => typeof entry.reasoningEffort === 'string' && entry.reasoningEffort ? [entry.reasoningEffort] : []))],
      default_reasoning_effort: model.defaultReasoningEffort ?? null,
    }] : []);
    return {
      models,
      reasoning_efforts: [...new Set(models.flatMap((model) => model.reasoning_efforts))],
      work_modes: [...new Set(modes)],
      default_model: config?.model ?? native.find((model) => model.isDefault)?.model ?? null,
      default_reasoning_effort: config?.model_reasoning_effort ?? null,
      ...(configResult.status === 'rejected' || modesResult.status === 'rejected' ? { incomplete: true } : {}),
    };
  });
}
