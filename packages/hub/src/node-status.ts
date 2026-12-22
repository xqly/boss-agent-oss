import { AGENT_JOB_STAGES, countStatuses, projectDisplayName, validBuild, UPDATE_HOLD_REASONS, UPDATE_HOLDERS_MAX, type AgentJobStage, type AgentReport, type AgentSource, type NodeReport, type ProjectSummary, type StatusCounts, type UpdateHolder } from '@boss/protocol';
import type { HubSession } from './state.js';
import { isRecord } from './wire.js';
import { isIP } from 'node:net';

/**
 * What the Hub keeps of what a Node says about itself, and how it shows Projects across
 * Nodes (ADR-0014).
 *
 * A Node is authenticated but not trusted to be bug-free, and whatever it reports is
 * stored and shown to the Operator. So only the fields the Hub knows are kept, each
 * checked for its type: a report never carries more than this file names.
 */

/** The interns a Desk names as holding its update: known reasons and short ids only. */
function holders(value: unknown[]): UpdateHolder[] {
  return value.slice(0, UPDATE_HOLDERS_MAX).flatMap((entry): UpdateHolder[] =>
    isRecord(entry) && typeof entry.session_id === 'string' && entry.session_id.length > 0 && entry.session_id.length <= 100
      && UPDATE_HOLD_REASONS.includes(entry.reason as UpdateHolder['reason'])
      ? [{ session_id: entry.session_id, reason: entry.reason as UpdateHolder['reason'] }] : []);
}

