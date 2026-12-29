import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { createMemoryStore, silentLogger } from '@boss/protocol';
import { durableCommand, loadConfig } from '@boss/daemon';
import { ownHooks } from '@boss/agent-codex';
import { agentPaths, bossCopy, locateAgent } from './agent-locate.js';
import { AgentJobError, installRelease, pruneCopies } from './agent-install.js';
import { latestRelease } from './agent-releases.js';
import { AgentManager, type AgentRunner } from './agent-manager.js';

/**
 * A Leader's agents (ADR-0050). What is guarded: the executable a task runs is the Boss's
 * command, then their own install, then Boss Agent's copy, never the wrapper; a download
 * that does not match its checksum is never linked; what the makers publish is read as
 * published; the earlier configuration is carried over once and never again, losing no
 * agent the Leader had and taking none for another; a variable's
 * value never leaves the Leader's config; one install runs at a time; a signed-out agent
 * is told apart from one a gateway's token signs in; and Codex trust goes to Boss Agent's
 * own hooks alone.
 */

function machine() {
  const root = mkdtempSync(join(tmpdir(), 'boss-agents-'));
  const home = join(root, 'home');
  mkdirSync(home, { recursive: true });
  const env: NodeJS.ProcessEnv = { HOME: home, PATH: join(root, 'bin') };
  const paths = agentPaths(env, join(home, '.boss'));
  const exe = (path: string, text = '#!/bin/sh\necho "$0"\n') => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
    chmodSync(path, 0o755);
    return path;
  };
  const config = (agent: Record<string, unknown> = {}) => {
    const path = join(home, '.boss', 'config.json');
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify({ agent, hub: { url: 'https://hub.example.test', tokenPath: 'node.token' }, projects: [] }, null, 2), { mode: 0o600 });
    return loadConfig(path, env);
  };
  return { root, home, env, paths, exe, config };
}

/** An npm copy as integration installed one before ADR-0050, through the links npm and the toolchain made. */
function npmCopy(m: ReturnType<typeof machine>, kind: 'claude' | 'codex', version: string, file: string): { file: string; link: string } {
  const release = join(m.paths.tools, 'releases', `${kind}-${version}`);
  const real = m.exe(join(release, 'lib', 'node_modules', file));
  mkdirSync(join(release, 'bin'), { recursive: true });
  symlinkSync(join('..', 'lib', 'node_modules', file), join(release, 'bin', kind));
  mkdirSync(m.paths.toolsBin, { recursive: true });
  const link = join(m.paths.toolsBin, kind);
  symlinkSync(join(release, 'bin', kind), link);
  return { file: realpathSync(real), link };
}

const versions = (answers: Record<string, string>): AgentRunner => async (file, args) => {
  if (args[0] === '--version') return { code: 0, stdout: answers[file] ?? answers['*'] ?? '', stderr: '' };
  return { code: 0, stdout: '', stderr: '' };
};

const noRelease = async () => null;

describe('where an agent is found', () => {
  it('runs the Boss\'s command, else their own install, else Boss Agent\'s copy, and never the wrapper', () => {
    const m = machine();
    const copy = m.exe(join(m.paths.copies, 'claude', '2.1.400', 'claude'));
    mkdirSync(m.paths.copyBin, { recursive: true });
    symlinkSync(copy, join(m.paths.copyBin, 'claude'));
    const find = (command: string | null) => locateAgent({ kind: 'claude', command, paths: m.paths, pathDirs: (m.env.PATH ?? '').split(':') });
    assert.deepEqual(find(null), { source: 'boss', path: join(m.paths.copyBin, 'claude') });
    // The wrapper is first on a shell's path; it is never the agent itself.
    m.exe(join(m.paths.wrapperDir, 'claude'), '#!/bin/sh\n# boss persistent Claude wrapper v1\nexec true\n');
    m.exe(join(m.root, 'bin', 'claude'), '#!/bin/sh\n# boss persistent Claude wrapper v1\nexec true\n');
    assert.equal(find(null)?.source, 'boss');
    const own = m.exe(join(m.home, '.local', 'bin', 'claude'));
    assert.deepEqual(find(null), { source: 'own', path: own });
    assert.deepEqual(find('/opt/claude/claude'), { source: 'command', path: '/opt/claude/claude' });
  });

  it('counts the npm copy the toolchain linked before as Boss Agent\'s, never as the Boss\'s own', () => {
    const m = machine();
    const npm = m.exe(join(m.paths.tools, 'releases', 'codex-0.166.0', 'bin', 'codex'));
    mkdirSync(m.paths.toolsBin, { recursive: true });
    symlinkSync(npm, join(m.paths.toolsBin, 'codex'));
    const found = locateAgent({ kind: 'codex', command: null, paths: m.paths, pathDirs: [m.paths.toolsBin, ...(m.env.PATH ?? '').split(':')] });
    assert.deepEqual(found, { source: 'boss', path: join(m.paths.toolsBin, 'codex') });
  });
});

