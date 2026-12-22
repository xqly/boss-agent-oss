import { execFileSync } from 'node:child_process';
import { accessSync, constants, existsSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { NAMES, createLinkPair, createLogger, createMemoryStore, silentLogger } from '@boss/protocol';
import { ConfigError, agentKindFor, loadConfig, type DaemonConfig, type UpstreamConfig } from '@boss/daemon';
import { TelegramConnector, parseTelegramConfig } from '@boss/connector-telegram';
import { FeishuConnector, parseFeishuConfig } from '@boss/connector-feishu';
import { DingTalkConnector, parseDingTalkConfig } from '@boss/connector-dingtalk';
import { HubClient, isLoopbackHost, parseHubLinkConfig, type HubLinkConfig } from '@boss/hub';
import { availableLanguages, nativeName, translator } from '@boss/i18n';
import { resolveHookEntry } from './hook-command.js';
import { findOwnedHooks, readSettings, resolveSettingsTarget } from './hook-settings.js';
import { checkCodexReadiness, resolveCodexHooksPath } from './codex-hooks.js';
import { runService } from './service.js';
import { isListening } from './status.js';
import { ClaudeTerminalHost, terminalRoot } from '@boss/agent-claude';
import { ShellHost } from './shell-host.js';
import { resolveConnectorPaths } from './connectors.js';
import { AGENT_FACTS, AGENT_KINDS, olderThan, type AgentKind } from './agent-catalog.js';
import { agentPaths, locateAgent } from './agent-locate.js';

export interface Check {
  name: string;
  status: 'ok' | 'warn' | 'fail';
  detail: string;
}

export interface DoctorOptions {
  configPath?: string;
  /** Skip anything that reaches the network. */
  offline?: boolean;
  dir?: string;
}

/**
 * Everything that has bitten during development, as a checklist.
 *
 * Ordered so the first failure is the most likely cause of the others.
 */
export async function runDoctor(options: DoctorOptions = {}): Promise<Check[]> {
  const checks: Check[] = [];

  checks.push(nodeVersionCheck());

  let config: DaemonConfig;
  try {
    config = loadConfig(options.configPath);
    checks.push({ name: 'config', status: 'ok', detail: config.configPath ?? '(defaults)' });
  } catch (error) {
    checks.push({
      name: 'config',
      status: 'fail',
      detail: error instanceof ConfigError ? error.message : String(error),
    });
    return checks;
  }

  // Each agent the Leader has. One missing is no failure (ADR-0050): a Leader runs Claude
  // Code, Codex or both, and none is a warning, as is one too old to run or one a Project
  // names that is not there.
  const unit = installedUnit();
  const named = new Set(agentKindsInUse(config));
  let usable = 0;
  for (const kind of AGENT_KINDS) {
    const check = agentCheck(config, kind, named.has(kind));
    if (!check) continue;
    checks.push(check.check);
    if (check.usable) usable++;
    // Immediately after, because it contradicts the check above when it fires.
    const supervised = check.bare ? supervisedAgentCheck(check.bare, unit) : null;
    if (supervised) checks.push(supervised);
  }
  if (!usable) checks.push({ name: 'agent', status: 'warn', detail: 'no agent can run tasks here: install Claude Code or Codex from the Agents page on HQ, or with "boss agent install claude|codex"' });
  checks.push(writableCheck('state directory', dirname(config.databasePath)));
  checks.push(hookBinaryCheck());
  checks.push(await daemonCheck(config));
  if (existsSync(join(config.home, 'bin', 'claude'))) {
    const text = translator(config.language);
    const host = new ClaudeTerminalHost(terminalRoot(config.socketPath));
    checks.push({ name: text.t('terminal.doctorHost'), status: host.server() ? 'ok' : 'fail', detail: host.server() ? host.socket : text.t('terminal.unavailable') });
    if (process.platform === 'linux') {
      let lingering = false;
      try { lingering = execFileSync('loginctl', ['show-user', String(process.getuid?.() ?? process.env.USER), '-p', 'Linger', '--value'], { encoding: 'utf8', timeout: 3000, stdio: ['ignore', 'pipe', 'pipe'] }).trim() === 'yes'; } catch { /* Unverified is a warning. */ }
      if (!lingering) checks.push({ name: text.t('terminal.doctorHost'), status: 'warn', detail: text.t('terminal.doctorLinger') });
    }
  }
  if (config.hub && process.platform === 'linux') checks.push(await shellsCheck(config));
  checks.push(...projectChecks(config));
  if (config.ignored.length > 0) checks.push({ name: 'ignored settings', status: 'warn', detail: config.ignored.join(' ') });
  if (config.connector && !config.hub) checks.push(languageCheck(config.language));
  checks.push(...observationChecks(options.dir));
  if (config.hub) {
    checks.push({
      name: 'connector',
      status: 'ok',
      detail: translator(config.language).t('hubConfig.connectorIgnored'),
    });
  } else if (config.connector) {
    const baseDir = config.configPath ? dirname(config.configPath) : config.home;
    checks.push(...(await connectorChecks(resolveConnectorPaths(config.connector, baseDir), options.offline === true)));
  } else {
    checks.push({ name: 'connector', status: 'ok', detail: 'none on this Node; the Hub is its only upstream' });
  }
  if (config.hub) checks.push(...(await hubChecks(config, config.hub, options.offline === true)));

  return checks;
}

/** Whether the Hub can open Shells here (ADR-0024). Never a failure: they are optional. */
export async function shellsCheck(config: DaemonConfig, host?: Pick<ShellHost, 'status' | 'socket'>): Promise<Check> {
  const text = translator(config.language);
  const shells = host ?? new ShellHost({ root: terminalRoot(config.socketPath), enabled: config.shells, emit: () => {}, bufferedAmount: () => 0, logger: silentLogger });
  const name = text.t('terminal.doctorShells');
  switch (await shells.status()) {
    case 'ready': return { name, status: 'ok', detail: text.t('terminal.shellsReady', { socket: shells.socket }) };
    case 'disabled': return { name, status: 'ok', detail: text.t('terminal.shellsDisabled') };
    case 'unsupported': return { name, status: 'ok', detail: text.t('terminal.shellsUnsupported') };
    case 'tmux_missing': return { name, status: 'warn', detail: text.t('terminal.shellsTmux') };
    case 'host_stopped': return { name, status: 'warn', detail: text.t('terminal.shellsHostStopped', { unit: NAMES.units.terminal }) };
  }
}

function nodeVersionCheck(): Check {
  const major = Number(process.versions.node.split('.')[0]);
  return major >= 20
    ? { name: 'node', status: 'ok', detail: process.versions.node }
    : { name: 'node', status: 'fail', detail: `${process.versions.node} — Boss Agent needs Node 20 or newer` };
}

/** The agents the default and the Projects name explicitly; `auto` names none. */
function agentKindsInUse(config: DaemonConfig): string[] {
  return [...new Set([...(config.agent.kind === 'auto' ? [] : [config.agent.kind]), ...config.projects.flatMap((project) => project.agent ? [agentKindFor(config, project)] : [])])];
}

/**
 * One agent as the Desk finds it: the Boss's command, their own install, then Boss
 * Agent's copy. Null for an agent that is not there and nothing names. `bare` is a
 * bare command name, which only a service's path resolves.
 */
function agentCheck(config: DaemonConfig, kind: AgentKind, named: boolean): { check: Check; usable: boolean; bare: string | null } | null {
  const name = `agent (${kind})`;
  const command = config.agent.perKind[kind]?.bin ?? (config.agent.kind === kind && config.agent.bin !== kind ? config.agent.bin : null);
  const located = locateAgent({ kind, command, paths: agentPaths(process.env, config.home), pathDirs: (process.env.PATH ?? '').split(':').filter(Boolean) });
  const bare = command && !command.includes('/') ? command : null;
  if (!located) {
    return named ? { check: { name, status: 'warn', detail: `not installed, though this Leader names it: install it from the Agents page on HQ, or with "boss agent install ${kind}"` }, usable: false, bare } : null;
  }
  try {
    const output = execFileSync(located.path, ['--version'], { encoding: 'utf8', timeout: 20_000, env: { ...process.env, DISABLE_AUTOUPDATER: '1' } }).trim();
    const version = AGENT_FACTS[kind].parseVersion(output);
    const minimum = AGENT_FACTS[kind].minimum;
    if (version && olderThan(version, minimum)) {
      return { check: { name, status: 'warn', detail: `${located.path} → ${output}: older than ${minimum}, so no task starts on it; update it` }, usable: false, bare };
    }
    const off = config.agent.perKind[kind]?.enabled === false ? ' (off for new tasks)' : '';
    return { check: { name, status: 'ok', detail: `${located.path} → ${output} [${located.source}]${off}` }, usable: !off, bare };
  } catch (error) {
    return { check: { name, status: 'warn', detail: `cannot run "${located.path} --version": ${(error as Error).message}` }, usable: false, bare };
  }
}

/**
 * The PATH each supervisor imposes when the unit file declares none. Neither
 * contains `~/.local/bin`, which is where Claude Code installs itself.
 */
const SUPERVISOR_DEFAULT_PATH: Record<'systemd' | 'launchd', string> = {
  systemd: '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin',
  launchd: '/usr/bin:/bin:/usr/sbin:/sbin',
};

/** The PATH a unit file declares, or null if it leaves it to the supervisor. */
export function declaredServicePath(contents: string, kind: 'systemd' | 'launchd'): string | null {
  if (kind === 'systemd') {
    // Last one wins, as systemd itself does for a repeated assignment.
    const lines = contents.split('\n').filter((line) => line.startsWith('Environment=PATH='));
    return lines.length === 0 ? null : lines[lines.length - 1]!.slice('Environment=PATH='.length).trim();
  }
  return contents.match(/<key>PATH<\/key>\s*<string>([^<]*)<\/string>/)?.[1] ?? null;
}

/** Resolves a bare command name against a PATH, as execvp would. */
export function findOnPath(bin: string, path: string, home = homedir()): string | null {
  for (const entry of path.split(':')) {
    if (entry === '') continue;
    // systemd specifiers are not shell-expandable; `%h` is the only one we emit.
    const directory = entry.replace(/%h/g, home);
    const candidate = join(directory, bin);
    try {
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {
      continue;
    }
  }
  return null;
}

/**
 * Whether the *supervised* Daemon could spawn the agent — which is not what
 * `agentBinaryCheck` answers.
 *
 * That check runs `agent.bin --version` in doctor's own process, so it inherits the
 * PATH of whatever shell the Operator typed into. A service does not: it gets the
 * supervisor's PATH. When `agent.bin` is the bare name `claude` and the unit omits
 * `~/.local/bin`, doctor ticks the agent green while the Daemon dies on every Turn
 * with `spawn claude ENOENT`. Observed, on a Node where `claude --version` worked
 * perfectly in a terminal.
 *
 * Returns null when there is nothing to say: no unit installed, or an absolute
 * `agent.bin`, which needs no PATH at all.
 */
export function supervisedAgentCheck(
  bin: string,
  unit: { kind: 'systemd' | 'launchd'; path: string; contents: string } | null,
  home = homedir(),
): Check | null {
  if (unit === null) return null;
  if (bin.includes('/')) return null;

  const declared = declaredServicePath(unit.contents, unit.kind);
  const path = declared ?? SUPERVISOR_DEFAULT_PATH[unit.kind];
  const found = findOnPath(bin, path, home);
  if (found !== null) {
    return { name: 'agent under service', status: 'ok', detail: `${unit.kind} would find ${bin} at ${found}` };
  }
  return {
    name: 'agent under service',
    status: 'fail',
    detail:
      `${unit.kind} runs the Daemon with PATH=${path}, which has no "${bin}" — ` +
      `every Turn would fail with "spawn ${bin} ENOENT" even though the agent check above passed. ` +
      `Set agent.bin to an absolute path, or re-run "boss service --install" to refresh ${unit.path}` +
      (declared === null ? ' (it declares no PATH at all)' : ''),
  };
}

function installedUnit(): { kind: 'systemd' | 'launchd'; path: string; contents: string } | null {
  try {
    const { kind, path } = runService();
    if (!existsSync(path)) return null;
    return { kind, path, contents: readFileSync(path, 'utf8') };
  } catch {
    return null;
  }
}

function hookBinaryCheck(): Check {
  try {
    const path = resolveHookEntry();
    return { name: 'hook binary', status: 'ok', detail: path };
  } catch (error) {
    return { name: 'hook binary', status: 'fail', detail: (error as Error).message };
  }
}

async function daemonCheck(config: DaemonConfig): Promise<Check> {
  const running = await isListening(config.socketPath);
  if (running) return { name: 'daemon', status: 'ok', detail: `listening on ${config.socketPath}` };
  return {
    name: 'daemon',
    status: 'warn',
    detail: existsSync(config.socketPath)
      ? `a stale socket is at ${config.socketPath}; the next start will clear it`
      : `not running (no socket at ${config.socketPath})`,
  };
}

function projectChecks(config: DaemonConfig): Check[] {
  return config.projects.map((project) => {
    if (!existsSync(project.cwd)) {
      return { name: `project ${project.name}`, status: 'fail' as const, detail: `${project.cwd} does not exist` };
    }
    if (!statSync(project.cwd).isDirectory()) {
      return { name: `project ${project.name}`, status: 'fail' as const, detail: `${project.cwd} is not a directory` };
    }
    return { name: `project ${project.name}`, status: 'ok' as const, detail: project.cwd };
  });
}

/** What the bot will speak. A tag with no catalog is not an error, but it is English. */
export function languageCheck(language: string | null): Check {
  const using = translator(language).language;
  const name = `${nativeName(using, availableLanguages())} (${using})`;
  if (language === null) return { name: 'language', status: 'ok', detail: `${name}; set "language" for another` };
  if (new Intl.Locale(using).language !== new Intl.Locale(language).language) {
    return {
      name: 'language',
      status: 'warn',
      detail: `no catalog for "${language}", so the bot speaks English. There are: ${availableLanguages().join(', ')}`,
    };
  }
  return { name: 'language', status: 'ok', detail: name };
}

function observationChecks(dir?: string): Check[] {
  const checks: Check[] = [];
  let anyInstalled = false;

  for (const scope of [{ global: true }, { global: false, dir }] as const) {
    const target = resolveSettingsTarget(scope);
    const name = `observe (${scope.global ? 'global' : 'project'})`;
    try {
      const { parsed, existed } = readSettings(target.path);
      if (!existed) {
        checks.push({ name, status: 'ok', detail: `no hooks installed (${target.path} does not exist)` });
        continue;
      }
      const owned = findOwnedHooks(parsed);
      if (owned.length > 0) anyInstalled = true;
      checks.push({
        name,
        status: 'ok',
        detail: owned.length === 0 ? `no Boss Agent hooks in ${target.path}` : `${owned.map((hook) => hook.event).join(', ')} in ${target.path}`,
      });
      if (owned.length > 0 && !owned.some((hook) => hook.event === 'UserPromptSubmit' && hook.command.includes('--agent=claude'))) {
        // Installed before hooks said which agent they were and reported each prompt:
        // its terminal Sessions read as working until they first rest, and one whose
        // terminal is closed under it stays listed.
        checks.push({
          name: `${name} is out of date`,
          status: 'warn',
          detail: `run \`boss observe --install-hooks${scope.global ? '' : ' --project'}\` again so terminal interns report each prompt and their end`,
        });
      }
      if (scope.global) checks.push(...settingsSecrecyCheck(target.path, parsed));
    } catch (error) {
      // A settings file we refuse to touch is exactly what the Operator needs told.
      checks.push({ name, status: 'warn', detail: (error as Error).message });
    }
  }

  checks.push(...codexChecks());

  // Nothing installed anywhere means every Session started in a terminal on this
  // machine is invisible — and invisibly so. That is a warning rather than a pass
  // with a note, because the symptom is silence and silence looks like calm.
  if (!anyInstalled) {
    checks.push({
      name: 'observe coverage',
      status: 'warn',
      detail: 'no Boss Agent hooks anywhere; run `boss observe --install-hooks` or terminal interns will never reach you',
    });
  }
  return checks;
}

/**
 * Codex, if it is here at all.
 *
 * Two things can be installed correctly and still do nothing: the feature flag and
 * the trust decision. Both belong to the Operator — Boss Agent will not edit a TOML file
 * holding their model configuration, and consent to run a hook is not ours to grant —
 * so the only useful thing to do about them is say so.
 */
function codexChecks(): Check[] {
  const readiness = checkCodexReadiness();
  if (!readiness.present) return [];

  const path = resolveCodexHooksPath();
  const checks: Check[] = [];
  try {
    const { parsed, existed } = readSettings(path);
    const owned = existed ? findOwnedHooks(parsed) : [];
    checks.push({
      name: 'observe (codex)',
      status: 'ok',
      detail: owned.length === 0 ? `no Boss Agent hooks in ${path}` : `${owned.map((hook) => hook.event).join(', ')} in ${path}`,
    });
    if (owned.some((hook) => !hook.command.includes('--agent=codex'))) {
      checks.push({
        name: 'observe (codex) is out of date',
        status: 'warn',
        detail: 'run `boss observe --install-hooks` again, then trust the Boss Agent hooks when Codex next asks',
      });
    }
    if (owned.length > 0 && !readiness.hooksEnabled) {
      checks.push({
        name: 'codex hooks',
        status: 'warn',
        detail: `installed but disabled — add "[features] hooks = true" to ${readiness.configPath}`,
      });
    }
  } catch (error) {
    checks.push({ name: 'observe (codex)', status: 'warn', detail: (error as Error).message });
  }
  return checks;
}

/**
 * The settings file Boss Agent writes to is also where Claude Code keeps credentials.
 *
 * Boss Agent already refuses to log a bot token and checks its mode; a file holding an
 * `ANTHROPIC_AUTH_TOKEN` that any account on the box can read deserves the same
 * sentence. Not Boss Agent's file and not Boss Agent's fault — but Boss Agent is the thing looking
 * at it, and nothing else is going to say so.
 */
function settingsSecrecyCheck(path: string, parsed: Record<string, unknown>): Check[] {
  let mode: number;
  try {
    mode = statSync(path).mode & 0o777;
  } catch {
    return [];
  }
  if ((mode & 0o077) === 0) return [];
  const env = parsed.env;
  const secrets =
    env !== null && typeof env === 'object'
      ? Object.keys(env as Record<string, unknown>).filter((key) => /TOKEN|KEY|SECRET|PASSWORD/i.test(key))
      : [];
  if (secrets.length === 0) return [];
  return [
    {
      name: 'settings secrecy',
      status: 'warn',
      detail: `${path} is mode ${mode.toString(8)} and holds ${secrets.join(', ')} — chmod 600 it`,
    },
  ];
}

/**
 * The Connector's checks, chosen by `connector.kind`.
 *
 * Each platform has a different credential and a different notion of identity, so
 * this dispatches rather than pretending one shape fits all. What they share —
 * "is the credential a private file", "is an Operator pinned", "can the app be
 * reached" — is factored into the helpers below.
 */
async function connectorChecks(connector: UpstreamConfig, offline: boolean): Promise<Check[]> {
  const logger = createLogger({ level: 'error', component: 'doctor' });
  switch (connector.kind) {
    case 'telegram':
      return telegramChecks(connector, offline, logger);
    case 'feishu':
      return feishuChecks(connector, offline, logger);
    case 'dingtalk':
      return dingtalkChecks(connector, offline, logger);
    default:
      return [
        {
          name: 'connector',
          status: 'fail',
          detail: `connector.kind "${connector.kind}" is not implemented; Boss Agent ships telegram, feishu and dingtalk`,
        },
      ];
  }
}

async function telegramChecks(connector: UpstreamConfig, offline: boolean, logger: ReturnType<typeof createLogger>): Promise<Check[]> {
  const checks: Check[] = [];

  let connectorConfig;
  try {
    connectorConfig = parseTelegramConfig(connector, { logger });
  } catch (error) {
    return [{ name: 'connector', status: 'fail', detail: (error as Error).message }];
  }

  if (connectorConfig.tokenPath) {
    try {
      const mode = statSync(connectorConfig.tokenPath).mode & 0o777;
      // Two independent ways for this file to be no use: readable by others, or
      // not filled in yet. The second is the normal state straight after `Boss Agent
      // init`, and a green tick on an empty credential is exactly the wrong thing
      // to show someone who is still setting up. Both are warnings rather than
      // failures — nothing is broken, there is just nothing there yet.
      const problems: string[] = [];
      if ((mode & 0o077) !== 0) problems.push(`mode ${mode.toString(8)} (run chmod 600 on it)`);
      if (connectorConfig.token === '') problems.push('empty (paste the token from @BotFather into it)');
      checks.push(
        problems.length === 0
          ? { name: 'bot token', status: 'ok', detail: `${connectorConfig.tokenPath} (${mode.toString(8)})` }
          : { name: 'bot token', status: 'warn', detail: `${connectorConfig.tokenPath} is ${problems.join(' and ')}` },
      );
    } catch (error) {
      checks.push({ name: 'bot token', status: 'fail', detail: (error as Error).message });
    }
  } else {
    checks.push({ name: 'bot token', status: 'warn', detail: 'not from a file; prefer connector.tokenPath at mode 0600' });
  }

  if (connectorConfig.operatorId === null) {
    checks.push({
      name: 'operator',
      status: 'warn',
      detail: 'connector.operatorId is unset, so the first /start in the bootstrap window claims this bot',
    });
  } else {
    checks.push({ name: 'operator', status: 'ok', detail: String(connectorConfig.operatorId) });
  }

  if (offline) {
    checks.push({ name: 'bot api', status: 'warn', detail: 'skipped (--offline)' });
    return checks;
  }

  // A throwaway link: diagnose() only calls getMe and inspects local state.
  const { upstream } = createLinkPair();
  const client = new TelegramConnector({
    link: upstream,
    store: createMemoryStore(),
    logger: silentLogger,
    config: connectorConfig,
  });
  const result = await client.diagnose();
  checks.push(
    result.bot
      ? { name: 'bot api', status: 'ok', detail: `@${result.bot}` }
      : { name: 'bot api', status: 'fail', detail: result.problems.join('; ') || 'getMe failed' },
  );
  return checks;
}

async function feishuChecks(connector: UpstreamConfig, offline: boolean, logger: ReturnType<typeof createLogger>): Promise<Check[]> {
  let connectorConfig;
  try {
    connectorConfig = parseFeishuConfig(connector, { logger });
  } catch (error) {
    return [{ name: 'connector', status: 'fail', detail: (error as Error).message }];
  }

  const checks: Check[] = [
    secretCheck('app secret', connectorConfig.appSecretPath, connectorConfig.appSecret, 'connector.appSecretPath', 'BOSS_FEISHU_APP_SECRET'),
    operatorPinCheck(connectorConfig.operatorOpenId, 'connector.operatorOpenId'),
  ];

  if (offline) {
    checks.push({ name: 'feishu api', status: 'warn', detail: 'skipped (--offline)' });
    return checks;
  }
  const { upstream } = createLinkPair();
  const client = new FeishuConnector({ link: upstream, store: createMemoryStore(), logger: silentLogger, config: connectorConfig });
  checks.push(reachCheck('feishu api', await client.diagnose()));
  return checks;
}

async function dingtalkChecks(connector: UpstreamConfig, offline: boolean, logger: ReturnType<typeof createLogger>): Promise<Check[]> {
  let connectorConfig;
  try {
    connectorConfig = parseDingTalkConfig(connector, { logger });
  } catch (error) {
    return [{ name: 'connector', status: 'fail', detail: (error as Error).message }];
  }

  const checks: Check[] = [
    secretCheck('client secret', connectorConfig.clientSecretPath, connectorConfig.clientSecret, 'connector.clientSecretPath', 'BOSS_DINGTALK_CLIENT_SECRET'),
    operatorPinCheck(connectorConfig.operatorStaffId, 'connector.operatorStaffId'),
  ];

  if (offline) {
    checks.push({ name: 'dingtalk api', status: 'warn', detail: 'skipped (--offline)' });
    return checks;
  }
  const { upstream } = createLinkPair();
  const client = new DingTalkConnector({ link: upstream, store: createMemoryStore(), logger: silentLogger, config: connectorConfig });
  checks.push(reachCheck('dingtalk api', await client.diagnose()));
  return checks;
}

/**
 * The link to the Hub: a token the Node can read and nobody else can, an address that
 * does not send it in the clear, and a Hub that answers and knows this Node.
 */
async function hubChecks(config: DaemonConfig, raw: Record<string, unknown>, offline: boolean): Promise<Check[]> {
  const logger = createLogger({ level: 'error', component: 'doctor' });
  let link: HubLinkConfig;
  try {
    link = parseHubLinkConfig(raw, { logger, baseDir: config.configPath ? dirname(config.configPath) : config.home });
  } catch (error) {
    return [{ name: 'hub', status: 'fail', detail: (error as Error).message }];
  }

  const checks: Check[] = [];
  if (link.tokenPath) {
    const mode = statSync(link.tokenPath).mode & 0o777;
    checks.push(
      (mode & 0o077) === 0
        ? { name: 'hub token', status: 'ok', detail: `${link.tokenPath} (${mode.toString(8)})` }
        : { name: 'hub token', status: 'warn', detail: `${link.tokenPath} is mode ${mode.toString(8)} (run chmod 600 on it)` },
    );
  } else {
    checks.push({ name: 'hub token', status: 'ok', detail: 'from $BOSS_HUB_TOKEN' });
  }

  const host = new URL(link.nodeUrl).hostname;
  checks.push(
    link.nodeUrl.startsWith('ws://') && !isLoopbackHost(host)
      ? { name: 'hub url', status: 'warn', detail: `${link.nodeUrl} is plain text (hub.allowInsecure); only safe on a private network` }
      : { name: 'hub url', status: 'ok', detail: link.nodeUrl },
  );

  if (offline) {
    checks.push({ name: 'hub', status: 'warn', detail: 'skipped (--offline)' });
    return checks;
  }
  // A throwaway link: diagnose() only makes two GETs.
  const { upstream } = createLinkPair();
  const result = await new HubClient({ link: upstream, config: link, logger: silentLogger, version: '' }).diagnose();
  checks.push(
    result.ok
      ? { name: 'hub', status: 'ok', detail: `${link.httpBase} (Boss Agent ${result.hubVersion}), enrolled as "${result.node}"` }
      : { name: 'hub', status: 'fail', detail: result.problems.join('; ') },
  );
  return checks;
}

/**
 * A credential that lives in a file, an env var, or (least good) inline. The file is
 * the whole secret, so its mode is checked exactly as the bot token's is; an empty
 * file is the normal state straight after `boss init`, so a warning rather than a
 * pass on a credential that is not there yet.
 */
function secretCheck(name: string, secretPath: string | null, secret: string, pathKey: string, envVar: string): Check {
  if (secretPath) {
    let mode: number;
    try {
      mode = statSync(secretPath).mode & 0o777;
    } catch (error) {
      return { name, status: 'fail', detail: (error as Error).message };
    }
    const problems: string[] = [];
    if ((mode & 0o077) !== 0) problems.push(`mode ${mode.toString(8)} (run chmod 600 on it)`);
    if (secret === '') problems.push('empty (paste the secret into it)');
    return problems.length === 0
      ? { name, status: 'ok', detail: `${secretPath} (${mode.toString(8)})` }
      : { name, status: 'warn', detail: `${secretPath} is ${problems.join(' and ')}` };
  }
  // parseConfig only returns without a path when a secret came from the env or inline;
  // a missing secret has already thrown. So this is "not from a file", not "missing".
  return { name, status: 'warn', detail: `not from a file; prefer ${pathKey} at mode 0600 (or ${envVar})` };
}

/** The Operator identity that ought to be pinned, common to the ADR-0001 diagnosis shape. */
function operatorPinCheck(operator: string | null, pinKey: string): Check {
  return operator === null
    ? { name: 'operator', status: 'warn', detail: `${pinKey} is unset, so the first message in the bootstrap window claims this bot` }
    : { name: 'operator', status: 'ok', detail: operator };
}

/** Turns a platform-neutral `ConnectorDiagnosis` into a reachability check. */
function reachCheck(name: string, result: { identity: string | null; problems: string[] }): Check {
  return result.identity
    ? { name, status: 'ok', detail: result.identity }
    : { name, status: 'fail', detail: result.problems.join('; ') || 'could not reach the app' };
}

function writableCheck(name: string, path: string): Check {
  try {
    accessSync(path, constants.W_OK);
    return { name, status: 'ok', detail: path };
  } catch {
    return existsSync(path)
      ? { name, status: 'fail', detail: `${path} is not writable` }
      : { name, status: 'ok', detail: `${path} will be created` };
  }
}

export function formatChecks(checks: Check[]): string {
  const icon = { ok: '✓', warn: '!', fail: '✗' };
  return checks.map((check) => `${icon[check.status]} ${check.name.padEnd(22)} ${check.detail}`).join('\n');
}

export function worstStatus(checks: Check[]): 'ok' | 'warn' | 'fail' {
  if (checks.some((check) => check.status === 'fail')) return 'fail';
  if (checks.some((check) => check.status === 'warn')) return 'warn';
  return 'ok';
}
