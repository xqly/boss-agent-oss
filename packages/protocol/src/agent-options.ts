/** Per-conversation overrides. Missing values preserve the agent's own defaults. */
export interface SessionOptions {
  model?: string | null;
  reasoning_effort?: string | null;
  /** How the agent approaches the work, independently of its permission mode. */
  work_mode?: string | null;
}

/** Explicit settings applied before a follow-up Turn, while the Session is idle. */
export interface PromptOptions extends SessionOptions {
  skill?: import('./skills.js').SkillSelection;
  mode?: string | null;
}

export interface AgentModelOption {
  id: string;
  label: string;
  reasoning_efforts: string[];
  default_reasoning_effort: string | null;
  /** False when an older agent named the model without reporting its effort support. */
  reasoning_efforts_known?: boolean;
  /** The native model ID behind an alias, when the agent reports it. */
  resolved_model?: string;
  /** Native support for automatic permission classification, when reported. */
  supports_auto_mode?: boolean;
}

/** Facts supplied by an agent, never a model catalog maintained by the Hub. */
export interface AgentOptions {
  models: AgentModelOption[];
  /** Agent-wide choices when no model-specific catalog is available. */
  reasoning_efforts: string[];
  work_modes: string[];
  default_model: string | null;
  /** Who names `default_model`: the Project's configuration, the Leader's, or the agent itself. Older Leaders omit it. */
  default_model_source?: 'project' | 'leader' | 'agent';
  default_reasoning_effort: string | null;
  /** The agent's own effective permission mode; absence is not a default guess. */
  default_permission_mode?: string | null;
  /** Some native metadata could not be read; callers should offer a retry. */
  incomplete?: boolean;
}

/** Reads configuration and capabilities without creating a Session or a model Turn. */
export type AgentOptionsReader = (agentKind: string, cwd: string) => Promise<AgentOptions>;
