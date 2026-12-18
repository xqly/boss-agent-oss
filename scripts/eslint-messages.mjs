// Every message a channel sends names its category (ADR-0044).
//
// A Connector sends through its outbox, `src/outbox.ts`, whose every method takes the
// message's category and puts the label on it; HQ's Device push sends from push.ts, where
// the payload's type requires one. A call to a platform's sending method anywhere else
// would send a message nobody had to give a category, so it fails here, and a new kind of
// message cannot be added without choosing one.

const SENDING = new Set([
  // Feishu
  'sendCard', 'updateCard', 'sendFile',
  // DingTalk
  'sendMarkdown', 'sendActionCard',
  // Telegram
  'sendMessage', 'editMessageText', 'sendMessageDraft', 'sendDocument',
  // Feishu, DingTalk and Telegram
  'sendMedia',
]);

/** `x.y`, `x.y!` and `x?.y` alike. */
function member(node) {
  if (node.type === 'ChainExpression' || node.type === 'TSNonNullExpression') return member(node.expression);
  return node.type === 'MemberExpression' && !node.computed ? node : null;
}

/** The name an object goes by: `api`, `this.api` and `options.api` are all `api`. */
function nameOf(node) {
  if (node.type === 'TSNonNullExpression') return nameOf(node.expression);
  if (node.type === 'Identifier') return node.name;
  if (node.type === 'MemberExpression' && !node.computed) return node.property.name;
  return null;
}

const messageSends = {
  meta: {
    type: 'problem',
    docs: { description: 'Send a channel message only through the outbox that names its category (ADR-0044)' },
    messages: {
      send: '{{method}} sends a message without a category: send through the outbox (src/outbox.ts), which takes one (ADR-0044).',
    },
  },
  create(context) {
    return {
      CallExpression(node) {
        const callee = member(node.callee);
        if (!callee) return;
        const method = callee.property.name;
        const owner = nameOf(callee.object);
        if ((owner === 'api' && SENDING.has(method)) || (owner === 'sender' && method === 'send')) {
          context.report({ node: callee.property, messageId: 'send', data: { method } });
        }
      },
    };
  },
};

export default { rules: { 'message-sends': messageSends } };
