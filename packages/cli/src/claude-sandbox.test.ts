import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import type { AgentSpawnSpec } from '@boss/protocol';
import { claudeSandbox, inClaudeSandbox } from './claude-sandbox.js';

function realConfig(settings: unknown, credentials = true): string {
  const dir = mkdtempSync(join(tmpdir(), 'boss-real-claude-'));
  writeFileSync(join(dir, 'settings.json'), JSON.stringify(settings));
  if (credentials) writeFileSync(join(dir, '.credentials.json'), '{"token":"login"}');
  return dir;
}

describe('the Claude sandbox for real-binary suites', () => {
  it('keeps what reaches the model and drops the hooks and rules', () => {
    const real = realConfig({
      env: { ANTHROPIC_BASE_URL: 'https://gateway.example', ANTHROPIC_AUTH_TOKEN: 'secret' },
      model: 'opus',
      hooks: { PermissionRequest: [{ hooks: [{ type: 'command', command: 'boss-hook --owner=boss' }] }] },
      permissions: { allow: ['Bash'] },
    });
    const root = mkdtempSync(join(tmpdir(), 'boss-sandbox-'));

    const dir = claudeSandbox(root, ['/srv/work'], { CLAUDE_CONFIG_DIR: real });

    assert.deepEqual(JSON.parse(readFileSync(join(dir, 'settings.json'), 'utf8')), {
      env: { ANTHROPIC_BASE_URL: 'https://gateway.example', ANTHROPIC_AUTH_TOKEN: 'secret' },
      model: 'opus',
    });
    assert.equal(readFileSync(join(dir, '.credentials.json'), 'utf8'), '{"token":"login"}');
    const state = JSON.parse(readFileSync(join(dir, '.claude.json'), 'utf8'));
    assert.equal(state.hasCompletedOnboarding, true);
    assert.equal(state.projects['/srv/work'].hasTrustDialogAccepted, true);
  });

  it('points every agent the factory makes at the sandbox', () => {
    const seen: AgentSpawnSpec[] = [];
    const factory = inClaudeSandbox((spec) => {
      seen.push(spec);
      return {} as ReturnType<Parameters<typeof inClaudeSandbox>[0]>;
    }, '/sandbox');
    factory({ agentKind: 'claude', cwd: '/w', resumeSessionId: null, model: null, mode: null, hookCommand: 'h', extraArgs: [], env: { KEEP: '1' } });
    assert.deepEqual(seen[0]?.env, { KEEP: '1', CLAUDE_CONFIG_DIR: '/sandbox' });
  });
});
