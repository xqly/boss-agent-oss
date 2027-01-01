import { execFile } from 'node:child_process';
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { basename, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { spawn as spawnTerminal, type IPty } from 'node-pty';
import {
  event, describeError, NAMES, SHELL_HISTORY_LINES, SHELL_LIMIT, SHELL_OUTPUT_CHUNK, validShellId,
  type ControlEvent, type Logger, type ShellAttachCommand, type ShellCloseCommand, type ShellCommand,
  type ShellDetachReason, type ShellOpenCommand, type ShellsResultEvent, type ShellStatus, type ShellSummary,
} from '@boss/protocol';
import { resolveDirectory } from '@boss/daemon';
import { shellQuote } from './hook-command.js';

/**
 * Shells on this Node, kept in its persistent terminal host (ADR-0024).
 *
 * A Shell is a tmux session `shell-<id>` on the `boss-terminal` host's private server,
 * tagged `@boss_shell <id>`, beside but apart from Claude's `boss-<uuid>` sessions.
 * It belongs to that service's cgroup, so it outlives this gateway, the Runtime, the Hub
 * and every page; only closing it, its own exit, or the host going away ends it.
 *
 * Each page connection is one tmux client attached through a pty this process holds. The
 * client draws the Shell for an xterm-compatible screen, so a viewer that reconnects is
 * simply drawn afresh, with the Shell's scrollback sent ahead of it. Nothing typed or
 * printed is kept or logged here: the lifecycle lines carry ids alone.
 */

/** tmux's own name for one Shell. */
export function shellSession(shellId: string): string {
  return 'shell-' + shellId;
}

/** Most viewers attached through this gateway at once, across every Shell. */
export const SHELL_VIEWER_LIMIT = 32;

/** A viewer this many output bytes ahead of what it has drawn is paused until it catches up. */
const VIEWER_HIGH = 1024 * 1024;
const VIEWER_LOW = 256 * 1024;
/** And every viewer, while this much is waiting to leave for the Hub. */
const LINK_HIGH = 2 * 1024 * 1024;
const LINK_LOW = 512 * 1024;
/** The scrollback sent ahead of an attachment, at most. */
const HISTORY_BYTES = 2 * 1024 * 1024;
/** How long a new Shell is given to be running in its folder before it is listed. */
const SETTLE_MS = 1_000;
const SETTLE_STEP_MS = 20;

/**
 * xterm with neither the alternate screen nor a multi-line scroll: tmux then draws each
 * Shell into xterm.js's normal screen, line by line, and every line that leaves the top
 * lands in its scrollback. Only the page's clients use it; terminals attached over SSH
 * keep their own `TERM`.
 */
const terminfoSource = (name: string) => `${name}|xterm.js on the Boss Agent page,\n\tsmcup@, rmcup@, indn@, E3@, Tc,\n\tuse=xterm-256color,\n`;

/**
 * How a Shell starts: with this gateway's umask rather than the terminal host's private
 * 0077, and without the variables that would point programs at the host's tmux server or
 * at an agent's hook socket. A login shell then builds the rest of its environment.
 */
const LAUNCH = 'umask "$1"; exec env -u TMUX -u TMUX_PANE -u BOSS_PTY_SESSION -u BOSS_PTY_SOCKET "$2" -l';

/** The tmux client, run through a shell so it is never this process's own child to signal. */
const ATTACH = '"$@"; exit $?';

/** What tmux prints as its client leaves. */
const BANNER = /\[(?:exited|detached[^\]\r\n]*|server exited|lost tty|terminated)\]\r?\n?$/;

/** What `list-sessions` reports of each session, `shell` naming the Shell option. */
const listFormat = (shell: string) => ['#{session_name}', `#{${shell}}`, '#{session_created}', '#{session_activity}', '#{session_attached}', '#{pane_dead}', '#{pane_pid}', '#{pane_current_command}', '#{pane_current_path}'].join('\t');

