import { english, raw, type BossTranslator } from '@boss/i18n';
import {
  describeSession,
  isSideChat,
  type ApprovalSummary,
  type InventoryResultEvent,
  type NodeReport,
  type SessionState,
  type SessionSummary,
} from '@boss/protocol';
import { formatBytes, formatUptime } from './format.js';
import { displaySessionLabel } from './session-label.js';

/**
 * What `/status` says, the same on every platform: this Node, what it has room for, and
 * its Sessions grouped by what they are doing.
 *
 * How it is marked up — HTML, lark_md, DingTalk markdown — is each Connector's to decide
 * (ADR-0001), and each passes its own `StatusMarkup`; what the lines say, and in which
 * order, is decided here once.
 */
export interface StatusMarkup {
  escape: (text: string) => string;
  /** Bold and code each escape what they wrap themselves. */
  bold: (text: string) => string;
  code: (text: string) => string;
}

export interface StatusInput {
  /** The Node's name as the Connector knows it. */
  node: string;
  sessions: readonly (SessionSummary & { stale?: boolean })[];
  approvals: readonly ApprovalSummary[];
  /** This Node's report, when the Daemon answered in time. */
  report: NodeReport | null;
  /** A fleet's reports, instead of a report for one host. */
  nodes?: InventoryResultEvent['nodes'];
  now?: number;
}

/**
 * How long `/status` waits for this Node's report once its Sessions are in: the Sessions
 * are what the Operator came for, and an older Daemon does not answer at all.
 */
export const STATUS_REPORT_WAIT_MS = 1_500;

/** The order a reader wants: what waits on them, what is moving, what has stopped. */
const GROUPS: readonly SessionState[] = ['parked', 'working', 'settled', 'exited'];

const STATE_ICON: Record<SessionState, string> = {
  working: '⚙️',
  settled: '✅',
  parked: '⏸️',
  exited: '🪦',
};

/** `/status` as lines of markup; an empty one separates groups. */
export function statusLines(input: StatusInput, markup: StatusMarkup, i18n: BossTranslator = english): string[] {
  const { t } = i18n;
  const { escape, bold, code } = markup;
  const h = i18n.markup(escape);
  const now = input.now ?? Date.now();
  // A side chat is listed with its task on the Hub page, never as a task of its own (ADR-0027).
  const described = input.sessions.filter((session) => !isSideChat(session) && (
    session.archived_at == null || session.state === 'working' || session.state === 'parked' || session.parked_on.length > 0 ||
    input.approvals.some((approval) => approval.session_id === session.session_id)),
  ).map((session) => ({
    session,
    status: describeSession(session, { online: !session.stale, approvals: input.approvals }),
  }));
  const live = described.filter(({ status }) => status.state !== 'exited');

  const lines = [bold(t('bot.statusHeader', { node: input.node, count: live.length }))];
  if (input.nodes) {
    for (const node of input.nodes) {
      lines.push('', `${bold(node.name)} · ${escape(t(node.online ? 'bot.nodeOnline' : 'bot.nodeOffline'))}`);
      if (node.report) lines.push(...reportLines(node.report, markup, i18n));
    }
  } else if (input.report) lines.push(...reportLines(input.report, markup, i18n));
  if (live.length === 0) lines.push(h('bot.nothingRunning'));

  for (const state of GROUPS) {
    const members = described
      .filter(({ status }) => status.state === state)
      .sort((a, b) => b.session.last_activity_at - a.session.last_activity_at);
    if (members.length === 0) continue;
    const name = t(`common.state.${state}`);
    const heading = state === 'exited' ? t('bot.statusGroupToday', { state: name, count: members.length }) : t('bot.statusGroup', { state: name, count: members.length });
    lines.push('', `${STATE_ICON[state]} ${bold(heading)}`);
    for (const { session, status } of members) {
      const notes = [
        ...(session.unread_result ? [t('common.unreadResult')] : []),
        ...(session.plan_confirmation ? [t(session.plan_confirmation.state === 'editing' ? 'plan.editing' : 'plan.ready')] : []),
        ...(status.stale ? [t('common.stale')] : []),
        ...status.waiting_on.map((kind) => t(`common.waitingOn.${kind}`)),
        ...(status.recovery ? [t(`recovery.${status.recovery.status}`)] : []),
        ...(status.detail ? [t(`common.detail.${status.detail}`)] : []),
        ...(state === 'exited' && session.exit ? [t('bot.endedAgo', { ago: formatUptime((now - session.exit.at) / 1_000, i18n) })] : []),
        ...(session.origin === 'terminal' ? [t('bot.terminal')] : []),
      ];
      lines.push(`• ${bold(displaySessionLabel(session.session_id, session.project, session.title, i18n, session.cwd))}${escape(notes.map((note) => ` · ${note}`).join(''))}`);
      if (session.parked_on.length > 0 && !session.plan_confirmation) lines.push(`   ${h('bot.waitingOn', { ids: raw(session.parked_on.map(code).join(', ')) })}`);
    }
  }
  if (input.approvals.length > 0) lines.push('', h('bot.approvalsPending', { count: input.approvals.length }));
  return lines;
}

/** The machine, what it has room for, and the agents it can run. */
function reportLines(report: NodeReport, { escape, code }: StatusMarkup, i18n: BossTranslator): string[] {
  const { t } = i18n;
  const { host, resources } = report;
  const lines = [
    escape(`🖥 ${t('common.node.host', { hostname: host.hostname, system: `${host.platform} ${host.arch}`, uptime: formatUptime(host.uptime_s, i18n) })}`),
  ];
  const room = [
    ...(resources.load ? [t('common.node.load', { load: resources.load[0].toFixed(2), cpus: resources.cpus })] : []),
    ...(resources.memory ? [t('common.node.memory', { free: formatBytes(resources.memory.available), total: formatBytes(resources.memory.total) })] : []),
    ...(resources.disk ? [t('common.node.disk', { free: formatBytes(resources.disk.free), total: formatBytes(resources.disk.total) })] : []),
  ];
  if (room.length > 0) lines.push(escape(`📊 ${room.join(' · ')}`));
  if (report.agents.length > 0) {
    const agents = report.agents.map((agent) =>
      agent.available
        ? `${escape(agent.kind)} ${code(agent.version ?? '?')}`
        : escape(t('common.node.agentMissing', { kind: agent.kind, reason: agentError(agent.error, i18n) })),
    );
    lines.push(`🤖 ${agents.join(' · ')}`);
  }
  return lines;
}

function agentError(error: string | null, i18n: BossTranslator): string {
  if (error && i18n.has(`common.agentError.${error}`)) return i18n.t(`common.agentError.${error}` as 'common.agentError.not_installed');
  return error ?? '?';
}
