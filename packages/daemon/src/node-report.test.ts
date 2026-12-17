import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { readNodeReport, systemReadings, type SystemReadings } from './node-report.js';

const machine: SystemReadings = {
  hostname: () => 'edge',
  platform: () => 'linux',
  release: () => '6.12.107+deb13-amd64',
  arch: () => 'x64',
  uptime: () => 3600.4,
  loadavg: () => [0.123, 0.456, 0.789],
  cpus: () => [{}, {}],
  totalmem: () => 2_000_000_000,
  availablemem: () => 500_000_000,
  homedir: () => '/root',
  statfs: () => ({ bsize: 4096, blocks: 1000, bavail: 250 }),
};

describe('readNodeReport', () => {
  it('says what the machine, its Daemon and its agents are, and how much room is left', async () => {
    const report = await readNodeReport({
      version: '0.1.0',
      startedAt: 42,
      system: machine,
      now: () => 99,
      describeAgents: async () => [{ kind: 'claude', bin: 'claude', available: true, version: '2.1.283 (Claude Code)', error: null, checked_at: 1 }],
    });
    assert.deepEqual(report, {
      sampled_at: 99,
      host: { hostname: 'edge', platform: 'linux', release: '6.12.107+deb13-amd64', arch: 'x64', uptime_s: 3600 },
      daemon: { version: '0.1.0', started_at: 42, runtime: process.versions.node },
      agents: [{ kind: 'claude', bin: 'claude', available: true, version: '2.1.283 (Claude Code)', error: null, checked_at: 1 }],
      resources: {
        load: [0.12, 0.46, 0.79],
        cpus: 2,
        memory: { total: 2_000_000_000, available: 500_000_000 },
        disk: { path: '/root', total: 4_096_000, free: 1_024_000 },
      },
    });
  });

  it('says nothing it cannot read rather than guessing', async () => {
    const report = await readNodeReport({
      version: '0.1.0',
      startedAt: 0,
      system: { ...machine, platform: () => 'win32', loadavg: () => [0, 0, 0], totalmem: () => 0, statfs: () => null },
      describeAgents: async () => {
        throw new Error('no agents today');
      },
    });
    assert.deepEqual([report.resources.load, report.resources.memory, report.resources.disk, report.agents], [null, null, null, []]);
  });

  it('reads this machine', async () => {
    const report = await readNodeReport({ version: 'test', startedAt: 0, system: systemReadings });
    assert.ok(report.host.hostname.length > 0);
    assert.ok(report.resources.cpus >= 1);
    assert.ok(report.resources.memory && report.resources.memory.available <= report.resources.memory.total);
    assert.ok(report.host.os_name);
    assert.equal(report.daemon.pid, process.pid);
    assert.ok(report.daemon.memory && report.daemon.memory.rss > 0);
    assert.ok(Array.isArray(report.network));
  });
});
