import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import {
  SettingsUnsafeError,
  applyHooks,
  findOwnedHooks,
  installHooks,
  resolveSettingsTarget,
  uninstallHooks,
} from './hook-settings.js';
import { runObserve } from './observe.js';

/**
 * ROADMAP Phase 6 names two tests explicitly, because the failure mode is
 * destroying the user's auth token and MCP configuration: a malformed settings
 * file, and a file that already has a Stop hook in it. Both are here, with the
 * rest of the algorithm's guarantees around them.
 */

const HOOK = '/usr/bin/node /opt/boss/hook.js --owner=boss --socket=/home/o/.boss/daemon.sock';
const OTHER = '/usr/bin/other-tool notify --mode=stop';

const workspaces: string[] = [];

function workspace(): string {
  const dir = mkdtempSync(join(tmpdir(), 'boss-settings-'));
  workspaces.push(dir);
  return dir;
}

function settingsFile(contents: string): string {
  const dir = workspace();
  const path = join(dir, 'settings.json');
  writeFileSync(path, contents);
  return path;
}

after(() => {
  // Temp dirs are cheap; leaving them would make repeated runs noisy.
  for (const dir of workspaces) {
    try {
      readdirSync(dir);
    } catch {
      // Already gone.
    }
  }
});

describe('applyHooks', () => {
  it('adds a permission hook with a wildcard matcher and no timeout', () => {
    const result = applyHooks({}, { commands: { PermissionRequest: HOOK } });
    const groups = (result.hooks as Record<string, unknown>).PermissionRequest as Array<Record<string, unknown>>;
    assert.equal(groups.length, 1);
    assert.equal(groups[0]!.matcher, '*');
    const hooks = groups[0]!.hooks as Array<Record<string, unknown>>;
    assert.deepEqual(hooks[0], { type: 'command', command: HOOK });
    // A timeout here would cap how long an Approval can park. It must not be set.
    assert.equal('timeout' in hooks[0]!, false);
  });

  it('preserves an unrelated Stop hook while adding its own', () => {
    const before = {
      hooks: { Stop: [{ hooks: [{ type: 'command', command: OTHER }] }] },
      env: { FOO: 'bar' },
    };
    const after_ = applyHooks(before, { commands: { Stop: HOOK } });
    const groups = (after_.hooks as Record<string, unknown>).Stop as Array<Record<string, unknown>>;
    assert.equal(groups.length, 2);
    assert.equal((groups[0]!.hooks as Array<Record<string, unknown>>)[0]!.command, OTHER);
    assert.equal((groups[1]!.hooks as Array<Record<string, unknown>>)[0]!.command, HOOK);
    assert.deepEqual(after_.env, { FOO: 'bar' });
  });

  it('is idempotent, and self-heals a stale command path', () => {
    const stale = '/old/path/hook.js --owner=boss --socket=/old.sock';
    const once = applyHooks({ hooks: { PermissionRequest: [{ matcher: '*', hooks: [{ type: 'command', command: stale }] }] } }, { commands: { PermissionRequest: HOOK } });
    const twice = applyHooks(once, { commands: { PermissionRequest: HOOK } });
    assert.deepEqual(once, twice);
    const commands = findOwnedHooks(twice).map((hook) => hook.command);
    assert.deepEqual(commands, [HOOK]);
  });

  it('prunes an emptied matcher group and then the event key itself', () => {
    const before = { hooks: { Stop: [{ hooks: [{ type: 'command', command: HOOK }] }] }, model: 'opus' };
    const after_ = applyHooks(before, { commands: {} });
    assert.equal('hooks' in after_, false, 'an empty hooks object should be removed entirely');
    assert.equal(after_.model, 'opus');
  });

  it('keeps data whose shape it does not recognise', () => {
    const before = {
      hooks: {
        // Not an array: somebody else's extension, or a future format.
        Weird: { nested: true },
        Stop: [
          'a bare string',
          { matcher: 'x', hooks: 'not an array' },
          { matcher: 'y', hooks: [{ type: 'command' }, { type: 'command', command: HOOK }] },
        ],
      },
    };
    const after_ = applyHooks(before, { commands: {} });
    const hooks = after_.hooks as Record<string, unknown>;
    assert.deepEqual(hooks.Weird, { nested: true });
    const stop = hooks.Stop as unknown[];
    assert.equal(stop[0], 'a bare string');
    assert.deepEqual(stop[1], { matcher: 'x', hooks: 'not an array' });
    // Only our own entry was dropped; the command-less sibling survived.
    assert.deepEqual(stop[2], { matcher: 'y', hooks: [{ type: 'command' }] });
  });

  it('refuses to reinterpret a non-object hooks key', () => {
    assert.throws(() => applyHooks({ hooks: 'nope' }, { commands: { Stop: HOOK } }), /not an object/);
  });
});