export interface ShellHostOptions {
  /** The terminal host's private directory, `terminalRoot(socketPath)`. */
  root: string;
  /** False when the Node's config sets `shells: false`. */
  enabled: boolean;
  /** Sends an event to the Hub, or drops it when there is no link. */
  emit: (e: ControlEvent) => void;
  /** Bytes waiting to leave for the Hub. */
  bufferedAmount: () => number;
  logger: Logger;
  tmux?: string;
  tic?: string;
  platform?: NodeJS.Platform;
  /** The login shell; the account's own by default. */
  shell?: string;
  /** Where a Shell starts when it is not given a folder. */
  home?: string;
  /** The umask Shells start with; this process's own by default. */
  umask?: string;
  spawn?: typeof spawnTerminal;
  /**
   * An agent's own sign-in, as the Boss would type it: what a Shell opened to sign that
   * agent in starts with (ADR-0050). Null when the agent is not installed.
   */
  loginCommand?: (kind: string) => string[] | null;
}

interface Viewer {
  attachId: string;
  shellId: string;
  pty: IPty | null;
  /** Output bytes sent, and how many of them the viewer says it has drawn. */
  sent: number;
  drawn: number;
  paused: boolean;
  pending: Buffer[];
  pendingBytes: number;
  flushTimer: NodeJS.Timeout | null;
  /** This gateway asked it to go: a detach, a lost Hub link, or a stop. */
  leaving: boolean;
}

export class ShellHost {
  readonly socket: string;
  private readonly viewers = new Map<string, Viewer>();
  /** Shells being closed here, so their viewers are told `closed` rather than `ended`. */
  private readonly closing = new Set<string>();
  private readonly logger: Logger;
  private readonly tmuxBin: string;
  private readonly platform: NodeJS.Platform;
  private readonly spawn: typeof spawnTerminal;
  private serial: Promise<unknown> = Promise.resolve();
  private tmuxChecked: { ok: boolean; at: number } | null = null;
  private tuned = false;
  private terminal: Promise<{ name: string; dir: string | null }> | null = null;
  private linkWatch: NodeJS.Timeout | null = null;
  private stopped = false;

  constructor(private readonly options: ShellHostOptions) {
    this.socket = join(options.root, 'server.sock');
    this.logger = options.logger.child({ component: 'shells' });
    this.tmuxBin = options.tmux ?? 'tmux';
    this.platform = options.platform ?? process.platform;
    this.spawn = options.spawn ?? spawnTerminal;
  }

  /** Viewers attached now, for tests and for `doctor`. */
  get attached(): number {
    return this.viewers.size;
  }

  /** Answers one Shell command from the Hub. Never throws. */
  async handle(c: ShellCommand): Promise<void> {
    try {
      switch (c.type) {
        case 'shells.query': return await this.answer(c.request_id, {});
        case 'shell.open': return await this.serialized(() => this.open(c));
        case 'shell.close': return await this.serialized(() => this.close(c));
        case 'shell.attach': return await this.attach(c);
        case 'shell.input': {
          const viewer = this.viewers.get(c.attach_id);
          viewer?.pty?.write(Buffer.from(c.data, 'base64'));
          return;
        }
        case 'shell.resize':
          this.viewers.get(c.attach_id)?.pty?.resize(c.cols, c.rows);
          return;
        case 'shell.ack': {
          const viewer = this.viewers.get(c.attach_id);
          if (!viewer) return;
          viewer.drawn = Math.max(viewer.drawn, Math.min(c.bytes, viewer.sent));
          this.regulate(viewer);
          return;
        }
        case 'shell.detach': {
          const viewer = this.viewers.get(c.attach_id);
          if (viewer) this.leave(viewer);
          return;
        }
      }
    } catch (error) {
      this.logger.warn('a Shell command failed', { type: c.type, error: describeError(error) });
      if (c.type === 'shell.attach') this.detached(c.attach_id, 'failed');
      else if (c.type === 'shells.query' || c.type === 'shell.open' || c.type === 'shell.close') {
        this.emit(event({ type: 'shells.result', request_id: c.request_id, status: 'ready', shells: [], limit: SHELL_LIMIT, error: 'failed', ...('shell_id' in c ? { shell_id: c.shell_id } : {}) }));
      }
    }
  }

