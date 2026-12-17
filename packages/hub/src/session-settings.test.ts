import assert from 'node:assert/strict';
import { it } from 'node:test';
import { event, type SessionSettingsSnapshot } from '@boss/protocol';
import { call, connectNode, enrol, sessionSummary, startHub } from './test-harness.js';

function snapshot(): SessionSettingsSnapshot {
  return { session: sessionSummary('s_settings', { settings_revision: 2, model: 'old', configured_model: 'old' }),
    revision: 2, active_turn_id: 'turn-existing', queued: 0, operation: null,
    modes: ['read-only', 'auto'], options: { models: [], work_modes: ['default', 'plan'], reasoning_efforts: [], default_model: 'old', default_reasoning_effort: null } };
}

it('reads native settings and applies a targeted interruption, synchronizing the configured model', async (t) => {
  const hub = await startHub(); t.after(() => hub.stop());
  const node = await connectNode(hub, 'alpha', enrol(hub.store, 'alpha'), { features: ['session.settings'], onCommand(c, fake) {
    if (c.type === 'session.settings.query') fake.send(event({ type: 'session.settings.result', session_id: c.session_id, request_id: c.request_id, settings: snapshot() }));
    if (c.type === 'session.settings.update') fake.send(event({ type: 'session.settings.updated', session_id: c.session_id, request_id: c.request_id,
      settings: { ...snapshot(), revision: 3, active_turn_id: null, operation: { command_id: c.command_id, phase: 'saved' }, session: { ...snapshot().session, settings_revision: 3, model: null, configured_model: c.changes.model! } } }));
  } });
  const path = '/api/v1/nodes/alpha/sessions/s_settings/settings';
  const before = await call(hub, 'GET', path);
  assert.equal(before.status, 200); assert.equal(before.json.active_turn_id, 'turn-existing');
  const update = await call(hub, 'POST', path, { body: { expected_revision: 2, changes: { model: 'new', reasoning_effort: 'high' }, interrupt_turn_id: 'turn-existing' } });
  assert.equal(update.status, 200); assert.equal(update.json.session.configured_model, 'new');
  const request = node.of('session.settings.update')[0]!;
  assert.equal(request.interrupt_turn_id, 'turn-existing'); assert.equal(request.expected_revision, 2);
  assert.equal(hub.server.state.session('alpha', 's_settings')?.model, null, 'the old actual model must clear');
  assert.equal(hub.server.state.session('alpha', 's_settings')?.configured_model, 'new');
  assert.equal(node.of('prompt.submit').length, 0);
});

it('rejects malformed and legacy requests, reports conflict, and keeps unconfirmed changes pending', async (t) => {
  const hub = await startHub(); t.after(() => hub.stop());
  const node = await connectNode(hub, 'alpha', enrol(hub.store, 'alpha'), { features: ['session.settings'], onCommand(c, fake) {
    if (c.type === 'session.settings.update' && c.expected_revision === 9) fake.send(event({ type: 'notice', session_id: c.session_id, request_id: c.request_id,
      key: 'settings.conflict', text: 'Changed', level: 'warn' }));
  } });
  const legacy = await connectNode(hub, 'legacy', enrol(hub.store, 'legacy'), { features: ['prompt.options'] });
  const path = '/api/v1/nodes/alpha/sessions/s_settings/settings';
  for (const changes of [{}, { model: null }, { model: '' }, { model: 'bad\nmodel' }, { agent: 'other' }, { reasoning_effort: 3 }]) {
    assert.equal((await call(hub, 'POST', path, { body: { expected_revision: 0, changes } })).status, 400);
  }
  assert.equal(node.of('session.settings.update').length, 0);
  assert.equal((await call(hub, 'GET', '/api/v1/nodes/legacy/sessions/s_settings/settings')).status, 409);
  assert.equal(legacy.of('session.settings.query').length, 0);
  const conflict = await call(hub, 'POST', path, { body: { expected_revision: 9, changes: { model: 'new' } } });
  assert.equal(conflict.status, 409); assert.equal(conflict.json.error.key, 'settings.conflict');
  const pending = await call(hub, 'POST', path, { body: { expected_revision: 0, changes: { model: 'new' } } });
  assert.equal(pending.status, 202); assert.equal(pending.json.status, 'pending'); assert.equal(typeof pending.json.command_id, 'string');
});
