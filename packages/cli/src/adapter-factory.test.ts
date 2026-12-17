import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { ClaudePtyAdapter } from '@boss/agent-claude';
import { CodexAdapter } from '@boss/agent-codex';
import { validateConfig } from '@boss/daemon';
import type { AgentSpawnSpec } from '@boss/protocol';
import { buildAdapterFactory } from './start.js';

const spec = (agentKind: string): AgentSpawnSpec => ({ agentKind, cwd: tmpdir(), resumeSessionId: null, mode: null, model: null, hookCommand: 'hook', extraArgs: [], env: {} });

describe('the composer hands each agent the Operator\'s title setting', () => {
  it('asks the agents for titles unless agent.titleTasks is false', () => {
    for (const titleTasks of [undefined, true, false]) {
      const config = validateConfig({
        projects: [], connector: { kind: 'telegram' }, socketPath: join(tmpdir(), 'daemon.sock'),
        agent: titleTasks === undefined ? {} : { titleTasks },
      }, { env: {} });
      const factory = buildAdapterFactory(config);
      const claude = factory(spec('claude'));
      const codex = factory(spec('codex'));
      assert.ok(claude instanceof ClaudePtyAdapter && codex instanceof CodexAdapter);
      assert.equal(claude.titleTasks, titleTasks ?? true);
      assert.equal(codex.titleTasks, titleTasks ?? true);
    }
  });
});
