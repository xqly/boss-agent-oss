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

/** The page's HTML read as text: an empty program, so a rule can look at the source itself. */
const html = {
  meta: { name: 'boss-page-html' },
  parseForESLint(text) {
    const lines = text.split(/\r\n|\r|\n/);
    return {
      ast: {
        type: 'Program', sourceType: 'module', body: [], tokens: [], comments: [], range: [0, text.length],
        loc: { start: { line: 1, column: 0 }, end: { line: lines.length, column: lines.at(-1).length } },
      },
      visitorKeys: { Program: [] },
    };
  },
};

export default {
  meta: { name: 'boss' },
  rules: { 'box-keys': boxKeys, 'box-kind': boxKind, 'thread-scroll': threadScroll, 'no-null-append': noNullAppend },
  parsers: { html },
};
