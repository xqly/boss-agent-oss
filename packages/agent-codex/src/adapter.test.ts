import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import type { AgentEvent, AgentSpawnSpec } from '@boss/protocol';
import { CODEX_MODES, CODEX_PRESETS, CodexAdapter, type CodexAdapterOptions } from './adapter.js';
import type { CodexTitleRequest } from './thread-title.js';

/**
 * A stand-in `codex app-server`, speaking the protocol as it was recorded against
 * 0.147.0 (docs/research/codex-app-server.md). Behaviour is chosen by the prompt, and
 * every reply it receives to a request of its own is written to REPLIES, because what
 * the *server* got back is the thing under test.
 */
const FAKE_SERVER = `#!/usr/bin/env node
const fs = require('node:fs');
const replies = process.env.REPLIES;
let buffer = '';
let turns = 0;
let nextRequest = 900;
const waiting = new Map();
let hanging = null;
let preview = '';
let reads = 0;
let completed = false;
let setName = null;
const say = (m) => process.stdout.write(JSON.stringify(m) + '\\n');
const note = (method, params) => say({ method, params });
const finish = (turnId, status, text) => {
  if (text) {
    note('item/started', { item: { type: 'agentMessage', id: 'm-' + turnId, text: '', phase: 'final_answer' }, turnId });
    note('item/completed', { item: { type: 'agentMessage', id: 'm-' + turnId, text, phase: 'final_answer' }, turnId });
  }
  note('turn/completed', { threadId: 'thread-1', turn: { id: turnId, status, error: null, durationMs: 7, items: [] } });
};
const ask = (method, params, then) => {
  const id = nextRequest++;
  waiting.set(id, then);
  say({ id, method, params });
  return id;
};
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  let at;
  while ((at = buffer.indexOf('\\n')) !== -1) {
    const line = buffer.slice(0, at);
    buffer = buffer.slice(at + 1);
    if (!line.trim()) continue;
    const m = JSON.parse(line);
    if (m.id !== undefined && m.method === undefined) {
      if (replies) fs.appendFileSync(replies, JSON.stringify(m) + '\\n');
      const then = waiting.get(m.id);
      waiting.delete(m.id);
      if (then) then(m);
      continue;
    }
    switch (m.method) {
      case 'initialize': say({ id: m.id, result: { userAgent: 'fake' } }); break;
      case 'initialized': break;
      case 'thread/start':
        if (process.env.OPENED) fs.appendFileSync(process.env.OPENED, JSON.stringify(m.params) + '\\n');
        say({ id: m.id, result: { thread: { id: 'thread-1' }, model: m.params.model || 'fake-model', modelProvider: 'openai', activePermissionProfile: { id: ':workspace', extends: null }, reasoningEffort: m.params.config?.model_reasoning_effort || 'medium' } }); break;
      case 'thread/name/set':
        if (process.env.NAMES) fs.appendFileSync(process.env.NAMES, JSON.stringify(m.params) + '\\n');
        if (process.env.NAME_SET_FAILS) { say({ id: m.id, error: { code: -32600, message: 'cannot name' } }); break; }
        setName = m.params.name;
        say({ id: m.id, result: {} });
        if (!process.env.NO_NAME_NOTE) note('thread/name/updated', { threadId: m.params.threadId, threadName: m.params.name });
        break;
      case 'thread/fork':
        if (process.env.OPENED) fs.appendFileSync(process.env.OPENED, JSON.stringify({ forked: true, ...m.params }) + '\\n');
        // A fork carries its source's name and preview, as Codex's do.
        say({ id: m.id, result: { thread: { id: 'fork-of-' + m.params.threadId, name: 'Source name', preview: 'the source prompt' } } });
        break;
      case 'thread/resume':
        if (process.env.OPENED) fs.appendFileSync(process.env.OPENED, JSON.stringify(m.params) + '\\n');
        if (m.params.threadId === 'gone') say({ id: m.id, error: { code: -32600, message: 'no such thread' } });
        else if (m.params.threadId === 'replaced') say({ id: m.id, result: { thread: { id: 'different-thread' } } });
        else if (m.params.threadId === 'named') say({ id: m.id, result: { thread: { id: 'named', name: 'Login fix', preview: 'fix the login' } } });
        else say({ id: m.id, result: { thread: { id: m.params.threadId }, ...(m.params.model ? { model: m.params.model } : {}) } });
        break;
      case 'thread/read':
        reads++;
        if (process.env.READ_DROP) break;
        if (process.env.NO_READ) say({ id: m.id, error: { code: -32601, message: 'no thread/read' } });
        else {
          const thread = {
            id: m.params.threadId,
            name: setName ?? (process.env.NAME_AFTER_READ && reads >= Number(process.env.NAME_AFTER_READ) ? 'Name after preview' : null),
            preview: process.env.PREVIEW_AFTER_COMPLETION && !completed ? '' : preview,
          };
          if (process.env.RENAME_DURING_READ) note('thread/name/updated', { threadId: m.params.threadId, threadName: 'New native name' });
          if (process.env.READ_COMPLETES_TURN && hanging) {
            const turnId = hanging;
            hanging = null;
            completed = true;
            finish(turnId, 'completed', 'Done while reading');
          }
          setTimeout(() => say({ id: m.id, result: { thread } }), Number(process.env.READ_DELAY_MS || 0));
        }
        break;
      case 'turn/interrupt': {
        say({ id: m.id, result: {} });
        for (const id of waiting.keys()) note('serverRequest/resolved', { threadId: 'thread-1', requestId: id });
        waiting.clear();
        if (hanging) finish(hanging, 'interrupted');
        hanging = null;
        break;
      }
      case 'turn/start': {
        if (process.env.TURNS) fs.appendFileSync(process.env.TURNS, JSON.stringify(m.params) + '\\n');
        const turnId = 'turn-' + (++turns);
        const text = m.params.input[0].text;
        if (!preview) preview = text + '\\n  (as Codex previews it)';
        if (process.env.BATCH_COMPLETION) {
          process.stdout.write([
            { id: m.id, result: { turn: { id: turnId } } },
            { method: 'turn/started', params: { threadId: m.params.threadId, turn: { id: turnId } } },
            { method: 'turn/completed', params: { threadId: m.params.threadId, turn: { id: turnId, status: 'completed', items: [] } } },
          ].map((message) => JSON.stringify(message)).join('\\n') + '\\n');
          break;
        }
        say({ id: m.id, result: { turn: { id: turnId, status: 'inProgress', items: [] } } });
        note('turn/started', { threadId: 'thread-1', turn: { id: turnId, status: 'inProgress', items: [] } });
        if (text === 'hello') {
          note('item/agentMessage/delta', { itemId: 'm', delta: 'Hel' });
          note('item/agentMessage/delta', { itemId: 'm', delta: 'lo' });
          finish(turnId, 'completed', 'Hello');
        } else if (text === 'plan') {
          note('turn/plan/updated', { threadId: 'thread-1', turnId, plan: [{ step: 'Investigating', status: 'inProgress' }] });
          note('item/completed', { threadId: 'thread-1', turnId, item: { type: 'agentMessage', id: 'commentary', text: 'Let me investigate.', phase: 'commentary' } });
          note('item/started', { threadId: 'thread-1', turnId, item: { type: 'plan', id: 'plan-' + turnId, text: '' } });
          note('item/plan/delta', { threadId: 'thread-1', turnId, itemId: 'plan-' + turnId, delta: 'A draft that will be revised' });
          note('item/completed', { threadId: 'thread-1', turnId, item: { type: 'plan', id: 'plan-' + turnId, text: '# Final plan\\n\\n1. Inspect.\\n2. Verify.' } });
          finish(turnId, 'completed');
        } else if (text === 'plan snapshot') {
          note('turn/completed', { threadId: 'thread-1', turn: { id: turnId, status: 'completed', error: null, items: [
            { type: 'plan', id: 'plan-' + turnId, text: '# Final plan\\n\\n1. Inspect.\\n2. Verify.' },
          ] } });
        } else if (text === 'run') {
          note('item/started', { item: { type: 'commandExecution', id: 'exec-1', command: "/bin/bash -lc 'touch x'", commandActions: [{ type: 'unknown', command: 'touch x' }] }, turnId });
          ask('item/commandExecution/requestApproval', { threadId: 'thread-1', turnId, itemId: 'exec-1', command: "/bin/bash -lc 'touch x'", cwd: '/w', commandActions: [{ type: 'unknown', command: 'touch x' }], availableDecisions: ['accept', 'cancel'] },
            (reply) => finish(turnId, 'completed', reply.result ? 'decision:' + reply.result.decision : 'error:' + reply.error.code));
        } else if (text === 'ask' || text === 'hang ask') {
          ask('item/tool/requestUserInput', { threadId: 'thread-1', turnId, itemId: 'call-1', isBlocking: false, questions: [{ id: 'color', header: 'Color', question: 'Which colour?', isOther: true, isSecret: false, options: [{ label: 'Red', description: 'warm' }, { label: 'Blue', description: 'cool' }] }] },
            (reply) => finish(turnId, 'completed', 'answer:' + JSON.stringify(reply.result.answers)));
          if (text === 'hang ask') hanging = turnId;
        } else if (text === 'form') {
          ask('mcpServer/elicitation/request', { threadId: 'thread-1', turnId, serverName: 'booker', mode: 'form', message: 'Which table?', _meta: null, requestedSchema: { type: 'object', properties: { size: { type: 'integer', title: 'Party size' }, seating: { type: 'string', enum: ['inside', 'outside'], enumNames: ['Inside', 'Outside'] } }, required: ['size'] } },
            (reply) => finish(turnId, 'completed', 'form:' + JSON.stringify(reply.result)));
        } else if (text === 'perm') {
          ask('item/permissions/requestApproval', { threadId: 'thread-1', turnId, itemId: 'p', cwd: '/w', reason: null, permissions: {} },
            (reply) => finish(turnId, 'completed', 'perm:' + JSON.stringify(reply.error || reply.result)));
        } else if (text === 'rename') {
          note('thread/name/updated', { threadId: 'other-thread', threadName: 'Not ours' });
          note('thread/name/updated', { threadId: m.params.threadId, threadName: 'Renamed by hand' });
          finish(turnId, 'completed', 'ok');
        } else if (text === 'hang') {
          hanging = turnId;
        } else {
          finish(turnId, 'failed');
        }
        break;
      }
      default:
        if (m.id !== undefined) say({ id: m.id, error: { code: -32601, message: 'no ' + m.method } });
    }
  }
});
process.stdin.on('end', () => process.exit(0));
`;

