import { skillMatchesText, type AgentSkill, type AgentSkills } from '@boss/protocol';
import { ControlProcess } from './control-process.js';
import type { ClaudeOptionsReaderOptions } from './options.js';

/** Native skill discovery only: no prompt, hooks, MCP server or saved session. */
export async function readClaudeSkills(cwd: string, options: ClaudeOptionsReaderOptions = {}): Promise<AgentSkills> {
  const helper = new ControlProcess({ bin: options.bin ?? 'claude', cwd, env: { ...process.env, ...options.env },
    requestPrefix: 'boss_skills_', refused: 'Claude skill discovery failed', exited: 'Claude skill discovery exited' });
  const deadline = setTimeout(() => helper.terminate(new Error('Claude skill discovery timed out')), options.timeoutMs ?? 5_000);
  try {
    const init = await helper.request('initialize');
    const result = await helper.request('reload_skills');
    if (!Array.isArray(init.commands) || !Array.isArray(result.skills)) throw new Error('Claude returned no skill catalog');
    // Initialization lists every slash command, local UI commands included. Reload lists
    // only the skills the model may invoke, so it leaves out one marked
    // `disable-model-invocation`; the /skills menu marks that one `advertised`. A command
    // either list names is a skill. Hidden skills and local UI commands are in neither.
    // The menu request is internal to Claude Code; a CLI that refuses it, or does not
    // answer before the deadline, keeps the reload list alone.
    const menu = await helper.request('get_skills_dialog').then((dialog) => dialog.skills, () => undefined);
    const offered = Array.isArray(menu) ? menu.filter(record).filter((row) => row.advertised === true).map((row) => row.display_name) : [];
    const commands = new Map(init.commands.filter(record).filter((entry) => typeof entry.name === 'string').map((entry) => [entry.name, entry]));
    const skills: AgentSkill[] = [];
    for (const name of [...result.skills.map((entry) => record(entry) ? entry.name : undefined), ...offered]) {
      // eslint-disable-next-line no-control-regex -- Validation deliberately rejects control characters.
      if (typeof name !== 'string' || !name || /[\s/\u0000-\u001f\u007f]/.test(name)) continue;
      const command = commands.get(name);
      if (!command || skills.some((known) => known.id === name)) continue;
      skills.push({ id: name, name, invocation: '/' + name,
        description: typeof command.description === 'string' ? command.description : '',
        ...(typeof command.argumentHint === 'string' && command.argumentHint ? { argument_hint: command.argumentHint } : {}) });
    }
    return { skills };
  } finally { clearTimeout(deadline); await helper.close(); }
}

function record(value: unknown): value is Record<string, unknown> { return value !== null && typeof value === 'object' && !Array.isArray(value); }

/** Only a Node-validated prompt skill may use the terminal command path. */
export function claudePromptSupported(text: string, skill?: AgentSkill): boolean {
  // eslint-disable-next-line no-control-regex -- Validation deliberately rejects control characters.
  if (!text.trim() || /[\x00-\x08\x0b-\x1f\x7f-\x9f]/u.test(text)) return false;
  if (skill && (!skill.invocation.startsWith('/') || !skillMatchesText(skill, text))) return false;
  const start = text.trimStart();
  if (start.startsWith('!')) return false;
  if (skill !== undefined || !start.startsWith('/')) return true;
  // No command name holds a slash, so Claude sends a first word such as
  // `/mnt/data/` to the model as ordinary text.
  return /^\/\S*\//u.test(start);
}