describe('installing Boss Agent\'s copy', () => {
  const release = (body: string, sha256 = createHash('sha256').update(body).digest('hex')) => ({
    kind: 'claude' as const, version: '2.1.400',
    file: { url: 'https://downloads.example.test/claude', sha256, bytes: Buffer.byteLength(body), format: 'file' as const },
  });
  const serve = (body: string): typeof fetch => async () => new Response(body, { status: 200, headers: { 'content-length': String(Buffer.byteLength(body)) } });

  it('links nothing when the download does not match its checksum', async () => {
    const m = machine();
    const body = '#!/bin/sh\necho "2.1.400 (Claude Code)"\n';
    await assert.rejects(
      installRelease({ release: release(body, 'f'.repeat(64)), paths: m.paths, signal: new AbortController().signal, fetch: serve(body), retryDelaysMs: [] }),
      (error: unknown) => error instanceof AgentJobError && error.key === 'agentJob.checksum',
    );
    assert.equal(existsSync(join(m.paths.copyBin, 'claude')), false);
    assert.equal(existsSync(join(m.paths.copies, 'claude', '2.1.400')), false);
  });

  it('links a copy only once it answers as the release, and leaves a running one in place', async () => {
    const m = machine();
    const good = '#!/bin/sh\necho "2.1.400 (Claude Code)"\n';
    const installed = await installRelease({ release: release(good), paths: m.paths, signal: new AbortController().signal, fetch: serve(good), retryDelaysMs: [] });
    assert.equal(realpathSync(installed.path), realpathSync(join(m.paths.copies, 'claude', '2.1.400', 'claude')));
    const liar = '#!/bin/sh\necho "2.0.1 (Claude Code)"\n';
    await assert.rejects(
      installRelease({ release: { ...release(liar), version: '2.1.401' }, paths: m.paths, signal: new AbortController().signal, fetch: serve(liar), retryDelaysMs: [] }),
      (error: unknown) => error instanceof AgentJobError && error.key === 'agentJob.cannotRun',
    );
    assert.equal(readlinkSync(join(m.paths.copyBin, 'claude')), join('..', 'claude', '2.1.400', 'claude'));
  });

  it('keeps an older copy for as long as an intern runs it, also in a home folder that is a link', { skip: process.platform !== 'linux' }, async (t) => {
    const m = machine();
    const home = join(m.root, 'link');
    symlinkSync(m.home, home);
    const paths = agentPaths({ ...m.env, HOME: home }, join(home, '.boss'));
    const older = join(paths.copies, 'claude', '2.1.400');
    mkdirSync(older, { recursive: true });
    copyFileSync(realpathSync('/bin/sh'), join(older, 'claude'));
    const intern = spawn(join(older, 'claude'), ['-c', 'read line']);
    t.after(() => intern.kill('SIGKILL'));
    await once(intern, 'spawn');
    const prune = () => pruneCopies('claude', paths, join(paths.copies, 'claude', '2.1.401'));
    prune();
    assert.ok(existsSync(older));
    intern.kill('SIGKILL');
    await once(intern, 'exit');
    prune();
    assert.equal(existsSync(older), false);
  });
});

describe('what the makers publish', () => {
  it('reads Claude Code\'s manifest and Codex\'s release as published, and refuses a release with no checksum', async () => {
    const claude: typeof fetch = async (input) => {
      const url = String(input);
      if (url.endsWith('/latest')) return new Response('2.1.354\n');
      return new Response(JSON.stringify({ version: '2.1.354', platforms: { 'linux-arm64': { binary: 'claude', checksum: 'a'.repeat(64), size: 351_000_000 } } }));
    };
    const found = await latestRelease('claude', { fetch: claude, platform: 'linux', arch: 'arm64', musl: false, env: { HOME: '/nonexistent' } });
    assert.deepEqual(found?.file, { url: 'https://downloads.claude.ai/claude-code-releases/2.1.354/linux-arm64/claude', sha256: 'a'.repeat(64), bytes: 351_000_000, format: 'file' });
    const asset = (digest: string | null) => async () => new Response(JSON.stringify({
      tag_name: 'rust-v0.179.0', assets: [{ name: 'codex-package-x86_64-unknown-linux-musl.tar.gz', digest, browser_download_url: 'https://releases.openai.com/codex/releases/0.179.0/codex-package-x86_64-unknown-linux-musl.tar.gz' }],
    }));
    const codex = await latestRelease('codex', { fetch: asset(`sha256:${'b'.repeat(64)}`), platform: 'linux', arch: 'x64' });
    assert.equal(codex?.version, '0.179.0');
    assert.equal(codex?.file.sha256, 'b'.repeat(64));
    await assert.rejects(latestRelease('codex', { fetch: asset(null), platform: 'linux', arch: 'x64' }));
  });
});

