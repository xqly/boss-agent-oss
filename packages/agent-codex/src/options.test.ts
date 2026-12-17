import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { readCodexOptions } from './options.js';

function server(mode = 'normal') {
  const cwd = mkdtempSync(join(tmpdir(), 'boss-model-options-'));
  const bin = join(cwd, 'codex.cjs');
  const log = join(cwd, 'calls.jsonl');
  const exited = join(cwd, 'exited');
  writeFileSync(bin, `#!/usr/bin/env node
const fs = require('node:fs');
const readline = require('node:readline');
const mode = ${JSON.stringify(mode)};
process.on('exit', () => fs.writeFileSync(${JSON.stringify(exited)}, 'closed'));
if (mode === 'hang') process.on('SIGTERM', () => {});
const lines = readline.createInterface({ input: process.stdin });
lines.on('line', (line) => {
  const m = JSON.parse(line);
  fs.appendFileSync(${JSON.stringify(log)}, line + '\\n');
  if (mode === 'hang' || m.id === undefined) return;
  if (mode === 'partial' && (m.method === 'config/read' || m.method === 'collaborationMode/list')) {
    return process.stdout.write(JSON.stringify({ id: m.id, error: { code: -32601, message: 'metadata unavailable' } }) + '\\n');
  }
  let result = {};
  if (m.method === 'model/list') {
    if (mode === 'fail') return process.stdout.write(JSON.stringify({ id: m.id, error: { code: -32601, message: 'catalog unavailable' } }) + '\\n');
    result = m.params.cursor ? { data: [{ model: 'future-model', displayName: 'Future', supportedReasoningEfforts: [{ reasoningEffort: 'ultra' }], defaultReasoningEffort: 'ultra' }], nextCursor: null }
      : { data: [{ model: 'native-model', displayName: 'Native', isDefault: true, supportedReasoningEfforts: [{ reasoningEffort: 'low' }, { reasoningEffort: 'high' }], defaultReasoningEffort: 'high' },
        { model: 'hidden-model', hidden: true }], nextCursor: 'page-2' };
  }
  if (m.method === 'config/read') result = { config: { model: 'configured-model', model_reasoning_effort: 'high', secret: 'must not be returned' } };
  if (m.method === 'collaborationMode/list') result = { data: [{ mode: 'default' }, { mode: 'plan' }, { mode: null }] };
  process.stdout.write(JSON.stringify({ id: m.id, result }) + '\\n');
});
lines.on('close', () => { if (mode !== 'hang') process.exit(0); });
if (mode === 'hang') setInterval(() => {}, 1000);
`);
  chmodSync(bin, 0o755);
  return { cwd, bin, exited, calls: () => readFileSync(log, 'utf8').trim().split('\n').map((line) => JSON.parse(line)) };
}

describe('Codex configuration discovery', () => {
  it('reads every catalog page, model-specific efforts and native defaults without opening a thread', async () => {
    const fake = server();
    const options = await readCodexOptions(fake.cwd, { bin: fake.bin });
    assert.deepEqual(options.models, [
      { id: 'native-model', label: 'Native', reasoning_efforts: ['low', 'high'], default_reasoning_effort: 'high' },
      { id: 'future-model', label: 'Future', reasoning_efforts: ['ultra'], default_reasoning_effort: 'ultra' },
    ]);
    assert.deepEqual(options.reasoning_efforts, ['low', 'high', 'ultra']);
    assert.deepEqual(options.work_modes, ['default', 'plan']);
    assert.equal(options.default_model, 'configured-model');
    assert.equal(options.default_reasoning_effort, 'high');
    assert.equal(JSON.stringify(options).includes('secret'), false);
    const calls = fake.calls();
    assert.equal(calls.filter((call) => call.method === 'model/list').length, 2);
    assert.equal(calls.find((call) => call.method === 'config/read').params.cwd, fake.cwd);
    assert.equal(calls.some((call) => call.method.startsWith('thread/') || call.method.startsWith('turn/')), false);
    assert.equal(readFileSync(fake.exited, 'utf8'), 'closed', 'the server is reaped before discovery returns');
  });

  it('closes a server whose model catalog fails', async () => {
    const fake = server('fail');
    await assert.rejects(readCodexOptions(fake.cwd, { bin: fake.bin }), /catalog unavailable/);
    assert.equal(readFileSync(fake.exited, 'utf8'), 'closed');
  });

  it('keeps available models but marks failed default/mode discovery as incomplete', async () => {
    const fake = server('partial');
    const options = await readCodexOptions(fake.cwd, { bin: fake.bin });
    assert.equal(options.models.length, 2);
    assert.equal(options.default_model, 'native-model');
    assert.equal(options.default_reasoning_effort, null);
    assert.equal(options.incomplete, true);
    assert.deepEqual(options.work_modes, ['default', 'plan']);
    assert.equal(readFileSync(fake.exited, 'utf8'), 'closed');
  });
  it('reaps an unresponsive server even when it ignores a graceful stop', async () => {
    const fake = server('hang');
    await assert.rejects(readCodexOptions(fake.cwd, { bin: fake.bin, timeoutMs: 500 }), /timed out/);
  });

  it('reports a missing executable without leaving a pending request', async () => {
    const fake = server();
    await assert.rejects(readCodexOptions(fake.cwd, { bin: join(fake.cwd, 'missing') }), /ENOENT/);
  });
});
