import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { claudeNativeTitlerActive, limitClaudeTitler, requestClaudeTitle, type ClaudeTitleOutcome } from './title.js';

/** A headless Claude that answers control requests the way 2.1.316 does. */
function native(mode = 'normal', settingsEnv: Record<string, unknown> = { CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' }) {
  const cwd = mkdtempSync(join(tmpdir(), 'boss-claude-title-'));
  const bin = join(cwd, 'claude.cjs');
  const log = join(cwd, 'calls.jsonl');
  const argv = join(cwd, 'argv.json');
  const environment = join(cwd, 'env.json');
  const exited = join(cwd, 'exited');
  const pid = join(cwd, 'pid');
  writeFileSync(bin, `#!/usr/bin/env node
const fs = require('node:fs');
const readline = require('node:readline');
const mode = ${JSON.stringify(mode)};
fs.writeFileSync(${JSON.stringify(argv)}, JSON.stringify(process.argv.slice(2)));
fs.writeFileSync(${JSON.stringify(environment)}, JSON.stringify({ helper: process.env.BOSS_HELPER ?? null, pty: process.env.BOSS_PTY_SESSION ?? process.env.BOSS_PTY_SESSION ?? null, socket: process.env.BOSS_PTY_SOCKET ?? process.env.BOSS_PTY_SOCKET ?? null, cwd: process.cwd() }));
fs.writeFileSync(${JSON.stringify(pid)}, String(process.pid));
process.on('exit', () => fs.writeFileSync(${JSON.stringify(exited)}, 'closed'));
if (mode === 'hang') { process.on('SIGTERM', () => {}); setInterval(() => {}, 1000); }
const lines = readline.createInterface({ input: process.stdin });
const say = (value) => process.stdout.write(JSON.stringify(value) + '\\n');
lines.on('line', (line) => {
  fs.appendFileSync(${JSON.stringify(log)}, line + '\\n');
  const message = JSON.parse(line);
  const subtype = message.request?.subtype;
  const reply = (response) => say({ type: 'control_response', response: { request_id: message.request_id, subtype: 'success', response } });
  if (subtype === 'initialize') return reply({ models: [], account: { token: 'private-account-must-not-escape' } });
  if (subtype === 'get_settings') {
    if (mode === 'settings-refused') return say({ type: 'control_response', response: { request_id: message.request_id, subtype: 'error', error: 'private-settings-must-not-escape' } });
    return reply({ effective: { env: { ANTHROPIC_AUTH_TOKEN: 'private-token-must-not-escape', ...${JSON.stringify(settingsEnv)} } } });
  }
  if (subtype === 'generate_session_title') {
    if (mode === 'hang') return;
    if (mode === 'refused') return say({ type: 'control_response', response: { request_id: message.request_id, subtype: 'error', error: 'private-error-must-not-escape' } });
    return reply({ title: mode === 'none' ? null : mode === 'blank' ? '   ' : '  修复登录错误  ' });
  }
  throw new Error('unexpected request');
});
lines.on('close', () => { if (mode !== 'hang') process.exit(0); });
`);
  chmodSync(bin, 0o755);
  return {
    cwd, bin, exited,
    gone: () => { try { process.kill(Number(readFileSync(pid, 'utf8')), 0); return false; } catch { return true; } },
    args: () => JSON.parse(readFileSync(argv, 'utf8')) as string[],
    env: () => JSON.parse(readFileSync(environment, 'utf8')) as { helper: string | null; pty: string | null; socket: string | null; cwd: string },
    calls: () => readFileSync(log, 'utf8').trim().split('\n').map((line) => JSON.parse(line)),
  };
}

const PROMPT = '帮我修复登录页面在 Safari 上的错误';

describe('Claude Code titles a Session Boss Agent started', () => {
  it('asks its own titler without persisting, through a process that starts no hook, MCP server or transcript', async () => {
    const fake = native();
    const outcome = await requestClaudeTitle({ cwd: fake.cwd, description: PROMPT, model: 'sonnet', env: { BOSS_PTY_SESSION: 'owned', BOSS_PTY_SOCKET: '/owned.sock' } }, { bin: fake.bin });
    assert.deepEqual(outcome, { kind: 'titled', title: '修复登录错误' });
    assert.deepEqual(fake.calls().map((message) => message.request.subtype), ['initialize', 'get_settings', 'generate_session_title']);
    assert.deepEqual(fake.calls()[2].request, { description: PROMPT, persist: false, subtype: 'generate_session_title' });
    const args = fake.args();
    assert.ok(args.includes('-p') && args.includes('--no-session-persistence') && args.includes('--strict-mcp-config'));
    assert.deepEqual(JSON.parse(args[args.indexOf('--settings') + 1]!), { disableAllHooks: true });
    assert.equal(args[args.indexOf('--model') + 1], 'sonnet');
    assert.deepEqual(fake.env(), { helper: 'title', pty: null, socket: null, cwd: fake.cwd }, 'the helper is marked and never routed to the owned terminal');
    assert.equal(readFileSync(fake.exited, 'utf8'), 'closed', 'the helper is reaped before the answer returns');
  });

  it('leaves the title to Claude when its terminal titles by itself, without a model call', async () => {
    const fake = native('normal', {});
    const outcome = await requestClaudeTitle({ cwd: fake.cwd, description: PROMPT, env: { CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '', CLAUDE_CODE_DISABLE_TERMINAL_TITLE: '' } }, { bin: fake.bin });
    assert.deepEqual(outcome, { kind: 'native' });
    assert.deepEqual(fake.calls().map((message) => message.request.subtype), ['initialize', 'get_settings']);
  });

  it('reports no title, a refusal and a hang in its own words, and always reaps the helper', async () => {
    for (const mode of ['none', 'blank']) {
      const fake = native(mode);
      assert.deepEqual(await requestClaudeTitle({ cwd: fake.cwd, description: PROMPT }, { bin: fake.bin }), { kind: 'none' });
    }
    const refused = native('refused');
    const outcome = await requestClaudeTitle({ cwd: refused.cwd, description: PROMPT }, { bin: refused.bin });
    assert.equal(outcome.kind, 'failed');
    assert.doesNotMatch(JSON.stringify(outcome), /private-/);
    const hung = native('hang');
    const started = Date.now();
    const late = await requestClaudeTitle({ cwd: hung.cwd, description: PROMPT }, { bin: hung.bin, titleTimeoutMs: 100 });
    assert.equal(late.kind, 'failed');
    assert.ok(Date.now() - started < 5_000);
    assert.ok(hung.gone(), 'a helper that ignores SIGTERM is killed');
  });

  it('stops asking at once when the Session goes away', async () => {
    const hung = native('hang');
    const controller = new AbortController();
    const asking = requestClaudeTitle({ cwd: hung.cwd, description: PROMPT, signal: controller.signal }, { bin: hung.bin });
    setTimeout(() => controller.abort(), 200);
    assert.deepEqual(await asking, { kind: 'failed', detail: 'cancelled' });
    assert.ok(hung.gone());
    assert.deepEqual(await requestClaudeTitle({ cwd: hung.cwd, description: PROMPT, signal: controller.signal }, { bin: hung.bin }), { kind: 'failed', detail: 'cancelled' });
  });

  it("follows Claude's own rule for when its terminal titles", () => {
    assert.equal(claudeNativeTitlerActive({}, {}), true);
    assert.equal(claudeNativeTitlerActive({}, { CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '0' }), false, 'any non-empty value turns it off');
    assert.equal(claudeNativeTitlerActive({ CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: 1 }, {}), false);
    assert.equal(claudeNativeTitlerActive({ CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '' }, { CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' }), true, 'a key in the settings wins, even empty');
    assert.equal(claudeNativeTitlerActive({}, { CLAUDE_CODE_DISABLE_TERMINAL_TITLE: 'TRUE' }), false);
    assert.equal(claudeNativeTitlerActive({}, { CLAUDE_CODE_DISABLE_TERMINAL_TITLE: '0' }), true, 'the terminal-title switch is a boolean');
    assert.equal(claudeNativeTitlerActive({ CLAUDE_CODE_DISABLE_TERMINAL_TITLE: true }, {}), false);
    assert.equal(claudeNativeTitlerActive({}, { DISABLE_TELEMETRY: '1', DISABLE_ERROR_REPORTING: '1' }), true, 'narrower opt-outs leave the titler on');
  });

  it('runs a bounded number of helpers at once', async () => {
    let running = 0;
    let most = 0;
    const releases: Array<() => void> = [];
    const titler = limitClaudeTitler(async () => {
      running++;
      most = Math.max(most, running);
      await new Promise<void>((resolve) => releases.push(resolve));
      running--;
      return { kind: 'none' } satisfies ClaudeTitleOutcome;
    }, 2);
    const asks = Array.from({ length: 4 }, () => titler({ cwd: '.', description: PROMPT }));
    while (releases.length < 2) await new Promise((resolve) => setTimeout(resolve, 5));
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(running, 2);
    while (releases.length) {
      releases.shift()!();
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    await Promise.all(asks);
    assert.equal(most, 2);
  });
});
