import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { english } from '@boss/i18n';
import type { ApprovalSummary, NodeReport, SessionSummary } from '@boss/protocol';
import { statusLines, type StatusInput, type StatusMarkup } from './status-report.js';

const NOW = 1_790_000_000_000;

function session(id: string, overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    session_id: id,
    project: 'app',
    origin: 'daemon',
    cwd: '/srv/app',
    state: 'settled',
    residency: 'cold',
    agent_session_id: null,
    created_at: NOW - 60_000,
    last_activity_at: NOW,
    parked_on: [],
    ...overrides,
  };
}

const approval: ApprovalSummary = {
  approval_id: 'ab12cd34',
  session_id: 's_app000000',
  project: 'app',
  kind: 'clarification',
  tool_name: 'AskUserQuestion',
  tool_input: {},
  suggestions: [],
  questions: [],
  requested_at: NOW,
  expires_at: null,
  reminders_sent: 0,
};

const report: NodeReport = {
  sampled_at: NOW,
  host: { hostname: 'edge', platform: 'linux', release: '6.12', arch: 'x64', uptime_s: 3 * 86_400 + 4 * 3_600 },
  daemon: { version: '0.1.0', started_at: NOW, runtime: '20.19.2' },
  agents: [
    { kind: 'claude', bin: 'claude', available: true, version: '2.1.283 (Claude Code)', error: null, checked_at: NOW },
    { kind: 'codex', bin: 'codex', available: false, version: null, error: 'not_installed', checked_at: NOW },
  ],
  resources: { load: [0.123, 0.2, 0.3], cpus: 2, memory: { total: 2 * 1024 ** 3, available: 548 * 1024 ** 2 }, disk: { path: '/root', total: 51 * 1024 ** 3, free: 19 * 1024 ** 3 } },
};

/** No markup at all, to read what the lines say. */
const plain: StatusMarkup = { escape: (value) => value, bold: (value) => value, code: (value) => value };
const text = (lines: string[]) => lines.join('\n');

describe('statusLines', () => {
  it('says the Node, its room and its agents, then its Sessions grouped by what they are doing', () => {
    const input: StatusInput = {
      node: 'edge',
      report,
      now: NOW,
      approvals: [approval],
      sessions: [
        session('s_web000000', { project: 'web', cwd: '/srv/web', state: 'working', residency: 'warm' }),
        session('s_app000000', { state: 'working', parked_on: ['ab12cd34'] }),
        session('s_api000000', { project: 'api', cwd: '/srv/api', last_turn: { at: NOW, outcome: 'failed', text: null, duration_ms: null, cost_usd: null } }),
        session('s_tdead00000', { project: '(scratch)', cwd: '/work/scratch', origin: 'terminal', state: 'exited', exit: { reason: 'vanished', detail: 'pid 7', at: NOW - 120_000 } }),
      ],
    };
    assert.equal(
      text(statusLines(input, plain, english)),
      [
        'edge — 3 working',
        '🖥 edge · linux x64 · up 3d4h',
        '📊 load 0.12 on 2 CPUs · memory 548 MB free of 2.0 GB · disk 19 GB free of 51 GB',
        '🤖 claude 2.1.283 (Claude Code) · codex unavailable (not installed)',
        '',
        '⏸️ awaiting your call (1)',
        '• app · Unnamed-app000 · has a question',
        '   awaiting your call: ab12cd34',
        '',
        '⚙️ working (1)',
        '• web · Unnamed-web000',
        '',
        '✅ standing by (1)',
        '• api · Unnamed-api000 · failed',
        '',
        '🪦 off duty in the last day (1)',
        '• scratch · Unnamed-tdead0 · lost contact · 2m00s ago · terminal',
        '',
        '1 Approval(s) pending — /pending',
      ].join('\n'),
    );
    // What a platform marks up: the label bold, the Approval's id as code, and the
    // rest escaped.
    const marked = statusLines(input, { escape: (value) => value.replace(/·/g, '\\·'), bold: (value) => `*${value}*`, code: (value) => `\`${value}\`` }, english);
    assert.ok(marked.includes('• *app · Unnamed-app000* \\· has a question'));
    assert.ok(marked.includes('   awaiting your call: `ab12cd34`'));
  });

  it('omits completed work from phone status while keeping any real pending request visible', () => {
    const output = text(statusLines({
      node: 'edge', report: null, now: NOW, approvals: [approval],
      sessions: [
        session('s_done', { title: 'Completed work', archived_at: NOW }),
        session('s_app000000', { title: 'Needs an answer', archived_at: NOW }),
      ],
    }, plain, english));
    assert.doesNotMatch(output, /Completed work/);
    assert.match(output, /Needs an answer/);
    assert.match(output, /has a question/);
    assert.match(output, /1 working/);
  });

  it('shows every machine’s report and marks an offline Session as stale', () => {
    const output = text(statusLines({
      node: 'Hub', report: null, now: NOW, approvals: [],
      sessions: [{ ...session('s_app000000~away', { project: 'away/app', state: 'working' }), stale: true }],
      nodes: [{ name: 'ready', online: true, report }, { name: 'away', online: false, report: null }],
    }, plain, english));
    assert.match(output, /ready · online/);
    assert.match(output, /away · offline — last known state/);
    assert.match(output, /load 0.12/);
    assert.match(output, /app · Unnamed-app000 · Leader offline/);
  });
});
