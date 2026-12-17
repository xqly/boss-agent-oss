import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { terminalRoot } from '@boss/agent-claude';
import { loadConfig, validateConfig } from '@boss/daemon';
import type { Logger, ShellStatus } from '@boss/protocol';
import { ensureTerminalHost, type EnsureTerminalHostOptions } from './terminal-service.js';

/**
 * The gateway installs and starts the terminal host its Shells live in (ADR-0024), and
 * does nothing else: a running host is never restarted, an Operator's disabled or masked
 * unit stays as it is, and only the installed `boss-leader` service ever writes a unit.
 */

const MAIN_PID = 4242;
const CONFIG = { ...validateConfig({ hub: { url: 'https://hub.example' }, projects: [] }, { env: {} }), configPath: '/state/config.json', socketPath: '/state/daemon.sock' };
const showUnit = (unit: string) => `systemctl --user show --property=LoadState --property=UnitFileState --property=ActiveState ${unit}`;
const SHOW_UNIT = showUnit('boss-terminal');
const MUTATING = /^systemctl --user (enable|start|restart|stop|reset-failed|daemon-reload|disable|mask)\b/;

interface Rig {
  options: EnsureTerminalHostOptions;
  commands: string[];
  writes: Array<{ path: string; contents: string }>;
  logs: Array<[string, string]>;
}

/**
 * A Linux Node bound to a Hub whose gateway is the `boss-leader` service. `unit` is what
 * `systemctl show` says of `boss-terminal`; `statuses` are the Shell host's answers in
 * turn, the last one repeating.
 */
function rig(unit: string, statuses: ShellStatus[], overrides: Partial<EnsureTerminalHostOptions> & { fail?: RegExp; mainPid?: string } = {}): Rig {
  const commands: string[] = [];
  const writes: Rig['writes'] = [];
  const logs: Rig['logs'] = [];
  const logger: Logger = {
    debug: (message) => logs.push(['debug', message]),
    info: (message) => logs.push(['info', message]),
    warn: (message) => logs.push(['warn', message]),
    error: (message) => logs.push(['error', message]),
    child: () => logger,
  };
  const answers = [...statuses];
  const { fail, mainPid, ...rest } = overrides;
  const units = { leader: 'boss-leader', terminal: 'boss-terminal' };
  const options: EnsureTerminalHostOptions = {
    config: CONFIG,
    host: { socket: '/state/terminal-x/server.sock', status: async () => (answers.length > 1 ? answers.shift()! : answers[0]!) },
    logger,
    platform: 'linux',
    pid: MAIN_PID,
    env: { INVOCATION_ID: 'invocation', HOME: '/home/fixture' },
    hostRoot: () => terminalRoot('/state/daemon.sock'),
    sleep: async () => {},
    run: async (command, args) => {
      const line = [command, ...args].join(' ');
      commands.push(line);
      if (fail?.test(line)) throw new Error(`${command} failed`);
      if (line === `systemctl --user show --property=MainPID --value ${units.leader}`) return `${mainPid ?? MAIN_PID}\n`;
      if (line === 'flock --version') return 'flock from util-linux 2.39.3\n';
      if (line === showUnit(units.terminal)) return unit;
      return '';
    },
    write: (path, contents) => {
      writes.push({ path, contents });
      return true;
    },
    ...rest,
  };
  return { options, commands, writes, logs };
}

const state = (load: string, file: string, active: string) => `LoadState=${load}\nUnitFileState=${file}\nActiveState=${active}\n`;
const MISSING = state('not-found', '', 'inactive');

