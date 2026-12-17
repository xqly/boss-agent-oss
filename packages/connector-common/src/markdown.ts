/**
 * Agent prose, read as the Markdown it is.
 *
 * Claude and Codex answer in Markdown — headings, lists, tables, fenced code — and
 * shown as escaped text that reads as a wall of asterisks and pipes. This parses
 * the part of CommonMark agents actually write into a small block-and-inline model,
 * and each Connector renders the model in its own markup: Feishu card markdown,
 * Telegram HTML, DingTalk markdown. How a table comes out where a platform has no
 * tables is that Connector's decision; what counts as a table is decided once, here.
 *
 * Deliberately not a full CommonMark parser: no HTML blocks, no reference links, no
 * lazy continuation, no indented code. What it does not recognise stays text, and a
 * renderer escapes text, so the worst a misreading can do is show a stray `*`.
 * Every block comes out closed — a fence cut off by a teaser still ends — so a
 * renderer never has to repair one.
 *
 * Only agent prose goes through this. An Approval's command is shown exactly as it
 * will run and is never read as Markdown (ARCHITECTURE §4.7).
 */

export interface MdListItem {
  /** Nesting depth, 0 for a top-level item. */
  depth: number;
  ordered: boolean;
  /** The number an ordered item was written with; 0 for a bullet. */
  number: number;
  /** A task-list box: true for `[x]`, false for `[ ]`, null when there is none. */
  checked: boolean | null;
  /** The item's text; its continuation lines, if any, joined by `\n`. */
  text: string;
}

export type MdBlock =
  | { kind: 'heading'; level: number; text: string }
  | { kind: 'paragraph'; lines: string[] }
  | { kind: 'list'; items: MdListItem[] }
  | { kind: 'quote'; lines: string[] }
  | { kind: 'code'; text: string; language?: string }
  | { kind: 'table'; header: string[]; rows: string[][] }
  | { kind: 'rule' };

export type MdInline =
  | { kind: 'text'; text: string }
  | { kind: 'code'; text: string }
  | { kind: 'strong' | 'em' | 'strike'; children: MdInline[] }
  | { kind: 'link'; href: string; children: MdInline[] };

