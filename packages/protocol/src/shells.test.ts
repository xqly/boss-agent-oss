import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { isControlCommand, isControlEvent, QUERY_RESULT_TYPES } from './control.js';
import {
  isShellCommand, isShellViewerEvent, SHELL_COMMAND_TYPES, SHELL_HISTORY_LINES, SHELL_INPUT_CHUNK, SHELL_LIMIT, SHELL_OUTPUT_CHUNK,
  SHELL_VIEWER_EVENT_TYPES, validBase64, validShellCommand, validShellsResult, validShellViewerEvent, validShellSummary,
} from './shells.js';

const shell = 'a'.repeat(32);
const attach = 'b'.repeat(32);
const base64 = (bytes: number) => Buffer.alloc(bytes, 7).toString('base64');

describe('Shell messages', () => {
  it('are Control messages, and only the list answer is correlated like a query', () => {
    for (const type of SHELL_COMMAND_TYPES) {
      assert.equal(isControlCommand({ type }), true, type);
      assert.equal(isShellCommand(type), true, type);
    }
    for (const type of SHELL_VIEWER_EVENT_TYPES) {
      assert.equal(isControlEvent({ type }), true, type);
      assert.equal(isShellViewerEvent(type), true, type);
      assert.equal(QUERY_RESULT_TYPES.has(type as never), false, type);
    }
    assert.equal(isControlEvent({ type: 'shells.result' }), true);
    assert.equal(QUERY_RESULT_TYPES.has('shells.result'), true);
    assert.equal(isShellCommand('session.create'), false);
    assert.equal(isShellViewerEvent('shells.result'), false);
    assert.equal(isShellCommand(undefined), false);
  });

  it('accept commands only with every field present and in range', () => {
    const good = [
      { type: 'shells.query', request_id: 'r1' },
      { type: 'shell.open', request_id: 'r1', shell_id: shell, cwd: null, cols: 80, rows: 24 },
      { type: 'shell.open', request_id: 'r1', shell_id: shell, cwd: '/home/ann/代码', cols: 2, rows: 1 },
      { type: 'shell.close', request_id: 'r1', shell_id: shell },
      { type: 'shell.attach', attach_id: attach, shell_id: shell, cols: 500, rows: 300, history: SHELL_HISTORY_LINES },
      { type: 'shell.input', attach_id: attach, data: base64(SHELL_INPUT_CHUNK) },
      { type: 'shell.resize', attach_id: attach, cols: 120, rows: 40 },
      { type: 'shell.ack', attach_id: attach, bytes: 0 },
      { type: 'shell.detach', attach_id: attach },
    ];
    for (const command of good) assert.equal(validShellCommand(command), true, JSON.stringify(command).slice(0, 80));
    const bad = [
      { type: 'shells.query' },
      { type: 'shell.open', request_id: 'r1', shell_id: 'boss-' + shell, cwd: null, cols: 80, rows: 24 },
      { type: 'shell.open', request_id: 'r1', shell_id: shell.toUpperCase(), cwd: null, cols: 80, rows: 24 },
      { type: 'shell.open', request_id: 'r1', shell_id: shell, cwd: '', cols: 80, rows: 24 },
      { type: 'shell.open', request_id: 'r1', shell_id: shell, cwd: '/a\0b', cols: 80, rows: 24 },
      { type: 'shell.open', request_id: 'r1', shell_id: shell, cwd: null, cols: 1, rows: 24 },
      { type: 'shell.open', request_id: 'r1', shell_id: shell, cwd: null, cols: 80, rows: 301 },
      { type: 'shell.open', request_id: 'r1', shell_id: shell, cwd: null, cols: 80.5, rows: 24 },
      { type: 'shell.attach', attach_id: attach, shell_id: shell, cols: 80, rows: 24, history: SHELL_HISTORY_LINES + 1 },
      { type: 'shell.attach', attach_id: attach, shell_id: shell, cols: 80, rows: 24, history: -1 },
      { type: 'shell.attach', attach_id: 'short', shell_id: shell, cols: 80, rows: 24, history: 0 },
      { type: 'shell.input', attach_id: attach, data: base64(SHELL_INPUT_CHUNK + 3) },
      { type: 'shell.input', attach_id: attach, data: '' },
      { type: 'shell.input', attach_id: attach, data: 'not base64!' },
      { type: 'shell.ack', attach_id: attach, bytes: -1 },
      { type: 'shell.detach' },
      { type: 'shell.exec', attach_id: attach },
      null,
    ];
    for (const command of bad) assert.equal(validShellCommand(command), false, JSON.stringify(command)?.slice(0, 80));
  });

  it('accept results and viewer events only in their documented shapes', () => {
    const summary = { shell_id: shell, created_at: 1, activity_at: null, attached: 0, command: 'bash', cwd: '/home/ann' };
    assert.equal(validShellSummary(summary), true);
    assert.equal(validShellSummary({ ...summary, shell_id: 'x' }), false);
    assert.equal(validShellSummary({ ...summary, attached: -1 }), false);
    assert.equal(validShellsResult({ status: 'ready', shells: [summary], limit: SHELL_LIMIT }), true);
    assert.equal(validShellsResult({ status: 'ready', shells: [], limit: SHELL_LIMIT, shell_id: shell, created: true }), true);
    assert.equal(validShellsResult({ status: 'host_stopped', shells: [], limit: SHELL_LIMIT, error: 'unavailable' }), true);
    assert.equal(validShellsResult({ status: 'ready', shells: [], limit: SHELL_LIMIT, error: 'cwd_unavailable', path: '/gone' }), true);
    assert.equal(validShellsResult({ status: 'asleep', shells: [], limit: SHELL_LIMIT }), false);
    assert.equal(validShellsResult({ status: 'ready', shells: [{}], limit: SHELL_LIMIT }), false);
    assert.equal(validShellsResult({ status: 'ready', shells: [], limit: SHELL_LIMIT, error: 'boom' }), false);
    assert.equal(validShellsResult({ status: 'ready', shells: Array(SHELL_LIMIT * 4 + 1).fill(summary), limit: SHELL_LIMIT }), false);

    assert.equal(validShellViewerEvent({ type: 'shell.attached', attach_id: attach, shell_id: shell }), true);
    assert.equal(validShellViewerEvent({ type: 'shell.output', attach_id: attach, data: base64(SHELL_OUTPUT_CHUNK) }), true);
    assert.equal(validShellViewerEvent({ type: 'shell.output', attach_id: attach, data: base64(2 * SHELL_OUTPUT_CHUNK + 3) }), false);
    assert.equal(validShellViewerEvent({ type: 'shell.detached', attach_id: attach, reason: 'ended' }), true);
    assert.equal(validShellViewerEvent({ type: 'shell.detached', attach_id: attach, reason: 'unavailable', status: 'disabled' }), true);
    assert.equal(validShellViewerEvent({ type: 'shell.detached', attach_id: attach, reason: 'gone' }), false);
    assert.equal(validShellViewerEvent({ type: 'shell.attached', attach_id: 'x', shell_id: shell }), false);
  });

  it('read base64 strictly and bound its decoded size', () => {
    assert.equal(validBase64('YQ==', 1), true);
    assert.equal(validBase64('YWI=', 1), false);
    assert.equal(validBase64('YQ', 4), false);
    assert.equal(validBase64('', 4), false);
    assert.equal(validBase64(7, 4), false);
  });
});
