import assert from 'node:assert/strict';
import { it } from 'node:test';
import { event } from './control.js';
import { sessionDebugId } from './ids.js';
import { createLogger, type LogRecord } from './logging.js';
import { logSessionLifecycle, withSessionDebugIds } from './session-debug.js';

it('keeps logs usable when identity lookup fails and excludes message bodies from lifecycle logs', () => {
  const records: LogRecord[] = [];
  const logger = withSessionDebugIds(createLogger({ write: () => {}, sink: (record) => records.push(record) }), () => { throw new Error('closed'); });
  const debugId = sessionDebugId('node', '/work', 's1');
  logSessionLifecycle(logger, event({ type: 'turn.completed', session_id: 's1', debug_id: debugId, turn_id: 't1', is_error: false, interrupted: false, result: 'private reply', duration_ms: 1, cost_usd: 0 }));
  logSessionLifecycle(logger, event({ type: 'turn.delta', session_id: 's1', turn_id: 't1', text: 'private fragment' }));
  assert.equal(records.length, 1);
  assert.equal(records[0]!.fields.debug_id, debugId);
  assert.doesNotMatch(JSON.stringify(records), /private/);
});
