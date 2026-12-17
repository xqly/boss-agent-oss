import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { checkCodexReadiness, resolveCodexHooksPath } from './codex-hooks.js';
import { applyHooks, findOwnedHooks, installHooks, uninstallHooks } from './hook-settings.js';
import { runObserve } from './observe.js';

const HOOK = '/usr/bin/node /opt/boss/hook.js --owner=boss --socket=/home/o/.boss/daemon.sock';

/**
 * Codex's own hook installer, which is mostly a statement that no new installer was
 * needed: the file shape is the same as Claude Code's, so the transform, the lock,
 * the backup and the ownership sentinel are all reused. What is asserted here is the
 * three places Codex genuinely differs.
 */

function codexHome(contents?: { config?: string; hooks?: string }): string {
  const home = mkdtempSync(join(tmpdir(), 'boss-codex-'));
  writeFileSync(join(home, 'config.toml'), contents?.config ?? '');
  if (contents?.hooks !== undefined) writeFileSync(join(home, 'hooks.json'), contents.hooks);
  return home;
}

describe('codex readiness', () => {

  it('spots the feature flag that makes every hook a no-op', () => {
    // Without `features.hooks = true` Codex loads no hooks at all, so an install can
    // look perfect and do nothing. That failure is silent, which is the kind this
    // project exists to make loud.
    const off = checkCodexReadiness({ CODEX_HOME: codexHome({ config: 'model = "gpt-5"\n' }) });
    assert.equal(off.hooksEnabled, false);
    assert.ok(off.todo.some((step) => step.includes('hooks = true')));

    const on = checkCodexReadiness({
      CODEX_HOME: codexHome({ config: 'model = "gpt-5"\n\n[features]\nhooks = true\n' }),
    });
    assert.equal(on.hooksEnabled, true);
    assert.equal(on.todo.some((step) => step.includes('hooks = true')), false);
  });

  it('does not read hooks = true out of some other table', () => {
    const readiness = checkCodexReadiness({
      CODEX_HOME: codexHome({ config: '[somethingelse]\nhooks = true\n\n[features]\nmcp = true\n' }),
    });
    assert.equal(readiness.hooksEnabled, false);
  });

  it('uses the effective native feature state, including an enabled default without a TOML assignment', () => {
    const home = codexHome();
    const bin = join(home, 'codex');
    writeFileSync(bin, '#!/bin/sh\nprintf "hooks stable true\\n"\n', { mode: 0o755 });
    assert.equal(checkCodexReadiness({ CODEX_HOME: home, PATH: home }).hooksEnabled, true);
    writeFileSync(join(home, 'config.toml'), '[features]\nhooks = true\n');
    writeFileSync(bin, '#!/bin/sh\nprintf "hooks stable false\\n"\n', { mode: 0o755 });
    assert.equal(checkCodexReadiness({ CODEX_HOME: home, PATH: home }).hooksEnabled, false);
  });
});

