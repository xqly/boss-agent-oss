import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { readClaudeOptions, resolveClaudeManagedMode } from './options.js';

function native(mode = 'normal') {
  const cwd = mkdtempSync(join(tmpdir(), 'boss-claude-options-'));
  const bin = join(cwd, 'claude.cjs');
  const log = join(cwd, 'calls.jsonl');
  const argv = join(cwd, 'argv.json');
  const exited = join(cwd, 'exited');
  const pid = join(cwd, 'pid');
  writeFileSync(bin, `#!/usr/bin/env node
const fs = require('node:fs');
const readline = require('node:readline');
const mode = ${JSON.stringify(mode)};
fs.writeFileSync(${JSON.stringify(argv)}, JSON.stringify(process.argv.slice(2)));
fs.writeFileSync(${JSON.stringify(pid)}, String(process.pid));
process.on('exit', () => fs.writeFileSync(${JSON.stringify(exited)}, 'closed'));
if (mode === 'hang' || mode === 'settings-hang' || mode === 'shutdown-hang') {
  process.on('SIGTERM', () => {});
  setInterval(() => {}, 1000);
}
const lines = readline.createInterface({ input: process.stdin });
const say = (value) => process.stdout.write(JSON.stringify(value) + '\\n');
lines.on('line', (line) => {
  fs.appendFileSync(${JSON.stringify(log)}, line + '\\n');
  const message = JSON.parse(line);
  const subtype = message.request?.subtype;
  if (mode === 'hang' || (mode === 'settings-hang' && subtype === 'get_settings')) return;
  if (mode === 'error' || (mode === 'partial' && subtype === 'get_settings')) {
    return say({ type: 'control_response', response: { request_id: message.request_id, subtype: 'error', error: 'private-error-must-not-escape' } });
  }
  let response;
  if (subtype === 'initialize') {
    const models = [
      { value: 'default', displayName: 'Default', resolvedModel: 'native-deep', supportsEffort: true, supportedEffortLevels: ['low', 'high', 'max'], supportsAutoMode: true },
      { value: 'deep', displayName: 'Deep', resolvedModel: 'native-deep', supportsEffort: true, supportedEffortLevels: ['low', 'high', 'max'], supportsAutoMode: true },
      { value: 'quick', displayName: 'Quick', resolvedModel: 'native-quick', supportsEffort: false, supportsAutoMode: false },
      { value: 'future[1m]', displayName: 'Future', supportedEffortLevels: ['ultra', 'ultra'], defaultEffortLevel: 'ultra' },
    ];
    response = {
      models: mode === 'no-models' ? null : mode === 'old' ? [{ value: 'old-model', displayName: 'Old' }] : mode === 'invalid' ? [null, {}, ...models] : models,
      current_permission_mode: 'plan',
      account: { token: 'private-account-must-not-escape' }, commands: [{ name: 'private-command' }],
    };
  } else if (subtype === 'get_settings') {
    response = { effective: {
      model: 'deep', effortLevel: 'high', permissions: { defaultMode: 'acceptEdits', allow: ['private-rule'] },
      env: { ANTHROPIC_AUTH_TOKEN: 'private-token-must-not-escape', ...(mode === 'settings-env' ? { ANTHROPIC_MODEL: 'gateway-model', CLAUDE_CODE_EFFORT_LEVEL: 'low' } : {}) },
    }, sources: [{ private: true }], applied: {} };
  } else throw new Error('unexpected request');
  say({ type: 'system', subtype: 'ui_invalidate', event: 'ignored' });
  say({ type: 'control_response', response: { request_id: 'unrelated', subtype: 'success', response: {} } });
  say({ type: 'control_response', response: { request_id: message.request_id, subtype: 'success', response } });
});
lines.on('close', () => { if (!['hang', 'settings-hang', 'shutdown-hang'].includes(mode)) process.exit(0); });
`);
  chmodSync(bin, 0o755);
  return {
    cwd, bin, exited,
    pid: () => Number(readFileSync(pid, 'utf8')),
    args: () => JSON.parse(readFileSync(argv, 'utf8')) as string[],
    calls: () => readFileSync(log, 'utf8').trim().split('\n').map((line) => JSON.parse(line)),
    options: { bin, env: { ANTHROPIC_MODEL: '', CLAUDE_CODE_EFFORT_LEVEL: '' } },
  };
}

