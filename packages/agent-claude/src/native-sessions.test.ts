import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import type { NativeHoldingCandidate } from '@boss/protocol';
import { ClaudeSessionRegistry, claudeConfigDirOf, readClaudeSessionRegistry } from './native-sessions.js';

/**
 * Claude Code's register is internal, so most of what is asserted here is what
 * happens when it is not what we expect: every doubt must come out as `unverified`,
 * because resuming a conversation another process still writes would split it.
 */

const ID = '11111111-2222-4333-8444-555555555555';
const DOMAIN = 'linux:machine:pid:[1]';

function setup(options: { register?: boolean } = {}) {
  const config = mkdtempSync(join(tmpdir(), 'boss-claude-config-'));
  const project = join(config, 'projects', '-work-repo');
  mkdirSync(project, { recursive: true });
  const transcript = join(project, `${ID}.jsonl`);
  writeFileSync(transcript, '{}\n');
  const sessions = join(config, 'sessions');
  if (options.register !== false) mkdirSync(sessions);
  const alive = new Map<number, string>();
  const entry = (pid: number, fields: Record<string, unknown>) =>
    writeFileSync(join(sessions, `${pid}.json`), JSON.stringify({ pid, procStart: alive.get(pid) ?? '1', pidDomain: DOMAIN, kind: 'interactive', ...fields }));
  const registry = (extra: { cacheMs?: number; now?: () => number } = {}) => new ClaudeSessionRegistry({
    configDir: config, processStart: (pid) => alive.get(pid) ?? null, pidDomain: () => DOMAIN, ...extra,
  });
  const candidate = (fields: Partial<NativeHoldingCandidate> = {}): NativeHoldingCandidate =>
    ({ agentSessionId: ID, cwd: '/work/repo', transcriptPath: transcript, observed: null, own: [], ...fields });
  return { config, sessions, transcript, alive, entry, registry, candidate };
}

