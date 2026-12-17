import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import {
  ChannelSetupError,
  type ChannelSetup,
  type ChannelTestResult,
  type ChannelView,
  type ChannelScan,
  type HubConnectorConfig,
  type HubServer,
  type HubServerConfig,
  type HubStore,
  type UserRow,
} from '@boss/hub';
import { createLinkPair, silentLogger, type KeyValueStore, type Logger } from '@boss/protocol';
import type { MessageKey } from '@boss/i18n';
import { CHANNEL_SPECS, type ChannelSpec } from './channel-definitions.js';
import { prepareHubConnector } from './hub-connectors.js';
import { prepareConnector, resolveConnectorPaths, type PreparedConnector } from './connectors.js';

interface Runtime {
  prepared: PreparedConnector;
  running: boolean;
  starting: boolean;
  identity: string | null;
  checkedAt: number | null;
  error: MessageKey | null;
}

interface ScanAttempt {
  view: ChannelScan;
  controller: AbortController;
  task: Promise<void>;
}

export interface ChannelSetupDependencies {
  store: HubStore;
  /** Resolved only after construction, so the server can receive this setup port. */
  server: () => HubServer;
  logger: Logger;
  prepare?: typeof prepareConnector;
  probeTimeoutMs?: number;
  register?: NonNullable<ChannelSpec['register']>;
}

/**
 * The composer's account settings and runtime owner. Writes are serialized across
 * accounts, atomically replace hub.json, and preserve every unrelated setting.
 * A bad credential never replaces a working receiver. A failed receiver never
 * prevents the account page or another User's receiver from starting.
 */
export class HubChannelSetup implements ChannelSetup {
  private readonly runtimes = new Map<string, Runtime>();
  private readonly scans = new Map<string, ScanAttempt>();
  private readonly scanTasks = new Set<Promise<void>>();
  private tail: Promise<unknown> = Promise.resolve();
  private stopping = false;
  private readonly baseDir: string;
  private readonly secretDir: string;

  constructor(private readonly config: HubServerConfig, private readonly deps: ChannelSetupDependencies) {
    this.baseDir = resolve(dirname(config.configPath ?? config.databasePath));
    this.secretDir = join(this.baseDir, 'channel-secrets');
  }

  start(): Promise<void> {
    return this.serial(() => this.startNow());
  }

  private async startNow(): Promise<void> {
    const fingerprints = new Map<string, Runtime[]>();
    for (const raw of this.config.connectors) {
      if (raw.enabled === false) continue;
      const user = this.deps.store.userByName(raw.user);
      if (!user || user.role !== 'user' || user.disabled_at !== null) continue;
      const key = this.key(user.id, raw.kind);
      try {
        const prepared = this.prepareRuntime(raw);
        const runtime: Runtime = { prepared, running: false, starting: true, identity: null, checkedAt: null, error: null };
        this.runtimes.set(key, runtime);
        const matches = fingerprints.get(prepared.credentialKey) ?? [];
        matches.push(runtime);
        fingerprints.set(prepared.credentialKey, matches);
      } catch {
        this.deps.logger.warn('channel setup needs attention', { user: raw.user, kind: raw.kind });
      }
    }
    // Check all consumers before starting any, including both sides of a conflict.
    const starts: Promise<void>[] = [];
    for (const matches of fingerprints.values()) {
      if (matches.length > 1) {
        for (const runtime of matches) {
          runtime.error = 'web.channels.duplicate';
          runtime.starting = false;
          await runtime.prepared.connector.stop().catch(() => {});
        }
      } else {
        starts.push(this.activate(matches[0]!));
      }
    }
    await Promise.all(starts);
  }

  async stop(): Promise<void> {
    this.stopping = true;
    for (const attempt of this.scans.values()) attempt.controller.abort();
    await this.tail.catch(() => {});
    await Promise.allSettled([...this.scanTasks]);
    this.scans.clear();
    const results = await Promise.allSettled([...this.runtimes.values()].map((runtime) => runtime.prepared.connector.stop()));
    for (const result of results) {
      if (result.status === 'rejected') this.deps.logger.warn('a channel could not stop cleanly');
    }
    this.runtimes.clear();
  }

