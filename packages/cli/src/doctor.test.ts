import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { generateToken } from '@boss/hub';
import { declaredServicePath, findOnPath, runDoctor, shellsCheck, supervisedAgentCheck, type Check } from './doctor.js';
import { validateConfig } from '@boss/daemon';
import type { ShellStatus } from '@boss/protocol';

/**
 * `boss doctor` is the surface an Operator stares at while setting Boss Agent up, so a
 * green tick it has not earned is worse here than anywhere else in the codebase.
 *
 * These tests cover the bot token specifically, because an unfilled token file is
 * the *normal* state between `boss init` and the first `boss start`, and the check
 * used to report `ok` for it — it only stat-ed the file's mode and never looked
 * inside. Everything about a token being unusable is a warning rather than a
 * failure: nothing is broken, there is just nothing there yet.
 *
 * Nothing here touches the network (`offline: true`) or needs a real token.
 */

/** Shaped like a Bot API token so the shape warning stays out of the way. Not one. */
const NOT_A_REAL_TOKEN = '123456789:NotARealTokenPlaceholderXYZ_-1';

interface Fixture {
  configPath: string;
  tokenPath: string;
  dir: string;
}

function fixture(token: string, mode = 0o600): Fixture {
  const home = mkdtempSync(join(tmpdir(), 'boss-doctor-'));
  const tokenPath = join(home, 'telegram.token');
  writeFileSync(tokenPath, token);
  chmodSync(tokenPath, mode);

  const configPath = join(home, 'config.json');
  writeFileSync(
    configPath,
    JSON.stringify({
      socketPath: join(home, 'daemon.sock'),
      databasePath: join(home, 'boss.db'),
      auditLogPath: join(home, 'hook-audit.log'),
      projects: [{ name: 'doctored', cwd: home }],
      connector: { kind: 'telegram', tokenPath, operatorId: 123456789 },
    }),
  );
  return { configPath, tokenPath, dir: home };
}

async function tokenCheck(f: Fixture): Promise<Check | undefined> {
  const checks = await runDoctor({ configPath: f.configPath, dir: f.dir, offline: true });
  return checks.find((check) => check.name === 'bot token');
}

describe('doctor: the bot token', () => {
  it('warns that an empty token file is empty, rather than ticking it', async () => {
    const check = await tokenCheck(fixture(''));
    assert.equal(check?.status, 'warn');
    assert.match(check.detail, /empty/);
    // The fix is in the message: this is read by someone who is mid-setup.
    assert.match(check.detail, /BotFather/);
  });

  it('accepts a filled token file at mode 0600', async () => {
    const check = await tokenCheck(fixture(`${NOT_A_REAL_TOKEN}\n`));
    assert.equal(check?.status, 'ok');
    assert.match(check.detail, /600/);
  });

  it('warns about a token other users can read', async () => {
    const check = await tokenCheck(fixture(`${NOT_A_REAL_TOKEN}\n`, 0o644));
    assert.equal(check?.status, 'warn');
    assert.match(check.detail, /mode 644/);
    assert.match(check.detail, /chmod 600/);
  });

  it('fails the whole connector when the token file is missing, not just the token', async () => {
    // Deliberately different from empty: a path that is not there at all is a
    // mistake in the config, and nothing downstream of it can be checked.
    const f = fixture('');
    writeFileSync(
      f.configPath,
      JSON.stringify({
        socketPath: join(f.dir, 'daemon.sock'),
        databasePath: join(f.dir, 'boss.db'),
        projects: [{ name: 'doctored', cwd: f.dir }],
        connector: { kind: 'telegram', tokenPath: join(f.dir, 'absent.token'), operatorId: 1 },
      }),
    );
    const checks = await runDoctor({ configPath: f.configPath, dir: f.dir, offline: true });
    assert.equal(checks.find((check) => check.name === 'bot token'), undefined);
    const connector = checks.find((check) => check.name === 'connector');
    assert.equal(connector?.status, 'fail');
    assert.match(connector.detail, /cannot read the bot token/);
  });
});

