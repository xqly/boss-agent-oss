/**
 * Rendering. All of it lives on this side of the Control Protocol seam: the Daemon
 * has no opinion about markdown, buttons or message limits (ADR-0001). The
 * platform-neutral half — the block model, splitting, formatting — is shared with
 * the other Connectors via `@boss/connector-common`; what is DingTalk's alone is
 * the markdown flavour and, decisively, the way it does buttons.
 *
 * DingTalk has no callback buttons a Node behind NAT can receive: a tap on a real
 * interactive-card button posts to a webhook the enterprise controls, not to this
 * process. So every "button" here is an ActionCard button whose URL is a
 * `dtmd://` link that makes the *client* send a message back — a pre-filled command
 * (ADR-0003). A tap therefore arrives as ordinary inbound text, and there is one
 * inbound path, not two. It also means a card can never be rewritten in place, so an
 * outcome is a follow-up message rather than an edit.
 */

import {
  fenceLength,
  isWebLink,
  joinFlanked,
  parseInline,
  parseMarkdown,
  plainInline,
  safeLanguage,
  tableAsLines,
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
  splitPlain,
  text,
  type Block,
} from '@boss/connector-common';

/** A button on an ActionCard: a label and the URL a tap opens. */
export interface ActionButton {
  title: string;
  url: string;
}

/**
 * The `dtmd://` scheme that makes the DingTalk client send a message on the
 * Operator's behalf. This is how a "button" carries a command back to a Node that
 * cannot receive a webhook callback: the tap becomes an inbound text message whose
 * content is exactly `command`.
 */
export function dtmd(command: string): string {
  return `dtmd://dingtalkclient/sendMessage?content=${encodeURIComponent(command)}`;
}

/**
 * DingTalk markdown treats these as markup. Escaping is for values that came from
 * outside — an agent's output, a file path, the Operator's own words — so a stray
 * asterisk in a commit message does not turn the rest of a line bold.
 */
export function escapeMd(value: string): string {
  return value.replace(/([\\*_`[\]])/g, '\\$1');
}

export function bold(value: string): string {
  return `**${escapeMd(value)}**`;
}

export function italic(value: string): string {
  return `_${escapeMd(value)}_`;
}

/** Inline monospace. Backticks cannot be escaped inside code, so they go. */
export function codeSpan(value: string): string {
  return `\`${value.replace(/`/g, '')}\``;
}

export function fence(body: string, language?: string): string {
  // Long enough that a fence inside the body cannot close this one early.
  const marker = '`'.repeat(fenceLength(body, '`', 3));
  return `${marker}${language ?? ''}\n${body}\n${marker}`;
}

/**
 * Turns rendering blocks into a markdown string.
 *
 * Literal text is escaped, explicit Markdown is rendered, and code becomes a fenced block, left verbatim because the whole
 * point of showing a command is that the Operator sees exactly the characters that
 * will run. Blocks are separated by a blank line so DingTalk renders them apart.
 */
export function blocksToMarkdown(blocks: Block[]): string {
  const parts: string[] = [];
  for (const block of blocks) {
    if (block.kind === 'markdown') {
      parts.push(markdownToDingTalk(block.text));
    } else if (block.kind === 'text') {
      if (block.text.trim() === '') continue;
      parts.push(escapeMd(block.text));
    } else {
      parts.push(fence(block.text, block.language));
    }
  }
  return parts.join('\n\n');
}

/**
 * Agent prose, read as Markdown and written back in DingTalk's dialect.
 *
 * DingTalk draws headings, quotes, bold, italic, links, lists and code fences, but
 * no tables. So the agent's Markdown is rewritten rather than passed through: its
 * text is escaped like any other outside value, a table is read row by row, a
 * heading is sized for a chat bubble rather than a page, and a link that is not a
 * web address (a file path, mostly) is shown as its label.
 */
export function markdownToDingTalk(source: string): string {
  try {
    return parseMarkdown(source).map(blockToMarkdown).filter((part) => part !== '').join('\n\n');
  } catch {
    return escapeProse(source);
  }
}

function escapeProse(source: string): string {
  return escapeMd(source).replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function blockToMarkdown(block: MdBlock): string {
  switch (block.kind) {
    case 'heading':
      return `${'#'.repeat(block.level <= 2 ? 3 : 4)} ${inlineMd(parseInline(block.text))}`;
    case 'paragraph':
      return block.lines.map((line) => inlineMd(parseInline(line))).join('\n');
    case 'quote':
      return block.lines.map((line) => `> ${inlineMd(parseInline(line))}`).join('\n');
    case 'list':
      return block.items
        .flatMap((item) => {
          const indent = '    '.repeat(item.depth);
          const marker = item.ordered ? `${item.number}.` : '-';
          const box = item.checked === null ? '' : item.checked ? '☑ ' : '☐ ';
          return item.text
            .split('\n')
            .map((line, at) => `${indent}${at === 0 ? `${marker} ${box}` : ' '.repeat(marker.length + 1)}${inlineMd(parseInline(line))}`);
        })
        .join('\n');
    case 'code':
      return block.text.trim() === '' ? '' : fence(block.text, safeLanguage(block.language));
    case 'table':
      return tableAsLines(block)
        .map((row) => {
          const lead = parseInline(row.lead);
          const rest = row.rest.map((cell) => `${cell.label ? `${escapeMd(cell.label)}: ` : ''}${inlineMd(parseInline(cell.value))}`);
          const separator = row.rest.length > 0 && row.rest.every((cell) => cell.label === '') ? ' — ' : ' · ';
          return `- ${[plainInline(lead) === '' ? '' : `**${inlineMd(lead)}**`, ...rest].filter(Boolean).join(separator)}`;
        })
        .join('\n');
    case 'rule':
      return '---';
  }
}

function inlineMd(nodes: MdInline[]): string {
  return joinFlanked(
    nodes.map((node): InlineSegment => {
      switch (node.kind) {
        case 'text':
          return escapeProse(node.text);
        case 'code':
          return codeSpan(node.text);
        case 'strong':
          return { open: '**', inner: inlineMd(node.children), close: '**' };
        case 'em':
          return { open: '*', inner: inlineMd(node.children), close: '*' };
        case 'strike':
          return { open: '~~', inner: inlineMd(node.children), close: '~~' };
        case 'link':
          return isWebLink(node.href) ? `[${inlineMd(node.children)}](${linkTarget(node.href)})` : inlineMd(node.children);
      }
    }),
  );
}

/** A web address as a Markdown link target: nothing in it can end the target early. */
function linkTarget(href: string): string {
  return href.replace(/[()]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);
}

/** "about 9m59s" is a strange thing to say. Only used where the text says "about". */
export function roundToMinute(ms: number): number {
  return Math.max(Math.round(ms / 60_000), 1) * 60_000;
}
