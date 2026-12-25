import { reveal } from './threads.js';

/** What ends a bare address in Chinese prose; a path may hold Chinese letters, so those do not. */
const PROSE_PUNCTUATION = /[\u2014\u2018\u2019\u201c\u201d\u2026\u3001-\u3003\u3008-\u3011\u3014-\u301f\uff01\uff08\uff09\uff0c\uff0e\uff1a\uff1b\uff1f\uff3b\uff3d\uff5b\uff5d-\uff64]/;

/**
 * An extension for the lexer: a bare address stops at Chinese punctuation. GitHub's own
 * rule reads on to the next space, so `https://example.com/a），以及` opened a page that
 * is not there and showed the sentence as the link.
 */
export const bareAddresses = {
  tokenizer: {
    url(source) {
      const { url } = Object.getPrototypeOf(this);
      const whole = url.call(this, source);
      const end = whole ? whole.raw.search(PROSE_PUNCTUATION) : -1;
      return end < 0 ? whole : url.call(this, source.slice(0, end));
    },
  },
};

/**
 * Read agent Markdown with the supplied lexer, then build a small set of DOM
 * elements. Raw HTML stays text, links have an explicit protocol allowlist, and
 * no source string is handed to an HTML parser. The Hub serves the lexer itself.
 *
 * Calling the renderer draws a reply. Its `document` method draws a whole file
 * (ADR-0043): front matter as code, HTML comments left out, headings a link can
 * reach, single newlines joined as GitHub joins them, and a bound on the size.
 */
