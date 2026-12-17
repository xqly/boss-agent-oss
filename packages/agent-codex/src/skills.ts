import { isAbsolute } from 'node:path';
import type { AgentSkill, AgentSkills } from '@boss/protocol';
import { withCodexMetadata } from './options.js';

export async function readCodexSkills(cwd: string, options: { bin?: string; timeoutMs?: number } = {}): Promise<AgentSkills> {
  return withCodexMetadata(cwd, options, async (peer) => {
    const result = await peer.request<{ data?: Array<{ cwd: string; skills?: NativeSkill[]; errors?: unknown[] }> }>('skills/list', { cwds: [cwd], forceReload: true });
    const group = result.data?.find((entry) => entry.cwd === cwd);
    if (!Array.isArray(group?.skills)) throw new Error('Codex returned no skill catalog');
    const skills: AgentSkill[] = [];
    for (const skill of group.skills) {
      // eslint-disable-next-line no-control-regex -- Validation deliberately rejects control characters.
      if (skill.enabled === false || typeof skill.name !== 'string' || !skill.name || /[\s\u0000-\u001f\u007f]/.test(skill.name)
        // eslint-disable-next-line no-control-regex -- Validation deliberately rejects control characters.
        || typeof skill.path !== 'string' || !isAbsolute(skill.path) || /[\u0000-\u001f\u007f]/.test(skill.path)) continue;
      if (skills.some((known) => known.id === skill.path)) continue;
      skills.push({ id: skill.path, name: skill.name, path: skill.path, invocation: '$' + skill.name,
        description: typeof skill.description === 'string' ? skill.description : '' });
    }
    return { skills, ...(group.errors?.length ? { incomplete: true } : {}) };
  });
}

interface NativeSkill { name?: unknown; path?: unknown; description?: unknown; enabled?: boolean }

/** Keep the exact selected instruction path when names collide. */
export function codexPromptInput(text: string, skill?: AgentSkill, images: readonly string[] = []) {
  // A message of pictures alone has no words to send.
  return [
    ...(text || !images.length ? [{ type: 'text', text, text_elements: [] }] : []),
    ...(skill ? [{ type: 'skill', name: skill.name, path: skill.path }] : []),
    ...images.map((path) => ({ type: 'localImage', path })),
  ];
}