const FENCE_OPEN = /^( *)(`{3,}|~{3,})(.*)$/;
const HEADING = /^ {0,3}(#{1,6})(?:[ \t]+(.*?))?(?:[ \t]+#+)?[ \t]*$/;
const RULE = /^ {0,3}(?:(?:-[ \t]*){3,}|(?:\*[ \t]*){3,}|(?:_[ \t]*){3,})$/;
const SETEXT = /^ {0,3}(=+|-+)[ \t]*$/;
const LIST_ITEM = /^( *)([-*+]|\d{1,9}[.)])(?:[ \t]+(.*))?$/;
const QUOTE = /^ {0,3}> ?(.*)$/;
const TABLE_DELIMITER = /^ *\|? *:?-+:? *(?:\| *:?-+:? *)*\|? *$/;
const TASK_BOX = /^\[([ xX])\][ \t]+/;

export function parseMarkdown(source: string): MdBlock[] {
  const lines = source.replace(/\r\n?/g, '\n').split('\n').map(expandTabs);
  const blocks: MdBlock[] = [];
  let paragraph: string[] = [];
  const endParagraph = (): void => {
    if (paragraph.length > 0) blocks.push({ kind: 'paragraph', lines: paragraph });
    paragraph = [];
  };

  let index = 0;
  while (index < lines.length) {
    const line = lines[index]!;

    if (line.trim() === '') {
      endParagraph();
      index++;
      continue;
    }

    const fence = openFence(line);
    if (fence) {
      endParagraph();
      const body: string[] = [];
      index++;
      while (index < lines.length && !closesFence(lines[index]!, fence.marker)) {
        body.push(dedent(lines[index]!, fence.indent));
        index++;
      }
      index++; // the closing fence, or the end of the text
      blocks.push(fence.language ? { kind: 'code', text: body.join('\n'), language: fence.language } : { kind: 'code', text: body.join('\n') });
      continue;
    }

    const setext = paragraph.length > 0 ? SETEXT.exec(line) : null;
    if (setext) {
      const text = paragraph.join(' ');
      paragraph = [];
      blocks.push({ kind: 'heading', level: setext[1]!.startsWith('=') ? 1 : 2, text });
      index++;
      continue;
    }

    const heading = HEADING.exec(line);
    if (heading) {
      endParagraph();
      const text = (heading[2] ?? '').trim();
      if (text !== '') blocks.push({ kind: 'heading', level: heading[1]!.length, text });
      index++;
      continue;
    }

    if (RULE.test(line)) {
      endParagraph();
      blocks.push({ kind: 'rule' });
      index++;
      continue;
    }

    if (QUOTE.test(line)) {
      endParagraph();
      const quoted: string[] = [];
      while (index < lines.length) {
        const match = QUOTE.exec(lines[index]!);
        if (!match) break;
        quoted.push(match[1]!.trim());
        index++;
      }
      blocks.push({ kind: 'quote', lines: dropBlankEdges(quoted) });
      continue;
    }

    const next = lines[index + 1];
    if (line.includes('|') && next !== undefined && next.includes('|') && TABLE_DELIMITER.test(next)) {
      const header = splitRow(line);
      if (splitRow(next).length === header.length) {
        endParagraph();
        const rows: string[][] = [];
        index += 2;
        while (index < lines.length && lines[index]!.trim() !== '' && lines[index]!.includes('|')) {
          const cells = splitRow(lines[index]!);
          rows.push(header.map((_, column) => cells[column] ?? ''));
          index++;
        }
        blocks.push({ kind: 'table', header, rows });
        continue;
      }
    }

    if (LIST_ITEM.test(line)) {
      endParagraph();
      index = parseList(lines, index, blocks);
      continue;
    }

    paragraph.push(line.trim());
    index++;
  }
  endParagraph();
  return blocks;
}

/**
 * One list, from its first item to the first line that belongs to something else.
 * Nesting is read from indentation, relative to the items above rather than to a
 * fixed width: agents indent by two, three or four, and all of them mean "under".
 * A blank line ends the list unless more of it follows, so a loose list stays one.
 */
function parseList(lines: string[], start: number, blocks: MdBlock[]): number {
  const items: MdListItem[] = [];
  const indents: number[] = [];
  let index = start;

  while (index < lines.length) {
    const line = lines[index]!;

    if (line.trim() === '') {
      let ahead = index + 1;
      while (ahead < lines.length && lines[ahead]!.trim() === '') ahead++;
      const following = lines[ahead];
      if (following === undefined || openFence(following) || !(LIST_ITEM.test(following) || leadingSpaces(following) >= 2)) break;
      index = ahead;
      continue;
    }

    // A fence inside an item ends the list here; the code is shown on its own and the
    // list, if it goes on, picks up again after it.
    if (openFence(line)) break;

    const item = LIST_ITEM.exec(line);
    if (item && !RULE.test(line)) {
      const indent = item[1]!.length;
      while (indents.length > 0 && indent < indents[indents.length - 1]!) indents.pop();
      if (indents.length === 0 || indent >= indents[indents.length - 1]! + 2) indents.push(indent);
      const marker = item[2]!;
      const ordered = /\d/.test(marker);
      let body = (item[3] ?? '').trim();
      let checked: boolean | null = null;
      const box = TASK_BOX.exec(body);
      if (box) {
        checked = box[1] !== ' ';
        body = body.slice(box[0].length);
      }
      items.push({ depth: indents.length - 1, ordered, number: ordered ? Number.parseInt(marker, 10) : 0, checked, text: body });
      index++;
      continue;
    }

    const last = items[items.length - 1];
    if (last && leadingSpaces(line) >= 2) {
      last.text = last.text === '' ? line.trim() : `${last.text}\n${line.trim()}`;
      index++;
      continue;
    }
    break;
  }

  blocks.push({ kind: 'list', items });
  return index;
}

function openFence(line: string): { indent: number; marker: string; language?: string } | null {
  const match = FENCE_OPEN.exec(line);
  if (!match) return null;
  const marker = match[2]!;
  const info = match[3]!.trim();
  // A backtick fence's info string may not hold a backtick: "```js``` inline" is not a fence.
  if (marker.startsWith('`') && info.includes('`')) return null;
  const language = info.split(/\s+/)[0] ?? '';
  return language ? { indent: match[1]!.length, marker, language } : { indent: match[1]!.length, marker };
}

function closesFence(line: string, marker: string): boolean {
  const trimmed = line.trim();
  return trimmed.length >= marker.length && trimmed === marker[0]!.repeat(trimmed.length);
}

/** Cells of a table row, split on the pipes that are neither escaped nor inside code. */
function splitRow(line: string): string[] {
  let row = line.trim();
  if (row.startsWith('|')) row = row.slice(1);
  if (row.endsWith('|') && !row.endsWith('\\|')) row = row.slice(0, -1);
  const cells: string[] = [];
  let cell = '';
  let inCode = 0;
  for (let index = 0; index < row.length; index++) {
    const char = row[index]!;
    if (char === '\\' && row[index + 1] === '|') {
      cell += '|';
      index++;
    } else if (char === '`') {
      const run = runLength(row, index, '`');
      inCode = inCode === 0 ? run : inCode === run ? 0 : inCode;
      cell += row.slice(index, index + run);
      index += run - 1;
    } else if (char === '|' && inCode === 0) {
      cells.push(cell.trim());
      cell = '';
    } else {
      cell += char;
    }
  }
  cells.push(cell.trim());
  return cells;
}