describe('the manager', () => {
  it('carries the earlier configuration over once: a found executable and init\'s Claude default go, a choice made since stays', () => {
    const m = machine();
    const own = m.exe(join(m.home, '.local', 'bin', 'claude'));
    const elsewhere = m.exe(join(m.root, 'opt', 'codex'));
    const config = m.config({ kind: 'claude', bin: 'claude', claude: { bin: own }, codex: { bin: elsewhere } });
    const store = createMemoryStore();
    new AgentManager({ config, logger: silentLogger, env: m.env, paths: m.paths, store, run: versions({}), lookup: noRelease, readLoginPath: async () => [] }).migrate();
    const saved = JSON.parse(readFileSync(config.configPath!, 'utf8')).agent;
    assert.deepEqual(saved, { kind: 'auto', codex: { bin: elsewhere } });
    // The Boss picks Claude afterwards: no later start turns it back into auto.
    writeFileSync(config.configPath!, JSON.stringify({ ...JSON.parse(readFileSync(config.configPath!, 'utf8')), agent: { kind: 'claude' } }, null, 2));
    const again = loadConfig(config.configPath!, m.env);
    new AgentManager({ config: again, logger: silentLogger, env: m.env, paths: m.paths, store, run: versions({}), lookup: noRelease, readLoginPath: async () => [] }).migrate();
    assert.equal(JSON.parse(readFileSync(config.configPath!, 'utf8')).agent.kind, 'claude');
  });

  /** The manager of a Leader that starts with this `agent` section, and that section as the start leaves it. */
  function started(m: ReturnType<typeof machine>, agent: Record<string, unknown>, store = createMemoryStore()) {
    const config = m.config(agent);
    const manager = new AgentManager({ config, logger: silentLogger, env: m.env, paths: m.paths, store, run: versions({}), lookup: noRelease, readLoginPath: async () => [] });
    manager.start();
    return { manager, saved: JSON.parse(readFileSync(config.configPath!, 'utf8')).agent as unknown };
  }

  it('moves npm copies by the file each package has, and drops a command integration recorded to one', () => {
    const m = machine();
    const claude = npmCopy(m, 'claude', '2.1.321', '@anthropic-ai/claude-code/bin/claude.exe');
    const codex = npmCopy(m, 'codex', '0.166.0', '@openai/codex/bin/codex.js');
    // The Boss has another Claude of their own, so the recorded one is not what the Leader finds first.
    const own = m.exe(join(m.home, '.local', 'bin', 'claude'));
    const { manager, saved } = started(m, { kind: 'claude', claude: { bin: claude.link } });
    assert.deepEqual(saved, { kind: 'auto' });
    assert.equal(manager.binFor('claude'), own);
    assert.equal(realpathSync(bossCopy('claude', m.paths)!), claude.file);
    assert.equal(realpathSync(manager.binFor('codex')), codex.file);
  });

  it('finds an npm copy again that an earlier release unlinked, and leaves a command of the Boss\'s own alone', () => {
    const m = machine();
    const claude = npmCopy(m, 'claude', '2.1.321', '@anthropic-ai/claude-code/bin/claude.exe');
    // As that release left it: a link to a file the package does not have, and a command to the link it removed.
    rmSync(claude.link);
    mkdirSync(m.paths.copyBin, { recursive: true });
    symlinkSync(join(dirname(claude.file), 'claude'), join(m.paths.copyBin, 'claude'));
    const store = createMemoryStore();
    store.set('agents_migrated', '1');
    const theirs = join(m.root, 'opt', 'codex');
    const { manager, saved } = started(m, { kind: 'claude', claude: { bin: claude.link }, codex: { bin: theirs } }, store);
    assert.deepEqual(saved, { kind: 'claude', codex: { bin: theirs } });
    assert.equal(realpathSync(manager.binFor('claude')), claude.file);
  });

  it('never runs Claude as a default Codex whose executable the config does not name', () => {
    const m = machine();
    m.exe(join(m.home, '.local', 'bin', 'claude'));
    const codex = m.exe(join(m.home, '.local', 'bin', 'codex'));
    const { manager, saved } = started(m, { kind: 'codex', bin: 'codex' });
    assert.deepEqual(saved, { kind: 'codex' });
    assert.equal(manager.binFor('codex'), codex);
  });

  it('keeps a variable\'s value in the Leader\'s config, and names only the variable in what it tells', async () => {
    const m = machine();
    m.exe(join(m.home, '.local', 'bin', 'claude'));
    const config = m.config({ kind: 'auto' });
    const manager = new AgentManager({ config, logger: silentLogger, env: m.env, paths: m.paths, run: versions({ '*': '2.1.400 (Claude Code)' }), lookup: noRelease, readLoginPath: async () => [] });
    const { state, error } = await manager.change({ action: 'env', kind: 'claude', set: { ANTHROPIC_AUTH_TOKEN: 'sk-secret-value' }, unset: [] });
    assert.equal(error, null);
    assert.doesNotMatch(JSON.stringify(state), /sk-secret-value/);
    assert.deepEqual(state.agents.find((agent) => agent.kind === 'claude')?.env, ['ANTHROPIC_AUTH_TOKEN']);
    assert.equal(JSON.parse(readFileSync(config.configPath!, 'utf8')).agent.claude.env.ANTHROPIC_AUTH_TOKEN, 'sk-secret-value');
    assert.equal(manager.envFor('claude').ANTHROPIC_AUTH_TOKEN, 'sk-secret-value');
  });

  it('runs one install of an agent at a time, refuses an automatic one while an intern uses it, and removes only its own copy', async () => {
    const m = machine();
    const config = m.config({ kind: 'auto' });
    let release!: () => void;
    const held = new Promise<null>((resolve) => { release = () => resolve(null); });
    const manager = new AgentManager({ config, logger: silentLogger, env: m.env, paths: m.paths, run: versions({}), lookup: () => held, readLoginPath: async () => [], kindBusy: (kind) => kind === 'codex' });
    const first = await manager.change({ action: 'install', kind: 'claude' });
    const second = await manager.change({ action: 'install', kind: 'claude' });
    assert.equal(first.error, null);
    assert.equal(second.error, null);
    assert.equal(second.state.agents.find((agent) => agent.kind === 'claude')?.job?.id, first.state.agents.find((agent) => agent.kind === 'claude')?.job?.id);
    assert.equal((await manager.change({ action: 'update', kind: 'codex' }, true)).error?.key, 'agentJob.inUse');
    assert.equal((await manager.change({ action: 'remove', kind: 'codex' })).error?.key, 'agentJob.notOwned');
    release();
  });

  it('tells a signed-out Claude from one a gateway\'s token signs in, and errs toward starting', async () => {
    const m = machine();
    const claude = m.exe(join(m.home, '.local', 'bin', 'claude'));
    const config = m.config({ kind: 'auto' });
    let status = { code: 1, stdout: '{"loggedIn":false,"authMethod":"none"}', stderr: '' };
    const run: AgentRunner = async (_file, args) => (args[0] === '--version' ? { code: 0, stdout: '2.1.400 (Claude Code)\n', stderr: '' } : status);
    const manager = () => new AgentManager({ config, logger: silentLogger, env: m.env, paths: m.paths, run, lookup: noRelease, readLoginPath: async () => [] });
    assert.deepEqual(await manager().problem('claude'), { key: 'notice.agentSignedOut', params: { agent: 'Claude Code', kind: 'claude' } });
    status = { code: 0, stdout: '{"loggedIn":true,"authMethod":"oauth_token"}', stderr: '' };
    assert.equal(await manager().problem('claude'), null);
    status = { code: 2, stdout: 'unknown command', stderr: '' };
    assert.equal(await manager().problem('claude'), null);
    assert.ok(existsSync(claude));
    assert.deepEqual(await manager().problem('codex'), { key: 'notice.agentMissing', params: { agent: 'Codex', kind: 'codex' } });
  });
});

