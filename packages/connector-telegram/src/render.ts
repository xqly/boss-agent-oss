/**
 * Rendering. All of it lives on this side of the Control Protocol seam: the
 * Daemon has no opinion about markdown flavours, button rows or message limits
 * (ADR-0001). The platform-neutral half — the block model, splitting, formatting —
 * is shared with the other Connectors via `@boss/connector-common`; what is
 * Telegram's alone is the HTML markup and the 4096-character ceiling.
 *
 * HTML parse mode throughout, not MarkdownV2 — escaping it correctly is far less
 * error-prone, and agent output is full of the exact characters MarkdownV2 cares
 * about.
 */

import {
  isWebLink,
  parseInline,
  parseMarkdown,
  plainInline,
  safeLanguage,
  splitPlain,
  tableAsLines,
  type Block,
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
 * 4096 is the hard ceiling and the API **rejects** rather than truncates, so leave
 * room for a header or footer the caller may prepend.
 */
export const DEFAULT_LIMIT = 3_800;

export function escapeHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

export function bold(value: string): string {
  return `<b>${escapeHtml(value)}</b>`;
}

/**
 * Turns blocks into sendable messages.
 *
 * Two rules, both from the 4096 limit counting *rendered* length rather than
 * bytes: measure the visible text and never the markup, and never cut inside a
 * `<pre>` — a long code block becomes several complete `<pre>` blocks instead of
 * one broken one, which would be an entity parse error rather than a long message.
 */
export function renderBlocks(blocks: Block[], limit = DEFAULT_LIMIT): string[] {
  return pack(blocks.flatMap((block) => splitBlock(block, limit)), limit, '\n');
}

/**
 * Agent prose, read as Markdown and sent as HTML.
 *
 * Telegram has no headings, lists or tables, so a heading is a bold line, a list
 * keeps its bullets as text, and a table is read row by row. The same two rules as
 * {@link renderBlocks} hold: a message is cut only between blocks or lines, never
 * inside a tag, and every piece is measured by what it shows.
 */
export function renderMarkdown(source: string, limit = DEFAULT_LIMIT): string[] {
  try {
    return pack(parseMarkdown(source).flatMap((block) => markdownPieces(block, limit)), limit, '\n\n');
  } catch {
    return renderBlocks([{ kind: 'text', text: source }], limit);
  }
}

/** Packs pieces into as few messages as fit, in order. */
function pack(pieces: Piece[], limit: number, separator: string): string[] {
  const chunks: string[] = [];
  let html = '';
  let length = 0;

  const flush = (): void => {
    if (html !== '') chunks.push(html);
    html = '';
    length = 0;
  };

  for (const piece of pieces) {
    if (html !== '' && length + separator.length + piece.length > limit) flush();
    if (html === '') {
      html = piece.html;
      length = piece.length;
    } else {
      html += `${separator}${piece.html}`;
      length += separator.length + piece.length;
    }
  }
  flush();
  return chunks;
}

interface Piece {
  html: string;
  /** Visible characters, which is what the 4096 limit counts. */
  length: number;
}

function splitBlock(block: Block, limit: number): Piece[] {
  if (block.kind === 'markdown') return renderMarkdown(block.text, limit).map((html) => ({ html, length: renderedLength(html) }));
  if (block.kind === 'text') {
    return splitPlain(block.text, limit).map((part) => ({ html: escapeHtml(part), length: part.length }));
  }
  // Both tags must be closed, innermost first. Closing only `</pre>` is a 400 from
  // sendMessage ("expected </code>, found </pre>"), which silently drops the whole
  // message — and for an Approval card that means the Operator is never asked.
  const open = block.language ? `<pre><code class="language-${block.language}">` : '<pre>';
  const close = block.language ? '</code></pre>' : '</pre>';
  return splitPlain(block.text, limit - 1).map((part) => ({
    html: `${open}${escapeHtml(part)}${close}`,
    length: part.length,
  }));
}

function markdownPieces(block: MdBlock, limit: number): Piece[] {
  switch (block.kind) {
    case 'code': {
      // A message of nothing but an empty <pre> is an empty message, which is a 400.
      if (block.text.trim() === '') return [];
      const language = safeLanguage(block.language);
      return splitBlock(language ? { kind: 'code', text: block.text, language } : { kind: 'code', text: block.text }, limit);
    }
    case 'heading':
      return linePieces([line(parseInline(block.text), { bold: true })], limit);
    case 'paragraph':
      return linePieces(block.lines.map((value) => line(parseInline(value))), limit);
    case 'quote':
      return linePieces(block.lines.map((value) => line(parseInline(value), { quote: true })), limit, '<blockquote>', '</blockquote>');
    case 'list':
      return linePieces(
        block.items.flatMap((item) => {
          const box = item.checked === null ? '' : item.checked ? '☑ ' : '☐ ';
          const marker = item.ordered ? `${item.number}.` : BULLETS[item.depth % BULLETS.length]!;
          const indent = '   '.repeat(item.depth);
          return item.text.split('\n').map((value, at) => {
            const lead = at === 0 ? `${indent}${marker} ${box}` : `${indent}${' '.repeat(marker.length + 1)}`;
            return line(parseInline(value), {}, lead);
          });
        }),
        limit,
      );
    case 'table':
      return linePieces(
        tableAsLines(block).map((row) => {
          const lead = parseInline(row.lead);
          const rest = row.rest.map((cell) => ({ label: cell.label, value: parseInline(cell.value) }));
          const html = [
            plainInline(lead) === '' ? '' : `<b>${inlineHtml(lead, new Set(['b']))}</b>`,
            ...rest.map((cell) => `${cell.label ? `${escapeHtml(cell.label)}: ` : ''}${inlineHtml(cell.value)}`),
          ].filter(Boolean);
          const plain = [plainInline(lead), ...rest.map((cell) => `${cell.label ? `${cell.label}: ` : ''}${plainInline(cell.value)}`)].filter(Boolean);
          const separator = row.rest.length > 0 && row.rest.every((cell) => cell.label === '') ? ' — ' : ' · ';
          return { html: `• ${html.join(separator)}`, plain: `• ${plain.join(separator)}` };
        }),
        limit,
      );
    case 'rule':
      return [{ html: RULE, length: RULE.length }];
  }
}

const BULLETS = ['•', '◦', '▪'];
const RULE = '──────────';

interface Line {
  html: string;
  /** The same line unformatted, for when it is too long to send whole. */
  plain: string;
}

function line(nodes: MdInline[], as: { bold?: boolean; quote?: boolean } = {}, lead = ''): Line {
  const open = new Set<string>([...(as.bold ? ['b'] : []), ...(as.quote ? ['q'] : [])]);
  const body = inlineHtml(nodes, open);
  return { html: `${escapeHtml(lead)}${as.bold && body !== '' ? `<b>${body}</b>` : body}`, plain: `${lead}${plainInline(nodes)}` };
}

/**
 * Lines grouped into pieces that fit, each wrapped in `open`/`close` so a quote cut
 * in two is two whole quotes. A single line longer than a message goes out as plain
 * text cut at the limit: its formatting is the one thing that cannot be split.
 */
function linePieces(lines: Line[], limit: number, open = '', close = ''): Piece[] {
  const pieces: Piece[] = [];
  let group: string[] = [];
  let length = 0;
  const flush = (): void => {
    if (group.length > 0) pieces.push({ html: `${open}${group.join('\n')}${close}`, length });
    group = [];
    length = 0;
  };
  for (const { html, plain } of lines) {
    const visible = renderedLength(html);
    if (visible > limit) {
      flush();
      for (const part of splitPlain(plain, limit)) pieces.push({ html: `${open}${escapeHtml(part)}${close}`, length: part.length });
      continue;
    }
    if (group.length > 0 && length + 1 + visible > limit) flush();
    length += group.length > 0 ? 1 + visible : visible;
    group.push(html);
  }
  flush();
  return pieces;
}

/**
 * Inline Markdown as Telegram HTML, within Telegram's nesting rules: bold, italic
 * and strikethrough nest freely, but a code span or a link may not sit inside
 * another entity of its kind or inside a quote, and Telegram rejects the whole
 * message — not just the span — when one does. So inside those a code span is plain
 * text and a link is its label. `open` holds the tags already around this run.
 */
function inlineHtml(nodes: MdInline[], open: ReadonlySet<string> = new Set()): string {
  const wrap = (tag: string, children: MdInline[]): string =>
    open.has(tag) ? inlineHtml(children, open) : `<${tag}>${inlineHtml(children, new Set([...open, tag]))}</${tag}>`;
  return nodes
    .map((node) => {
      switch (node.kind) {
        case 'text':
          return escapeHtml(node.text);
        case 'code':
          return open.size > 0 ? escapeHtml(node.text) : `<code>${escapeHtml(node.text)}</code>`;
        case 'strong':
          return wrap('b', node.children);
        case 'em':
          return wrap('i', node.children);
        case 'strike':
          return wrap('s', node.children);
        case 'link':
          // A link that is not a web address — a file path, mostly — is shown as its label.
          if (open.has('a') || open.has('q') || !isWebLink(node.href)) return inlineHtml(node.children, open);
          return `<a href="${escapeHtml(node.href).replace(/"/g, '&quot;')}">${inlineHtml(node.children, new Set([...open, 'a']))}</a>`;
      }
    })
    .join('');
}

/** Visible length of an HTML-parse-mode string: markup does not count. */
export function renderedLength(html: string): number {
  const withoutTags = html.replace(/<[^>]*>/g, '');
  // Entities render as a single character each.
  return withoutTags.replace(/&(?:amp|lt|gt|quot|#\d+);/g, 'x').length;
}

/** Limit generated HTML without cutting a tag, entity or surrogate pair. */
export function truncateHtml(html: string, limit: number): string {
  if (renderedLength(html) <= limit) return html;
  const open: string[] = [];
  let result = '';
  let length = 0;
  for (const token of html.match(/<[^>]*>|&(?:#\d+|#x[\da-f]+|[a-z]+);|[\s\S]/giu) ?? []) {
    const tag = /^<(\/?)([a-z]+)\b/i.exec(token);
    if (tag) {
      if (tag[1]) open.pop();
      else open.push(tag[2]!);
    } else {
      const size = token.startsWith('&') ? 1 : token.length;
      if (length + size > Math.max(0, limit - 1)) break;
      length += size;
    }
    result += token;
  }
  return `${result}…${open.reverse().map((tag) => `</${tag}>`).join('')}`;
}