const open: CodexAdapter[] = [];
after(async () => {
  for (const adapter of open) await adapter.stop().catch(() => {});
});

function server(): { bin: string; replies: string; opened: string } {
  const dir = mkdtempSync(join(tmpdir(), 'boss-codex-'));
  const bin = join(dir, 'fake-codex.cjs');
  writeFileSync(bin, FAKE_SERVER);
  chmodSync(bin, 0o755);
  return { bin, replies: join(dir, 'replies.jsonl'), opened: join(dir, 'opened.jsonl') };
}

function spec(overrides: Partial<AgentSpawnSpec> = {}, env: Record<string, string> = {}): AgentSpawnSpec {
  return { agentKind: 'codex', mode: null, cwd: tmpdir(), resumeSessionId: null, model: null, hookCommand: 'hook', extraArgs: [], env, ...overrides };
}

async function started(overrides: Partial<AgentSpawnSpec> = {}, options: CodexAdapterOptions = {}, env: Record<string, string> = {}): Promise<{
  adapter: CodexAdapter;
  events: AgentEvent[];
  replies: () => Array<{ result?: unknown; error?: unknown }>;
  opened: () => Array<Record<string, unknown>>;
  turns: () => Array<Record<string, any>>;
  names: () => Array<Record<string, any>>;
}> {
  const fake = server();
  const turns = `${fake.opened}.turns`;
  const adapter = new CodexAdapter(spec(overrides, { REPLIES: fake.replies, OPENED: fake.opened, TURNS: turns, NAMES: `${fake.opened}.names`, ...env }), { bin: fake.bin, ...options });
  open.push(adapter);
  const events: AgentEvent[] = [];
  adapter.onEvent((event) => events.push(event));
  await adapter.start();
  const lines = (path: string) => {
    try {
      return readFileSync(path, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
    } catch {
      return [];
    }
  };
  return { adapter, events, replies: () => lines(fake.replies), opened: () => lines(fake.opened), turns: () => lines(turns), names: () => lines(`${fake.opened}.names`) };
}

function waitFor<T>(probe: () => T | undefined, timeoutMs = 3_000): Promise<T> {
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + timeoutMs;
    const tick = () => {
      const value = probe();
      if (value !== undefined) return resolve(value);
      if (Date.now() > deadline) return reject(new Error('timed out'));
      setTimeout(tick, 10);
    };
    tick();
  });
}

