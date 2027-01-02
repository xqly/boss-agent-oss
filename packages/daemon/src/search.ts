import { createFinder, projectDisplayName, SEARCH_HITS_MAX, sentenceAt, type SearchHit, type SessionArchiveFilter } from '@boss/protocol';
import type { EventLog } from './eventlog.js';
import { readHistory, SPOKEN_KINDS } from './history.js';

/** What to look for, and among which Sessions (ADR-0061). */
export interface SearchScope {
  text: string;
  archive: SessionArchiveFilter;
  /** Only one Project's Sessions, by its name on this Node, or one Repository's. */
  project: string | null;
  repository: string | null;
  limit: number;
}

/** A hit before its Session is described. */
export type Found = Omit<SearchHit, 'session'> & { id: string };

/** A search works this long at a time, then lets the Daemon do what came in meanwhile: an agent's hooks wait on it. */
const SLICE_MS = 8;
const pause = () => new Promise<void>((resolve) => { setImmediate(resolve); });

/**
 * Finds the Sessions whose Title, Project's name and conversation hold every word of `scope.text`
 * between them: first those whose Title and Project do alone, then the others, each most recently
 * active first. It looks through what `readHistory` gives the page, so that a place found here is
 * there when the conversation opens. `stopped` ends it early: the database is about to close.
 */
export async function searchSessions(log: EventLog, scope: SearchScope, stopped: () => boolean = () => false): Promise<{ found: Found[]; more: boolean }> {
  const finder = createFinder(scope.text);
  if (!finder) return { found: [], more: false };
  const limit = Math.min(Math.max(1, scope.limit), SEARCH_HITS_MAX);
  const named: Found[] = [];
  const said: Found[] = [];
  const unread: Array<{ id: string; missing: number[] }> = [];
  for (const row of log.listTasks(-1, scope.archive).sort((a, b) => b.last_activity_at - a.last_activity_at)) {
    if (scope.project !== null && row.project !== scope.project || scope.repository !== null && row.repository !== scope.repository) continue;
    const name = `${row.title ?? ''}\n${projectDisplayName(row.project, row.cwd)}`;
    const missing = finder.words.flatMap((_, word) => (finder.has(name, word) ? [] : [word]));
    if (missing.length === 0) named.push({ id: row.id, named: true, said: null, places: 0 });
    else unread.push({ id: row.id, missing });
  }
  const patterns = finder.words.map(payloadPattern);
  const holds = log.payloadSearch(SPOKEN_KINDS);
  let since = performance.now();
  for (const { id, missing } of unread) {
    // One more than is asked for, to know that there are more.
    if (named.length + said.length > limit) break;
    if (performance.now() - since > SLICE_MS) {
      await pause();
      if (stopped()) break;
      since = performance.now();
    }
    if (!missing.every((word) => holds(id, patterns[word]!))) continue;
    const messages = readHistory(log, id).entries.flatMap((entry): Array<NonNullable<SearchHit['said']>> => (
      entry.kind === 'prompt' ? [{ kind: 'prompt', at: entry.at, text: entry.text }]
        : entry.kind === 'output' ? [{ kind: 'output', at: entry.at, text: shownWords(entry.text) }] : []));
    const texts = messages.map((message) => message.text);
    if (!missing.every((word) => texts.some((text) => finder.has(text, word)))) continue;
    const { places, best } = finder.find(texts);
    const place = places[best];
    if (!place) continue;
    const { kind, at, text } = messages[place.text]!;
    said.push({ id, named: false, said: { kind, at, text: sentenceAt(text, place.from) }, places: places.length });
  }
  return { found: [...named, ...said].slice(0, limit), more: named.length + said.length > limit };
}

/**
 * A `LIKE` pattern that any message showing this word matches, as an event's payload holds it, and some others do
 * too: the page decides on the words it shows, and there a mark of Markdown may have stood between two characters.
 */
function payloadPattern(word: string): string {
  let pattern = '%';
  let before = '';
  for (const char of word) {
    if (!/[a-z0-9]/i.test(char) || !/[a-z0-9]/i.test(before)) pattern += '%';
    before = char;
    // Written another way in JSON, or perhaps as an entity.
    if (/["\\<>&'\u00a0]/.test(char)) continue;
    // SQLite knows the two cases of ASCII's letters alone.
    pattern += char > '\x7f' && char.toLowerCase() !== char.toUpperCase() ? '_' : char.replace(/[%_]/, '\\$&');
  }
  return `${pattern}%`;
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: '\'', nbsp: '\u00a0' };

/** One line without the marks in it: emphasis, a link's address, an escape. What is between backticks stays as it is. */
function wordsOfLine(line: string): string {
  const code: string[] = [];
  return line
    .replace(/(`+)(?!`)(.*?[^`])\1(?!`)/g, (_, _mark, said: string) => `\0${code.push(said) - 1}\0`)
    .replace(/!?\[([^\]\n]*)\]\((?:[^()\n]|\([^()\n]*\))*\)/g, '$1')
    .replace(/<((?:https?:\/\/|mailto:)[^\s<>]+)>/g, '$1')
    .replace(/(?<!\\)(\*\*|~~)(?=\S)(.+?)(?<=\S)\1/g, '$2')
    .replace(/(?<![\\*\w])\*(?=[^\s*])([^*\n]*[^\s*\\]|[^\s*\\])\*(?!\*)/g, '$1')
    .replace(/(?<![\\\w])(_{1,2})(?=[^\s_])(.*?[^\s_\\])\1(?!\w)/g, '$2')
    .replace(/\\([!-/:-@[-`{-~])/g, '$1')
    .replace(/&(amp|lt|gt|quot|apos|nbsp);/g, (_, name: string) => ENTITIES[name]!)
    .split('\0').map((part, index) => (index % 2 === 1 ? code[Number(part)] ?? part : part)).join('');
}

/**
 * An agent's Markdown as the words the page shows of it, line by line: its marks, a link's address and a code
 * block's language are left out, and what is code stays as it is written.
 */
export function shownWords(markdown: string): string {
  let fence = '';
  const shown: string[] = [];
  for (const line of markdown.split('\n')) {
    const mark = /^[ \t>]*(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      if (mark && mark[1]!.startsWith(fence) && !mark[2]!.trim()) fence = '';
      else shown.push(line);
    } else if (mark && !(mark[1]!.startsWith('`') && mark[2]!.includes('`'))) {
      fence = mark[1]!;
    } else if (!/^[ \t]*\|?[ \t:|-]*-{3,}[ \t:|-]*$/.test(line)) {
      const row = /^[ \t]*\|(.*?)\|?[ \t]*$/.exec(line);
      shown.push(row ? row[1]!.split(/(?<!\\)\|/).map((cell) => wordsOfLine(cell.replace(/\\\|/g, '|')).trim()).join(' · ')
        : wordsOfLine(line.replace(/^[ \t]*(?:#{1,6}[ \t]+|>[ \t]?|[-*+][ \t]+(?:\[[ xX]\][ \t]+)?|\d+[.)][ \t]+)+/, '')));
    }
  }
  return shown.join('\n');
}
