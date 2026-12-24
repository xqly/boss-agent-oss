import type { FileAccess, FileInfo, NotificationFilter } from '@boss/protocol';
import assert from 'node:assert/strict';
import { after, describe, it } from 'node:test';
import {
  createLinkPair,
  createMemoryStore,
  event,
  silentLogger,
  type ApprovalRequestedEvent,
  type ControlCommand,
  type KeyValueStore,
} from '@boss/protocol';
import { createTranslator, loadCatalog, type BossTranslator, type MessageKey } from '@boss/i18n';
import { TelegramError, type BotApi } from './api.js';
import type { TelegramConfig } from './config.js';
import { TelegramConnector } from './connector.js';
import { renderedLength } from './render.js';
import type {
  AnswerCallbackQueryParams,
  EditMessageTextParams,
  SendMessageDraftParams,
  SendMessageParams,
  TelegramUpdate,
} from './types.js';

const OPERATOR = 111;
const INTRUDER = 222;
const CHAT = 999;

/**
 * A Bot API that records instead of calling out.
 *
 * `timeline` is the point of it: several of the properties being tested are about
 * *order* — answering a callback query before doing any work, a card's edit never
 * overtaking the card — and order is invisible to per-method assertions.
 */
class FakeApi {
  media: Array<{ file: FileInfo; data: Uint8Array }> = [];
  async sendMedia(_id: string | number, file: FileInfo, data: Uint8Array): Promise<'file'> { this.media.push({ file, data }); return 'file'; }

  timeline: string[] = [];
  sent: SendMessageParams[] = [];
  edits: EditMessageTextParams[] = [];
  answers: AnswerCallbackQueryParams[] = [];
  documents: Array<{ filename: string; content: string }> = [];
  actions: string[] = [];
  private pending: TelegramUpdate[][] = [];
  private nextMessageId = 500;

  deliver(...updates: TelegramUpdate[]): void {
    this.pending.push(updates);
  }

  async getMe(): Promise<{ id: number; is_bot: boolean; first_name: string; username: string }> {
    return { id: 1, is_bot: true, first_name: 'boss', username: 'boss_test_bot' };
  }

  async getUpdates(): Promise<TelegramUpdate[]> {
    const batch = this.pending.shift();
    if (batch) return batch;
    await new Promise((resolve) => setTimeout(resolve, 5));
    return [];
  }

  /** Set to refuse some messages the way Telegram refuses HTML it cannot parse. */
  refuse: ((text: string) => boolean) | null = null;

  async sendMessage(params: SendMessageParams): Promise<{ message_id: number; chat: { id: number } }> {
    if (this.refuse?.(params.text)) throw new TelegramError('sendMessage', 400, "Bad Request: can't parse entities", null);
    this.timeline.push('send');
    this.sent.push(params);
    return { message_id: this.nextMessageId++, chat: { id: params.chat_id } };
  }

  async editMessageText(params: EditMessageTextParams): Promise<boolean> {
    this.timeline.push('edit');
    this.edits.push(params);
    return true;
  }

  async answerCallbackQuery(params: AnswerCallbackQueryParams): Promise<boolean> {
    this.timeline.push('answer');
    this.answers.push(params);
    return true;
  }

  drafts: SendMessageDraftParams[] = [];
  /** Set to make sendMessageDraft fail the way a group chat or an old server does. */
  refuseDrafts = false;

  async sendMessageDraft(params: SendMessageDraftParams): Promise<boolean> {
    if (this.refuseDrafts) throw new TelegramError('sendMessageDraft', 400, 'Bad Request: chat not found', null);
    this.timeline.push('draft');
    this.drafts.push(params);
    return true;
  }

  async sendChatAction(_chatId: number, action: string): Promise<boolean> {
    this.actions.push(action);
    return true;
  }

  async sendDocument(params: { filename: string; content: string }): Promise<{ message_id: number; chat: { id: number } }> {
    this.timeline.push('document');
    this.documents.push({ filename: params.filename, content: params.content });
    return { message_id: this.nextMessageId++, chat: { id: CHAT } };
  }

  async deleteWebhook(): Promise<boolean> {
    return true;
  }
}

function config(overrides: Partial<TelegramConfig> = {}): TelegramConfig {
  return {
    token: '123456:fake',
    tokenPath: null,
    operatorId: OPERATOR,
    chatId: CHAT,
    apiBaseUrl: null,
    pollTimeoutSeconds: 1,
    bootstrapWindowMs: 60_000,
    buttonStyles: false,
    documentThresholdChars: 8_000,
    // The real minimum is 1 s per chat; tests must not wait it out.
    minSendIntervalMs: 1,
    nodeName: 'test-node',
    defaultProject: null,
    // Off here so the typing-indicator tests keep testing typing; the draft tests
    // turn it back on.
    streamDrafts: false,
    ...overrides,
  };
}

interface Harness {
  api: FakeApi;
  connector: TelegramConnector;
  commands: ControlCommand[];
  emit: (event: Parameters<typeof import('@boss/protocol').event>[0]) => void;
  store: KeyValueStore;
  stop(): Promise<void>;
}

/**
 * Every harness is stopped at the end of the file, not just at the end of a
 * passing test: a failing assertion would otherwise leave a poll loop running and
 * the test process would never exit.
 */
const running: TelegramConnector[] = [];
after(async () => {
  for (const connector of running) await connector.stop().catch(() => {});
});

async function harness(overrides: Partial<TelegramConfig> = {}, store = createMemoryStore(), i18n?: BossTranslator, files?: FileAccess, notifications?: NotificationFilter): Promise<Harness> {
  const api = new FakeApi();
  const { daemon, upstream } = createLinkPair();
  const commands: ControlCommand[] = [];
  daemon.onMessage((message) => commands.push(message));
  const connector = new TelegramConnector({
    link: upstream,
    store,
    logger: silentLogger,
    config: config(overrides),
    api: api as unknown as BotApi,
    ...(i18n ? { i18n } : {}),
    files,
    notifications,
  });
  running.push(connector);
  await connector.start();
  return {
    api,
    connector,
    commands,
    store,
    emit: (value) => daemon.send(event(value)),
    stop: () => connector.stop(),
  };
}

function message(text: string, from = OPERATOR, chat = CHAT): TelegramUpdate {
  return {
    update_id: Math.floor(Math.random() * 1_000_000),
    message: { message_id: 1, from: { id: from, is_bot: false, first_name: 'O' }, chat: { id: chat, type: 'private' }, date: 0, text },
  };
}

function press(data: string, from = OPERATOR): TelegramUpdate {
  return {
    update_id: Math.floor(Math.random() * 1_000_000),
    callback_query: {
      id: 'cbq-1',
      from: { id: from, is_bot: false, first_name: 'O' },
      data,
      message: { message_id: 500, chat: { id: CHAT, type: 'private' }, date: 0 },
    },
  };
}

function waitFor(predicate: () => boolean, what: string, timeoutMs = 3_000): Promise<void> {
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + timeoutMs;
    const tick = () => {
      if (predicate()) return resolve();
      if (Date.now() > deadline) return reject(new Error(`timed out waiting for ${what}`));
      setTimeout(tick, 5);
    };
    tick();
  });
}

const APPROVAL: Omit<ApprovalRequestedEvent, 'ts'> = {
  type: 'approval.requested',
  session_id: 's_app000000',
  approval_id: 'ab12cd34',
  project: 'app',
  origin: 'daemon',
  kind: 'approval',
  tool_name: 'Bash',
  tool_input: { command: 'rm -rf build' },
  suggestions: [{ type: 'addRules', destination: 'session' }],
  questions: null,
  // The ten minutes Claude Code has been measured to allow (ADR-0004).
  expires_at: Date.now() + 600_000,
  terminal_prompt: false,
};

describe('Hub delivery', () => {
  it('labels drafts and prose, and restores a short, routable pending control once', async () => {
    const h = await harness({ streamDrafts: true });
    h.emit({ type: 'turn.started', source: 'alpha', session_id: 's_task~alpha', turn_id: 't_one~alpha' });
    h.emit({ type: 'turn.delta', source: 'alpha', session_id: 's_task~alpha', turn_id: 't_one~alpha', text: 'Relayed draft' });
    await waitFor(() => h.api.drafts.some((draft) => draft.text?.includes('Relayed draft') && draft.text.includes('alpha')), 'the attributed draft');
    h.emit({ type: 'turn.output', source: 'alpha', session_id: 's_task~alpha', turn_id: 't_one~alpha', text: 'Relayed prose' });
    h.emit({ type: 'turn.activity', source: 'alpha', session_id: 's_task~alpha', turn_id: 't_one~alpha', tool_name: 'Bash' });
    await waitFor(() => h.api.sent.some((sent) => sent.text.includes('Relayed prose') && sent.text.includes('alpha')), 'the attributed prose');
    const id = `ab12cd34~${'n'.repeat(32)}`;
    const snapshot = {
      type: 'inventory.result' as const, request_id: 'snapshot', sessions: [],
      approvals: [{ ...APPROVAL, approval_id: id, requested_at: Date.now(), reminders_sent: 0 }],
    };
    h.emit(snapshot);
    await waitFor(() => h.api.sent.some((sent) => sent.reply_markup?.inline_keyboard.flat().some((button) => button.callback_data === `a:${id}:o`)), 'the restored control');
    const card = h.api.sent.find((sent) => sent.reply_markup?.inline_keyboard.flat().some((button) => button.callback_data === `a:${id}:o`))!;
    for (const button of card.reply_markup!.inline_keyboard.flat()) assert.ok(Buffer.byteLength(button.callback_data ?? '') <= 64);
    h.emit(snapshot);
    h.emit({ type: 'notice', level: 'info', session_id: null, request_id: null, text: 'snapshot handled' });
    await waitFor(() => h.api.sent.some((sent) => sent.text.includes('snapshot handled')), 'the repeated snapshot');
    assert.equal(h.api.sent.filter((sent) => sent.reply_markup?.inline_keyboard.flat().some((button) => button.callback_data === `a:${id}:o`)).length, 1);
    h.emit({ ...snapshot, approvals: [] });
    await waitFor(() => h.api.edits.length > 0, 'the retired control');
    h.api.deliver(press(`a:${id}:o`));
    await waitFor(() => h.api.sent.some((sent) => sent.text.includes('no longer pending')), 'the old tap refusal');
    assert.equal(h.commands.some((c) => c.type === 'approval.decide'), false);
    await h.stop();
  });
});