  list(userId: string): ChannelView[] {
    const user = this.user(userId);
    return CHANNEL_SPECS.map((spec) => this.view(user, spec));
  }

  save(userId: string, kind: string, input: Record<string, unknown>): Promise<ChannelView> {
    return this.serial(() => {
      this.cancelPendingScan(userId, kind);
      this.scans.delete(this.key(userId, kind));
      return this.saveNow(userId, kind, input);
    });
  }

  async beginScan(userId: string, kind: string): Promise<ChannelScan> {
    const user = this.user(userId);
    const spec = this.scanSpec(kind);
    if (this.stopping) throw new ChannelSetupError(503, 'setup_unavailable', 'web.channels.unavailable');
    const key = this.key(userId, kind);
    const previous = this.scans.get(key);
    if (previous && this.pendingScan(previous)) return this.scanView(previous);
    if (this.entry(user, kind)) throw new ChannelSetupError(409, 'channel_configured', 'web.channels.scan.configured');
    const attempt: ScanAttempt = {
      controller: new AbortController(), task: Promise.resolve(),
      view: {
        id: randomBytes(16).toString('hex'), status: 'starting', expires_at: null,
        verification_url: null, qr: null, error: null,
      },
    };
    this.scans.set(key, attempt);
    attempt.task = this.registerScan(userId, spec, attempt);
    this.scanTasks.add(attempt.task);
    void attempt.task.finally(() => this.scanTasks.delete(attempt.task));
    return this.scanView(attempt);
  }

  scan(userId: string, kind: string): ChannelScan | null {
    this.user(userId);
    this.scanSpec(kind);
    const attempt = this.scans.get(this.key(userId, kind));
    return attempt ? this.scanView(attempt) : null;
  }

  async cancelScan(userId: string, kind: string): Promise<ChannelScan | null> {
    this.user(userId);
    this.scanSpec(kind);
    const attempt = this.scans.get(this.key(userId, kind));
    if (attempt?.view.status === 'saving') throw new ChannelSetupError(409, 'scan_saving', 'web.channels.scan.saving');
    this.cancelPendingScan(userId, kind);
    return attempt ? this.scanView(attempt) : null;
  }

  test(userId: string, kind: string, input: Record<string, unknown>): Promise<ChannelTestResult> {
    return this.serial(async () => {
      const user = this.user(userId);
      const spec = this.spec(kind);
      const draft = this.draft(user, spec, input);
      this.assertUnique(user, spec, draft);
      const result = await this.probe(draft);
      this.user(userId);
      return result;
    });
  }

  reconnect(userId: string, kind: string): Promise<ChannelView> {
    return this.save(userId, kind, { enabled: true });
  }

  remove(userId: string, kind: string): Promise<void> {
    return this.serial(async () => {
      const user = this.user(userId);
      const spec = this.spec(kind);
      this.cancelPendingScan(userId, kind);
      this.scans.delete(this.key(userId, kind));
      const previous = this.entry(user, kind);
      if (!previous) throw new ChannelSetupError(404, 'unknown_channel', 'web.channels.notConfigured');
      this.persist(this.config.connectors.filter((raw) => raw !== previous));
      await this.stopRuntime(user.id, kind);
      this.deps.store.clearUpstreamState(user.id, kind);
      this.removeSecret(user, spec, previous);
    });
  }

  private scanSpec(kind: string): ChannelSpec & { register: NonNullable<ChannelSpec['register']> } {
    const spec = this.spec(kind);
    if (!spec.register) throw new ChannelSetupError(404, 'scan_unavailable', 'web.channels.scan.unavailable');
    return spec as ChannelSpec & { register: NonNullable<ChannelSpec['register']> };
  }

  private pendingScan(attempt: ScanAttempt): boolean {
    return ['starting', 'waiting', 'saving'].includes(attempt.view.status);
  }

  private scanView(attempt: ScanAttempt): ChannelScan {
    return { ...attempt.view, qr: attempt.view.qr ? [...attempt.view.qr] : null };
  }

  private cancelPendingScan(userId: string, kind: string): void {
    const attempt = this.scans.get(this.key(userId, kind));
    if (!attempt || !this.pendingScan(attempt) || attempt.view.status === 'saving') return;
    attempt.controller.abort();
    attempt.view = {
      ...attempt.view, status: 'cancelled', verification_url: null, qr: null,
      error: 'web.channels.scan.cancelled',
    };
  }

