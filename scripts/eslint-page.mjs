// The Hub page's boxes, which all send, act and compose the same way (ADR-0040).
//
// The rule for which key sends a message, which keys act in a one-line field and when an
// input method is still composing lives in packages/hub/web/boxes.js. Any other page script
// that reads Enter, a key code or `isComposing` is choosing a rule of its own: the Secretary's
// window once did, and sent with Ctrl+Enter while every other box sent with Enter.
//
// Every textarea also says what Enter does in it: `data-enter="send"` for a box that sends a
// message, which boxes.js then wires, or `data-enter="newline"` for one where words are edited
// and saved with a button. A new box cannot be added without choosing one of the two.

const KINDS = new Set(['send', 'newline']);
const KEY_PROPERTIES = new Set(['keyCode', 'which', 'isComposing']);

const boxKeys = {
  meta: {
    type: 'problem',
    docs: { description: 'Read Enter, key codes and composition only through packages/hub/web/boxes.js' },
    messages: {
      key: '{{what}} is read in boxes.js (ADR-0040): use sendKeyAction, enterPressed, activates, escapePressed, listKey or composing, so every box behaves alike.',
    },
  },
  create(context) {
    return {
      Literal(node) {
        if (node.value === 'Enter') context.report({ node, messageId: 'key', data: { what: "'Enter'" } });
      },
      MemberExpression(node) {
        const name = node.computed ? node.property.type === 'Literal' && node.property.value : node.property.name;
        if (KEY_PROPERTIES.has(name)) context.report({ node: node.property, messageId: 'key', data: { what: `.${name}` } });
      },
    };
  },
};

const boxKind = {
  meta: {
    type: 'problem',
    docs: { description: 'Every textarea on the Hub page says whether Enter sends it or starts a line' },
    messages: {
      kind: 'A textarea needs data-enter="send" (a box that sends a message) or data-enter="newline" (words edited, then saved); see boxes.js (ADR-0040).',
    },
  },
  create(context) {
    const source = context.sourceCode;
    return {
      // index.html: every <textarea …> tag.
      Program() {
        if (!context.filename.endsWith('.html')) return;
        for (const match of source.text.matchAll(/<textarea\b[^>]*>/g)) {
          const kind = /\sdata-enter="([^"]*)"/.exec(match[0])?.[1];
          if (!KINDS.has(kind)) context.report({ loc: source.getLocFromIndex(match.index), messageId: 'kind' });
        }
      },
      // The scripts: every el('textarea', { … }).
      CallExpression(node) {
        const [tag, props] = node.arguments;
        if (node.callee.type !== 'Identifier' || node.callee.name !== 'el' || tag?.type !== 'Literal' || tag.value !== 'textarea') return;
        const kind = props?.type === 'ObjectExpression'
          ? props.properties.find((property) => property.type === 'Property' && (property.key.value ?? property.key.name) === 'data-enter')?.value
          : null;
        if (kind?.type !== 'Literal' || !KINDS.has(kind.value)) context.report({ node, messageId: 'kind' });
      },
    };
  },
};

// Every conversation on the page is read the same way (ADR-0041): a task's, a side chat's and
// the Secretary's open at their newest end, follow what arrives, keep the line being read still
// and offer a way back to the newest. packages/hub/web/threads.js holds that; any other page
// script that measures a conversation's end, or scrolls to it, is choosing a rule of its own:
// the Secretary's window once set `scrollTop = scrollHeight` on a list that never scrolled, and
// opened at its oldest message.

