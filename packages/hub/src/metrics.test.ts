import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import Database from 'better-sqlite3';
import { readSystemReport, type SystemReport } from '@boss/protocol';
import { HubMetrics } from './hub-metrics.js';
import { METRIC_INTERVAL_MS, METRIC_RETENTION_MS, metricHistory, type MetricSample } from './metrics.js';
import { HubStore } from './store.js';
import { silent } from './test-harness.js';

const minute = METRIC_INTERVAL_MS;

function sample(at: number, cpu: number | null = 0.25, overrides: Partial<MetricSample> = {}): MetricSample {
  return {
    received_at: at, sampled_at: at - 1000, cpu_usage: cpu, cpu_sample_ms: minute,
    memory_total: 100, memory_available: 25, disk_total: 200, disk_free: 100,
    ...overrides,
  };
}

describe('resource history', () => {

  it('returns minute points for an hour, and mean/peak aggregates for longer views', () => {
    const readings = [sample(minute, 0), sample(2 * minute, 1), sample(3 * minute, 0.5)];
    assert.equal(metricHistory(readings, '1h', 4 * minute).points.length, 3);
    const history = metricHistory(readings, '24h', 4 * minute);
    assert.equal(history.sample_interval_ms, minute);
    assert.equal(history.interval_ms, 5 * minute);
    assert.equal(history.points.length, 1);
    assert.deepEqual(history.points[0], {
      at: minute, until: 3 * minute, sampled_at: 3 * minute - 1000, samples: 3, break_before: false,
      cpu: { mean: 0.5, peak: 1 }, memory: { mean: 0.75, peak: 0.75 }, disk: { mean: 0.5, peak: 0.5 },
    });
    assert.equal(metricHistory(readings, '7d', 4 * minute).interval_ms, 30 * minute);
  });

  it('splits an aggregate at a missing minute and at unavailable individual readings', () => {
    const history = metricHistory([
      sample(0), sample(minute), sample(3 * minute),
      sample(4 * minute, null), sample(5 * minute),
      sample(6 * minute, 0.5, { memory_total: 0, disk_free: 300 }),
    ], '7d', 7 * minute);
    assert.deepEqual(history.points.map((point) => [point.at, point.samples, point.break_before]), [
      [0, 2, false], [3 * minute, 1, true], [4 * minute, 1, false], [5 * minute, 1, false], [6 * minute, 1, false],
    ]);
    assert.equal(history.points[2]!.cpu, null);
    assert.equal(history.points[4]!.memory, null);
    assert.equal(history.points[4]!.disk, null);
  });
});