  private async registerScan(userId: string, spec: ChannelSpec & { register: NonNullable<ChannelSpec['register']> }, attempt: ScanAttempt): Promise<void> {
    const { signal } = attempt.controller;
    try {
      const values = await (this.deps.register ?? spec.register)({
        signal,
        onQRCodeReady: (info) => {
          if (signal.aborted || !this.pendingScan(attempt)) return;
          attempt.view = {
            ...attempt.view, status: 'waiting', verification_url: info.url,
            expires_at: info.expires_at, qr: [...info.qr],
          };
        },
      });
      if (signal.aborted) return;
      attempt.view = { ...attempt.view, status: 'saving', verification_url: null, qr: null };
      const result = await this.serial(async () => {
        if (signal.aborted) return null;
        const user = this.user(userId);
        if (this.entry(user, spec.definition.kind)) throw new ChannelSetupError(409, 'channel_configured', 'web.channels.scan.configured');
        try {
          const channel = await this.saveNow(userId, spec.definition.kind, { values, enabled: true });
          return { channel, error: channel.error };
        } catch (error) {
          if (!(error instanceof ChannelSetupError) || error.code !== 'check_failed') throw error;
          // Keep newly issued credentials when publication or network access is
          // still pending. Reconnect retries them without creating another app.
          const channel = await this.saveNow(userId, spec.definition.kind, { values, enabled: false });
          return { channel, error: error.key };
        }
      });
      if (!result) return;
      attempt.view = {
        ...attempt.view, status: result.channel.running ? 'saved' : 'failed',
        error: result.error,
      };
    } catch (error) {
      if (signal.aborted) return;
      const status = error instanceof ChannelSetupError && ['expired', 'denied', 'cancelled'].includes(error.code)
        ? error.code as 'expired' | 'denied' | 'cancelled' : 'failed';
      attempt.view = {
        ...attempt.view, status, verification_url: null, qr: null,
        error: error instanceof ChannelSetupError ? error.key : 'web.channels.scan.failed',
      };
    }
  }

  private async saveNow(userId: string, kind: string, input: Record<string, unknown>): Promise<ChannelView> {
    const user = this.user(userId);
    const spec = this.spec(kind);
    const previous = this.entry(user, kind);
    const disabling = input.enabled === false && previous && Object.keys(input).every((key) => key === 'enabled');
    const draft = disabling ? { ...previous, enabled: false } : this.draft(user, spec, input);
    const enabled = draft.enabled !== false;
    const previousKey = previous ? this.fingerprint(previous, spec) : null;
    const nextKey = disabling ? previousKey : this.fingerprint(draft, spec, {});
    if (previous && previousKey !== nextKey) {
      // The old pin is app-specific too, even when a form copied it unchanged.
      delete draft[spec.definition.bindingField];
      if (kind === 'telegram') delete draft.chatId;
      if (kind === 'dingtalk' && draft.robotCode === previous.robotCode) delete draft.robotCode;
    }
    let checked: ChannelTestResult | null = null;
    if (!disabling) {
      this.assertUnique(user, spec, draft);
      // Saving offline is possible with the switch off. Connecting always verifies
      // the bot/app's identity, rather than treating valid-looking text as a pass.
      if (enabled) checked = await this.probe(draft);
    }
    this.user(userId);
    let newSecret: string | null = null;
    let persisted = false;
    try {
      const saved: HubConnectorConfig = { ...draft };
      if (!disabling) {
        newSecret = this.writeSecret(user, spec, String(draft[spec.secret]));
        delete saved[spec.secret];
        saved[spec.secretPath] = newSecret;
      }
      const entries = this.config.connectors.filter((raw) => raw !== previous);
      entries.push(saved);
      this.persist(entries);
      persisted = true;
      await this.stopRuntime(user.id, kind);
      if (previousKey !== nextKey) this.deps.store.clearUpstreamState(user.id, kind);
      if (enabled) {
        const runtime: Runtime = {
          prepared: this.prepareRuntime(saved), running: false, starting: true, error: null,
          identity: checked?.identity ?? null, checkedAt: checked?.checked_at ?? null,
        };
        this.runtimes.set(this.key(user.id, kind), runtime);
        await this.activate(runtime);
      }
      if (previous && !disabling) this.removeSecret(user, spec, previous);
      return this.view(user, spec);
    } catch (error) {
      if (!persisted && newSecret) rmSync(newSecret, { force: true });
      if (error instanceof ChannelSetupError) throw error;
      throw new ChannelSetupError(500, 'settings_failed', persisted ? 'web.channels.startFailed' : 'web.channels.saveFailed');
    }
  }