describe('the gateway makes sure of the terminal host', () => {
  it('installs, enables and starts a missing unit for the config it runs with', async () => {
    const r = rig(MISSING, ['host_stopped', 'host_stopped', 'ready']);
    assert.equal(await ensureTerminalHost(r.options), 'installed');
    assert.deepEqual(r.commands, [
      'systemctl --user show --property=MainPID --value boss-leader',
      'flock --version',
      SHOW_UNIT,
      // `enable` reloads the user manager itself; no separate daemon-reload.
      'systemctl --user enable --now boss-terminal',
    ]);
    assert.equal(r.writes.length, 1);
    assert.match(r.writes[0]!.path, /\/\.config\/systemd\/user\/boss-terminal\.service$/);
    assert.match(r.writes[0]!.contents, /"terminal" "start" "--config" "\/state\/config\.json"/);
    assert.doesNotMatch(r.writes[0]!.contents, /BOSS_HOME/);
    assert.ok(r.logs.some(([level, message]) => level === 'info' && /installed and started the terminal host/.test(message)), JSON.stringify(r.logs));
  });

  it('keeps a unit file that is already there, and enables it', async () => {
    const r = rig(MISSING, ['host_stopped', 'ready'], { write: () => false });
    assert.equal(await ensureTerminalHost(r.options), 'installed');
    assert.ok(r.commands.includes('systemctl --user enable --now boss-terminal'));
    assert.ok(r.logs.some(([, message]) => /enabled and started the terminal host/.test(message)));
  });

  it('carries BOSS_HOME into the unit as it is, so the host uses the gateway’s directory', async () => {
    const r = rig(MISSING, ['host_stopped', 'ready'], { env: { INVOCATION_ID: 'invocation', HOME: '/home/fixture', BOSS_HOME: '/srv/boss state%1' } });
    assert.equal(await ensureTerminalHost(r.options), 'installed');
    assert.match(r.writes[0]!.contents, /^Environment="BOSS_HOME=\/srv\/boss state%%1"$/m);
  });

  it('checks with the real config that the host would look where the gateway does', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'terminal-service-'));
    const configPath = join(dir, 'config.json');
    writeFileSync(configPath, JSON.stringify({ hub: { url: 'https://hub.example' }, projects: [] }));
    const env = { INVOCATION_ID: 'invocation', HOME: dir, BOSS_HOME: join(dir, 'state') };
    const config = loadConfig(configPath, env);
    const carried = rig(MISSING, ['host_stopped', 'ready'], { config, env, hostRoot: undefined });
    assert.equal(await ensureTerminalHost(carried.options), 'installed');
    // A gateway whose directory came from a variable the unit would not carry.
    const lost = rig(MISSING, ['host_stopped'], { config, env: { INVOCATION_ID: 'invocation', HOME: dir }, hostRoot: undefined });
    assert.equal(await ensureTerminalHost(lost.options), 'failed');
    assert.deepEqual(lost.writes, []);
    assert.ok(!lost.commands.some((line) => MUTATING.test(line)), lost.commands.join('\n'));
    assert.ok(lost.logs.some(([level, message]) => level === 'warn' && /did not install the terminal host/.test(message)));
  });

  it('never restarts a host that is running or starting', async () => {
    for (const active of ['active', 'activating', 'reloading']) {
      const r = rig(state('loaded', 'enabled', active), ['host_stopped', 'ready']);
      assert.equal(await ensureTerminalHost(r.options), 'ready', active);
      assert.deepEqual(r.writes, []);
      assert.ok(!r.commands.some((line) => MUTATING.test(line)), r.commands.join('\n'));
    }
    const silent = rig(state('loaded', 'enabled', 'active'), ['host_stopped'], { readyWithinMs: 2_000 });
    assert.equal(await ensureTerminalHost(silent.options), 'waiting');
    assert.ok(!silent.commands.some((line) => MUTATING.test(line)));
    assert.ok(silent.logs.some(([level, message]) => level === 'warn' && /journalctl --user -u boss-terminal/.test(message)));
  });

  it('starts an enabled host that is not running, clearing a failed one’s start limit first', async () => {
    const inactive = rig(state('loaded', 'enabled', 'inactive'), ['host_stopped', 'ready']);
    assert.equal(await ensureTerminalHost(inactive.options), 'started');
    assert.deepEqual(inactive.commands.filter((line) => MUTATING.test(line)), ['systemctl --user start boss-terminal']);
    const failed = rig(state('loaded', 'enabled', 'failed'), ['host_stopped', 'ready']);
    assert.equal(await ensureTerminalHost(failed.options), 'started');
    assert.deepEqual(failed.commands.filter((line) => MUTATING.test(line)), ['systemctl --user reset-failed boss-terminal', 'systemctl --user start boss-terminal']);
    assert.deepEqual([...inactive.writes, ...failed.writes], []);
  });

  it('leaves a unit the Operator disabled, masked or otherwise set up alone', async () => {
    for (const unit of [
      state('loaded', 'disabled', 'inactive'),
      state('loaded', 'disabled', 'failed'),
      state('loaded', 'linked', 'inactive'),
      state('loaded', 'static', 'inactive'),
      state('loaded', 'enabled', 'deactivating'),
      state('masked', 'masked', 'inactive'),
      state('bad-setting', 'enabled', 'inactive'),
      state('error', '', 'inactive'),
    ]) {
      const r = rig(unit, ['host_stopped']);
      assert.equal(await ensureTerminalHost(r.options), 'left', unit);
      assert.deepEqual(r.writes, [], unit);
      assert.ok(!r.commands.some((line) => MUTATING.test(line)), unit + r.commands.join('\n'));
    }
    const disabled = rig(state('loaded', 'disabled', 'inactive'), ['host_stopped']);
    await ensureTerminalHost(disabled.options);
    assert.ok(disabled.logs.some(([, message]) => /systemctl --user enable --now boss-terminal/.test(message)));
  });

  it('does nothing unless this process is the Boss Agent service of a Hub-bound Linux Node with Shells on', async () => {
    const cases: Array<[string, Partial<EnsureTerminalHostOptions> & { fail?: RegExp; mainPid?: string }]> = [
      ['macOS', { platform: 'darwin' }],
      ['no Hub', { config: { ...CONFIG, hub: null } }],
      ['Shells off', { config: { ...CONFIG, shells: false } }],
      ['no config file', { config: { ...CONFIG, configPath: null } }],
      ['not under systemd', { env: { HOME: '/home/fixture' } }],
      ['another process is the service', { mainPid: '77' }],
      ['no boss-leader service', { mainPid: '0' }],
      ['systemctl unavailable', { fail: /^systemctl/ }],
    ];
    for (const [name, overrides] of cases) {
      const r = rig(MISSING, ['host_stopped'], overrides);
      assert.equal(await ensureTerminalHost(r.options), 'skipped', name);
      assert.deepEqual(r.writes, [], name);
      assert.ok(!r.commands.some((line) => MUTATING.test(line) || line === SHOW_UNIT), name + ': ' + r.commands.join('\n'));
    }
  });

  it('asks nothing of systemd while the host is running, Shells are off or not offered here', async () => {
    for (const status of ['ready', 'disabled', 'unsupported'] as const) {
      const r = rig(MISSING, [status]);
      assert.equal(await ensureTerminalHost(r.options), status === 'ready' ? 'ready' : 'skipped');
      assert.deepEqual(r.commands, [], status);
    }
  });

  it('installs nothing without tmux 3.4 or flock, so the unit never restarts in a loop', async () => {
    const tmux = rig(MISSING, ['tmux_missing']);
    assert.equal(await ensureTerminalHost(tmux.options), 'no_tools');
    assert.deepEqual(tmux.commands, []);
    assert.ok(tmux.logs.some(([level, message]) => level === 'warn' && /tmux 3\.4/.test(message)));
    const flock = rig(MISSING, ['host_stopped'], { fail: /^flock/ });
    assert.equal(await ensureTerminalHost(flock.options), 'no_tools');
    assert.deepEqual(flock.writes, []);
    assert.ok(!flock.commands.some((line) => MUTATING.test(line) || line === SHOW_UNIT));
  });

  it('reports a failed start without throwing, and points at the host’s journal', async () => {
    const r = rig(MISSING, ['host_stopped'], { fail: /enable --now/ });
    assert.equal(await ensureTerminalHost(r.options), 'failed');
    assert.ok(r.logs.some(([level, message]) => level === 'warn' && /journalctl --user -u boss-terminal/.test(message)));
    const silent = rig(MISSING, ['host_stopped'], { readyWithinMs: 1_000 });
    assert.equal(await ensureTerminalHost(silent.options), 'failed');
  });

  it('gives up promptly when the gateway stops while it waits for the host', async () => {
    const controller = new AbortController();
    const r = rig(MISSING, ['host_stopped'], { sleep: undefined, signal: controller.signal, readyWithinMs: 60_000 });
    const started = Date.now();
    setTimeout(() => controller.abort(), 50);
    assert.equal(await ensureTerminalHost(r.options), 'skipped');
    assert.ok(Date.now() - started < 5_000, `took ${Date.now() - started} ms`);
    assert.ok(!r.logs.some(([level]) => level === 'warn'), JSON.stringify(r.logs));
  });
});