/**
 * The same "no unearned green tick" applies to the other platforms' credentials: an
 * app/client secret is a file, and the state between `boss init` and the first
 * `boss start` is an empty one — a warning, not a pass. Nothing here touches the
 * network (`offline: true`).
 */
function credentialFixture(connector: Record<string, unknown>, secretFile: string, secret: string, mode: number): Fixture {
  const home = mkdtempSync(join(tmpdir(), 'boss-doctor-'));
  const secretPath = join(home, secretFile);
  writeFileSync(secretPath, secret);
  chmodSync(secretPath, mode);
  const configPath = join(home, 'config.json');
  writeFileSync(
    configPath,
    JSON.stringify({
      socketPath: join(home, 'daemon.sock'),
      databasePath: join(home, 'boss.db'),
      auditLogPath: join(home, 'hook-audit.log'),
      projects: [{ name: 'doctored', cwd: home }],
      connector: { ...connector, secretPath },
    }),
  );
  return { configPath, tokenPath: secretPath, dir: home };
}

// `null` is the "no Operator pinned" case, not `undefined`: passing `undefined` for a
// defaulted parameter uses the default, which would silently pin one.
function feishuFixture(secret: string, mode = 0o600, operatorOpenId: string | null = 'ou_operator'): Fixture {
  const home = mkdtempSync(join(tmpdir(), 'boss-doctor-'));
  const appSecretPath = join(home, 'feishu.secret');
  writeFileSync(appSecretPath, secret);
  chmodSync(appSecretPath, mode);
  const configPath = join(home, 'config.json');
  writeFileSync(
    configPath,
    JSON.stringify({
      socketPath: join(home, 'daemon.sock'),
      databasePath: join(home, 'boss.db'),
      auditLogPath: join(home, 'hook-audit.log'),
      projects: [{ name: 'doctored', cwd: home }],
      connector: { kind: 'feishu', appId: 'cli_test', appSecretPath, ...(operatorOpenId === null ? {} : { operatorOpenId }) },
    }),
  );
  return { configPath, tokenPath: appSecretPath, dir: home };
}

function dingtalkFixture(secret: string, mode = 0o600, operatorStaffId: string | null = 'staff_operator'): Fixture {
  const home = mkdtempSync(join(tmpdir(), 'boss-doctor-'));
  const clientSecretPath = join(home, 'dingtalk.secret');
  writeFileSync(clientSecretPath, secret);
  chmodSync(clientSecretPath, mode);
  const configPath = join(home, 'config.json');
  writeFileSync(
    configPath,
    JSON.stringify({
      socketPath: join(home, 'daemon.sock'),
      databasePath: join(home, 'boss.db'),
      auditLogPath: join(home, 'hook-audit.log'),
      projects: [{ name: 'doctored', cwd: home }],
      connector: { kind: 'dingtalk', clientId: 'ding_test', clientSecretPath, ...(operatorStaffId === null ? {} : { operatorStaffId }) },
    }),
  );
  return { configPath, tokenPath: clientSecretPath, dir: home };
}

async function named(f: Fixture, name: string): Promise<Check | undefined> {
  const checks = await runDoctor({ configPath: f.configPath, dir: f.dir, offline: true });
  return checks.find((check) => check.name === name);
}

describe('doctor: the Feishu app secret', () => {
  it('warns that an empty secret file is empty', async () => {
    const check = await named(feishuFixture(''), 'app secret');
    assert.equal(check?.status, 'warn');
    assert.match(check.detail, /empty/);
  });

  it('accepts a filled secret file at mode 0600', async () => {
    const check = await named(feishuFixture('a-secret\n'), 'app secret');
    assert.equal(check?.status, 'ok');
    assert.match(check.detail, /600/);
  });

  it('warns about a secret other users can read', async () => {
    const check = await named(feishuFixture('a-secret\n', 0o644), 'app secret');
    assert.equal(check?.status, 'warn');
    assert.match(check.detail, /mode 644/);
    assert.match(check.detail, /chmod 600/);
  });

  it('warns when no Operator open_id is pinned', async () => {
    const check = await named(feishuFixture('a-secret\n', 0o600, null), 'operator');
    assert.equal(check?.status, 'warn');
    assert.match(check.detail, /operatorOpenId/);
  });
});

