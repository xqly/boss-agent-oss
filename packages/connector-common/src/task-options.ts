import type { BossTranslator } from '@boss/i18n';

/**
 * How the Operator says, in a message, which agent a new task runs on and in which of
 * its own Modes: `--codex`, `--plan`, `--mode accept-edits`.
 *
 * Flags are read only at the front — before the Project in `/new`, between it and
 * the prompt, or at the start of bare text — never from inside the prompt, which is
 * the Operator's words to the agent and may well mention `--plan` itself. `--` ends
 * them early, for a prompt that starts with a dash.
 *
 * A Mode is the agent's own (ADR-0011), so this keeps no list of them. Any other
 * `--word` is taken for one, as typed, and the Node — which knows each agent's Modes —
 * reads it against the agent the task runs on, or refuses it naming the ones there are.
 */

export interface TaskOptions {
  /** Null: the Project's own agent. Not checked here; the Daemon knows what it runs. */
  agent: string | null;
  /** A Mode as the Operator wrote it; null uses the Node's managed or native default. */
  mode: string | null;
}

/** Why the flags could not be read, as a catalog key the Connector says in its words. */
export interface TaskFlagProblem {
  key: 'bot.flags.needsValue';
  params: Record<string, string>;
}

export type Parsed<T> = ({ ok: true } & T) | { ok: false; problem: TaskFlagProblem };

/** `/new [flags] [project] [flags] [prompt]`. The first word that is not a flag is the Project. */
export function parseNewCommand(argument: string): Parsed<{ project: string | null; prompt: string; options: TaskOptions }> {
  const words = split(argument);
  const options: TaskOptions = { agent: null, mode: null };
  let at = takeFlags(words, 0, options);
  if (typeof at !== 'number') return { ok: false, problem: at };
  const project = words[at]?.text ?? null;
  if (project === null) return { ok: true, project: null, prompt: '', options };
  at = takeFlags(words, at + 1, options);
  if (typeof at !== 'number') return { ok: false, problem: at };
  return { ok: true, project, prompt: rest(argument, words, at), options };
}

/** Bare text, which starts a task: flags at the front, the prompt after them. */
export function parseTaskText(body: string): Parsed<{ prompt: string; options: TaskOptions }> {
  const words = split(body);
  const options: TaskOptions = { agent: null, mode: null };
  const at = takeFlags(words, 0, options);
  if (typeof at !== 'number') return { ok: false, problem: at };
  return { ok: true, prompt: rest(body, words, at), options };
}

/**
 * A Mode's name in the Operator's language: the agent's own label where the catalog has
 * it, the agent's own id where it does not. Null is the Node's advertised default.
 */
export function modeName(i18n: Pick<BossTranslator, 't' | 'has'>, agent: string | null | undefined, mode: string | null | undefined): string {
  if (!mode) return i18n.t('common.mode.default');
  const key = `common.mode.${agent}.${mode}`;
  return agent && i18n.has(key) ? i18n.t(key) : mode;
}

/**
 * "Runs on Codex · Read Only", in the Operator's language. A null agent is the
 * Project's own, and a null mode the Node's default; either is said, not left
 * out, so the Operator sees what a task will do before it does it.
 *
 * `modeAgent` is whose Mode it is when that is known but `agent` is null — a picker
 * whose Projects all run on one agent.
 */
export function describeRunsOn(
  i18n: Pick<BossTranslator, 't' | 'has'>,
  agent: string | null | undefined,
  mode: string | null | undefined,
  modeAgent: string | null | undefined = agent,
): string {
  const agentKey = `common.agent.${agent}`;
  return i18n.t('bot.runsOn', {
    agent: !agent ? i18n.t('bot.projectAgent') : i18n.has(agentKey) ? i18n.t(agentKey) : agent,
    mode: modeName(i18n, modeAgent, mode),
  });
}

/**
 * The agent a picker is choosing a Mode for: the one picked, or else the one every
 * offered Project runs on. Null when they differ and none is picked — there is then no
 * one list of Modes to offer.
 */
export function pickerAgent(picked: string | null | undefined, projectAgents: ReadonlyArray<string | null | undefined>): string | null {
  if (picked) return picked;
  const kinds = new Set(projectAgents.filter((agent): agent is string => Boolean(agent)));
  return kinds.size === 1 ? [...kinds][0]! : null;
}

const AGENT_FLAGS: Record<string, string> = { '--claude': 'claude', '--codex': 'codex' };

interface Word {
  text: string;
  start: number;
}

function split(text: string): Word[] {
  return [...text.matchAll(/\S+/g)].map((match) => ({ text: match[0], start: match.index }));
}

/** The prompt keeps the Operator's own spacing and line breaks after the flags. */
function rest(text: string, words: Word[], at: number): string {
  const word = words[at];
  return word ? text.slice(word.start).trim() : '';
}

/** Reads flags from `at`, into `options`. The index of the first word that is not one. */
function takeFlags(words: Word[], at: number, options: TaskOptions): number | TaskFlagProblem {
  while (at < words.length) {
    const word = words[at]!.text;
    if (!word.startsWith('--')) return at;
    if (word === '--') return at + 1;
    const [flag = '', inline] = splitOnce(word, '=');
    const lower = flag.toLowerCase();
    if (AGENT_FLAGS[lower] && inline === undefined) {
      options.agent = AGENT_FLAGS[lower]!;
      at += 1;
      continue;
    }
    if (lower === '--agent' || lower === '--mode') {
      const value = inline ?? words[at + 1]?.text;
      if (!value) return { key: 'bot.flags.needsValue', params: { flag: lower } };
      if (lower === '--agent') options.agent = value.toLowerCase();
      else options.mode = value;
      at += inline === undefined ? 2 : 1;
      continue;
    }
    // `--plan`, `--accept-edits`, `--read-only`: a Mode on its own, for the Node to read.
    options.mode = word.slice(2);
    at += 1;
  }
  return at;
}

function splitOnce(text: string, separator: string): [string, string | undefined] {
  const at = text.indexOf(separator);
  return at === -1 ? [text, undefined] : [text.slice(0, at), text.slice(at + 1)];
}