const completions = (events: AgentEvent[]) =>
  events.filter((e): e is Extract<AgentEvent, { type: 'agent.turn_completed' }> => e.type === 'agent.turn_completed');
const requests = (events: AgentEvent[]) =>
  events.filter((e): e is Extract<AgentEvent, { type: 'agent.request' }> => e.type === 'agent.request');

describe('CodexAdapter', () => {
  it('keeps queued Turns separate when each start reply and completion share a stdout chunk', async () => {
    const fake = server();
    const adapter = new CodexAdapter(spec({}, { BATCH_COMPLETION: '1' }), { bin: fake.bin });
    open.push(adapter);
    const events: AgentEvent[] = [];
    adapter.onEvent((event) => events.push(event));
    await adapter.start();
    adapter.submit('first');
    adapter.submit('second');
    await waitFor(() => completions(events)[1]);
    assert.equal(completions(events).length, 2);
    assert.ok(completions(events).every((event) => !event.is_error));
  });

  it('opens a thread, reports its id, streams a Turn and closes it', async () => {
    const { adapter, events } = await started();
    assert.equal(adapter.agentSessionId, 'thread-1');
    assert.deepEqual(events.find((e) => e.type === 'agent.ready'), { type: 'agent.ready', agent_session_id: 'thread-1' });
    // The model Codex says the thread runs on, picked by Codex: none was asked for.
    assert.deepEqual(events.find((e) => e.type === 'agent.model'), { type: 'agent.model', model: 'fake-model' });

    adapter.submit('hello');
    const done = await waitFor(() => completions(events)[0]);
    assert.deepEqual(
      events.filter((e) => e.type === 'agent.text_delta').map((e) => (e as { text: string }).text),
      ['Hel', 'lo'],
    );
    assert.ok(events.some((e) => e.type === 'agent.text' && e.text === 'Hello'));
    assert.equal(done.is_error, false);
    assert.equal(done.interrupted, false);
    assert.equal(done.result, 'Hello');
    assert.equal(done.duration_ms, 7);
  });

  it('hands pictures to Codex as pictures and names every other file in the words (ADR-0035)', async () => {
    const { adapter, events, turns } = await started();
    const picture = { id: 'a0000000000000001', name: 'shot.png', path: '/boss/attachments/a0000000000000001/shot.png', size: 9, mime: 'image/png', image: true };
    const notes = { id: 'a0000000000000002', name: 'notes.pdf', path: '/boss/attachments/a0000000000000002/notes.pdf', size: 9, mime: 'application/pdf', image: false };
    adapter.submit('What failed?', undefined, undefined, [picture, notes]);
    await waitFor(() => completions(events)[0]);
    assert.deepEqual(turns()[0]!.input, [
      { type: 'text', text: `What failed?\n\nAttached file: ${notes.path}`, text_elements: [] },
      { type: 'localImage', path: picture.path },
    ]);
    // A picture alone goes without an empty message beside it.
    adapter.submit('', undefined, undefined, [picture]);
    await waitFor(() => completions(events)[1]);
    assert.deepEqual(turns()[1]!.input, [{ type: 'localImage', path: picture.path }]);
  });

  for (const prompt of ['plan', 'plan snapshot']) {
    it(`reports the complete proposed plan as the result of "${prompt}", and clears it before the next Turn`, async () => {
      const { adapter, events } = await started();
      adapter.submit(prompt);
      const done = await waitFor(() => completions(events)[0]);
      assert.equal(done.result, '# Final plan\n\n1. Inspect.\n2. Verify.');
      assert.equal(done.plan, done.result);
      assert.equal(done.is_error, false);
      if (prompt === 'plan') {
        assert.ok(events.some((event) => event.type === 'agent.text_delta' && event.text === 'A draft that will be revised'));
        assert.ok(events.some((event) => event.type === 'agent.text' && event.text === done.result));
      }
      adapter.submit('hello');
      const reply = await waitFor(() => completions(events)[1]);
      assert.equal(reply.result, 'Hello');
      assert.equal(reply.plan, null);
    });
  }

  it('resumes a thread it knows, and starts a new one when that thread is gone', async () => {
    const kept = await started({ resumeSessionId: 'thread-7' });
    // A thread that does not say its model is left without one, not given a guess.
    assert.equal(kept.events.some((e) => e.type === 'agent.model'), false);
    assert.equal(kept.adapter.agentSessionId, 'thread-7');
    const gone = await started({ resumeSessionId: 'gone' });
    assert.equal(gone.adapter.agentSessionId, 'thread-1');
    assert.ok(gone.events.some((e) => e.type === 'agent.protocol_error' && /could not resume/.test(e.detail)));
  });

  // Resuming the source here would take its writer lock from the task's own server, and
  // a side chat titled with its source's name would read as the task itself (ADR-0027).
  it('starts a side chat as a fork of its source thread, never titled by the source', async () => {
    const asked: CodexTitleRequest[] = [];
    const side = await started({ forkFrom: { agentSessionId: 'thread-task', transcriptPath: null, sourceLive: true }, mode: 'read-only' },
      { titleTasks: true, titleThread: async (request) => { asked.push(request); return 'About the parser'; } });
    const [opened] = side.opened();
    assert.equal(opened?.forked, true);
    assert.equal(opened?.threadId, 'thread-task');
    assert.equal(opened?.sandbox, CODEX_PRESETS['read-only']!.sandbox);
    assert.equal(side.adapter.agentSessionId, 'fork-of-thread-task');
    assert.equal(side.events.some((e) => e.type === 'agent.titled'), false, 'neither the source\'s name nor its preview');
    side.adapter.submit('hello');
    await waitFor(() => completions(side.events)[0]);
    await waitFor(() => side.names()[0]);
    assert.deepEqual(side.names()[0], { threadId: 'fork-of-thread-task', name: 'About the parser' });
    // Once from the name it set and again from Codex's notice of it; never the source's.
    assert.deepEqual([...new Set(side.events.filter((e) => e.type === 'agent.titled').map((e) => e.type === 'agent.titled' && e.title))], ['About the parser']);
  });

  it('requires the original native thread during automatic recovery', async () => {
    await assert.rejects(started({ resumeSessionId: 'gone', requireResume: true }));
    await assert.rejects(started({ resumeSessionId: 'replaced', requireResume: true }));
  });

  it('registers a delayed Title read before announcing completion, so it can be drained', async () => {
    const fake = server();
    const adapter = new CodexAdapter(spec({}, { READ_DELAY_MS: '150' }), { bin: fake.bin });
    open.push(adapter);
    const events: AgentEvent[] = [];
    let wait: Promise<void> | undefined;
    adapter.onEvent((e) => {
      events.push(e);
      if (e.type === 'agent.turn_completed') wait = adapter.waitForTitle(new AbortController().signal).then(() => adapter.stop());
    });
    await adapter.start();
    adapter.submit('hello');
    await waitFor(() => completions(events)[0]);
    assert.equal(events.some((e) => e.type === 'agent.titled'), false);
    await wait;
    assert.equal(events.find((e) => e.type === 'agent.titled')?.title, 'hello\n  (as Codex previews it)');
    assert.equal(adapter.running, false);
  });

  it('cancels a blocked Title read without stopping the thread', async () => {
    const fake = server();
    const adapter = new CodexAdapter(spec({}, { READ_DROP: '1' }), { bin: fake.bin });
    open.push(adapter);
    const events: AgentEvent[] = [];
    adapter.onEvent((e) => events.push(e));
    await adapter.start();
    adapter.submit('hello');
    await waitFor(() => completions(events)[0]);
    const controller = new AbortController();
    const waiting = adapter.waitForTitle(controller.signal);
    controller.abort();
    await waiting;
    assert.equal(adapter.running, true);
    const exitWait = adapter.waitForTitle(new AbortController().signal);
    await adapter.stop();
    await exitWait;
  });

  it('reads the native preview while the first Turn is still running', async () => {
    const { adapter, events } = await started();
    adapter.submit('hang');
    const title = await waitFor(() => events.find((e) => e.type === 'agent.titled'));
    assert.deepEqual(title, { type: 'agent.titled', title: 'hang\n  (as Codex previews it)', source: 'preview' });
    assert.equal(completions(events).length, 0);
  });

  it('drains a completion retry when the early read is still pending and returned no preview', async () => {
    const fake = server();
    const adapter = new CodexAdapter(spec({}, { PREVIEW_AFTER_COMPLETION: '1', READ_COMPLETES_TURN: '1', READ_DELAY_MS: '30' }), { bin: fake.bin });
    open.push(adapter);
    const events: AgentEvent[] = [];
    let drained: Promise<void> | undefined;
    adapter.onEvent((event) => {
      events.push(event);
      if (event.type === 'agent.turn_completed') drained = adapter.waitForTitle(new AbortController().signal).then(() => adapter.stop());
    });
    await adapter.start();
    adapter.submit('hang');
    await waitFor(() => completions(events)[0]);
    await drained;
    assert.equal(events.find((e) => e.type === 'agent.titled')?.title, 'hang\n  (as Codex previews it)');
    assert.equal(adapter.running, false);
  });

  it('does not replace a native rename with an older outstanding preview', async () => {
    const fake = server();
    const adapter = new CodexAdapter(spec({}, { RENAME_DURING_READ: '1', READ_DELAY_MS: '40' }), { bin: fake.bin });
    open.push(adapter);
    const events: AgentEvent[] = [];
    adapter.onEvent((event) => events.push(event));
    await adapter.start();
    adapter.submit('hang');
    await waitFor(() => events.find((e) => e.type === 'agent.titled'));
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.deepEqual(events.filter((e) => e.type === 'agent.titled').map((e) => e.title), ['New native name']);
  });

  it('takes a thread name over its preview, and a new name when it is renamed', async () => {
    const { adapter, events } = await started({ resumeSessionId: 'named' });
    const titles = () => events.filter((e): e is Extract<AgentEvent, { type: 'agent.titled' }> => e.type === 'agent.titled').map((e) => e.title);
    assert.deepEqual(titles(), ['Login fix']);
    adapter.submit('hello');
    await waitFor(() => completions(events)[0]);
    adapter.submit('rename');
    await waitFor(() => completions(events)[1]);
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.deepEqual(titles(), ['Login fix', 'Renamed by hand']);
  });

  it('leaves a thread untitled when the app-server cannot read it back', async () => {
    const fake = server();
    const adapter = new CodexAdapter(spec({}, { NO_READ: '1' }), { bin: fake.bin });
    open.push(adapter);
    const events: AgentEvent[] = [];
    adapter.onEvent((event) => events.push(event));
    await adapter.start();
    adapter.submit('hello');
    await waitFor(() => completions(events)[0]);
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(events.some((e) => e.type === 'agent.titled' || e.type === 'agent.protocol_error'), false);
  });

  it('raises a command approval in-band, named as Codex’s own hooks name it, and answers it', async () => {
    const { adapter, events, replies } = await started();
    adapter.submit('run');
    const request = await waitFor(() => requests(events)[0]);
    assert.equal(request.kind, 'approval');
    assert.equal(request.tool_name, 'Bash');
    assert.equal(request.tool_input.command, 'touch x');
    assert.ok(events.some((e) => e.type === 'agent.tool_use' && e.tool_name === 'Bash'));

    // Not offered here, so not put to the Operator.
    assert.equal(request.session_scope, false);

    adapter.answer(request.request_id, { decision: 'allow_once', message: null, answers: null });
    const done = await waitFor(() => completions(events)[0]);
    assert.equal(done.result, 'decision:accept');
    assert.deepEqual(replies()[0]?.result, { decision: 'accept' });
  });

  it('hands back an Allow for session the prompt never offered, rather than allowing once', async () => {
    const { adapter, events, replies } = await started();
    adapter.submit('run');
    const request = await waitFor(() => requests(events)[0]);
    adapter.answer(request.request_id, { decision: 'allow_session', message: null, answers: null });
    assert.equal((await waitFor(() => completions(events)[0])).result, 'error:-32601');
    assert.equal(replies()[0]?.result, undefined);
  });

  it('hands a request back unanswered when told to', async () => {
    const { adapter, events, replies } = await started();
    adapter.submit('run');
    const request = await waitFor(() => requests(events)[0]);
    adapter.handBack(request.request_id, 'Cancelled by the Operator without a decision.');
    assert.equal((await waitFor(() => completions(events)[0])).result, 'error:-32601');
    assert.match(String((replies()[0]?.error as { message: string }).message), /without a decision/);
  });

  it('opens its thread with no policy when no mode was picked, so Codex’s own config decides', async () => {
    const { opened } = await started();
    const params = await waitFor(() => opened()[0]);
    assert.equal('approvalPolicy' in params, false);
    assert.equal('sandbox' in params, false);
    assert.equal('approvalsReviewer' in params, false);
  });

  it('opens its thread with the picked preset’s own policy and sandbox', async () => {
    const { opened } = await started({ mode: 'read-only' });
    const params = await waitFor(() => opened()[0]);
    assert.equal(params.approvalPolicy, 'on-request');
    assert.equal(params.sandbox, 'read-only');
    assert.equal('approvalsReviewer' in params, false);
  });

  it('selects native automatic review on a missing thread and its replacement, independently of planning', async () => {
    const { adapter, events, opened, turns } = await started({
      mode: 'approve-for-me', resumeSessionId: 'gone',
      model: 'chosen-model', reasoningEffort: 'high', workMode: 'plan',
    });
    const settings = opened();
    assert.equal(settings.length, 2);
    assert.equal(settings[0]?.threadId ?? null, 'gone');
    for (const params of settings) {
      assert.equal(params.approvalPolicy, 'on-request');
      assert.equal(params.sandbox, 'workspace-write');
      assert.equal(params.approvalsReviewer, 'auto_review');
      assert.equal(params.model, 'chosen-model');
      assert.deepEqual(params.config, { model_reasoning_effort: 'high' });
    }
    adapter.submit('hello');
    adapter.submit('hello');
    await waitFor(() => completions(events)[1]);
    assert.equal(turns().length, 2);
    for (const turn of turns()) {
      assert.equal(turn.collaborationMode.mode, 'plan');
      assert.equal('approvalPolicy' in turn, false);
      assert.equal('sandboxPolicy' in turn, false);
      assert.equal('approvalsReviewer' in turn, false, 'follow-ups retain the thread reviewer');
    }
  });

  it('keeps native planning separate from permissions and carries the selected model and effort on every Turn', async () => {
    const { adapter, events, opened, turns } = await started({
      model: 'chosen-model', reasoningEffort: 'high', workMode: 'plan', mode: 'read-only',
    });
    assert.equal(opened()[0]?.model, 'chosen-model');
    assert.deepEqual(opened()[0]?.config, { model_reasoning_effort: 'high' });
    assert.equal(opened()[0]?.sandbox, 'read-only');
    adapter.submit('hello');
    adapter.submit('hello');
    await waitFor(() => completions(events)[1]);
    assert.equal(turns().length, 2);
    for (const turn of turns()) {
      assert.equal(turn.effort, 'high');
      assert.deepEqual(turn.collaborationMode, {
        mode: 'plan', settings: { model: 'chosen-model', reasoning_effort: 'high', developer_instructions: null },
      });
    }
  });

  it('uses Codex’s resolved model and effort when only a work mode was selected', async () => {
    const { adapter, events, turns } = await started({ workMode: 'default' });
    adapter.submit('hello');
    await waitFor(() => completions(events)[0]);
    assert.deepEqual(turns()[0]?.collaborationMode, {
      mode: 'default', settings: { model: 'fake-model', reasoning_effort: 'medium', developer_instructions: null },
    });
  });

  it('restores model, effort and planning on a resumed thread without changing permissions', async () => {
    const { adapter, events, opened, turns } = await started({
      resumeSessionId: 'thread-7', model: 'saved-model', reasoningEffort: 'ultra', workMode: 'plan',
    });
    assert.equal(opened()[0]?.threadId, 'thread-7');
    assert.equal(opened()[0]?.model, 'saved-model');
    assert.deepEqual(opened()[0]?.config, { model_reasoning_effort: 'ultra' });
    assert.equal('approvalPolicy' in opened()[0]!, false);
    adapter.submit('hello');
    await waitFor(() => completions(events)[0]);
    assert.equal(turns()[0]?.collaborationMode.settings.reasoning_effort, 'ultra');
    assert.equal(turns()[0]?.collaborationMode.settings.model, 'saved-model');
  });

  it('leaves native work mode and reasoning defaults alone when none were selected', async () => {
    const { adapter, events, opened, turns } = await started();
    assert.equal('config' in opened()[0]!, false);
    adapter.submit('hello');
    await waitFor(() => completions(events)[0]);
    assert.equal('effort' in turns()[0]!, false);
    assert.equal('collaborationMode' in turns()[0]!, false);
  });

  it('declines a command the Operator denies', async () => {
    const { adapter, events } = await started();
    adapter.submit('run');
    const request = await waitFor(() => requests(events)[0]);
    adapter.answer(request.request_id, { decision: 'deny', message: 'no', answers: null });
    assert.equal((await waitFor(() => completions(events)[0])).result, 'decision:decline');
  });

  it('asks the agent’s own question as a Clarification and answers it with the chosen label', async () => {
    const { adapter, events, replies } = await started();
    adapter.submit('ask');
    const request = await waitFor(() => requests(events)[0]);
    assert.equal(request.kind, 'clarification');
    assert.deepEqual(request.questions?.[0]?.options.map((o) => o.label), ['Red', 'Blue']);
    adapter.answer(request.request_id, { decision: 'answer', message: null, answers: [['Blue']] });
    await waitFor(() => completions(events)[0]);
    assert.deepEqual(replies()[0]?.result, { answers: { color: { answers: ['Blue'] } } });
  });

  it('forwards an MCP form, typing the answer into the server’s own schema', async () => {
    const { adapter, events, replies } = await started();
    adapter.submit('form');
    const request = await waitFor(() => requests(events)[0]);
    assert.equal(request.kind, 'elicitation');
    assert.equal(request.tool_input.server, 'booker');
    adapter.answer(request.request_id, { decision: 'answer', message: null, answers: [['4'], ['Outside']] });
    await waitFor(() => completions(events)[0]);
    assert.deepEqual(replies()[0]?.result, { action: 'accept', content: { size: 4, seating: 'outside' }, _meta: null });
  });

  it('hands back a request it cannot put to the Operator, rather than inventing an answer', async () => {
    const { adapter, events, replies } = await started();
    adapter.submit('perm');
    await waitFor(() => completions(events)[0]);
    assert.equal(requests(events).length, 0);
    assert.equal((replies()[0]?.error as { code: number }).code, -32601);
  });

  it('interrupts a Turn parked on a question: the request is withdrawn and the thread lives on', async () => {
    const { adapter, events } = await started();
    assert.equal(adapter.interrupt(), false, 'nothing in flight');
    adapter.submit('hang ask');
    const request = await waitFor(() => requests(events)[0]);
    assert.equal(adapter.interrupt(), true);
    const stopped = await waitFor(() => completions(events)[0]);
    assert.equal(stopped.interrupted, true);
    assert.ok(events.some((e) => e.type === 'agent.request_withdrawn' && e.request_id === request.request_id));

    adapter.submit('hello');
    const next = await waitFor(() => completions(events)[1]);
    assert.equal(next.interrupted, false);
    assert.equal(next.result, 'Hello');
    assert.equal(adapter.running, true);
  });

  it('closes out a Turn in flight when the server dies under it', async () => {
    const { adapter, events } = await started();
    adapter.submit('hang');
    await waitFor(() => (adapter.running ? true : undefined));
    await adapter.stop();
    const done = await waitFor(() => completions(events)[0]);
    assert.equal(done.is_error, true);
    assert.ok(events.some((e) => e.type === 'agent.exited'));
  });
});