describe('the Leader link', () => {
  it('never journals a change to the agents, whose variables would stay in the Desk\'s store', () => {
    const change = { type: 'agents.change', request_id: 'r1', command_id: 'c1', change: { action: 'env', kind: 'claude', set: { TOKEN: 'secret' }, unset: [] }, ts: 0 } as const;
    assert.equal(durableCommand(change as never), false);
  });
});

describe('Codex trust', () => {
  it('trusts Boss Agent\'s own hooks in its own file, never another tool\'s', () => {
    const listed = { data: [{ hooks: [
      { key: '/h/.codex/hooks.json:stop:0:0', command: '/x/boss-hook --owner=boss --agent=codex', currentHash: 'sha256:1', trustStatus: 'untrusted' },
      { key: '/h/.codex/hooks.json:stop:1:0', command: '/usr/bin/other-tool', currentHash: 'sha256:2', trustStatus: 'untrusted' },
      { key: '/project/.codex/hooks.json:stop:0:0', command: '/x/boss-hook --owner=boss --agent=codex', currentHash: 'sha256:3', trustStatus: 'untrusted' },
    ] }] };
    const ours = ownHooks(listed, { hooksPath: '/h/.codex/hooks.json', owns: (command) => command.includes('--owner=boss') });
    assert.deepEqual(ours.map((hook) => hook.key), ['/h/.codex/hooks.json:stop:0:0']);
  });
});
