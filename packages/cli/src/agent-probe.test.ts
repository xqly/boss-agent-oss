import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { validateConfig } from '@boss/daemon';
import { createAgentProbe } from './agent-probe.js';

const config = validateConfig(
  { projects: [{ name: 'app', cwd: '/srv/app' }], agent: { kind: 'claude', bin: '/opt/claude' }, connector: { kind: 'none' } },
  {},
);

describe('createAgentProbe', () => {
  it('asks every agent the Node knows, and says why one cannot be run', async () => {
    const probe = createAgentProbe(config, {
      now: () => 7,
      run: async (bin) => {
        if (bin === '/opt/claude') return '2.1.283 (Claude Code)\n';
        throw Object.assign(new Error(`spawn ${bin} ENOENT`), { code: 'ENOENT' });
      },
    });
    assert.deepEqual(await probe(), [
      { kind: 'claude', bin: '/opt/claude', available: true, version: '2.1.283 (Claude Code)', error: null, checked_at: 7 },
      { kind: 'codex', bin: 'codex', available: false, version: null, error: 'not_installed', checked_at: 7 },
    ]);
  });
});
