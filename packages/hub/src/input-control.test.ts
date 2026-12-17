import assert from 'node:assert/strict';
import { it } from 'node:test';
import { event } from '@boss/protocol';
import { startHub, enrol, connectNode, call } from './test-harness.js';

it('correlates input transfers and refuses stale generations, malformed and unsupported requests', async (t) => {
  const hub = await startHub();
  t.after(() => hub.stop());
  const node = await connectNode(hub, 'node', enrol(hub.store, 'node'), {
    features: ['session.input'], onCommand(command, fake) {
      if (command.type !== 'session.input') return;
      // An unrelated state update must not be mistaken for this request's result.
      fake.send(event({ type: 'session.controls', session_id: command.session_id, controls: { interrupt: true, kill: true, prompt: false },
        input_control: { owner: 'terminal', generation: 99, pending: false, attention: false } }));
      if (command.generation !== 0) {
        fake.send(event({ type: 'notice', session_id: command.session_id, request_id: command.request_id, level: 'warn', text: 'Input control changed.', key: 'terminal.conflict' }));
      } else fake.send(event({ type: 'session.controls', session_id: command.session_id, request_id: command.request_id, execution: 'persistent',
        controls: { interrupt: true, kill: true, prompt: true }, input_control: { owner: 'remote', generation: 1, pending: false, attention: false } }));
    },
  });
  t.after(() => node.close());
  const path = '/api/v1/nodes/node/sessions/session/input';
  const changed = await call(hub, 'POST', path, { body: { owner: 'remote', generation: 0 } });
  assert.equal(changed.status, 200);
  assert.equal(changed.json.input_control.owner, 'remote');
  assert.equal(changed.json.input_control.generation, 1);
  assert.equal((await call(hub, 'POST', path, { body: { owner: 'remote', generation: 1 } })).status, 409);
  assert.equal((await call(hub, 'POST', path, { body: { owner: 'remote', generation: -1 } })).status, 400);
  assert.equal((await call(hub, 'POST', path, { body: { owner: 'terminal', generation: 0 } })).status, 400);
  const old = await connectNode(hub, 'old', enrol(hub.store, 'old'), { features: [] });
  t.after(() => old.close());
  assert.equal((await call(hub, 'POST', '/api/v1/nodes/old/sessions/session/input', { body: { owner: 'remote', generation: 0 } })).status, 409);
});
