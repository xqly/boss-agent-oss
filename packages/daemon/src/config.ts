import { readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { LogLevel } from '@boss/protocol';
import {
  defaultAuditLogPath,
  defaultConfigPath,
  defaultDatabasePath,
  defaultSocketPath,
  bossHome,
  resolveFrom,
} from './paths.js';

export interface ProjectConfig {
  /**
   * Node-scoped: the same name on two Nodes is two Projects. What makes them the same
   * work is their Repository, not their name (ADR-0014).
   */
  name: string;
  cwd: string;
  /** Overrides the agent default for Sessions launched into this Project. */
  model: string | null;
  description: string | null;
  /** Which agent runs this Project's tasks; null for `agent.kind`. */
  agent: string | null;
  /**
   * The Repository it is, overriding the git remote read from `cwd`: for a fork that
   * should count as its upstream, or a directory that is not a checkout. Null to read it.
   */
  repository: string | null;
}

export interface AgentConfig {
  /**
   * The agent a Project gets unless it names one: `claude`, `codex`, or `auto` for the
   * first of them the Leader can run (ADR-0050).
   */
  kind: string;
  /**
   * Executable name or path for the `kind` agent, from before agents had their own
   * sections; null when the config names none. Read it through {@link agentCommandFor}.
   */
  bin: string | null;
  model: string | null;
  /**
   * Per-agent settings, keyed by kind — `agent.codex.bin` and so on: the command the Boss
   * set, a default model, whether it is offered for new tasks, and the variables it runs with.
   */
  perKind: Record<string, AgentKindConfig>;
  /**
   * What `auto` resolves to now, set by the composer, which can tell which agents run;
   * null outside a running Leader, where `auto` reads as the original default.
   */
  resolveAuto: (() => string | null) | null;
  /**
   * Whether Boss Agent asks each agent's own titler to name a task it started that the agent
   * has not named, as the agent's terminal does (ADR-0021). One small model request per
   * untitled task; Terminal-origin Sessions are never affected.
   */
  titleTasks: boolean;
}

/**
 * The upstream section, passed through to whatever runs above the Control
 * Protocol without being inspected.
 *
 * The Daemon deliberately cannot read this: the moment it understood a field in
 * here, ADR-0001's invariant would be broken by the config loader.
 */
export interface UpstreamConfig {
  kind: string;
  [key: string]: unknown;
}

export interface DaemonConfig {
  configPath: string | null;
  home: string;
  socketPath: string;
  databasePath: string;
  auditLogPath: string;
  /** Warm Sessions only. Parked Sessions are exempt (ADR-0004). */
  maxWarmSessions: number;
  idleTimeoutMs: number;
  /** Ages at which a still-parked Approval is re-notified. */
  reminderScheduleMs: number[];
  /** Auto-deny age. Null — the default — means park forever (ADR-0004). */
  approvalHardCapMs: number | null;
  logLevel: LogLevel;
  /**
   * The language the Operator reads on this Node — a tag such as "zh-CN" — or null for
   * English. The Daemon itself speaks none: its notices carry catalog keys, and this is
   * passed to whatever turns them into words.
   */
  language: string | null;
  agent: AgentConfig;
  projects: ProjectConfig[];
  /** The local Connector, used only when this Node is not bound to a Hub. */
  connector: UpstreamConfig | null;
  /**
   * How to reach the Hub, or null for a Node that stands alone. Passed through
   * uninspected, for the same reason as `connector`: what is in here belongs to the
   * link that reads it, not to the Daemon.
   */
  hub: Record<string, unknown> | null;
  /**
   * Whether the Hub may open Shells on this Node (ADR-0024): interactive login shells
   * the Operator runs from the Hub page. True unless the config says `false`.
   */
  shells: boolean;
  /**
   * Whether a Proposal the Boss confirmed may run one command on this Node (ADR-0038):
   * non-interactive, in a folder, with a time limit. True unless the config says `false`.
   */
  commands: boolean;
  /**
   * Settings this config still has that no longer mean anything, each with why. Not
   * problems: the config loads, and whoever starts the Daemon says so once.
   */
  ignored: string[];
}

export interface AgentKindConfig {
  bin: string | null;
  model: string | null;
  /** Offered for new tasks; true unless set false. */
  enabled: boolean;
  /** Variables the agent runs with, such as a gateway's address and token. Stored here only. */
  env: Record<string, string>;
}

export class ConfigError extends Error {
  constructor(
    message: string,
    readonly problems: string[],
  ) {
    super(problems.length > 0 ? `${message}\n  - ${problems.join('\n  - ')}` : message);
    this.name = 'ConfigError';
  }
}

const HOUR = 3_600_000;

export const CONFIG_DEFAULTS = {
  maxWarmSessions: 3,
  idleTimeoutMs: 30 * 60_000,
  reminderScheduleMs: [HOUR, 6 * HOUR, 24 * HOUR],
  approvalHardCapMs: null as number | null,
  logLevel: 'info' as LogLevel,
  /** What a task row with no agent kind ran on, before agents had kinds. */
  agentKind: 'claude',
  /** `agent.kind` when the config names none. */
  agentDefault: 'auto',
  titleTasks: true,
  shells: true,
  commands: true,
} as const;

export function loadConfig(path?: string, env: NodeJS.ProcessEnv = process.env): DaemonConfig {
  const configPath = path ?? defaultConfigPath(env);
  let text: string;
  try {
    text = readFileSync(configPath, 'utf8');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {
      throw new ConfigError(`No config file at ${configPath}`, ['run `boss init` to write a starting point']);
    }
    throw new ConfigError(`Cannot read ${configPath}`, [String((error as Error).message)]);
  }

  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    throw new ConfigError(`${configPath} is not valid JSON`, [(error as Error).message]);
  }

  return validateConfig(raw, { configPath, env });
}