describe('late Session names on completion messages', () => {

  const created = { type: 'session.created', session_id: 's_app000000', project: 'app', origin: 'terminal', cwd: '/srv/app', agent_session_id: 'native', observed: true } as const;

  it('edits only the header when a name arrives while the result is being sent', async () => {
    const h = await harness();
    h.emit(created);
    h.emit({ type: 'session.settled', session_id: created.session_id, summary: '**Body** app · Unnamed-app000\n\n```bash\necho unchanged\n```' });
    h.emit({ type: 'session.titled', session_id: created.session_id, project: 'app', title: 'Fix <login> & tests' });
    await waitFor(() => h.api.edits.length === 1, 'the delayed rename');
    const original = h.api.sent.at(-1)!.text;
    const edited = h.api.edits[0]!;
    assert.match(original.split('\n')[0]!, /Unnamed-app000/);
    assert.match(edited.text.split('\n')[0]!, /Fix &lt;login&gt; &amp; tests/);
    // The edit replaces the whole text, and keeps the message's one label.
    assert.match(edited.text, /^\[Done\] ✅/);
    assert.equal(edited.text.slice(edited.text.indexOf('\n')), original.slice(original.indexOf('\n')));
    assert.equal(edited.message_id, 501);
    assert.equal(h.api.sent.length, 2);
    h.emit({ type: 'session.titled', session_id: created.session_id, project: 'app', title: 'Fix <login> & tests' });
    await h.stop();
    assert.equal(h.api.edits.length, 1);
  });

  it('updates the latest completion across restart, keeping duration, cost and result', async () => {
    const h = await harness();
    h.emit({ ...created, origin: 'daemon', observed: false });
    for (const turn_id of ['t_1', 't_2']) h.emit({ type: 'turn.completed', session_id: created.session_id, turn_id, is_error: false, interrupted: false, result: turn_id, duration_ms: 1_500, cost_usd: 0.02 });
    await h.stop();
    const next = await harness({}, h.store);
    next.emit({ type: 'session.titled', session_id: created.session_id, project: 'app', title: 'After restart' });
    await waitFor(() => next.api.edits.length === 1, 'the restored edit');
    const edited = next.api.edits[0]!;
    assert.equal(edited.message_id, 502);
    assert.match(edited.text, /After restart.*1\.5s.*0\.02/);
    assert.match(edited.text, /t_2/);
    assert.doesNotMatch(edited.text, /t_1/);
    await next.stop();
  });

  it('leaves a refused edit alone, and does not affect a different session', async () => {
    const h = await harness();
    for (const session_id of [created.session_id, 's_other0000']) {
      h.emit({ ...created, session_id });
      h.emit({ type: 'session.settled', session_id, summary: `Body ${session_id}` });
    }
    await waitFor(() => h.api.sent.length === 3, 'both completions');
    const edit = h.api.editMessageText.bind(h.api);
    h.api.editMessageText = async () => { throw new Error('refused'); };
    h.emit({ type: 'session.titled', session_id: created.session_id, project: 'app', title: 'First title' });
    await h.stop();
    assert.equal(h.api.sent.length, 3);
    const next = await harness({}, h.store);
    next.api.editMessageText = edit;
    next.emit({ type: 'session.titled', session_id: 's_other0000', project: 'app', title: 'Second title' });
    await next.stop();
    assert.equal(h.api.edits[0]!.message_id, 502);
    assert.match(h.api.edits[0]!.text, /Body s_other0000/);
  });
});

describe('operator allowlist', () => {
  it('ignores a stranger entirely, without replying', async () => {
    // A bot that answers strangers is a bot that confirms it exists. Identity is
    // pinned on the numeric id (ARCHITECTURE §5).
    const h = await harness();
    const before = h.api.sent.length;
    h.api.deliver(message('/status', INTRUDER));
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(h.api.sent.length, before);
    assert.equal(h.commands.length, 0);
    await h.stop();
  });

  it('checks the presser of a button, not the chat it was pressed in', async () => {
    const h = await harness();
    h.emit(APPROVAL);
    await waitFor(() => h.api.sent.length >= 2, 'the approval card');

    h.api.deliver(press('a:ab12cd34:o', INTRUDER));
    await waitFor(() => h.api.answers.length >= 1, 'the callback answer');
    assert.match(h.api.answers[0]!.text ?? '', /Not your bot/);
    assert.equal(h.commands.filter((command) => command.type === 'approval.decide').length, 0);
    await h.stop();
  });

  it('claims an Operator on first /start when none is configured', async () => {
    const store = createMemoryStore();
    const h = await harness({ operatorId: null, chatId: null }, store);
    h.api.deliver(message('/start', 777, 888));
    await waitFor(() => h.api.sent.length >= 1, 'the welcome message');
    assert.equal(store.get('operator_id'), '777');
    assert.equal(store.get('chat_id'), '888');
    assert.match(h.api.sent[0]!.text, /777/);
    // …and tells the Operator to pin it, because first-come is weaker than pinned.
    assert.match(h.api.sent[0]!.text, /operatorId/);
    await h.stop();
  });

  it('refuses to be claimed once the bootstrap window has closed', async () => {
    const store = createMemoryStore();
    const h = await harness({ operatorId: null, chatId: null, bootstrapWindowMs: 0 }, store);
    h.api.deliver(message('/start', 777, 888));
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(store.get('operator_id'), undefined);
    await h.stop();
  });
});

