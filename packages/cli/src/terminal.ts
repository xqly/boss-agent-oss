import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { homedir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { ClaudeTerminalHost, TerminalHostError, readClaudeSessionRegistry, terminalRoot, terminalProcessStart, type TerminalBinding } from '@boss/agent-claude';
import { agentCommandFor, loadConfig, type DaemonConfig } from '@boss/daemon';
import { translator } from '@boss/i18n';
import { NAMES, OWNER_SENTINEL } from '@boss/protocol';
import { resolveHookEntry, shellQuote } from './hook-command.js';
import { collectStatus } from './status.js';
import { agentPaths, isClaudeWrapper, locateAgent } from './agent-locate.js';
import { throughCurrent } from './runtime-release.js';

/** The wrapper and open terminals keep this path, longer than a release does. */
const entry = throughCurrent(fileURLToPath(new URL('./main.js', import.meta.url)));
/** Whether a `claude` wrapper is the one `boss terminal install` writes. */
const isOurWrapper = (text: string) => /# boss persistent Claude wrapper v1\n/.test(text);

/**
 * The terminal host's own options, independent of the user's tmux configuration. Esc
 * waits 10 ms for the rest of a key sequence, tmux 3.5's default, instead of tmux 3.4's
 * half second, which every editor in a Shell (ADR-0024) and Claude's Esc would feel.
 */
export const TERMINAL_HOST_OPTIONS = [
  'set -g exit-empty off', 'set -g destroy-unattached off', 'set -g remain-on-exit on',
  'set -g history-limit 1000', 'set -g update-environment ""', 'set -s escape-time 10',
] as const;

function requireTerminalTools(): void {
  try {
    execFileSync('flock', ['--version'], { timeout: 3000, stdio: 'ignore' });
    const version = /tmux (?:next-)?(\d+)\.(\d+)/.exec(execFileSync('tmux', ['-V'], { encoding: 'utf8', timeout: 3000, stdio: ['ignore', 'pipe', 'pipe'] }));
    if (version && (Number(version[1]) > 3 || (Number(version[1]) === 3 && Number(version[2]) >= 4))) return;
  } catch { /* Report a translated prerequisite instead of a spawn error. */ }
  throw new TerminalHostError('tmuxRequired');
}

/** Opaque native arguments must never be parsed by the general Boss Agent flag parser. */
export function isManagedClaudeInvocation(args: string[], tty: boolean): boolean {
  if (!tty || args.some((arg) => ['-p', '--print', '-h', '--help', '-v', '--version', '--input-format', '--output-format'].includes(arg) || /^--(?:print|help|version|input-format|output-format)=/.test(arg))) return false;
  return !['auth', 'mcp', 'plugin', 'plugins', 'install', 'update', 'doctor', 'setup-token', 'remote-control', 'rc', 'agents'].includes(args[0] ?? '');
}

/**
 * The Claude the wrapper runs: the one tasks run (ADR-0050), the Boss's command first,
 * then their own install, then Boss Agent's copy, never this wrapper itself.
 */
export function claudeExecutable(config: DaemonConfig, env: NodeJS.ProcessEnv = process.env): string {
  const located = locateAgent({ kind: 'claude', command: agentCommandFor(config, 'claude'), paths: agentPaths(env, config.home), pathDirs: (env.PATH ?? '').split(':').filter(Boolean) });
  if (!located || !existsSync(located.path) || isClaudeWrapper(located.path)) throw new TerminalHostError('binaryMissing');
  return resolve(located.path);
}

/** What Claude runs with in a terminal too: the Boss's variables for it, and its own updater off. */
function claudeEnvironment(config: DaemonConfig, env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return { ...env, DISABLE_AUTOUPDATER: '1', ...(config.agent.perKind.claude?.env ?? {}) };
}

/** Only Boss Agent's own generated wrapper is replaced or removed. The native file stays. */
export function installTerminalWrapper(config: DaemonConfig, install: boolean): string {
  if (process.platform !== 'linux') throw new TerminalHostError('linuxOnly');
  const directory = join(config.home, 'bin');
  const wrapper = join(directory, 'claude');
  if (existsSync(wrapper) && !isOurWrapper(readFileSync(wrapper, 'utf8'))) throw new TerminalHostError('foreignWrapper');
  if (!install) { rmSync(wrapper, { force: true }); return wrapper; }
  requireTerminalTools();
  // Found at each launch, as tasks find it: an executable recorded here would become the Boss's command.
  claudeExecutable(config);
  if (!config.configPath) throw new TerminalHostError('unavailable');
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const command = [process.execPath, entry, 'terminal', 'launch', '--config', config.configPath, '--'].map(shellQuote).join(' ');
  writeFileSync(wrapper, `#!/bin/sh\n# ${NAMES.marker} persistent Claude wrapper v1\nexec ${command} "$@"\n`, { mode: 0o700 });
  chmodSync(wrapper, 0o700);
  return wrapper;
}

function hostFor(config: DaemonConfig): ClaudeTerminalHost { return new ClaudeTerminalHost(terminalRoot(config.socketPath)); }

export async function runTerminal(argv: string[]): Promise<number> {
  const action = argv[0];
  const divider = argv.indexOf('--');
  const own = divider < 0 ? argv.slice(1) : argv.slice(1, divider);
  const at = own.indexOf('--config');
  const config = loadConfig(at < 0 ? undefined : own[at + 1]);
  const text = translator(config.language);
  const host = hostFor(config);
  if (action === 'install' || action === 'uninstall') {
    const wrapper = installTerminalWrapper(config, action === 'install');
    process.stdout.write(text.t(action === 'install' ? 'terminal.installed' : 'terminal.uninstalled', { path: wrapper, dir: dirname(wrapper) }) + '\n');
    return 0;
  }
  if (action === 'start') {
    if (process.platform !== 'linux') throw new TerminalHostError('linuxOnly');
    requireTerminalTools();
    mkdirSync(host.root, { recursive: true, mode: 0o700 });
    if (host.server()) throw new TerminalHostError('alreadyRunning');
    const configFile = join(host.root, 'tmux.conf');
    // Independent from the user's tmux config, default socket and login cgroup.
    const reclaim = [process.execPath, entry, 'terminal', 'reattach', '--config', config.configPath ?? '', '--', '#{session_name}'].map(shellQuote).join(' ');
    writeFileSync(configFile, [
      ...TERMINAL_HOST_OPTIONS,
      `bind-key w detach-client -E ${shellQuote(reclaim)}`,
    ].join('\n') + '\n', { mode: 0o600 });
    const child = spawn('tmux', ['-D', '-S', host.socket, '-f', configFile], { stdio: 'inherit' });
    return await waitChild(child, true);
  }
  if (action === 'exec' || action === 'hook') {
    const id = divider < 0 ? '' : argv[divider + 1] ?? '';
    if (action === 'hook') return runHook(host, id, text.t('terminal.inputMismatch'));
    const row = host.store.read(id);
    if (!row) throw new TerminalHostError('missing');
    const hookCommand = [row.node, row.entry, 'terminal', 'hook', '--config', config.configPath ?? '', '--', id].map(shellQuote).join(' ');
    const settings = { hooks: Object.fromEntries(['SessionStart', 'SessionEnd', 'UserPromptSubmit', 'PermissionRequest', 'Elicitation', 'PreToolUse', 'PostToolUse', 'SubagentStart', 'SubagentStop', 'Stop', 'StopFailure'].map((name) => [name, [{ ...(name === 'PermissionRequest' || name === 'PreToolUse' ? { matcher: '*' } : {}), hooks: [{ type: 'command', command: hookCommand, ...(name === 'PermissionRequest' || name === 'Elicitation' ? { timeout: 604800 } : {}) }] }]])) };
    // Merge the caller's inline/file settings instead of shadowing its hooks.
    const args = [...row.args];
    const settingsAt = args.map((arg, index) => arg === '--settings' || arg.startsWith('--settings=') ? index : -1).filter((index) => index >= 0).pop() ?? -1;
    if (settingsAt >= 0) {
      const inline = args[settingsAt]!.startsWith('--settings=');
      const value = inline ? args[settingsAt]!.slice('--settings='.length) : args[settingsAt + 1];
      let prior;
      try { prior = JSON.parse(value?.startsWith('{') ? value : readFileSync(value!, 'utf8')); } catch { throw new TerminalHostError('settingsInvalid'); }
      for (const [name, hooks] of Object.entries(settings.hooks)) prior.hooks = { ...prior.hooks, [name]: [...(prior.hooks?.[name] ?? []), ...hooks] };
      args.splice(settingsAt, inline ? 1 : 2, '--settings', JSON.stringify(prior));
    } else args.push('--settings', JSON.stringify(settings));
    const env: NodeJS.ProcessEnv = { ...row.env, TERM: process.env.TERM ?? row.env.TERM, TMUX: process.env.TMUX, TMUX_PANE: process.env.TMUX_PANE };
    delete env.BOSS_PTY_SESSION; delete env.BOSS_PTY_SOCKET;
    const child = spawn(row.bin, args, { cwd: row.cwd, env, stdio: 'inherit' });
    const waiting = waitChild(child, true);
    if (child.pid) await host.store.locked(id, (current) => { current.pid = child.pid; current.pidStart = terminalProcessStart(child.pid!) ?? undefined; });
    const code = await waiting;
    await host.store.locked(id, (current) => { current.state = 'exited'; if (current.exit !== 'explicit') current.exit = code === 0 ? 'explicit' : 'lost'; });
    return code;
  }
  if (action === 'reattach') {
    const prefix = host.names.session;
    const named = argv[divider + 1];
    const id = named?.startsWith(prefix) ? named.slice(prefix.length) : named;
    if (!id) throw new TerminalHostError('missing');
    return attachTerminal(host, id);
  }
  if (action !== 'launch') throw new TerminalHostError('usage');
  const native = divider < 0 ? [] : argv.slice(divider + 1);
  const bin = claudeExecutable(config);
  const environment = claudeEnvironment(config, process.env);
  if (!isManagedClaudeInvocation(native, !!process.stdin.isTTY && !!process.stdout.isTTY) || process.env.BOSS_HELPER) {
    return waitChild(spawn(bin, native, { stdio: 'inherit', env: environment }), true);
  }
  if (process.platform !== 'linux') throw new TerminalHostError('linuxOnly');
  if (!host.server()) throw new TerminalHostError('unavailable');
  const status = await collectStatus(config.configPath ?? undefined);
  const resumeAt = native.findIndex((arg) => arg === '--resume' || arg === '-r');
  const resumeId = resumeAt >= 0 ? native[resumeAt + 1] : null;
  if (resumeId && !native.includes('--fork-session')) {
    const live = host.store.find(resumeId);
    if (live && host.live(live)) return attachTerminal(host, live.id);
  }
  if (!status.runtimeRunning || !status.runtimeFeatures?.includes('session.input')) throw new TerminalHostError('runtimeRequired');
  const id = randomUUID();
  const nativeIdAt = native.indexOf('--session-id');
  const nativeId = nativeIdAt >= 0 ? native[nativeIdAt + 1] ?? null : resumeId && /^[a-f0-9-]{36}$/.test(resumeId) ? resumeId : null;
  const args = [...native];
  const selecting = native.some((arg) => ['--resume', '-r', '--continue', '-c', '--fork-session'].includes(arg));
  if (!nativeId && !selecting) args.push('--session-id', id);
  const row: TerminalBinding = {
    id, nativeId: nativeId ?? (!selecting ? id : null), pane: null, server: host.server(), cwd: process.cwd(), bin, args,
    node: process.execPath, entry, config: config.configPath ?? undefined, hook: [throughCurrent(resolveHookEntry()), `--owner=${OWNER_SENTINEL}`, '--agent=claude', '--turns', `--socket=${config.socketPath}`, `--audit=${config.auditLogPath}`],
    env: Object.fromEntries(Object.entries(environment).filter((entry): entry is [string, string] => entry[1] !== undefined)),
    input: { owner: 'terminal', generation: 0, pending: false, attention: false }, state: 'starting', exit: null, transcript: null, deliveries: [], createdAt: Date.now(),
  };
  const create = async () => {
    if (row.nativeId) {
      const previous = host.store.find(row.nativeId);
      if (previous && host.live(previous)) return previous.id;
      const external = status.sessions.find((session) => session.agent_session_id === row.nativeId && session.state !== 'exited' && session.agent_pid);
      if (external) try { process.kill(external.agent_pid!, 0); throw new TerminalHostError('alreadyOwned'); } catch (error) {
        if (error instanceof TerminalHostError || (error as NodeJS.ErrnoException).code !== 'ESRCH') throw new TerminalHostError('alreadyOwned');
      }
      // Claude's own register names every process with this conversation open, the
      // Runtime's included: a task Boss Agent started, or a terminal conversation it took
      // over (ADR-0025). Claude itself lets a second process write it, which splits it.
      const configDir = process.env.CLAUDE_CONFIG_DIR?.trim() || join(homedir(), '.claude');
      const holder = readClaudeSessionRegistry(join(configDir, 'sessions')).entries
        .find((entry) => entry.sessionId === row.nativeId && entry.procStart !== null && terminalProcessStart(entry.pid) === entry.procStart);
      if (holder) {
        const known = status.sessions.find((session) => session.agent_session_id === row.nativeId);
        throw new TerminalHostError(known && (known.origin === 'daemon' || known.agent_pid === null) ? 'runtimeOwned' : 'alreadyOwned');
      }
    }
    host.store.write(row);
    const command = [row.node, row.entry, 'terminal', 'exec', '--config', config.configPath ?? '', '--', row.id].map(shellQuote).join(' ');
    // A gate prevents the first hook from racing assignment of the pane's identity.
    const launch = `tmux -S ${shellQuote(host.socket)} wait-for ${shellQuote(id)}; exec ${command}`;
    const pane = host.command(['new-session', '-d', '-P', '-F', '#{pane_id}', '-s', host.names.session + id, '-c', row.cwd, launch]).trim();
    await host.store.locked(id, (current) => {
      current.pane = pane;
      host.command(['set-option', '-p', '-t', pane, host.names.host, id]);
      host.command(['set-option', '-t', pane, host.names.input, 'terminal']);
    });
    host.command(['wait-for', '-S', id]);
    return id;
  };
  const hostId = row.nativeId && /^[a-f0-9-]{36}$/.test(row.nativeId)
    ? await host.store.identityLocked(row.nativeId, create) : await create();
  return attachTerminal(host, hostId);
}

export async function attachTerminal(host: ClaudeTerminalHost, id: string): Promise<number> {
  const row = host.store.read(id);
  if (!row || !host.live(row)) throw new TerminalHostError('missing');
  const env = { ...process.env }; delete env.TMUX;
  const child = spawn('tmux', ['-S', host.socket, '-N', 'attach-session', '-E', '-r', '-t', host.names.session + row.id], { stdio: 'inherit', env });
  const done = waitChild(child, false);
  let finished = false;
  void done.then(() => { finished = true; });
  // Attach read-only before claiming; no unowned keyboard bytes can reach Claude.
  for (let at = 0; at < 150 && !finished; at++) {
    await delay(100);
    if (child.pid && await host.claimLocal(id, child.pid)) break;
  }
  return done;
}

export async function runAttach(sessionId: string, configPath?: string): Promise<number> {
  const config = loadConfig(configPath);
  const host = hostFor(config);
  const status = await collectStatus(config.configPath ?? undefined);
  const candidates = status.sessions.filter((s) => s.id === sessionId || s.agent_session_id === sessionId || s.id.startsWith(sessionId));
  const row = candidates.length === 1 && candidates[0]!.agent_session_id ? host.store.find(candidates[0]!.agent_session_id!) : host.store.read(sessionId);
  if (!row) throw new TerminalHostError('missing');
  return attachTerminal(host, row.id);
}

async function runHook(host: ClaudeTerminalHost, id: string, mismatch: string): Promise<number> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of process.stdin) { size += chunk.length; if (size > 8 * 1024 * 1024) return 2; chunks.push(Buffer.from(chunk)); }
  const raw = Buffer.concat(chunks).toString('utf8');
  const payload = JSON.parse(raw);
  const accepted = await host.recordHook(id, payload);
  if (!accepted) {
    if (payload.hook_event_name === 'UserPromptSubmit') { process.stderr.write(mismatch + '\n'); return 2; }
    return 0;
  }
  const row = host.store.read(id)!;
  const child = spawn(process.execPath, row.hook, { env: row.env, stdio: ['pipe', 'inherit', 'inherit'] });
  child.stdin!.on('error', () => {});
  child.stdin!.end(raw);
  return waitChild(child, true);
}

function waitChild(child: ReturnType<typeof spawn>, signals: boolean): Promise<number> {
  return new Promise((resolve, reject) => {
    const term = () => child.kill('SIGTERM');
    const interrupt = () => child.kill('SIGINT');
    if (signals) { process.on('SIGTERM', term); process.on('SIGINT', interrupt); }
    const clean = () => { process.off('SIGTERM', term); process.off('SIGINT', interrupt); };
    child.once('error', (error) => { clean(); reject(error); });
    child.once('exit', (code, signal) => { clean(); resolve(code ?? (signal ? 128 : 1)); });
  });
}
