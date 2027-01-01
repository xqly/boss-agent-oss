import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { event } from '@boss/protocol';
import { isNodeName, isWellFormedEvent, parseClientAuthFrame, parseHubFrame, parseNodeFrame } from './wire.js';

/**
 * A Node is authenticated but not trusted to be bug-free, and whatever it sends ends
 * up on the Operator's screen. Every frame is shape-checked once, here, so nothing
 * downstream reads a field that is not there.
 */

const requested = () =>
  event({
    type: 'approval.requested',
    session_id: 's_abc',
    approval_id: 'abcd2345',
    project: 'app',
    origin: 'daemon',
    kind: 'approval',
    tool_name: 'Bash',
    tool_input: { command: 'ls' },
    suggestions: [],
    questions: null,
    expires_at: null,
  });

describe('node names', () => {
  it('accepts short lower-case names that are safe in a path', () => {
    for (const name of ['edge', 'a', 'build-01', '0node', 'a'.repeat(32)]) assert.ok(isNodeName(name), name);
  });

  it('refuses anything that would need escaping, or is too long', () => {
    for (const name of ['', 'Edge', '-lead', 'a_b', 'a/b', 'a b', '../x', 'a'.repeat(33), 42, null]) {
      assert.equal(isNodeName(name), false, String(name));
    }
  });
});

describe('background snapshots', () => {
  it('accepts an independent resource event and rejects ambiguous or invalid counts', () => {
    const background = { tasks: 1, scheduled: 0, known: true, observed_at: 10 };
    const frame = event({ type: 'session.background', session_id: 's1', background });
    assert.equal(isWellFormedEvent(frame), true);
    assert.equal(isWellFormedEvent({ ...frame, background: { ...background, tasks: 0, report_pending: true } }), true);
    for (const invalid of [{ ...background, tasks: -1 }, { ...background, scheduled: 0.5 }, { ...background, known: 'yes' }, { ...background, observed_at: NaN }, { ...background, report_pending: 'yes' }, null]) {
      assert.equal(isWellFormedEvent({ ...frame, background: invalid }), false);
    }
  });
});

describe('Node frames', () => {
  it('reads legacy starting Sessions as working in live events, inventory and history', () => {
    const session = {
      session_id: 's1', project: 'app', origin: 'daemon', cwd: '/app', state: 'starting',
      residency: 'cold', created_at: 1, last_activity_at: 2, parked_on: [], archived_at: null,
    };
    const working = { ...session, state: 'working' };
    const base = { ts: 2, session_id: 's1', request_id: 'r1' };
    const cases = [
      [{ ...base, type: 'session.created', ...session, agent_session_id: null, observed: false }, { state: 'working' }],
      [{ ...base, type: 'inventory.result', sessions: [session], approvals: [] }, { sessions: [working] }],
      [{ ...base, type: 'sessions.result', sessions: [session] }, { sessions: [working] }],
      [{ ...base, type: 'history.result', session, entries: [], truncated: false }, { session: working }],
      [{ ...base, type: 'session.recovery', session }, { session: working }],
      [{ ...base, type: 'session.unarchived', session }, { session: working }],
    ];
    for (const [legacy, expected] of cases) {
      const frame = parseNodeFrame(JSON.stringify({ t: 'event', event: legacy }));
      assert.deepEqual(frame, { t: 'event', event: { ...legacy, ...expected } });
    }
  });

  it('parses hello, defaulting gap to false', () => {
    assert.deepEqual(parseNodeFrame(JSON.stringify({ t: 'hello', proto: 1, boss_version: '0.1.0' })), {
      t: 'hello',
      proto: 1,
      boss_version: '0.1.0',
      gap: false,
      features: [],
    });
    assert.equal(parseNodeFrame(JSON.stringify({ t: 'hello', proto: 1, boss_version: '0.1.0', gap: true }))?.t, 'hello');
    assert.equal(parseNodeFrame(JSON.stringify({ t: 'hello', proto: '1', boss_version: '0.1.0' })), null);
    assert.equal(parseNodeFrame(JSON.stringify({ t: 'hello', proto: 1 })), null);
  });

  it('keeps only the features a hello names as strings', () => {
    const hello = parseNodeFrame(JSON.stringify({ t: 'hello', proto: 1, boss_version: '0.2.0', features: ['node.query', 7, 'inventory.exited'] }));
    assert.deepEqual(hello?.t === 'hello' && hello.features, ['node.query', 'inventory.exited']);
  });

  it('parses a well-formed event and refuses a malformed one', () => {
    const good = requested();
    assert.deepEqual(parseNodeFrame(JSON.stringify({ t: 'event', event: good })), { t: 'event', event: good });
    const { tool_input: _dropped, ...noInput } = good as unknown as Record<string, unknown>;
    assert.equal(parseNodeFrame(JSON.stringify({ t: 'event', event: noInput })), null);
    assert.equal(parseNodeFrame(JSON.stringify({ t: 'event', event: { ...good, approval_id: 7 } })), null);
  });

  it('refuses junk, unknown frames and unknown event types', () => {
    assert.equal(parseNodeFrame('not json'), null);
    assert.equal(parseNodeFrame('[]'), null);
    assert.equal(parseNodeFrame(JSON.stringify({ t: 'command', command: {} })), null);
    assert.equal(parseNodeFrame(JSON.stringify({ t: 'event', event: { type: 'session.exploded', ts: 1 } })), null);
  });
});

