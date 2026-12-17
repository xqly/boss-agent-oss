// The words the Operator reads on the Hub page, checked in the one file they all come from.
//
// Every word on the page is a message in packages/i18n/locales/en.json (ADR-0009), so the
// rule reads the catalog rather than the markup. The page says what a thing is, what state
// it is in, what failed and what to do; it never explains how Boss Agent works (AGENTS.md, "Words
// on the page"). An explanation shows itself in two ways: a key named as one, or a message
// too long to be anything else.
//
// An exemption is never the way past a failure: shorten the words, or change the control
// so that it needs none.

const MAX_LENGTH = 100;
const EXPLANATION = /(hint|intro|note|explanation)$/i;

/** Where instructions are the point: the Help view, and steps the Operator follows elsewhere. */
const EXEMPT = [
  /^web\.help\./, // the Help view, the page's tutorial
  /^web\.channels\.(feishu|telegram|dingtalk)\./, // steps in each platform's own console
  /^web\.channels\.(bindSteps|scan\.verify)$/, // steps on the phone
  // Printed by the install script in the new computer's terminal, not on the page.
  /^web\.manage\.install\.(failed|unsupported|existing|dependencies|runtime|building|waiting|online|offline)$/,
];

const pageWords = {
  meta: {
    type: 'problem',
    languages: ['json/json'],
    docs: { description: `Keep explanations off the Hub page: no message named as a hint, intro or note, and none over ${MAX_LENGTH} characters` },
    messages: {
      named: '"{{key}}" is named as an explanation. The page labels, reports and asks; what must be learnt goes in the Help view (web.help.*).',
      long: '"{{key}}" is {{length}} characters, over {{max}}. Say what it is, what failed or what to do, and leave the explanation out.',
    },
  },
  create(context) {
    const path = [];
    return {
      Member(node) {
        path.push(node.name.type === 'String' ? node.name.value : node.name.name);
        if (node.value.type !== 'String' || !['web', 'common'].includes(path[0])) return;
        const key = path.join('.');
        if (EXEMPT.some((pattern) => pattern.test(key))) return;
        if (path.slice(1).some((segment) => EXPLANATION.test(segment))) {
          context.report({ loc: node.name.loc, messageId: 'named', data: { key } });
        }
        const length = [...node.value.value].length;
        if (length > MAX_LENGTH) context.report({ loc: node.value.loc, messageId: 'long', data: { key, length, max: MAX_LENGTH } });
      },
      'Member:exit'() {
        path.pop();
      },
    };
  },
};

export default { meta: { name: 'boss' }, rules: { 'page-words': pageWords } };