export function sanitiseReport(value: unknown): NodeReport | null {
  if (!isRecord(value) || !isRecord(value.host) || !isRecord(value.daemon) || !isRecord(value.resources)) return null;
  const { host, daemon, resources, execution } = value;
  return {
    ...(isRecord(execution) && validBuild(execution.build) && typeof execution.source === 'string' && execution.source.length > 0 && execution.source.length <= 100 && typeof execution.pinned === 'boolean'
      ? { execution: { build: { commit: execution.build.commit, dirty: execution.build.dirty }, source: execution.source, pinned: execution.pinned,
          ...(typeof execution.update_pending === 'boolean' ? { update_pending: execution.update_pending } : {}),
          ...(execution.update_pending === true && Array.isArray(execution.update_holders) ? { update_holders: holders(execution.update_holders) } : {}) } } : {}),
    sampled_at: num(value.sampled_at) ?? 0,
    host: {
      hostname: str(host.hostname) ?? '',
      platform: str(host.platform) ?? '',
      release: str(host.release) ?? '',
      arch: str(host.arch) ?? '',
      uptime_s: num(host.uptime_s) ?? 0,
      ...('os_name' in host ? { os_name: str(host.os_name)?.slice(0, 512) ?? null } : {}),
    },
    daemon: {
      version: str(daemon.version) ?? '', started_at: num(daemon.started_at) ?? 0, runtime: str(daemon.runtime) ?? '',
      ...(nonnegative(daemon.pid) !== null ? { pid: nonnegative(daemon.pid)! } : {}),
      ...(isRecord(daemon.memory) && nonnegative(daemon.memory.rss) !== null && nonnegative(daemon.memory.heap_used) !== null && nonnegative(daemon.memory.heap_total) !== null
        ? { memory: { rss: nonnegative(daemon.memory.rss)!, heap_used: nonnegative(daemon.memory.heap_used)!, heap_total: nonnegative(daemon.memory.heap_total)! } } : {}),
    },
    agents: (Array.isArray(value.agents) ? value.agents : []).slice(0, 16).flatMap((agent): AgentReport[] =>
      isRecord(agent) && str(agent.kind)
        ? [
            {
              kind: str(agent.kind)!,
              bin: str(agent.bin) ?? '',
              available: agent.available === true,
              version: str(agent.version),
              error: str(agent.error),
              checked_at: num(agent.checked_at) ?? 0,
              // From a Leader that keeps its agents from HQ (ADR-0050); absent from an older one.
              ...(['command', 'own', 'boss'].includes(agent.source as string) ? { source: agent.source as AgentSource } : agent.source === null ? { source: null } : {}),
              ...(typeof agent.enabled === 'boolean' ? { enabled: agent.enabled } : {}),
              ...(typeof agent.below_minimum === 'boolean' ? { below_minimum: agent.below_minimum } : {}),
              ...(agent.latest === null || (typeof agent.latest === 'string' && /^\d+\.\d+\.\d+$/.test(agent.latest)) ? { latest: agent.latest as string | null } : {}),
              ...(agent.job === null || AGENT_JOB_STAGES.includes(agent.job as AgentJobStage) ? { job: agent.job as AgentJobStage | null } : {}),
              ...(typeof agent.updatable === 'boolean' ? { updatable: agent.updatable } : {}),
            },
          ]
        : [],
    ),
    resources: {
      load: loadOf(resources.load),
      cpus: num(resources.cpus) ?? 0,
      memory: isRecord(resources.memory) && num(resources.memory.total) !== null && num(resources.memory.available) !== null
        ? { total: num(resources.memory.total)!, available: num(resources.memory.available)! }
        : null,
      disk: isRecord(resources.disk) && num(resources.disk.total) !== null && num(resources.disk.free) !== null
        ? { path: str(resources.disk.path) ?? '', total: num(resources.disk.total)!, free: num(resources.disk.free)! }
        : null,
      ...(isRecord(resources.cpu) ? {
        cpu: {
          model: str(resources.cpu.model)?.slice(0, 512) ?? null,
          speed_mhz: nonnegative(resources.cpu.speed_mhz),
          usage: nonnegative(resources.cpu.usage) !== null && (resources.cpu.usage as number) <= 1 ? resources.cpu.usage as number : null,
          sample_ms: nonnegative(resources.cpu.sample_ms),
        },
      } : {}),
      ...('swap' in resources ? {
        swap: isRecord(resources.swap) && nonnegative(resources.swap.total) !== null && nonnegative(resources.swap.free) !== null
          ? { total: nonnegative(resources.swap.total)!, free: nonnegative(resources.swap.free)! } : null,
      } : {}),
    },
    ...(Array.isArray(value.network) ? {
      network: value.network.slice(0, 32).flatMap((entry) => isRecord(entry) && typeof entry.address === 'string' && isIP(entry.address) > 0
        ? [{ name: str(entry.name)?.slice(0, 128) ?? '', address: entry.address, family: isIP(entry.address) === 4 ? 'IPv4' : 'IPv6' }] : []),
    } : {}),
  };
}

export function sanitiseProjects(value: unknown): ProjectSummary[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((project): ProjectSummary[] => {
    if (!isRecord(project) || !str(project.name)) return [];
    return [
      {
        name: str(project.name)!,
        cwd: str(project.cwd) ?? '',
        description: str(project.description),
        ...(str(project.agent) ? { agent: str(project.agent)! } : {}),
        repository: str(project.repository),
        branch: str(project.branch),
      },
    ];
  });
}

/** One Node's Projects, as it last said them. */
export interface NodeProjects {
  node: string;
  online: boolean;
  projects: ProjectSummary[];
  /** When the Node said them; null if it never has. */
  reported_at: number | null;
  project_remove?: boolean;
}

/** A Project as one member of a group: the Node it is on, and whether that is connected. */
export interface ProjectMember extends ProjectSummary {
  node: string;
  online: boolean;
  /** The Node is offline, so this is what it last said. */
  stale: boolean;
  reported_at: number | null;
  project_remove: boolean;
}

/**
 * Everything of one Repository across a User's Nodes: each Node's Project in it and the
 * Sessions working in it. A Project with no Repository is a group of its own, with
 * `repository` null.
 */