describe('isWellFormedEvent', () => {
  it('accepts only plain repositories, numbers and known states in a pull request answer, since the page links them', () => {
    const answer = { type: 'pull_requests.result', ts: 1, request_id: 'r1', session_id: 's_abc', error: null,
      pull_requests: [{ repository: 'acme/boss-agent', number: 154, title: 'Side chats', state: 'merged' }, { repository: 'acme/app.js', number: 7 }] };
    assert.ok(isWellFormedEvent(answer));
    assert.ok(isWellFormedEvent({ ...answer, error: 'gh_missing' }));
    const bad = [
      { repository: 'javascript:alert(1)//x', number: 1 }, { repository: 'acme/boss-agent/pull', number: 1 }, { repository: 'acme/boss-agent', number: 0 },
      { repository: 'acme/boss-agent', number: 1.5 }, { repository: 'acme/boss-agent', number: 1, state: 'approved' }, { repository: 'acme/boss-agent', number: 1, title: 'x'.repeat(301) },
    ];
    for (const pull of bad) assert.equal(isWellFormedEvent({ ...answer, pull_requests: [pull] }), false, JSON.stringify(pull));
    assert.equal(isWellFormedEvent({ ...answer, error: 'rate_limited' }), false);
    assert.equal(isWellFormedEvent({ ...answer, pull_requests: Array.from({ length: 51 }, (_, index) => ({ repository: 'a/b', number: index + 1 })) }), false);
  });

  it('requires a project id and correlated request before accepting a removal reply', () => {
    const removed = { type: 'project.removed', ts: 1, request_id: 'r1', project: 'configured/项目 id' };
    assert.ok(isWellFormedEvent(removed));
    for (const bad of [{ request_id: null }, { project: null }, { project: '' }, { project: '  ' }, { project: 'x\0' }]) {
      assert.equal(isWellFormedEvent({ ...removed, ...bad }), false);
    }
  });

  it('requires a correlated path and a created flag before accepting a folder-creation reply', () => {
    const created = { type: 'directory.created', ts: 1, request_id: 'r1', path: '/work/新 project', created: true };
    assert.ok(isWellFormedEvent(created));
    assert.ok(isWellFormedEvent({ ...created, created: false }));
    for (const bad of [{ request_id: null }, { path: null }, { path: '' }, { path: '  ' }, { path: '/x\0' }, { created: 'yes' }, { created: undefined }]) {
      assert.equal(isWellFormedEvent({ ...created, ...bad }), false, JSON.stringify(bad));
    }
  });

  it('requires a complete project-add reply before it can update the saved project list', () => {
    const added = { type: 'project.added' as const, ts: 1, request_id: 'r1', created: true, project: { name: 'p1', cwd: '/work/app', description: null } };
    assert.ok(isWellFormedEvent(added));
    for (const bad of [
      { request_id: null }, { created: 'yes' }, { project: 'p1' },
      { project: { ...added.project, cwd: '' } }, { project: { ...added.project, name: '' } },
      { project: { ...added.project, description: 7 } },
    ]) assert.equal(isWellFormedEvent({ ...added, ...bad }), false);
  });

  it('validates completion markers and full restoration summaries before they can replace current work', () => {
    const session = {
      session_id: 's1', project: 'app', origin: 'daemon', cwd: '/app', state: 'settled',
      residency: 'cold', created_at: 1, last_activity_at: 2, parked_on: [], archived_at: 3,
    };
    const archived = { type: 'session.archived', ts: 3, session_id: 's1', session, request_id: 'r1' };
    assert.ok(isWellFormedEvent(archived));
    assert.ok(isWellFormedEvent({ ...archived, session: { ...session, archive_reason: 'empty' } }));
    assert.ok(isWellFormedEvent({ ...archived, type: 'session.unarchived', session: { ...session, archived_at: null }, request_id: null }));
    for (const bad of [
      { session: null }, { request_id: 7 },
      { session: { ...session, session_id: 'someone-else' } },
      { session: { ...session, state: 'working' } },
      { session: { ...session, parked_on: ['a1'] } },
      { session: { ...session, archived_at: null } },
      { session: { ...session, archived_at: '3' } },
      { session: { ...session, archive_reason: 'guessed' } },
      { session: { ...session, created_at: null } },
      { session: { ...session, residency: 'unknown' } },
    ]) assert.equal(isWellFormedEvent({ ...archived, ...bad }), false);
  });

  it('insists on ts and each type\'s string fields', () => {
    assert.ok(isWellFormedEvent(event({ type: 'turn.delta', session_id: 's', turn_id: 't', text: 'hi' })));
    assert.equal(isWellFormedEvent({ type: 'turn.delta', session_id: 's', turn_id: 't', text: 'hi' }), false);
    assert.equal(isWellFormedEvent({ ...event({ type: 'turn.delta', session_id: 's', turn_id: 't', text: 'hi' }), text: 3 }), false);
  });

  it('checks the arrays an inventory and a project list carry', () => {
    assert.ok(isWellFormedEvent({ type: 'inventory.result', ts: 1, request_id: 'r', sessions: [], approvals: [] }));
    assert.equal(isWellFormedEvent({ type: 'inventory.result', ts: 1, request_id: 'r', sessions: [] }), false);
    assert.ok(isWellFormedEvent({ type: 'projects.result', ts: 1, request_id: 'r', projects: [], mode_defaults: { claude: 'auto' } }));
    assert.equal(isWellFormedEvent({ type: 'projects.result', ts: 1, request_id: 'r', projects: {} }), false);
    assert.equal(isWellFormedEvent({ type: 'projects.result', ts: 1, request_id: 'r', projects: [], mode_defaults: { claude: 7 } }), false);
  });

  it('accepts only explicit boolean terminal control capabilities', () => {
    const good = event({ type: 'session.controls', session_id: 's', controls: { interrupt: true, kill: false } });
    assert.equal(isWellFormedEvent(good), true);
    for (const controls of [undefined, null, {}, { interrupt: 1, kill: true }, { interrupt: true, kill: 'yes' }]) {
      assert.equal(isWellFormedEvent({ ...good, controls }), false);
    }
    assert.equal(isWellFormedEvent({ ...good, session_id: null }), false);
    // A reason the prompt is unavailable is a string, kept even when this Hub does not know it.
    for (const reason of ['terminal_live', 'native_server', 'from-a-newer-node']) {
      assert.equal(isWellFormedEvent({ ...good, controls: { interrupt: false, kill: false, prompt: false, prompt_reason: reason } }), true);
    }
    assert.equal(isWellFormedEvent({ ...good, controls: { interrupt: false, kill: false, prompt: false, prompt_reason: 7 } }), false);
  });

  it('validates native model resolution and permission defaults while accepting older option responses', () => {
    const model = { id: 'alias', label: 'Alias', reasoning_efforts: ['high'], default_reasoning_effort: null };
    const options = { models: [model], reasoning_efforts: ['high'], work_modes: [], default_model: 'alias', default_reasoning_effort: null };
    const result = (value: unknown) => ({ type: 'agent.options.result', ts: 1, request_id: 'r', agent: 'claude', options: value, error: false });
    assert.ok(isWellFormedEvent(result(options)));
    assert.ok(isWellFormedEvent(result({
      ...options, default_model_source: 'project', default_permission_mode: 'manual', incomplete: true,
      models: [{ ...model, resolved_model: 'native-model', supports_auto_mode: false }],
    })));
    for (const bad of [
      { default_permission_mode: true }, { default_model_source: 7 }, { incomplete: 'yes' },
      { models: [{ ...model, reasoning_efforts_known: 'false' }] },
      { models: [{ ...model, resolved_model: 3 }] }, { models: [{ ...model, supports_auto_mode: 'false' }] },
    ]) assert.equal(isWellFormedEvent(result({ ...options, ...bad })), false);
  });

  it('checks folder paths, children, agent choices and Modes before accepting a directory response', () => {
    const good = {
      type: 'directories.result', ts: 1, request_id: 'r', path: '/home/me', parent: '/home',
      directories: [{ name: 'app', path: '/home/me/app' }], truncated: false, error: null,
      agent: 'claude', agents: ['claude', 'codex'], modes: { claude: ['acceptEdits', 'auto'], codex: ['read-only'] }, mode_defaults: { claude: 'auto' },
    };
    assert.ok(isWellFormedEvent(good));
    assert.ok(isWellFormedEvent({ ...good, parent: null, error: 'unavailable', directories: [] }));
    for (const bad of [
      { path: null }, { parent: 7 }, { directories: {} }, { directories: [null] },
      { directories: [{ name: 'app', path: 7 }] }, { truncated: 'false' }, { error: 'unknown' },
      { agents: [7] }, { modes: { claude: 'manual' } }, { modes: { codex: [7] } }, { mode_defaults: { claude: 7 } },
    ]) assert.equal(isWellFormedEvent({ ...good, ...bad }), false, JSON.stringify(bad));
  });
});

