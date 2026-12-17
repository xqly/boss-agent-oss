/**
 * The platform-neutral half of rendering.
 *
 * A Connector's message body is a list of blocks — prose and code — long before it
 * is HTML, lark_md or DingTalk markdown. The block model and the splitting rules
 * live here so that three Connectors cannot quietly disagree about where a long
 * command gets cut; how a block is *marked up*, and what the platform's length
 * ceiling is, stays with each Connector (ADR-0001 puts all of it below the seam).
 */

export type Block = { kind: 'text'; text: string } | { kind: 'markdown'; text: string } | { kind: 'code'; text: string; language?: string };

export function text(value: string): Block {
  return { kind: 'text', text: value };
}

/** Agent-authored explanations; commands and parameter readouts stay literal. */
export function markdown(value: string): Block {
  return { kind: 'markdown', text: value };
}

export function code(value: string, language?: string): Block {
  return language ? { kind: 'code', text: value, language } : { kind: 'code', text: value };
}

/** Splits on the friendliest boundary that fits: paragraph, line, then hard cut. */
export function splitPlain(value: string, limit: number): string[] {
  if (limit <= 0) return [value];
  if (value.length <= limit) return [value];

  const parts: string[] = [];
  let current = '';
  for (const line of value.split('\n')) {
    if (line.length > limit) {
      if (current !== '') {
        parts.push(current);
        current = '';
      }
      for (let index = 0; index < line.length; index += limit) parts.push(line.slice(index, index + limit));
      continue;
    }
    const candidate = current === '' ? line : `${current}\n${line}`;
    if (candidate.length > limit) {
      parts.push(current);
      current = line;
    } else {
      current = candidate;
    }
  }
  if (current !== '') parts.push(current);
  return parts;
}