export interface ValidateOptions {
  configPath?: string | null;
  env?: NodeJS.ProcessEnv;
}

export function validateConfig(raw: unknown, options: ValidateOptions = {}): DaemonConfig {
  const env = options.env ?? process.env;
  const configPath = options.configPath ?? null;
  const baseDir = configPath ? dirname(configPath) : process.cwd();
  const problems: string[] = [];
  const ignored: string[] = [];

  if (!isRecord(raw)) {
    throw new ConfigError('Config root must be a JSON object', []);
  }

  const home = raw.home === undefined ? bossHome(env) : requireString(raw.home, 'home', problems, bossHome(env));

  const socketPath = raw.socketPath === undefined
    ? defaultSocketPath(env)
    : resolveFrom(baseDir, requireString(raw.socketPath, 'socketPath', problems, defaultSocketPath(env)), env);

  const databasePath = raw.databasePath === undefined
    ? defaultDatabasePath(env)
    : resolveFrom(baseDir, requireString(raw.databasePath, 'databasePath', problems, defaultDatabasePath(env)), env);

  const auditLogPath = raw.auditLogPath === undefined
    ? defaultAuditLogPath(env)
    : resolveFrom(baseDir, requireString(raw.auditLogPath, 'auditLogPath', problems, defaultAuditLogPath(env)), env);

  const maxWarmSessions = positiveInt(raw.maxWarmSessions, 'maxWarmSessions', problems, CONFIG_DEFAULTS.maxWarmSessions);
  const idleTimeoutMs = positiveInt(raw.idleTimeoutMs, 'idleTimeoutMs', problems, CONFIG_DEFAULTS.idleTimeoutMs);

  let reminderScheduleMs = [...CONFIG_DEFAULTS.reminderScheduleMs];
  if (raw.reminderScheduleMs !== undefined) {
    if (!Array.isArray(raw.reminderScheduleMs) || raw.reminderScheduleMs.some((v) => !isPositiveInt(v))) {
      problems.push('reminderScheduleMs must be an array of positive integers (milliseconds)');
    } else {
      reminderScheduleMs = [...(raw.reminderScheduleMs as number[])].sort((a, b) => a - b);
    }
  }

  let approvalHardCapMs = CONFIG_DEFAULTS.approvalHardCapMs;
  if (raw.approvalHardCapMs !== undefined && raw.approvalHardCapMs !== null) {
    approvalHardCapMs = positiveInt(raw.approvalHardCapMs, 'approvalHardCapMs', problems, 0) || null;
  }

  let logLevel = CONFIG_DEFAULTS.logLevel;
  if (raw.logLevel !== undefined) {
    if (!isLogLevel(raw.logLevel)) problems.push('logLevel must be one of debug, info, warn, error');
    else logLevel = raw.logLevel;
  }

  const language = optionalString(raw.language, 'language', problems);
  if (language !== null && !isLanguageTag(language)) problems.push('language must be a language tag such as "zh-CN", or null for English');

  const agentRaw = isRecord(raw.agent) ? raw.agent : {};
  if (raw.agent !== undefined && !isRecord(raw.agent)) problems.push('agent must be an object');
  const agent: AgentConfig = {
    kind: agentRaw.kind === undefined ? CONFIG_DEFAULTS.agentDefault : requireString(agentRaw.kind, 'agent.kind', problems, CONFIG_DEFAULTS.agentDefault),
    bin: optionalString(agentRaw.bin, 'agent.bin', problems),
    model: optionalString(agentRaw.model, 'agent.model', problems),
    perKind: {},
    titleTasks: CONFIG_DEFAULTS.titleTasks,
    resolveAuto: null,
  };
  if (agentRaw.titleTasks !== undefined) {
    if (typeof agentRaw.titleTasks === 'boolean') agent.titleTasks = agentRaw.titleTasks;
    else problems.push('agent.titleTasks must be true or false');
  }
  if (agentRaw.ask !== undefined) ignored.push(ASK_IGNORED('agent.ask'));
  for (const kind of KNOWN_AGENT_KINDS) {
    const section = agentRaw[kind];
    if (section === undefined) continue;
    if (!isRecord(section)) {
      problems.push(`agent.${kind} must be an object`);
      continue;
    }
    let enabled = true;
    if (section.enabled !== undefined) {
      if (typeof section.enabled === 'boolean') enabled = section.enabled;
      else problems.push(`agent.${kind}.enabled must be true or false`);
    }
    const env: Record<string, string> = {};
    if (section.env !== undefined) {
      if (!isRecord(section.env)) problems.push(`agent.${kind}.env must be an object of strings`);
      else {
        for (const [name, value] of Object.entries(section.env)) {
          if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) || typeof value !== 'string') problems.push(`agent.${kind}.env.${name} must be a string under a variable name`);
          else env[name] = value;
        }
      }
    }
    agent.perKind[kind] = {
      bin: optionalString(section.bin, `agent.${kind}.bin`, problems),
      model: optionalString(section.model, `agent.${kind}.model`, problems),
      enabled,
      env,
    };
  }

  const projects: ProjectConfig[] = [];
  if (raw.projects === undefined) {
    problems.push('projects must be an array (use [] for no registered Projects)');
  } else if (!Array.isArray(raw.projects)) {
    problems.push('projects must be an array');
  } else {
    const seen = new Set<string>();
    raw.projects.forEach((entry, index) => {
      if (!isRecord(entry)) {
        problems.push(`projects[${index}] must be an object`);
        return;
      }
      const name = requireString(entry.name, `projects[${index}].name`, problems, '');
      const cwd = requireString(entry.cwd, `projects[${index}].cwd`, problems, '');
      if (name && seen.has(name)) problems.push(`projects[${index}].name "${name}" is used twice`);
      if (name) seen.add(name);
      if (entry.ask !== undefined) ignored.push(ASK_IGNORED(`projects[${index}].ask`));
      projects.push({
        name,
        cwd: cwd ? resolveFrom(baseDir, cwd, env) : '',
        model: optionalString(entry.model, `projects[${index}].model`, problems),
        description: optionalString(entry.description, `projects[${index}].description`, problems),
        agent: optionalString(entry.agent, `projects[${index}].agent`, problems),
        repository: optionalString(entry.repository, `projects[${index}].repository`, problems),
      });
    });
  }

  let shells: boolean = CONFIG_DEFAULTS.shells;
  if (raw.shells !== undefined) {
    if (typeof raw.shells === 'boolean') shells = raw.shells;
    else problems.push('shells must be true or false');
  }

  let commands: boolean = CONFIG_DEFAULTS.commands;
  if (raw.commands !== undefined) {
    if (typeof raw.commands === 'boolean') commands = raw.commands;
    else problems.push('commands must be true or false');
  }

  let hub: Record<string, unknown> | null = null;
  if (raw.hub !== undefined && raw.hub !== null) {
    if (!isRecord(raw.hub)) problems.push('hub must be an object when present');
    else hub = { ...raw.hub };
  }

  let connector: UpstreamConfig | null = null;
  if (raw.connector === undefined || raw.connector === null) {
    // A Node may answer to a Hub alone. With neither, an Approval would park where
    // nobody can ever see it.
    if (hub === null) problems.push('connector must be an object with at least a "kind" (or configure a hub)');
  } else if (!isRecord(raw.connector)) {
    problems.push('connector must be an object with at least a "kind"');
  } else {
    const kind = requireString(raw.connector.kind, 'connector.kind', problems, '');
    // Everything else in here belongs to the Connector and is passed through
    // untouched. Validating it would mean knowing what it means.
    connector = { ...(raw.connector as Record<string, unknown>), kind };
  }

  if (problems.length > 0) {
    throw new ConfigError(configPath ? `Invalid config in ${configPath}` : 'Invalid config', problems);
  }

  return {
    configPath,
    home,
    socketPath,
    databasePath,
    auditLogPath,
    maxWarmSessions,
    idleTimeoutMs,
    reminderScheduleMs,
    approvalHardCapMs,
    logLevel,
    language,
    agent,
    projects,
    connector,
    hub,
    shells,
    commands,
    ignored,
  };
}