describe('resource history persistence', () => {
  it('migrates a v5 database without changing accounts, reports, feed or upstream state', () => {
    const path = join(mkdtempSync(join(tmpdir(), 'boss-metrics-migration-')), 'hub.db');
    const original = new HubStore(path);
    const user = original.addUser({ username: 'ann', role: 'user', passwordHash: 'hash' });
    original.addNode('alpha', user.id, 'token-hash');
    original.addSignIn('signin', user.id, Number.MAX_SAFE_INTEGER);
    original.saveNodeReport('alpha', '{"report":"kept"}');
    original.keyValueStore(user.id, 'test').set('cursor', '5');
    original.saveFeedFrame({ seq: 1, owner_id: user.id, frame: '{"event":"kept"}' }, 10);
    original.close();
    const v5 = new Database(path);
    v5.exec('DROP TABLE session_pins; DROP TABLE assistant_usage; DROP TABLE assistant_prices; DROP TABLE assistant_settings; DROP TABLE assistant_files; DROP TABLE project_knowledge; DROP TABLE todo_links; DROP TABLE todo_steps; DROP TABLE assistant_cards; DROP TABLE assistant_entries; DROP TABLE todos; DROP TABLE session_reads; DROP TABLE resource_samples; DROP TABLE node_updates; DROP TABLE hub_commands; DROP TABLE execution_receipts; ALTER TABLE node_status DROP COLUMN build; ALTER TABLE users DROP COLUMN notifications_off; ALTER TABLE users DROP COLUMN can_update; ALTER TABLE users DROP COLUMN auto_update_since; ALTER TABLE users DROP COLUMN activity_off; ALTER TABLE users DROP COLUMN agent_updates; ALTER TABLE nodes DROP COLUMN auto_update_build');
    v5.pragma('user_version = 5');
    v5.close();
    const migrated = new HubStore(path);
    try {
      assert.equal(migrated.schemaVersion, 25);
      assert.equal(migrated.user(user.id)?.password_hash, 'hash');
      assert.equal(migrated.signedIn('signin')?.user.id, user.id);
      assert.equal(migrated.nodeStatus('alpha')?.report, '{"report":"kept"}');
      assert.equal(migrated.keyValueStore(user.id, 'test').get('cursor'), '5');
      assert.equal(migrated.loadFeed(10).frames[0]!.frame, '{"event":"kept"}');
      assert.deepEqual(migrated.metricSamples(null, null, 0, 10), []);
    } finally {
      migrated.close();
    }
  });

  it('persists history through restart and never mixes Hub and Node samples', () => {
    const path = join(mkdtempSync(join(tmpdir(), 'boss-metrics-restart-')), 'hub.db');
    const first = new HubStore(path);
    const user = first.addUser({ username: 'ann', role: 'user', passwordHash: 'hash' });
    const node = first.addNode('alpha', user.id, 'hash');
    first.saveNodeMetric(node, sample(minute));
    first.saveHubMetric(sample(minute, 0.75));
    first.close();
    const next = new HubStore(path);
    try {
      assert.equal(next.metricSamples('alpha', user.id, 0, 2 * minute)[0]!.cpu_usage, 0.25);
      assert.equal(next.metricSamples(null, null, 0, 2 * minute)[0]!.cpu_usage, 0.75);
      assert.equal(next.metricSamples('alpha', 'someone-else', 0, 2 * minute).length, 0);
      assert.equal(next.saveNodeMetric(node, sample(minute, 1)), false, 'duplicate receipt is ignored');
    } finally {
      next.close();
    }
  });

  it('deletes a removed enrolment and rejects its delayed writes after name reuse or rotation', () => {
    const store = new HubStore(':memory:');
    try {
      const ann = store.addUser({ username: 'ann', role: 'user', passwordHash: 'x' }).id;
      const bob = store.addUser({ username: 'bob', role: 'user', passwordHash: 'x' }).id;
      const old = store.addNode('alpha', ann, 'old');
      store.saveNodeMetric(old, sample(0));
      store.removeNode('alpha');
      const current = store.addNode('alpha', bob, 'current');
      assert.equal(store.saveNodeMetric(old, sample(minute)), false);
      store.saveNodeReport('alpha', '{"private":"old"}', minute, { owner: ann, tokenHash: 'old' });
      assert.equal(store.nodeStatus('alpha'), null);
      assert.deepEqual(store.metricSamples('alpha', ann, 0, 2 * minute), []);
      assert.deepEqual(store.metricSamples('alpha', bob, 0, 2 * minute), []);
      assert.ok(store.saveNodeMetric(current, sample(minute)));
      store.rotateNodeToken('alpha', 'rotated');
      assert.equal(store.saveNodeMetric(current, sample(2 * minute)), false);
    } finally {
      store.close();
    }
  });

  it('prunes both Hub and Node samples after seven days, keeping the boundary', () => {
    const store = new HubStore(':memory:');
    try {
      const owner = store.addUser({ username: 'ann', role: 'user', passwordHash: 'x' }).id;
      const node = store.addNode('alpha', owner, 'hash');
      for (const at of [0, minute, 2 * minute]) {
        store.saveNodeMetric(node, sample(at));
        store.saveHubMetric(sample(at));
      }
      store.pruneMetrics(METRIC_RETENTION_MS + minute);
      // Query with the old clock to check physical deletion, beyond the read filter.
      assert.deepEqual(store.metricSamples(null, null, 0, 3 * minute).map((row) => row.received_at), [minute, 2 * minute]);
      assert.deepEqual(store.metricSamples('alpha', owner, 0, 3 * minute).map((row) => row.received_at), [minute, 2 * minute]);
    } finally {
      store.close();
    }
  });
});

describe('Hub resource collection', () => {
  it('keeps the last report on failure, resumes, prunes at startup and hourly, and stops its timer', () => {
    const store = new HubStore(':memory:');
    let now = METRIC_RETENTION_MS + minute;
    let fail = false;
    let reads = 0;
    const initial = readSystemReport({ version: 'test', startedAt: 1 });
    let report: SystemReport = initial;
    store.saveHubMetric(sample(0));
    const metrics = new HubMetrics({
      store, logger: silent, version: 'test', startedAt: 1, now: () => now,
      read: () => {
        reads++;
        if (fail) throw new Error('reading failed');
        return report;
      },
    });
    try {
      metrics.start();
      metrics.start();
      assert.equal(reads, 1, 'opening twice starts only one sampler');
      assert.deepEqual(store.metricSamples(null, null, 0, minute), []);
      assert.equal(metrics.current.report?.service.pid, process.pid);
      now += minute;
      fail = true;
      metrics.sample();
      assert.equal(metrics.current.collection_failed, true);
      assert.equal(metrics.current.report, initial);
      assert.equal(metrics.current.report_at, now - minute);
      assert.equal(store.metricSamples(null, null, now - minute, now).length, 1, 'a failure is not a repeated old sample');
      now += minute;
      fail = false;
      report = { ...initial, sampled_at: now };
      metrics.sample();
      assert.equal(metrics.current.collection_failed, false);
      assert.equal(metrics.current.report_at, now);
      store.saveHubMetric(sample(0));
      now += 60 * minute;
      metrics.sample();
      assert.deepEqual(store.metricSamples(null, null, 0, minute), [], 'hourly pruning removes expired rows');
      metrics.stop();
      metrics.stop();
    } finally {
      metrics.stop();
      store.close();
    }
  });
});
