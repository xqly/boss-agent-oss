import assert from 'node:assert/strict';
import { it } from 'node:test';
import { resolveSkill, SkillError, validSkillSelection } from './skills.js';

it('resolves only the selected native skill for the actual agent, directory and message', async () => {
  const skill = { id: '/repo/skills/review/SKILL.md', name: 'review', invocation: '$review', description: 'Review' };
  const reader = async (agent: string, cwd: string, refresh?: boolean) => {
    assert.equal(agent, 'codex'); assert.equal(cwd, '/repo'); assert.equal(refresh, true);
    return { skills: [skill] };
  };
  assert.equal(await resolveSkill(reader, 'codex', '/repo', '$review changes', { id: skill.id }), skill);
  for (const text of ['$review-other', 'mention $review', '$reviewx', '/review']) {
    await assert.rejects(resolveSkill(reader, 'codex', '/repo', text, { id: skill.id }), SkillError);
  }
  await assert.rejects(resolveSkill(reader, 'codex', '/repo', '$review', { id: '/other/SKILL.md' }), SkillError);
  await assert.rejects(resolveSkill(async () => { throw new Error('private detail'); }, 'codex', '/repo', '$review', { id: skill.id }), /skills.unavailable/);
  assert.equal(await resolveSkill(undefined, 'codex', '/repo', 'ordinary message'), undefined);
  for (const value of [null, [], {}, { id: '' }, { id: '\n' }, { id: 42 }]) assert.equal(validSkillSelection(value), false);
});