  /** Whether Shells can be opened here now, and if not, why. Changes nothing. */
  async status(): Promise<ShellStatus> {
    if (!this.options.enabled) return 'disabled';
    if (this.platform !== 'linux') return 'unsupported';
    if (!(await this.tmuxUsable())) return 'tmux_missing';
    try {
      await this.tmux(['display-message', '-p', '#{pid}']);
    } catch {
      return 'host_stopped';
    }
    return 'ready';
  }

  /** The status, with the host made ready for a Shell when it can be. */
  private async usable(): Promise<ShellStatus> {
    const status = await this.status();
    if (status === 'ready' && !this.tuned) await this.tune();
    return status;
  }

  /** This Node's Shells, oldest first. Empty when the host is not running. */
  async list(): Promise<ShellSummary[]> {
    let output: string;
    try {
      output = await this.tmux(['list-sessions', '-F', listFormat(NAMES.tmux.shell)]);
    } catch {
      return [];
    }
    const shells: ShellSummary[] = [];
    for (const line of output.split('\n')) {
      const [name, tag, created, activity, attached, dead, pid, command, ...path] = line.split('\t');
      if (!validShellId(tag) || name !== shellSession(tag)) continue;
      if (dead === '1') {
        void this.tmux(['kill-session', '-t', '=' + name]).catch(() => {});
        continue;
      }
      shells.push({
        shell_id: tag,
        created_at: seconds(created) ?? 0,
        activity_at: seconds(activity),
        attached: Number.isSafeInteger(Number(attached)) ? Number(attached) : 0,
        command: printable(scriptOf(pid) ?? command),
        cwd: printable(path.join('\t')),
      });
    }
    return shells.sort((a, b) => a.created_at - b.created_at);
  }

  /** Detaches every viewer, for a lost Hub link: the page connections behind them are gone. */
  detachAll(): void {
    for (const viewer of [...this.viewers.values()]) this.leave(viewer);
  }