export interface ProjectGroup {
  repository: string | null;
  name: string;
  projects: ProjectMember[];
  /** Every Node with a Project or a Session in it, by name. */
  nodes: string[];
  sessions: StatusCounts;
  last_activity_at: number | null;
}

/** A Node's Sessions that are in no Project and no Repository: a terminal opened anywhere. */
export interface UnfiledSessions {
  node: string;
  sessions: StatusCounts;
}

export interface ProjectsOverview {
  groups: ProjectGroup[];
  unfiled: UnfiledSessions[];
}

export function groupProjects(nodes: readonly NodeProjects[], sessions: readonly HubSession[]): ProjectsOverview {
  const groups = new Map<string, { repository: string | null; members: ProjectMember[]; sessions: HubSession[] }>();
  const keyOfMember = new Map<string, string>();
  const group = (key: string, repository: string | null) => {
    let found = groups.get(key);
    if (!found) {
      found = { repository, members: [], sessions: [] };
      groups.set(key, found);
    }
    return found;
  };

  for (const entry of nodes) {
    for (const project of entry.projects) {
      const repository = project.repository ?? null;
      const key = repository ? `repo:${repository}` : `project:${entry.node}/${project.name}`;
      group(key, repository).members.push({
        ...project,
        repository,
        branch: project.branch ?? null,
        node: entry.node,
        online: entry.online,
        stale: !entry.online,
        reported_at: entry.reported_at,
        project_remove: entry.project_remove === true,
      });
      keyOfMember.set(`${entry.node}/${project.name}`, key);
    }
  }

  const unfiled = new Map<string, HubSession[]>();
  for (const session of sessions) {
    const repository = session.repository ?? null;
    const key = repository ? `repo:${repository}` : keyOfMember.get(`${session.node}/${session.project}`);
    if (key) group(key, repository).sessions.push(session);
    else unfiled.set(session.node, [...(unfiled.get(session.node) ?? []), session]);
  }

  const out: ProjectGroup[] = [...groups.values()].map(({ repository, members, sessions: inGroup }) => ({
    repository,
    name: nameOf(repository, members),
    projects: members.sort((a, b) => a.node.localeCompare(b.node)),
    nodes: [...new Set([...members.map((m) => m.node), ...inGroup.map((s) => s.node)])].sort(),
    sessions: countStatuses(inGroup),
    last_activity_at: inGroup.length > 0 ? Math.max(...inGroup.map((s) => s.last_activity_at)) : null,
  }));
  // What is waiting on the Operator first, then what moved last, then by name.
  out.sort(
    (a, b) =>
      (b.sessions.states.parked ?? 0) - (a.sessions.states.parked ?? 0) ||
      (b.last_activity_at ?? 0) - (a.last_activity_at ?? 0) ||
      a.name.localeCompare(b.name),
  );
  return {
    groups: out,
    unfiled: [...unfiled].map(([node, list]) => ({ node, sessions: countStatuses(list) })).sort((a, b) => a.node.localeCompare(b.node)),
  };
}

/**
 * A shared folder name when the checkouts agree, otherwise the Repository's last
 * component. Configured ids remain the grouping keys, never display names.
 */
function nameOf(repository: string | null, members: readonly ProjectMember[]): string {
  const names = [...new Set(members.map((member) => projectDisplayName(member.name, member.cwd)))];
  if (names.length === 1) return names[0]!;
  if (repository) return repository.split('/').pop() ?? repository;
  return names[0] ?? '';
}

function loadOf(value: unknown): [number, number, number] | null {
  if (!Array.isArray(value) || value.length !== 3) return null;
  const [one, five, fifteen] = value.map(num);
  return one != null && five != null && fifteen != null ? [one, five, fifteen] : null;
}

function str(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

function num(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function nonnegative(value: unknown): number | null {
  const number = num(value);
  return number !== null && number >= 0 ? number : null;
}
