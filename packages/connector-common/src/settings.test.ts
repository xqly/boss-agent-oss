import assert from 'node:assert/strict';
import { it } from 'node:test';
import { createLinkPair, createMemoryStore, event, type ControlCommand, type SessionSettingsSnapshot } from '@boss/protocol';
import { english } from '@boss/i18n';
import { SettingsInbox } from './settings.js';

function rig(silent = false) {
  const links = createLinkPair();
  const commands: ControlCommand[] = [];
  const words: string[] = [];
  const store = createMemoryStore();
  const inbox = new SettingsInbox({ link: links.upstream, store, i18n: english, timeoutMs: 5, say: async (text) => { words.push(text); } });
  links.upstream.onMessage((e) => { inbox.handle(e); });
  const snapshot: SessionSettingsSnapshot = { session: { session_id: 's1~alpha', project: 'app', cwd: '/work', origin: 'daemon', state: 'working', residency: 'warm', created_at: 1,
    last_activity_at: 1, agent_session_id: 'native', parked_on: [], configured_model: 'old', model: 'old', agent: 'codex' },
    revision: 4, active_turn_id: 't1~alpha', queued: 0, modes: ['read-only', 'auto'], options: null, operation: null };
  links.daemon.onMessage((c) => {
    commands.push(c); if (silent) return;
    if (c.type === 'session.settings.query') links.daemon.send(event({ type: 'session.settings.result', session_id: c.session_id, request_id: c.request_id, settings: snapshot }));
    if (c.type === 'session.settings.update') links.daemon.send(event({ type: 'session.settings.updated', session_id: c.session_id, request_id: c.request_id, settings: snapshot }));
    if (c.type === 'prompt.submit') links.daemon.send(event({ type: 'turn.started', session_id: c.session_id, turn_id: 't2', request_id: c.request_id }));
  });
  return { inbox, commands, words, snapshot, store };
}

it('queries explicitly addressed settings, then interrupts only the displayed turn without continuing', async () => {
  const { inbox, commands, words } = rig();
  await inbox.text('/settings', 's1~alpha', 'view');
  assert.equal(commands.length, 1); assert.match(words.join('\n'), /old/);
  await inbox.text('/settings', 's1~alpha --model new --effort high --work-mode plan --mode read-only --interrupt', 'edit');
  const request = commands.find((c) => c.type === 'session.settings.update')!;
  assert.equal(request.type, 'session.settings.update');
  if (request.type !== 'session.settings.update') return;
  assert.equal(request.expected_revision, 4); assert.equal(request.interrupt_turn_id, 't1~alpha');
  assert.deepEqual(request.changes, { model: 'new', reasoning_effort: 'high', work_mode: 'plan', mode: 'read-only' });
  assert.equal(commands.filter((c) => c.type === 'prompt.submit').length, 0);
  assert.match(words.at(-1)!, /Send a message to continue/);
  await inbox.text('/continue', 's1~alpha Continue from the saved history\nThen verify.', 'continue');
  const continuation = commands.find((c) => c.type === 'prompt.submit')!;
  assert.equal(continuation.type, 'prompt.submit');
  if (continuation.type === 'prompt.submit') assert.equal(continuation.text, 'Continue from the saved history\nThen verify.');
  inbox.stop();
});

it('retains the original payload and id on redelivery, including the old revision and target', async () => {
  const { inbox, commands, snapshot } = rig();
  await inbox.text('/settings', 's1~alpha --model new --interrupt', 'same-message');
  snapshot.revision = 8; snapshot.active_turn_id = 'other-turn~alpha';
  await inbox.text('/settings', 's1~alpha --model new --interrupt', 'same-message');
  const requests = commands.filter((c) => c.type === 'session.settings.update');
  assert.equal(requests.length, 2); assert.deepEqual(requests[1], requests[0]);
  assert.equal(commands.filter((c) => c.type === 'session.settings.query').length, 1);
  inbox.stop();
});

it('refuses malformed commands and never calls an unanswered operation saved', async () => {
  const { inbox, words, commands } = rig(true);
  await inbox.text('/settings', 's1 --model', 'bad');
  await inbox.text('/continue', 's1', 'empty');
  assert.equal(commands.length, 0);
  await inbox.text('/settings', 's1', 'timeout');
  assert.match(words.at(-1)!, /has not confirmed/);
  assert.equal(await inbox.text(null, 'new task'), false);
  inbox.stop();
});