describe('Claude Code configuration discovery', () => {
  it('keeps Auto when support is true or unknown and falls back only on explicit false', () => {
    const options = {
      models: [
        { id: 'deep', label: 'Deep', resolved_model: 'native-deep', reasoning_efforts: [], default_reasoning_effort: null, supports_auto_mode: true },
        { id: 'quick', label: 'Quick', resolved_model: 'native-quick', reasoning_efforts: [], default_reasoning_effort: null, supports_auto_mode: false },
        { id: 'future', label: 'Future', reasoning_efforts: [], default_reasoning_effort: null },
      ],
      reasoning_efforts: [], work_modes: [], default_model: 'native-deep', default_reasoning_effort: null,
    };
    assert.equal(resolveClaudeManagedMode(options, null), 'auto');
    assert.equal(resolveClaudeManagedMode(options, 'deep'), 'auto');
    assert.equal(resolveClaudeManagedMode(options, 'native-quick'), 'acceptEdits');
    assert.equal(resolveClaudeManagedMode(options, 'future'), 'auto');
    assert.equal(resolveClaudeManagedMode(options, 'custom'), 'auto');
    assert.equal(resolveClaudeManagedMode(options, 'quick', 'plan'), 'plan');
  });

  it('reads native aliases, resolved IDs, per-model efforts and effective defaults without a model Turn', async () => {
    const fake = native();
    const options = await readClaudeOptions(fake.cwd, fake.options);
    assert.deepEqual(options.models, [
      { id: 'default', label: 'Default', resolved_model: 'native-deep', reasoning_efforts: ['low', 'high', 'max'], default_reasoning_effort: null, supports_auto_mode: true },
      { id: 'deep', label: 'Deep', resolved_model: 'native-deep', reasoning_efforts: ['low', 'high', 'max'], default_reasoning_effort: null, supports_auto_mode: true },
      { id: 'quick', label: 'Quick', resolved_model: 'native-quick', reasoning_efforts: [], default_reasoning_effort: null, supports_auto_mode: false },
      { id: 'future[1m]', label: 'Future', reasoning_efforts: ['ultra'], default_reasoning_effort: 'ultra' },
    ]);
    assert.deepEqual(options.reasoning_efforts, ['low', 'high', 'max', 'ultra']);
    assert.deepEqual(options.work_modes, [], 'Claude plan stays in its native permission modes');
    assert.equal(options.default_model, 'deep');
    assert.equal(options.default_reasoning_effort, 'high');
    assert.equal(options.default_permission_mode, 'plan', 'the running native mode wins over a configured fallback');
    assert.equal(options.incomplete, undefined);
    assert.doesNotMatch(JSON.stringify(options), /private-|account|commands|sources|AUTH_TOKEN|permissions/);
    assert.deepEqual(fake.calls().map((message) => [message.type, message.request.subtype]), [
      ['control_request', 'initialize'], ['control_request', 'get_settings'],
    ]);
    const args = fake.args();
    assert.ok(args.includes('--no-session-persistence'));
    assert.ok(args.includes('--strict-mcp-config'));
    assert.deepEqual(JSON.parse(args[args.indexOf('--mcp-config') + 1]!), { mcpServers: {} });
    assert.deepEqual(JSON.parse(args[args.indexOf('--settings') + 1]!), { disableAllHooks: true });
    assert.equal(readFileSync(fake.exited, 'utf8'), 'closed', 'discovery reaps the process before returning');
  });

  it('honors provider and effort environment overrides without exposing the environment', async () => {
    const fake = native();
    const options = await readClaudeOptions(fake.cwd, {
      bin: fake.bin,
      env: { ANTHROPIC_MODEL: 'custom-provider/model', CLAUDE_CODE_EFFORT_LEVEL: 'low' },
    });
    assert.equal(options.default_model, 'custom-provider/model');
    assert.equal(options.default_reasoning_effort, 'low');
    const fromSettings = native('settings-env');
    const merged = await readClaudeOptions(fromSettings.cwd, {
      bin: fromSettings.bin,
      env: { ANTHROPIC_MODEL: 'shell-model', CLAUDE_CODE_EFFORT_LEVEL: 'high' },
    });
    assert.equal(merged.default_model, 'gateway-model');
    assert.equal(merged.default_reasoning_effort, 'low');
    const reset = await readClaudeOptions(fake.cwd, {
      bin: fake.bin, env: { ANTHROPIC_MODEL: '', CLAUDE_CODE_EFFORT_LEVEL: 'auto' },
    });
    assert.equal(reset.default_reasoning_effort, null, 'auto does not pin a configured effort');
  });

  it('retains the catalog and native default when effective settings are unavailable', async () => {
    const fake = native('partial');
    const options = await readClaudeOptions(fake.cwd, fake.options);
    assert.equal(options.models.length, 4);
    assert.equal(options.default_model, 'native-deep');
    assert.equal(options.default_permission_mode, 'plan');
    assert.equal(options.default_reasoning_effort, null);
    assert.equal(options.incomplete, true);
    assert.equal(readFileSync(fake.exited, 'utf8'), 'closed');
  });

  it('does not invent effort capabilities that an older binary has not reported', async () => {
    const fake = native('old');
    const options = await readClaudeOptions(fake.cwd, fake.options);
    assert.deepEqual(options.models[0]?.reasoning_efforts, []);
    assert.equal(options.models[0]?.reasoning_efforts_known, false);
    assert.deepEqual(options.reasoning_efforts, []);
    assert.equal(options.incomplete, true);
  });

  it('reports failed or missing catalogs without returning native private diagnostics', async () => {
    for (const mode of ['error', 'no-models']) {
      const fake = native(mode);
      await assert.rejects(readClaudeOptions(fake.cwd, fake.options), (error: Error) => {
        assert.doesNotMatch(error.message, /private-/);
        return true;
      });
      assert.equal(readFileSync(fake.exited, 'utf8'), 'closed');
    }
  });

  it('reaps an unresponsive process even if it ignores termination', async () => {
    const fake = native('hang');
    await assert.rejects(readClaudeOptions(fake.cwd, { ...fake.options, timeoutMs: 300 }), /timed out/);
    assert.throws(() => process.kill(fake.pid(), 0), { code: 'ESRCH' });
  });

  it('keeps models after a settings timeout and also bounds shutdown after a successful read', async () => {
    const slow = native('settings-hang');
    const options = await readClaudeOptions(slow.cwd, { ...slow.options, timeoutMs: 300 });
    assert.equal(options.models.length, 4);
    assert.equal(options.incomplete, true);
    assert.throws(() => process.kill(slow.pid(), 0), { code: 'ESRCH' });
    const stubborn = native('shutdown-hang');
    assert.equal((await readClaudeOptions(stubborn.cwd, stubborn.options)).models.length, 4);
    assert.throws(() => process.kill(stubborn.pid(), 0), { code: 'ESRCH' });
  });

  it('reports a missing executable without hanging on shutdown', async () => {
    const fake = native();
    await assert.rejects(readClaudeOptions(fake.cwd, { bin: join(fake.cwd, 'missing') }), /ENOENT/);
  });
});