describe('doctor: the DingTalk client secret', () => {

  it('warns when no Operator staff id is pinned', async () => {
    const check = await named(dingtalkFixture('a-secret\n', 0o600, null), 'operator');
    assert.equal(check?.status, 'warn');
    assert.match(check.detail, /operatorStaffId/);
  });
});

describe('doctor: an unimplemented Connector', () => {
  it('fails the connector rather than pretending to check it', async () => {
    const f = credentialFixture({ kind: 'whatsapp' }, 'unused.secret', '', 0o600);
    const check = await named(f, 'connector');
    assert.equal(check?.status, 'fail');
    assert.match(check.detail, /not implemented/);
    assert.match(check.detail, /telegram, feishu and dingtalk/);
  });
});

/**
 * The gap that let a real Node fail every Turn while doctor showed all green.
 *
 * `agentBinaryCheck` runs `agent.bin --version` in doctor's own process, so it
 * inherits the PATH of the shell the Operator typed into. The supervised Daemon
 * does not — it gets the supervisor's PATH, which contains no `~/.local/bin`. With
 * the default `agent.bin` of `"claude"`, doctor ticked the agent green while the
 * Daemon died on every Turn with `spawn claude ENOENT`.
 *
 * These are pure: they assert on unit-file contents rather than the host's PATH, so
 * they say the same thing on a machine where `claude` happens to be installed.
 */
describe('doctor: whether the supervised Daemon could spawn the agent', () => {
  const systemdUnit = (path: string | null) =>
    ({
      kind: 'systemd' as const,
      path: '/home/op/.config/systemd/user/boss-leader.service',
      contents: ['[Service]', 'ExecStart=/usr/bin/node main.js start', ...(path === null ? [] : [`Environment=PATH=${path}`])].join('\n'),
    });

  it('fails when the unit declares no PATH at all, which was the shipped state', () => {
    const check = supervisedAgentCheck('claude', systemdUnit(null), '/home/op');
    assert.equal(check?.status, 'fail');
    assert.match(check.detail, /spawn claude ENOENT/);
    assert.match(check.detail, /declares no PATH at all/);
  });

  it('fails when the unit declares a PATH that omits where the agent lives', () => {
    const check = supervisedAgentCheck('claude', systemdUnit('/usr/local/bin:/usr/bin'), '/home/op');
    assert.equal(check?.status, 'fail');
    // The remedy must be in the message: this is read by someone whose Turns fail.
    assert.match(check.detail, /absolute path|service --install/);
  });

  it('says nothing when agent.bin is absolute, because PATH cannot matter', () => {
    assert.equal(supervisedAgentCheck('/opt/claude/bin/claude', systemdUnit(null), '/home/op'), null);
  });

  it('reads a PATH out of both unit formats, and takes the last systemd wins', () => {
    assert.equal(declaredServicePath('Environment=PATH=/a\nEnvironment=PATH=/b', 'systemd'), '/b');
    assert.equal(declaredServicePath('<key>PATH</key><string>/x:/y</string>', 'launchd'), '/x:/y');
    assert.equal(declaredServicePath('[Service]\nExecStart=/bin/true', 'systemd'), null);
    assert.equal(declaredServicePath('<dict></dict>', 'launchd'), null);
  });

  it('resolves a bare name the way execvp would, and only if executable', () => {
    const dir = mkdtempSync(join(tmpdir(), 'boss-path-'));
    const bin = join(dir, 'pretend-agent');
    writeFileSync(bin, '#!/bin/sh\n');
    assert.equal(findOnPath('pretend-agent', dir), null, 'a non-executable file is not spawnable');
    chmodSync(bin, 0o755);
    assert.equal(findOnPath('pretend-agent', dir), bin);
    assert.equal(findOnPath('pretend-agent', `/nonexistent:${dir}`), bin, 'a missing entry must not stop the search');
  });
});