/**
 * Boss Agent used to add its own ask rules to every Claude Session. Which requests stop for
 * a human is the agent's to decide — its Mode and its own settings — so they are gone
 * rather than moved (ADR-0011).
 */
const ASK_IGNORED = (field: string): string =>
  `${field} is ignored: Boss Agent no longer adds permission rules. Put them in the agent's own settings (for Claude Code, permissions.ask in .claude/settings.json).`;

/**
 * The agent kinds a config may name. Only the names: what each one *is* belongs to the
 * composer, which builds the adapters (ADR-0001's rule, applied downstream).
 */
export const KNOWN_AGENT_KINDS = ['claude', 'codex'] as const;

/** `agent.kind`'s choice: `auto` and the names below it. */
export const AGENT_DEFAULT_CHOICES = ['auto', 'claude', 'codex'] as const;

/** Which agent a Project's tasks run on: its own, else the Leader's default, `auto` resolved. */
export function agentKindFor(config: DaemonConfig, project: ProjectConfig | undefined): string {
  const kind = project?.agent ?? config.agent.kind;
  if (kind !== 'auto') return kind;
  return config.agent.resolveAuto?.() ?? CONFIG_DEFAULTS.agentKind;
}

/**
 * The executable the config names for an agent: its own section's, else `agent.bin` where
 * it is the default. Null when it names none, and the Leader then finds the agent itself.
 * An agent's bare name names none: `claude` left in `agent.bin` is not Codex's command.
 */
