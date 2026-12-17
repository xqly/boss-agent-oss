import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { COMMIT_ID, NAMES, UPDATE_ID, validUpdateProgress, updateFinished, type BuildInfo, type NodeUpdateCommand, type UpdateProgress } from '@boss/protocol';
import type { DaemonConfig } from '@boss/daemon';
import { buildInfo } from './build-info.js';

const exec = promisify(execFile);
const checkout = fileURLToPath(new URL('../../../', import.meta.url));
const read = <T>(path: string): T | null => { try { return JSON.parse(readFileSync(path, 'utf8')) as T; } catch { return null; } };
function write(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${process.pid}.tmp`;
  writeFileSync(temporary, JSON.stringify(value) + '\n', { mode: 0o600 });
  renameSync(temporary, path);
}

interface Spec {
  update_id: string;
  commit: string;
  root: string;
  configPath: string;
  created_at: number;
  env: NodeJS.ProcessEnv;
}
interface WorkerState extends UpdateProgress { pid?: number; heartbeat_at?: number }

export interface NodeUpdaterOptions {
  config: DaemonConfig;
  busy: () => boolean;
  publish: (progress: UpdateProgress) => void;
  root?: string;
  build?: BuildInfo;
  platform?: NodeJS.Platform;
  run?: (command: string, args: string[]) => Promise<string>;
  preflight?: (spec: Spec) => Promise<void>;
}

/** Local lifecycle and restart handshake; credentials stay in the existing config. */
export class NodeUpdater {
  private readonly root: string;
  private readonly dir: string;
  private readonly platform: NodeJS.Platform;
  private readonly run: (command: string, args: string[]) => Promise<string>;
  private current: Spec | null;
  private starting = false;
  private polling = false;
  private timer: NodeJS.Timeout | null = null;
  private published = '';
  private cleaned = '';
  private watching = false;

  constructor(private readonly options: NodeUpdaterOptions) {
    this.root = options.root ?? checkout;
    this.platform = options.platform ?? process.platform;
    this.run = options.run ?? (async (command, args) => (await exec(command, args, { encoding: 'utf8', timeout: 10_000 })).stdout);
    this.dir = join(options.config.home, 'updates', createHash('sha256').update(options.config.configPath ?? '').digest('hex').slice(0, 12));
    const current = read<Spec>(join(this.dir, 'active.json'));
    this.current = current && UPDATE_ID.test(current.update_id) && current.root === this.root && current.configPath === options.config.configPath ? current : null;
  }

  get supported(): boolean { return ['linux', 'darwin'].includes(this.platform) && !!this.options.config.configPath; }
  get updating(): boolean {
    if (this.starting) return true;
    if (!this.current) return false;
    const state = this.state();
    const build = this.options.build ?? buildInfo;
    if (!state) return false;
    if (['preparing', 'downloading', 'installing', 'checking'].includes(state.stage)) return true;
    return state.stage === 'restarting' && (build.commit !== this.current.commit || build.dirty);
  }

  cancelForWork(): void {
    if (this.current && this.updating) write(join(this.jobDir(), 'cancel.json'), true);
  }

  start(): void { this.watching = true; this.watch(); }
  private watch(): void {
    if (!this.watching || this.timer) return;
    this.timer = setInterval(() => void this.poll().catch(() => {}), 1_000);
    this.timer.unref();
  }
  stop(): void {
    this.watching = false;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
  private jobDir(spec = this.current!): string { return join(this.dir, spec.update_id); }
  private label(spec = this.current!): string { return `${NAMES.jobs.update}${spec.update_id}`; }
  private state(): WorkerState | null {
    if (!this.current) return null;
    const value = read<WorkerState>(join(this.jobDir(), 'state.json'));
    return validUpdateProgress(value) && value.update_id === this.current.update_id ? value : null;
  }
  private async alive(spec = this.current!): Promise<boolean | null> {
    try {
      if (this.platform === 'linux') return /^(active|activating)$/.test((await this.run('systemctl', ['--user', 'show', '--property=ActiveState', '--value', this.label(spec)])).trim());
      return /\bstate = running\b/.test(await this.run('launchctl', ['print', `gui/${process.getuid!()}/${this.label(spec)}`]));
    } catch (error) {
      if (this.platform === 'darwin' && (error as { code?: number }).code === 113) return false;
      return null;
    }
  }

  async accept(command: NodeUpdateCommand): Promise<void> {
    if (!UPDATE_ID.test(command.update_id) || !COMMIT_ID.test(command.commit)) return;
    const reject = (error_key: UpdateProgress['error_key']) => this.options.publish({ update_id: command.update_id, stage: 'failed', seq: 1, error_key });
    if (this.starting) { reject('nodeUpdate.maintenance'); return; }
    this.starting = true;
    try {
      if (!this.supported) { reject('nodeUpdate.unsupported'); return; }
      if (this.options.busy()) { reject('nodeUpdate.busy'); return; }
      if (this.current && this.current.update_id === command.update_id) { await this.query(command.update_id); return; }
      if (this.current && await this.alive() !== false) { reject('nodeUpdate.maintenance'); return; }
      const spec: Spec = {
        update_id: command.update_id, commit: command.commit, root: this.root, configPath: this.options.config.configPath!, created_at: Date.now(),
        env: Object.fromEntries(['PATH', 'HOME', 'BOSS_HOME', 'BOSS_CONFIG', 'XDG_RUNTIME_DIR', 'DBUS_SESSION_BUS_ADDRESS', 'NODE_ENV']
          .filter((key) => process.env[key] !== undefined).map((key) => [key, process.env[key]])),
      };
      spec.env.BOSS_CONFIG = spec.configPath;
      spec.env.BOSS_HOME = this.options.config.home;
      if (this.options.preflight) await this.options.preflight(spec);
      else {
        const module = await import(new URL('../../../scripts/update.mjs', import.meta.url).href);
        const service = this.platform === 'linux'
          ? await this.run('systemctl', ['--user', 'show', '--property=MainPID', '--value', NAMES.units.leader])
          : await this.run('launchctl', ['print', `gui/${process.getuid!()}/${NAMES.labels.leader}`]);
        const pid = this.platform === 'linux' ? Number(service.trim()) : Number(/\bpid = (\d+)/.exec(service)?.[1]);
        if (pid !== process.pid) throw Object.assign(new Error(), { key: 'nodeUpdate.wrongCheckout' });
        await module.updateServices({ root: this.root, env: { ...process.env, ...spec.env }, source: { commit: spec.commit, bundle: 'preflight' }, preflightOnly: true, log: () => {} });
      }
      if (this.options.busy()) { reject('nodeUpdate.busy'); return; }
      if (this.current) rmSync(this.jobDir(), { force: true, recursive: true });
      this.current = spec;
      write(join(this.dir, 'active.json'), spec);
      write(join(this.jobDir(), 'job.json'), spec);
      write(join(this.jobDir(), 'state.json'), { update_id: spec.update_id, stage: 'preparing', seq: 1, error_key: null, heartbeat_at: Date.now() });
      this.watch();
      const worker = join(this.root, 'scripts/remote-update.mjs');
      const job = join(this.jobDir(), 'job.json');
      if (this.platform === 'linux') {
        await this.run('systemd-run', ['--user', '--collect', `--unit=${this.label()}`, '--service-type=exec', '--property=RuntimeMaxSec=1800', '--', process.execPath, worker, job]);
      } else {
        const plist = join(this.jobDir(), 'worker.plist');
        writeFileSync(plist, workerPlist(this.label(), [process.execPath, worker, job]), { mode: 0o600 });
        await this.run('launchctl', ['bootstrap', `gui/${process.getuid!()}`, plist]);
      }
      await this.query(command.update_id);
    } catch (error) {
      const { updateError } = await import(new URL('../../../scripts/remote-update.mjs', import.meta.url).href);
      const progress: UpdateProgress = { update_id: command.update_id, stage: 'failed', seq: (this.state()?.seq ?? 1) + 1, error_key: updateError(error) };
      if (this.current?.update_id === command.update_id) write(join(this.jobDir(), 'state.json'), progress);
      this.options.publish(progress);
    } finally { this.starting = false; }
  }

  async query(id: string, afterSeq = 0): Promise<void> {
    if (!UPDATE_ID.test(id)) return;
    await this.poll();
    const state = this.current?.update_id === id ? this.state() : null;
    this.options.publish(state ? this.progress(state) : { update_id: id, stage: 'failed', seq: Number.isSafeInteger(afterSeq) && afterSeq >= 0 ? afterSeq + 1 : 1, error_key: 'nodeUpdate.interrupted' });
  }
  private progress(state: WorkerState): UpdateProgress {
    const { update_id, stage, seq, error_key } = state;
    return { update_id, stage, seq, error_key };
  }
  private async poll(): Promise<void> {
    if (this.polling || this.starting || !this.current) return;
    this.polling = true;
    const spec = this.current;
    const dir = this.jobDir(spec);
    try {
      let state = this.state();
      if (!state) return;
      if (['preparing', 'downloading', 'installing', 'checking'].includes(state.stage) && this.options.busy()) write(join(dir, 'cancel.json'), true);
      if (state.stage === 'checking' && existsSync(join(dir, 'restart-request.json')) && !existsSync(join(dir, 'cancel.json'))) {
        if (this.options.busy()) write(join(dir, 'cancel.json'), true);
        else write(join(dir, 'restart-allowed.json'), { update_id: state.update_id });
      }
      if (!updateFinished(state.stage) && state.stage !== 'unconfirmed' && Date.now() - (state.heartbeat_at ?? spec.created_at) > 20_000 && await this.alive(spec) === false) {
        if (this.current !== spec) return;
        state = { ...state, stage: state.stage === 'verifying' ? 'unconfirmed' : 'failed', seq: state.seq + 1, error_key: state.stage === 'verifying' ? null : 'nodeUpdate.interrupted' };
        write(join(dir, 'state.json'), state);
        const lock = join(this.root, '.tmp/update-services.lock');
        if (state.pid && Number(readFile(lock + '/pid')) === state.pid && readFile(lock + '/update_id') === state.update_id) rmSync(lock, { recursive: true, force: true });
      }
      if ((updateFinished(state.stage) || state.stage === 'unconfirmed') && await this.alive(spec) === false) {
        if (this.platform === 'darwin' && this.cleaned !== state.update_id) {
          this.cleaned = state.update_id;
          await this.run('launchctl', ['bootout', `gui/${process.getuid!()}/${this.label(spec)}`]).catch(() => {});
        }
        if (this.current === spec && this.timer) { clearInterval(this.timer); this.timer = null; }
      }
      if (this.current !== spec) return;
      const key = JSON.stringify(this.progress(state));
      if (key !== this.published) { this.published = key; this.options.publish(this.progress(state)); }
    } finally { this.polling = false; }
  }
}

function readFile(path: string): string { try { return readFileSync(path, 'utf8').trim(); } catch { return ''; } }


export function workerPlist(label: string, args: string[]): string {
  const xml = (value: string) => value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>${xml(label)}</string>
  <key>ProgramArguments</key><array>${args.map((arg) => `<string>${xml(arg)}</string>`).join('')}</array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><false/>
  <key>AbandonProcessGroup</key><false/>
</dict></plist>
`;
}
