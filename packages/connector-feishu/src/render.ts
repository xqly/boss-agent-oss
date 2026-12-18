/**
 * Rendering. All of it lives on this side of the Control Protocol seam: the
 * Daemon has no opinion about card schemas, button colours or message limits
 * (ADR-0001). The platform-neutral half — the block model, splitting, formatting —
 * is shared with the other Connectors via `@boss/connector-common`; what is
 * Feishu's alone is the interactive-card JSON, the lark_md flavour, and the card's
 * size ceiling.
 *
 * Everything is an interactive card, even a one-line notice. Cards are the only
 * Feishu message that carries buttons and the only one a later PATCH can rewrite,
 * so sending prose as a card too keeps one rendering path rather than two, and lets
 * an outcome be stamped onto anything after the fact.
 */

import {
  fenceLength,
  isWebLink,
  joinFlanked,
  parseInline,
  parseMarkdown,
  safeLanguage,
  splitPlain,
  type Block,
  type InlineSegment,
  type MdBlock,
  type MdInline,
} from '@boss/connector-common';

export {
  code,
  ellipsise,
  formatAge,
  formatCost,
  formatDuration,
  markdown,
  prosePreview,
  splitPlain,
  text,
  type Block,
} from '@boss/connector-common';

/**
 * A card's whole payload may not exceed 30 KB. This is the budget for one text
 * element; anything longer is split across several, and a body that would need
 * more than a card can hold is sent as a file instead (the Connector's job).
 */
export const CARD_TEXT_LIMIT = 8_000;

/** Header tints, by the kind of thing the card is. */
export const TEMPLATE = {
  info: 'blue',
  task: 'turquoise',
  approval: 'orange',
  clarification: 'indigo',
  done: 'green',
  warn: 'yellow',
  error: 'red',
  grave: 'grey',
} as const;

export interface CardText {
  tag: 'plain_text' | 'lark_md';
  content: string;
}
export interface CardButton {
  url?: string;
  tag: 'button';
  text: CardText;
  type: 'default' | 'primary' | 'danger';
  value: Record<string, unknown>;
}
export interface CardDiv {
  tag: 'div';
  text: CardText;
}
export interface CardHr {
  tag: 'hr';
}
export interface CardActionRow {
  tag: 'action';
  actions: CardButton[];
}
export type CardElement = CardDiv | CardHr | CardActionRow;
/** A tag beside a header's title; Feishu shows the first three. */
export interface HeaderTag {
  tag: 'text_tag';
  text: { tag: 'plain_text'; content: string };
  color: 'neutral';
}
export interface CardHeaderJson {
  title: CardText;
  template: string;
  /** The message's category, beside its title (ADR-0044). */
  text_tag_list?: HeaderTag[];
}
export interface Card {
  config: { wide_screen_mode: true; update_multi: true };
  header?: CardHeaderJson;
  elements: CardElement[];
}

/**
 * A JSON 2.0 card for an agent reply. Pending requests use the same Markdown
 * renderer with callback buttons; see pending-card.ts.
 */
export interface CardMarkdown {
  tag: 'markdown';
  content: string;
}
export interface ProseCard {
  schema: '2.0';
  config: { update_multi: true };
  header?: CardHeaderJson;
  body: { elements: CardMarkdown[] };
}

/** Feishu draws at most this many tables in one markdown element. */
const TABLES_PER_ELEMENT = 4;

/**
 * lark_md treats these as markup. Escaping is for values that came from outside —
 * an agent's output, a file path, an Operator's words — so a stray asterisk in a
 * commit message does not turn the rest of the line bold. Text this file marks up
 * itself (via {@link bold} and {@link codeSpan}) is escaped *before* it is wrapped,
 * exactly as the Telegram Connector escapes before adding its HTML tags.
 */