export function agentCommandFor(config: DaemonConfig, kind: string): string | null {
  const bin = config.agent.perKind[kind]?.bin || (kind === config.agent.kind ? config.agent.bin : null);
  return bin && !(KNOWN_AGENT_KINDS as readonly string[]).includes(bin) ? bin : null;
}

/** The executable for an agent kind: the one the config names, else its name. */
export function agentBinFor(config: DaemonConfig, kind: string): string {
  return agentCommandFor(config, kind) ?? kind;
}

/** The default model for an agent kind, the same way round as agentCommandFor. */
export function agentModelFor(config: DaemonConfig, kind: string): string | null {
  return config.agent.perKind[kind]?.model ?? (kind === config.agent.kind ? config.agent.model : null);
}

export function findProject(config: DaemonConfig, name: string): ProjectConfig | undefined {
  return config.projects.find((project) => project.name === name);
}

/**
 * Which Project a working directory belongs to. Used when adopting a
 * Terminal-origin Session, whose Project we learn only from its cwd.
 *
 * Longest match wins, so a Project nested inside another resolves to the inner
 * one.
 */
export function findProjectByCwd(config: DaemonConfig, cwd: string): ProjectConfig | undefined {
  let best: ProjectConfig | undefined;
  for (const project of config.projects) {
    if (cwd === project.cwd || cwd.startsWith(`${project.cwd}/`)) {
      if (!best || project.cwd.length > best.cwd.length) best = project;
    }
  }
  return best;
}

/* ── validators ────────────────────────────────────────────────────────── */

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isPositiveInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0;
}

function isLogLevel(value: unknown): value is LogLevel {
  return value === 'debug' || value === 'info' || value === 'warn' || value === 'error';
}

function requireString(value: unknown, field: string, problems: string[], fallback: string): string {
  if (typeof value === 'string' && value.trim() !== '') return value;
  problems.push(`${field} must be a non-empty string`);
  return fallback;
}

function isLanguageTag(value: string): boolean {
  try {
    new Intl.Locale(value);
    return true;
  } catch {
    return false;
  }
}

function optionalString(value: unknown, field: string, problems: string[]): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value === 'string') return value;
  problems.push(`${field} must be a string when present`);
  return null;
}

function positiveInt(value: unknown, field: string, problems: string[], fallback: number): number {
  if (value === undefined) return fallback;
  if (isPositiveInt(value)) return value;
  problems.push(`${field} must be a positive integer`);
  return fallback;
}
