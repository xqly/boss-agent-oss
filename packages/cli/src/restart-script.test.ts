import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import { english, type BossTranslator } from '@boss/i18n';

interface Dependencies {
  platform?: NodeJS.Platform;
  uid?: number;
  run?: (command: string, args: string[]) => string;
  status?: () => Promise<{ pendingApprovals: unknown[] }>;
  i18n?: BossTranslator;
  log?: (message: string) => void;
}

const script = new URL('../../../scripts/restart.mjs', import.meta.url);
const { restartServices } = await import(script.href) as {
  restartServices: (target: string, dependencies?: Dependencies) => Promise<void>;
};

function fixture(overrides: Dependencies = {}) {
  const calls: Array<{ command: string; args: string[] }> = [];
  const dependencies: Dependencies = {
    platform: 'linux',
    uid: 123,
    run: (command, args) => {
      calls.push({ command, args });
      return command === 'systemctl' ? 'loaded\n' : 'state = running\n';
    },
    status: async () => ({ pendingApprovals: [] }),
    i18n: english,
    log: () => {},
    ...overrides,
  };
  const restarts = () => calls.filter(({ args }) => args.includes('restart') || args.includes('kickstart'));
  return { calls, dependencies, restarts };
}

describe('the service restart script', () => {
  it('routes each Linux target to only its selected user services', async () => {
    for (const [target, services] of [
      ['node', ['boss-leader']],
      ['hub', ['boss-hq']],
      ['all', ['boss-hq', 'boss-leader']],
    ] as const) {
      const f = fixture();
      await restartServices(target, f.dependencies);
      assert.deepEqual(f.restarts(), [{ command: 'systemctl', args: ['--user', 'restart', ...services] }]);
      for (const service of services) {
        assert.ok(f.calls.some(({ args }) => args.includes('is-active') && args.at(-1) === service));
      }
    }
  });

  it('allows Hub-only operation without a Node config or approval check', async () => {
    const f = fixture({ status: async () => { throw new Error('No Node is installed'); } });
    await restartServices('hub', f.dependencies);
    assert.equal(f.restarts().length, 1);
  });

  it('refuses both Node targets before restarting anything when an Approval is pending', async () => {
    for (const target of ['node', 'all']) {
      const f = fixture({ status: async () => ({ pendingApprovals: [{}] }) });
      await assert.rejects(restartServices(target, f.dependencies), /1 pending Approval/);
      assert.deepEqual(f.restarts(), []);
    }
  });

  it('fails closed when status cannot be read or has an unexpected shape', async () => {
    for (const status of [
      async () => { throw new Error('invalid config'); },
      async () => ({} as { pendingApprovals: unknown[] }),
    ]) {
      const f = fixture({ status });
      await assert.rejects(restartServices('all', f.dependencies), /Could not check pending Approvals/);
      assert.deepEqual(f.restarts(), []);
    }
  });

  it('checks every selected service before submitting a combined restart', async () => {
    const f = fixture();
    const run = f.dependencies.run!;
    f.dependencies.run = (command, args) =>
      args.includes('show') && args.at(-1) === 'boss-leader' ? 'not-found\n' : run(command, args);
    await assert.rejects(restartServices('all', f.dependencies), /boss-leader is unavailable/);
    assert.deepEqual(f.restarts(), []);
  });

  it('reports a failed restart without reporting success', async () => {
    const output: string[] = [];
    const f = fixture({ log: (message) => output.push(message) });
    const run = f.dependencies.run!;
    f.dependencies.run = (command, args) => {
      if (args.includes('restart')) throw new Error('private service-manager details');
      return run(command, args);
    };
    await assert.rejects(restartServices('hub', f.dependencies), /Command failed: systemctl --user restart boss-hq/);
    assert.equal(output.length, 1);
    assert.ok(!output.join('\n').includes('private service-manager details'));
  });

  it('uses the installed launchd labels in the service owner’s GUI domain', async () => {
    const f = fixture({ platform: 'darwin' });
    await restartServices('all', f.dependencies);
    assert.deepEqual(f.restarts(), [
      { command: 'launchctl', args: ['kickstart', '-k', 'gui/123/dev.boss.hq'] },
      { command: 'launchctl', args: ['kickstart', '-k', 'gui/123/dev.boss.leader'] },
    ]);
  });

  it('refuses unsupported platforms and invalid targets without running commands', async () => {
    const f = fixture({ platform: 'win32' });
    await assert.rejects(restartServices('node', f.dependencies), /Linux and macOS/);
    await assert.rejects(restartServices('unknown', f.dependencies), /Usage:/);
    assert.deepEqual(f.calls, []);
  });

  it('prints help and refuses ambiguous command lines without contacting a service manager', () => {
    const env = { ...process.env, LC_ALL: 'en_US.UTF-8', LANG: 'en_US.UTF-8' };
    assert.match(execFileSync(process.execPath, [fileURLToPath(script), '--help'], { encoding: 'utf8', env }), /pnpm run restart/);
    for (const args of [[], ['unknown'], ['node', '--force']]) {
      const result = spawnSync(process.execPath, [fileURLToPath(script), ...args], { encoding: 'utf8', env });
      assert.equal(result.status, 2);
      assert.match(result.stderr, /Usage:/);
    }
  });
});