describe('doctor: a Node that joins a Hub', () => {
  function hubFixture(token: string | null, mode = 0o600): { configPath: string; dir: string } {
    const home = mkdtempSync(join(tmpdir(), 'boss-doctor-hub-'));
    const tokenPath = join(home, 'hub-node.token');
    if (token !== null) {
      writeFileSync(tokenPath, token);
      chmodSync(tokenPath, mode);
    }
    const configPath = join(home, 'config.json');
    writeFileSync(
      configPath,
      JSON.stringify({
        socketPath: join(home, 'daemon.sock'),
        databasePath: join(home, 'boss.db'),
        auditLogPath: join(home, 'hook-audit.log'),
        projects: [{ name: 'doctored', cwd: home }],
        hub: { url: 'ws://127.0.0.1:7878', tokenPath },
      }),
    );
    return { configPath, dir: home };
  }

  async function checks(f: { configPath: string; dir: string }): Promise<Map<string, Check>> {
    const all = await runDoctor({ configPath: f.configPath, dir: f.dir, offline: true });
    return new Map(all.map((check) => [check.name, check]));
  }

  it('fails the hub when the Node token file is missing', async () => {
    const found = await checks(hubFixture(null));
    assert.equal(found.get('hub')?.status, 'fail');
    assert.equal(found.has('hub token'), false);
  });

  it('accepts a Node token at mode 0600, and skips the Hub itself offline', async () => {
    const found = await checks(hubFixture(`${generateToken('node')}\n`));
    assert.equal(found.get('hub token')?.status, 'ok');
    assert.match(found.get('hub token')!.detail, /600/);
    assert.equal(found.get('hub url')?.status, 'ok');
    assert.deepEqual(found.get('hub'), { name: 'hub', status: 'warn', detail: 'skipped (--offline)' });
  });

  it('warns about a Node token other users can read', async () => {
    const found = await checks(hubFixture(`${generateToken('node')}\n`, 0o644));
    assert.equal(found.get('hub token')?.status, 'warn');
    assert.match(found.get('hub token')!.detail, /chmod 600/);
  });

  it('does not ask for a Connector the Node does not have', async () => {
    const found = await checks(hubFixture(`${generateToken('node')}\n`));
    assert.equal(found.get('connector')?.status, 'ok');
    assert.match(found.get('connector')!.detail, /bound to an HQ/);
    assert.equal(found.has('bot token'), false);
  });

  it('skips a bound Node’s obsolete local Connector and its missing credential', async () => {
    const fixture = hubFixture(`${generateToken('node')}\n`);
    const raw = JSON.parse(readFileSync(fixture.configPath, 'utf8'));
    raw.connector = { kind: 'feishu', appSecretPath: 'missing.secret' };
    writeFileSync(fixture.configPath, JSON.stringify(raw));
    const found = await checks(fixture);
    assert.equal(found.get('connector')?.status, 'ok');
    assert.equal(found.has('app secret'), false);
    assert.equal(found.get('hub token')?.status, 'ok');
  });
});

describe('doctor: Shells', () => {
  it('says whether the Hub can open Shells here, and never fails a Node over them', async () => {
    const config = validateConfig({ hub: { url: 'https://hub.example' }, projects: [] }, { env: {} });
    const seen = new Map<ShellStatus, Check>();
    for (const status of ['ready', 'disabled', 'unsupported', 'tmux_missing', 'host_stopped'] as const) {
      seen.set(status, await shellsCheck(config, { socket: '/state/terminal-x/server.sock', status: async () => status }));
    }
    assert.deepEqual([...seen.values()].map((check) => check.status), ['ok', 'ok', 'ok', 'warn', 'warn']);
    assert.match(seen.get('ready')!.detail, /terminal-x\/server\.sock/);
    assert.match(seen.get('disabled')!.detail, /"shells": false/);
    assert.match(seen.get('host_stopped')!.detail, /boss service --terminal --install/);
    assert.match(seen.get('host_stopped')!.detail, /enable --now boss-terminal/);
    assert.match(seen.get('tmux_missing')!.detail, /tmux 3\.4/);
  });
});
