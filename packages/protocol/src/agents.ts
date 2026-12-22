/**
 * A Leader's agents as its Boss keeps them from HQ (ADR-0050): which of the agents Boss
 * Agent runs the Leader has, from where, at which version, and what is being done to
 * them. Kinds are names only. How each is found, installed, updated and signed in to
 * belongs to the composer, below the Agent Adapter seam (ADR-0007).
 */

/** Where the executable a Leader would run came from. */
export type AgentSource =
  /** The path the Boss set as the agent's command. */
  | 'command'
  /** One the Boss installed themselves, found on a path. */
  | 'own'
  /** Boss Agent's own copy, installed from HQ or from the Leader's command line. */
  | 'boss';

export type AgentJobAction = 'install' | 'update' | 'remove';

export type AgentJobStage =
  | 'preparing'
  | 'downloading'
  | 'unpacking'
  | 'checking'
  | 'finishing'
  | 'succeeded'
  | 'failed'
  | 'cancelled';

export const AGENT_JOB_STAGES: readonly AgentJobStage[] = ['preparing', 'downloading', 'unpacking', 'checking', 'finishing', 'succeeded', 'failed', 'cancelled'];

/** What failed, as a catalog key the page translates, and its values. */
export interface AgentProblem {
  key: string;
  params: Record<string, string>;
}

/** One install, update or removal, running or the last one finished. */
export interface AgentJob {
  id: string;
  action: AgentJobAction;
  stage: AgentJobStage;
  /** Bytes downloaded so far and of how many; null when nothing is downloading or the size is unknown. */
  done_bytes: number | null;
  total_bytes: number | null;
  /** The version being installed; null before it is known. */
  version: string | null;
  error: AgentProblem | null;
  started_at: number;
  finished_at: number | null;
  /** An update HQ started itself, because its User keeps their agents updated. */
  automatic: boolean;
}

/** One agent on one Leader. */
export interface AgentState {
  kind: string;
  /** Null when the Leader has nothing to run. */
  source: AgentSource | null;
  /** The executable it would run; null when there is none. */
  path: string | null;
  /** `x.y.z` as the agent reported it; null when it did not answer. */
  version: string | null;
  /** It answered its version check. */
  available: boolean;
  /** Why it is not available: `not_installed`, `timed_out`, `damaged`, or the agent's own words. */
  error: string | null;
  /** Offered for new tasks on this Leader. */
  enabled: boolean;
  /** The oldest version Boss Agent runs. */
  minimum: string;
  below_minimum: boolean;
  /** The newest release its maker publishes, when the Leader could find out. */
  latest: string | null;
  /** Whether the Leader can update it in place. */
  updatable: boolean;
  /** When it cannot: where it is installed, and the command the Boss runs instead. */
  update_blocked: { directory: string; command: string } | null;
  /** Boss Agent's own copy is on the Leader, so it can be installed again or removed. */
  boss_copy: boolean;
  /** The path the Boss set as its command, if any. */
  command: string | null;
  /** The names of the variables set for it. Their values never leave the Leader. */
  env: string[];
  /** The size of the download that installs it, when known. */
  download_bytes: number | null;
  job: AgentJob | null;
}

/** Everything a Leader says about its agents. */
export interface AgentsState {
  /** What its default agent is set to: `auto`, or a kind. */
  default: string;
  /** The kind a new task gets when nothing else names one; null when none can run. */
  default_kind: string | null;
  agents: AgentState[];
  checked_at: number;
}

export const AGENT_DEFAULT_AUTO = 'auto';

/** One change a Boss makes to a Leader's agents. */
export type AgentsChange =
  | { action: 'install' | 'update' | 'reinstall' | 'remove' | 'cancel'; kind: string }
  | { action: 'default'; value: string }
  | { action: 'enabled'; kind: string; value: boolean }
  | { action: 'command'; kind: string; value: string | null }
  | { action: 'env'; kind: string; set: Record<string, string>; unset: string[] };

/** A variable name an agent's environment may set. */
export const AGENT_ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
export const AGENT_ENV_VALUE_MAX = 4096;
export const AGENT_ENV_MAX = 32;
export const AGENT_COMMAND_MAX = 4096;

/** The keys of the notices that say a task's agent cannot run, each with a remedy. */
export const AGENT_PROBLEM_NOTICES = ['notice.agentMissing', 'notice.agentOutdated', 'notice.agentSignedOut'] as const;
export type AgentProblemNotice = (typeof AGENT_PROBLEM_NOTICES)[number];

/** Whether a change is well formed; true says nothing about whether the Leader can make it. */
export function validAgentsChange(value: unknown, kinds: readonly string[]): value is AgentsChange {
  if (typeof value !== 'object' || value === null) return false;
  const change = value as Record<string, unknown>;
  const kind = typeof change.kind === 'string' && kinds.includes(change.kind);
  switch (change.action) {
    case 'install':
    case 'update':
    case 'reinstall':
    case 'remove':
    case 'cancel':
      return kind;
    case 'default':
      return typeof change.value === 'string' && (change.value === AGENT_DEFAULT_AUTO || kinds.includes(change.value));
    case 'enabled':
      return kind && typeof change.value === 'boolean';
    case 'command':
      return kind && (change.value === null || typeof change.value === 'string' && change.value.length <= AGENT_COMMAND_MAX && !/[\0\n\r]/.test(change.value));
    case 'env': {
      if (!kind || typeof change.set !== 'object' || change.set === null || Array.isArray(change.set) || !Array.isArray(change.unset)) return false;
      const set = Object.entries(change.set as Record<string, unknown>);
      if (set.length + change.unset.length > AGENT_ENV_MAX) return false;
      return set.every(([name, text]) => AGENT_ENV_NAME.test(name) && typeof text === 'string' && text.length <= AGENT_ENV_VALUE_MAX && !text.includes('\0'))
        && change.unset.every((name) => typeof name === 'string' && AGENT_ENV_NAME.test(name));
    }
    default:
      return false;
  }
}