describe('the Claude session register', () => {
  it('finds the configuration a transcript belongs to, and refuses any other shape', () => {
    assert.equal(claudeConfigDirOf(`/home/u/.claude/projects/-home-u-repo/${ID}.jsonl`, ID), '/home/u/.claude');
    assert.equal(claudeConfigDirOf(`/home/u/.claude/projects/-home-u-repo/other.jsonl`, ID), null);
    assert.equal(claudeConfigDirOf(`/home/u/.claude/elsewhere/-home-u-repo/${ID}.jsonl`, ID), null);
    assert.equal(claudeConfigDirOf(null, ID), null);
  });

  it('reads entries and names the ones it cannot read, without opening anything else', () => {
    const h = setup();
    h.entry(10, { sessionId: ID });
    writeFileSync(join(h.sessions, '11.json'), '{not json');
    writeFileSync(join(h.sessions, '12.json'), JSON.stringify({ pid: 99, sessionId: ID }));
    writeFileSync(join(h.sessions, '10.abc.key'), 'secret');
    const read = readClaudeSessionRegistry(h.sessions);
    assert.equal(read.present, true);
    assert.deepEqual(read.entries.map((entry) => [entry.pid, entry.sessionId]), [[10, ID]]);
    assert.deepEqual(read.unreadable.sort(), [11, 12]);
    assert.equal(readClaudeSessionRegistry(join(h.config, 'missing')).present, false);
  });

  it('is free when no live process has the conversation open', () => {
    const h = setup();
    h.alive.set(20, '500');
    h.entry(20, { sessionId: 'another-conversation' });
    assert.deepEqual(h.registry().check(h.candidate()), { status: 'free' });
  });

  it('is held by a live process registered on the same conversation', () => {
    const h = setup();
    h.alive.set(21, '600');
    h.entry(21, { sessionId: ID });
    assert.deepEqual(h.registry().check(h.candidate()), { status: 'held', pid: 21 });
  });

  it('ignores a stale entry left by a process that has gone or been replaced', () => {
    const h = setup();
    h.entry(22, { sessionId: ID, procStart: '700' });
    assert.deepEqual(h.registry().check(h.candidate()), { status: 'free' });
    h.alive.set(22, '701');
    assert.deepEqual(h.registry().check(h.candidate(), { fresh: true }), { status: 'free' });
  });

  it('never counts the Runtime\'s own process as another holder', () => {
    const h = setup();
    h.alive.set(23, '800');
    h.entry(23, { sessionId: ID });
    assert.deepEqual(h.registry().check(h.candidate({ own: [23] })), { status: 'free' });
  });

  it('cannot tell when a live process\'s entry is unreadable, but skips one that has gone', () => {
    const h = setup();
    writeFileSync(join(h.sessions, '24.json'), '{broken');
    assert.deepEqual(h.registry().check(h.candidate()), { status: 'free' });
    h.alive.set(24, '900');
    assert.deepEqual(h.registry().check(h.candidate(), { fresh: true }), { status: 'unverified', reason: 'register' });
  });

  it('cannot tell for a live entry that does not name its conversation', () => {
    const h = setup();
    h.alive.set(25, '950');
    h.entry(25, { sessionId: null });
    assert.deepEqual(h.registry().check(h.candidate()), { status: 'unverified', reason: 'register' });
  });

  it('cannot check a matching entry from another pid namespace, and ignores the rest', () => {
    const h = setup();
    h.entry(26, { sessionId: 'unrelated', pidDomain: 'linux:other:pid:[2]' });
    assert.deepEqual(h.registry().check(h.candidate()), { status: 'free' });
    h.entry(27, { sessionId: ID, pidDomain: 'linux:other:pid:[2]' });
    assert.deepEqual(h.registry().check(h.candidate(), { fresh: true }), { status: 'unverified', reason: 'pid_domain' });
  });

  it('trusts the terminal process Boss Agent saw, unless the register shows it moved to another conversation', () => {
    const h = setup();
    h.alive.set(30, '1000');
    const observed = { pid: 30, start: '1000' };
    assert.deepEqual(h.registry().check(h.candidate({ observed })), { status: 'held', pid: 30 });
    // `/clear` or `/resume` inside that terminal: the same process now writes another one.
    h.entry(30, { sessionId: 'the-next-conversation' });
    assert.deepEqual(h.registry().check(h.candidate({ observed }), { fresh: true }), { status: 'free' });
    // A dead observed process is no holder.
    assert.deepEqual(h.registry().check(h.candidate({ observed: { pid: 31, start: '5' } })), { status: 'free' });
  });

  it('without a register, needs Boss Agent\'s own proof that the terminal process has gone', () => {
    const h = setup({ register: false });
    assert.deepEqual(h.registry().check(h.candidate()), { status: 'unverified', reason: 'no_register' });
    assert.deepEqual(h.registry().check(h.candidate({ observed: { pid: 40, start: '1' } })), { status: 'free' });
    h.alive.set(41, '2');
    assert.deepEqual(h.registry().check(h.candidate({ observed: { pid: 41, start: '2' } })), { status: 'held', pid: 41 });
  });

  it('cannot place a transcript of another shape, or one that is missing', () => {
    const h = setup();
    assert.deepEqual(h.registry().check(h.candidate({ transcriptPath: null })), { status: 'unverified', reason: 'transcript' });
    assert.deepEqual(h.registry().check(h.candidate({ transcriptPath: join(h.config, 'projects', '-work-repo', 'missing.jsonl') })), { status: 'unverified', reason: 'transcript' });
    assert.deepEqual(h.registry().check(h.candidate({ transcriptPath: join(h.config, 'projects', '-elsewhere', `${ID}.jsonl`) })), { status: 'unverified', reason: 'transcript' });
  });

  it('hands a conversation kept under another configuration its own directory', () => {
    const h = setup();
    const other = new ClaudeSessionRegistry({ configDir: join(h.config, 'not-this-one'), processStart: () => null, pidDomain: () => DOMAIN });
    assert.deepEqual(other.check(h.candidate()), { status: 'free', env: { CLAUDE_CONFIG_DIR: h.config } });
  });

  it('caches a read briefly, and reads afresh when asked', () => {
    const h = setup();
    let now = 0;
    const registry = h.registry({ cacheMs: 1_000, now: () => now });
    assert.equal(registry.check(h.candidate()).status, 'free');
    h.alive.set(50, '3');
    h.entry(50, { sessionId: ID });
    assert.equal(registry.check(h.candidate()).status, 'free');
    assert.equal(registry.check(h.candidate(), { fresh: true }).status, 'held');
    now = 2_000;
    assert.equal(registry.check(h.candidate()).status, 'held');
  });
});