export function escapeLarkMd(value: string): string {
  // `<` would open one of the tags lark_md draws, `<at>` or `<font>` or `<text_tag>`, so it
  // goes as the entity Feishu's guide gives for it.
  return value.replace(/([\\*_~`[\]])/g, '\\$1').replace(/</g, '&#60;');
}

export function bold(value: string): string {
  return `**${escapeLarkMd(value)}**`;
}

export function italic(value: string): string {
  return `_${escapeLarkMd(value)}_`;
}

/** Inline monospace. Backticks cannot be escaped inside lark_md code, so they go. */
export function codeSpan(value: string): string {
  return `\`${value.replace(/`/g, '')}\``;
}

export function larkMd(content: string): CardText {
  return { tag: 'lark_md', content };
}

export function plain(content: string): CardText {
  return { tag: 'plain_text', content };
}

/** A block of lark_md. The content is taken as-is: mark up or escape before this. */
export function div(content: string): CardDiv {
  return { tag: 'div', text: larkMd(content) };
}

export const hr: CardHr = { tag: 'hr' };

export function button(label: string, value: Record<string, unknown>, type: CardButton['type'] = 'default'): CardButton {
  return { tag: 'button', text: plain(label), type, value };
}

export function actionRow(buttons: CardButton[]): CardActionRow {
  return { tag: 'action', actions: buttons };
}

export function card(elements: CardElement[], header?: { title: string; template?: string }): Card {
  return {
    config: { wide_screen_mode: true, update_multi: true },
    ...(header ? { header: { title: plain(header.title), template: header.template ?? TEMPLATE.info } } : {}),
    elements,
  };
}

/**
 * Turns rendering blocks into card elements.
 *
 * The legacy-card fallback escapes text and Markdown alike; code becomes a fenced block,
 * left verbatim because the whole point of showing a command is that the Operator
 * sees exactly the characters that will run. An empty text block is dropped rather
 * than rendered as an empty grey rectangle.
 */
export function blocksToElements(blocks: Block[]): CardElement[] {
  const out: CardElement[] = [];
  for (const block of blocks) {
    if (block.kind !== 'code') {
      if (block.text.trim() === '') continue;
      for (const part of splitPlain(block.text, CARD_TEXT_LIMIT)) out.push(div(escapeLarkMd(part)));
    } else {
      // The fence markers cost a few characters; leave room so a split part plus its
      // fence still fits.
      for (const part of splitPlain(block.text, CARD_TEXT_LIMIT - 16)) out.push(div(fence(part, block.language)));
    }
  }
  return out;
}

/** Splits an already-marked-up lark_md string into one div per text-limit chunk. */
export function bodyDivs(markdown: string): CardDiv[] {
  return splitPlain(markdown, CARD_TEXT_LIMIT).map((part) => div(part));
}

function fence(body: string, language?: string): string {
  const marker = '`'.repeat(fenceLength(body, '`', 3));
  return `${marker}${language ?? ''}\n${body}\n${marker}`;
}

export function proseCard(contents: string[], header?: { title: string; template?: string }): ProseCard {
  return {
    schema: '2.0',
    config: { update_multi: true },
    ...(header ? { header: { title: plain(header.title), template: header.template ?? TEMPLATE.info } } : {}),
    body: { elements: contents.map((content) => ({ tag: 'markdown', content })) },
  };
}

/**
 * Escapes text for a JSON 2.0 markdown element the way Feishu's guide says to: as
 * `&#N;` entities, which CommonMark decodes in text, rather than backslashes,
 * which the guide never promises there. Inside a code span or a fence nothing is
 * decoded, so nothing there is escaped either. `<` would open one of the HTML tags
 * 2.0 understands; `$` is on Feishu's own list.
 */
export function escapeProse(value: string): string {
  return value.replace(/[\\*_~`[\]<$]/g, entity);
}

/**
 * lark_md this file wrote, made fit for a JSON 2.0 markdown element: its backslash
 * escapes become entities, and so do the characters {@link escapeProse} escapes.
 */
export function larkMdForProse(value: string): string {
  return value.replace(/\\([\\*_~`[\]])/g, (_, char: string) => entity(char)).replace(/[<$]/g, entity);
}

function entity(char: string): string {
  return `&#${char.charCodeAt(0)};`;
}

/**
 * Agent prose, read as Markdown and written back for a JSON 2.0 markdown element:
 * one string per element, each within the text ceiling and Feishu's four tables.
 *
 * Rewritten rather than passed through, so that what reaches Feishu is only what
 * this file chose to send: text is escaped like any other outside value, so an
 * agent cannot write an `<at id=all>` or a `<font>` into the Operator's chat; a
 * link that is not a web address (a file path, mostly) is shown as its label; list
 * nesting is re-indented to the four spaces Feishu wants, whatever the agent used;
 * and a heading is sized for a card, not a page. Lines inside a paragraph are kept
 * apart with `<br>`, since Feishu may run a bare newline into a space.
 */
export function markdownToCard(source: string): string[] {
  const contents: string[] = [];
  let content = '';
  let tables = 0;
  for (const piece of parseMarkdown(source).flatMap(blockPieces)) {
    const tooLong = content !== '' && content.length + 2 + piece.text.length > CARD_TEXT_LIMIT;
    if (tooLong || (piece.table && tables === TABLES_PER_ELEMENT)) {
      contents.push(content);
      content = '';
      tables = 0;
    }
    content = content === '' ? piece.text : `${content}\n\n${piece.text}`;
    if (piece.table) tables++;
  }
  if (content !== '') contents.push(content);
  return contents;
}

interface Piece {
  text: string;
  table?: true;
}

