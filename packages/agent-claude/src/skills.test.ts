import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it } from 'node:test';
import { claudePromptSupported, readClaudeSkills } from './skills.js';

/** A native Claude that answers each control request from `responses` and refuses any other, as the real CLI does. */
function fakeClaude(responses: Record<string, unknown>) {
  const cwd = mkdtempSync(join(tmpdir(), 'claude-skills-'));
  const bin = join(cwd, 'native.cjs');
  const log = join(cwd, 'calls');
  writeFileSync(bin, `#!/usr/bin/env node
const fs = require('node:fs');
const responses = ${JSON.stringify(responses)};
const lines = require('node:readline').createInterface({ input: process.stdin });
fs.writeFileSync(${JSON.stringify(join(cwd, 'args'))}, JSON.stringify(process.argv.slice(2)));
lines.on('line', line => {
  fs.appendFileSync(${JSON.stringify(log)}, line + '\\n');
  const m = JSON.parse(line);
  if (m.type !== 'control_request') throw Error('model input forbidden');
  const response = responses[m.request.subtype];
  process.stdout.write(JSON.stringify({ type: 'control_response', response: response
    ? { subtype: 'success', request_id: m.request_id, response }
    : { subtype: 'error', request_id: m.request_id, error: 'Unsupported control request subtype: ' + m.request.subtype } }) + '\\n');
});
lines.on('close', () => process.exit(0));
`, { mode: 0o755 });
  return {
    cwd, bin,
    calls: () => readFileSync(log, 'utf8').trim().split('\n').map((line) => JSON.parse(line).request.subtype),
    args: (): string[] => JSON.parse(readFileSync(join(cwd, 'args'), 'utf8')),
  };
}

const commands = [{ name: 'compact', builtin: true }, { name: 'plugin:review', description: 'Review changes', argumentHint: '[files]' },
  { name: 'verify', description: 'Verify', builtin: true }, { name: 'interview', description: 'Interview me' }];
const reloaded = [{ name: 'plugin:review' }, { name: 'hidden' }, { name: 'verify', builtin: true }, { name: 'plugin:review' }];

it('reads only native user-invocable skills, including plugins and user-only ones, without a user prompt', async () => {
  const claude = fakeClaude({
    initialize: { commands, account: { secret: 'private' } },
    reload_skills: { skills: reloaded },
    // `interview` sets disable-model-invocation, so reload leaves it out.
    get_skills_dialog: { skills: [
      { name: 'plugin:review', display_name: 'plugin:review', source: 'plugin', state: 'on', locked_by: 'plugin', advertised: true },
      { name: 'interview', display_name: 'interview', source: 'user', state: 'user-invocable-only', locked_by: 'author', advertised: true },
    ] },
  });
  const result = await readClaudeSkills(claude.cwd, { bin: claude.bin });
  assert.deepEqual(result.skills.map((s) => s.name), ['plugin:review', 'verify', 'interview']);
  assert.equal(result.skills[0]?.argument_hint, '[files]');
  assert.doesNotMatch(JSON.stringify(result), /compact|hidden|secret|private/);
  assert.deepEqual(claude.calls(), ['initialize', 'reload_skills', 'get_skills_dialog']);
  const args = claude.args();
  assert.ok(args.includes('--no-session-persistence')); assert.ok(args.includes('--strict-mcp-config'));
  assert.deepEqual(JSON.parse(args[args.indexOf('--settings') + 1]!), { disableAllHooks: true });
});

it('keeps the skills the model may invoke when Claude refuses the /skills menu request', async () => {
  const claude = fakeClaude({ initialize: { commands }, reload_skills: { skills: reloaded } });
  const result = await readClaudeSkills(claude.cwd, { bin: claude.bin });
  assert.deepEqual(result.skills.map((s) => s.name), ['plugin:review', 'verify']);
});

it('permits a verified workflow and a leading path, but never other commands or terminal controls', () => {
  const skill = { id: 'plugin:review', name: 'plugin:review', invocation: '/plugin:review', description: '' };
  assert.equal(claudePromptSupported('/plugin:review src', skill), true);
  assert.equal(claudePromptSupported('ordinary message'), true);
  assert.equal(claudePromptSupported('/mnt/data/ 这里有什么？'), true);
  for (const text of ['/compact', '/plugin:review-other', '!rm file', '/plugin:review \x1b[201~']) assert.equal(claudePromptSupported(text, skill), false);
  for (const text of ['/plugin:review', '!rm /mnt/data/']) assert.equal(claudePromptSupported(text), false);
});
