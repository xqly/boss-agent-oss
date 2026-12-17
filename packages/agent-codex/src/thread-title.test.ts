import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import {
  THREAD_TITLE_MODEL,
  limitCodexThreadTitler,
  requestCodexThreadTitle,
  threadTitleOutputSchema,
  threadTitlePrompt,
} from './thread-title.js';

/** A helper-only app-server: it records what it is asked and answers one title Turn. */
const FAKE_HELPER = `#!/usr/bin/env node
const fs = require('node:fs');
const log = (entry) => fs.appendFileSync(process.env.HELPER_LOG, JSON.stringify(entry) + '\\n');
log({ helper: process.env.BOSS_HELPER ?? null });
const say = (m) => process.stdout.write(JSON.stringify(m) + '\\n');
const mode = process.env.HELPER_MODE || 'normal';
let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  let at;
  while ((at = buffer.indexOf('\\n')) !== -1) {
    const line = buffer.slice(0, at);
    buffer = buffer.slice(at + 1);
    if (!line.trim()) continue;
    const m = JSON.parse(line);
    if (m.method === undefined) { log({ reply: m }); continue; }
    log({ method: m.method, params: m.params });
    switch (m.method) {
      case 'initialize': say({ id: m.id, result: {} }); break;
      case 'initialized': break;
      case 'config/read':
        if (mode === 'no-config') say({ id: m.id, error: { code: -1, message: 'no config' } });
        else say({ id: m.id, result: { config: { model_provider: null, mcp_servers: { docs: { command: 'x' }, browser: { url: 'y' } } } } });
        break;
      case 'account/read':
        say({ id: m.id, result: { account: mode === 'api-key' ? { type: 'apiKey' } : { type: 'chatgpt', email: null, planType: 'plus' }, requiresOpenaiAuth: true } });
        break;
      case 'model/list':
        say({ id: m.id, result: { data: [{ model: 'gpt-5.5' }, { model: '${THREAD_TITLE_MODEL}', hidden: true }], nextCursor: null } });
        break;
      case 'thread/start':
        say({ id: m.id, result: { thread: { id: 'helper-thread' }, model: m.params.model, modelProvider: 'openai', sandbox: mode === 'writable' ? { type: 'workspaceWrite' } : { type: 'readOnly', networkAccess: false }, activePermissionProfile: { id: m.params.permissions ?? ':read-only' } } });
        break;
      case 'turn/start': {
        say({ id: m.id, result: { turn: { id: 'helper-turn' } } });
        if (mode === 'hang') break;
        say({ id: 99, method: 'item/commandExecution/requestApproval', params: { threadId: 'helper-thread', turnId: 'helper-turn', itemId: 'x' } });
        say({ method: 'item/completed', params: { threadId: 'session-thread', turnId: 'other', item: { type: 'agentMessage', id: 'stray', text: '{"title":"Not ours"}' } } });
        const text = mode === 'huge' ? '{"title":"' + 'x'.repeat(9000) + '"}' : '{"title":"  “修复  登录页面。”  "}';
        say({ method: 'item/completed', params: { threadId: 'helper-thread', turnId: 'helper-turn', item: { type: 'agentMessage', id: 'a', text } } });
        say({ method: 'turn/completed', params: { threadId: 'helper-thread', turn: { id: 'helper-turn', status: mode === 'failed' ? 'failed' : 'completed', items: [] } } });
        break;
      }
      case 'thread/unsubscribe': say({ id: m.id, result: {} }); break;
      default: say({ id: m.id, error: { code: -32601, message: 'no ' + m.method } });
    }
  }
});
process.stdin.on('end', () => process.exit(0));
`;

function helper(mode = 'normal') {
  const dir = mkdtempSync(join(tmpdir(), 'boss-codex-title-'));
  const bin = join(dir, 'fake-codex.cjs');
  const log = join(dir, 'log.jsonl');
  writeFileSync(bin, FAKE_HELPER);
  chmodSync(bin, 0o755);
  return {
    dir, bin,
    env: { HELPER_LOG: log, HELPER_MODE: mode },
    log: () => readFileSync(log, 'utf8').trim().split('\n').map((line) => JSON.parse(line)) as Array<Record<string, any>>,
  };
}

const ask = (fake: ReturnType<typeof helper>, overrides: Partial<Parameters<typeof requestCodexThreadTitle>[0]> = {}) =>
  requestCodexThreadTitle({ cwd: fake.dir, userMessage: '请修复登录页面的错误', env: fake.env, model: 'gpt-5.5', modelProvider: 'openai', activePermissionProfile: ':workspace', ...overrides }, { bin: fake.bin, turnTimeoutMs: 2_000 });

