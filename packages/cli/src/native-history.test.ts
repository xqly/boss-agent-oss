import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { createNativeHistoryReader } from './native-history.js';

describe('registered native history discovery', () => {
  it('finds old Claude and Codex records using their configured homes and registered identities', async () => {
    const root = mkdtempSync(join(tmpdir(), 'native-history-'));
    const env = { CLAUDE_CONFIG_DIR: join(root, 'claude'), CODEX_HOME: join(root, 'codex') };
    const read = createNativeHistoryReader(env);
    const claude = { agent: 'claude', agentSessionId: 'native', transcriptPath: null, cwd: '/srv/app' };
    const path = join(env.CLAUDE_CONFIG_DIR, 'projects', '-srv-app', 'native.jsonl');
    mkdirSync(join(env.CLAUDE_CONFIG_DIR, 'projects', '-srv-app'), { recursive: true });
    writeFileSync(path, JSON.stringify({ type: 'assistant', sessionId: 'native', message: { content: [{ type: 'tool_use', name: 'Read' }] } }));
    assert.equal((await read(claude))?.has_work, true, 'tools count even without text or a valid display timestamp');
    const rollout = join(env.CODEX_HOME, 'sessions', '2026');
    mkdirSync(rollout, { recursive: true });
    writeFileSync(join(rollout, 'rollout-2026-native.jsonl'), JSON.stringify({ type: 'response_item', payload: { type: 'function_call', name: 'exec_command' } }));
    assert.equal((await read({ ...claude, agent: 'codex' }))?.has_work, true);
    assert.equal((await read({ ...claude, agentSessionId: 'missing' }))?.status, 'missing');
    assert.equal((await read({ ...claude, agent: 'codex', agentSessionId: 'missing' }))?.status, 'missing');
    assert.equal(await read({ ...claude, agent: null }), null);
    assert.equal(await read({ ...claude, agentSessionId: '../escape' }), null);
  });

  it('distinguishes empty metadata, invalid data and I/O failure from a missing file', async () => {
    const root = mkdtempSync(join(tmpdir(), 'native-evidence-'));
    const path = join(root, 'session.jsonl');
    const source = { agent: 'claude', agentSessionId: 'native', transcriptPath: path };
    const read = createNativeHistoryReader({});
    assert.equal((await read(source))?.status, 'missing');
    writeFileSync(path, JSON.stringify({ type: 'mode', mode: 'default' }));
    const empty = await read(source);
    assert.equal(empty?.has_work, false);
    assert.equal(empty?.truncated, false);
    writeFileSync(path, '{invalid');
    assert.equal((await read(source))?.status, 'unavailable');
    writeFileSync(path, JSON.stringify({ unrelated: 'format' }));
    assert.equal((await read(source))?.status, 'unavailable');
    symlinkSync('loop', join(root, 'loop'));
    assert.equal(await read({ ...source, transcriptPath: join(root, 'loop') }), null);
    writeFileSync(path, JSON.stringify({ type: 'user', sessionId: 'different', message: { content: 'other task' } }));
    assert.equal((await read(source))?.status, 'unavailable');
    writeFileSync(path, JSON.stringify({ type: 'user', sessionId: 'native', uuid: 'u1', timestamp: '2026-11-05T00:00:00Z', message: { content: 'Legacy prompt' } }));
    const legacy = await read({ ...source, agent: null });
    assert.equal(legacy?.messages[0]?.text, 'Legacy prompt');
    assert.equal(legacy?.status, 'unavailable', 'unknown identity preserves text but never proves emptiness');
  });
});
