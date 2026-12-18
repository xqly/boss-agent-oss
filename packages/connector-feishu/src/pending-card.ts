import { fenceLength, parseInline, plainInline, splitPlain, type Block } from '@boss/connector-common';
import {
  blocksToElements, card, CARD_TEXT_LIMIT, escapeProse, hr, larkMdForProse, markdownToCard, plain,
  type Card, type CardButton, type CardElement, type CardHr, type CardMarkdown,
} from './render.js';

export interface CallbackButton extends Omit<CardButton, 'value'> {
  behaviors: Array<{ type: 'callback'; value: Record<string, unknown> }>;
}
export interface ButtonRow {
  tag: 'column_set';
  columns: Array<{ tag: 'column'; width: 'weighted'; weight: 1; elements: CallbackButton[] }>;
}
export interface InteractiveCard {
  schema: '2.0';
  config: { update_multi: true };
  header?: Card['header'];
  body: { elements: Array<CardMarkdown | CardHr | ButtonRow> };
}

/** Literal metadata and commands are distinct from the agent's Markdown. */
export type PendingElement = CardElement | Block;
export type PendingCard = Card | InteractiveCard;
export type CardHeader = { title: string; template?: string };

export function pendingCard(elements: PendingElement[], header?: CardHeader, legacy = false): PendingCard {
  if (legacy) return card(elements.flatMap((element): CardElement[] => {
    if ('kind' in element) return element.kind === 'code' ? blocksToElements([element]) : literalDivs(element.text);
    if (element.tag !== 'div' || element.text.tag === 'plain_text') return [element];
    let content = element.text.content;
    try { content = plainInline(parseInline(content)); } catch { /* Plain text remains safe if parsing fails. */ }
    // Plain text draws no tags, so an escaped `<` can be itself again.
    return literalDivs(content.replace(/&#60;/g, '<'));
  }), header);
  const body: InteractiveCard['body']['elements'] = [];
  for (const element of elements) {
    if ('kind' in element) {
      body.push(...blockContents(element).map((content): CardMarkdown => ({ tag: 'markdown', content })));
    } else if (element.tag === 'div') {
      body.push({ tag: 'markdown', content: larkMdForProse(element.text.content) });
    } else if (element.tag === 'action') {
      body.push({ tag: 'column_set', columns: element.actions.map(({ value, ...button }) => ({
        tag: 'column', width: 'weighted', weight: 1,
        elements: [{ ...button, behaviors: [{ type: 'callback', value }] }],
      })) });
    } else body.push(element);
  }
  return {
    schema: '2.0', config: { update_multi: true },
    ...(header ? { header: { title: plain(header.title), template: header.template ?? 'blue' } } : {}),
    body: { elements: body },
  };
}

/** Even a legacy-format fallback must not interpret an agent's HTML or @ tags. */
function literalDivs(source: string): CardElement[] {
  if (!source.trim()) return [];
  return splitPlain(source, CARD_TEXT_LIMIT).map((content) => ({ tag: 'div', text: plain(content) }));
}

function blockContents(block: Block): string[] {
  if (!block.text.trim()) return [];
  if (block.kind === 'markdown') {
    try { return markdownToCard(block.text); } catch { /* Preserve the words on a parser failure. */ }
  }
  if (block.kind === 'code') {
    const marker = '`'.repeat(fenceLength(block.text, '`', 3));
    const language = block.language ?? '';
    return splitPlain(block.text, CARD_TEXT_LIMIT - 2 * marker.length - language.length - 2)
      .map((part) => `${marker}${language}\n${part}\n${marker}`);
  }
  // Leave room for entity expansion, and never cut an escaped entity in half.
  return splitPlain(block.text, Math.floor(CARD_TEXT_LIMIT / 8)).map((part) => escapeProse(part).replace(/\n/g, '<br>'));
}

/** Preserve the schema of an already-sent card when removing its controls. */
export function retirePendingCard(source: PendingCard, message: string): PendingCard {
  if ('body' in source) return { ...source, body: { elements: [
    ...source.body.elements.filter((element) => element.tag !== 'column_set'), hr,
    { tag: 'markdown', content: escapeProse(message) },
  ] } };
  return { ...source, elements: [...source.elements.filter((element) => element.tag !== 'action'), hr, ...literalDivs(message)] };
}