describe("Codex's own thread naming, as Boss Agent asks it", () => {

  it('asks a hidden, read-only helper thread with hooks, tools and MCP servers off, and refuses what it asks', async () => {
    const fake = helper();
    assert.equal(await ask(fake), '修复 登录页面。');
    const log = fake.log();
    assert.deepEqual(log[0], { helper: 'title' });
    const start = log.find((entry) => entry.method === 'thread/start')!.params;
    assert.equal(start.model, THREAD_TITLE_MODEL, 'a ChatGPT account on OpenAI names with the terminal\'s own model');
    assert.equal(start.ephemeral, true);
    assert.equal(start.sandbox, 'read-only');
    assert.equal('approvalPolicy' in start, false, 'no approval policy of its own');
    assert.deepEqual([start.runtimeWorkspaceRoots, start.environments, start.dynamicTools, start.selectedCapabilityRoots], [[], [], [], []]);
    assert.equal(start.config['features.hooks'], false);
    assert.equal(start.config['features.shell_tool'], false);
    assert.equal(start.config['tools.update_plan.enabled'], false);
    assert.equal(start.config.web_search, 'disabled');
    assert.equal(start.config.default_permissions, ':read-only');
    assert.deepEqual(start.config.mcp_servers, { browser: { enabled: false }, docs: { enabled: false } });
    const turn = log.find((entry) => entry.method === 'turn/start')!.params;
    assert.equal(turn.effort, 'low');
    assert.deepEqual(turn.outputSchema, threadTitleOutputSchema());
    assert.equal(turn.input[0].text, threadTitlePrompt('请修复登录页面的错误'));
    assert.equal(log.find((entry) => entry.reply?.id === 99)?.reply.error.message, 'temporary structured threads cannot request tools or user interaction');
    assert.ok(log.some((entry) => entry.method === 'thread/unsubscribe' && entry.params.threadId === 'helper-thread'));
  });

  it("uses the Session's own model, with no effort, off a ChatGPT account, and keeps a custom profile", async () => {
    const fake = helper('api-key');
    await ask(fake, { activePermissionProfile: 'team' });
    const start = fake.log().find((entry) => entry.method === 'thread/start')!.params;
    assert.equal(start.model, 'gpt-5.5');
    assert.equal(start.permissions, 'team');
    assert.equal('sandbox' in start, false);
    assert.equal('default_permissions' in start.config, false);
    assert.equal('effort' in fake.log().find((entry) => entry.method === 'turn/start')!.params, false);
    const other = helper();
    await ask(other, { modelProvider: 'azure' });
    assert.equal(other.log().find((entry) => entry.method === 'thread/start')!.params.model, 'gpt-5.5');
  });

  it('gives up rather than run a helper it cannot confine or trust', async () => {
    await assert.rejects(ask(helper('writable')), /read-only/);
    await assert.rejects(ask(helper('no-config')), /configuration/);
    await assert.rejects(ask(helper('failed')), /ended failed/);
    await assert.rejects(ask(helper('huge')), /too great a length/);
    await assert.rejects(ask(helper('hang')), /in time/);
    assert.equal(await ask({ ...helper(), bin: join(tmpdir(), 'no-such-codex') }, { userMessage: '  ' }), null, 'nothing to name from starts nothing');
  });

  it('stops when the Session goes away', async () => {
    const fake = helper('hang');
    const controller = new AbortController();
    const asking = ask(fake, { signal: controller.signal });
    setTimeout(() => controller.abort(), 300);
    await assert.rejects(asking, /cancelled/);
  });

  it('runs a bounded number of helpers at once', async () => {
    let running = 0;
    let most = 0;
    const releases: Array<() => void> = [];
    const titler = limitCodexThreadTitler(async () => {
      most = Math.max(most, ++running);
      await new Promise<void>((resolve) => releases.push(resolve));
      running--;
      return null;
    }, 2);
    const asks = Array.from({ length: 3 }, () => titler({ cwd: '.', userMessage: 'x', model: null, modelProvider: null }));
    while (releases.length < 2) await new Promise((resolve) => setTimeout(resolve, 5));
    while (releases.length) { releases.shift()!(); await new Promise((resolve) => setTimeout(resolve, 10)); }
    await Promise.all(asks);
    assert.equal(most, 2);
  });
});
