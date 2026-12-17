import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { it } from 'node:test';
import { parseHTML } from 'linkedom';
import { english } from '@boss/i18n';

const { createAssistant } = await import(new URL('../web/assistant.js', import.meta.url).href);

/**
 * The Assistant's window from index.html with a fake Client API. What is guarded: Start
 * sends exactly the card as the Operator left it — a removed step does not start, an
 * edited prompt is the one sent — however often the window redraws meanwhile.
 */

const CARD = {
  id: 'c_1', number: 1, kind: 'steps', state: 'open', todo_id: null, superseded_by: null, outcome: null, created_at: 2_000, resolved_at: null,
  body: {
    summary: 'Fix login', request: 'fix the login page',
    steps: [
      { node: 'alpha', project: 'web', agent: 'claude', approach: 'plan', prompt: 'Fix the login page' },
      { node: 'alpha', project: 'api', agent: 'codex', approach: 'plan', prompt: 'Check the login API' },
    ],
  },
};

it('starts exactly the card as edited, through a redraw, and never a removed step', async () => {
  const { document, window, Event } = parseHTML(readFileSync(new URL('../web/index.html', import.meta.url), 'utf8'));
  (globalThis as any).CSS ??= { escape: (value: string) => value };
  Object.defineProperty(document, 'activeElement', { get: () => document.body });
  void window;
  const $ = (id: string): any => document.getElementById(id);
  const calls: Array<{ method: string; path: string; body?: any }> = [];
  const view = { available: true, model: 'deepseek-flash', entries: [{ seq: 1, kind: 'operator', at: 1_000, text: 'fix the login page', answered: true }], more: false, cards: [CARD], running: null, now: 3_000 };
  const assistant = createAssistant({
    elements: {
      timeline: $('assistant-timeline'), more: $('assistant-more'), form: $('assistant-form'), input: $('assistant-input'),
      send: $('assistant-send'), stop: $('assistant-stop'), status: $('assistant-status'), result: $('assistant-result'), unavailable: $('assistant-unavailable'), thread: $('assistant-thread'), jump: $('assistant-jump'),
    },
    api: async (method: string, path: string, body?: any) => {
      calls.push({ method, path, body });
      if (path === '/api/v1/assistant') return { status: 200, body: view };
      if (path.endsWith('/projects')) return { status: 200, body: { projects: [{ name: 'web' }, { name: 'api' }], agents: ['claude', 'codex'], modes: { claude: ['plan', 'auto'], codex: ['read-only', 'auto'] } } };
      return { status: 200, body: { todo_id: 't_1', steps: [] } };
    },
    t: english.t,
    errorText: (status: number) => `failed with ${status}`,
    markdown: (text: string) => document.createTextNode(text),
    nodes: () => [{ name: 'alpha', online: true }],
    openTodos() {},
    modeLabel: (_agent: string, mode: string | null) => mode ?? 'default',
    agentLabel: (agent: string) => agent,
    when: () => 'today',
    copyButton: () => document.createElement('button'),
  });
  await assistant.load();
  const card = () => $('assistant-timeline').querySelector('[data-card="c_1"]');
  const steps = () => [...card().querySelectorAll('.assistant-step')];
  assert.equal(steps().length, 2);

  // Remove the second step, and rewrite the first one's prompt.
  const remove = steps()[1].querySelector('button');
  remove.dispatchEvent(new Event('click'));
  assert.equal(steps().length, 1);
  const prompt = steps()[0].querySelector('textarea');
  prompt.value = 'Fix the login page, mobile first';
  prompt.dispatchEvent(new Event('input'));

  // The window redraws, as a frame from another page would make it.
  await assistant.load();
  assert.equal(steps().length, 1);
  assert.equal(steps()[0].querySelector('textarea').value, 'Fix the login page, mobile first');

  const start = [...card().querySelectorAll('button')].find((button: any) => button.textContent === english.t('web.assistant.start'));
  start.dispatchEvent(new Event('click'));
  await new Promise((resolve) => setTimeout(resolve, 0));
  const sent = calls.find((call) => call.method === 'POST' && call.path === '/api/v1/assistant/cards/c_1/start');
  assert.ok(sent, 'Start was sent');
  assert.deepEqual(sent.body, {
    title: 'Fix login', notes: 'fix the login page',
    steps: [{ node: 'alpha', project: 'web', agent: 'claude', approach: 'plan', mode: null, prompt: 'Fix the login page, mobile first' }],
  });
});