function blockPieces(block: MdBlock): Piece[] {
  switch (block.kind) {
    case 'heading': {
      const text = `${'#'.repeat(Math.min(block.level + 2, 5))} ${inlineCard(parseInline(block.text))}`;
      return text.length <= CARD_TEXT_LIMIT ? [{ text }] : literalPieces(block.text, CARD_TEXT_LIMIT);
    }
    case 'paragraph':
      return grouped(block.lines.map((line) => ({ text: inlineCard(parseInline(line)), literal: line })), '<br>');
    case 'quote': {
      // A blank line inside a quote starts a new paragraph of it; the rest are breaks.
      const paragraphs = block.lines.join('\n').split(/\n{2,}/);
      return grouped(
        paragraphs.map((paragraph) => ({ text: `> ${paragraph.split('\n').map((line) => inlineCard(parseInline(line))).join('<br>')}`, literal: paragraph })),
        '\n>\n',
      );
    }
    case 'list':
      return grouped(
        block.items.map((item) => {
          const marker = item.ordered ? `${item.number}.` : '-';
          const box = item.checked === null ? '' : item.checked ? '☑ ' : '☐ ';
          const body = item.text.split('\n').map((line) => inlineCard(parseInline(line))).join('<br>');
          const lead = `${'    '.repeat(item.depth)}${marker} ${box}`;
          return { text: `${lead}${body}`, literal: `${lead}${item.text}` };
        }),
        '\n',
      );
    case 'code': {
      if (block.text.trim() === '') return [];
      const language = safeLanguage(block.language) ?? '';
      const marker = '`'.repeat(fenceLength(block.text, '`', 3));
      const room = CARD_TEXT_LIMIT - 2 * marker.length - language.length - 2;
      return splitPlain(block.text, room).map((part) => ({ text: `${marker}${language}\n${part}\n${marker}` }));
    }
    case 'table': {
      const row = (cells: string[]): string => `| ${cells.map((cell) => inlineCard(parseInline(cell), true)).join(' | ')} |`;
      const literalRow = (cells: string[]): string => `| ${cells.join(' | ')} |`;
      const head = `${row(block.header)}\n|${block.header.map(() => ' --- ').join('|')}|`;
      if (head.length >= CARD_TEXT_LIMIT - 8) return literalPieces([block.header, ...block.rows].map(literalRow).join('\n'), CARD_TEXT_LIMIT);
      // A table too long for one element is several, each under its own header.
      return grouped(block.rows.map((cells) => ({ text: row(cells), literal: literalRow(cells) })), '\n', CARD_TEXT_LIMIT - head.length - 1).map((part) => ({
        text: `${head}\n${part.text}`,
        table: true as const,
      }));
    }
    case 'rule':
      return [{ text: '<hr>' }];
  }
}

/** Oversized inline markup falls back to source text before splitting, never half a code span, tag or entity. */
function literalPieces(source: string, limit: number): Piece[] {
  return splitPlain(source, Math.max(1, Math.floor(limit / 8))).map((part) => ({ text: escapeProse(part) }));
}

/** Lines joined by `separator` into pieces that fit. */
function grouped(lines: Array<{ text: string; literal: string }>, separator: string, limit = CARD_TEXT_LIMIT): Piece[] {
  const pieces: Piece[] = [];
  let current = '';
  for (const { text: line } of lines.flatMap((value): Piece[] => value.text.length > limit ? literalPieces(value.literal, limit) : [value])) {
    if (current !== '' && current.length + separator.length + line.length > limit) {
      pieces.push({ text: current });
      current = '';
    }
    current = current === '' ? line : `${current}${separator}${line}`;
  }
  if (current !== '') pieces.push({ text: current });
  return pieces;
}

function inlineCard(nodes: MdInline[], inTable = false): string {
  return joinFlanked(
    nodes.map((node): InlineSegment => {
      switch (node.kind) {
        case 'text': {
          const escaped = escapeProse(node.text);
          return inTable ? escaped.replace(/\|/g, entity) : escaped;
        }
        case 'code': {
          // An entity would show as itself in code, so a pipe there is GFM's `\|`.
          const value = inTable ? node.text.replace(/\|/g, '\\|') : node.text;
          const marker = '`'.repeat(fenceLength(value, '`', 1));
          const pad = value.startsWith('`') || value.endsWith('`') ? ' ' : '';
          return `${marker}${pad}${value}${pad}${marker}`;
        }
        case 'strong':
          return { open: '**', inner: inlineCard(node.children, inTable), close: '**' };
        case 'em':
          return { open: '*', inner: inlineCard(node.children, inTable), close: '*' };
        case 'strike':
          return { open: '~~', inner: inlineCard(node.children, inTable), close: '~~' };
        case 'link':
          return isWebLink(node.href) ? `[${inlineCard(node.children, inTable)}](${linkTarget(node.href)})` : inlineCard(node.children, inTable);
      }
    }),
  );
}

/** A web address as a Markdown link target: nothing in it can end the target early. */
function linkTarget(href: string): string {
  return href.replace(/[()|]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);
}

/** "about 9m59s" is a strange thing to say. Only used where the text says "about". */
export function roundToMinute(ms: number): number {
  return Math.max(Math.round(ms / 60_000), 1) * 60_000;
}