describe('CODEX_PRESETS', () => {
  it('lists Codex’s own permission presets and their native settings', () => {
    assert.deepEqual([...CODEX_MODES], ['read-only', 'auto', 'approve-for-me', 'full-access']);
    assert.deepEqual(CODEX_PRESETS['read-only'], { approvalPolicy: 'on-request', sandbox: 'read-only' });
    assert.deepEqual(CODEX_PRESETS.auto, { approvalPolicy: 'on-request', sandbox: 'workspace-write' });
    assert.deepEqual(CODEX_PRESETS['approve-for-me'], { approvalPolicy: 'on-request', sandbox: 'workspace-write', approvalsReviewer: 'auto_review' });
    assert.deepEqual(CODEX_PRESETS['full-access'], { approvalPolicy: 'never', sandbox: 'danger-full-access' });
  });

  it('refuses to start in a mode Codex does not have', () => {
    assert.throws(() => new CodexAdapter(spec({ mode: 'full_auto' })), /not a Codex mode/);
  });
});

describe('a Codex task gets a name the way Codex names its own threads', () => {
  const titles = (events: AgentEvent[]) => events.flatMap((event) => event.type === 'agent.titled' ? [[event.title, event.source ?? 'name']] : []);
  function namer(answer: (request: CodexTitleRequest) => Promise<string | null>) {
    const asked: CodexTitleRequest[] = [];
    return { asked, titleThread: async (request: CodexTitleRequest) => { asked.push(request); return answer(request); } };
  }

  it('names an unnamed thread from its prompt, saves it with Codex, and lets the name replace the preview', async () => {
    const fake = namer(async () => '修复登录页面');
    const s = await started({}, { titleTasks: true, titleThread: fake.titleThread });
    s.adapter.submit('hello');
    await waitFor(() => s.names()[0]);
    await waitFor(() => titles(s.events).find(([, source]) => source === 'name'));
    assert.deepEqual(s.names(), [{ threadId: 'thread-1', name: '修复登录页面' }]);
    assert.equal(titles(s.events).at(-1)![0], '修复登录页面');
    const request = fake.asked[0]!;
    assert.deepEqual([request.userMessage, request.model, request.modelProvider, request.activePermissionProfile], ['hello', 'fake-model', 'openai', ':workspace']);
    s.adapter.submit('hello');
    await waitFor(() => s.events.filter((event) => event.type === 'agent.turn_completed')[1]);
    assert.equal(fake.asked.length, 1, 'a named thread is not asked again');
  });

  it('holds a finished task for a name still coming, even with a preview showing', async () => {
    let release!: (title: string) => void;
    const fake = namer(() => new Promise((resolve) => { release = resolve; }));
    const s = await started({}, { titleTasks: true, titleThread: fake.titleThread });
    s.adapter.submit('hello');
    await waitFor(() => s.events.find((event) => event.type === 'agent.turn_completed'));
    await waitFor(() => titles(s.events).find(([, source]) => source === 'preview'));
    let waited = false;
    const waiting = s.adapter.waitForTitle(new AbortController().signal).then(() => { waited = true; });
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(waited, false);
    release('Name it');
    await waiting;
    assert.deepEqual(titles(s.events).at(-1), ['Name it', 'name']);
  });

  it('starts naming before a completion that arrives with the Turn is reported', async () => {
    const fake = namer(async () => 'Batched');
    const s = await started({}, { titleTasks: true, titleThread: fake.titleThread }, { BATCH_COMPLETION: '1' });
    let askedAtCompletion = -1;
    s.adapter.onEvent((event) => { if (event.type === 'agent.turn_completed') askedAtCompletion = fake.asked.length; });
    s.adapter.submit('hello');
    await waitFor(() => (askedAtCompletion >= 0 ? true : undefined));
    assert.equal(askedAtCompletion, 1);
  });

  it('never replaces a name the thread already has or is given meanwhile', async () => {
    const named = namer(async () => 'never');
    const resumed = await started({ resumeSessionId: 'named' }, { titleTasks: true, titleThread: named.titleThread });
    resumed.adapter.submit('hello');
    await waitFor(() => resumed.events.find((event) => event.type === 'agent.turn_completed'));
    assert.deepEqual(named.asked, []);

    let cancelled = false;
    const renamed = namer((request) => new Promise((resolve) => {
      request.signal!.addEventListener('abort', () => { cancelled = true; resolve('too late'); }, { once: true });
    }));
    const live = await started({}, { titleTasks: true, titleThread: renamed.titleThread });
    live.adapter.submit('rename');
    await waitFor(() => (cancelled ? true : undefined));
    assert.deepEqual(live.names(), []);
    assert.equal(titles(live.events).at(-1)![0], 'Renamed by hand');

    const reread = namer(async () => 'Generated');
    const found = await started({}, { titleTasks: true, titleThread: reread.titleThread }, { NAME_AFTER_READ: '2', READ_DELAY_MS: '50' });
    found.adapter.submit('hello');
    await waitFor(() => titles(found.events).find(([, source]) => source === 'name'));
    await found.adapter.waitForTitle(new AbortController().signal);
    assert.deepEqual(found.names(), [], 'a name found on the re-read is kept');
  });

  it('asks nothing when switched off, and stops asking when the Session stops', async () => {
    const off = namer(async () => 'never');
    const quiet = await started({}, { titleThread: off.titleThread });
    quiet.adapter.submit('hello');
    await waitFor(() => quiet.events.find((event) => event.type === 'agent.turn_completed'));
    assert.deepEqual(off.asked, []);

    let cancelled = false;
    const pending = namer((request) => new Promise((resolve) => {
      request.signal!.addEventListener('abort', () => { cancelled = true; resolve(null); }, { once: true });
    }));
    const s = await started({}, { titleTasks: true, titleThread: pending.titleThread });
    s.adapter.submit('hang');
    await waitFor(() => pending.asked[0]);
    await s.adapter.stop();
    assert.equal(cancelled, true);
    assert.equal(s.events.some((event) => event.type === 'agent.stderr' && /name/.test(event.text)), false);
  });
});

it('submits the selected skill path with the matching text and retains it in the queue', async () => {
  const r = await started();
  const skill = { id: '/project/skills/review/SKILL.md', path: '/project/skills/review/SKILL.md', name: 'review', description: '', invocation: '$review' };
  r.adapter.submit('ordinary');
  r.adapter.submit('$review changes', skill);
  await waitFor(() => r.turns().length === 2 ? true : undefined);
  assert.deepEqual(r.turns()[0]!.input, [{ type: 'text', text: 'ordinary', text_elements: [] }]);
  assert.deepEqual(r.turns()[1]!.input, [{ type: 'text', text: '$review changes', text_elements: [] }, { type: 'skill', name: 'review', path: skill.path }]);
});
