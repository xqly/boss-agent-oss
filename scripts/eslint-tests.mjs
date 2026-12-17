// What a test may hand to node:assert.
//
// A failing assert.equal, deepEqual or one of their kin prints both values, and on Node 22
// and later diffs them too, even when the call gives a message. A DOM element prints as its
// whole tree: a linkedom <li> came to 244 577 lines, the diff of it asked for 445 GiB, and
// the Desk stopped with every intern in it (2026-12-03 and 04). So no test hands those
// methods an element or a list of them. It compares what it means instead, as a boolean or
// a string: `assert.ok(row === other)`, `assert.ok(!row)`, `row.textContent`.
//
// The rule reads the source, not the types, because the page harnesses type their elements
// `any`. An argument is an element when it is a DOM query, a DOM property that holds one, an
// array or item taken from those, or a local name or helper whose value is one of them.

const METHODS = new Set([
  'equal', 'strictEqual', 'deepEqual', 'deepStrictEqual', 'partialDeepStrictEqual',
  'notEqual', 'notStrictEqual', 'notDeepEqual', 'notDeepStrictEqual',
]);
/** Calls that return an element, or a list of them, whatever they are called on. */
const QUERIES = new Set([
  'querySelector', 'querySelectorAll', 'closest', 'getElementById', 'getElementsByClassName',
  'getElementsByTagName', 'getElementsByName', 'createElement', 'cloneNode',
]);
/** Properties that hold an element or a list of them. Not `body`, `head` or `target`: other objects use those names. */
const PROPERTIES = new Set([
  'activeElement', 'documentElement', 'ownerDocument', 'parentElement', 'parentNode',
  'firstElementChild', 'lastElementChild', 'nextElementSibling', 'previousElementSibling',
  'firstChild', 'lastChild', 'nextSibling', 'previousSibling', 'children', 'childNodes',
]);
/** Calls on a list of elements that give one of them, or a shorter list. */
const PICKS = new Set(['at', 'find', 'findLast', 'item', 'pop', 'shift', 'filter', 'slice', 'reverse', 'toReversed']);
const WRAPPERS = new Set(['ChainExpression', 'TSNonNullExpression', 'TSAsExpression', 'TSSatisfiesExpression', 'TSTypeAssertion', 'AwaitExpression']);

const nameOf = (node) => (node.type === 'Identifier' ? node.name : node.type === 'Literal' ? String(node.value) : null);

const noElementInAssert = {
  meta: {
    type: 'problem',
    docs: { description: 'Keep DOM elements out of the asserts that print and diff their values when they fail' },
    messages: {
      element: 'assert.{{method}} is given a DOM element. A failure prints and diffs its whole tree, which once took 22 GB and stopped every intern. Compare a boolean or a string: assert.ok(a === b), assert.ok(!element), element.textContent.',
    },
    schema: [],
  },
  create(context) {
    const { sourceCode } = context;

    function variableOf(identifier) {
      for (let scope = sourceCode.getScope(identifier); scope; scope = scope.upper) {
        const variable = scope.set.get(identifier.name);
        if (variable) return variable;
      }
      return null;
    }

    /** Every `return` value of a function, not counting functions nested in it. */
    function returned(fn) {
      if (fn.body.type !== 'BlockStatement') return [fn.body];
      const values = [];
      const visit = (node) => {
        if (!node || typeof node.type !== 'string') return;
        if (node !== fn.body && /Function/.test(node.type)) return;
        if (node.type === 'ReturnStatement' && node.argument) values.push(node.argument);
        for (const key of sourceCode.visitorKeys[node.type] ?? []) {
          const child = node[key];
          for (const each of Array.isArray(child) ? child : [child]) visit(each);
        }
      };
      visit(fn.body);
      return values;
    }

    /** What a local name is given: its initializer and every plain assignment. */
    function assigned(variable) {
      const values = [];
      for (const reference of variable.references) {
        if (!reference.isWrite()) continue;
        const { parent } = reference.identifier;
        if (parent.type === 'VariableDeclarator' && parent.id === reference.identifier && parent.init) values.push(parent.init);
        else if (parent.type === 'AssignmentExpression' && parent.left === reference.identifier && parent.operator === '=') values.push(parent.right);
      }
      return values;
    }

    /** The functions a called name stands for, when it is declared in this file. */
    function functionsOf(identifier) {
      const variable = variableOf(identifier);
      if (!variable) return [];
      return variable.defs.flatMap((def) => {
        if (def.type === 'FunctionName') return [def.node];
        if (def.type === 'Variable' && def.node.init && /Function/.test(def.node.init.type)) return [def.node.init];
        return [];
      });
    }

    function isElement(node, seen = new Set()) {
      if (!node || seen.has(node)) return false;
      seen.add(node);
      if (WRAPPERS.has(node.type)) return isElement(node.expression ?? node.argument, seen);
      switch (node.type) {
        case 'MemberExpression':
          if (!node.computed && PROPERTIES.has(nameOf(node.property))) return true;
          // An item of a list of elements: `list.children[0]`.
          return node.computed && node.property.type === 'Literal' && typeof node.property.value === 'number' && isElement(node.object, seen);
        case 'CallExpression': {
          const { callee } = node;
          if (callee.type === 'Identifier') {
            if (callee.name === '$') return true; // the page's getElementById
            return functionsOf(callee).some((fn) => returned(fn).some((value) => isElement(value, seen)));
          }
          if (callee.type !== 'MemberExpression' || callee.computed) return false;
          const method = nameOf(callee.property);
          if (QUERIES.has(method)) return true;
          if (PICKS.has(method)) return isElement(callee.object, seen);
          // `Array.from(list.children)`, without a function to map them.
          return method === 'from' && nameOf(callee.object) === 'Array' && node.arguments.length === 1 && isElement(node.arguments[0], seen);
        }
        case 'ArrayExpression':
          return node.elements.some((item) => item && isElement(item.type === 'SpreadElement' ? item.argument : item, seen));
        case 'LogicalExpression':
          return isElement(node.left, seen) || isElement(node.right, seen);
        case 'ConditionalExpression':
          return isElement(node.consequent, seen) || isElement(node.alternate, seen);
        case 'Identifier': {
          const variable = variableOf(node);
          return !!variable && assigned(variable).some((value) => isElement(value, seen));
        }
        default:
          return false;
      }
    }

    return {
      CallExpression(node) {
        const { callee } = node;
        if (callee.type !== 'MemberExpression' || callee.computed || nameOf(callee.object) !== 'assert') return;
        const method = nameOf(callee.property);
        if (!METHODS.has(method)) return;
        for (const argument of node.arguments.slice(0, 2)) {
          if (isElement(argument)) context.report({ node: argument, messageId: 'element', data: { method } });
        }
      },
    };
  },
};

export default { meta: { name: 'boss-tests' }, rules: { 'no-element-in-assert': noElementInAssert } };
