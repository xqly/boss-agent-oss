import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { parseNewCommand, parseTaskText } from './task-options.js';

describe('task flags', () => {
  it('reads flags on either side of the Project in /new', () => {
    assert.deepEqual(parseNewCommand('--codex app --mode read-only fix the build'), {
      ok: true,
      project: 'app',
      prompt: 'fix the build',
      options: { agent: 'codex', mode: 'read-only' },
    });
    assert.deepEqual(parseNewCommand('app --plan --agent=Claude'), { ok: true, project: 'app', prompt: '', options: { agent: 'claude', mode: 'plan' } });
  });

  it('leaves a /new without a Project to the picker, with its flags', () => {
    assert.deepEqual(parseNewCommand('--accept-edits'), { ok: true, project: null, prompt: '', options: { agent: null, mode: 'accept-edits' } });
    assert.deepEqual(parseNewCommand(''), { ok: true, project: null, prompt: '', options: { agent: null, mode: null } });
  });

  it('never reads flags from inside the prompt, and keeps its lines', () => {
    const parsed = parseTaskText('--codex explain what\n  --plan does');
    assert.deepEqual(parsed, { ok: true, prompt: 'explain what\n  --plan does', options: { agent: 'codex', mode: null } });
    assert.deepEqual(parseTaskText('-- --plan is a flag'), { ok: true, prompt: '--plan is a flag', options: { agent: null, mode: null } });
    assert.deepEqual(parseTaskText('fix it --codex'), { ok: true, prompt: 'fix it --codex', options: { agent: null, mode: null } });
  });

  it('keeps no list of Modes: any other flag is one, as typed, for the Node to read', () => {
    // The agent's Modes are the agent's (ADR-0011). The Node reads `--dontAsk` against
    // the agent the task runs on, or refuses it naming the ones there are — and a flag
    // is never sent on as prompt either way.
    assert.deepEqual(parseTaskText('--dontAsk fix it'), { ok: true, prompt: 'fix it', options: { agent: null, mode: 'dontAsk' } });
    assert.deepEqual(parseTaskText('--yolo fix it'), { ok: true, prompt: 'fix it', options: { agent: null, mode: 'yolo' } });
    assert.deepEqual(parseNewCommand('app --agent'), { ok: false, problem: { key: 'bot.flags.needsValue', params: { flag: '--agent' } } });
    assert.deepEqual(parseNewCommand('app --mode'), { ok: false, problem: { key: 'bot.flags.needsValue', params: { flag: '--mode' } } });
  });
});
