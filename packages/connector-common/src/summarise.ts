import { code, markdown, text, type Block } from './blocks.js';
import { english, type BossTranslator } from '@boss/i18n';
import { ellipsise, prosePreview } from './format.js';

/**
 * Per-tool Approval summarisers.
 *
 * `tool_input` does not fit on a phone, and the Operator has to be able to tell
 * what they are agreeing to at a glance. Each tool therefore gets a hand-written
 * summary and an **Expand** button that sends the untouched payload as a file
 * (ARCHITECTURE §4.7).
 *
 * Shared by every Connector, deliberately: what an Approval *says* is a security
 * decision, and three platforms describing the same `rm -rf` three different ways
 * would mean the Operator's judgement depends on which app buzzed. Only the markup
 * around these blocks is allowed to differ.
 *
 * Deliberately no LLM-generated summaries. They would add latency and a second API
 * dependency to the most latency-sensitive path in the product, and — decisively —
 * a summariser that can be wrong is a security surface that can lie to you about
 * what you are approving. Worse than none.
 */

export interface ToolCard {
  /** Short label for the card's first line. */
  headline: string;
  /** The body, already in rendering blocks. */
  blocks: Block[];
  /** The full payload, for the Expand button. */
  full: string;
  /** A real filename, so clients syntax-highlight the preview. */
  filename: string;
}

const MAX_CODE_LINES = 14;
const MAX_LINE = 160;

export function summariseTool(toolName: string, input: Record<string, unknown>, i18n: BossTranslator = english): ToolCard {
  const { t } = i18n;
  const full = JSON.stringify(input, null, 2);
  const card = (headline: string, blocks: Block[], filename = 'tool-input.json'): ToolCard => ({
    headline,
    blocks,
    full,
    filename,
  });

  if (toolName.startsWith('mcp__')) {
    // mcp__<server>__<tool>
    const [, server = '?', ...rest] = toolName.split('__');
    const tool = rest.join('__') || '?';
    return card(`${server}::${tool}`, [text(keyArgs(input, i18n))]);
  }

  switch (toolName) {
    case 'Bash': {
      const command = str(input.command);
      const blocks: Block[] = [code(clampLines(command, i18n), 'bash')];
      const description = str(input.description);
      if (description) blocks.unshift(markdown(prosePreview(description, 160)));
      if (input.timeout !== undefined) blocks.push(text(t('common.summary.timeout', { ms: String(input.timeout) })));
      return card('Bash', blocks, 'command.json');
    }

    case 'Write': {
      const path = str(input.file_path);
      const content = str(input.content);
      const lines = content === '' ? 0 : content.split('\n').length;
      return card(
        'Write',
        [text(`${path}\n${t('common.summary.writeStats', { count: lines, chars: content.length })}`), code(clampLines(content, i18n))],
        `${basename(path) || 'write'}.txt`,
      );
    }

    case 'Edit': {
      const path = str(input.file_path);
      const before = str(input.old_string);
      const after = str(input.new_string);
      const delta = after.split('\n').length - before.split('\n').length;
      const sign = delta > 0 ? `+${delta}` : String(delta);
      const change = t('common.summary.editDelta', { count: Math.abs(delta), delta: sign });
      const header = `${path}\n${change}${input.replace_all ? ` · ${t('common.summary.allOccurrences')}` : ''}`;
      return card('Edit', [text(header), code(diffPreview(before, after, i18n), 'diff')], `${basename(path) || 'edit'}.diff`);
    }

    case 'NotebookEdit': {
      const path = str(input.notebook_path);
      const mode = str(input.edit_mode) || 'replace';
      const cell = t('common.summary.notebookCell', { mode, cell: str(input.cell_id) || '?' });
      return card('NotebookEdit', [text(`${path}\n${cell}`), code(clampLines(str(input.new_source), i18n))]);
    }

    case 'Read': {
      const path = str(input.file_path);
      const offset = String(input.offset ?? 1);
      const range = input.offset === undefined && input.limit === undefined
        ? ''
        : ` ${input.limit === undefined ? t('common.summary.readRangeAll', { offset }) : t('common.summary.readRange', { offset, limit: String(input.limit) })}`;
      return card('Read', [text(`${path}${range}`)]);
    }

    case 'WebFetch': {
      return card('WebFetch', [text(str(input.url)), text(ellipsise(str(input.prompt), 200))]);
    }

    case 'WebSearch': {
      return card('WebSearch', [text(ellipsise(str(input.query), 200))]);
    }

    case 'Glob':
    case 'Grep': {
      const pattern = str(input.pattern);
      const where = str(input.path) || '.';
      return card(toolName, [text(`${pattern}\n${t('common.summary.searchIn', { path: where })}`)]);
    }

    case 'Task': {
      const agent = str(input.subagent_type) || t('common.summary.defaultAgent');
      return card('Task', [markdown(str(input.description)), text(t('common.summary.subagent', { agent }))]);
    }

    default:
      return card(toolName, [text(keyArgs(input, i18n))]);
  }
}

/** A compact, one-line-per-field view for tools with no bespoke summariser. */
function keyArgs(input: Record<string, unknown>, { t }: BossTranslator, max = 6): string {
  const entries = Object.entries(input).slice(0, max);
  if (entries.length === 0) return t('common.summary.noArguments');
  const lines = entries.map(([key, value]) => `${key}: ${ellipsise(scalar(value), 120)}`);
  const hidden = Object.keys(input).length - entries.length;
  if (hidden > 0) lines.push(t('common.summary.moreFields', { count: hidden }));
  return lines.join('\n');
}

function scalar(value: unknown): string {
  if (value === null || value === undefined) return String(value);
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function str(value: unknown): string {
  return typeof value === 'string' ? value : value === undefined || value === null ? '' : scalar(value);
}

function clampLines(value: string, { t }: BossTranslator, maxLines = MAX_CODE_LINES): string {
  const lines = value.split('\n').map((line) => (line.length > MAX_LINE ? `${line.slice(0, MAX_LINE)}…` : line));
  if (lines.length <= maxLines) return lines.join('\n');
  return [...lines.slice(0, maxLines), t('common.summary.moreLinesExpand', { count: lines.length - maxLines })].join('\n');
}

/**
 * A minimal unified-diff-ish preview. Not a real diff: computing one properly
 * would mean pulling in a diff library for a preview that exists to be glanced at,
 * and the exact payload is one button away.
 */
function diffPreview(before: string, after: string, { t }: BossTranslator): string {
  const removed = before.split('\n').slice(0, MAX_CODE_LINES / 2).map((line) => `- ${line}`);
  const added = after.split('\n').slice(0, MAX_CODE_LINES / 2).map((line) => `+ ${line}`);
  const beforeExtra = before.split('\n').length - removed.length;
  const afterExtra = after.split('\n').length - added.length;
  const lines = [...removed];
  if (beforeExtra > 0) lines.push(`- ${t('common.summary.diffMore', { count: beforeExtra })}`);
  lines.push(...added);
  if (afterExtra > 0) lines.push(`+ ${t('common.summary.diffMore', { count: afterExtra })}`);
  return lines.map((line) => (line.length > MAX_LINE ? `${line.slice(0, MAX_LINE)}…` : line)).join('\n');
}

function basename(path: string): string {
  const parts = path.split('/').filter(Boolean);
  return parts[parts.length - 1] ?? '';
}
