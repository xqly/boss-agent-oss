import { claudePromptSupported } from './skills.js';
import { boxShows, messageBoxText, sameMessage } from './message-box.js';
import { NAMES, type AgentSkill, type Names } from '@boss/protocol';
import { claudeBackground, claudeLaunch } from '@boss/hook';
import { backgroundGone, keepBackgroundDetails, normalizeSessionState, recordBackgroundLaunch, retainsBackground, withBackgroundLaunches, type BackgroundLaunches, type SessionBackground, type SessionState } from '@boss/protocol';
import { createHash, randomUUID } from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { english } from '@boss/i18n';
import type { SessionInputControl, TerminalSessionController, TerminalRequestObserver } from '@boss/protocol';
import { readClaudeStopOutcome, readClaudeTranscriptInterrupted, readClaudeTranscriptTail } from './transcript.js';

export interface TerminalDelivery {
  id: string;
  text: string;
  phase: 'dispatching' | 'accepted' | 'completed' | 'uncertain';
  at: number;
  nativeTurnId?: string;
}

/** Private launch/host state, independent of the execution Runtime's lifetime. */
export interface TerminalBinding {
  id: string;
  nativeId: string | null;
  pane: string | null;
  server: string | null;
  pid?: number;
  pidStart?: string;
  cwd: string;
  bin: string;
  args: string[];
  node: string;
  entry: string;
  config?: string;
  hook: string[];
  env: Record<string, string>;
  input: SessionInputControl;
  /** Private startup phase prevents old transcript results from settling a host before it is ready. */
  state: SessionState | 'starting';
  exit: 'explicit' | 'lost' | null;
  transcript: string | null;
  deliveries: TerminalDelivery[];
  createdAt: number;
  baseline?: number;
  turnId?: string;
  backgroundTasks?: string[];
  pendingWork?: boolean;
  background?: SessionBackground;
  /** Background work the agent's tool calls started, by id, for the registry's list (ADR-0031). */
  launches?: BackgroundLaunches;
  lastStop?: { id: string; at: number; baseline?: number; text: string | null; outcome: 'completed' | 'failed' | 'interrupted' };
}

export class TerminalHostError extends Error {
  readonly key: string;
  readonly params = {};
  constructor(code: string) {
    const key = `terminal.${code}`;
    super(english.t(key as Parameters<typeof english.t>[0]));
    this.key = key;
  }
}

export function terminalRoot(socketPath: string): string {
  return join(dirname(socketPath), 'terminal-' + createHash('sha256').update(socketPath).digest('hex').slice(0, 8));
}

export function terminalProcessStart(pid: number): string | null {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    return fields[0] === 'Z' ? null : fields[19] ?? null;
  } catch { return null; }
}