describe('installHooks', () => {
  it('aborts on a malformed settings file and writes nothing', () => {
    // The single highest-impact bug in this category: two surveyed projects
    // swallow this parse error, return {}, and overwrite the user's auth token,
    // plugins and MCP config.
    const original = '{ "env": { "A": 1 },\n  // a comment makes this invalid JSON\n}';
    const path = settingsFile(original);
    assert.throws(() => installHooks({ path, plan: { commands: { Stop: HOOK } } }), SettingsUnsafeError);
    assert.equal(readFileSync(path, 'utf8'), original);
    assert.deepEqual(
      readdirSync(join(path, '..')).filter((name) => name.includes('backup')),
      [],
      'a refused install must not leave a backup either',
    );
  });

  it('aborts when the root is not an object', () => {
    const path = settingsFile('["hooks"]');
    assert.throws(() => installHooks({ path, plan: { commands: { Stop: HOOK } } }), /root is an array/);
    assert.equal(readFileSync(path, 'utf8'), '["hooks"]');
  });

  it('backs up before writing, and keeps only the last three backups', () => {
    const path = settingsFile(JSON.stringify({ env: { A: '1' } }));
    const directory = join(path, '..');
    for (let round = 0; round < 5; round++) {
      // Each round changes the command, so each one is a real write.
      installHooks({ path, plan: { commands: { Stop: `${HOOK} --round=${round}` } } });
    }
    const backups = readdirSync(directory).filter((name) => name.includes('boss-backup-'));
    assert.equal(backups.length, 3);
    // The oldest surviving backup must still be valid JSON we could restore.
    for (const name of backups) JSON.parse(readFileSync(join(directory, name), 'utf8'));
  });

  it('does not rewrite the file when the result would be identical', () => {
    const path = settingsFile(JSON.stringify({ env: { A: '1' } }, null, 4));
    installHooks({ path, plan: { commands: { Stop: HOOK } } });
    const afterFirst = readFileSync(path, 'utf8');
    const second = installHooks({ path, plan: { commands: { Stop: HOOK } } });
    assert.equal(second.action, 'unchanged');
    assert.equal(second.backupPath, null);
    assert.equal(readFileSync(path, 'utf8'), afterFirst);
  });

  it('creates a missing file at 0600 and reports no backup', () => {
    const path = join(workspace(), '.claude', 'settings.local.json');
    const result = installHooks({ path, plan: { commands: { PermissionRequest: HOOK, Stop: HOOK } } });
    assert.equal(result.action, 'installed');
    assert.equal(result.backupPath, null);
    assert.equal(statSync(path).mode & 0o777, 0o600);
    assert.deepEqual(findOwnedHooks(JSON.parse(readFileSync(path, 'utf8'))).map((hook) => hook.event).sort(), [
      'PermissionRequest',
      'Stop',
    ]);
  });

  it('installs all four events into a real-world global settings file', () => {
    // Not a synthetic fixture: this is the shape of the machine this was written on
    // — credentials in `env`, a third-party notifier already on Stop, plugin config
    // — because a global install now lands in that file rather than a fresh one
    // nobody else owns.
    const before = {
      $schema: 'https://json.schemastore.org/claude-code-settings.json',
      env: { ANTHROPIC_BASE_URL: 'https://gateway.example', ANTHROPIC_AUTH_TOKEN: 'sk-secret' },
      model: 'opus[1m]',
      hooks: { Stop: [{ hooks: [{ type: 'command', command: OTHER }] }] },
      enabledPlugins: { 'some-skills@vendor': true },
    };
    const path = settingsFile(JSON.stringify(before, null, 2));
    const result = installHooks({
      path,
      plan: { commands: { PermissionRequest: HOOK, Stop: HOOK, SessionStart: HOOK, SessionEnd: HOOK } },
    });
    assert.equal(result.action, 'installed');

    const settings = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
    assert.deepEqual(settings.env, before.env, 'the auth token must survive untouched');
    assert.deepEqual(settings.enabledPlugins, before.enabledPlugins);
    assert.equal(settings.model, 'opus[1m]');
    assert.deepEqual(findOwnedHooks(settings).map((hook) => hook.event).sort(), [
      'PermissionRequest',
      'SessionEnd',
      'SessionStart',
      'Stop',
    ]);
    // The other tool's Stop hook is still there, alongside ours rather than under it.
    const stop = (settings.hooks as Record<string, unknown>).Stop as Array<Record<string, unknown>>;
    assert.equal(stop.length, 2);
    assert.deepEqual(stop[0], { hooks: [{ type: 'command', command: OTHER }] });

    // And backing out leaves the file as it was found, third-party hook included.
    uninstallHooks({ path });
    const restored = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
    assert.deepEqual(findOwnedHooks(restored), []);
    assert.deepEqual(restored.hooks, before.hooks);
    assert.deepEqual(restored.env, before.env);
  });

  it('gives the lifecycle events no matcher, unlike PermissionRequest', () => {
    // `matcher` selects tool names. SessionStart and SessionEnd have no tool, and a
    // matcher on them is at best meaningless and at worst read as a filter.
    const result = applyHooks({}, { commands: { SessionStart: HOOK, SessionEnd: HOOK } });
    const hooks = result.hooks as Record<string, Array<Record<string, unknown>>>;
    for (const event of ['SessionStart', 'SessionEnd']) {
      assert.equal('matcher' in hooks[event]![0]!, false, `${event} should carry no matcher`);
    }
  });

  it('preserves the mode of an existing file', () => {
    const path = settingsFile('{}');
    chmodSync(path, 0o640);
    installHooks({ path, plan: { commands: { Stop: HOOK } } });
    assert.equal(statSync(path).mode & 0o777, 0o640);
  });
});

