import { existsSync } from 'node:fs';
import { createConnection } from 'node:net';
import { EventLog, loadConfig, runtimeSocketPath, type ApprovalRow, type HookAuditRow, type SessionRow } from '@boss/daemon';
import { projectDisplayName } from '@boss/protocol';

export interface StatusReport {
  socketPath: string;
  databasePath: string;
  daemonRunning: boolean;
  runtimeRunning?: boolean;
  runtimePinned?: boolean;
  /** The pinned release the Runtime recorded as it last started. */
  runtimeRelease?: string;
  runtimeFeatures?: string[];
  sessions: SessionRow[];
  pendingApprovals: ApprovalRow[];
  recentApprovals: ApprovalRow[];
  recentAudit: HookAuditRow[];
}

/**
 * Reads the Daemon's own record rather than asking the Daemon.
 *
 * `boss status` has to work when the Daemon is *not* running — that is half of
 * when you would type it — so it goes to the EventLog directly and probes the
 * socket separately for liveness.
 */
export async function collectStatus(configPath?: string): Promise<StatusReport> {
  const config = loadConfig(configPath);
  const daemonRunning = await isListening(config.socketPath);
  const saved = existsSync(config.databasePath);
  const log = new EventLog(saved ? config.databasePath : ':memory:', { readonly: saved });
  try {
    return {
      socketPath: config.socketPath,
      databasePath: config.databasePath,
      daemonRunning,
      runtimeRunning: await isListening(runtimeSocketPath(config.socketPath)),
      runtimePinned: log.execution.get('runtime_pinned') === 'true',
      ...(log.execution.get('runtime_release') ? { runtimeRelease: log.execution.get('runtime_release')! } : {}),
      ...(log.execution.get('runtime_features') && log.execution.get('runtime_features_build') === log.execution.get('runtime_build')
        ? { runtimeFeatures: JSON.parse(log.execution.get('runtime_features')!) as string[] } : {}),
      sessions: log.listSessions().filter((session) => session.archived_at == null && session.listed !== 0),
      pendingApprovals: log.listPendingApprovals(),
      recentApprovals: log.recentApprovals(10),
      recentAudit: log.recentHookAudit(10),
    };
  } finally {
    log.close();
  }
}

export function formatStatus(report: StatusReport): string {
  const lines: string[] = [];
  lines.push(report.daemonRunning ? `daemon: running (${report.socketPath})` : `daemon: not running (${report.socketPath})`);
  lines.push(`database: ${report.databasePath}`);
  lines.push('');

  lines.push(`sessions (${report.sessions.length})`);
  if (report.sessions.length === 0) lines.push('  none');
  for (const session of report.sessions) {
    lines.push(
      `  ${session.id}  ${pad(session.state, 8)} ${pad(session.origin, 8)} ${projectDisplayName(session.project, session.cwd)}  ${session.cwd}` +
        (session.agent_session_id ? `\n      agent session ${session.agent_session_id}` : ''),
    );
  }

  lines.push('');
  lines.push(`approvals pending (${report.pendingApprovals.length})`);
  if (report.pendingApprovals.length === 0) lines.push('  none');
  for (const approval of report.pendingApprovals) {
    const age = Math.round((Date.now() - approval.requested_at) / 1000);
    lines.push(`  ${approval.id}  ${pad(approval.tool_name, 12)} ${approval.session_id}  ${age}s old`);
  }

  if (report.recentApprovals.length > 0) {
    lines.push('');
    lines.push('recent approvals');
    for (const approval of report.recentApprovals) {
      // The reason matters most for the outcome nobody chose: "abandoned" on its own
      // cannot tell the agent's own deadline from a Session that died (ADR-0004).
      const outcome = `${approval.outcome ?? 'pending'}${approval.outcome_reason ? ` (${approval.outcome_reason})` : ''}`;
      lines.push(`  ${approval.id}  ${pad(approval.tool_name, 12)} ${pad(outcome, 28)} ${approval.decided_by ?? ''}`);
    }
  }

  if (report.recentAudit.length > 0) {
    // The hook's own record, because nothing about a dying hook reaches the
    // agent's transcript (ARCHITECTURE §4.6).
    lines.push('');
    lines.push('recent hook audit');
    for (const entry of report.recentAudit) {
      lines.push(
        `  ${new Date(entry.at).toISOString()}  ${pad(entry.phase, 24)} ${entry.approval_id ?? '-'}  ${entry.detail ?? ''}`,
      );
    }
  }

  return lines.join('\n');
}

export function isListening(socketPath: string, timeoutMs = 1_000): Promise<boolean> {
  if (!existsSync(socketPath)) return Promise.resolve(false);
  return new Promise((resolve) => {
    const probe = createConnection(socketPath);
    const settle = (result: boolean) => {
      probe.destroy();
      resolve(result);
    };
    probe.once('connect', () => settle(true));
    probe.once('error', () => settle(false));
    probe.setTimeout(timeoutMs, () => settle(false));
  });
}

function pad(value: string, width: number): string {
  return value.length >= width ? value : value.padEnd(width);
}