const SCROLLS = /\.scrollTop\b|\.scroll(?:To|By)?\s*\(/;

/** The statement, or the test, that reads a value: what it does with the value is said there. */
function readingOf(node) {
  let at = node;
  while (at.parent) {
    const parent = at.parent;
    if (['ExpressionStatement', 'VariableDeclarator', 'ReturnStatement', 'ArrowFunctionExpression'].includes(at.type)) return at;
    if (['IfStatement', 'WhileStatement', 'DoWhileStatement', 'ForStatement', 'ConditionalExpression'].includes(parent.type) && parent.test === at) return at;
    at = parent;
  }
  return at;
}

const threadScroll = {
  meta: {
    type: 'problem',
    docs: { description: "Measure and scroll to a conversation's end only through packages/hub/web/threads.js" },
    messages: {
      end: "A conversation's end is found and scrolled to in threads.js (ADR-0041): use createThread's keep, follow and toEnd, so every conversation reads alike.",
    },
  },
  create(context) {
    const source = context.sourceCode;
    return {
      MemberExpression(node) {
        const name = node.computed ? node.property.type === 'Literal' && node.property.value : node.property.name;
        if (name !== 'scrollHeight') return;
        if (SCROLLS.test(source.getText(readingOf(node)))) context.report({ node: node.property, messageId: 'end' });
      },
      CallExpression(node) {
        if (node.callee.type !== 'MemberExpression' || node.callee.property.name !== 'scrollIntoView') return;
        const [options] = node.arguments;
        const block = options?.type === 'ObjectExpression'
          ? options.properties.find((property) => property.type === 'Property' && (property.key.name ?? property.key.value) === 'block')?.value
          : null;
        if (block?.type === 'Literal' && block.value === 'end') context.report({ node, messageId: 'end' });
      },
    };
  },
};

// Whatever the Boss presses, the page stays where they have it (ADR-0051). threads.js holds that,
// and it alone scrolls. A browser scrolls to whatever takes focus: every list on the page once
// gave focus back to a button after a redraw, and jumped to it, or to the top, while the Boss read
// on. So focus is given without scrolling, and what a press opens is shown through reveal().

const SCROLL_CALLS = new Set(['scrollIntoView', 'scrollTo', 'scrollBy', 'scroll']);

/** Whether focus() is told not to scroll, or is not an element's at all: that one takes options, or nothing. */
function staysPut([options]) {
  if (!options) return false;
  return options.type !== 'ObjectExpression' || options.properties.some((property) =>
    property.type === 'Property' && (property.key.name ?? property.key.value) === 'preventScroll' && property.value.value === true);
}

const pagePlace = {
  meta: {
    type: 'problem',
    docs: { description: 'Scroll the page only through packages/hub/web/threads.js' },
    messages: {
      focus: 'focus() scrolls the page to the element: call focus({ preventScroll: true }), and reveal() from threads.js for what a press has opened (ADR-0051).',
      scroll: 'Only threads.js scrolls the page (ADR-0051): use reveal() to show something, showLine() for a line of code, or createPlace and createThread, which keep the place.',
    },
  },
  create(context) {
    const nameOf = (node) => (node.type !== 'MemberExpression' ? null : node.computed ? node.property.type === 'Literal' && node.property.value : node.property.name);
    return {
      CallExpression(node) {
        const name = nameOf(node.callee);
        if (name === 'focus' && !staysPut(node.arguments)) context.report({ node, messageId: 'focus' });
        if (SCROLL_CALLS.has(name)) context.report({ node, messageId: 'scroll' });
      },
      AssignmentExpression(node) {
        if (nameOf(node.left) === 'scrollTop') context.report({ node, messageId: 'scroll' });
      },
    };
  },
};

// append(), replaceChildren() and their kin write null, undefined and false as text: a
// Secretary card that added steps to a Todo once showed the word "null" where its notes box
// is left out. Each page script's el() skips those children; a native call has to leave
// them out itself, with a spread of [] or an if.

const INSERTS = new Set(['append', 'prepend', 'replaceChildren', 'before', 'after', 'replaceWith']);

/** Whether an argument can be null, undefined or false, as its source says. */
function mayBeEmpty(node) {
  if (node.type === 'Literal') return node.value === null || node.value === false;
  if (node.type === 'Identifier') return node.name === 'undefined';
  if (node.type === 'ConditionalExpression') return mayBeEmpty(node.consequent) || mayBeEmpty(node.alternate);
  if (node.type === 'LogicalExpression') return node.operator === '&&' || mayBeEmpty(node.right);
  return false;
}

const noNullAppend = {
  meta: {
    type: 'problem',
    docs: { description: 'Hand append() and its kin nodes and strings only: they write null and false as text' },
    messages: {
      empty: '{{method}}() writes null, undefined and false as text, such as "null" on the page: leave the argument out with ...(test ? [node] : []) or an if, or build the parent with el().',
    },
  },
  create(context) {
    return {
      CallExpression(node) {
        const callee = node.callee;
        if (callee.type !== 'MemberExpression' || callee.computed || !INSERTS.has(callee.property.name)) return;
        for (const argument of node.arguments) {
          if (argument.type !== 'SpreadElement' && mayBeEmpty(argument)) context.report({ node: argument, messageId: 'empty', data: { method: callee.property.name } });
        }
      },
    };
  },
};

// The page's text comes in six sizes, so that two texts side by side are either one size or plainly
// two (ADR-0056). It once came in more than twenty, 12.5, 12.6 and 13.3 px among them: most were
// an `em` of whatever they stood in. A phone has three more: 10 and 11 for the bar at its foot,
// 16 for a page's title. The screen shown until HQ answers is the Android app's too, size for size.

const SIZES = ['12px', '13px', '14px', '15px', '17px', '20px'];
const PHONE_SIZES = ['10px', '11px', '12px', '13px', '14px', '15px', '16px', '17px', '20px'];
const TAKEN = ['inherit', 'var(--field-font-size)'];

/** Every declaration in a stylesheet: its property, value and place, and the blocks it stands in. */
function* declarations(text) {
  const css = text.replace(/\/\*[^]*?\*\//g, (comment) => comment.replace(/[^\n]/g, ' '));
  const blocks = [];
  let start = 0;
  for (const { 0: mark, index } of css.matchAll(/[{};]/g)) {
    const said = css.slice(start, index);
    if (mark === '{') blocks.push(said.trim());
    else {
      const colon = said.indexOf(':');
      if (blocks.length && colon > 0) yield { property: said.slice(0, colon).trim(), value: said.slice(colon + 1).trim(), index: start + colon + 1, blocks };
      if (mark === '}') blocks.pop();
    }
    start = index + 1;
  }
}

const textSizes = {
  meta: {
    type: 'problem',
    docs: { description: "Give the page's text one of its few sizes" },
    messages: {
      size: 'Text on the page is {{sizes}} (ADR-0056), and this is {{size}}: take the size of what it stands beside.',
    },
  },
  create(context) {
    const source = context.sourceCode;
    return {
      Program() {
        for (const { property, value, index, blocks } of declarations(source.text)) {
          if (property !== 'font-size' && property !== 'font') continue;
          const size = property === 'font-size' ? value : /(?:^|\s)([\d.]+(?:[a-z]+|%)|var\([^)]*\)|inherit)(?=[\s/]|$)/.exec(value)?.[1] ?? value;
          const sizes = blocks.some((block) => block.startsWith('@media') && block.includes('max-width: 760px')) ? PHONE_SIZES : SIZES;
          if (sizes.includes(size) || TAKEN.includes(size) || blocks.at(-1) === '.boot-state') continue;
          context.report({ loc: source.getLocFromIndex(index), messageId: 'size', data: { size, sizes: `${sizes.slice(0, -1).map(parseFloat).join(', ')} or ${sizes.at(-1)}` } });
        }
      },
    };
  },
};

/** The page's HTML or CSS read as text: an empty program, so a rule can look at the source itself. */
const text = {
  meta: { name: 'boss-page-text' },
  parseForESLint(source) {
    const lines = source.split(/\r\n|\r|\n/);
    return {
      ast: {
        type: 'Program', sourceType: 'module', body: [], tokens: [], comments: [], range: [0, source.length],
        loc: { start: { line: 1, column: 0 }, end: { line: lines.length, column: lines.at(-1).length } },
      },
      visitorKeys: { Program: [] },
    };
  },
};

export default {
  meta: { name: 'boss' },
  rules: { 'box-keys': boxKeys, 'box-kind': boxKind, 'thread-scroll': threadScroll, 'page-place': pagePlace, 'no-null-append': noNullAppend, 'text-sizes': textSizes },
  parsers: { text },
};
