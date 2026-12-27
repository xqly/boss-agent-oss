const { createSkillPicker } = await import(new URL('../web/skills.js', import.meta.url).href);
import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { runInNewContext } from 'node:vm';
import { english } from '@boss/i18n';
import { parseHTML } from 'linkedom';
import ts from 'typescript';

const logic: any = await import(new URL('../web/logic.js', import.meta.url).href);
const boxes: any = await import(new URL('../web/boxes.js', import.meta.url).href);
logic.setTranslator(english);
const { createIcons } = await import(new URL('../web/icons.js', import.meta.url).href);
const { attachmentCards } = await import(new URL('../web/attachments.js', import.meta.url).href);
const { createThread, drawRows } = await import(new URL('../web/threads.js', import.meta.url).href);
const source = ts.createSourceFile('app.js', readFileSync(new URL('../web/app.js', import.meta.url), 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);

/** The conversation's own scroller: 300px tall, 100px down the screen, rows measured from `heights`. */
const CLIENT = 300;
const TOP = 100;

/** Run the actual task handlers with measured rows, without a browser or an agent. */
function page() {
  const { document, Event } = parseHTML(`<!doctype html><html><body><main id="main-content"><section id="task">
    <div id="task-thread"><ol id="task-lines"></ol><p id="task-empty"></p></div>
    <button id="task-jump" type="button" hidden></button>
    <form id="task-composer"><textarea id="task-text" data-enter="send"></textarea><button id="task-send" type="submit" data-action="send"><span id="task-send-label"></span></button><p id="task-result"></p></form>
  </section></main></body></html>`);
  const composer: any = document.getElementById('task-composer');
  composer.requestSubmit = () => composer.dispatchEvent(new Event('submit', { cancelable: true }));
  const list: any = document.getElementById('task-lines');
  const thread: any = document.getElementById('task-thread');
  const heights = new Map<string, number>();
  const heightOf = (row: any) => heights.get(row.querySelector('.text')?.textContent ?? '') ?? 100;
  const scroll = { top: 0, calls: [] as Array<number | string> };
  const scrollHeight = () => [...list.children].reduce((sum, row) => sum + heightOf(row), 0);
  const clamp = (top: number) => Math.max(0, Math.min(top, Math.max(0, scrollHeight() - CLIENT)));
  Object.defineProperty(thread, 'scrollTop', { get: () => scroll.top, set: (top: number) => { scroll.top = clamp(top); scroll.calls.push(scroll.top); } });
  Object.defineProperty(thread, 'scrollHeight', { get: scrollHeight });
  Object.defineProperty(thread, 'clientHeight', { get: () => CLIENT });
  thread.getBoundingClientRect = () => ({ top: TOP, bottom: TOP + CLIENT });
  thread.scrollTo = ({ top, behavior }: { top: number; behavior: string }) => { scroll.top = clamp(top); scroll.calls.push(`${behavior}:${scroll.top}`); };
  const createElement = document.createElement.bind(document);
  document.createElement = ((tag: string) => {
    const row: any = createElement(tag);
    if (tag === 'li') row.getBoundingClientRect = () => {
      const siblings: any[] = [...list.children];
      const top = TOP - scroll.top + siblings.slice(0, siblings.indexOf(row)).reduce((sum, sibling) => sum + heightOf(sibling), 0);
      return { top, bottom: top + heightOf(row) };
    };
    return row;
  }) as typeof document.createElement;
  const state: any = {
    task: {
      node: 'alpha', session_id: 's_1', entries: [], draft: '', pending: null,
      session: { node: 'alpha', session_id: 's_1', agent: 'claude', origin: 'daemon', state: 'settled' },
    },
    sessions: [], listsRead: 0, me: { id: 'u1' }, mine: 'hub:operator', skew: 0, taskFrame: 0, activity: new Map(), activityFrame: 0, unsent: new Map(),
  };
  const timers = new Map<number, () => void>();
  let timerId = 0;
  const frames: Array<() => void> = [];
  const stored = new Map<string, string>();
  const copied: string[] = [];
  const names = [
    'el', 'clear', 'agentBody', 'setResult', 'tail', 'speaker', 'copyButton', 'messageFacts', 'messageRow', 'draftKey', 'composerChanged',
    'renderTask', 'loadTask', 'markTaskRead', 'onTaskEvent', 'sendPrompt', 'keepUnsent', 'newSubmissionId', 'renderActivity', 'scheduleActivity',
    'rememberTaskReading', 'readingKey', 'writeTaskReading', 'readTaskReading', 'sayEmpty',
  ];
  const functions = source.statements.filter((statement) => ts.isFunctionDeclaration(statement) && names.includes(statement.name!.text));
  assert.equal(functions.length, names.length);
  const constants = ['DRAFT_KEY', 'taskThread', 'READING_KEY', 'READING_KEPT', 'taskReadings'];
  const declarations = source.statements.flatMap((statement) => ts.isVariableStatement(statement) ? [...statement.declarationList.declarations] : [])
    .filter((declaration) => constants.includes(declaration.name.getText(source)));
  assert.equal(declarations.length, constants.length);
  const bindings = source.statements.filter((statement) => ts.isExpressionStatement(statement)
    && /^\$\('task-(composer|text|send)'\)\.addEventListener/.test(statement.getText(source)));
  assert.equal(bindings.length, 3);
  const tab = { getItem: (key: string) => stored.get(key) ?? null, setItem: (key: string, value: string) => stored.set(key, value), removeItem: (key: string) => stored.delete(key) };
  const context: any = {
    sessionSettingsEditor: { render() {}, selection: () => ({}) },
    crypto: webcrypto, createThread, drawRows,
    ...logic, ...boxes, document, state, innerHeight: 800, tabStorage: () => tab,
    $: (id: string) => document.getElementById(id),
    icon: createIcons(document),
    CSS: { supports: () => true, escape: (value: string) => value },
    matchMedia: () => ({ matches: false }),
    navigator: { clipboard: { writeText: async (text: string) => { copied.push(text); } } },
    announce: () => {},
    domKey: (item: any) => `${item.node}/${item.session_id}`,
    enc: encodeURIComponent,
    markdown: (text: string) => document.createTextNode(text),
    taskSession: () => state.task?.session,
    renderTaskHead: () => {},
    renderTaskPlanning: () => {},
    renderArchiveOutcome: () => {},
    renderSendButton: () => {},
    steer: async () => {},
    nodeOnline: () => true,
    attachmentsAvailable: () => false,
    attachmentCards: (files: any[], options: any) => attachmentCards(files, { ...options, t: (key: string, params: any) => english.t(key as Parameters<typeof english.t>[0], params) }),
    timeOf: (at: number) => String(at),
    api: () => assert.fail('unexpected API call'),
    setTimeout: (callback: () => void) => { timers.set(++timerId, callback); return timerId; },
    clearTimeout: (id: number) => timers.delete(id),
    requestAnimationFrame: (callback: () => void) => frames.push(callback),
  };
  // The page's one send rule, as app.js wires it: the box's own keys go through boxes.js.
  boxes.wireSendBoxes(document, { sendKey: () => context.sendKey ?? 'enter', touch: () => context.touch === true });
  const app = runInNewContext(`
    ${declarations.map((declaration) => `const ${declaration.getText(source)};`).join('\n')}
    ${[...functions, ...bindings].map((statement) => statement.getText(source)).join('\n')}
    ({ renderTask, loadTask, onTaskEvent, sendPrompt, rememberTaskReading, readTaskReading, readingKey });
  `, context);
  const texts = () => [...list.children].map((row: any) => row.querySelector('.text')?.textContent ?? row.textContent);
  const rowTop = (text: string) => [...list.children].find((row: any) => row.querySelector('.text')?.textContent === text).getBoundingClientRect().top;
  const jump = () => document.getElementById('task-jump')!.hidden;
  const jumpToLatest = () => document.getElementById('task-jump')!.dispatchEvent(new Event('click'));
  const pressKey = (key: string, options = {}) => {
    const event = new Event('keydown', { bubbles: true, cancelable: true });
    Object.assign(event, { key, ...options });
    document.getElementById('task-text')!.dispatchEvent(event);
    return event;
  };
  const type = (value: string) => {
    const input: any = document.getElementById('task-text');
    input.value = value;
    input.dispatchEvent(new Event('input', { bubbles: true }));
  };
  return { app, context, document, Event, state, list, thread, scroll, heights, texts, rowTop, jump, jumpToLatest, timers, frames, pressKey, type, stored, copied };
}

function history() {
  return [
    { kind: 'prompt', at: 1, turn_id: 't1', text: 'old prompt' },
    { kind: 'output', at: 2, turn_id: 't1', text: 'old answer' },
    { kind: 'prompt', at: 3, turn_id: 't2', text: 'new prompt' },
    { kind: 'output', at: 4, turn_id: 't2', text: 'new answer' },
  ];
}

describe('task composer keyboard', () => {
  it('sends a multiline message once with Enter, Ctrl+Enter or Command+Enter', async () => {
    for (const modifiers of [{}, { ctrlKey: true }, { metaKey: true }]) {
      const { context, document, state, pressKey } = page();
      const input: any = document.getElementById('task-text');
      const requests: any[] = [];
      let reply!: (result: any) => void;
      context.api = (...args: any[]) => new Promise((resolve) => { requests.push(args); reply = resolve; });
      input.value = '第一行\n第二行';
      assert.equal(pressKey('Enter', modifiers).defaultPrevented, true);
      assert.equal(requests.length, 1);
      assert.equal(requests[0][0], 'POST');
      assert.equal(requests[0][1], '/api/v1/nodes/alpha/sessions/s_1/prompt');
      assert.equal(requests[0][2].text, '第一行\n第二行');
      assert.equal(input.value, '');
      input.value = 'next draft';
      pressKey('Enter', modifiers);
      assert.equal(requests.length, 1, 'a second Enter during sending does not submit another prompt');
      assert.equal(input.value, 'next draft');
      reply({ status: 202, body: {} });
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.equal(state.task.sending, false);
    }
  });

  it('leaves Shift+Enter and IME confirmation to the input method and never sends blank text', () => {
    const { document, state, pressKey } = page();
    const input: any = document.getElementById('task-text');
    input.value = '尚未发送';
    for (const options of [{ shiftKey: true }, { isComposing: true }, { keyCode: 229 }]) {
      assert.equal(pressKey('Enter', options).defaultPrevented, false);
      assert.equal(input.value, '尚未发送');
    }
    assert.equal(pressKey('a').defaultPrevented, false);
    input.value = ' \n ';
    pressKey('Enter');
    assert.equal(input.value, ' \n ');
    assert.equal(state.task.pending, null);
  });

  // Sent on as text, `/btw` would reach the task's own agent: its question in the task's
  // conversation, which is what a side chat is for avoiding (ADR-0027).
  it('asks `/btw` and `/side` in a side chat where the Node starts one, and sends them on where it does not', async () => {
    const { app, context, document, state } = page();
    const input: any = document.getElementById('task-text');
    const asked: string[] = [];
    let available = true;
    state.sideChats = { available: () => available, start: async (question: string) => { asked.push(question); return true; } };
    for (const text of ['/btw why a parser?', '/side  why\nnot?', '/BTW', ' /btw  ']) {
      input.value = text;
      await app.sendPrompt({ preventDefault() {} });
      assert.equal(input.value, '', 'a question asked in a side chat leaves the box');
    }
    assert.deepEqual(asked, ['why a parser?', 'why\nnot?', '', '']);
    const requests: any[] = [];
    context.api = async (...args: any[]) => { requests.push(args); return { status: 202, body: {} }; };
    for (const text of ['/btwx no', 'about /btw', '/sidebar']) {
      input.value = text;
      await app.sendPrompt({ preventDefault() {} });
    }
    available = false;
    input.value = '/btw an older Node';
    await app.sendPrompt({ preventDefault() {} });
    assert.deepEqual(requests.map((request) => request[2].text), ['/btwx no', 'about /btw', '/sidebar', '/btw an older Node']);
    assert.equal(asked.length, 4);
  });

  it('keeps unsent words for this task in this tab, and forgets them once sent', async () => {
    const { context, document, stored, type } = page();
    type('half a thought');
    assert.equal(stored.get('boss.hub.draft:u1:alpha/s_1'), 'half a thought');
    context.api = async () => ({ status: 202, body: {} });
    (document.getElementById('task-composer') as any).requestSubmit();
    assert.equal(stored.has('boss.hub.draft:u1:alpha/s_1'), false);
    type('');
    assert.equal(stored.size, 0);
  });

  // The box empties as the message goes, so a refusal that arrives after the Boss opened
  // another task would otherwise lose the words with no trace (ADR-0040).
  it('puts a message refused after the Boss left its task back in that task\'s box, ahead of words written there since', async () => {
    for (const [left, kept] of [['', 'Deploy it'], ['and tag it', 'Deploy it\nand tag it']]) {
      const { app, context, document, state, stored } = page();
      let reply!: (result: any) => void;
      context.api = () => new Promise((resolve) => { reply = resolve; });
      (document.getElementById('task-text') as any).value = 'Deploy it';
      const sending = app.sendPrompt({ preventDefault() {} });
      assert.equal(stored.has('boss.hub.draft:u1:alpha/s_1'), false);
      state.task = { node: 'alpha', session_id: 's_2', entries: [], pending: null, session: { node: 'alpha', session_id: 's_2', agent: 'claude', origin: 'daemon', state: 'settled' } };
      if (left) stored.set('boss.hub.draft:u1:alpha/s_1', left);
      reply({ status: 503, body: { error: { code: 'node_offline' } } });
      await sending;
      assert.equal(stored.get('boss.hub.draft:u1:alpha/s_1'), kept);
      assert.equal(state.unsent.get('boss.hub.draft:u1:alpha/s_1'), 'That Leader is offline.');
      assert.equal((document.getElementById('task-text') as any).value, '', 'the task open now keeps its own box');
    }
  });
});

describe('task transcript order', () => {
  it('shows all recorded entries oldest first, as a chat, including tied timestamps, without changing history', () => {
    const { app, state, list, texts } = page();
    const entries = [
      ...history(),
      { kind: 'approval', at: 4, approval_id: 'a1', park_kind: 'question', tool_input: {}, outcome: null },
      { kind: 'turn_end', at: 4, turn_id: 't2', outcome: 'completed', duration_ms: null, cost_usd: null },
      { kind: 'exited', at: 4, reason: 'killed' },
    ];
    state.task.entries = entries;
    const before = structuredClone(entries);
    app.renderTask();
    assert.deepEqual(texts().slice(0, 4), ['old prompt', 'old answer', 'new prompt', 'new answer']);
    assert.deepEqual([...list.children].map((row: any) => row.className).slice(-3), ['event tone-attention', 'event tone-quiet', 'event tone-quiet']);
    assert.match(list.lastElementChild.textContent, /let go/);
    assert.deepEqual(entries, before);
    const keys = [...list.children].map((row: any) => row.dataset.line);
    app.renderTask();
    assert.deepEqual([...list.children].map((row: any) => row.dataset.line), keys);
    state.task.session.archived_at = 10;
    app.renderTask();
    assert.deepEqual(texts().slice(0, 4), ['old prompt', 'old answer', 'new prompt', 'new answer']);
  });

  it('draws again only the lines that changed: the reply streaming in, and a question once it is answered', () => {
    const { app, state, list, texts } = page();
    const question = { kind: 'approval', at: 5, approval_id: 'a1', park_kind: 'question', tool_input: {}, outcome: null };
    state.task.entries = [...history(), question];
    app.renderTask();
    const rows = [...list.children];
    state.task.draft = 'live';
    app.renderTask();
    state.task.draft = 'live reply';
    app.renderTask();
    assert.ok(rows.every((row, at) => list.children[at] === row), 'a selection or a focused button in an earlier line survives');
    assert.equal(texts().at(-1), 'live reply');
    state.task.entries = [...history(), { ...question, outcome: 'answer', decided_by: null }];
    app.renderTask();
    assert.ok(list.children[3] === rows[3]);
    assert.ok(list.children[4] !== rows[4]);
    assert.equal(list.children[4].querySelector('.event-text').textContent, `${english.t('web.feed.aQuestion')} — ${english.t('web.outcome.byNode', { outcome: english.t('common.outcome.answer') })}`);
  });

  it('puts pending input and then the live reply at the newest end, then replaces them with one saved prompt and reply', async () => {
    const { app, context, state, texts, document, timers, frames } = page();
    state.task.entries = history();
    state.task.pending = { at: 5, text: 'follow-up' };
    app.renderTask();
    assert.equal(texts().at(-1), 'follow-up');
    assert.ok(document.querySelector('.pending .copy-message') === null, 'what has not been sent has no copy yet');
    app.onTaskEvent('alpha', { type: 'turn.delta', session_id: 's_1', text: 'live reply' });
    frames.shift()!();
    assert.deepEqual(texts().slice(-3), ['new answer', 'follow-up', 'live reply']);
    context.api = async () => ({ status: 200, body: { session: state.task.session, entries: [
      ...history(),
      { kind: 'prompt', at: 5, turn_id: 't3', text: 'follow-up' },
      { kind: 'output', at: 6, turn_id: 't3', text: 'saved reply' },
    ] } });
    app.onTaskEvent('alpha', { type: 'turn.output', session_id: 's_1' });
    [...timers.values()][0]!();
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.deepEqual(texts().slice(-3), ['new answer', 'follow-up', 'saved reply']);
    assert.equal(texts().filter((text) => text === 'follow-up').length, 1);
    assert.ok(document.querySelector('.pending, .draft') === null);
  });

  it('removes a refused pending prompt and restores its text, and keeps it for this tab, for retry', async () => {
    const { app, context, document, state, texts, stored } = page();
    state.task.entries = history();
    const input: any = document.getElementById('task-text');
    input.value = 'try this';
    let reply!: (result: any) => void;
    context.api = () => new Promise((resolve) => { reply = resolve; });
    const sending = app.sendPrompt({ preventDefault() {} });
    assert.equal(texts().at(-1), 'try this');
    reply({ status: 409, body: { error: 'unavailable' } });
    await sending;
    assert.equal(texts().at(-1), 'new answer');
    assert.equal(input.value, 'try this');
    assert.equal(stored.get('boss.hub.draft:u1:alpha/s_1'), 'try this');
    assert.ok(document.querySelector('.pending') === null);
  });

  it('sends the tray\'s files by id with the words, shows them on the way, and puts them back when refused (ADR-0035)', async () => {
    const { app, context, document, state, list } = page();
    state.task.entries = history();
    const picture = { id: 'a0000000000000001', name: 'shot.png', path: '/home/u/.boss/attachments/a0000000000000001/shot.png', size: 9, mime: 'image/png', image: true };
    const tray: any = { items: [{ info: picture, status: 'ready' }], blocking: () => false,
      take() { const taken = this.items; this.items = []; return taken; }, restore(taken: any[]) { this.items = taken; }, release() { assert.fail('a refused message keeps its files'); } };
    state.attachments = tray;
    state.thumbnails = { show: (_node: string, _path: string, show: (src: string) => void) => show('blob:shot') };
    context.attachmentsAvailable = () => true;
    const sent: any[] = [];
    let reply!: (result: any) => void;
    context.api = (_method: string, _path: string, body: unknown) => { sent.push(body); return new Promise((resolve) => { reply = resolve; }); };
    const sending = app.sendPrompt({ preventDefault() {} });
    assert.deepEqual([sent[0].text, sent[0].attachments], ['', ['a0000000000000001']]);
    assert.deepEqual(tray.items, []);
    assert.equal(list.querySelector('.pending .message-attachments img').getAttribute('alt'), 'shot.png');
    reply({ status: 409, body: { error: { key: 'attachments.missing', message: 'gone' } } });
    await sending;
    assert.deepEqual(tray.items.map((item: any) => item.info.id), ['a0000000000000001']);
    assert.ok(document.querySelector('.pending') === null);
  });

  // Left behind, the files would go with the task's next message instead of the question.
  it('hands the box\'s files to the side chat `/btw` asks, and keeps them when it does not start', async () => {
    const { app, context, document, state } = page();
    const released: any[] = [];
    const tray: any = { items: [{ info: { id: 'a0000000000000001' }, status: 'ready' }], blocking: () => false,
      take() { const taken = this.items; this.items = []; return taken; }, restore(taken: any[]) { this.items = taken; }, release(taken: any[]) { released.push(...taken); } };
    state.attachments = tray;
    context.attachmentsAvailable = () => true;
    let starts = false;
    const asked: any[] = [];
    state.sideChats = { available: () => true, startsWithFiles: () => true,
      start: async (question: string, files: any[]) => { asked.push([question, files.map((file) => file.info.id)]); return starts; } };
    const input: any = document.getElementById('task-text');
    input.value = '/btw what does this say?';
    await app.sendPrompt({ preventDefault() {} });
    assert.deepEqual(asked, [['what does this say?', ['a0000000000000001']]]);
    assert.deepEqual([tray.items.map((item: any) => item.info.id), input.value], [['a0000000000000001'], '/btw what does this say?']);
    starts = true;
    await app.sendPrompt({ preventDefault() {} });
    assert.deepEqual([tray.items.length, released.length, input.value], [0, 1, '']);
  });
});

describe('copying a message', () => {
  it('copies the words as written, not as rendered, and says so', async () => {
    const { app, state, list, copied } = page();
    state.task.entries = [{ kind: 'output', at: 2, turn_id: 't1', text: '**bold** and `code`' }];
    app.renderTask();
    const button: any = list.querySelector('.agent .copy-message');
    assert.equal(button.getAttribute('aria-label'), 'Copy message');
    button.click();
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.deepEqual(copied, ['**bold** and `code`']);
    assert.equal(button.title, 'Copied');
    assert.equal(button.querySelector('svg.icon-check') !== null, true);
  });
});

describe('what the agent is doing', () => {
  const call = (n: number, tool = 'Bash', input: Record<string, unknown> = { command: `step ${n}` }) =>
    ({ type: 'turn.activity', session_id: 's_1', turn_id: 't3', tool_name: tool, tool_input: input });
  const seen = (h: ReturnType<typeof page>, n: number, tool?: string, input?: Record<string, unknown>) => {
    logic.reduceActivity(h.state.activity, 'alpha', call(n, tool, input), n);
    h.app.onTaskEvent('alpha', call(n, tool, input));
  };

  const doing = (h: ReturnType<typeof page>): any => h.list.querySelector('li.doing');
  const steps = (row: any) => [...row.querySelectorAll('.step')].map((step: any) => [step.querySelector('.tool').textContent, step.querySelector('.detail').textContent]);

  it('shows the count and the newest tool call at the newest end while the Session works, and only then', () => {
    const h = page();
    h.state.task.entries = history();
    h.state.task.session = { ...h.state.task.session, state: 'working', cwd: '/srv/app' };
    h.app.renderTask();
    seen(h, 1, 'Read', { file_path: '/srv/app/src/a.ts' });
    seen(h, 2, 'Bash', { command: 'git status --short', description: 'Show changes' });
    assert.equal(h.frames.length, 1, 'tool calls are drawn once a frame, in place');
    h.frames.shift()!();
    assert.ok(h.list.lastElementChild === doing(h), 'the row is at the newest end');
    assert.match(doing(h).querySelector('.doing-head').textContent, /Working · 2 tool calls/);
    assert.deepEqual(steps(doing(h)), [['Bash', 'git status --short']], 'one line: the newest call only');
    assert.match(doing(h).querySelector('.step.current').title, /Show changes/);
    // The count opens to the calls kept, oldest to newest, and closes again.
    doing(h).querySelector('button.doing-head').click();
    assert.equal(doing(h).querySelector('.doing-head').getAttribute('aria-expanded'), 'true');
    assert.deepEqual(steps(doing(h)), [['Read', 'src/a.ts'], ['Bash', 'git status --short']]);
    assert.deepEqual([...doing(h).querySelectorAll('.step svg')].map((svg: any) => svg.getAttribute('class')), ['icon icon-file-text step-icon', 'icon icon-terminal step-icon']);
    doing(h).querySelector('button.doing-head').click();
    assert.deepEqual(steps(doing(h)), [['Bash', 'git status --short']]);
    assert.equal(h.texts().at(-2), 'new answer', 'the conversation is unchanged above it');
    // A reply being written is newer still.
    h.app.onTaskEvent('alpha', { type: 'turn.delta', session_id: 's_1', text: 'thinking aloud' });
    h.frames.shift()!();
    assert.deepEqual([...h.list.children].slice(-2).map((row: any) => row.className), ['doing', 'agent draft']);
    h.state.task.session.state = 'settled';
    h.app.renderTask();
    assert.ok(!doing(h), 'a Session at rest is doing nothing');
  });

  it('shows what a Turn did before the page opened, from the history answer', async () => {
    const h = page();
    h.context.api = async () => ({ status: 200, body: {
      session: { ...h.state.task.session, state: 'working' }, entries: history(), truncated: false,
      activity: { turn_id: 't3', count: 41, steps: [{ at: 7, tool_name: 'Agent', tool_input: { description: 'Survey the hooks', subagent_type: 'Explore' } }] },
    } });
    await h.app.loadTask();
    assert.match(h.list.lastElementChild.textContent, /Working · 41 tool calls/);
    assert.match(h.list.lastElementChild.textContent, /Survey the hooks · Explore/);
    // An answer from a Node that keeps none leaves what the stream showed alone.
    h.context.api = async () => ({ status: 200, body: { session: { ...h.state.task.session, state: 'working' }, entries: history(), truncated: false } });
    await h.app.loadTask();
    assert.match(h.list.lastElementChild.textContent, /41 tool calls/);
  });

  it('never says Working while the intern waits on the Boss, and comes back when it works again', () => {
    const h = page();
    h.state.task.entries = history();
    h.state.task.session = { ...h.state.task.session, state: 'working' };
    for (let n = 1; n <= 3; n++) logic.reduceActivity(h.state.activity, 'alpha', call(n), n);
    const plan = { plan_id: 'p1', turn_id: 't3', requested_at: 4, preview: 'the plan', state: 'pending', capabilities: { execute: true, feedback: true } };
    const waits = [
      { state: 'parked', parked_on: ['a1'], plan_confirmation: plan },
      { state: 'parked', parked_on: ['a2'] },
      { state: 'working', waiting_on: ['clarification'] },
      { state: 'working', plan_confirmation: { ...plan, state: 'editing' } },
    ];
    for (const wait of waits) {
      h.state.task.session = { ...h.state.task.session, parked_on: [], waiting_on: [], plan_confirmation: null, ...wait };
      h.app.renderTask();
      assert.ok(!doing(h), JSON.stringify(wait));
    }
    h.state.task.session = { ...h.state.task.session, state: 'working', parked_on: [], waiting_on: [], plan_confirmation: null };
    h.app.renderTask();
    assert.match(doing(h).textContent, /Working · 3 tool calls/);
  });
});

describe('following the conversation', () => {
  it('opens at the newest end', () => {
    const { app, state, scroll, jump } = page();
    state.task.entries = history();
    app.renderTask();
    assert.equal(scroll.top, 100, 'four 100px lines in a 300px view end at 100');
    assert.equal(jump(), true);
  });

  it('follows what arrives while the Operator is at the end', () => {
    const { app, state, scroll } = page();
    state.task.entries = history();
    app.renderTask();
    scroll.top = 80;
    state.task.entries.push({ kind: 'output', at: 5, turn_id: 't3', text: 'latest' });
    app.renderTask();
    assert.equal(scroll.top, 200, 'within 48px of the end counts as at it');
  });

  it('stays where the Operator scrolled to, and offers the way back to the newest', () => {
    const { app, state, scroll, rowTop, jump, jumpToLatest } = page();
    state.task.entries = history();
    app.renderTask();
    scroll.top = 0;
    const before = rowTop('old prompt');
    state.task.entries.push({ kind: 'output', at: 5, turn_id: 't3', text: 'latest' });
    app.renderTask();
    assert.equal(scroll.top, 0);
    assert.equal(rowTop('old prompt'), before);
    assert.equal(jump(), false);
    jumpToLatest();
    assert.deepEqual(scroll.calls.at(-1), 'instant:200', 'reduced motion jumps without a scroll animation');
    state.task.entries.push({ kind: 'output', at: 6, turn_id: 't3', text: 'after the jump' });
    app.renderTask();
    assert.equal(scroll.top, 300, 'having jumped, it follows again');
    assert.equal(jump(), true);
  });

  it('keeps an older line still as the live draft grows and is replaced', () => {
    const { app, state, scroll, rowTop, heights } = page();
    state.task.entries = history();
    state.task.draft = 'short';
    heights.set('short', 80);
    heights.set('long', 380);
    app.renderTask();
    scroll.top = 50;
    const before = rowTop('new prompt');
    state.task.draft = 'long';
    app.renderTask();
    assert.equal(rowTop('new prompt'), before);
    state.task.draft = '';
    state.task.entries.push({ kind: 'output', at: 5, turn_id: 't3', text: 'final' });
    app.renderTask();
    assert.equal(rowTop('new prompt'), before);
  });

  it('shows the Operator\'s own message on sending, wherever the conversation was', () => {
    const { app, context, state, scroll, document } = page();
    state.task.entries = history();
    app.renderTask();
    scroll.top = 0;
    (document.getElementById('task-text') as any).value = 'look here';
    context.api = () => new Promise(() => {});
    void app.sendPrompt({ preventDefault() {} });
    assert.equal(scroll.top, 200);
  });

  it('opens another conversation at its end, and never moves a hidden view', () => {
    const { app, document, state, scroll } = page();
    state.task.entries = history();
    app.renderTask();
    scroll.top = 0;
    scroll.calls.length = 0;
    state.task = { ...state.task, session_id: 's_2', entries: [...history(), { kind: 'prompt', at: 5, text: 'another task' }] };
    app.renderTask();
    assert.deepEqual(scroll.calls, [200]);
    scroll.calls.length = 0;
    document.getElementById('task')!.hidden = true;
    state.task.entries.push({ kind: 'output', at: 6, text: 'latest' });
    app.renderTask();
    assert.deepEqual(scroll.calls, []);
  });

  it('restores the line being read only after a reopened tab has loaded its history', () => {
    const { app, state, scroll, rowTop } = page();
    const task = state.task;
    task.entries = history();
    task.historyLoaded = true;
    app.renderTask();
    state.readingTask = task;
    scroll.top = 45;
    const before = rowTop('old prompt');
    app.rememberTaskReading();
    const key = app.readingKey(task.node, task.session_id);
    state.task = { ...task, session_id: 's_2' };
    app.renderTask();

    state.task = { ...task, historyLoaded: false, entries: [], resumeAt: app.readTaskReading(key) };
    app.renderTask();
    assert.equal(scroll.top, 0, 'empty placeholder');
    state.task.historyLoaded = true;
    state.task.entries = [{ kind: 'output', at: 0, text: 'earlier' }, ...history(), { kind: 'output', at: 5, text: 'latest' }];
    app.renderTask();
    assert.equal(rowTop('old prompt'), before, 'preserves the same message even when its absolute position changed');

    state.readingTask = state.task;
    scroll.top = 300;
    app.rememberTaskReading();
    assert.equal(app.readTaskReading(key), null, 'a tab left at the end follows new replies on return');
  });

  it('ignores delayed history after switching conversations', async () => {
    const { app, context, state, texts } = page();
    state.task.entries = history();
    app.renderTask();
    let reply!: (result: any) => void;
    context.api = () => new Promise((resolve) => { reply = resolve; });
    const loading = app.loadTask();
    state.task = { ...state.task, session_id: 's_2', entries: [{ kind: 'prompt', at: 10, text: 'another task' }] };
    app.renderTask();
    reply({ status: 200, body: { session: {}, entries: history() } });
    await loading;
    assert.deepEqual(texts(), ['another task']);
  });
});

it('saves a skill with its draft and restores it on failure without changing an uncertain submission identity', async () => {
  const p = page();
  const input: any = p.document.getElementById('task-text');
  Object.defineProperty(p.document, 'activeElement', { get: () => input });
  input.focus = () => {};
  input.setSelectionRange = (start: number) => { input.selectionStart = start; };
  const skill = { id: 'review', name: 'review', description: '', invocation: '/review' };
  p.state.taskSkills = createSkillPicker(input, { api: async () => ({ status: 200, body: { skills: [skill] } }), t: english.t, changed: () => p.context.composerChanged() });
  p.state.taskSkills.setContext({ node: 'alpha', agent: 'claude', cwd: '/project' });
  p.type('/rev'); await new Promise((resolve) => setImmediate(resolve));
  p.document.querySelector('[role=option]')!.dispatchEvent(new p.Event('click'));
  p.type('/review changes');
  const saved = JSON.parse(p.stored.get('boss.hub.draft:u1:alpha/s_1')!);
  assert.equal(saved.skill.skill.id, 'review');
  const sent: any[] = [];
  let status = 0;
  p.context.api = async (...args: any[]) => { sent.push(args); return { status, body: {} }; };
  const submit = () => p.app.sendPrompt({ preventDefault() {} });
  await submit(); await submit();
  assert.equal(input.value, '/review changes');
  assert.equal(sent[0][2].skill.id, 'review'); assert.equal(sent[0][3], sent[1][3]);
  assert.deepEqual(p.state.taskSkills.selection(), { id: 'review' });
  status = 422; await submit(); await submit();
  assert.notEqual(sent[2][3], sent[3][3], 'a definite refusal can be retried after the skill is fixed');
});