export function createMarkdownRenderer(lex, doc = globalThis.document, files = {}) {
  let context = null;
  const element = (tag, text) => {
    const page = context?.document;
    if (page && ++page.elements > page.budget) throw new TooLarge();
    const node = doc.createElement(tag);
    if (text !== undefined) node.textContent = text;
    return node;
  };
  const text = (value) => doc.createTextNode(value);
  const fileLink = (ref, label, anchor = null) => {
    if (!context?.node || !ref) return null;
    const path = ref.path.startsWith('/') || ref.path.startsWith('~/') ? ref.path : context.cwd ? `${context.cwd}/${ref.path}` : null;
    if (!path) return null;
    const target = context.node;
    const node = element('button');
    node.type = 'button'; node.className = 'file-reference';
    node.append(label);
    node.addEventListener('click', () => (anchor ? files.open(target, path, ref.line, anchor) : files.open(target, path, ref.line)));
    return node;
  };
  // A heading of the same document: the page scrolls to it and records no step in history.
  const anchorLink = (fragment, label) => {
    const node = element('button');
    node.type = 'button'; node.className = 'file-reference';
    node.append(label);
    node.addEventListener('click', () => scrollToAnchor(node.closest('[data-document]'), fragment));
    return node;
  };
  const children = (tokens, depth = 0, inLink = false) => {
    const fragment = doc.createDocumentFragment();
    for (const token of tokens) {
      // Deep or malformed output must not prevent the rest of the page rendering.
      const node = depth < 64 ? render(token, depth + 1, inLink) : text(token.raw);
      if (node) fragment.append(node);
    }
    return fragment;
  };
  const withChildren = (tag, tokens, depth, inLink) => {
    const node = element(tag);
    node.append(children(tokens, depth, inLink));
    return node;
  };
  const link = (token, depth, inLink) => {
    // A link's destination owns the action, including code or images in its label.
    const label = children(token.tokens, depth, true);
    if (!label.hasChildNodes()) label.append(text(token.text || token.href));
    if (inLink) return label;
    const href = decodeEntities(token.href);
    const [destination, fragment] = splitFragment(href);
    if (!destination && fragment && context?.document) return anchorLink(fragment, label);
    const local = fileLink(files.reference?.(destination, true), label, fragment);
    if (local) return local;
    let url;
    try {
      // Absolute destinations only: a file path or a relative agent link must
      // not become a request to this Hub's authenticated API.
      url = new URL(href);
    } catch {
      return label;
    }
    if (!['https:', 'http:', 'mailto:'].includes(url.protocol)) return label;
    const node = element('a');
    node.setAttribute('href', url.href);
    node.setAttribute('target', '_blank');
    node.setAttribute('rel', 'noopener noreferrer');
    if (token.title) node.setAttribute('title', decodeEntities(token.title));
    node.append(label);
    return node;
  };
  const row = (cells, depth, inLink) => {
    const node = element('tr');
    for (const cell of cells) {
      const child = withChildren(cell.header ? 'th' : 'td', cell.tokens, depth, inLink);
      if (cell.header) child.setAttribute('scope', 'col');
      if (['left', 'center', 'right'].includes(cell.align)) child.className = `align-${cell.align}`;
      node.append(child);
    }
    return node;
  };
  const render = (token, depth, inLink) => {
    switch (token.type) {
      case 'space':
      case 'def':
        return null;
      case 'heading': {
        const node = withChildren(`h${Math.max(1, Math.min(6, token.depth))}`, token.tokens, depth, inLink);
        if (context?.document) node.setAttribute('data-anchor', context.document.slug(node.textContent));
        return node;
      }
      case 'paragraph':
        return withChildren('p', token.tokens, depth, inLink);
      case 'text':
        return token.tokens ? children(token.tokens, depth, inLink) : text(decodeEntities(token.text));
      case 'escape':
        return text(token.text);
      case 'html':
        // A document's comments are notes to its editors, as on GitHub; other HTML is shown as written.
        return context?.document && /^\s*(?:<!--[\s\S]*?-->\s*)+$/.test(token.raw) ? null : text(token.raw);
      case 'code': {
        const pre = element('pre');
        const code = element('code', token.text);
        pre.append(code);
        return pre;
      }
      case 'codespan': {
        const code = element('code', token.text);
        return inLink ? code : fileLink(files.inlineReference?.(token.text), code) ?? code;
      }
      case 'strong':
      case 'em':
      case 'del':
        return withChildren(token.type, token.tokens, depth, inLink);
      case 'br':
      case 'hr':
        return element(token.type);
      case 'blockquote':
        return withChildren('blockquote', token.tokens, depth, inLink);
      case 'list': {
        const node = element(token.ordered ? 'ol' : 'ul');
        if (token.ordered) node.setAttribute('start', String(token.start));
        for (const item of token.items) {
          const child = withChildren('li', item.tokens, depth, inLink);
          if (item.task) child.className = 'task-list-item';
          node.append(child);
        }
        return node;
      }
      case 'checkbox': {
        const node = element('input');
        node.type = 'checkbox';
        node.disabled = true;
        node.checked = token.checked;
        return node;
      }
      case 'table': {
        const wrapper = element('div');
        wrapper.className = 'markdown-table';
        wrapper.tabIndex = 0;
        const table = element('table');
        const head = element('thead');
        const body = element('tbody');
        head.append(row(token.header, depth, inLink));
        for (const cells of token.rows) body.append(row(cells, depth, inLink));
        table.append(head, body);
        wrapper.append(table);
        return wrapper;
      }
      case 'image':
        // Image references are links; reading an answer never fetches a remote
        // tracking image or relaxes the page's same-origin image policy.
        // Falls through to the link renderer.
      case 'link':
        return link(token, depth, inLink);
      default:
        return text(token.raw ?? token.text ?? '');
    }
  };
  const reply = (source, fileContext = null) => {
    context = fileContext;
    try {
      return children(lex(source));
    } catch {
      const fallback = element('span', source);
      fallback.className = 'markdown-plain';
      return fallback;
    } finally { context = null; }
  };
  /**
   * A whole file, in an element marked `data-document`; null when it would take
   * more than `budget` elements. `breaks` keeps every newline, for a text file.
   */
  reply.document = (source, { node = null, folder = null, breaks = false, budget = 50000 } = {}) => {
    const front = /^---[ \t]*\r?\n(?:([\s\S]*?)\r?\n)?(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/.exec(source);
    const seen = new Map();
    // GitHub's heading ids: lower case, punctuation dropped, spaces as hyphens, repeats numbered.
    const slug = (value) => {
      const base = value.toLowerCase().replace(/[^\p{L}\p{M}\p{N}\p{Pc} -]/gu, '').replace(/ /g, '-');
      let result = base;
      while (seen.has(result)) { seen.set(base, seen.get(base) + 1); result = `${base}-${seen.get(base)}`; }
      seen.set(result, 0);
      return result;
    };
    context = { node, cwd: folder, document: { elements: 0, budget, slug } };
    try {
      const root = element('div');
      root.className = 'markdown file-markdown';
      root.setAttribute('data-document', '');
      if (front?.[1]?.trim()) {
        const pre = element('pre');
        pre.className = 'front-matter';
        pre.append(element('code', front[1]));
        root.append(pre);
      }
      root.append(children(lex(front ? source.slice(front[0].length) : source, { breaks })));
      if (!breaks) joinSoftBreaks(root);
      return root;
    } catch (error) {
      if (error instanceof TooLarge) return null;
      const fallback = doc.createElement('div');
      fallback.className = 'markdown-plain';
      fallback.textContent = source;
      return fallback;
    } finally { context = null; }
  };
  return reply;
}

/** Scrolls a rendered document to the heading a `#fragment` names; false when it has none. */
export function scrollToAnchor(root, fragment) {
  if (!root || !fragment) return false;
  let wanted = fragment;
  try { wanted = decodeURIComponent(fragment); } catch { /* Kept as written. */ }
  const headings = [...root.querySelectorAll('[data-anchor]')];
  const heading = headings.find((node) => node.getAttribute('data-anchor') === wanted)
    ?? headings.find((node) => node.getAttribute('data-anchor') === wanted.toLowerCase());
  reveal(heading, 'start');
  return !!heading;
}

class TooLarge extends Error {}

/** `x.md#part` as its file and its heading; `#L12` stays with the file, as its line. */
function splitFragment(href) {
  const at = href.indexOf('#');
  if (at === -1 || /^L\d+(?:C\d+)?(?:-L?\d+)?$/.test(href.slice(at + 1))) return [href, null];
  return [href.slice(0, at), href.slice(at + 1) || null];
}

// Chinese and Japanese are written without spaces, so a line joined between two of their characters gets none.
const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\u3000-\u303f\uff00-\uffef]/u;

