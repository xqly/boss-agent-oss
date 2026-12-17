import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { systemProcesses } from './proc.js';

function scriptedAgent(source = 'setTimeout(() => {}, 30_000)') {
  const script = join(mkdtempSync(join(tmpdir(), 'dedicated-agent-')), 'claude.js');
  writeFileSync(script, source);
  return spawn(process.execPath, [script], { stdio: ['ignore', 'pipe', 'ignore'] });
}

describe('systemProcesses', () => {
  it('takes a hook parent that is the agent\'s own process', async () => {
    // A child of the test's own: a walk up from the test reaches whatever runs it.
    const child = scriptedAgent();
    await once(child, 'spawn');
    try {
      const agent = systemProcesses.agentOf(child.pid!);
      assert.equal(agent?.pid, child.pid);
      assert.equal(systemProcesses.isRunning(agent!), true);
    } finally {
      const exited = once(child, 'exit');
      child.kill('SIGKILL');
      await exited;
    }
  });

  it('looks past the shell the agent ran its hook through, and a wrapper around that', async () => {
    // `; true` keeps each shell from exec-ing into what it runs, as `sh -c <hook>` stays.
    const wrapped = spawn('sh', ['-c', 'sh -c "sleep 30; true"; true'], { stdio: 'ignore' });
    try {
      await once(wrapped, 'spawn');
      await new Promise((resolve) => setTimeout(resolve, 100));
      const inner = Number(execFileSync('pgrep', ['-P', String(wrapped.pid)], { encoding: 'utf8' }).trim().split('\n')[0]);
      const agent = systemProcesses.agentOf(inner);
      assert.equal(agent?.pid, process.pid, 'past both shells to this test');
    } finally {
      wrapped.kill('SIGKILL');
    }
  });

  // `setsid` is Linux's; elsewhere there is no simple way to make an orphan here.
  it('watches nothing when no agent is found close by', { skip: process.platform !== 'linux' }, async () => {
    const shell = spawn('setsid', ['sh', '-c', 'sleep 30; true'], { stdio: 'ignore', detached: true });
    try {
      await once(shell, 'spawn');
      await new Promise((resolve) => setTimeout(resolve, 100));
      // A shell whose parents are init, not an agent.
      const orphan = Number(execFileSync('pgrep', ['-f', '^sh -c sleep 30; true$'], { encoding: 'utf8' }).trim().split('\n').pop());
      assert.equal(systemProcesses.agentOf(orphan), null);
    } finally {
      try {
        process.kill(-shell.pid!, 'SIGKILL');
      } catch {
        shell.kill('SIGKILL');
      }
    }
  });

  it('sees an agent go, and does not take a reused pid for it', async () => {
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30_000)'], { stdio: 'ignore' });
    await once(child, 'spawn');
    const agent = systemProcesses.agentOf(child.pid!);
    assert.ok(agent);
    assert.equal(systemProcesses.isRunning(agent), true);
    assert.equal(systemProcesses.isRunning({ pid: agent.pid, start: `${agent.start}0` }), false, 'same pid, another start');
    child.kill('SIGKILL');
    await once(child, 'exit');
    assert.equal(systemProcesses.isRunning(agent), false);
  });

  it('signals only the verified process, refusing a reused pid', async () => {
    const child = scriptedAgent();
    await once(child, 'spawn');
    try {
      const agent = systemProcesses.agentOf(child.pid!);
      assert.ok(agent);
      assert.equal(systemProcesses.signal!({ ...agent, start: `${agent.start}-different` }, 'SIGTERM'), false);
      assert.equal(systemProcesses.isRunning(agent), true);
      const exited = once(child, 'exit');
      assert.equal(systemProcesses.signal!(agent, 'SIGTERM'), true);
      await exited;
      assert.equal(systemProcesses.isRunning(agent), false);
      assert.equal(systemProcesses.signal!(agent, 'SIGKILL'), false);
    } finally {
      if (child.exitCode === null && child.signalCode === null) {
        const exited = once(child, 'exit');
        child.kill('SIGKILL');
        await exited;
      }
    }
  });

  it('never signals the Daemon itself or a process it runs under, even one that looks like Claude', async () => {
    // Run from Claude Code's own shell, the suite has that Claude as the nearest
    // `claude` above it, and a test that signalled what the walk found ended the
    // session running the tests. Here a stand-in it spawned counts signals instead.
    const proc = JSON.stringify(new URL('./proc.js', import.meta.url).href);
    const report = (name: string) => `const ${name} = { found: found?.pid ?? null, canSignal: !!found && systemProcesses.canSignal(found),
      signal: !!found && systemProcesses.signal(found, 'SIGTERM') };`;
    const daemon = `import { systemProcesses } from ${proc};
      const found = systemProcesses.agentOf(process.pid);
      ${report('under')}
      process.stdout.write(JSON.stringify(under));`;
    const agent = scriptedAgent(`
      import { spawn } from 'node:child_process';
      import { systemProcesses } from ${proc};
      let signalled = 0;
      process.on('SIGTERM', () => { signalled++; });
      const found = systemProcesses.agentOf(process.pid);
      ${report('itself')}
      const child = spawn(process.execPath, ['--input-type=module', '-e', ${JSON.stringify(daemon)}], { stdio: ['ignore', 'pipe', 'inherit'] });
      let under = '';
      child.stdout.on('data', (chunk) => { under += chunk; });
      // A moment for any signal already sent to arrive before reporting.
      child.on('close', () => setTimeout(() => {
        process.stdout.write(JSON.stringify({ itself, under: JSON.parse(under || 'null'), signalled }));
        process.exit(0);
      }, 100));
    `);
    let output = '';
    agent.stdout!.on('data', (chunk) => { output += chunk; });
    const [code] = await once(agent, 'close');
    assert.equal(code, 0, output);
    const result = JSON.parse(output);
    const refused = { found: agent.pid, canSignal: false, signal: false };
    assert.deepEqual(result.itself, refused, 'a Daemon that looks like a dedicated agent is still the Daemon');
    assert.deepEqual(result.under, refused, 'the dedicated agent a Daemon runs under is found, but never signalled');
    assert.equal(result.signalled, 0);
  });

  it('refuses to signal a generic Node host, even with its exact pid and start time', async () => {
    const host = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30_000)'], { stdio: 'ignore' });
    await once(host, 'spawn');
    try {
      const identity = systemProcesses.agentOf(host.pid!);
      assert.equal(identity?.pid, host.pid);
      assert.equal(systemProcesses.isRunning(identity!), true);
      assert.equal(systemProcesses.canSignal!(identity!), false);
      assert.equal(systemProcesses.signal!(identity!, 'SIGTERM'), false);
      assert.equal(systemProcesses.isRunning(identity!), true);
    } finally {
      const exited = once(host, 'exit');
      host.kill('SIGKILL');
      await exited;
    }
  });

  it('finds the dedicated agent beyond a Node hook wrapper', async () => {
    const child = scriptedAgent(`
      import { spawn } from 'node:child_process';
      const wrapper = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30_000)'], { stdio: 'ignore' });
      process.on('SIGTERM', () => { wrapper.kill('SIGKILL'); process.exit(0); });
      process.stdout.write(String(wrapper.pid));
    `);
    try {
      const [output] = await once(child.stdout!, 'data');
      const wrapperPid = Number(String(output));
      const identity = systemProcesses.agentOf(wrapperPid);
      assert.equal(identity?.pid, child.pid, 'a Node wrapper is not the actual agent');
      assert.equal(systemProcesses.canSignal!(identity!), true);
    } finally {
      const exited = once(child, 'exit');
      child.kill('SIGTERM');
      await exited;
    }
  });
});
