import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { runService } from './service.js';

/**
 * The unit files, and the one property that is not cosmetic: a supervised Daemon
 * must be able to find the agent.
 *
 * `agent.bin` defaults to the bare name `claude`, resolved through `PATH`. Neither
 * supervisor passes the login shell's `PATH`, and neither default contains
 * `~/.local/bin`, which is where Claude Code installs itself. The symptom is
 * `spawn claude ENOENT` from a Daemon that `doctor` has just called healthy.
 */

/** The PATH the generated unit will actually run with. */
function pathFrom(target: 'linux' | 'darwin'): string {
  const { contents } = runService({ platform: target });
  const value =
    target === 'linux'
      ? contents
          .split('\n')
          .find((line) => line.startsWith('Environment=PATH='))
          ?.slice('Environment=PATH='.length)
      : contents.match(/<key>PATH<\/key><string>([^<]*)<\/string>/)?.[1];
  assert.ok(value, `${target} unit sets no PATH; without it the agent is unspawnable`);
  return value;
}

describe('service unit files', () => {
  it('carries explicit native homes into the gateway, Runtime and Hub without copying provider secrets', () => {
    const env = { BOSS_HOME: '/srv/boss state%h', CODEX_HOME: '/srv/codex & local', CLAUDE_CONFIG_DIR: '/srv/claude', OPENAI_API_KEY: 'must-not-copy' };
    for (const platform of ['linux', 'darwin'] as const) {
      for (const options of [{}, { runtime: true }, { hub: true }]) {
        const { contents } = runService({ ...options, platform, env });
        assert.ok(contents.includes('BOSS_HOME'));
        assert.ok(contents.includes('CLAUDE_CONFIG_DIR'));
        assert.ok(contents.includes('CODEX_HOME'));
        assert.doesNotMatch(contents, /must-not-copy|OPENAI_API_KEY/);
        if (platform === 'linux') assert.match(contents, /Environment="BOSS_HOME=\/srv\/boss state%%h"/);
        else assert.match(contents, /\/srv\/codex &amp; local/);
      }
    }
  });

  it('gives systemd a PATH that contains ~/.local/bin', () => {
    const { kind } = runService({ platform: 'linux' });
    assert.equal(kind, 'systemd');
    const path = pathFrom('linux');
    assert.match(path, /%h\/\.local\/bin/, 'PATH must contain ~/.local/bin, where Claude Code installs itself');
    assert.match(path, /\/usr\/bin/, 'PATH must keep the system directories');
  });

  it('gives launchd a PATH that contains ~/.local/bin and Homebrew', () => {
    const { kind, contents } = runService({ platform: 'darwin' });
    assert.equal(kind, 'launchd');
    assert.match(contents, /<key>EnvironmentVariables<\/key>/);
    const path = pathFrom('darwin');
    assert.ok(path.split(':').includes(`${homedir()}/.local/bin`), `~/.local/bin missing from ${path}`);
    // launchd cannot expand `%h`, so the home directory must already be literal.
    assert.doesNotMatch(path, /%h/, 'launchd does not expand systemd specifiers');
    assert.ok(path.split(':').includes('/opt/homebrew/bin'), `Homebrew missing from ${path}`);
  });

  it('keeps ~/.local/bin ahead of the system directories, and lists each once', () => {
    for (const target of ['linux', 'darwin'] as const) {
      const entries = pathFrom(target).split(':');
      assert.deepEqual([...new Set(entries)], entries, `${target} PATH repeats an entry`);
      const local = entries.findIndex((entry) => entry.endsWith('/.local/bin'));
      assert.ok(local >= 0 && local < entries.indexOf('/usr/bin'), `${target} must prefer ~/.local/bin`);
    }
  });

  it('writes a systemd unit that systemd itself accepts', () => {
    // systemd-analyze is the only judge of unit syntax that matters. Where it is
    // absent, skip rather than assert against our own idea of the grammar.
    let verifier: string;
    try {
      verifier = execFileSync('sh', ['-c', 'command -v systemd-analyze'], { encoding: 'utf8' }).trim();
    } catch {
      return;
    }
    const unit = join(mkdtempSync(join(tmpdir(), 'boss-unit-')), 'boss-leader.service');
    writeFileSync(unit, runService({ platform: 'linux' }).contents);
    // `verify` writes complaints to stderr and may still exit 0, so capture both.
    let report: string;
    try {
      report = execFileSync(verifier, ['verify', '--user', unit], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (error) {
      const failure = error as { stdout?: string; stderr?: string };
      report = `${failure.stdout ?? ''}${failure.stderr ?? ''}`;
    }
    assert.doesNotMatch(report, /Unknown (key|section|lvalue)/i, report);
  });

  it('keeps the Desk, the terminal host and the Leader running when the kernel kills one of their processes', () => {
    // systemd's default OOMPolicy=stop ended every intern's work when one intern's test ran away.
    for (const options of [{ runtime: true }, { terminal: true }, {}]) {
      const { contents } = runService({ ...options, platform: 'linux' });
      assert.match(contents, /^OOMPolicy=continue$/m, contents);
      assert.match(contents, /^MemoryMax=\d+%$/m, contents);
    }
  });
});

describe('service unit files for the Hub', () => {
  it('runs `hq start` under its own systemd unit', () => {
    const result = runService({ platform: 'linux', hub: true, configPath: '/etc/boss/hub.json' });
    assert.equal(result.kind, 'systemd');
    assert.ok(result.path.endsWith('/systemd/user/boss-hq.service'), result.path);
    const exec = result.contents.split('\n').find((line) => line.startsWith('ExecStart='));
    assert.match(exec ?? '', / hq start --config \/etc\/boss\/hub\.json$/);
    assert.ok(result.instructions.includes('systemctl --user enable --now boss-hq'));
    assert.match(result.contents, /Environment=PATH=%h\/\.local\/share\/boss-tools\/bin:/, 'HQ maintenance uses the prepared toolchain');
  });

  it('runs `hq start` under its own launchd label', () => {
    const result = runService({ platform: 'darwin', hub: true });
    assert.equal(result.kind, 'launchd');
    assert.match(result.contents, /<key>Label<\/key><string>dev\.boss\.hq<\/string>/);
    assert.match(result.contents, /<string>hq<\/string>\s*<string>start<\/string>/);
    assert.ok(result.path.endsWith('/LaunchAgents/dev.boss.hq.plist'), result.path);
  });

  it('writes a Hub unit that systemd itself accepts', () => {
    let verifier: string;
    try {
      verifier = execFileSync('sh', ['-c', 'command -v systemd-analyze'], { encoding: 'utf8' }).trim();
    } catch {
      return;
    }
    const unit = join(mkdtempSync(join(tmpdir(), 'boss-unit-')), 'boss-hq.service');
    writeFileSync(unit, runService({ platform: 'linux', hub: true }).contents);
    let report: string;
    try {
      report = execFileSync(verifier, ['verify', '--user', unit], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (error) {
      const failure = error as { stdout?: string; stderr?: string };
      report = `${failure.stdout ?? ''}${failure.stderr ?? ''}`;
    }
    assert.doesNotMatch(report, /Unknown (key|section|lvalue)/i, report);
  });
});

describe('service unit file for the terminal host', () => {
  it('starts the host for the given config, and carries BOSS_HOME only when it is set', () => {
    const plain = runService({ platform: 'linux', terminal: true, configPath: '/state/config.json', env: {} });
    assert.ok(plain.path.endsWith('/systemd/user/boss-terminal.service'), plain.path);
    assert.match(plain.contents, /"terminal" "start" "--config" "\/state\/config\.json"$/m);
    assert.doesNotMatch(plain.contents, /BOSS_HOME/);
    // The host's directory follows the socket path, which BOSS_HOME moves; a space and
    // a systemd specifier must survive as they are.
    const moved = runService({ platform: 'linux', terminal: true, env: { BOSS_HOME: '/srv/boss state%h' } });
    assert.match(moved.contents, /^Environment="BOSS_HOME=\/srv\/boss state%%h"$/m);
  });

  it('writes a terminal host unit that systemd itself accepts', () => {
    let verifier: string;
    try {
      verifier = execFileSync('sh', ['-c', 'command -v systemd-analyze'], { encoding: 'utf8' }).trim();
    } catch {
      return;
    }
    const unit = join(mkdtempSync(join(tmpdir(), 'boss-unit-')), 'boss-terminal.service');
    writeFileSync(unit, runService({ platform: 'linux', terminal: true, configPath: '/state/config.json', env: { BOSS_HOME: '/srv/boss state%h' } }).contents);
    let report: string;
    try {
      report = execFileSync(verifier, ['verify', '--user', unit], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (error) {
      const failure = error as { stdout?: string; stderr?: string };
      report = `${failure.stdout ?? ''}${failure.stderr ?? ''}`;
    }
    assert.doesNotMatch(report, /Unknown (key|section|lvalue)|Invalid environment assignment/i, report);
  });
});