function expandTabs(line: string): string {
  return line.replace(/^[ \t]+/, (lead) => lead.replace(/\t/g, '    '));
}

function leadingSpaces(line: string): number {
  return line.length - line.trimStart().length;
}

function dedent(line: string, by: number): string {
  return line.slice(Math.min(by, leadingSpaces(line)));
}

function dropBlankEdges(lines: string[]): string[] {
  let start = 0;
  let end = lines.length;
  while (start < end && lines[start] === '') start++;
  while (end > start && lines[end - 1] === '') end--;
  return lines.slice(start, end);
}

/* ── inline ──────────────────────────────────────────────────────────── */

const ESCAPABLE = /[!-/:-@[-`{-~]/;
const WORD = /[\p{L}\p{N}]/u;
const AUTOLINK = /^<((?:https?|mailto):[^\s<>]+)>/;

/**
 * Code spans, emphasis, strikethrough and links.
 *
 * Emphasis is read more leniently than CommonMark's flanking rules, which is the
 * point: `**粗体：**文字` is bold here and literal asterisks on GitHub, and agents
 * writing Chinese hit that constantly. What it keeps from the rules is what stops
 * false positives — a delimiter has to touch its text (`2 * 3 * 4` is arithmetic),
 * and `_` never opens or closes inside a word (`snake_case_name` stays one name).
 */
export function parseInline(source: string): MdInline[] {
  const out: MdInline[] = [];
  let buffer = '';
  const flush = (): void => {
    if (buffer !== '') out.push({ kind: 'text', text: buffer });
    buffer = '';
  };

  let index = 0;
  while (index < source.length) {
    const char = source[index]!;

    if (char === '\\' && index + 1 < source.length && ESCAPABLE.test(source[index + 1]!)) {
      buffer += source[index + 1];
      index += 2;
      continue;
    }

    if (char === '`') {
      const run = runLength(source, index, '`');
      const close = findRun(source, index + run, '`', run);
      if (close >= 0) {
        flush();
        out.push({ kind: 'code', text: trimCode(source.slice(index + run, close)) });
        index = close + run;
      } else {
        buffer += source.slice(index, index + run);
        index += run;
      }
      continue;
    }

    if (char === '[' || (char === '!' && source[index + 1] === '[')) {
      const link = readLink(source, char === '!' ? index + 1 : index);
      if (link) {
        flush();
        const label = link.label === '' ? [{ kind: 'text' as const, text: link.href }] : parseInline(link.label);
        out.push({ kind: 'link', href: link.href, children: label });
        index = link.end;
        continue;
      }
    }

    if (char === '<') {
      const auto = AUTOLINK.exec(source.slice(index));
      if (auto) {
        flush();
        out.push({ kind: 'link', href: auto[1]!, children: [{ kind: 'text', text: auto[1]! }] });
        index += auto[0].length;
        continue;
      }
    }

    if (char === '*' || char === '_' || char === '~') {
      const run = runLength(source, index, char);
      const span = readEmphasis(source, index, char, run);
      if (span) {
        flush();
        out.push(span.node);
        index = span.end;
      } else {
        buffer += source.slice(index, index + run);
        index += run;
      }
      continue;
    }

    buffer += char;
    index++;
  }
  flush();
  return out;
}