describe('the codex install', () => {
  it('installs only the three events a Codex older than 0.166.0 is known to have', () => {
    const home = codexHome({ config: '[features]\nhooks = true\n' });
    const outcomes = runObserve({ install: true, agent: 'codex', env: { CODEX_HOME: home }, codexVersion: () => [0, 147, 0] });
    assert.equal(outcomes.length, 1);
    assert.equal(outcomes[0]!.agent, 'codex');
    assert.deepEqual(outcomes[0]!.installed.map((hook) => hook.event).sort(), [
      'PermissionRequest',
      'SessionEnd',
      'SessionStart',
    ]);
    // No `Stop` before 0.166.0: an event an older Codex does not know is a line in a
    // config file that can never fire, or worse, one that stops the file loading.
    assert.equal(outcomes[0]!.installed.some((hook) => hook.event === 'Stop'), false);
    assert.ok(outcomes[0]!.installed.every((hook) => hook.command.includes('--agent=codex') && !hook.command.includes('--turns')));
  });

  it('installs the Turn events from 0.166.0, and nothing new for a Codex that does not say its version', () => {
    const home = codexHome({ config: '[features]\nhooks = true\n' });
    const turns = runObserve({ install: true, agent: 'codex', env: { CODEX_HOME: home }, codexVersion: () => [0, 166, 0] });
    assert.deepEqual(turns[0]!.installed.map((hook) => hook.event).sort(), [
      'PermissionRequest',
      'SessionEnd',
      'SessionStart',
      'Stop',
      'UserPromptSubmit',
    ]);
    assert.ok(turns[0]!.installed.every((hook) => hook.command.includes('--agent=codex --turns')));

    const unknown = runObserve({ install: true, agent: 'codex', env: { CODEX_HOME: home }, codexVersion: () => null });
    assert.equal(unknown[0]!.installed.some((hook) => hook.event === 'Stop'), false, 'and a reinstall takes them back out');
  });

  it('writes the group shape that was observed working, with no matcher', () => {
    const result = applyHooks({}, { commands: { PermissionRequest: HOOK }, useMatcher: false });
    const groups = (result.hooks as Record<string, unknown>).PermissionRequest as Array<Record<string, unknown>>;
    assert.equal('matcher' in groups[0]!, false);
    // …while Claude Code still gets one, which is what it wants.
    const claude = applyHooks({}, { commands: { PermissionRequest: HOOK } });
    const claudeGroups = (claude.hooks as Record<string, unknown>).PermissionRequest as Array<Record<string, unknown>>;
    assert.equal(claudeGroups[0]!.matcher, '*');
  });

  it('leaves another tool\'s entries in hooks.json alone', () => {
    // Not hypothetical: CodeIsland ships hooks into this exact file, and on the
    // machine this was written on it already owns three events there.
    const other = 'python3 ~/.codeisland/codeisland-remote-hook.py';
    const home = codexHome({
      config: '[features]\nhooks = true\n',
      hooks: JSON.stringify({
        hooks: {
          SessionStart: [{ hooks: [{ type: 'command', command: other, timeout: 60 }] }],
          Stop: [{ hooks: [{ type: 'command', command: other, timeout: 60 }] }],
        },
      }),
    });
    const path = join(home, 'hooks.json');
    installHooks({ path, plan: { commands: { SessionStart: HOOK }, useMatcher: false } });

    const after = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
    const hooks = after.hooks as Record<string, Array<Record<string, unknown>>>;
    assert.equal(hooks.SessionStart!.length, 2);
    assert.deepEqual(hooks.SessionStart![0], { hooks: [{ type: 'command', command: other, timeout: 60 }] });
    // Their dead Stop entry is theirs to keep, however pointless it is.
    assert.equal(hooks.Stop!.length, 1);

    uninstallHooks({ path });
    const restored = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
    assert.deepEqual(findOwnedHooks(restored), []);
    assert.equal((restored.hooks as Record<string, unknown[]>).SessionStart!.length, 1);
  });

  it('reports nothing for Codex on a machine without it', () => {
    // `CLAUDE_CONFIG_DIR`, not `HOME`: `resolveSettingsTarget` falls back to
    // `os.homedir()`, which does not read a passed-in env — so a test that only
    // overrode HOME would install hooks into the real `~/.claude/settings.json`.
    // It did, once, before this comment existed.
    const outcomes = runObserve({
      install: true,
      agent: 'all',
      env: {
        CODEX_HOME: join(tmpdir(), 'boss-absent-codex'),
        CLAUDE_CONFIG_DIR: mkdtempSync(join(tmpdir(), 'boss-claude-home-')),
      },
    });
    assert.equal(outcomes.some((outcome) => outcome.agent === 'codex'), false);
    assert.equal(outcomes[0]!.agent, 'claude');
    assert.ok(outcomes[0]!.target.startsWith(tmpdir()), 'the install must stay inside the temp dir');
  });

  it('resolves CODEX_HOME when it is set, because an Operator who moved it meant it', () => {
    assert.equal(resolveCodexHooksPath({ CODEX_HOME: '/srv/codex' }), '/srv/codex/hooks.json');
  });
});