describe('commands', () => {
  it('starts a task in the default Project when the Operator just types', async () => {
    const h = await harness({ defaultProject: 'app' });
    h.api.deliver(message('add a test for the parser'));
    await waitFor(() => h.commands.some((command) => command.type === 'session.create'), 'session.create');
    const create = h.commands.find((command) => command.type === 'session.create');
    assert.ok(create && create.type === 'session.create');
    assert.equal(create.project, 'app');
    assert.equal(create.prompt, 'add a test for the parser');
    // No round-trip: a default is a decision already made, and asking the Daemon
    // first would put an 8-second timeout between typing and starting.
    assert.equal(h.commands.some((command) => command.type === 'projects.query'), false);
    await h.stop();
  });

  it('never sends a Turn to a running task, because there is nothing to send one to', async () => {
    const h = await harness({ defaultProject: 'app' });
    h.emit({
      type: 'session.created',
      session_id: 's_app000000',
      project: 'app',
      origin: 'daemon',
      cwd: '/srv/app',
      agent_session_id: null,
      observed: false,
    });
    h.emit({ type: 'turn.started', session_id: 's_app000000', turn_id: 't1' });
    await waitFor(() => h.api.actions.includes('typing'), 'the running task');

    h.api.deliver(message('and another thing'));
    await waitFor(() => h.commands.some((command) => command.type === 'session.create'), 'a second task');
    assert.equal(h.commands.some((command) => command.type === 'prompt.submit'), false);
    await h.stop();
  });

  it('allocates the Session id itself on /new, so the first message carries one', async () => {
    const h = await harness();
    h.api.deliver(message('/new app fix the build'));
    await waitFor(() => h.commands.some((command) => command.type === 'session.create'), 'session.create');
    const create = h.commands.find((command) => command.type === 'session.create');
    assert.ok(create && create.type === 'session.create');
    assert.match(create.session_id, /^s_/);
    assert.equal(create.project, 'app');
    assert.equal(create.prompt, 'fix the build');
    await h.stop();
  });

  it('answers /status from the Daemon\'s inventory', async () => {
    const h = await harness();
    h.api.deliver(message('/status'));
    await waitFor(() => h.commands.some((command) => command.type === 'inventory.query'), 'inventory.query');
    const query = h.commands.find((command) => command.type === 'inventory.query');
    assert.ok(query && query.type === 'inventory.query');

    h.emit({
      type: 'inventory.result',
      request_id: query.request_id,
      sessions: [
        {
          session_id: 's_app000000',
          project: 'app',
          origin: 'daemon',
          cwd: '/srv/app',
          state: 'parked',
          residency: 'warm',
          agent_session_id: 'a1',
          created_at: Date.now(),
          last_activity_at: Date.now(),
          parked_on: ['ab12cd34'],
        },
      ],
      approvals: [
        {
          approval_id: 'ab12cd34',
          session_id: 's_app000000',
          project: 'app',
          kind: 'approval',
          tool_name: 'Bash',
          tool_input: { command: 'ls' },
          suggestions: [],
          questions: null,
          requested_at: Date.now() - 3_600_000,
          expires_at: null,
          reminders_sent: 1,
        },
      ],
    });
    await waitFor(() => h.api.sent.some((sent) => sent.text.includes('awaiting your call')), 'the status message');
    const status = h.api.sent.find((sent) => sent.text.includes('awaiting your call'))!;
    assert.match(status.text, /app · Unnamed-app000/);
    assert.match(status.text, /ab12cd34/);
    assert.match(status.text, /1 Approval\(s\) pending/);
    await h.stop();
  });

  it('asks which Project when there is no default, and starts there on a tap', async () => {
    const h = await harness();
    h.api.deliver(message('fix the flaky retry test'));
    await waitFor(() => h.commands.some((command) => command.type === 'projects.query'), 'projects.query');
    const query = h.commands.find((command) => command.type === 'projects.query')!;
    h.emit({
      type: 'projects.result',
      request_id: (query as Extract<ControlCommand, { type: 'projects.query' }>).request_id,
      projects: [
        { name: 'app', cwd: '/srv/app', description: null },
        { name: 'api', cwd: '/srv/api', description: null },
      ],
    });
    await waitFor(() => h.api.sent.some((sent) => sent.text.includes('Which Project')), 'the picker');
    const picker = h.api.sent.find((sent) => sent.text.includes('Which Project'))!;
    const buttons = picker.reply_markup!.inline_keyboard.flat();
    assert.deepEqual(
      buttons.map((button) => button.text),
      ['app', 'api'],
      'a Daemon that names no agents and no Modes gets neither kind of button',
    );
    assert.equal(h.commands.some((command) => command.type === 'session.create'), false, 'nothing starts until asked');

    // The prompt itself cannot ride in callback_data — 64 bytes — so the button
    // carries a key into the pending table. Tapping it must recover the words.
    h.api.deliver(press(buttons[1]!.callback_data!));
    await waitFor(() => h.commands.some((command) => command.type === 'session.create'), 'session.create');
    const create = h.commands.find((command) => command.type === 'session.create');
    assert.ok(create && create.type === 'session.create');
    assert.equal(create.project, 'api');
    assert.equal(create.prompt, 'fix the flaky retry test');
    await h.stop();
  });

  it('lets the picker choose the agent and one of its own Modes before the Project', async () => {
    const h = await harness();
    h.api.deliver(message('--plan fix the flaky retry test'));
    await waitFor(() => h.commands.some((command) => command.type === 'projects.query'), 'projects.query');
    const query = h.commands.find((command) => command.type === 'projects.query')!;
    h.emit({
      type: 'projects.result',
      request_id: (query as Extract<ControlCommand, { type: 'projects.query' }>).request_id,
      projects: [
        { name: 'app', cwd: '/srv/app', description: null, agent: 'claude' },
        { name: 'api', cwd: '/srv/api', description: null, agent: 'claude' },
      ],
      agents: ['claude', 'codex'],
      modes: { claude: ['acceptEdits', 'plan', 'auto', 'dontAsk', 'bypassPermissions'], codex: ['read-only', 'auto', 'full-access'] },
      mode_defaults: { claude: 'auto' },
    });
    await waitFor(() => h.api.sent.some((sent) => sent.text.includes('Which Project')), 'the picker');
    const picker = h.api.sent.find((sent) => sent.text.includes('Which Project'))!;
    assert.match(picker.text, /Intern: the Project's default · Plan/, 'the flag is already chosen');
    const buttons = picker.reply_markup!.inline_keyboard.flat();
    assert.deepEqual(
      buttons.map((button) => button.text),
      ['app', 'api', 'Claude', 'Codex', 'Edit automatically', '✓ Plan', 'Auto', "Don't ask", 'Bypass permissions'],
      "both Projects run on Claude, so these are Claude's own Modes",
    );
    // Each button names its Mode, not its place in a list that changes with the agent.
    assert.equal(buttons.find((button) => button.text === 'Bypass permissions')!.callback_data!.split(':')[2], 'bypassPermissions');

    // Codex has no Plan: choosing it goes back to Codex's own default, and offers Codex's Modes.
    h.api.deliver(press(buttons.find((button) => button.text === 'Codex')!.callback_data!));
    await waitFor(() => h.api.edits.some((edit) => edit.text.includes('Intern: Codex · Agent default')), 'the picker marks Codex');
    let edited = h.api.edits.at(-1)!.reply_markup!.inline_keyboard.flat();
    assert.deepEqual(
      edited.map((button) => button.text),
      ['app', 'api', 'Claude', '✓ Codex', '✓ Agent default', 'Read Only', 'Default', 'Full Access'],
    );
    assert.equal(h.commands.some((command) => command.type === 'session.create'), false, 'choosing is not starting');

    // A button left over from Claude's list picks nothing on Codex.
    const edits = h.api.edits.length;
    h.api.deliver(press(buttons.find((button) => button.text === 'Bypass permissions')!.callback_data!));
    h.api.deliver(press(edited.find((button) => button.text === 'Read Only')!.callback_data!));
    await waitFor(() => h.api.edits.length > edits, 'the picker marks Read Only');
    assert.match(h.api.edits.at(-1)!.text, /Intern: Codex · Read Only/);
    edited = h.api.edits.at(-1)!.reply_markup!.inline_keyboard.flat();
    assert.ok(edited.some((button) => button.text === '✓ Read Only'));

    h.api.deliver(press(buttons[0]!.callback_data!));
    await waitFor(() => h.commands.some((command) => command.type === 'session.create'), 'session.create');
    const create = h.commands.find((command) => command.type === 'session.create');
    assert.ok(create && create.type === 'session.create');
    assert.deepEqual([create.project, create.agent, create.mode, create.prompt], ['app', 'codex', 'read-only', 'fix the flaky retry test']);
    await h.stop();
  });

  it('reads flags in /new, passing a Mode on as written for the Node to read', async () => {
    const h = await harness();
    h.api.deliver(message('/new api --codex --mode full-access tidy the imports'));
    await waitFor(() => h.commands.some((command) => command.type === 'session.create'), 'session.create');
    const create = h.commands.find((command) => command.type === 'session.create');
    assert.ok(create && create.type === 'session.create');
    assert.deepEqual([create.project, create.agent, create.mode, create.prompt], ['api', 'codex', 'full-access', 'tidy the imports']);

    // Which Modes there are is the agent's to say, so the Node refuses one it lacks.
    h.api.deliver(message('/new api --accept-edits tidy the imports'));
    await waitFor(() => h.commands.filter((command) => command.type === 'session.create').length === 2, 'the second session.create');
    const second = h.commands.filter((command) => command.type === 'session.create').at(-1);
    assert.ok(second && second.type === 'session.create');
    assert.equal(second.mode, 'accept-edits');

    h.api.deliver(message('/new api --mode'));
    await waitFor(() => h.api.sent.some((sent) => sent.text.includes('--mode needs a value')), 'the refusal');
    assert.equal(h.commands.filter((command) => command.type === 'session.create').length, 2);
    await h.stop();
  });

  it('says so rather than starting something when a pending prompt has gone', async () => {
    const h = await harness();
    h.api.deliver(press('n:deadbeef:0'));
    await waitFor(() => h.api.sent.some((sent) => sent.text.includes('expired')), 'the notice');
    assert.equal(h.commands.some((command) => command.type === 'session.create'), false);
    await h.stop();
  });
});

describe('language', () => {
  // A made-up translation, so the test says nothing about any real one's wording.
  const i18n = createTranslator<MessageKey>(
    'xx',
    {
      bot: { approvalNeeded: 'Needed <approval>', button: { allowOnce: 'Once!' } },
      notice: { queued: 'Behind {count} & waiting' },
    },
    loadCatalog('en'),
  );

  it('translates a notice that carries a key, and shows the text of one that does not', async () => {
    const h = await harness({}, createMemoryStore(), i18n);
    h.emit({ type: 'notice', session_id: null, level: 'info', text: 'Queued behind 2.', request_id: null, key: 'notice.queued', params: { count: 2 } });
    h.emit({ type: 'notice', session_id: null, level: 'warn', text: 'From an <older> Daemon', request_id: null });
    await waitFor(() => h.api.sent.some((sent) => sent.text.includes('older')), 'both notices');
    assert.ok(h.api.sent.some((sent) => sent.text === '[Notice] ℹ️ Behind 2 &amp; waiting'));
    assert.ok(h.api.sent.some((sent) => sent.text === '[Warning] ⚠️ From an &lt;older&gt; Daemon'));
    await h.stop();
  });
});

describe('the approval card', () => {
  it('offers three decisions plus Expand, and a text fallback', async () => {
    const h = await harness();
    h.emit(APPROVAL);
    await waitFor(() => h.api.sent.some((sent) => sent.text.includes('Approval needed')), 'the card');
    const card = h.api.sent.find((sent) => sent.text.includes('Approval needed'))!;

    assert.match(card.text, /rm -rf build/);
    // The fallback is mandatory, not a nicety: a press while the Daemon restarts is
    // lost forever and silently (ADR-0004).
    assert.match(card.text, /\/approve ab12cd34/);
    assert.match(card.text, /\/deny ab12cd34/);

    const rows = card.reply_markup!.inline_keyboard;
    const datas = rows.flat().map((button) => button.callback_data);
    // Three, not two: binary approval trains people to spam Allow.
    assert.deepEqual(datas, ['a:ab12cd34:o', 'a:ab12cd34:d', 'a:ab12cd34:s', 'x:ab12cd34']);
    for (const data of datas) assert.ok(Buffer.byteLength(data ?? '') <= 64);
    // Button styles need Bot API 10.3, so they stay off unless asked for.
    assert.equal(rows.flat().every((button) => button.style === undefined), true);
    await h.stop();
  });

  it('names the task by its agent\'s Title once it has one', async () => {
    const h = await harness();
    h.emit({ ...APPROVAL, approval_id: 'aa000001' });
    await waitFor(() => h.api.sent.some((sent) => sent.text.includes('aa000001')), 'the untitled card');
    assert.match(h.api.sent.find((sent) => sent.text.includes('aa000001'))!.text, /app · Unnamed-app000/);
    h.emit({ type: 'session.titled', session_id: 's_app000000', project: 'app', title: 'Fix the <login> bug' });
    h.emit({ ...APPROVAL, approval_id: 'aa000002' });
    await waitFor(() => h.api.sent.some((sent) => sent.text.includes('aa000002')), 'the titled card');
    const card = h.api.sent.find((sent) => sent.text.includes('aa000002'))!.text;
    assert.match(card, /app · Fix the &lt;login&gt; bug/);
    assert.doesNotMatch(card, /app · Unnamed-app000/);
    await h.stop();
  });

  it('offers Allow for session only where the agent offered it', async () => {
    const h = await harness();
    h.emit({ ...APPROVAL, suggestions: [], session_scope: false });
    await waitFor(() => h.api.sent.some((sent) => sent.text.includes('Approval needed')), 'the card');
    const card = h.api.sent.find((sent) => sent.text.includes('Approval needed'))!;
    const datas = card.reply_markup!.inline_keyboard.flat().map((button) => button.callback_data);
    assert.deepEqual(datas, ['a:ab12cd34:o', 'a:ab12cd34:d', 'x:ab12cd34']);
    await h.stop();
  });

  it('answers the callback query before doing any work', async () => {
    // The window is enforced server-side at roughly ten seconds. Losing it leaves
    // the Operator looking at a spinner (ARCHITECTURE §4.4).
    const h = await harness();
    h.emit(APPROVAL);
    await waitFor(() => h.api.sent.some((sent) => sent.text.includes('Approval needed')), 'the card');
    h.api.timeline.length = 0;

    h.api.deliver(press('a:ab12cd34:s'));
    await waitFor(() => h.commands.some((command) => command.type === 'approval.decide'), 'the decision');

    assert.equal(h.api.timeline[0], 'answer', `expected answer first, got ${h.api.timeline.join(',')}`);
    const decision = h.commands.find((command) => command.type === 'approval.decide');
    assert.ok(decision && decision.type === 'approval.decide');
    assert.equal(decision.decision, 'allow_session');
    assert.equal(decision.decided_by, `telegram:${OPERATOR}`);
    await h.stop();
  });

  it('records the outcome on the card and strips the buttons', async () => {
    const h = await harness();
    h.emit(APPROVAL);
    await waitFor(() => h.api.sent.some((sent) => sent.text.includes('Approval needed')), 'the card');

    h.emit({
      type: 'approval.decided',
      session_id: APPROVAL.session_id,
      approval_id: APPROVAL.approval_id,
      outcome: 'deny',
      decided_by: 'telegram:111',
      reason: null,
    });
    await waitFor(() => h.api.edits.length >= 1, 'the card edit');
    const edit = h.api.edits[0]!;
    assert.match(edit.text, /Rejected/);
    assert.match(edit.text, /rm -rf build/, 'the original card must still be readable');
    assert.equal(edit.reply_markup, undefined, 'omitting reply_markup is what strips the buttons');
    await h.stop();
  });

  it('interrupts when the agent’s own deadline passes, because an edit does not notify', async () => {
    // Every other outcome is reported by editing the card, and an edit raises no
    // notification. That is right when the Operator decided and wrong here: nobody
    // did, and the tool was refused without a refusal (ADR-0004).
    const h = await harness();
    h.emit(APPROVAL);
    await waitFor(() => h.api.sent.some((sent) => sent.text.includes('Approval needed')), 'the card');
    const before = h.api.sent.length;

    h.emit({
      type: 'approval.decided',
      session_id: APPROVAL.session_id,
      approval_id: APPROVAL.approval_id,
      outcome: 'abandoned',
      decided_by: null,
      reason: 'agent_park_cap',
    });

    await waitFor(() => h.api.sent.length > before, 'the notification');
    const announcement = h.api.sent.at(-1)!;
    assert.match(announcement.text, /ten minutes/);
    assert.match(announcement.text, /Nothing was approved/);
    assert.match(announcement.text, /Ask again/, 'a daemon-origin Turn was refused the tool, so it needs re-asking');
    assert.match(announcement.text, /ab12cd34/, 'the id, so /approve is not the only way to identify it');
    // Threaded onto the card, so it reads as being about that request.
    assert.equal(typeof announcement.reply_to_message_id, 'number');
    // …and the card itself still says why it can no longer be answered.
    assert.match(h.api.edits[0]!.text, /ten minutes/);
    await h.stop();
  });

  it('uses an explicitly available native prompt for timeout guidance regardless of creation entry point', async () => {
    // The cap applies to Terminal-origin Sessions too, but the cancelled hook hands the
    // question back to the on-screen prompt, which survives it (ADR-0004). Telling this
    // Operator to "ask again" would be telling them to do the wrong thing.
    const h = await harness();
    h.emit({ ...APPROVAL, origin: 'daemon', terminal_prompt: true });
    await waitFor(() => h.api.sent.some((sent) => sent.text.includes('Approval needed')), 'the card');
    const before = h.api.sent.length;

    h.emit({
      type: 'approval.decided',
      session_id: APPROVAL.session_id,
      approval_id: APPROVAL.approval_id,
      outcome: 'abandoned',
      decided_by: null,
      reason: 'agent_park_cap',
    });

    await waitFor(() => h.api.sent.length > before, 'the notification');
    const announcement = h.api.sent.at(-1)!;
    assert.match(announcement.text, /still up in the terminal/);
    assert.doesNotMatch(announcement.text, /Ask again/);
    await h.stop();
  });

  it('honours the text fallback, and then declines a late button press', async () => {
    const h = await harness();
    h.emit(APPROVAL);
    await waitFor(() => h.api.sent.some((sent) => sent.text.includes('Approval needed')), 'the card');

    h.api.deliver(message('/deny ab12cd34 not on production'));
    await waitFor(() => h.commands.some((command) => command.type === 'approval.decide'), 'the decision');
    const decision = h.commands.find((command) => command.type === 'approval.decide');
    assert.ok(decision && decision.type === 'approval.decide');
    assert.equal(decision.decision, 'deny');
    assert.equal(decision.message, 'not on production');

    h.emit({
      type: 'approval.decided',
      session_id: APPROVAL.session_id,
      approval_id: APPROVAL.approval_id,
      outcome: 'deny',
      decided_by: 'telegram:111',
      reason: null,
    });
    await waitFor(() => h.api.edits.length >= 1, 'the card edit');

    h.api.deliver(press('a:ab12cd34:o'));
    await waitFor(() => h.api.sent.some((sent) => sent.text.includes('no longer pending')), 'the stale notice');
    assert.equal(h.commands.filter((command) => command.type === 'approval.decide').length, 1);
    await h.stop();
  });

  it('sends the untouched payload on Expand', async () => {
    const h = await harness();
    h.emit(APPROVAL);
    await waitFor(() => h.api.sent.some((sent) => sent.text.includes('Approval needed')), 'the card');
    h.api.deliver(press('x:ab12cd34'));
    await waitFor(() => h.api.documents.length >= 1, 'the document');
    assert.deepEqual(JSON.parse(h.api.documents[0]!.content), { command: 'rm -rf build' });
    assert.match(h.api.documents[0]!.filename, /approval-ab12cd34/);
    await h.stop();
  });

  it('re-notifies with the id so a reminder is actionable on its own', async () => {
    const h = await harness();
    h.emit(APPROVAL);
    await waitFor(() => h.api.sent.some((sent) => sent.text.includes('Approval needed')), 'the card');
    h.emit({
      type: 'approval.reminder',
      session_id: APPROVAL.session_id,
      approval_id: APPROVAL.approval_id,
      age_ms: 3_600_000,
      sequence: 1,
      expires_at: null,
    });
    await waitFor(() => h.api.sent.some((sent) => sent.text.includes('Still waiting')), 'the reminder');
    const reminder = h.api.sent.find((sent) => sent.text.includes('Still waiting'))!;
    assert.match(reminder.text, /\/approve ab12cd34/);
    // Threaded onto the card it is about, so the Operator can see what it means.
    assert.equal(typeof reminder.reply_to_message_id, 'number');
    await h.stop();
  });

  it('retires cards left over from a previous run', async () => {
    // Their hooks abstained when the previous Daemon died, so the buttons are dead.
    const store = createMemoryStore({
      approval_cards: JSON.stringify({ old1: { chatId: CHAT, messageId: 42, html: 'an old card' } }),
    });
    const h = await harness({}, store);
    await waitFor(() => h.api.edits.length >= 1, 'the stale card edit');
    assert.match(h.api.edits[0]!.text, /no longer current/);
    assert.match(h.api.edits[0]!.text, /\/pending/);
    assert.equal(h.api.edits[0]!.message_id, 42);
    assert.equal(store.get('approval_cards'), '{}');
    await h.stop();
  });
});

const CLARIFICATION: Omit<ApprovalRequestedEvent, 'ts'> = {
  type: 'approval.requested',
  session_id: 's_term000000',
  approval_id: 'q1q1q1q1',
  project: 'app',
  origin: 'terminal',
  kind: 'clarification',
  tool_name: 'AskUserQuestion',
  tool_input: {},
  suggestions: [],
  questions: [
    {
      question: 'Do you prefer tabs or spaces for indentation?',
      header: 'Indentation',
      multiSelect: false,
      options: [
        { label: 'Tabs', description: 'Use tab characters' },
        { label: 'Spaces', description: 'Use spaces' },
      ],
    },
    {
      question: 'Which files should it apply to?',
      header: 'Scope',
      multiSelect: true,
      options: [
        { label: 'All files', description: null },
        { label: 'Only new files', description: null },
      ],
    },
  ],
  expires_at: Date.now() + 600_000,
};

/** A form from an MCP server, as the hook parks it: one question per field. */
const FORM: Omit<ApprovalRequestedEvent, 'ts'> = {
  type: 'approval.requested',
  session_id: 's_app000000',
  approval_id: 'f1f1f1f1',
  project: 'app',
  origin: 'daemon',
  kind: 'elicitation',
  tool_name: 'mcp__booker',
  tool_input: { server: 'booker', message: 'Which table do you want?', requested_schema: {} },
  suggestions: [],
  questions: [
    { question: 'Party size', header: 'Party size', options: [], multiSelect: false, freeText: 'a whole number', required: true },
    {
      question: 'Seating',
      header: 'Seating',
      options: [
        { label: 'Inside', description: null },
        { label: 'Outside', description: null },
      ],
      multiSelect: false,
      required: true,
    },
    { question: 'Anything else?', header: 'Note', options: [], multiSelect: false, freeText: 'text', required: false },
  ],
  expires_at: Date.now() + 600_000,
};

describe('the form card', () => {
  it('names the server and its message, and asks for typing where a field wants typing', async () => {
    const h = await harness();
    h.emit(FORM);
    await waitFor(() => h.api.sent.some((sent) => sent.text.includes('A form from booker')), 'the form card');
    const card = h.api.sent.find((sent) => sent.text.includes('A form from booker'))!;
    assert.match(card.text, /Which table do you want\?/);
    assert.match(card.text, /\/answer f1f1f1f1 &lt;a whole number&gt;/);
    const buttons = card.reply_markup!.inline_keyboard.flat().map((button) => button.text);
    // A required field cannot be skipped, but the form can always be declined.
    assert.deepEqual(buttons, ['🚫 Decline']);
    await h.stop();
  });

  it('fills the fields in turn — typed, tapped, skipped — and answers once', async () => {
    const h = await harness();
    h.emit(FORM);
    await waitFor(() => h.api.sent.some((sent) => sent.text.includes('A form from')), 'the form card');
    h.api.deliver(message('/answer f1f1f1f1 4'));
    await waitFor(() => h.api.edits.length >= 1, 'the redraw at Seating');
    h.api.deliver(press('q:f1f1f1f1:1:1'));
    await waitFor(() => h.api.edits.length >= 2, 'the redraw at Note');
    const noteButtons = h.api.edits.at(-1)!.reply_markup!.inline_keyboard.flat().map((button) => button.text);
    assert.deepEqual(noteButtons, ['⏭ Skip', '🚫 Decline']);
    h.api.deliver(press('q:f1f1f1f1:2:skip'));
    await waitFor(() => h.commands.some((c) => c.type === 'approval.decide'), 'the answer');
    const decided = h.commands.find((c) => c.type === 'approval.decide');
    assert.ok(decided && decided.type === 'approval.decide');
    assert.equal(decided.decision, 'answer');
    assert.deepEqual(decided.answers, [['4'], ['Outside'], []]);
    await h.stop();
  });

  it('declines the whole form, which is not the same as answering it emptily', async () => {
    const h = await harness();
    h.emit(FORM);
    await waitFor(() => h.api.sent.some((sent) => sent.text.includes('A form from')), 'the form card');
    h.api.deliver(press('q:f1f1f1f1:0:decline'));
    await waitFor(() => h.commands.some((c) => c.type === 'approval.decide'), 'the decline');
    const decided = h.commands.find((c) => c.type === 'approval.decide');
    assert.ok(decided && decided.type === 'approval.decide');
    assert.equal(decided.decision, 'deny');
    assert.equal(h.api.answers.at(-1)!.text, 'Declined.');
    await h.stop();
  });
});

describe('the clarification card', () => {
  it('offers the agent\'s own options, not Allow and Deny', async () => {
    // "Allow" is not an answer to "tabs or spaces?", and a card offering it would be
    // asking the Operator to guess which verdict means which choice.
    const h = await harness();
    h.emit(CLARIFICATION);
    await waitFor(() => h.api.sent.some((sent) => sent.text.includes('Asking you')), 'the question card');
    const card = h.api.sent.find((sent) => sent.text.includes('Asking you'))!;
    const buttons = card.reply_markup!.inline_keyboard.flat().map((button) => button.text);
    assert.deepEqual(buttons.slice(0, 2), ['Tabs', 'Spaces']);
    assert.equal(buttons.some((label) => /Allow|Deny/.test(label)), false);
    assert.match(card.text, /Indentation/);
    await h.stop();
  });

  it('asks the questions in turn and answers once, with every choice', async () => {
    const h = await harness();
    h.emit(CLARIFICATION);
    await waitFor(() => h.api.sent.some((sent) => sent.text.includes('Asking you')), 'the question card');

    // Single-select: one tap advances to the next question, and decides nothing yet.
    h.api.deliver(press('q:q1q1q1q1:0:1'));
    await waitFor(() => h.api.edits.length >= 1, 'the redraw');
    assert.equal(h.commands.some((command) => command.type === 'approval.decide'), false);
    assert.match(h.api.edits[0]!.text, /Scope/);

    // Multi-select accumulates and needs a full stop, because it cannot know when
    // the Operator has finished picking.
    h.api.deliver(press('q:q1q1q1q1:1:0'));
    await waitFor(() => h.api.edits.length >= 2, 'the toggle');
    assert.equal(h.commands.some((command) => command.type === 'approval.decide'), false);
    h.api.deliver(press('q:q1q1q1q1:1:done'));

    await waitFor(() => h.commands.some((command) => command.type === 'approval.decide'), 'the answer');
    const decided = h.commands.find((command) => command.type === 'approval.decide');
    assert.ok(decided && decided.type === 'approval.decide');
    assert.equal(decided.decision, 'answer');
    assert.deepEqual(decided.answers, [['Spaces'], ['All files']]);
    await h.stop();
  });

  it('takes the Operator\'s own words for the question that is up, and still asks the rest', async () => {
    // The agent's own dialog offers "Type something", so none of the options being
    // right is an expected case rather than an error.
    const h = await harness();
    h.emit(CLARIFICATION);
    await waitFor(() => h.api.sent.some((sent) => sent.text.includes('Asking you')), 'the question card');
    h.api.deliver(message('/answer q1q1q1q1 neither, use editorconfig'));

    // Not an answer yet: the card moves on, and the chat says so where it was typed.
    await waitFor(() => h.api.sent.some((sent) => sent.text.includes('Noted for')), 'the note');
    assert.equal(h.commands.some((command) => command.type === 'approval.decide'), false);
    assert.match(h.api.sent.find((sent) => sent.text.includes('Noted for'))!.text, /Indentation[\s\S]*Scope/);
    assert.match(h.api.edits.at(-1)!.text, /▶️ <b>Scope<\/b>/);

    h.api.deliver(press('q:q1q1q1q1:1:0'));
    await waitFor(() => h.api.edits.length >= 2, 'the toggle');
    h.api.deliver(press('q:q1q1q1q1:1:done'));
    await waitFor(() => h.commands.some((command) => command.type === 'approval.decide'), 'the answer');
    const decided = h.commands.find((command) => command.type === 'approval.decide');
    assert.ok(decided && decided.type === 'approval.decide');
    assert.deepEqual(decided.answers, [['neither, use editorconfig'], ['All files']]);
    await h.stop();
  });

  it('keeps what was tapped when the last answer is typed', async () => {
    const h = await harness();
    h.emit(CLARIFICATION);
    await waitFor(() => h.api.sent.some((sent) => sent.text.includes('Asking you')), 'the question card');
    h.api.deliver(press('q:q1q1q1q1:0:1'));
    await waitFor(() => h.api.edits.length >= 1, 'the redraw at Scope');
    h.api.deliver(message('/answer q1q1q1q1 only src'));
    await waitFor(() => h.commands.some((command) => command.type === 'approval.decide'), 'the answer');
    const decided = h.commands.find((command) => command.type === 'approval.decide');
    assert.ok(decided && decided.type === 'approval.decide');
    assert.deepEqual(decided.answers, [['Spaces'], ['only src']]);
    assert.equal(h.api.sent.some((sent) => sent.text.includes('Noted for')), false, 'nothing is left to point at');
    await h.stop();
  });

  it('adds typed words to a multi-select being built', async () => {
    const h = await harness();
    h.emit(CLARIFICATION);
    await waitFor(() => h.api.sent.some((sent) => sent.text.includes('Asking you')), 'the question card');
    h.api.deliver(press('q:q1q1q1q1:0:0'));
    await waitFor(() => h.api.edits.length >= 1, 'the redraw at Scope');
    h.api.deliver(press('q:q1q1q1q1:1:1'));
    await waitFor(() => h.api.edits.length >= 2, 'the toggle');
    h.api.deliver(message('/answer q1q1q1q1 and the tests'));
    await waitFor(() => h.commands.some((command) => command.type === 'approval.decide'), 'the answer');
    const decided = h.commands.find((command) => command.type === 'approval.decide');
    assert.ok(decided && decided.type === 'approval.decide');
    assert.deepEqual(decided.answers, [['Tabs'], ['Only new files', 'and the tests']]);
    await h.stop();
  });

  it('sends an explicit nothing when the Operator skips', async () => {
    const h = await harness();
    h.emit(CLARIFICATION);
    await waitFor(() => h.api.sent.some((sent) => sent.text.includes('Asking you')), 'the question card');
    h.api.deliver(press('q:q1q1q1q1:0:skip'));
    await waitFor(() => h.commands.some((command) => command.type === 'approval.decide'), 'the answer');
    const decided = h.commands.find((command) => command.type === 'approval.decide');
    assert.ok(decided && decided.type === 'approval.decide');
    assert.equal(decided.decision, 'answer');
    assert.deepEqual(decided.answers, [[], []], 'an empty answer, which the hook renders as a declining');
    await h.stop();
  });
});


describe('shared Session notifications', () => {
  for (const origin of ['daemon', 'terminal'] as const) {
    for (const outcome of ['completed', 'failed', 'interrupted'] as const) {
      it(`reports ${outcome} once for a ${origin} Session, and no Turn starting`, async (t) => {
        const h = await harness();
        t.after(() => h.stop());
        const session_id = 's_policy0000';
        const messages = () => h.api.sent.map((entry) => entry.text);
        const before = messages().length;
        h.emit({ type: 'session.created', session_id, project: 'app', cwd: '/srv/app', origin,
          observed: origin === 'terminal', agent_session_id: 'native', agent: 'claude' });
        h.emit({ type: 'turn.started', session_id, turn_id: 't1', observed: true });
        h.emit({ type: 'session.settled', session_id, completion: true, outcome,
          summary: outcome === 'interrupted' ? null : 'The final answer.' });
        h.emit({ type: 'session.settled', session_id, completion: false, summary: null });
        const verdict = outcome === 'failed' ? 'Failed' : outcome === 'interrupted' ? 'Halted' : 'Done';
        await waitFor(() => messages().some((body) => body.includes(verdict)), 'the completion');
        await h.stop();
        assert.equal(messages().filter((body) => body.includes(verdict)).length, 1);
        assert.equal(messages().length, before + 1, 'neither registration nor a Turn starting is announced');
        assert.equal(messages().filter((body) => body.includes('The final answer.')).length, outcome === 'interrupted' ? 0 : 1);
        assert.equal(messages().some((body) => /undefined|NaN|0ms/.test(body)), false, 'missing metrics stay absent');
      });
    }
  }
});

describe('streaming a Turn as a draft, and stopping it', () => {
  function stopped(draftId: number, chat = CHAT, type: 'private' | 'group' = 'private'): TelegramUpdate {
    return {
      update_id: Math.floor(Math.random() * 1_000_000),
      stopped_message_generation: { chat: { id: chat, type }, draft_id: draftId },
    };
  }

  it('shows a stoppable draft from the first second, streams prose into it, and persists it as a message', async () => {
    const h = await harness({ streamDrafts: true });
    h.emit({ type: 'turn.started', session_id: 's_app000000', turn_id: 't_1' });
    await waitFor(() => h.api.drafts.length > 0, 'the first draft');
    // Empty is Telegram's "Thinking…", and it already carries the Stop button.
    assert.equal(h.api.drafts[0]!.text, '');
    assert.equal(h.api.drafts[0]!.can_stop, true);

    h.emit({ type: 'turn.delta', session_id: 's_app000000', turn_id: 't_1', text: 'Looking at <the> ' });
    h.emit({ type: 'turn.delta', session_id: 's_app000000', turn_id: 't_1', text: 'build.' });
    await waitFor(() => h.api.drafts.some((draft) => draft.text === '[Progress] Looking at &lt;the&gt; build.'), 'the prose, escaped');
    const id = h.api.drafts[0]!.draft_id;
    assert.ok(h.api.drafts.every((draft) => draft.draft_id === id), 'one draft id for the Turn, so updates animate');

    h.emit({ type: 'turn.activity', session_id: 's_app000000', turn_id: 't_1', tool_name: 'Bash' });
    await waitFor(() => h.api.drafts.some((draft) => draft.text?.includes('⚙️ Bash')), 'the tool in use');

    h.emit({ type: 'turn.output', session_id: 's_app000000', turn_id: 't_1', text: 'Looking at <the> build.' });
    h.emit({
      type: 'turn.completed',
      session_id: 's_app000000',
      turn_id: 't_1',
      is_error: false,
      interrupted: false,
      result: 'Looking at <the> build.',
      duration_ms: 1_200,
      cost_usd: null,
    });
    await waitFor(() => h.api.sent.some((sent) => sent.text.includes('1.2s')), 'the footer');
    assert.equal(h.api.sent.filter((sent) => sent.text.includes('Looking at')).length, 1, 'the prose persisted once');
    assert.deepEqual(h.api.actions, [], 'no typing indicator alongside a draft');
    const drafted = h.api.drafts.length;
    await new Promise((resolve) => setTimeout(resolve, 1_200));
    assert.equal(h.api.drafts.length, drafted, 'no draft after the Turn has ended');
    await h.stop();
  });

  it('turns the draft’s Stop into an interrupt, and reports the Turn as stopped rather than failed', async () => {
    const h = await harness({ streamDrafts: true });
    h.emit({ type: 'turn.started', session_id: 's_app000000', turn_id: 't_1' });
    await waitFor(() => h.api.drafts.length > 0, 'the draft');
    h.api.deliver(stopped(h.api.drafts[0]!.draft_id));
    await waitFor(() => h.commands.some((c) => c.type === 'turn.interrupt'), 'the interrupt');
    const interrupt = h.commands.find((c) => c.type === 'turn.interrupt');
    assert.ok(interrupt && interrupt.type === 'turn.interrupt');
    assert.equal(interrupt.session_id, 's_app000000');
    assert.equal(interrupt.decided_by, `telegram:${OPERATOR}`);

    h.emit({
      type: 'turn.completed',
      session_id: 's_app000000',
      turn_id: 't_1',
      is_error: true,
      interrupted: true,
      result: null,
      duration_ms: 4_000,
      cost_usd: null,
    });
    await waitFor(() => h.api.sent.some((sent) => sent.text.includes('Halted')), 'the stopped footer');
    assert.ok(!h.api.sent.some((sent) => sent.text.includes('Failed')));
    await h.stop();
  });

  it('ignores a Stop from any chat that is not the Operator’s', async () => {
    const h = await harness({ streamDrafts: true });
    h.emit({ type: 'turn.started', session_id: 's_app000000', turn_id: 't_1' });
    await waitFor(() => h.api.drafts.length > 0, 'the draft');
    h.api.deliver(stopped(h.api.drafts[0]!.draft_id, 424242), stopped(h.api.drafts[0]!.draft_id, CHAT, 'group'));
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.ok(!h.commands.some((c) => c.type === 'turn.interrupt'));
    await h.stop();
  });

  it('stops the preview once progress is switched off, and begins none while it is', async () => {
    let progress = true;
    const h = await harness({ streamDrafts: true }, createMemoryStore(), undefined, undefined, (category) => category !== 'progress' || progress);
    h.emit({ type: 'turn.started', session_id: 's_app000000', turn_id: 't_1' });
    h.emit({ type: 'turn.delta', session_id: 's_app000000', turn_id: 't_1', text: 'Looking' });
    await waitFor(() => h.api.drafts.some((draft) => draft.text?.includes('Looking')), 'the draft');
    progress = false;
    h.emit({ type: 'turn.delta', session_id: 's_app000000', turn_id: 't_1', text: ' at the build.' });
    await waitFor(() => h.api.actions.includes('typing'), 'typing instead');
    assert.ok(!h.api.drafts.some((draft) => draft.text?.includes('the build')));
    const drafted = h.api.drafts.length;
    h.api.actions.length = 0;
    h.emit({ type: 'turn.started', session_id: 's_app000000', turn_id: 't_2' });
    await waitFor(() => h.api.actions.includes('typing'), 'typing from the start');
    assert.equal(h.api.drafts.length, drafted);
    await h.stop();
  });

  it('falls back to typing for good when the chat refuses a draft', async () => {
    const h = await harness({ streamDrafts: true });
    h.api.refuseDrafts = true;
    h.emit({ type: 'turn.started', session_id: 's_app000000', turn_id: 't_1' });
    await waitFor(() => h.api.actions.includes('typing'), 'typing instead');
    h.api.refuseDrafts = false;
    h.emit({ type: 'turn.completed', session_id: 's_app000000', turn_id: 't_1', is_error: false, interrupted: false, result: 'x', duration_ms: 1, cost_usd: null });
    h.emit({ type: 'turn.started', session_id: 's_app000000', turn_id: 't_2' });
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(h.api.drafts.length, 0, 'not retried on the next Turn');
    await h.stop();
  });

  it('/stop offers verified controls for either origin and excludes unavailable controls', async () => {
    const h = await harness();
    const summary = (id: string, origin: 'daemon' | 'terminal', state: 'working' | 'settled', interrupt?: boolean) => ({
      session_id: id,
      project: 'app',
      origin,
      cwd: '/srv/app',
      state,
      residency: 'warm' as const,
      agent_session_id: null,
      created_at: 0,
      last_activity_at: 0,
      parked_on: [],
      ...(interrupt === undefined ? {} : { controls: { interrupt, kill: true } }),
    });
    const answerInventory = (sessions: ReturnType<typeof summary>[]) => {
      const query = [...h.commands].reverse().find((c) => c.type === 'inventory.query');
      assert.ok(query && query.type === 'inventory.query');
      h.emit({ type: 'inventory.result', request_id: query.request_id, sessions, approvals: [] });
    };

    h.api.deliver(message('/stop'));
    await waitFor(() => h.commands.some((c) => c.type === 'inventory.query'), 'the inventory query');
    answerInventory([summary('s_one000000', 'daemon', 'working'), summary('s_term00000', 'terminal', 'working'), summary('s_idle00000', 'daemon', 'settled')]);
    await waitFor(() => h.commands.some((c) => c.type === 'turn.interrupt'), 'the interrupt');
    assert.equal((h.commands.find((c) => c.type === 'turn.interrupt') as { session_id: string }).session_id, 's_one000000');

    h.commands.length = 0;
    h.api.deliver(message('/stop'));
    await waitFor(() => h.commands.some((c) => c.type === 'inventory.query'), 'the second query');
    answerInventory([
      summary('s_one000000', 'daemon', 'working'), summary('s_two000000', 'terminal', 'working', true),
      summary('s_disabled00', 'daemon', 'working', false),
    ]);
    await waitFor(() => h.api.sent.some((sent) => sent.text.includes('Halt which one')), 'the picker');
    const picker = h.api.sent.find((sent) => sent.text.includes('Halt which one'))!;
    const buttons = picker.reply_markup!.inline_keyboard.flat().map((button) => button.callback_data);
    assert.deepEqual(buttons, ['s:s_one000000', 's:s_two000000']);

    h.api.deliver(press('s:s_two000000'));
    await waitFor(() => h.commands.some((c) => c.type === 'turn.interrupt'), 'the chosen interrupt');
    assert.equal((h.commands.find((c) => c.type === 'turn.interrupt') as { session_id: string }).session_id, 's_two000000');
    await h.stop();
  });

  it('/kill offers verified controls for either origin and excludes unavailable or exited Sessions', async (t) => {
    const h = await harness();
    t.after(() => h.stop());
    const summary = (session_id: string, origin: 'daemon' | 'terminal', kill: boolean, state: 'working' | 'exited' = 'working') => ({
      session_id, project: 'app', origin, state, cwd: '/srv/app', residency: 'cold' as const,
      agent_session_id: null, created_at: 0, last_activity_at: 0, parked_on: [],
      controls: { interrupt: false, kill },
    });
    h.api.deliver(message('/kill'));
    await waitFor(() => h.commands.some((c) => c.type === 'inventory.query'), 'the control inventory');
    const query = h.commands.find((c) => c.type === 'inventory.query')!;
    assert.equal(query.type, 'inventory.query');
    h.emit({
      type: 'inventory.result', request_id: query.request_id, approvals: [],
      sessions: [
        summary('s_managed001', 'daemon', true), summary('s_native0001', 'terminal', true),
        summary('s_disabled01', 'daemon', false), summary('s_disabled02', 'terminal', false),
        summary('s_exited0001', 'terminal', true, 'exited'),
      ],
    });
    await waitFor(() => h.api.sent.some((sent) => sent.text.includes('Let which one go')), 'the control picker');
    const picker = h.api.sent.find((sent) => sent.text.includes('Let which one go'))!;
    assert.deepEqual(picker.reply_markup!.inline_keyboard.flat().map((button) => button.callback_data), [
      'k:s_managed001', 'k:s_native0001',
    ]);
    h.api.deliver(press('k:s_native0001'));
    await waitFor(() => h.commands.some((c) => c.type === 'session.kill'), 'the selected native control');
    const selected = h.commands.find((c) => c.type === 'session.kill');
    assert.equal(selected?.session_id, 's_native0001');
  });
});

describe('turn rendering', () => {

  it('still sends the words when Telegram refuses their formatting', async () => {
    const h = await harness();
    h.api.refuse = (text) => text.includes('<b>one</b>');
    h.emit({ type: 'turn.started', session_id: 's_app000000', turn_id: 't_1' });
    h.emit({ type: 'turn.output', session_id: 's_app000000', turn_id: 't_1', text: '## Plan\n\n- **one** & <two>' });
    h.emit({ type: 'turn.activity', session_id: 's_app000000', turn_id: 't_1', tool_name: 'Bash' });
    await waitFor(() => h.api.sent.some((sent) => sent.text.includes('one')), 'the plain retry');
    assert.deepEqual(
      h.api.sent.filter((sent) => sent.text.includes('one')).map((sent) => sent.text),
      ['[Output] Plan\n\n• one &amp; &lt;two&gt;'],
    );
    await h.stop();
  });

  it('tells the end of a Turn once, with its last words, and keeps a typing indicator alive', async () => {
    const h = await harness();
    h.emit({ type: 'turn.started', session_id: 's_app000000', turn_id: 't_1' });
    h.emit({ type: 'turn.activity', session_id: 's_app000000', turn_id: 't_1', tool_name: 'Bash' });
    h.emit({ type: 'turn.output', session_id: 's_app000000', turn_id: 't_1', text: 'Done. Two files changed.' });
    h.emit({
      type: 'turn.completed',
      session_id: 's_app000000',
      turn_id: 't_1',
      is_error: false,
      interrupted: false,
      result: 'Done. Two files changed.',
      duration_ms: 3_400,
      cost_usd: 0.021,
    });
    await waitFor(() => h.api.sent.some((sent) => sent.text.includes('3.4s')), 'the end of the Turn');

    assert.ok(h.api.actions.includes('typing'));
    const texts = h.api.sent.map((sent) => sent.text);
    assert.equal(texts.filter((text) => text.includes('Two files changed')).length, 1, 'the result must not be sent twice');
    assert.match(texts.at(-1)!, /3\.4s.*\$0\.02[\s\S]*Two files changed/);
    await h.stop();
  });

  it('puts the answer in the completion message, since nobody will ask for it', async () => {
    // A task is fire-and-forget: "✅ Done" on its own would mean opening a laptop to
    // find out what happened, which is the trip this is supposed to save.
    const h = await harness();
    h.emit({ type: 'turn.started', session_id: 's_app000000', turn_id: 't_1' });
    h.emit({
      type: 'turn.completed',
      session_id: 's_app000000',
      turn_id: 't_1',
      is_error: false,
      interrupted: false,
      result: 'Added the retry wrapper to client.ts and updated 3 tests.',
      duration_ms: 72_000,
      cost_usd: 0.14,
    });
    await waitFor(() => h.api.sent.some((sent) => sent.text.includes('retry wrapper')), 'the answer');
    const done = h.api.sent.find((sent) => sent.text.includes('retry wrapper'))!;
    // One message, not a header and then a body the Operator has to scroll to join up.
    assert.match(done.text, /Done/);
    assert.match(done.text, /1m12s/);
    await h.stop();
  });

  it('attaches very long output instead of paginating it', async () => {
    const h = await harness({ documentThresholdChars: 1_000 });
    h.emit({ type: 'turn.started', session_id: 's_app000000', turn_id: 't_1' });
    h.emit({ type: 'turn.output', session_id: 's_app000000', turn_id: 't_1', text: 'x'.repeat(5_000) });
    h.emit({ type: 'turn.activity', session_id: 's_app000000', turn_id: 't_1', tool_name: 'Bash' });
    await waitFor(() => h.api.documents.length >= 1, 'the attachment');
    assert.equal(h.api.documents[0]!.content.length, 5_000);
    // One teaser message, not ten pages.
    assert.equal(h.api.sent.filter((sent) => sent.text.includes('more characters')).length, 1);
    await h.stop();
  });

  it('reports Settled once for a Terminal-origin Session and not at all for a Daemon-origin one', async () => {
    const h = await harness();
    h.emit({
      type: 'session.created',
      session_id: 's_daemon0000',
      project: 'app',
      origin: 'daemon',
      cwd: '/srv/app',
      agent_session_id: null,
      observed: false,
    });
    h.emit({
      type: 'session.created',
      session_id: 's_term000000',
      project: 'app',
      origin: 'terminal',
      cwd: '/srv/app',
      agent_session_id: 'a2',
      observed: true,
    });

    h.emit({ type: 'session.settled', session_id: 's_daemon0000', summary: null });
    h.emit({ type: 'session.settled', session_id: 's_term000000', summary: 'Rebuilt the index.' });
    await waitFor(() => h.api.sent.some((sent) => /Rebuilt the index/.test(sent.text)), 'the settled notice');
    const settled = h.api.sent.filter((sent) => /✅ Done/.test(sent.text));
    // The Daemon-origin one already reported through turn.completed; saying it
    // twice would train the Operator to ignore both.
    assert.equal(settled.length, 1);
    assert.match(settled[0]!.text, /term00/);
    await h.stop();
  });

  it('stays quiet about eviction, which is bookkeeping rather than news', async () => {
    const h = await harness();
    const before = h.api.sent.length;
    h.emit({ type: 'session.exited', session_id: 's_app000000', reason: 'evicted', detail: 'idle' });
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(h.api.sent.length, before);

    h.emit({ type: 'session.exited', session_id: 's_app000000', reason: 'crashed', detail: 'exit 1' });
    await waitFor(() => h.api.sent.length > before, 'the crash notice');
    await h.stop();
  });
});

describe('plan confirmation cards', () => {
  it('formats plan, approval, question and form prose while preserving raw answers', async () => {
    const h = await harness();
    const preview = '## 计划\n\n**注意：**请确认\n\n```sh\necho "**literal**"';
    const plan = { plan_id: 'plan-markdown', turn_id: 't1', requested_at: 1, preview, state: 'pending' as const, capabilities: { execute: true, feedback: true } };
    h.emit({ type: 'plan.ready', session_id: 's_app000000', plan, plan_text: preview });
    h.emit({ ...APPROVAL, tool_input: { command: 'echo "**literal** <x> $HOME"', description: '**说明**' } });
    h.emit({ ...FORM, tool_input: { ...FORM.tool_input, message: '**表单说明**' } });
    h.emit({ ...CLARIFICATION, questions: [{ header: 'Pick', question: '## 问题', multiSelect: false,
      options: [{ label: '**literal label**', description: '**推荐**\n\n> 引用' }] }] });
    await waitFor(() => h.api.sent.some((message) => message.text.includes('<b>问题</b>')) && h.api.sent.some((message) => message.text.includes('<b>表单说明</b>')), 'formatted requests');
    const planCard = h.api.sent.find((message) => message.text.includes('<b>计划</b>'))!;
    assert.match(planCard.text, /<b>注意：<\/b>/);
    assert.match(planCard.text, /<pre><code class="language-sh">echo "\*\*literal\*\*"<\/code><\/pre>/);
    const approvalCard = h.api.sent.find((message) => message.text.includes('<b>说明</b>'))!;
    assert.ok(approvalCard.text.includes('echo "**literal** &lt;x&gt; $HOME"'));
    const question = h.api.sent.find((message) => message.text.includes('<b>问题</b>'))!;
    assert.match(question.text, /<b>推荐<\/b>/);
    assert.match(question.text, /<blockquote>引用<\/blockquote>/);
    const pick = question.reply_markup!.inline_keyboard.flat().find((button) => button.text === '**literal label**')!;
    h.api.deliver(press(pick.callback_data!));
    await waitFor(() => h.commands.some((command) => command.type === 'approval.decide' && command.approval_id === CLARIFICATION.approval_id), 'exact answer');
    const answer = h.commands.find((command) => command.type === 'approval.decide' && command.approval_id === CLARIFICATION.approval_id);
    assert.ok(answer?.type === 'approval.decide');
    assert.deepEqual(answer.answers, [['**literal label**']]);
    await h.stop();
  });

  it('keeps the answer controls and reply hint when request prose fills the card', async () => {
    const h = await harness();
    h.emit({ ...CLARIFICATION, questions: [{ header: 'Pick', question: '**说明**\n\n```sh\necho 1', multiSelect: false,
      options: Array.from({ length: 30 }, (_, at) => ({ label: `Choice ${at}`, description: '**内容** '.repeat(80) })) }] });
    await waitFor(() => h.api.sent.some((message) => message.text.includes('Choice 0')), 'bounded request');
    const card = h.api.sent.find((message) => message.text.includes('Choice 0'))!;
    assert.ok(renderedLength(card.text) <= 3_800);
    assert.match(card.text, /\/answer/);
    assert.ok(card.reply_markup!.inline_keyboard.flat().some((button) => button.callback_data === `q:${CLARIFICATION.approval_id}:0:0`));
    assert.equal((card.text.match(/<b>/g) ?? []).length, (card.text.match(/<\/b>/g) ?? []).length);
    await waitFor(() => h.api.documents.length > 0, 'complete request attachment');
    assert.equal(JSON.parse(h.api.documents[0]!.content).questions[0].options.length, 30);
    await h.stop();
  });

  it('holds a plan that fits on its card, under the line said before it, and sends a longer one ahead of it', async () => {
    const h = await harness();
    const greeting = h.api.sent.length;
    const ask = (plan_id: string, plan_text: string) => h.emit({ type: 'plan.ready', session_id: 's_app000000', plan_text,
      plan: { plan_id, turn_id: 't_1', requested_at: 1, preview: plan_text.slice(0, 500), state: 'pending', capabilities: { execute: true, feedback: true } } });
    h.emit({ type: 'turn.output', session_id: 's_app000000', turn_id: 't_1', text: 'Here is what I would do.' });
    ask('plan-short000', `${'one step after another '.repeat(40)}LAST STEP`);
    await waitFor(() => h.api.sent.some((sent) => sent.text.includes('LAST STEP')), 'the plan');
    assert.equal(h.api.sent.length, greeting + 1);
    assert.match(h.api.sent.at(-1)!.text, /intern says: Here is what I would do\.[\s\S]*LAST STEP/);
    assert.equal(h.api.sent.at(-1)!.reply_markup!.inline_keyboard.flat().length, 2);
    h.emit({ type: 'plan.resolved', session_id: 's_app000000', plan_id: 'plan-short000', outcome: 'executed', decided_by: 'web' });
    await waitFor(() => h.api.edits.length === 1, 'the answered plan');
    assert.match(h.api.edits[0]!.text!, /execution started[\s\S]*LAST STEP/);

    ask('plan-long0000', `${'one step after another '.repeat(170)}FINAL STEP`);
    await waitFor(() => h.api.sent.at(-1)!.reply_markup?.inline_keyboard.flat().length === 2 && h.api.sent.length > greeting + 2, 'the long plan and its card');
    assert.ok(h.api.sent.slice(greeting + 1, -1).some((sent) => sent.text.includes('FINAL STEP')), 'the whole plan first');
    assert.ok(renderedLength(h.api.sent.at(-1)!.text) <= 3_800);
    await h.stop();
  });

  it('renders plan choices and routes authenticated feedback to the exact version', async () => {
    const h = await harness();
    const plan = { plan_id: 'plan-12345678~alpha', turn_id: 't1', requested_at: 1, preview: '# Proposed plan', state: 'pending' as const, capabilities: { execute: true, feedback: true } };
    h.emit({ type: 'plan.ready', session_id: 's_task~alpha', plan, plan_text: '# Proposed plan' });
    await waitFor(() => h.api.sent.some((sent) => sent.reply_markup?.inline_keyboard.flat().some((button) => button.callback_data === `p:${plan.plan_id}:e`)), 'the plan buttons');
    const buttons = h.api.sent.flatMap((sent) => sent.reply_markup?.inline_keyboard.flat() ?? []);
    assert.ok(buttons.filter((button) => button.callback_data?.startsWith('p:')).every((button) => Buffer.byteLength(button.callback_data!) <= 64));
    h.api.deliver(press(`p:${plan.plan_id}:c`));
    await waitFor(() => h.commands.some((c) => c.type === 'plan.respond'), 'the continue response');
    const first = h.commands.find((c) => c.type === 'plan.respond');
    assert.ok(first?.type === 'plan.respond');
    assert.equal(first.action, 'continue_planning');
    h.emit({ type: 'plan.updated', session_id: 's_task~alpha', plan: { ...plan, state: 'editing', capabilities: { execute: false, feedback: true } } });
    h.api.deliver(message(`/answer ${plan.plan_id} Preserve step two`));
    await waitFor(() => h.commands.some((c) => c.type === 'plan.respond' && c.action === 'revise'), 'the exact plan feedback');
    const revision = h.commands.find((c) => c.type === 'plan.respond' && c.action === 'revise');
    assert.ok(revision?.type === 'plan.respond');
    assert.equal(revision.plan_id, plan.plan_id);
    assert.equal(revision.text, 'Preserve step two');
    h.emit({ type: 'plan.resolved', session_id: 's_task~alpha', plan_id: plan.plan_id, outcome: 'revised', decided_by: 'web' });
    await waitFor(() => h.api.edits.some((edit) => edit.text?.includes('revision started')), 'the retired plan card');
    assert.ok(h.api.edits.some((edit) => edit.reply_markup?.inline_keyboard.length === 0));
    await h.stop();
  });
});

it('browses files and delivers the original only after an authorized action', async () => {

  const data = Buffer.from('const preview = 42;');
  const file: FileInfo = { path: '/work/代码.ts', name: '代码.ts', kind: 'text', mime: 'text/plain', size: data.length, modified_at: 1, revision: 'v', language: 'typescript' };
  let requests = 0;
  const files: FileAccess = { nodes: async () => [{ name: 'alpha', online: true }], request: async (_node, op) => {
    requests++;
    if (op.op === 'list') return { op: 'list', path: '/work', parent: null, entries: [{ name: file.name, path: file.path, kind: 'file', size: data.length }], truncated: false };
    if (op.op === 'stat') return { op: 'stat', file };
    return { op: 'read', revision: 'v', offset: op.offset, bytes: op.length, data: data.subarray(op.offset, op.offset + op.length).toString('base64') };
  } };
  const h = await harness({}, createMemoryStore(), undefined, files);

  h.api.deliver(message('/files', INTRUDER));
  await new Promise((done) => setTimeout(done, 20)); assert.equal(requests, 0);
  h.api.deliver(message('/files'));
  await waitFor(() => h.api.sent.some((m) => m.text.includes('/work')), 'the file listing');
  const entry = h.api.sent.find((m) => m.text.includes('/work'))!.reply_markup!.inline_keyboard[0]![0]!;
  assert.equal(h.api.media.length, 0);
  h.api.deliver(press(entry.callback_data!));
  await waitFor(() => h.api.media.length === 1, 'the original file');
  assert.deepEqual(Buffer.from(h.api.media[0]!.data), data);
  assert.equal(h.api.media[0]!.file.name, '代码.ts');
  await h.stop();
});