/** The text an inline run shows, with every bit of markup gone. */
export function plainInline(nodes: MdInline[]): string {
  return nodes.map((node) => (node.kind === 'text' || node.kind === 'code' ? node.text : plainInline(node.children))).join('');
}

function readEmphasis(source: string, at: number, char: string, run: number): { node: MdInline; end: number } | null {
  const lengths = char === '~' ? (run === 2 ? [2] : []) : run >= 3 ? [3, 2, 1] : run === 2 ? [2] : [1];
  for (const length of lengths) {
    const after = source[at + length];
    if (after === undefined || /\s/.test(after)) continue;
    if (char === '_' && at > 0 && WORD.test(source[at - 1]!)) continue;
    const close = findCloser(source, at + length, char, length);
    if (close < 0) continue;
    const children = parseInline(source.slice(at + length, close));
    const end = close + length;
    if (char === '~') return { node: { kind: 'strike', children }, end };
    if (length === 3) return { node: { kind: 'strong', children: [{ kind: 'em', children }] }, end };
    return { node: { kind: length === 2 ? 'strong' : 'em', children }, end };
  }
  return null;
}

/**
 * Where a delimiter run of exactly `length` closes, skipping escapes, code spans and
 * runs of a different length — so `*a **b** c*` closes on its last star, with the
 * bold inside it, rather than on the first of the pair.
 */
function findCloser(source: string, from: number, char: string, length: number): number {
  let index = from;
  while (index < source.length) {
    const current = source[index]!;
    if (current === '\\') {
      index += 2;
      continue;
    }
    if (current === '`') {
      const run = runLength(source, index, '`');
      const close = findRun(source, index + run, '`', run);
      index = close >= 0 ? close + run : index + run;
      continue;
    }
    if (current === char) {
      const run = runLength(source, index, char);
      const before = source[index - 1]!;
      const after = source[index + run];
      if (run === length && index > from && !/\s/.test(before) && !(char === '_' && after !== undefined && WORD.test(after))) return index;
      index += run;
      continue;
    }
    index++;
  }
  return -1;
}