it('sends a secret typed on a card of changes once, with its confirmation, keeps none of it, and shows the badge it brings back (ADR-0036)', async () => {
  const { document, window, Event } = parseHTML(readFileSync(new URL('../web/index.html', import.meta.url), 'utf8'));
  (globalThis as any).CSS ??= { escape: (value: string) => value };
  Object.defineProperty(document, 'activeElement', { get: () => document.body });
  void window;
  const $ = (id: string): any => document.getElementById(id);
  const calls: Array<{ method: string; path: string; body?: any }> = [];
  const card = {
    id: 'c_7', number: 7, kind: 'actions', state: 'open', todo_id: null, superseded_by: null, outcome: null, created_at: 2_000, resolved_at: null,
    body: { summary: 'Set up the channel', request: 'set it up', actions: [{ type: 'channel.save', kind: 'chat', values: { appId: 'cli_1' } }, { type: 'leader.add', name: 'gamma' }] },
    actions: [
      { type: 'channel.save', label_key: 'web.assistant.action.channelSave', params: { kind: 'chat' }, details: ['appId: cli_1'], danger: false, page_only: true },
      { type: 'leader.add', label_key: 'web.assistant.action.leaderAdd', params: { name: 'gamma' }, details: [], danger: false, page_only: true },
    ],
    danger: false, page_only: true,
  };
  const view = { available: true, model: 'deepseek-flash', entries: [], more: false, cards: [card], running: null, now: 3_000 };
  const shown: any[] = [];
  const assistant = createAssistant({
    elements: {
      timeline: $('assistant-timeline'), more: $('assistant-more'), form: $('assistant-form'), input: $('assistant-input'),
      send: $('assistant-send'), stop: $('assistant-stop'), status: $('assistant-status'), result: $('assistant-result'), unavailable: $('assistant-unavailable'), thread: $('assistant-thread'), jump: $('assistant-jump'),
    },
    api: async (method: string, path: string, body?: any) => {
      calls.push({ method, path, body });
      if (path === '/api/v1/assistant') return { status: 200, body: view };
      if (path === '/api/v1/channels') {
        return { status: 200, body: { channels: [{ definition: { kind: 'chat', fields: [{ name: 'appId', labelKey: 'web.assistant.stepNode' }, { name: 'appSecret', labelKey: 'web.assistant.stepPrompt', secret: true }] } }] } };
      }
      return { status: 200, body: { status: 'done', actions: [], secret: { kind: 'badge', node: 'gamma', token: 'bal_secret', rotated: false } } };
    },
    t: english.t,
    errorText: (status: number) => `failed with ${status}`,
    markdown: (text: string) => document.createTextNode(text),
    nodes: () => [{ name: 'alpha', online: true }],
    openTodos() {},
    modeLabel: (_agent: string, mode: string | null) => mode ?? 'default',
    agentLabel: (agent: string) => agent,
    when: () => 'today',
    copyButton: () => document.createElement('button'),
    showSecret: (secret: unknown) => shown.push(secret),
    openChannel() {},
  });
  await assistant.load();
  await new Promise((resolve) => setTimeout(resolve, 0));
  const node = () => $('assistant-timeline').querySelector('[data-card="c_7"]');
  const secretInput = node().querySelector('input[type="password"]');
  assert.ok(secretInput, 'the secret field is asked for');
  secretInput.value = 'typed-secret';
  secretInput.dispatchEvent(new Event('input'));
  // A redraw keeps what was typed.
  await assistant.load();
  assert.equal(node().querySelector('input[type="password"]').value, 'typed-secret');

  const confirm = [...node().querySelectorAll('button')].find((button: any) => button.textContent === english.t('web.assistant.confirm'));
  confirm.dispatchEvent(new Event('click'));
  await new Promise((resolve) => setTimeout(resolve, 0));
  const sent = calls.filter((call) => call.method === 'POST' && call.path === '/api/v1/assistant/cards/c_7/confirm');
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0]!.body, { secrets: { 0: { appSecret: 'typed-secret' } } });
  assert.equal(assistant.state.secrets.has('c_7'), false, 'nothing typed is kept');
  assert.deepEqual(shown, [{ kind: 'badge', node: 'gamma', token: 'bal_secret', rotated: false }]);
});

