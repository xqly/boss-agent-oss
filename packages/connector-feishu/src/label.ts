import type { Card, CardElement, CardMarkdown, CardText, HeaderTag, ProseCard } from './render.js';
import type { InteractiveCard } from './pending-card.js';

/**
 * A message's category, on the message (ADR-0044): beside the title of a card that has
 * one, else a tag at the start of its first line. No card gains a header or a line for
 * it, unless what comes first cannot carry a tag (a heading, a list, a code block,
 * buttons), and then the tag gets a line of its own.
 *
 * Labelling twice gives one label, so an edit, a retitle or a redraw of a card that
 * already wears one never stacks another.
 */
export function labelCard<T extends Card | ProseCard | InteractiveCard>(card: T, name: string): T {
  const labelled = structuredClone(card);
  if (labelled.header) {
    const tag: HeaderTag = { tag: 'text_tag', text: { tag: 'plain_text', content: name }, color: 'neutral' };
    labelled.header.text_tag_list = [tag];
    return labelled;
  }
  const tag = `${TAG_START}${name.replace(/</g, '&#60;')}</text_tag>`;
  if ('schema' in labelled) {
    const elements = labelled.body.elements as Array<{ tag: string } | CardMarkdown>;
    const first = elements[0];
    const text = first?.tag === 'markdown' ? first as CardMarkdown : null;
    const line: CardMarkdown = { tag: 'markdown', content: tag };
    if (!(text && prepend(text, 'content', tag))) elements.unshift(line);
    return labelled;
  }
  const elements: CardElement[] = labelled.elements;
  const first = elements[0];
  const text = first?.tag === 'div' && first.text.tag === 'lark_md' ? first.text : null;
  if (!(text && prepend(text, 'content', tag))) elements.unshift({ tag: 'div', text: { tag: 'lark_md', content: tag } });
  return labelled;
}

const TAG_START = "<text_tag color='neutral'>";
/** A label an earlier send put on the same text, with the space after it. */
const LABEL = /^<text_tag color='neutral'>[^<]*<\/text_tag> ?/;

/** Puts `tag` before the text, in place of any label it had; false when the text must keep its line to itself. */
function prepend(holder: CardMarkdown | CardText, key: 'content', tag: string): boolean {
  const rest = holder[key].replace(LABEL, '');
  if (rest !== '' && opensBlock(rest)) {
    holder[key] = rest;
    return false;
  }
  holder[key] = rest === '' ? tag : `${tag} ${rest}`;
  return true;
}

/** Whether text starts with Markdown that must begin its own line: a heading, list, quote, fence, table or rule. */
function opensBlock(content: string): boolean {
  return /^\s*(#{1,6}\s|[-*+]\s|\d+[.)]\s|>|```|~~~|\||---|\*\*\*)/.test(content);
}