/** `[label](href "title")`, starting at the `[`. Null when it is not one. */
function readLink(source: string, open: number): { label: string; href: string; end: number } | null {
  let depth = 0;
  let index = open;
  for (; index < source.length; index++) {
    const char = source[index];
    if (char === '\\') {
      index++;
      continue;
    }
    if (char === '[') depth++;
    else if (char === ']' && --depth === 0) break;
  }
  if (index >= source.length || source[index + 1] !== '(') return null;
  const label = source.slice(open + 1, index);

  let cursor = index + 2;
  while (source[cursor] === ' ') cursor++;
  let href = '';
  if (source[cursor] === '<') {
    const close = source.indexOf('>', cursor);
    if (close < 0) return null;
    href = source.slice(cursor + 1, close);
    cursor = close + 1;
  } else {
    let parens = 0;
    for (; cursor < source.length; cursor++) {
      const char = source[cursor]!;
      if (/\s/.test(char)) break;
      if (char === '(') parens++;
      else if (char === ')') {
        if (parens === 0) break;
        parens--;
      }
      href += char;
    }
  }
  const title = /^\s+(?:"[^"]*"|'[^']*'|\([^)]*\))/.exec(source.slice(cursor));
  if (title) cursor += title[0].length;
  while (source[cursor] === ' ') cursor++;
  if (source[cursor] !== ')') return null;
  return { label, href: href.replace(/\\([!-/:-@[-`{-~])/g, '$1'), end: cursor + 1 };
}

function trimCode(value: string): string {
  const flat = value.replace(/\n/g, ' ');
  return flat.length >= 2 && flat.startsWith(' ') && flat.endsWith(' ') && flat.trim() !== '' ? flat.slice(1, -1) : flat;
}

function runLength(source: string, at: number, char: string): number {
  let end = at;
  while (source[end] === char) end++;
  return end - at;
}

/** The next run of exactly `length` copies of `char` at or after `from`. */
function findRun(source: string, from: number, char: string, length: number): number {
  let index = source.indexOf(char, from);
  while (index >= 0) {
    const run = runLength(source, index, char);
    if (run === length) return index;
    index = source.indexOf(char, index + run);
  }
  return -1;
}

/* ── shared by the renderers ─────────────────────────────────────────── */

/** True for an address worth making tappable: http(s) with a host, nothing a client would choke on. */
export function isWebLink(href: string): boolean {
  if (!/^https?:\/\/[^\s<>"]+$/i.test(href)) return false;
  try {
    return new URL(href).host !== '';
  } catch {
    return false;
  }
}

/**
 * The longest run of `char` in `value`, plus one and at least `min`. A fence or a
 * code span is built this long so the text inside it can never close it early.
 */
export function fenceLength(value: string, char: string, min: number): number {
  let longest = 0;
  for (const match of value.matchAll(new RegExp(`${char}+`, 'g'))) longest = Math.max(longest, match[0].length);
  return Math.max(longest + 1, min);
}

/** A language name safe to put in a fence or a class attribute, or undefined. */
export function safeLanguage(language: string | undefined): string | undefined {
  return language && /^[\w+#.-]{1,32}$/.test(language) ? language : undefined;
}

/**
 * A table read row by row, for platforms that cannot draw one: each row becomes a
 * line led by its first cell. Two columns read as "first — second"; more name each
 * value by its column. On a phone that beats a grid that wraps mid-cell.
 */
export function tableAsLines(table: { header: string[]; rows: string[][] }): Array<{ lead: string; rest: Array<{ label: string; value: string }> }> {
  return table.rows.map((row) => ({
    lead: row[0] ?? '',
    rest: row
      .slice(1)
      .map((value, column) => ({ label: table.header.length > 2 ? (table.header[column + 1] ?? '') : '', value }))
      .filter((cell) => cell.value !== ''),
  }));
}

/**
 * A rendered inline run for a Markdown dialect: plain strings, and emphasis as its
 * delimiters and what they wrap.
 */
export type InlineSegment = string | { open: string; inner: string; close: string };

const PUNCTUATION = /[\p{P}\p{S}]/u;
const SPACE = /\s/u;

/**
 * Joins segments, spacing a delimiter off its neighbour only where CommonMark
 * would otherwise not read it as one. A strict parser will not close `**` that has
 * punctuation inside and a letter outside, so `**注意：**请重启` and
 * `改了**`a.ts`**文件` come out as literal asterisks — and agents writing Chinese
 * write exactly that all the time. A space there is the fix Feishu's own guide gives.
 */
export function joinFlanked(segments: InlineSegment[]): string {
  let out = '';
  segments.forEach((segment, at) => {
    if (typeof segment === 'string') {
      out += segment;
      return;
    }
    const next = segments[at + 1];
    const after = firstChar(next === undefined ? '' : typeof next === 'string' ? next : next.open);
    const wordy = (char: string): boolean => char !== '' && !SPACE.test(char) && !PUNCTUATION.test(char);
    const before = wordy(lastChar(out)) && PUNCTUATION.test(firstChar(segment.inner)) ? ' ' : '';
    const behind = wordy(after) && PUNCTUATION.test(lastChar(segment.inner)) ? ' ' : '';
    out += `${before}${segment.open}${segment.inner}${segment.close}${behind}`;
  });
  return out;
}

function firstChar(value: string): string {
  return value === '' ? '' : String.fromCodePoint(value.codePointAt(0)!);
}

function lastChar(value: string): string {
  return Array.from(value.slice(-2)).pop() ?? '';
}
