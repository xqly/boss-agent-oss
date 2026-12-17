import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it } from 'node:test';
import { readCodexSkills } from './skills.js';

it('discovers enabled skills by cwd without starting a thread, preserving duplicate-name identities', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'codex-skills-'));
  const bin = join(cwd, 'native.cjs');
  const log = join(cwd, 'calls');
  writeFileSync(bin, `#!/usr/bin/env node
const fs = require('node:fs');
const lines = require('node:readline').createInterface({ input: process.stdin });
lines.on('line', line => {
  fs.appendFileSync(${JSON.stringify(log)}, line + '\\n');
  const m = JSON.parse(line);
  if (m.method === 'initialized') return;
  if (!['initialize','skills/list'].includes(m.method)) throw Error('unexpected model request');
  const result = m.method === 'initialize' ? {} : { data: [{ cwd: m.params.cwds[0], skills: [
    { name: 'review', description: 'Project skill', path: '/project/review/SKILL.md', enabled: true },
    { name: 'review', description: 'User skill', path: '/home/user/review/SKILL.md', enabled: true },
    { name: 'disabled', path: '/hidden/SKILL.md', enabled: false },
    { name: 'bad', path: 'relative' }
  ], errors: [{ message: 'private invalid file' }] }] };
  process.stdout.write(JSON.stringify({ id: m.id, result }) + '\\n');
});
lines.on('close', () => process.exit(0));
`, { mode: 0o755 });
  const result = await readCodexSkills(cwd, { bin });
  assert.equal(result.skills.length, 2); assert.notEqual(result.skills[0]!.id, result.skills[1]!.id);
  assert.equal(result.incomplete, true); assert.doesNotMatch(JSON.stringify(result), /private|disabled/);
  const calls = readFileSync(log, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  assert.deepEqual(calls.map((c) => c.method), ['initialize', 'initialized', 'skills/list']);
  assert.deepEqual(calls[2].params, { cwds: [cwd], forceReload: true });
});
