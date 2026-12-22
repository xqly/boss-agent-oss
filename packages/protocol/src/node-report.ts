/**
 * What a Node says about itself: the machine, its Daemon, the agents it can run, and
 * how much room it has left. Read when asked (`node.query`), never pushed, so a Node
 * nobody is looking at costs nothing.
 *
 * Every figure is the Node's own reading at `sampled_at`, on the Node's clock. A field
 * the platform cannot give is null rather than a guess.
 */
/**
 * Why an intern keeps its Desk on the old release while a newer one is staged:
 * it waits on the Boss, runs a Turn, has a Turn queued or recovering, has background
 * work its agent has not confirmed, or has background work a live switch cannot carry.
 */
export type UpdateHoldReason = 'waiting' | 'working' | 'queued' | 'unconfirmed' | 'background';
export const UPDATE_HOLD_REASONS: readonly UpdateHoldReason[] = ['waiting', 'working', 'queued', 'unconfirmed', 'background'];
/** The most interns a report names as holding an update. */
export const UPDATE_HOLDERS_MAX = 20;
export interface UpdateHolder { session_id: string; reason: UpdateHoldReason }

export interface NodeReport {
  execution?: {
    build: import('./deployment.js').BuildInfo; source: string; pinned: boolean; update_pending?: boolean;
    /** While an update is pending, the interns that hold it, first those waiting on the Boss. */
    update_holders?: UpdateHolder[];
  };
  sampled_at: number;
  host: NodeHost;
  daemon: NodeDaemon;
  agents: AgentReport[];
  resources: NodeResources;
  /** Non-loopback interface addresses, when the Node can read them. */
  network?: NodeAddress[];
}

export interface NodeHost {
  hostname: string;
  /** `linux`, `darwin`… as Node.js names it. */
  platform: string;
  /** The kernel release, e.g. `6.12.107+deb13-amd64`. */
  release: string;
  arch: string;
  /** Seconds since the machine booted. */
  uptime_s: number;
  /** The operating system's display name; the release above is its kernel. */
  os_name?: string | null;
}

export interface NodeDaemon {
  /** The Boss Agent version the Daemon runs. */
  version: string;
  started_at: number;
  /** The Node.js version it runs on. */
  runtime: string;
  pid?: number;
  memory?: { rss: number; heap_used: number; heap_total: number };
}

export interface NodeAddress {
  name: string;
  address: string;
  family: string;
}

/** One agent the Node can start tasks on, as its own `--version` answered. */
export interface AgentReport {
  kind: string;
  /** The executable the Daemon would run. */
  bin: string;
  available: boolean;
  /** The agent's own words, e.g. `2.1.283 (Claude Code)`; null when it did not answer. */
  version: string | null;
  /**
   * Why it is not available, when it is not: `not_installed`, `timed_out`, or the
   * agent's own words.
   */
  error: string | null;
  checked_at: number;
  /** Where it came from (ADR-0050); absent from a Leader older than that. */
  source?: import('./agents.js').AgentSource | null;
  /** Offered for new tasks. */
  enabled?: boolean;
  /** Older than Boss Agent runs. */
  below_minimum?: boolean;
  /** Its maker's newest release, when known. */
  latest?: string | null;
  /** The stage of an install, update or removal under way. */
  job?: import('./agents.js').AgentJobStage | null;
  /** The Leader can update it in place. */
  updatable?: boolean;
}

export interface NodeResources {
  /** One-, five- and fifteen-minute load averages; null where the platform has none. */
  load: [number, number, number] | null;
  cpus: number;
  memory: { total: number; available: number } | null;
  /** The filesystem the Daemon's home directory is on, in bytes. */
  disk: { path: string; total: number; free: number } | null;
  cpu?: {
    model: string | null;
    speed_mhz: number | null;
    /** Busy fraction from 0 to 1 over sample_ms, null before a second reading. */
    usage: number | null;
    sample_ms: number | null;
  };
  /** Swap space, in bytes; null where unavailable. */
  swap?: { total: number; free: number } | null;
}