  private serial<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.tail.catch(() => {}).then(() => {
      if (this.stopping) throw new ChannelSetupError(503, 'setup_unavailable', 'web.channels.unavailable');
      return operation();
    });
    this.tail = result.catch(() => {});
    return result;
  }

  private user(userId: string): UserRow {
    const user = this.deps.store.user(userId);
    if (!user || user.role !== 'user' || user.disabled_at !== null) {
      throw new ChannelSetupError(403, 'users_only', 'web.channels.accessDenied');
    }
    return user;
  }

  private spec(kind: string): ChannelSpec {
    const spec = CHANNEL_SPECS.find((item) => item.definition.kind === kind);
    if (!spec) throw new ChannelSetupError(404, 'unknown_channel', 'web.channels.notConfigured');
    return spec;
  }

  private key(userId: string, kind: string): string {
    return `${userId}:${kind}`;
  }

  private entry(user: UserRow, kind: string): HubConnectorConfig | undefined {
    return this.config.connectors.find((raw) => raw.user === user.username && raw.kind === kind);
  }

  private secret(raw: HubConnectorConfig, spec: ChannelSpec, env: NodeJS.ProcessEnv = process.env): string {
    const resolved = resolveConnectorPaths(raw, this.baseDir, env);
    const path = resolved[spec.secretPath];
    if (typeof path === 'string' && path) return readFileSync(path, 'utf8').trim();
    return (env[spec.secretEnv] ?? String(raw[spec.secret] ?? '')).trim();
  }

  private draft(user: UserRow, spec: ChannelSpec, input: Record<string, unknown>): HubConnectorConfig {
    const invalid = () => new ChannelSetupError(400, 'invalid_settings', 'web.channels.invalid');
    if (Object.keys(input).some((key) => !['values', 'enabled'].includes(key))) throw invalid();
    if (input.enabled !== undefined && typeof input.enabled !== 'boolean') throw invalid();
    const values = input.values ?? {};
    if (!values || typeof values !== 'object' || Array.isArray(values)) throw invalid();
    const previous = this.entry(user, spec.definition.kind);
    const raw: HubConnectorConfig = { ...previous, user: user.username, kind: spec.definition.kind, enabled: input.enabled ?? previous?.enabled ?? true };
    if (raw.clientId === undefined && typeof raw.appKey === 'string') raw.clientId = raw.appKey;
    for (const [name, value] of Object.entries(values)) {
      const field = spec.definition.fields.find((item) => item.name === name);
      if (!field || typeof value !== 'string' || value.length > (field.secret ? 4096 : 512) || /[\0\r\n]/.test(value)) throw invalid();
      const text = value.trim();
      if (field.secret && text === '') continue; // Blank retains a saved credential.
      if (field.options && text && !field.options.some((option) => option.value === text)) throw invalid();
      if (text === '') delete raw[name];
      else raw[name] = text;
    }
    let credential: string;
    try {
      const supplied = (values as Record<string, unknown>)[spec.secret];
      credential = typeof supplied === 'string' && supplied.trim() ? supplied.trim() : previous ? this.secret(previous, spec) : '';
    } catch {
      throw new ChannelSetupError(400, 'missing_credential', 'web.channels.secretRequired');
    }
    if (!credential) throw new ChannelSetupError(400, 'missing_credential', 'web.channels.secretRequired');
    raw[spec.secret] = credential;
    delete raw[spec.secretPath];
    for (const field of spec.definition.fields) {
      if (field.required && !raw[field.name]) throw invalid();
    }
    if (raw.kind === 'telegram') {
      if (!/^\d{5,}:[A-Za-z0-9_-]{20,}$/.test(credential)) throw invalid();
      if (raw.operatorId !== undefined) {
        const id = Number(raw.operatorId);
        if (!Number.isSafeInteger(id) || id <= 0) throw invalid();
        raw.operatorId = id;
      }
    }
    if (raw.kind === 'feishu' && (!/^cli_[A-Za-z0-9_-]+$/.test(String(raw.appId)) ||
      (raw.operatorOpenId !== undefined && !/^ou_[A-Za-z0-9_-]+$/.test(String(raw.operatorOpenId))))) throw invalid();
    if (raw.defaultProject !== undefined && !/^[^/]+\/.+$/.test(String(raw.defaultProject))) throw invalid();
    return raw;
  }

  private fingerprint(raw: HubConnectorConfig, spec: ChannelSpec, env: NodeJS.ProcessEnv = process.env): string | null {
    let identity: string;
    if (raw.kind === 'feishu') identity = `${raw.domain === 'lark' ? 'lark' : 'feishu'}:${raw.appId}`;
    else if (raw.kind === 'dingtalk') identity = String(raw.clientId ?? raw.appKey ?? '');
    else {
      try { identity = this.secret(raw, spec, env).split(':')[0]!; } catch { return null; }
    }
    return identity ? `${raw.kind}:${createHash('sha256').update(identity).digest('hex')}` : null;
  }

  private assertUnique(user: UserRow, spec: ChannelSpec, draft: HubConnectorConfig): void {
    const fingerprint = this.fingerprint(draft, spec, {});
    for (const raw of this.config.connectors) {
      if (raw.kind !== draft.kind || raw.user === user.username) continue;
      if (this.fingerprint(raw, spec) === fingerprint) {
        throw new ChannelSetupError(409, 'credential_in_use', 'web.channels.duplicate');
      }
    }
  }

  private async probe(raw: HubConnectorConfig): Promise<ChannelTestResult> {
    const pair = createLinkPair();
    const state = new Map<string, string>();
    const store: KeyValueStore = { get: (key) => state.get(key), set: (key, value) => void state.set(key, value), delete: (key) => void state.delete(key) };
    let prepared: PreparedConnector | null = null;
    try {
      prepared = (this.deps.prepare ?? prepareConnector)(raw, {
        link: pair.upstream, store, logger: silentLogger, language: this.config.language, baseDir: this.baseDir, env: {},
      });
      return { identity: await this.verifiedIdentity(prepared), checked_at: Date.now() };
    } catch {
      // SDK errors may contain request URLs, which may themselves contain a secret.
      throw new ChannelSetupError(422, 'check_failed', 'web.channels.testFailed');
    } finally {
      pair.daemon.close();
      await prepared?.connector.stop().catch(() => {});
    }
  }

  private async verifiedIdentity(prepared: PreparedConnector): Promise<string> {
    if (!prepared.diagnose) throw new Error('no diagnosis');
    let timer: NodeJS.Timeout | undefined;
    try {
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('diagnosis timed out')), this.deps.probeTimeoutMs ?? 15_000);
      });
      const result = await Promise.race([prepared.diagnose(), timeout]);
      if (!result.identity) throw new Error('no identity');
      return result.identity;
    } finally {
      clearTimeout(timer);
    }
  }

  private prepareRuntime(raw: HubConnectorConfig): PreparedConnector {
    return prepareHubConnector(this.config, raw, {
      server: this.deps.server(), store: this.deps.store, logger: this.deps.logger, prepare: this.deps.prepare,
    });
  }

  private async activate(runtime: Runtime): Promise<void> {
    let verified = runtime.identity !== null;
    try {
      if (!runtime.identity) {
        runtime.identity = await this.verifiedIdentity(runtime.prepared);
        runtime.checkedAt = Date.now();
        verified = true;
      }
      await runtime.prepared.connector.start();
      runtime.running = true;
    } catch {
      runtime.error = verified ? 'web.channels.startFailed' : 'web.channels.testFailed';
      await runtime.prepared.connector.stop().catch(() => {});
    } finally {
      runtime.starting = false;
    }
  }

  private async stopRuntime(userId: string, kind: string): Promise<void> {
    const key = this.key(userId, kind);
    const runtime = this.runtimes.get(key);
    if (!runtime) return;
    runtime.running = false;
    runtime.starting = false;
    try {
      await runtime.prepared.connector.stop();
      this.runtimes.delete(key);
    } catch {
      runtime.error = 'web.channels.startFailed';
      throw new ChannelSetupError(503, 'restart_failed', 'web.channels.startFailed');
    }
  }

  private view(user: UserRow, spec: ChannelSpec): ChannelView {
    const raw = this.entry(user, spec.definition.kind);
    const runtime = this.runtimes.get(this.key(user.id, spec.definition.kind));
    const values: Record<string, string> = {};
    for (const field of spec.definition.fields.filter((field) => !field.secret)) {
      const value = raw?.[field.name] ?? (field.name === 'clientId' ? raw?.appKey : undefined) ?? field.options?.[0]?.value ?? '';
      values[field.name] = typeof value === 'string' || typeof value === 'number' ? String(value) : '';
    }
    const configuredOperator = values[spec.definition.bindingField] || null;
    const operator = configuredOperator ?? this.deps.store.keyValueStore(user.id, spec.definition.kind).get(spec.operatorKey) ?? null;
    let secretSet = false;
    try { secretSet = raw !== undefined && this.secret(raw, spec).length > 0; } catch { /* Missing files are reported as missing credentials. */ }
    return {
      definition: spec.definition, configured: !!raw, enabled: !!raw && raw.enabled !== false,
      running: runtime?.running === true, secretSet, values, operator, pinned: configuredOperator !== null,
      starting: runtime?.starting === true,
      identity: runtime?.identity ?? null, checked_at: runtime?.checkedAt ?? null,
      error: runtime?.error ?? (raw && raw.enabled !== false && !runtime?.running && !runtime?.starting ? 'web.channels.startFailed' : null),
    };
  }

  private writeSecret(user: UserRow, spec: ChannelSpec, value: string): string {
    mkdirSync(this.secretDir, { recursive: true, mode: 0o700 });
    const directory = lstatSync(this.secretDir);
    if (!directory.isDirectory() || directory.isSymbolicLink()) throw new Error('credential directory is unavailable');
    chmodSync(this.secretDir, 0o700);
    const path = join(this.secretDir, `${user.id}-${spec.definition.kind}-${randomBytes(9).toString('hex')}.secret`);
    writeFileSync(path, `${value}\n`, { mode: 0o600, flag: 'wx' });
    return path;
  }

  private removeSecret(user: UserRow, spec: ChannelSpec, raw: HubConnectorConfig): void {
    const value = raw[spec.secretPath];
    if (typeof value !== 'string') return;
    const path = resolve(this.baseDir, value);
    // User-managed files are never deleted, even when an entry is removed.
    if (dirname(path) === this.secretDir && basename(path).startsWith(`${user.id}-${spec.definition.kind}-`)) {
      rmSync(path, { force: true });
    }
  }

  private persist(entries: HubConnectorConfig[]): void {
    const path = this.config.configPath;
    if (!path) throw new ChannelSetupError(503, 'settings_unavailable', 'web.channels.saveFailed');
    let temporary: string | null = null;
    try {
      const original: unknown = JSON.parse(readFileSync(path, 'utf8'));
      if (!original || typeof original !== 'object' || Array.isArray(original) || lstatSync(path).isSymbolicLink()) throw new Error('config is unavailable');
      const raw = original as Record<string, unknown>;
      if (JSON.stringify(raw.connectors ?? []) !== JSON.stringify(this.config.connectors)) {
        throw new ChannelSetupError(409, 'settings_changed', 'web.channels.configChanged');
      }
      temporary = join(dirname(path), `.${basename(path)}.${randomBytes(9).toString('hex')}.tmp`);
      writeFileSync(temporary, `${JSON.stringify({ ...raw, connectors: entries }, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
      renameSync(temporary, path);
      this.config.connectors = entries;
    } catch (error) {
      if (error instanceof ChannelSetupError) throw error;
      throw new ChannelSetupError(500, 'settings_failed', 'web.channels.saveFailed');
    } finally {
      if (temporary && existsSync(temporary)) rmSync(temporary, { force: true });
    }
  }
}