describe('uninstallHooks', () => {
  it('removes only its own hooks and leaves the rest of the file alone', () => {
    const path = settingsFile(
      JSON.stringify({
        env: { TOKEN: 'secret' },
        mcpServers: { local: { command: 'x' } },
        hooks: {
          Stop: [{ hooks: [{ type: 'command', command: OTHER }] }],
          PermissionRequest: [{ matcher: '*', hooks: [{ type: 'command', command: HOOK }] }],
        },
      }),
    );
    installHooks({ path, plan: { commands: { Stop: HOOK } } });
    const result = uninstallHooks({ path });
    assert.equal(result.action, 'removed');
    assert.notEqual(result.backupPath, null);

    const settings = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
    assert.deepEqual(settings.env, { TOKEN: 'secret' });
    assert.deepEqual(settings.mcpServers, { local: { command: 'x' } });
    assert.deepEqual(findOwnedHooks(settings), []);
    const hooks = settings.hooks as Record<string, unknown>;
    assert.equal('PermissionRequest' in hooks, false, 'an emptied event key should be pruned');
    assert.equal((hooks.Stop as Array<Record<string, unknown>>).length, 1);
  });

  it('is a no-op on a file with nothing of ours in it', () => {
    const contents = JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: OTHER }] }] } }, null, 2);
    const path = settingsFile(contents);
    const result = uninstallHooks({ path });
    assert.equal(result.action, 'unchanged');
    assert.equal(readFileSync(path, 'utf8'), contents);
  });

  it('refuses a malformed file rather than rewriting it', () => {
    const path = settingsFile('{ not json');
    assert.throws(() => uninstallHooks({ path }), SettingsUnsafeError);
    assert.equal(readFileSync(path, 'utf8'), '{ not json');
  });
});

describe('resolveSettingsTarget', () => {
  it('uses settings.local.json inside the project directory', () => {
    const target = resolveSettingsTarget({ dir: '/srv/app', env: {} });
    assert.equal(target.path, '/srv/app/.claude/settings.local.json');
    assert.equal(target.scope, 'project');
  });

  it('honours CLAUDE_CONFIG_DIR for the global target', () => {
    const target = resolveSettingsTarget({ global: true, env: { CLAUDE_CONFIG_DIR: '/custom/claude' } });
    assert.equal(target.path, '/custom/claude/settings.json');
    assert.equal(target.scope, 'global');
  });
});

describe('forwarding forms from a terminal', () => {
  it('is opt-in, and opting back out removes it', () => {
    // In a terminal the Elicitation hook runs before the form is drawn, not beside it
    // (docs/research §4b): installed, it takes every form off the Operator's screen.
    const configDir = mkdtempSync(join(tmpdir(), 'boss-forms-'));
    const env = { CLAUDE_CONFIG_DIR: configDir };
    const events = () => runObserve({ status: true, agent: 'claude', env })[0]!.installed.map((hook) => hook.event).sort();

    runObserve({ install: true, agent: 'claude', env });
    assert.equal(events().includes('Elicitation'), false, 'not by default');
    assert.deepEqual(events(), ['PermissionRequest', 'SessionEnd', 'SessionStart', 'Stop', 'StopFailure', 'UserPromptSubmit']);
    const installed = runObserve({ status: true, agent: 'claude', env })[0]!.installed;
    assert.ok(installed.every((hook) => hook.command.includes('--agent=claude --turns')), 'says which agent, and that it reports Turns');

    runObserve({ install: true, agent: 'claude', forms: true, env });
    assert.ok(events().includes('Elicitation'));

    runObserve({ install: true, agent: 'claude', env });
    assert.equal(events().includes('Elicitation'), false, 'a reinstall without --forms takes it back out');
  });
});
