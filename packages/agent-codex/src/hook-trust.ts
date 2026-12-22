import { spawn } from 'node:child_process';
import { createLineDecoder } from '@boss/protocol';
import { METHOD } from './app-server.js';
import { JsonRpcPeer } from './jsonrpc.js';

/** One hook as Codex lists it, with the hash its trust is kept under. */
export interface CodexListedHook {
  key: string;
  command: string | null;
  currentHash: string | null;
  trustStatus: string | null;
}

export interface CodexHookTrustOptions {
  bin: string;
  env?: NodeJS.ProcessEnv;
  /** Where Codex looks for hooks; the Boss's home lists theirs. */
  cwd: string;
  /** Whether a hook's command is one Boss Agent wrote; only those are trusted. */
  owns: (command: string) => boolean;
  /** The hooks file Boss Agent wrote; a hook listed from any other is never trusted. */
  hooksPath: string;
  timeoutMs?: number;
}

export interface CodexHookTrustResult {
  /** Boss Agent's hooks Codex lists. */
  listed: number;
  /** How many of them this trusted now. */
  trusted: number;
}

/**
 * Trusts the hooks Boss Agent itself wrote into Codex's hooks file, as its Boss chose
 * (ADR-0050), and as Orca trusts its own: through Codex's own server, which computes
 * each hook's hash and writes the trust the way its `/hooks` "Trust all" does. Hooks
 * anyone else wrote are left to the Boss. Throws when Codex does not keep the trust.
 */
export async function trustOwnCodexHooks(options: CodexHookTrustOptions): Promise<CodexHookTrustResult> {
  const child = spawn(options.bin, ['app-server'], { cwd: options.cwd, env: { ...(options.env ?? process.env), BOSS_HELPER: 'hooks' }, stdio: ['pipe', 'pipe', 'pipe'] });
  const closed = new Promise<void>((resolve) => child.once('close', () => resolve()));
  const peer = new JsonRpcPeer((line) => child.stdin.write(line), {
    onNotification: () => {},
    onRequest: (id) => peer.fail(id, -32601, 'the hook trust helper answers no requests'),
    onGarbage: () => {},
  });
  child.on('error', (error) => peer.close(error));
  child.once('close', () => peer.close(new Error('the Codex hook trust helper exited')));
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
    peer.close(new Error('the Codex hook trust helper timed out'));
    child.kill('SIGTERM');
  }, options.timeoutMs ?? 30_000);
  try {
    await peer.request(METHOD.initialize, {
      clientInfo: { name: 'boss-agent', title: 'Boss Agent', version: '0.1.0' },
      capabilities: { experimentalApi: true },
    });
    peer.notify(METHOD.initialized);
    const ours = ownHooks(await peer.request(METHOD.hooksList, { cwds: [options.cwd] }), options);
    const needing = ours.filter((hook) => hook.trustStatus !== 'trusted' && hook.currentHash);
    if (needing.length) {
      await peer.request(METHOD.configBatchWrite, {
        edits: [{ keyPath: 'hooks.state', value: Object.fromEntries(needing.map((hook) => [hook.key, { trusted_hash: hook.currentHash }])), mergeStrategy: 'upsert' }],
        reloadUserConfig: true,
      });
      const left = ownHooks(await peer.request(METHOD.hooksList, { cwds: [options.cwd] }), options).filter((hook) => hook.trustStatus !== 'trusted');
      if (left.length) throw new Error(`Codex left ${left.length} of Boss Agent's hooks ${left[0]?.trustStatus ?? 'untrusted'}`);
    }
    return { listed: ours.length, trusted: needing.length };
  } finally {
    clearTimeout(deadline);
    peer.close(new Error('hook trust finished'));
    child.stdin.end();
    const force = setTimeout(() => child.kill('SIGKILL'), 500);
    try { await closed; } finally { clearTimeout(force); }
  }
}

/** The hooks Codex lists that Boss Agent wrote, in its own hooks file, once each. */
export function ownHooks(result: unknown, options: Pick<CodexHookTrustOptions, 'owns' | 'hooksPath'>): CodexListedHook[] {
  const data = result && typeof result === 'object' && Array.isArray((result as { data?: unknown }).data) ? (result as { data: unknown[] }).data : [];
  const seen = new Set<string>();
  const hooks: CodexListedHook[] = [];
  for (const entry of data) {
    const listed = entry && typeof entry === 'object' && Array.isArray((entry as { hooks?: unknown }).hooks) ? (entry as { hooks: Record<string, unknown>[] }).hooks : [];
    for (const hook of listed) {
      if (typeof hook?.key !== 'string' || seen.has(hook.key)) continue;
      const command = typeof hook.command === 'string' ? hook.command : null;
      // A key names the file the hook is declared in, then its event and position.
      if (!command || !options.owns(command) || !hook.key.startsWith(`${options.hooksPath}:`)) continue;
      seen.add(hook.key);
      hooks.push({
        key: hook.key, command,
        currentHash: typeof hook.currentHash === 'string' ? hook.currentHash : null,
        trustStatus: typeof hook.trustStatus === 'string' ? hook.trustStatus : null,
      });
    }
  }
  return hooks;
}
