import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { loadConfig } from '@boss/daemon';
import { runInit } from './init.js';

/**
 * `boss init --hub`: a Node that delegates messaging to its Hub. What
 * it writes must be a config the Daemon then accepts.
 */

function home(): { env: NodeJS.ProcessEnv; configPath: string; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), 'boss-init-'));
  return { env: { BOSS_HOME: dir }, configPath: join(dir, 'config.json'), dir };
}

const written = (path: string) => JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;

describe('boss init --hq', () => {
  it('writes a Node whose only upstream is the Hub', () => {
    const { env, configPath, dir } = home();
    const result = runInit({ configPath, env, hubUrl: 'ws://127.0.0.1:7878', projectCwd: dir, projectName: 'p' });
    assert.equal(result.created, true);
    assert.equal(result.connector, null);
    assert.deepEqual(result.secretPaths, [join(dir, 'hub-node.token')]);
    const config = written(configPath);
    assert.equal(config.connector, undefined);
    assert.deepEqual(config.hub, { url: 'ws://127.0.0.1:7878', tokenPath: join(dir, 'hub-node.token') });
    assert.match(result.nextSteps[0]!, /boss hq add-leader/);
    assert.ok(result.nextSteps.some((step) => step.includes('Configure IM on HQ')));
    assert.equal(result.hubSnippet !== null, true);
    // And the Daemon takes it: a hub section is enough of an upstream.
    const parsed = loadConfig(configPath, env);
    assert.equal(parsed.connector, null);
    assert.ok(parsed.hub);
  });

  it('uses only the Hub even when a local connector flag is also supplied', () => {
    const { env, configPath, dir } = home();
    const result = runInit({ configPath, env, hubUrl: 'wss://hub.example.com', connector: 'feishu', projectCwd: dir });
    assert.equal(result.connector, null);
    assert.deepEqual(result.secretPaths, [join(dir, 'hub-node.token')]);
    const config = written(configPath);
    assert.equal(config.connector, undefined);
    assert.equal((config.hub as Record<string, unknown>).url, 'wss://hub.example.com');
    assert.equal(result.nextSteps.filter((step) => step === 'boss start').length, 1);
    assert.equal(result.nextSteps.filter((step) => step === 'boss doctor').length, 1);
    const enrol = result.nextSteps.findIndex((step) => step.includes('boss hq add-leader'));
    assert.ok(enrol >= 0 && enrol < result.nextSteps.indexOf('boss start'), 'enrol before starting');
    assert.equal(result.nextSteps.some((step) => /Feishu|card\.action|App ID/.test(step)), false);
  });

  it('offers the hub section for an existing config instead of overwriting it', () => {
    const { env, configPath } = home();
    writeFileSync(configPath, '{"mine": true}\n');
    const result = runInit({ configPath, env, hubUrl: 'ws://localhost:7878' });
    assert.equal(result.created, false);
    assert.equal(readFileSync(configPath, 'utf8'), '{"mine": true}\n');
    assert.deepEqual(JSON.parse(result.hubSnippet!), { hub: { url: 'ws://localhost:7878', tokenPath: join(env.BOSS_HOME!, 'hub-node.token') } });
  });

  it('refuses plain text to another machine before writing anything', () => {
    const { env, configPath } = home();
    assert.throws(() => runInit({ configPath, env, hubUrl: 'ws://hub.example.com:7878' }), /in the clear/);
    assert.throws(() => readFileSync(configPath), 'nothing was written');
  });
});