// The words leave the box as the message goes (ADR-0040): a refused one must come back, and
// one that went must not linger in the tab's draft to be sent twice.
it('shows a message as sending, puts a refused one back ahead of new words, and forgets one HQ took', async () => {
  const { document, Event } = parseHTML(readFileSync(new URL('../web/index.html', import.meta.url), 'utf8'));
  (globalThis as any).CSS ??= { escape: (value: string) => value };
  Object.defineProperty(document, 'activeElement', { get: () => document.body });
  const $ = (id: string): any => document.getElementById(id);
  const view = { available: true, model: 'deepseek-flash', entries: [] as any[], more: false, cards: [], running: null, now: 3_000 };
  let draft = '';
  const replies: Array<(result: any) => void> = [];
  const assistant = createAssistant({
    elements: {
      timeline: $('assistant-timeline'), more: $('assistant-more'), form: $('assistant-form'), input: $('assistant-input'),
      send: $('assistant-send'), stop: $('assistant-stop'), status: $('assistant-status'), result: $('assistant-result'), unavailable: $('assistant-unavailable'), thread: $('assistant-thread'), jump: $('assistant-jump'),
    },
    api: (method: string, path: string) => method === 'GET' && path === '/api/v1/assistant'
      ? Promise.resolve({ status: 200, body: view })
      : new Promise((resolve) => replies.push(resolve)),
    t: english.t,
    errorText: (status: number) => `failed with ${status}`,
    markdown: (text: string) => document.createTextNode(text),
    nodes: () => [], openTodos() {}, modeLabel: () => 'default', agentLabel: (agent: string) => agent, when: () => 'today',
    copyButton: () => document.createElement('button'),
    drafts: { load: () => draft, save: (text: string) => { draft = text; } },
  });
  await assistant.load();
  const input = $('assistant-input');
  const submit = () => $('assistant-form').dispatchEvent(new Event('submit', { cancelable: true }));
  const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

  input.value = 'Plan the release';
  input.dispatchEvent(new Event('input'));
  assert.equal(draft, 'Plan the release');
  submit();
  assert.equal(input.value, '');
  assert.equal(draft, '');
  assert.match($('assistant-timeline').textContent, /Plan the release/);
  assert.equal($('assistant-send').disabled, true, 'one message at a time');
  input.value = 'and the notes';
  replies.shift()!({ status: 503, body: {} });
  await tick();
  assert.equal(input.value, 'Plan the release\nand the notes');
  assert.equal(draft, 'Plan the release\nand the notes');
  assert.doesNotMatch($('assistant-timeline').textContent, /Plan the release/);
  assert.equal($('assistant-result').textContent, 'failed with 503');

  submit();
  view.entries = [{ seq: 1, kind: 'operator', at: 2_000, text: 'Plan the release\nand the notes', answered: false }];
  replies.shift()!({ status: 202, body: {} });
  await tick();
  assert.equal(input.value, '');
  assert.equal(draft, '');
  assert.equal($('assistant-timeline').querySelectorAll('.assistant-message.mine').length, 1, 'the message shows once, as HQ keeps it');
});