/** Atomic files also let short-lived native hooks fence input while the Runtime is down. */
export class TerminalStore {
  private indexStamp = -1n;
  private nativeIndex = new Map<string, string>();
  constructor(readonly root: string) {}
  path(id: string): string {
    if (!/^[a-f0-9-]{36}$/.test(id)) throw new TerminalHostError('missing');
    return join(this.root, 'sessions', id + '.json');
  }
  read(id: string): TerminalBinding | null {
    try { return JSON.parse(readFileSync(this.path(id), 'utf8')) as TerminalBinding; } catch { return null; }
  }
  all(): TerminalBinding[] {
    try { return readdirSync(join(this.root, 'sessions')).flatMap((file) => {
      const id = file.replace(/\.json$/, '');
      return /^[a-f0-9-]{36}$/.test(id) ? [this.read(id)].filter((row): row is TerminalBinding => row !== null) : [];
    }); } catch { return []; }
  }
  find(nativeId: string): TerminalBinding | null {
    try {
      const stamp = statSync(join(this.root, 'sessions'), { bigint: true }).mtimeNs;
      if (stamp !== this.indexStamp) {
        this.nativeIndex.clear();
        for (const row of this.all().sort((a, b) => a.createdAt - b.createdAt)) if (row.nativeId) this.nativeIndex.set(row.nativeId, row.id);
        this.indexStamp = stamp;
      }
      const id = this.nativeIndex.get(nativeId);
      const row = id ? this.read(id) : null;
      return row?.nativeId === nativeId ? row : null;
    } catch { return null; }
  }
  write(row: TerminalBinding): void {
    mkdirSync(join(this.root, 'sessions'), { recursive: true, mode: 0o700 });
    const file = this.path(row.id);
    const temporary = file + '.' + randomUUID();
    const fd = openSync(temporary, 'wx', 0o600);
    try { writeFileSync(fd, JSON.stringify(row)); fsyncSync(fd); } finally { closeSync(fd); }
    renameSync(temporary, file);
    this.indexStamp = -1n;
    const directory = openSync(dirname(file), 'r');
    try { fsyncSync(directory); } finally { closeSync(directory); }
  }
  async identityLocked<T>(nativeId: string, operation: () => Promise<T>): Promise<T> {
    this.path(nativeId);
    const directory = join(this.root, 'identities');
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    return this.exclusive(join(directory, nativeId + '.lock'), operation);
  }
  async locked<T>(id: string, operation: (row: TerminalBinding) => T | Promise<T>): Promise<T> {
    return this.exclusive(this.path(id) + '.lock', async () => {
      const row = this.read(id);
      if (!row) throw new TerminalHostError('missing');
      const before = JSON.stringify(row);
      const result = await operation(row);
      if (JSON.stringify(row) !== before) this.write(row);
      return result;
    });
  }
  private async exclusive<T>(file: string, operation: () => Promise<T>): Promise<T> {
    const fd = openSync(file, 'a', 0o600);
    try {
      // Linux flock is tied to this inherited open-file description. The child
      // acquires it; the parent retains it until close, including across awaits.
      // Kernel release on process death needs no stale-lock deletion race.
      await new Promise<void>((resolve, reject) => {
        const child = spawn('flock', ['-x', '-w', '5', '3'], { stdio: ['ignore', 'ignore', 'ignore', fd] });
        child.once('error', reject);
        child.once('exit', (code) => code === 0 ? resolve() : reject(new TerminalHostError('busy')));
      });
      return await operation();
    } finally { closeSync(fd); }
  }

}

/** How long a remote message's paste may take to show in Claude's box before its Enter is withheld. */
const BOX_WAIT_MS = 3_000;

