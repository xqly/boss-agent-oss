/** An agent's own, user-invocable workflow. IDs are opaque outside its adapter. */
export interface AgentSkill {
  id: string;
  name: string;
  description: string;
  invocation: string;
  argument_hint?: string;
  /** Native instruction location, when the agent requires one for explicit invocation. */
  path?: string;
}

export interface SkillSelection { id: string }
export interface AgentSkills { skills: AgentSkill[]; incomplete?: boolean }
export type AgentSkillsReader = (agent: string, cwd: string, refresh?: boolean) => Promise<AgentSkills>;

export function validSkillSelection(value: unknown): value is SkillSelection {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const id = (value as SkillSelection).id;
  // eslint-disable-next-line no-control-regex -- Validation deliberately rejects control characters.
  return typeof id === 'string' && id.length > 0 && id.length <= 8192 && !/[\u0000-\u001f\u007f]/.test(id);
}

/** The selected workflow must still be the first, complete token in the message. */
export function skillMatchesText(skill: AgentSkill, text: string): boolean {
  const start = text.trimStart();
  return start === skill.invocation || start.startsWith(skill.invocation + ' ') || start.startsWith(skill.invocation + '\n');
}

export class SkillError extends Error {
  readonly params = {};
  constructor(readonly key: 'skills.unavailable' | 'skills.changed' | 'skills.unsupported' = 'skills.changed') { super(key); }
}

export async function resolveSkill(reader: AgentSkillsReader | undefined, agent: string, cwd: string, text: string, selection?: SkillSelection): Promise<AgentSkill | undefined> {
  if (selection === undefined) return undefined;
  if (!validSkillSelection(selection)) throw new SkillError();
  if (!reader) throw new SkillError('skills.unsupported');
  let catalog: AgentSkills;
  try { catalog = await reader(agent, cwd, true); }
  catch { throw new SkillError('skills.unavailable'); }
  const skill = catalog.skills.find((entry) => entry.id === selection.id);
  if (!skill || !skillMatchesText(skill, text)) throw new SkillError();
  return skill;
}