describe('Hub frames', () => {
  it('parses welcome only with a valid node name', () => {
    assert.deepEqual(parseHubFrame(JSON.stringify({ t: 'welcome', node: 'edge', hub_epoch: 'e', now: 5 })), {
      t: 'welcome',
      node: 'edge',
      hub_epoch: 'e',
      now: 5,
    });
    assert.equal(parseHubFrame(JSON.stringify({ t: 'welcome', node: 'Bad Name', hub_epoch: 'e', now: 5 })), null);
  });
});

describe('Shell frames', () => {
  const shell = 'a'.repeat(32);
  const attach = 'b'.repeat(32);
  it('accepts Shell answers and viewer events only in their documented shapes', () => {
    const result = { type: 'shells.result', ts: 1, request_id: 'r1', status: 'ready', limit: 16, shells: [{ shell_id: shell, created_at: 1, activity_at: 2, attached: 1, command: 'bash', cwd: '/home/ann' }] };
    assert.ok(isWellFormedEvent(result));
    assert.ok(isWellFormedEvent({ ...result, shells: [], shell_id: shell, created: false }));
    for (const bad of [{ request_id: null }, { status: 'sleeping' }, { shells: null }, { shells: [{ shell_id: 'nope' }] }, { error: 'boom' }, { limit: 'x' }]) {
      assert.equal(isWellFormedEvent({ ...result, ...bad }), false, JSON.stringify(bad));
    }
    assert.ok(isWellFormedEvent({ type: 'shell.attached', ts: 1, attach_id: attach, shell_id: shell }));
    assert.ok(isWellFormedEvent({ type: 'shell.output', ts: 1, attach_id: attach, data: Buffer.from('hi').toString('base64') }));
    assert.ok(isWellFormedEvent({ type: 'shell.detached', ts: 1, attach_id: attach, reason: 'ended' }));
    assert.equal(isWellFormedEvent({ type: 'shell.output', ts: 1, attach_id: attach, data: '***' }), false);
    assert.equal(isWellFormedEvent({ type: 'shell.output', ts: 1, attach_id: 'short', data: 'aGk=' }), false);
    assert.equal(isWellFormedEvent({ type: 'shell.detached', ts: 1, attach_id: attach, reason: 'vanished' }), false);
    assert.equal(isWellFormedEvent({ type: 'shell.attached', ts: 1, attach_id: attach }), false);
  });

  it('drops a malformed Shell command before the Node acts on it', () => {
    const open = { type: 'shell.open', ts: 1, request_id: 'r1', shell_id: shell, cwd: null, cols: 80, rows: 24 };
    assert.deepEqual(parseHubFrame(JSON.stringify({ t: 'command', command: open })), { t: 'command', command: open });
    assert.equal(parseHubFrame(JSON.stringify({ t: 'command', command: { ...open, shell_id: '../etc' } })), null);
    assert.equal(parseHubFrame(JSON.stringify({ t: 'command', command: { ...open, cols: 0 } })), null);
    assert.equal(parseHubFrame(JSON.stringify({ t: 'command', command: { type: 'shell.input', ts: 1, attach_id: attach, data: 'not base64' } })), null);
    assert.equal(parseHubFrame(JSON.stringify({ t: 'command', command: { type: 'shell.input', ts: 1, attach_id: attach, data: 'aGk=' } }))?.t, 'command');
  });
});

describe('client auth frame', () => {
  it('takes the token from the first frame, not the URL', () => {
    assert.deepEqual(parseClientAuthFrame(JSON.stringify({ t: 'auth', token: 'bau_x' })), { t: 'auth', token: 'bau_x' });
    assert.equal(parseClientAuthFrame(JSON.stringify({ t: 'auth' })), null);
    assert.equal(parseClientAuthFrame(JSON.stringify({ t: 'hello', token: 'bau_x' })), null);
    assert.equal(parseClientAuthFrame('{'), null);
  });
});