/** Screen recognition is only an input interlock, never the conversation transcript. */
export function emptyClaudePrompt(screen: string): boolean {
  // eslint-disable-next-line no-control-regex -- Terminal screen handling deliberately matches ANSI escape sequences.
  const ansi = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
  const lines = screen.trimEnd().split('\n');
  // A native prompt occupies a row between separator rules. A menu's selected
  // option can use the same chevron, but has no surrounding input rules.
  for (let at = lines.length - 1; at >= Math.max(0, lines.length - 18); at--) {
    const row = lines[at]!;
    const text = row.replace(ansi, '').trim();
    if (!text.startsWith('❯')) continue;
    const before = lines.slice(Math.max(0, at - 3), at).map((s) => s.replace(ansi, '').trim());
    const after = lines.slice(at + 1, at + 4).map((s) => s.replace(ansi, '').trim());
    const rule = (s: string) => /^[─━─-]{8,}$/.test(s);
    if (!before.some(rule) || !after.some(rule)) return false;
    const rest = text.slice(1).trim();
    if (!rest) return after.slice(0, after.findIndex(rule)).every((s) => !s);
    // Native placeholders are dimmed. A typed string with the same words is not.
    // eslint-disable-next-line no-control-regex -- Terminal screen handling deliberately matches ANSI escape sequences.
    if (/^Try ["“]/.test(rest) && /\x1b\[(?:2|[^m]*;2)m/.test(row)) return true;
    return false;
  }
  return false;
}

export class ClaudeTerminalHost implements TerminalSessionController {
  readonly store: TerminalStore;
  readonly socket: string;
  constructor(readonly root: string, private readonly tmux = 'tmux') {
    this.store = new TerminalStore(root);
    this.socket = join(root, 'server.sock');
  }
  /** The names inside the host's tmux server. */
  get names(): Names['tmux'] { return NAMES.tmux; }
  command(args: string[], input?: string): string {
    return execFileSync(this.tmux, ['-S', this.socket, '-N', ...args], { encoding: 'utf8', input, timeout: 3000, maxBuffer: 1024 * 1024, stdio: ['pipe', 'pipe', 'pipe'] });
  }
  server(): string | null {
    try {
      const pid = this.command(['display-message', '-p', '#{pid}']).trim();
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
      return pid + ':' + stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19];
    } catch { return null; }
  }
  live(row: TerminalBinding): boolean {
    if (!row.pane || !row.server || row.exit === 'explicit') return false;
    if (row.pid && row.pidStart && terminalProcessStart(row.pid) !== row.pidStart) return false;
    try { return this.server() === row.server && this.command(['display-message', '-p', '-t', row.pane, `#{pane_dead}:#{${this.names.host}}`]).trim() === `0:${row.id}`; } catch { return false; }
  }
  persistent(id: string): boolean { return this.store.find(id) !== null; }
  binding(id: string): TerminalBinding {
    const row = this.store.find(id);
    if (!row) throw new TerminalHostError('missing');
    return row;
  }
  controls(id: string) {
    const row = this.store.find(id);
    const live = row !== null && this.live(row);
    return { interrupt: live, kill: live, prompt: live && row.input.owner === 'remote' && !row.input.attention };
  }
  inputControl(id: string): SessionInputControl | undefined { return this.store.find(id)?.input; }
  executionState(id: string) {
    const row = this.store.find(id);
    return row && this.live(row) ? { state: normalizeSessionState(row.state), turn_id: row.turnId ?? null } : undefined;
  }
  clients(row: TerminalBinding): { name: string; readonly: boolean; pid: number }[] {
    if (!row.pane || !this.live(row)) return [];
    const session = this.command(['display-message', '-p', '-t', row.pane, '#{session_id}']).trim();
    return this.command(['list-clients', '-t', session, '-F', '#{client_name}\t#{client_readonly}\t#{client_pid}']).trim().split('\n').filter(Boolean)
      .map((line) => { const [name, readonly, pid] = line.split('\t'); return { name: name!, readonly: readonly === '1', pid: Number(pid) }; });
  }
  ready(row: TerminalBinding): boolean {
    if (row.state !== 'settled' || !this.live(row)) return false;
    return emptyClaudePrompt(this.command(['capture-pane', '-p', '-e', '-t', row.pane!]));
  }
  async switchInput(id: string, owner: 'terminal' | 'remote', generation: number): Promise<void> {
    const binding = this.binding(id);
    await this.store.locked(binding.id, (row) => {
      if (!this.live(row)) throw new TerminalHostError('unavailable');
      if (row.input.generation !== generation) throw new TerminalHostError('conflict');
      if (row.deliveries.some((d) => d.phase === 'dispatching')) throw new TerminalHostError('busy');
      if (owner === 'terminal') throw new TerminalHostError('attachToWrite');
      const clients = this.clients(row);
      for (const client of clients) if (!client.readonly) this.command(['switch-client', '-c', client.name, '-r']);
      if (!this.ready(row)) {
        for (const client of clients.filter((client) => !client.readonly)) this.command(['switch-client', '-c', client.name, '-r']);
        throw new TerminalHostError('draft');
      }
      row.input = { owner, generation: generation + 1, pending: false, attention: false };
      this.command(['set-option', '-t', row.pane!, this.names.input, owner]);
    });
  }
  async claimLocal(hostId: string, clientPid: number): Promise<boolean> {
    return this.store.locked(hostId, (row) => {
      if (!this.live(row)) throw new TerminalHostError('unavailable');
      if (row.deliveries.some((d) => d.phase === 'dispatching')) return false;
      const clients = this.clients(row);
      const target = clients.find((client) => client.pid === clientPid);
      if (!target) return false;
      for (const client of clients) if (!client.readonly) this.command(['switch-client', '-c', client.name, '-r']);
      row.input = { owner: 'terminal', generation: row.input.generation + 1, pending: false, attention: false };
      this.command(['set-option', '-t', row.pane!, this.names.input, 'terminal']);
      this.command(['switch-client', '-c', target.name, '-r']);
      return true;
    });
  }
  async refresh(id: string): Promise<void> {
    const known = this.store.find(id);
    if (!known) return;
    const aggregate = known.transcript && known.state === 'working'
      ? await readClaudeStopOutcome(known.transcript, known.lastStop?.baseline ?? known.baseline ?? 0) : null;
    const recoveredText = aggregate === 'completed' && !known.lastStop && known.transcript ? await readClaudeTranscriptTail(known.transcript) : null;
    let hasNewTranscript = false;
    try { hasNewTranscript = !!known.transcript && statSync(known.transcript).size > (known.baseline ?? 0); } catch { /* No native evidence. */ }
    const interrupted = known.transcript && known.state === 'working' && hasNewTranscript ? await readClaudeTranscriptInterrupted(known.transcript, known.baseline ?? 0) : false;
    await this.store.locked(known.id, (row) => {
      if (!this.live(row)) {
        if (row.background?.known && retainsBackground(row.background)) row.background = backgroundGone(row.background);
        return;
      }
      const current = row.turnId === known.turnId && row.baseline === known.baseline && row.lastStop?.at === known.lastStop?.at;
      if (current && aggregate === 'completed') {
        row.state = 'settled';
        if (!row.lastStop) {
          row.lastStop = { id: row.turnId ?? 'recovered-' + row.createdAt, at: Date.now(), text: recoveredText, outcome: 'completed' };
          row.background = keepBackgroundDetails({ tasks: row.background?.tasks ?? 0, scheduled: row.background?.scheduled ?? 0, known: false, observed_at: Date.now() }, row.background);
        }
      }
      if (current && aggregate === 'continued') row.lastStop = undefined;
      if (current && row.state === 'working' && row.lastStop && aggregate === null && Date.now() - row.lastStop.at > 605_000) {
        row.input.attention = true;
        row.state = 'settled';
        row.lastStop = { ...row.lastStop, outcome: 'failed', text: null };
      }
      if (current && interrupted) {
        row.state = 'settled';
        row.lastStop = { id: row.lastStop?.id ?? row.deliveries.find((d) => d.phase === 'accepted')?.nativeTurnId ?? 'interrupted-' + row.createdAt, at: Date.now(), text: null, outcome: 'interrupted' };
      }
      const dispatching = row.deliveries.find((d) => d.phase === 'dispatching');
      if (dispatching && Date.now() - dispatching.at > 10_000) {
        dispatching.phase = 'uncertain'; row.input.attention = true;
      }
      if (row.input.owner === 'terminal' && this.clients(row).every((client) => client.readonly)) {
        row.input = { ...row.input, owner: 'remote', generation: row.input.generation + 1 };
        this.command(['set-option', '-t', row.pane!, this.names.input, 'remote']);
      }
    });
  }
  delivery(id: string, commandId: string): TerminalDelivery['phase'] | null {
    return this.store.find(id)?.deliveries.find((delivery) => delivery.id === commandId)?.phase ?? null;
  }
  background(id: string): SessionBackground | undefined { return this.store.find(id)?.background; }
  async completed(id: string, commandId: string): Promise<void> {
    const known = this.binding(id);
    await this.store.locked(known.id, (row) => {
      const delivery = row.deliveries.find((d) => d.id === commandId);
      if (delivery?.phase === 'accepted') delivery.phase = 'completed';
      row.deliveries = row.deliveries.filter((d, at) => d.phase !== 'completed' || at >= row.deliveries.length - 32);
    });
  }
  async resume(id: string): Promise<boolean> {
    const known = this.binding(id);
    if (this.live(known)) return true;
    if (known.exit === 'explicit' || !known.nativeId || !this.server()) return false;
    return this.store.locked(known.id, (row) => {
      if (this.live(row)) return true;
      const kept: string[] = [];
      for (let at = 0; at < row.args.length; at++) {
        if (['--model', '--effort', '--permission-mode', '--settings', '--add-dir'].includes(row.args[at]!) && row.args[at + 1]) kept.push(row.args[at]!, row.args[++at]!);
      }
      row.args = ['--resume', row.nativeId!, ...kept];
      row.pid = undefined; row.pidStart = undefined;
      row.exit = null; row.state = 'starting'; row.input = { owner: 'remote', generation: row.input.generation + 1, pending: false, attention: false };
      this.store.write(row);
      const quote = (value: string) => "'" + value.replace(/'/g, "'\\''") + "'";
      const launch = [row.node, row.entry, 'terminal', 'exec', '--config', row.config ?? '', '--', row.id].map(quote).join(' ');
      try { this.command(['kill-session', '-t', this.names.session + row.id]); } catch { /* A new server has no old pane. */ }
      row.server = this.server();
      row.pane = this.command(['new-session', '-d', '-P', '-F', '#{pane_id}', '-s', this.names.session + row.id, '-c', row.cwd, `tmux -S ${quote(this.socket)} wait-for ${quote(row.id)}; exec ${launch}`]).trim();
      this.command(['set-option', '-p', '-t', row.pane, this.names.host, row.id]);
      this.store.write(row);
      this.command(['wait-for', '-S', row.id]);
      return true;
    });
  }
  async submit(id: string, text: string, commandId: string, skill?: AgentSkill): Promise<boolean> {
    const known = this.binding(id);
    const normalized = text.replace(/\r\n?/g, '\n').replace(/\t/g, '    ');
    if (!claudePromptSupported(normalized, skill)) throw new TerminalHostError('unsupportedInput');
    let fresh = false;
    return this.store.locked(known.id, (row) => {
      const old = row.deliveries.find((delivery) => delivery.id === commandId);
      if (old) {
        if (old.text !== normalized) throw new TerminalHostError('conflict');
        return true;
      }
      if (row.input.owner !== 'remote' || row.input.attention || !this.ready(row)) return false;
      if (this.clients(row).some((client) => !client.readonly)) return false;
      // Persist uncertainty before any bytes reach the native terminal.
      row.deliveries.push({ id: commandId, text: normalized, phase: 'dispatching', at: Date.now() });
      fresh = true;
      this.store.write(row);
      const buffer = this.names.buffer + randomUUID();
      this.command(['load-buffer', '-b', buffer, '-'], normalized);
      this.command(['paste-buffer', '-p', '-d', '-b', buffer, '-t', row.pane!]);
      // Kept separate from paste: Claude treats a pasted Enter as input text.
      return true;
    }).then(async (written) => {
      if (written && fresh && this.delivery(id, commandId) === 'dispatching') {
        await delay(100);
        for (const end = Date.now() + BOX_WAIT_MS; ; await delay(100)) {
          const row = this.store.read(known.id);
          if (!row || !this.live(row) || this.boxTook(row, normalized)) break;
          // Something else took the paste: no Enter, and the delivery turns uncertain.
          if (Date.now() >= end) return written;
        }
        await this.store.locked(known.id, (row) => {
          if (row.input.owner !== 'remote' || !this.live(row)) return;
          const delivery = row.deliveries.find((d) => d.id === commandId);
          if (delivery?.phase === 'dispatching') this.command(['send-keys', '-t', row.pane!, 'Enter']);
        });
      }
      return written;
    });
  }
  /**
   * Whether the Enter for a message just pasted may go: Claude's box shows it, or the
   * screen shows no box this code can read, which gets its Enter as before. A box that
   * stands without the message means something else took the paste, such as the question
   * Claude Code stands over its box at the end of a Turn with Yes chosen; an Enter would
   * answer that for the Operator (ADR-0019).
   */
  private boxTook(row: TerminalBinding, message: string): boolean {
    let screen: string;
    try { screen = this.command(['capture-pane', '-p', '-t', row.pane!]); } catch { return true; }
    const box = messageBoxText(screen.split('\n'));
    return box === null || boxShows(box, message);
  }
  async interrupt(id: string): Promise<boolean> {
    await this.refresh(id);
    const row = this.binding(id);
    if (!this.live(row) || !['working', 'parked'].includes(row.state)) return false;
    this.command(['send-keys', '-t', row.pane!, 'Escape']);
    for (let at = 0; at < 60; at++) {
      await delay(100);
      const current = this.store.read(row.id);
      if (!current || !this.live(current)) return false;
      if (current.state === 'settled') return true;
      // Esc interruptions do not always produce a hook. The Runtime separately
      // verifies the native transcript before publishing the interrupted result.
      if (current.transcript && await readClaudeTranscriptInterrupted(current.transcript)) { await this.refresh(id); return true; }
    }
    return false;
  }
  async kill(id: string): Promise<boolean> {
    const known = this.binding(id);
    const target = await this.store.locked(known.id, (row) => {
      if (!this.live(row)) return null;
      const pid = Number(this.command(['display-message', '-p', '-t', row.pane!, '#{pane_pid}']).trim());
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
      const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
      // The dedicated terminal's session leader owns this process group. Never
      // signal a shared shell, an unverifiable group or a reused identity.
      if (pid <= 1 || fields[2] !== String(pid) || fields[3] !== String(pid)) return null;
      const start = terminalProcessStart(pid);
      if (!start) return null;
      row.exit = 'explicit'; row.state = 'exited';
      return { pid, start, pane: row.pane!, server: row.server };
    });
    if (!target) return false;
    try { process.kill(-target.pid, 'SIGTERM'); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error; }
    for (let at = 0; at < 30 && terminalProcessStart(target.pid) === target.start; at++) await delay(100);
    if (terminalProcessStart(target.pid) === target.start) process.kill(-target.pid, 'SIGKILL');
    if (this.server() === target.server) {
      try {
        if (this.command(['display-message', '-p', '-t', target.pane, `#{${this.names.host}}`]).trim() === known.id) this.command(['kill-pane', '-t', target.pane]);
      } catch { /* Native exit may have removed its own pane. */ }
    }
    return !known.pid || terminalProcessStart(known.pid) !== known.pidStart;
  }
  /**
   * A new snapshot, with each listed task's launch added. One that could not read the
   * registry keeps the last list, with its time (ADR-0031).
   */
  private observed(row: TerminalBinding, read: SessionBackground | undefined, fallback: Omit<SessionBackground, 'observed_at'>): SessionBackground {
    return withBackgroundLaunches(read ?? keepBackgroundDetails({ ...fallback, observed_at: Date.now() }, row.background), row.launches);
  }
  /** A short-lived hook validates input before the model can receive it. */
  async recordHook(hostId: string, payload: Record<string, any>): Promise<boolean> {
    return this.store.locked(hostId, (row) => {
      if (typeof payload.session_id !== 'string') return false;
      if (row.nativeId && row.nativeId !== payload.session_id) {
        // /clear and /resume change native identity in the same pane. Never let
        // an old Session's queued input address the newly selected conversation.
        if (payload.hook_event_name !== 'SessionStart') return false;
        if (row.deliveries.some((d) => d.phase === 'dispatching' || d.phase === 'accepted') && !['clear', 'resume'].includes(payload.source)) return false;
        row.deliveries = [];
      }
      const collision = this.store.all().find((other) => other.id !== row.id && other.nativeId === payload.session_id && this.live(other));
      if (collision) return false;
      row.nativeId = payload.session_id;
      if (typeof payload.transcript_path === 'string') row.transcript = payload.transcript_path;
      switch (payload.hook_event_name) {
        case 'SessionStart': row.exit = null; row.state = payload.source === 'compact' ? row.state : 'settled'; break;
        case 'UserPromptSubmit': {
          try { row.baseline = row.transcript ? statSync(row.transcript).size : 0; } catch { row.baseline = 0; }
          row.lastStop = undefined;
          row.turnId = payload.turn_id ?? 'input-' + Date.now();
          const delivery = row.deliveries.find((d) => d.phase === 'dispatching');
          if (delivery) {
            // Claude cleans what is pasted before its hook sees it (`sameMessage`).
            if (typeof payload.prompt !== 'string' || !sameMessage(payload.prompt, delivery.text) || row.input.owner !== 'remote') {
              delivery.phase = 'uncertain'; row.input.attention = true; return false;
            }
            delivery.phase = 'accepted'; delivery.nativeTurnId = payload.turn_id;
          }
          row.state = 'working';
          break;
        }
        case 'PermissionRequest': case 'Elicitation': row.state = 'parked'; break;
        case 'PreToolUse': case 'PostToolUse': {
          row.state = 'working';
          const launched = claudeLaunch(payload);
          if (launched) row.launches = recordBackgroundLaunch(row.launches, launched, Date.now());
          break;
        }
        case 'SubagentStart':
          row.backgroundTasks = [...new Set([...(row.backgroundTasks ?? []), payload.agent_id].filter((id): id is string => typeof id === 'string'))];
          row.background = this.observed(row, claudeBackground(payload), { tasks: row.backgroundTasks.length, scheduled: row.background?.scheduled ?? 0, known: false });
          break;
        case 'SubagentStop':
          row.backgroundTasks = row.backgroundTasks?.filter((id) => id !== payload.agent_id);
          // The child no longer counts, but its report can still be on its way to the
          // parent: keep the process until the parent's next complete Stop registry.
          row.background = { ...this.observed(row, claudeBackground(payload), { tasks: row.backgroundTasks?.length ?? 0, scheduled: row.background?.scheduled ?? 0, known: false }), report_pending: true };
          break;
        case 'Stop': case 'StopFailure':
          if (payload.turn_id && row.turnId && payload.turn_id !== row.turnId) break;
          row.background = this.observed(row, claudeBackground(payload), { tasks: row.backgroundTasks?.length ?? 0, scheduled: row.background?.scheduled ?? 0, known: false });
          if (row.background.known) row.backgroundTasks = [];
          row.lastStop = { id: payload.turn_id ?? row.turnId ?? 'stop-' + Date.now(), at: Date.now(), text: payload.last_assistant_message ?? null, outcome: payload.hook_event_name === 'StopFailure' ? 'failed' : 'completed' };
          try { row.lastStop.baseline = row.transcript ? statSync(row.transcript).size : 0; } catch { row.lastStop.baseline = row.baseline; }
          row.state = payload.hook_event_name === 'StopFailure' ? 'settled' : 'working'; break;
        case 'SessionEnd':
          row.state = 'exited'; row.exit = 'explicit';
          if (row.background) row.background = backgroundGone(row.background);
          for (const delivery of row.deliveries) if (delivery.phase !== 'uncertain') delivery.phase = 'completed';
          break;
      }
      return true;
    });
  }
}

/** Observing/restarting this controller never owns or terminates a native process. */
export class ClaudePersistentTerminals implements TerminalRequestObserver {
  readonly agentKind = 'claude';
  readonly requestParkCapMs = null;
  readonly sessionControl: ClaudeTerminalHost;
  private watched = new Map<string, string>();
  private timer: NodeJS.Timeout | null = null;
  private polling = false;
  constructor(root: string, private readonly onError: (error: unknown) => void = () => {}) { this.sessionControl = new ClaudeTerminalHost(root); }
  start(handlers: Parameters<TerminalRequestObserver['start']>[0]): void {
    this.timer = setInterval(() => {
      if (this.polling) return;
      this.polling = true;
      void Promise.all([...this.watched].map(async ([id, hostId]) => {
        const binding = this.sessionControl.store.read(hostId);
        if (binding?.nativeId && binding.nativeId !== id) {
          handlers.onSessionEnded?.(id, 'native_context_changed');
          this.watched.delete(id);
          return;
        }
        await this.sessionControl.refresh(id);
        const row = this.sessionControl.store.find(id);
        if (row?.state === 'settled' && row.lastStop) handlers.onTurnCompleted?.(id, { turn_id: row.lastStop.id, result: row.lastStop.text, outcome: row.lastStop.outcome });
        handlers.onControlsChanged?.(id);
      })).catch(this.onError).finally(() => { this.polling = false; });
    }, 500);
    this.timer.unref();
  }
  watch(id: string): void { const row = this.sessionControl.store.find(id); if (row) this.watched.set(id, row.id); }
  unwatch(id: string): void { this.watched.delete(id); }
  answer(): void {}
  handBack(): void {}
  async stop(): Promise<void> { if (this.timer) clearInterval(this.timer); this.timer = null; this.watched.clear(); }
}