/** A single newline in a paragraph reads as a space, or as nothing between CJK characters. */
function joinSoftBreaks(root) {
  const texts = [];
  const walk = (node) => {
    for (const child of node.childNodes) {
      if (child.nodeType === 3) texts.push(child);
      else if (child.nodeType === 1 && child.nodeName !== 'PRE' && child.nodeName !== 'CODE') walk(child);
    }
  };
  walk(root);
  texts.forEach((node, at) => {
    if (!node.data.includes('\n')) return;
    const chars = Array.from(node.data);
    const before = Array.from(texts[at - 1]?.data ?? '').at(-1) ?? '';
    const after = Array.from(texts[at + 1]?.data ?? '')[0] ?? '';
    node.data = chars.map((char, i) => {
      if (char !== '\n') return char;
      const previous = i > 0 ? chars[i - 1] : before;
      const next = i < chars.length - 1 ? chars[i + 1] : after;
      return CJK.test(previous) && CJK.test(next) ? '' : char;
    }).join('');
  });
}

/** Common character references, decoded as text, never as markup. */
function decodeEntities(source) {
  const named = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00a0' };
  return source.replace(/&(#x[\da-f]+|#\d+|amp|lt|gt|quot|apos|nbsp);/gi, (raw, entity) => {
    if (entity[0] !== '#') return named[entity] ?? raw;
    const point = entity[1].toLowerCase() === 'x' ? parseInt(entity.slice(2), 16) : Number(entity.slice(1));
    return point > 0 && point <= 0x10ffff && !(point >= 0xd800 && point <= 0xdfff) ? String.fromCodePoint(point) : '\ufffd';
  });
}
