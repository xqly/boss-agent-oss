import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { CONFIG_DEFAULTS, ConfigError, findProjectByCwd, validateConfig } from './config.js';

const MINIMAL = {
  projects: [{ name: 'app', cwd: '/srv/app' }],
  connector: { kind: 'some-chat-platform', operatorId: 12345 },
};

describe('validateConfig', () => {
  it('takes the home from BOSS_HOME', () => {
    assert.equal(validateConfig(MINIMAL, { env: { BOSS_HOME: '/state/boss' } }).socketPath, '/state/boss/daemon.sock');
  });

  it('fills in the documented defaults', () => {
    const config = validateConfig(MINIMAL, { env: { BOSS_HOME: '/state/boss' } });
    assert.equal(config.maxWarmSessions, CONFIG_DEFAULTS.maxWarmSessions);
    assert.equal(config.idleTimeoutMs, CONFIG_DEFAULTS.idleTimeoutMs);
    // Parking forever is the default; a hard cap is opt-in (ADR-0004).
    assert.equal(config.approvalHardCapMs, null);
    assert.deepEqual(config.reminderScheduleMs, [3_600_000, 21_600_000, 86_400_000]);
    assert.equal(config.socketPath, '/state/boss/daemon.sock');
    assert.equal(config.databasePath, '/state/boss/boss.db');
    // The first agent the Leader can run, unless the config names one (ADR-0050).
    assert.equal(config.agent.kind, 'auto');
    assert.equal(config.agent.titleTasks, true, "tasks Boss Agent starts are named by their agent's own titler (ADR-0021)");
    assert.equal(config.language, null);
  });

  it('offers Shells to the Hub unless the Operator turns them off (ADR-0024)', () => {
    assert.equal(validateConfig(MINIMAL, { env: {} }).shells, true);
    assert.equal(validateConfig({ ...MINIMAL, shells: false }, { env: {} }).shells, false);
    assert.throws(() => validateConfig({ ...MINIMAL, shells: 'off' }, { env: {} }),
      (error: unknown) => error instanceof ConfigError && error.problems.includes('shells must be true or false'));
  });

  it('lets the Operator turn task titles off, and refuses a value that is not a switch', () => {
    assert.equal(validateConfig({ ...MINIMAL, agent: { titleTasks: false } }, { env: {} }).agent.titleTasks, false);
    assert.throws(() => validateConfig({ ...MINIMAL, agent: { titleTasks: 'no' } }, { env: {} }),
      (error: unknown) => error instanceof ConfigError && error.problems.includes('agent.titleTasks must be true or false'));
  });

  it('passes the connector section through without understanding it', () => {
    // The moment the Daemon's config loader understood a field in here, ADR-0001
    // would be broken by the config loader.
    const config = validateConfig(
      { ...MINIMAL, connector: { kind: 'some-chat-platform', tokenPath: '/t', somethingNew: { deep: [1, 2] } } },
      {},
    );
    assert.deepEqual(config.connector, { kind: 'some-chat-platform', tokenPath: '/t', somethingNew: { deep: [1, 2] } });
  });

  it('lets a Node answer to a Hub alone, and passes the hub section through', () => {
    const config = validateConfig(
      { projects: MINIMAL.projects, hub: { url: 'wss://hub.example', tokenPath: '/t', later: { x: 1 } } },
      {},
    );
    assert.equal(config.connector, null);
    assert.deepEqual(config.hub, { url: 'wss://hub.example', tokenPath: '/t', later: { x: 1 } });
    assert.equal(validateConfig(MINIMAL, {}).hub, null);
  });

  it('refuses a Node with neither a Connector nor a Hub, since nobody could answer it', () => {
    assert.throws(() => validateConfig({ projects: MINIMAL.projects }, {}), /connector must be an object.*or configure a hub/);
    assert.throws(() => validateConfig({ ...MINIMAL, hub: 'wss://hub' }, {}), /hub must be an object/);
  });

  it('resolves relative paths against the config file', () => {
    const config = validateConfig({ ...MINIMAL, databasePath: 'state/db.sqlite', projects: [{ name: 'a', cwd: 'code/a' }] }, {
      configPath: '/etc/boss/config.json',
    });
    assert.equal(config.databasePath, '/etc/boss/state/db.sqlite');
    assert.equal(config.projects[0]!.cwd, '/etc/boss/code/a');
  });

  it('rejects duplicate Project names', () => {
    assert.throws(
      () => validateConfig({ ...MINIMAL, projects: [{ name: 'a', cwd: '/x' }, { name: 'a', cwd: '/y' }] }, {}),
      /used twice/,
    );
  });
});

describe('project lookup', () => {
  const config = validateConfig(
    {
      ...MINIMAL,
      projects: [
        { name: 'outer', cwd: '/srv/app' },
        { name: 'inner', cwd: '/srv/app/packages/web' },
        { name: 'other', cwd: '/srv/other' },
      ],
    },
    {},
  );

  it('prefers the innermost Project when directories nest', () => {
    // A Terminal-origin Session tells us only its cwd, so this decides which
    // Project it gets attributed to.
    assert.equal(findProjectByCwd(config, '/srv/app/packages/web/src')?.name, 'inner');
    assert.equal(findProjectByCwd(config, '/srv/app/docs')?.name, 'outer');
    assert.equal(findProjectByCwd(config, '/elsewhere')?.name, undefined);
  });

  it('does not match a sibling directory with a shared prefix', () => {
    assert.equal(findProjectByCwd(config, '/srv/app-staging')?.name, undefined);
  });
});