  /** Detaches every viewer and waits briefly for their clients to leave. The Shells stay. */
  async stop(): Promise<void> {
    this.stopped = true;
    if (this.linkWatch) clearInterval(this.linkWatch);
    this.linkWatch = null;
    this.detachAll();
    const deadline = Date.now() + 1_000;
    while (this.viewers.size > 0 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
  }

  /* ── requests ────────────────────────────────────────────────────────── */

  private async answer(requestId: string, fields: Partial<ShellsResultEvent>, status?: ShellStatus): Promise<void> {
    const now = status ?? await this.status();
    const shells = now === 'disabled' ? [] : await this.list();
    this.emit(event({ type: 'shells.result', request_id: requestId, status: now, shells, limit: SHELL_LIMIT, ...fields }));
  }

  private async open(c: ShellOpenCommand): Promise<void> {
    const status = await this.usable();
    if (status !== 'ready') return this.answer(c.request_id, { shell_id: c.shell_id, error: 'unavailable' }, status);
    const shells = await this.list();
    if (shells.some((shell) => shell.shell_id === c.shell_id)) return this.answer(c.request_id, { shell_id: c.shell_id, created: false }, status);
    if (shells.length >= SHELL_LIMIT) return this.answer(c.request_id, { shell_id: c.shell_id, error: 'limit' }, status);
    let cwd = this.options.home ?? homedir();
    if (c.cwd !== null) {
      try {
        cwd = resolveDirectory(c.cwd);
      } catch {
        return this.answer(c.request_id, { shell_id: c.shell_id, error: 'cwd_unavailable', path: c.cwd }, status);
      }
    }
    const login = typeof c.login === 'string' ? this.options.loginCommand?.(c.login) ?? null : null;
    try {
      await this.create(c.shell_id, cwd, c.cols, c.rows);
    } catch (error) {
      this.logger.warn('could not open a Shell', { shell: c.shell_id, error: describeError(error) });
      return this.answer(c.request_id, { shell_id: c.shell_id, error: 'failed' }, status);
    }
    this.logger.info('Shell opened', { shell: c.shell_id, ...(login ? { login: c.login } : {}) });
    if (login) {
      // Typed into the shell as the Boss would type it, so it shows and stays in its history.
      // The shell is the Boss's own login shell; a quoted word is a word in each of them.
      const target = '=' + shellSession(c.shell_id) + ':';
      await this.tmux(['send-keys', '-t', target, '-l', login.map(shellQuote).join(' ')])
        .then(() => this.tmux(['send-keys', '-t', target, 'Enter']))
        .catch((error: unknown) => this.logger.warn('could not start the sign-in in a Shell', { shell: c.shell_id, error: describeError(error) }));
    }
    return this.answer(c.request_id, { shell_id: c.shell_id, created: true }, status);
  }

  private async close(c: ShellCloseCommand): Promise<void> {
    const status = await this.status();
    if (status !== 'ready') return this.answer(c.request_id, { shell_id: c.shell_id, error: 'unavailable' }, status);
    if (!(await this.tagged(c.shell_id))) return this.answer(c.request_id, { shell_id: c.shell_id, error: 'missing' }, status);
    this.closing.add(c.shell_id);
    try {
      // As closing a terminal window does: tmux hangs up on everything running in it.
      await this.tmux(['kill-session', '-t', '=' + shellSession(c.shell_id)]);
    } catch (error) {
      this.closing.delete(c.shell_id);
      this.logger.warn('could not close a Shell', { shell: c.shell_id, error: describeError(error) });
      return this.answer(c.request_id, { shell_id: c.shell_id, error: 'failed' }, status);
    }
    // Its viewers' clients are leaving now; say why once they have.
    setTimeout(() => this.closing.delete(c.shell_id), 5_000).unref();
    this.logger.info('Shell closed', { shell: c.shell_id });
    return this.answer(c.request_id, { shell_id: c.shell_id }, status);
  }

  private async attach(c: ShellAttachCommand): Promise<void> {
    if (this.viewers.has(c.attach_id)) return;
    if (this.stopped) return this.detached(c.attach_id, 'stopping');
    if (this.viewers.size >= SHELL_VIEWER_LIMIT) return this.detached(c.attach_id, 'busy');
    const status = await this.usable();
    if (status !== 'ready') return this.detached(c.attach_id, 'unavailable', status);
    if (!(await this.tagged(c.shell_id))) return this.detached(c.attach_id, 'missing');
    const viewer: Viewer = {
      attachId: c.attach_id, shellId: c.shell_id, pty: null, sent: 0, drawn: 0, paused: false,
      pending: [], pendingBytes: 0, flushTimer: null, leaving: false,
    };
    this.viewers.set(c.attach_id, viewer);
    const history = c.history > 0 ? await this.history(c.shell_id, c.history, c.rows) : null;
    const terminal = await this.terminalType();
    if (viewer.leaving || this.stopped) {
      this.viewers.delete(c.attach_id);
      return;
    }
    let pty: IPty;
    try {
      pty = this.spawn('/bin/sh', ['-c', ATTACH, 'sh', this.tmuxBin, '-S', this.socket, '-N', '-u', 'attach-session', '-t', '=' + shellSession(c.shell_id)], {
        name: terminal.name, cols: c.cols, rows: c.rows, cwd: this.options.home ?? homedir(), encoding: null,
        env: this.clientEnvironment(terminal),
      });
    } catch (error) {
      this.viewers.delete(c.attach_id);
      this.logger.warn('could not attach a Shell viewer', { shell: c.shell_id, error: describeError(error) });
      return this.detached(c.attach_id, 'failed');
    }
    viewer.pty = pty;
    // The scrollback goes first, before anything the client draws can arrive.
    this.emit(event({ type: 'shell.attached', attach_id: c.attach_id, shell_id: c.shell_id }));
    if (history) this.output(viewer, history, true);
    pty.onData((data: string | Buffer) => this.output(viewer, Buffer.isBuffer(data) ? data : Buffer.from(data, 'utf8')));
    pty.onExit(({ exitCode }) => {
      // The last of its output can come in just after it exits.
      setTimeout(() => void this.left(viewer, exitCode), 30).unref();
    });
    this.logger.info('Shell viewer attached', { shell: c.shell_id, attach: c.attach_id });
  }

  /* ── output and flow control ─────────────────────────────────────────── */

  private output(viewer: Viewer, data: Buffer, now = false): void {
    if (data.length === 0) return;
    viewer.pending.push(data);
    viewer.pendingBytes += data.length;
    if (now || viewer.pendingBytes >= SHELL_OUTPUT_CHUNK) this.flush(viewer);
    else viewer.flushTimer ??= setTimeout(() => this.flush(viewer), 10);
  }

  /**
   * Sends what is pending. tmux's own line as its client leaves (`[exited]`) is held back
   * briefly, so it can be dropped when the client does leave; if it does not, the line
   * was the program's, and goes out after all.
   */
  private flush(viewer: Viewer, mode: 'now' | 'last' | 'held' = 'now'): void {
    if (viewer.flushTimer) clearTimeout(viewer.flushTimer);
    viewer.flushTimer = null;
    if (viewer.pendingBytes === 0) return;
    let bytes: Buffer = Buffer.concat(viewer.pending);
    viewer.pending = [];
    viewer.pendingBytes = 0;
    const banner = mode === 'held' ? 0 : bannerLength(bytes);
    if (mode === 'last') bytes = bytes.subarray(0, bytes.length - banner);
    else if (banner > 0) {
      const held = bytes.subarray(bytes.length - banner);
      bytes = bytes.subarray(0, bytes.length - banner);
      viewer.pending = [held];
      viewer.pendingBytes = held.length;
      viewer.flushTimer = setTimeout(() => this.flush(viewer, 'held'), 300);
    }
    for (let offset = 0; offset < bytes.length; offset += SHELL_OUTPUT_CHUNK) {
      const chunk = bytes.subarray(offset, offset + SHELL_OUTPUT_CHUNK);
      this.emit(event({ type: 'shell.output', attach_id: viewer.attachId, data: chunk.toString('base64') }));
      viewer.sent += chunk.length;
    }
    this.regulate(viewer);
  }

  /**
   * Pauses a viewer's client while it is too far behind, or the Hub link is: tmux then
   * stops drawing for that client, and redraws its screen whole once it is resumed.
   */
  private regulate(viewer: Viewer): void {
    if (!viewer.pty) return;
    const behind = viewer.sent - viewer.drawn;
    const link = this.options.bufferedAmount();
    if (!viewer.paused && (behind > VIEWER_HIGH || link > LINK_HIGH)) {
      viewer.paused = true;
      viewer.pty.pause();
      if (link > LINK_HIGH) this.watchLink();
    } else if (viewer.paused && behind < VIEWER_LOW && link < LINK_LOW) {
      viewer.paused = false;
      viewer.pty.resume();
    }
  }

  private watchLink(): void {
    if (this.linkWatch) return;
    this.linkWatch = setInterval(() => {
      const paused = [...this.viewers.values()].filter((viewer) => viewer.paused);
      for (const viewer of paused) this.regulate(viewer);
      if (!paused.some((viewer) => viewer.paused) && this.linkWatch) {
        clearInterval(this.linkWatch);
        this.linkWatch = null;
      }
    }, 50);
    this.linkWatch.unref();
  }

  /* ── leaving ─────────────────────────────────────────────────────────── */

  private leave(viewer: Viewer): void {
    viewer.leaving = true;
    const pid = viewer.pty?.pid;
    if (!pid) return;
    try {
      // Its whole process group: the shell running the client, and the client.
      process.kill(-pid, 'SIGHUP');
    } catch {
      try { viewer.pty!.kill('SIGHUP'); } catch { /* Gone already. */ }
    }
  }

  private async left(viewer: Viewer, exitCode: number): Promise<void> {
    if (this.viewers.get(viewer.attachId) !== viewer) return;
    this.viewers.delete(viewer.attachId);
    this.flush(viewer, 'last');
    let reason: ShellDetachReason;
    if (viewer.leaving) reason = this.stopped ? 'stopping' : 'detached';
    else if (this.closing.has(viewer.shellId)) reason = 'closed';
    else {
      const server = await this.tmux(['display-message', '-p', '#{pid}']).then(() => true, () => false);
      const present = server && await this.tmux(['has-session', '-t', '=' + shellSession(viewer.shellId)]).then(() => true, () => false);
      reason = !server ? 'host_stopped' : !present ? 'ended' : exitCode === 0 ? 'detached' : 'failed';
    }
    this.logger.info('Shell viewer detached', { shell: viewer.shellId, attach: viewer.attachId, reason });
    this.detached(viewer.attachId, reason);
  }

  private detached(attachId: string, reason: ShellDetachReason, status?: ShellStatus): void {
    this.emit(event({ type: 'shell.detached', attach_id: attachId, reason, ...(status ? { status } : {}) }));
  }

  /* ── tmux ────────────────────────────────────────────────────────────── */

  private async create(shellId: string, cwd: string, cols: number, rows: number): Promise<void> {
    const name = shellSession(shellId);
    // `=name:` matches this session exactly, wherever a pane target is read.
    const target = '=' + name + ':';
    const read = (await this.tmux(['show-options', '-gv', 'history-limit'])).trim();
    const previous = /^\d+$/.test(read) ? read : '1000';
    const shell = this.options.shell ?? (userInfo().shell || process.env.SHELL || '/bin/sh');
    // One invocation, so tmux applies it all before the Shell can run or another client
    // can create a pane under the raised history limit.
    const args = [
      'set-option', '-g', 'history-limit', String(SHELL_HISTORY_LINES), ';',
      'new-session', '-d', '-s', name, '-x', String(cols), '-y', String(rows), '-c', cwd,
      '-e', 'LANG=' + utf8Locale(), '-e', 'COLORTERM=truecolor',
      '/bin/sh', '-c', LAUNCH, 'sh', this.options.umask ?? processUmask(), shell, ';',
      'set-option', '-g', 'history-limit', previous, ';',
      // No prefix key: everything typed reaches the Shell, and nothing reaches tmux.
      'set-option', '-t', target, 'status', 'off', ';',
      'set-option', '-t', target, 'prefix', 'None', ';',
      'set-option', '-t', target, 'prefix2', 'None', ';',
      'set-option', '-t', target, 'mouse', 'off', ';',
      // A viewer whose Shell ends is let go, never switched to another session on this
      // server, such as a Claude terminal's.
      'set-option', '-t', target, 'detach-on-destroy', 'on', ';',
      'set-option', '-t', target, NAMES.tmux.shell, shellId, ';',
      'set-option', '-w', '-t', target, 'remain-on-exit', 'off',
    ];
    try {
      await this.tmux(args);
    } catch (error) {
      await this.tmux(['set-option', '-g', 'history-limit', previous]).catch(() => {});
      throw error;
    }
    // tmux has forked the pane by now, but its process may not yet be in the folder or
    // running the shell; listed that early, a Shell is named after the host's own folder.
    // Wait for it, briefly: a login profile that goes elsewhere is waited for no longer.
    let folder = cwd;
    try { folder = realpathSync(cwd); } catch { /* Compared as given. */ }
    const running = `${folder}\t${basename(shell)}`;
    for (let waited = 0; waited < SETTLE_MS; waited += SETTLE_STEP_MS) {
      const now = await this.tmux(['display-message', '-p', '-t', target, '#{pane_current_path}\t#{pane_current_command}']).catch(() => null);
      if (now === null || now.trim() === running) break;
      await delay(SETTLE_STEP_MS);
    }
  }

  /** Whether this Shell exists and is one of ours. */
  private async tagged(shellId: string): Promise<boolean> {
    try {
      return (await this.tmux(['display-message', '-p', '-t', '=' + shellSession(shellId) + ':', `#{${NAMES.tmux.shell}}`])).trim() === shellId;
    } catch {
      return false;
    }
  }

  /** Up to `lines` of the Shell's scrollback, then enough blank lines to push it all off the screen. */
  private async history(shellId: string, lines: number, rows: number): Promise<Buffer | null> {
    const target = '=' + shellSession(shellId) + ':';
    try {
      const size = Number((await this.tmux(['display-message', '-p', '-t', target, '#{history_size}'])).trim());
      // With no history, `-E -1` would capture the screen's first line instead.
      if (!Number.isSafeInteger(size) || size <= 0) return null;
      const captured = await this.tmux(['capture-pane', '-p', '-e', '-J', '-S', String(-Math.min(lines, size)), '-E', '-1', '-t', target], 5_000);
      let text = captured.replace(/\n$/, '').replace(/\n/g, '\r\n');
      if (Buffer.byteLength(text) > HISTORY_BYTES) text = Buffer.from(text).subarray(-HISTORY_BYTES).toString('utf8');
      return Buffer.from(text + '\x1b[0m' + '\r\n'.repeat(Math.max(1, rows)));
    } catch (error) {
      this.logger.debug('could not read a Shell\'s scrollback', { shell: shellId, error: describeError(error) });
      return null;
    }
  }

  private async tmuxUsable(): Promise<boolean> {
    const known = this.tmuxChecked;
    // A missing tmux may be installed later; look again at most once a minute.
    if (known && (known.ok || Date.now() - known.at < 60_000)) return known.ok;
    const ok = await new Promise<boolean>((resolve) => execFile(this.tmuxBin, ['-V'], { encoding: 'utf8', timeout: 3_000 }, (error, stdout) => {
      const version = /tmux (?:next-)?(\d+)\.(\d+)/.exec(stdout ?? '');
      resolve(!error && !!version && (Number(version[1]) > 3 || (Number(version[1]) === 3 && Number(version[2]) >= 4)));
    }));
    this.tmuxChecked = { ok, at: Date.now() };
    return ok;
  }

  /**
   * tmux 3.4 waits half a second after Esc for the rest of a key sequence, which a Shell
   * feels in every editor. tmux 3.5 waits 10 ms; so does a host that has started since
   * Boss Agent began to set it.
   */
  private async tune(): Promise<void> {
    this.tuned = true;
    try {
      const wait = Number((await this.tmux(['show-options', '-sv', 'escape-time'])).trim());
      if (Number.isFinite(wait) && wait > 10) {
        await this.tmux(['set-option', '-s', 'escape-time', '10']);
        this.logger.info('lowered the terminal host\'s escape-time to 10 ms', { was: wait });
      }
    } catch (error) {
      this.logger.debug('could not read the terminal host\'s escape-time', { error: describeError(error) });
    }
  }

  /** The private terminal type, compiled once by each gateway, or xterm-256color when it cannot be. */
  private terminalType(): Promise<{ name: string; dir: string | null }> {
    this.terminal ??= (async () => {
      const dir = join(this.options.root, 'terminfo');
      const name = NAMES.tmux.term;
      const source = join(dir, name + '.src');
      try {
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        writeFileSync(source, terminfoSource(name), { mode: 0o600 });
      } catch (error) {
        this.logger.warn('could not write the Shell terminal type; using xterm-256color', { error: describeError(error) });
        return { name: 'xterm-256color', dir: null };
      }
      const compiled = await new Promise<boolean>((resolve) => execFile(this.options.tic ?? 'tic', ['-x', '-o', dir, source], { timeout: 5_000 }, (error) => resolve(!error)));
      if (compiled) return { name, dir };
      this.logger.warn('could not compile the Shell terminal type with tic; using xterm-256color, which keeps no scrollback while attached');
      return { name: 'xterm-256color', dir: null };
    })();
    return this.terminal;
  }

  private clientEnvironment(terminal: { name: string; dir: string | null }): Record<string, string> {
    const env: Record<string, string> = {};
    for (const key of ['HOME', 'PATH', 'USER', 'LOGNAME', 'XDG_RUNTIME_DIR']) {
      const value = process.env[key];
      if (value) env[key] = value;
    }
    env.LANG = utf8Locale();
    env.TERM = terminal.name;
    if (terminal.dir) env.TERMINFO = terminal.dir;
    return env;
  }

  private tmux(args: string[], timeoutMs = 3_000): Promise<string> {
    const env = { ...process.env };
    delete env.TMUX;
    delete env.TMUX_PANE;
    delete env.BOSS_PTY_SESSION;
    delete env.BOSS_PTY_SOCKET;
    return new Promise((resolve, reject) => {
      execFile(this.tmuxBin, ['-S', this.socket, '-N', ...args], { encoding: 'utf8', timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024, env }, (error, stdout, stderr) => {
        if (error) reject(new Error(String(stderr || error.message).trim()));
        else resolve(stdout);
      });
    });
  }

  private serialized<T>(task: () => Promise<T>): Promise<T> {
    const run = this.serial.then(task, task);
    this.serial = run.catch(() => {});
    return run;
  }

  private emit(e: ControlEvent): void {
    try {
      this.options.emit(e);
    } catch (error) {
      this.logger.warn('could not pass on a Shell event', { error: describeError(error) });
    }
  }
}

/** A UTF-8 locale for a Shell: this process's own when it is one, else C.UTF-8. */
function utf8Locale(): string {
  for (const key of ['LC_ALL', 'LC_CTYPE', 'LANG']) {
    const value = process.env[key];
    if (value && /utf-?8/i.test(value)) return value;
  }
  return 'C.UTF-8';
}

function processUmask(): string {
  try {
    const found = /^Umask:\s*([0-7]{3,4})$/m.exec(readFileSync('/proc/self/status', 'utf8'));
    if (found) return found[1]!.padStart(4, '0');
  } catch { /* Not Linux: Shells are not offered there anyway. */ }
  return '0022';
}

function seconds(value: string | undefined): number | null {
  const n = Number(value);
  return Number.isSafeInteger(n) && n > 0 ? n * 1000 : null;
}

/** What a program named itself or where it is, folded to one printable line. */
function printable(value: string | undefined): string | null {
  // eslint-disable-next-line no-control-regex -- Only printable text leaves the Node.
  const text = (value ?? '').replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 4096);
  return text ? text : null;
}

/** Programs that only read a script, whose own name says what runs. */
const READERS = /^(?:node|python[\d.]*|ruby|perl|(?:ba|da|z|k)?sh)$/;

/**
 * The script in front in a Shell, or null where a program of its own is. tmux names a script
 * after what reads it: Codex, and Claude through Boss Agent's wrapper, were both `node`.
 */
function scriptOf(shellPid: string | undefined): string | null {
  try {
    const stat = readFileSync(`/proc/${shellPid}/stat`, 'utf8');
    // Counted from the last `)`, since a name may hold one: the process group in front is the sixth.
    const front = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[5];
    const [reader, script, ...args] = readFileSync(`/proc/${front}/cmdline`, 'utf8').split('\0');
    if (!reader || !READERS.test(basename(reader)) || !script || script.startsWith('-')) return null;
    return args[0] === 'terminal' && args[1] === 'launch' ? 'claude' : basename(script);
  } catch {
    // Not Linux, or it has just ended.
    return null;
  }
}

/** How many bytes at the end are tmux's leaving line, or 0. */
function bannerLength(bytes: Buffer): number {
  const found = BANNER.exec(bytes.subarray(-200).toString('latin1'));
  return found ? Buffer.byteLength(found[0], 'latin1') : 0;
}
