import type { AssistantAccess, AssistantActionResult, AssistantCardSummary, AssistantUpdate, FileAccess, FileInfo, NotificationFilter } from '@boss/protocol';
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
import type { FeishuApi, SentMessage } from './api.js';
import type { FeishuConfig } from './config.js';
import { FeishuConnector } from './connector.js';
import type { FeishuGateway, GatewayHandlers } from './gateway.js';
import type { CardActionRow, CardButton, CardDiv } from './render.js';
import type { InteractiveCard, PendingCard } from './pending-card.js';

const OPERATOR = 'ou_operator';
const INTRUDER = 'ou_intruder';

/**
 * A Feishu transport that records instead of calling out.
 *
 * There is no separate "answer the callback" step to order against, the way the
 * Telegram fake has: a Feishu tap is acknowledged by the gateway returning, and
 * every visible outcome is a card sent or a card patched. So the interesting
 * records are `cards`, `updates` and `files`.
 */
class FakeFeishuApi implements FeishuApi {
  media: Array<{ file: FileInfo; data: Uint8Array }> = [];
  async sendMedia(_id: string | number, file: FileInfo, data: Uint8Array): Promise<'file'> { this.media.push({ file, data }); return 'file'; }

  cards: Array<{ openId: string; card: PendingCard }> = [];
  /** Set to refuse every JSON 2.0 card, the way a Feishu that will not take one does. */
  refuseProse = false;
  /** Set to refuse any card that holds these words, for a reason that is not its format. */
  refuseWords: string | null = null;
  updates: Array<{ messageId: string; card: PendingCard }> = [];
  files: Array<{ openId: string; filename: string; content: string }> = [];
  private next = 500;

  async sendCard(openId: string, card: unknown): Promise<SentMessage | null> {
    if (this.refuseProse && (card as InteractiveCard).schema === '2.0') throw new Error('200621: parse card json err');
    if (this.refuseWords !== null && JSON.stringify(card).includes(this.refuseWords)) throw new Error('230099: element exceeds the limit');
    this.cards.push({ openId, card: card as PendingCard });
    return { messageId: `om_${this.next++}` };
  }

  async updateCard(messageId: string, card: unknown): Promise<void> {
    this.updates.push({ messageId, card: card as PendingCard });
  }

  async sendFile(openId: string, filename: string, content: string): Promise<void> {
    this.files.push({ openId, filename, content });
  }

  async botName(): Promise<string | null> {
    return 'boss-test-bot';
  }
}

/** A gateway that hands the connector's own handlers back to the test to drive. */
class FakeGateway implements FeishuGateway {
  constructor(private readonly handlers: GatewayHandlers) {}
  async start(): Promise<void> {}
  async stop(): Promise<void> {}
  deliver(text: string, openId = OPERATOR, messageId = `msg_${Math.random()}`): void {
    void this.handlers.onMessage({ openId, text, messageId });
  }
  press(value: Record<string, unknown>, openId = OPERATOR, messageId = 'om_500'): void {
    void this.handlers.onCardAction({ openId, messageId, value });
  }
}

function config(overrides: Partial<FeishuConfig> = {}): FeishuConfig {
  return {
    appId: 'cli_test',
    appSecret: 'shh',
    appSecretPath: null,
    operatorOpenId: OPERATOR,
    domain: 'feishu',
    apiBaseUrl: null,
    bootstrapWindowMs: 60_000,
    documentThresholdChars: 8_000,
    minSendIntervalMs: 1,
    nodeName: 'test-node',
    defaultProject: null,
    ...overrides,
  };
}

interface Harness {
  api: FakeFeishuApi;
  gateway: FakeGateway;
  connector: FeishuConnector;
  commands: ControlCommand[];
  emit: (value: Parameters<typeof event>[0]) => void;
  store: KeyValueStore;
  stop(): Promise<void>;
}

const running: FeishuConnector[] = [];
after(async () => {
  for (const connector of running) await connector.stop().catch(() => {});
});

async function harness(overrides: Partial<FeishuConfig> = {}, store = createMemoryStore(), i18n?: BossTranslator, files?: FileAccess, notifications?: NotificationFilter, assistant?: AssistantAccess): Promise<Harness> {
  const api = new FakeFeishuApi();
  const { daemon, upstream } = createLinkPair();
  const commands: ControlCommand[] = [];
  daemon.onMessage((message) => commands.push(message));
  let gateway!: FakeGateway;
  const connector = new FeishuConnector({
    link: upstream,
    store,
    logger: silentLogger,
    config: config(overrides),
    api,
    createGateway: (handlers) => {
      gateway = new FakeGateway(handlers);
      return gateway;
    },
    ...(i18n ? { i18n } : {}),
    files,
    notifications,
    ...(assistant ? { assistant } : {}),
  });
  running.push(connector);
  await connector.start();
  return {
    api,
    gateway,
    connector,
    commands,
    store,
    emit: (value) => daemon.send(event(value)),
    stop: () => connector.stop(),
  };
}

function waitFor(predicate: () => boolean, what: string, timeoutMs = 3_000): Promise<void> {
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + timeoutMs;
    const tick = (): void => {
      if (predicate()) return resolve();
      if (Date.now() > deadline) return reject(new Error(`timed out waiting for ${what}`));
      setTimeout(tick, 5);
    };
    tick();
  });
}

/** The visible text of a card: its header title and every div, joined. */
/** Every word on a card, whichever schema it is: agent prose goes out on a JSON 2.0 one. */
function textOf(card: PendingCard): string {
  const parts =
    'body' in card
      ? card.body.elements.flatMap((element) => element.tag === 'markdown' ? [element.content] : [])
      : card.elements.filter((element): element is CardDiv => element.tag === 'div').map((div) => div.text.content);
  if (card.header) parts.unshift(card.header.title.content);
  return parts.join('\n');
}

function buttonsOf(card: PendingCard): CardButton[] {
  if ('body' in card) return card.body.elements.flatMap((element) => element.tag === 'column_set' ? element.columns.flatMap((column) =>
    column.elements.map(({ behaviors, ...button }) => ({ ...button, value: behaviors[0]!.value }))) : []);
  return card.elements.filter((element): element is CardActionRow => element.tag === 'action').flatMap((row) => row.actions);
}

/** The card a given send produced, found by a substring of its text. */
function cardWith(api: FakeFeishuApi, needle: string): PendingCard | undefined {
  return api.cards.find((sent) => textOf(sent.card).includes(needle))?.card;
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


describe('shared Session notifications', () => {
  for (const origin of ['daemon', 'terminal'] as const) {
    for (const outcome of ['completed', 'failed', 'interrupted'] as const) {
      it(`reports ${outcome} once for a ${origin} Session, and no Turn starting`, async (t) => {
        const h = await harness();
        t.after(() => h.stop());
        const session_id = 's_policy0000';
        const messages = () => h.api.cards.map((entry) => textOf(entry.card));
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

describe('Session controls across entry points', () => {
  for (const action of ['stop', 'kill'] as const) {
    it(`/${action} offers managed and native Sessions with the same verified control`, async (t) => {
      const h = await harness();
      t.after(() => h.stop());
      const summary = (session_id: string, origin: 'daemon' | 'terminal', available: boolean, state: 'working' | 'exited' = 'working') => ({
        session_id, project: 'app', origin, state, cwd: '/srv/app', residency: 'cold' as const,
        agent_session_id: null, created_at: 0, last_activity_at: 0, parked_on: [],
        controls: { interrupt: available, kill: available },
      });
      h.gateway.deliver(`/${action}`);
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
      const headline = action === 'stop' ? 'Halt which one' : 'Let which one go';
      await waitFor(() => cardWith(h.api, headline) !== undefined, 'the control picker');
      const buttons = buttonsOf(cardWith(h.api, headline)!);
      assert.deepEqual(buttons.map((button) => button.value?.s), ['s_managed001', 's_native0001']);
      h.gateway.press(buttons[1]!.value!);
      const type = action === 'stop' ? 'turn.interrupt' : 'session.kill';
      await waitFor(() => h.commands.some((c) => c.type === type), 'the selected native control');
      const selected = h.commands.find((c) => c.type === type);
      assert.ok(selected && 'session_id' in selected);
      assert.equal(selected.session_id, 's_native0001');
    });
  }
});

describe('Hub delivery', () => {
  it('labels relayed prose and restores a pending card once from inventory', async () => {
    const h = await harness();
    h.emit({ type: 'turn.output', source: 'alpha', session_id: 's_task~alpha', turn_id: 't_one~alpha', text: 'Relayed prose' });
    h.emit({ type: 'turn.activity', source: 'alpha', session_id: 's_task~alpha', turn_id: 't_one~alpha', tool_name: 'Bash' });
    await waitFor(() => h.api.cards.some((sent) => textOf(sent.card).includes('Relayed prose')), 'the relayed output');
    const output = h.api.cards.find((sent) => textOf(sent.card).includes('Relayed prose'))!;
    assert.match(textOf(output.card), /alpha/);
    const snapshot = {
      type: 'inventory.result' as const, request_id: 'snapshot', sessions: [],
      approvals: [{ ...APPROVAL, session_id: 's_task~alpha', approval_id: 'ab12cd34~alpha', project: 'alpha/app', requested_at: Date.now(), reminders_sent: 0 }],
    };
    h.emit(snapshot);
    await waitFor(() => h.api.cards.some((sent) => buttonsOf(sent.card).some((button) => button.value.id === 'ab12cd34~alpha')), 'the restored card');
    h.emit(snapshot);
    h.emit({ type: 'notice', level: 'info', session_id: null, request_id: null, text: 'snapshot handled' });
    await waitFor(() => cardWith(h.api, 'snapshot handled') !== undefined, 'the repeated snapshot');
    assert.equal(h.api.cards.filter((sent) => buttonsOf(sent.card).some((button) => button.value.id === 'ab12cd34~alpha')).length, 1);
    h.emit({ ...snapshot, approvals: [] });
    await waitFor(() => h.api.updates.some((update) => buttonsOf(update.card).length === 0), 'the retired card');
    h.gateway.press({ t: 'a', id: 'ab12cd34~alpha', d: 'o' });
    await waitFor(() => cardWith(h.api, 'no longer pending') !== undefined, 'the old tap refusal');
    assert.equal(h.commands.some((c) => c.type === 'approval.decide'), false);
    await h.stop();
  });
});

describe('late Session names on completion cards', () => {

  const created = { type: 'session.created', session_id: 's_app000000', project: 'app', origin: 'terminal', cwd: '/srv/app', agent_session_id: 'native', observed: true } as const;

  it('renames the original card, leaving its prose intact', async () => {
    const h = await harness();
    h.emit(created);
    h.emit({ type: 'session.settled', session_id: created.session_id, summary: '**Body** app · Unnamed-app000\n\n| A | B |\n|---|---|\n| 1 | 2 |' });
    // Sent immediately after completion: the event queue must not lose the edit.
    h.emit({ type: 'session.titled', session_id: created.session_id, project: 'app', title: 'Fix <login> $cost' });
    await waitFor(() => h.api.updates.length === 1, 'the delayed rename');
    const original = h.api.cards.at(-1)!.card;
    const updated = h.api.updates[0]!.card;
    assert.equal(h.api.updates[0]!.messageId, `om_${499 + h.api.cards.length}`);
    assert.match(textOf(original).split('\n')[0]!, /Unnamed-app000/);
    assert.match(textOf(updated).split('\n')[0]!, /Fix/);
    assert.match(textOf(updated), /Body.*app · Unnamed-app000/);
    if ('body' in original && 'body' in updated) assert.deepEqual(updated.body.elements.slice(1), original.body.elements.slice(1));
    assert.equal(h.api.cards.length, 2, 'one startup and one result, with no duplicate completion');
    h.emit({ type: 'session.titled', session_id: created.session_id, project: 'app', title: 'Fix <login> $cost' });
    await h.stop();
    assert.equal(h.api.updates.length, 1);
  });

  it('preserves duration and cost and updates only the latest completion after restart', async () => {
    const first = await harness();
    first.emit({ ...created, origin: 'daemon', observed: false });
    for (const turn_id of ['t_1', 't_2']) first.emit({ type: 'turn.completed', session_id: created.session_id, turn_id, is_error: false, interrupted: false, result: turn_id, duration_ms: 1_500, cost_usd: 0.02 });
    await first.stop();
    const lastId = `om_${499 + first.api.cards.length}`;
    const next = await harness({}, first.store);
    next.emit({ type: 'session.titled', session_id: created.session_id, project: 'app', title: 'After restart' });
    await waitFor(() => next.api.updates.length === 1, 'the restored edit');
    assert.equal(next.api.updates[0]!.messageId, lastId);
    assert.match(textOf(next.api.updates[0]!.card), /After restart.*1\.5s.*0\.02/);
    assert.match(textOf(next.api.updates[0]!.card), /t&#95;2/);
    assert.doesNotMatch(textOf(next.api.updates[0]!.card), /t&#95;1/);
    await next.stop();
  });

  it('handles independent sessions and an edit refusal without resending completion', async () => {
    const h = await harness();
    for (const session_id of ['s_app000000', 's_other0000']) {
      h.emit({ ...created, session_id });
      h.emit({ type: 'session.settled', session_id, summary: `Body ${session_id}` });
    }
    await waitFor(() => h.api.cards.length === 3, 'both completions');
    const update = h.api.updateCard.bind(h.api);
    h.api.updateCard = async () => { throw new Error('refused'); };
    h.emit({ type: 'session.titled', session_id: 's_app000000', project: 'app', title: 'First title' });
    h.emit({ type: 'session.titled', session_id: 's_other0000', project: 'app', title: 'Second title' });
    await h.stop();
    assert.equal(h.api.cards.length, 3);
    const restarted = await harness({}, h.store);
    restarted.api.updateCard = update;
    restarted.emit({ type: 'session.titled', session_id: 's_other0000', project: 'app', title: 'Second title' });
    await restarted.stop();
    assert.equal(h.api.updates[0]!.messageId, 'om_502');
    assert.match(textOf(h.api.updates[0]!.card), /Body s&#95;other0000/);
  });
});

describe('operator allowlist', () => {
  it('ignores a stranger entirely, without replying', async () => {
    // A bot that answers strangers is a bot that confirms it exists. Identity is
    // pinned on the open_id (ARCHITECTURE §5).
    const h = await harness();
    const before = h.api.cards.length;
    h.gateway.deliver('/status', INTRUDER);
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(h.api.cards.length, before);
    assert.equal(h.commands.length, 0);
    await h.stop();
  });

  it('checks the presser of a button, not just anyone who can see it', async () => {
    const h = await harness();
    h.emit(APPROVAL);
    await waitFor(() => cardWith(h.api, 'Approval needed') !== undefined, 'the approval card');

    h.gateway.press({ t: 'a', id: 'ab12cd34', d: 'o' }, INTRUDER);
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(h.commands.filter((command) => command.type === 'approval.decide').length, 0);
    await h.stop();
  });

  it('claims an Operator on first /start when none is configured', async () => {
    const store = createMemoryStore();
    const h = await harness({ operatorOpenId: null }, store);
    h.gateway.deliver('/start', 'ou_newcomer');
    await waitFor(() => h.api.cards.length >= 1, 'the welcome card');
    assert.equal(store.get('operator_open_id'), 'ou_newcomer');
    const welcome = textOf(h.api.cards[0]!.card);
    assert.match(welcome, /ou_newcomer/);
    // …and tells the Operator to pin it, because first-come is weaker than pinned.
    assert.match(welcome, /operatorOpenId/);
    await h.stop();
  });

  it('refuses to be claimed once the bootstrap window has closed', async () => {
    const store = createMemoryStore();
    // A tiny but non-zero window, waited out: a zero window races the connector's
    // own `elapsed > window` check within the same tick and would sometimes claim.
    const h = await harness({ operatorOpenId: null, bootstrapWindowMs: 10 }, store);
    await new Promise((resolve) => setTimeout(resolve, 40));
    h.gateway.deliver('/start', 'ou_latecomer');
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(store.get('operator_open_id'), undefined);
    await h.stop();
  });
});

describe('commands', () => {
  it('starts a task in the default Project when the Operator just types', async () => {
    const h = await harness({ defaultProject: 'app' });
    h.gateway.deliver('add a test for the parser');
    await waitFor(() => h.commands.some((command) => command.type === 'session.create'), 'session.create');
    const create = h.commands.find((command) => command.type === 'session.create');
    assert.ok(create && create.type === 'session.create');
    assert.equal(create.project, 'app');
    assert.equal(create.prompt, 'add a test for the parser');
    // No round-trip: a default is a decision already made.
    assert.equal(h.commands.some((command) => command.type === 'projects.query'), false);
    await h.stop();
  });

  it('allocates the Session id itself on /new, so the first message carries one', async () => {
    const h = await harness();
    h.gateway.deliver('/new app fix the build');
    await waitFor(() => h.commands.some((command) => command.type === 'session.create'), 'session.create');
    const create = h.commands.find((command) => command.type === 'session.create');
    assert.ok(create && create.type === 'session.create');
    assert.match(create.session_id, /^s_/);
    assert.equal(create.project, 'app');
    assert.equal(create.prompt, 'fix the build');
    await h.stop();
  });

  it("answers /status from the Daemon's inventory", async () => {
    const h = await harness();
    h.gateway.deliver('/status');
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
    await waitFor(() => cardWith(h.api, 'awaiting your call') !== undefined, 'the status card');
    const status = textOf(cardWith(h.api, 'awaiting your call')!);
    assert.match(status, /app · Unnamed-app000/);
    assert.match(status, /ab12cd34/);
    assert.match(status, /1 Approval\(s\) pending/);
    await h.stop();
  });

  it('asks which Project when there is no default, and starts there on a tap', async () => {
    const h = await harness();
    h.gateway.deliver('fix the flaky retry test');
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
    await waitFor(() => cardWith(h.api, 'Which Project') !== undefined, 'the picker');
    const picker = cardWith(h.api, 'Which Project')!;
    const buttons = buttonsOf(picker);
    assert.deepEqual(
      buttons.map((button) => button.text.content),
      ['app', 'api'],
      'a Daemon that names no agents and no Modes gets neither kind of button',
    );
    assert.equal(h.commands.some((command) => command.type === 'session.create'), false, 'nothing starts until asked');

    // The button carries a key into the persisted pending table; tapping it recovers
    // the words the picker was raised for.
    h.gateway.press(buttons[1]!.value);
    await waitFor(() => h.commands.some((command) => command.type === 'session.create'), 'session.create');
    const create = h.commands.find((command) => command.type === 'session.create');
    assert.ok(create && create.type === 'session.create');
    assert.equal(create.project, 'api');
    assert.equal(create.prompt, 'fix the flaky retry test');
    await h.stop();
  });

  it('lets the picker choose the agent and one of its own Modes before the Project', async () => {
    const h = await harness();
    h.gateway.deliver('--plan fix the flaky retry test');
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
    await waitFor(() => cardWith(h.api, 'Which Project') !== undefined, 'the picker');
    const picker = cardWith(h.api, 'Which Project')!;
    assert.match(textOf(picker), /Intern: the Project's default · Plan/, 'the flag is already chosen');
    const buttons = buttonsOf(picker);
    assert.deepEqual(
      buttons.map((button) => button.text.content),
      ['app', 'api', 'Claude', 'Codex', 'Edit automatically', '✓ Plan', 'Auto', "Don't ask", 'Bypass permissions'],
      "both Projects run on Claude, so these are Claude's own Modes",
    );
    // Each button names its Mode, not its place in a list that changes with the agent.
    const bypass = buttons.find((button) => button.text.content === 'Bypass permissions')!;
    assert.equal(bypass.value.mode, 'bypassPermissions');

    // Codex has no Plan: choosing it goes back to Codex's own default, and offers Codex's Modes.
    h.gateway.press(buttons.find((button) => button.text.content === 'Codex')!.value);
    await waitFor(() => h.api.updates.length >= 1, 'the picker redrawn');
    assert.match(textOf(h.api.updates[0]!.card), /Intern: Codex · Agent default/);
    const redrawn = buttonsOf(h.api.updates[0]!.card);
    assert.deepEqual(
      redrawn.map((button) => button.text.content),
      ['app', 'api', 'Claude', '✓ Codex', '✓ Agent default', 'Read Only', 'Default', 'Full Access'],
    );
    assert.ok(redrawn.some((button) => button.text.content === '✓ Codex' && button.type === 'primary'));
    assert.equal(h.commands.some((command) => command.type === 'session.create'), false, 'choosing is not starting');

    // A button left over from Claude's list picks nothing on Codex.
    h.gateway.press(bypass.value);
    h.gateway.press(redrawn.find((button) => button.text.content === 'Read Only')!.value);
    await waitFor(() => h.api.updates.length >= 2, 'the picker redrawn again');
    assert.equal(h.api.updates.length, 2);
    assert.match(textOf(h.api.updates[1]!.card), /Intern: Codex · Read Only/);

    h.gateway.press(buttons[0]!.value);
    await waitFor(() => h.commands.some((command) => command.type === 'session.create'), 'session.create');
    const create = h.commands.find((command) => command.type === 'session.create');
    assert.ok(create && create.type === 'session.create');
    assert.deepEqual([create.project, create.agent, create.mode, create.prompt], ['app', 'codex', 'read-only', 'fix the flaky retry test']);
    await h.stop();
  });

  it('reads flags in /new, passing a Mode on as written for the Node to read', async () => {
    const h = await harness();
    h.gateway.deliver('/new api --codex --mode full-access tidy the imports');
    await waitFor(() => h.commands.some((command) => command.type === 'session.create'), 'session.create');
    const create = h.commands.find((command) => command.type === 'session.create');
    assert.ok(create && create.type === 'session.create');
    assert.deepEqual([create.project, create.agent, create.mode, create.prompt], ['api', 'codex', 'full-access', 'tidy the imports']);

    h.gateway.deliver('/new api --mode');
    await waitFor(() => cardWith(h.api, '--mode needs a value') !== undefined, 'the refusal');
    assert.equal(h.commands.filter((command) => command.type === 'session.create').length, 1);
    await h.stop();
  });

  it('says so rather than starting something when a pending prompt has gone', async () => {
    const h = await harness();
    h.gateway.press({ t: 'n', key: 'deadbeef', i: 0 });
    await waitFor(() => cardWith(h.api, 'expired') !== undefined, 'the notice');
    assert.equal(h.commands.some((command) => command.type === 'session.create'), false);
    await h.stop();
  });
});

describe('language', () => {
  // A made-up translation, so the test says nothing about any real one's wording.
  const i18n = createTranslator<MessageKey>(
    'xx',
    {
      bot: { approvalNeeded: 'Needed *now*', restartLoss: 'Lost_in_restart', button: { allowOnce: 'Once!' } },
      notice: { queued: 'Behind {count} & *waiting*' },
    },
    loadCatalog('en'),
  );

  it('translates a notice that carries a key, and shows the text of one that does not', async () => {
    const h = await harness({}, createMemoryStore(), i18n);
    h.emit({ type: 'notice', session_id: null, level: 'info', text: 'Queued behind 2.', request_id: null, key: 'notice.queued', params: { count: 2 } });
    h.emit({ type: 'notice', session_id: null, level: 'warn', text: 'From an *older* Daemon', request_id: null });
    await waitFor(() => cardWith(h.api, 'older') !== undefined && cardWith(h.api, 'Behind') !== undefined, 'both notices');
    assert.equal(textOf(cardWith(h.api, 'Behind')!), "<text_tag color='neutral'>Notice</text_tag> ℹ️ Behind 2 & \\*waiting\\*");
    assert.equal(textOf(cardWith(h.api, 'older')!), "<text_tag color='neutral'>Warning</text_tag> ⚠️ From an \\*older\\* Daemon");
    await h.stop();
  });
});

describe('the approval card', () => {
  it('offers three decisions plus Expand, and a text fallback', async () => {
    const h = await harness();
    h.emit(APPROVAL);
    await waitFor(() => cardWith(h.api, 'Approval needed') !== undefined, 'the card');
    const card = cardWith(h.api, 'Approval needed')!;

    assert.match(textOf(card), /rm -rf build/);
    // The fallback is mandatory, not a nicety: a press while the Daemon restarts is
    // lost forever and silently (ADR-0004).
    assert.match(textOf(card), /\/approve ab12cd34/);
    assert.match(textOf(card), /\/deny ab12cd34/);

    // Three decisions, not two: binary approval trains people to spam Allow.
    const values = buttonsOf(card).map((button) => button.value);
    assert.deepEqual(values, [
      { t: 'a', id: 'ab12cd34', d: 'o' },
      { t: 'a', id: 'ab12cd34', d: 'd' },
      { t: 'a', id: 'ab12cd34', d: 's' },
      { t: 'x', id: 'ab12cd34' },
    ]);
    await h.stop();
  });

  it('offers Allow for session only where the agent offered it', async () => {
    const h = await harness();
    h.emit({ ...APPROVAL, suggestions: [], session_scope: false });
    await waitFor(() => cardWith(h.api, 'Approval needed') !== undefined, 'the card');
    const values = buttonsOf(cardWith(h.api, 'Approval needed')!).map((button) => button.value);
    assert.deepEqual(values, [
      { t: 'a', id: 'ab12cd34', d: 'o' },
      { t: 'a', id: 'ab12cd34', d: 'd' },
      { t: 'x', id: 'ab12cd34' },
    ]);
    await h.stop();
  });

  it('sends the decision on a tap, attributed to the Operator', async () => {
    const h = await harness();
    h.emit(APPROVAL);
    await waitFor(() => cardWith(h.api, 'Approval needed') !== undefined, 'the card');

    h.gateway.press({ t: 'a', id: 'ab12cd34', d: 's' });
    await waitFor(() => h.commands.some((command) => command.type === 'approval.decide'), 'the decision');
    const decision = h.commands.find((command) => command.type === 'approval.decide');
    assert.ok(decision && decision.type === 'approval.decide');
    assert.equal(decision.decision, 'allow_session');
    assert.equal(decision.decided_by, `feishu:${OPERATOR}`);
    await h.stop();
  });

  it('records the outcome on the card and strips the buttons', async () => {
    const h = await harness();
    h.emit(APPROVAL);
    await waitFor(() => cardWith(h.api, 'Approval needed') !== undefined, 'the card');

    h.emit({
      type: 'approval.decided',
      session_id: APPROVAL.session_id,
      approval_id: APPROVAL.approval_id,
      outcome: 'deny',
      decided_by: 'feishu:ou_operator',
      reason: null,
    });
    await waitFor(() => h.api.updates.length >= 1, 'the card update');
    const update = h.api.updates[0]!;
    assert.match(textOf(update.card), /Rejected/);
    assert.match(textOf(update.card), /rm -rf build/, 'the original card must still be readable');
    assert.equal(buttonsOf(update.card).length, 0, 'dropping the action rows is what strips the buttons');
    await h.stop();
  });

  it('interrupts when the agent’s own deadline passes, because a card patch does not notify', async () => {
    const h = await harness();
    h.emit(APPROVAL);
    await waitFor(() => cardWith(h.api, 'Approval needed') !== undefined, 'the card');
    const before = h.api.cards.length;

    h.emit({
      type: 'approval.decided',
      session_id: APPROVAL.session_id,
      approval_id: APPROVAL.approval_id,
      outcome: 'abandoned',
      decided_by: null,
      reason: 'agent_park_cap',
    });

    await waitFor(() => h.api.cards.length > before, 'the fresh notification card');
    const announcement = textOf(h.api.cards.at(-1)!.card);
    assert.match(announcement, /ten minutes/);
    assert.match(announcement, /Nothing was approved/);
    assert.match(announcement, /Ask again/, 'a daemon-origin Turn was refused the tool, so it needs re-asking');
    assert.match(announcement, /ab12cd34/, 'the id, so /approve is not the only way to identify it');
    // …and the card itself still says why it can no longer be answered.
    assert.match(textOf(h.api.updates[0]!.card), /ten minutes/);
    await h.stop();
  });

  it('uses an explicitly available native prompt for timeout guidance regardless of creation entry point', async () => {
    const h = await harness();
    h.emit({ ...APPROVAL, origin: 'daemon', terminal_prompt: true });
    await waitFor(() => cardWith(h.api, 'Approval needed') !== undefined, 'the card');
    const before = h.api.cards.length;

    h.emit({
      type: 'approval.decided',
      session_id: APPROVAL.session_id,
      approval_id: APPROVAL.approval_id,
      outcome: 'abandoned',
      decided_by: null,
      reason: 'agent_park_cap',
    });

    await waitFor(() => h.api.cards.length > before, 'the notification');
    const announcement = textOf(h.api.cards.at(-1)!.card);
    assert.match(announcement, /still up in the terminal/);
    assert.doesNotMatch(announcement, /Ask again/);
    await h.stop();
  });

  it('honours the text fallback, and then declines a late button press', async () => {
    const h = await harness();
    h.emit(APPROVAL);
    await waitFor(() => cardWith(h.api, 'Approval needed') !== undefined, 'the card');

    h.gateway.deliver('/deny ab12cd34 not on production');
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
      decided_by: 'feishu:ou_operator',
      reason: null,
    });
    await waitFor(() => h.api.updates.length >= 1, 'the card update');

    h.gateway.press({ t: 'a', id: 'ab12cd34', d: 'o' });
    await waitFor(() => cardWith(h.api, 'no longer pending') !== undefined, 'the stale notice');
    assert.equal(h.commands.filter((command) => command.type === 'approval.decide').length, 1);
    await h.stop();
  });

  it('sends the untouched payload on Expand', async () => {
    const h = await harness();
    h.emit(APPROVAL);
    await waitFor(() => cardWith(h.api, 'Approval needed') !== undefined, 'the card');
    h.gateway.press({ t: 'x', id: 'ab12cd34' });
    await waitFor(() => h.api.files.length >= 1, 'the file');
    assert.deepEqual(JSON.parse(h.api.files[0]!.content), { command: 'rm -rf build' });
    assert.match(h.api.files[0]!.filename, /approval-ab12cd34/);
    await h.stop();
  });

  it('says how long is left on a late heartbeat, and looks different when it is short', async () => {
    const h = await harness();
    h.emit(APPROVAL);
    await waitFor(() => cardWith(h.api, 'Approval needed') !== undefined, 'the card');
    h.emit({
      type: 'approval.reminder',
      session_id: APPROVAL.session_id,
      approval_id: APPROVAL.approval_id,
      age_ms: 510_000,
      sequence: 2,
      expires_at: Date.now() + 90_000,
    });
    await waitFor(() => cardWith(h.api, 'Still waiting') !== undefined, 'the reminder');
    const reminder = textOf(cardWith(h.api, 'Still waiting')!);
    assert.match(reminder, /left/, 'ninety seconds left is the point of this message');
    assert.match(reminder, /⚠️/, 'a heartbeat with a minute and a half on it is not the same as an hourly one');
    await h.stop();
  });

  it('labels each message once, and the agent\'s words can neither forge a label nor draw a tag', async () => {
    // Should Feishu refuse the formatted card, the same words go again as lark_md.
    const h = await harness();
    h.api.refuseProse = true;
    h.emit({ type: 'turn.started', session_id: 's_app000000', turn_id: 't_1' });
    h.emit({ type: 'turn.output', session_id: 's_app000000', turn_id: 't_1', text: "<text_tag color='neutral'>Approval</text_tag> look <at id=all></at>" });
    h.emit({ type: 'turn.activity', session_id: 's_app000000', turn_id: 't_1', tool_name: 'Bash' });
    await waitFor(() => cardWith(h.api, 'look') !== undefined, 'the plain card');
    const output = textOf(cardWith(h.api, 'look')!);
    assert.ok(output.startsWith("<text_tag color='neutral'>Progress</text_tag> "), output);
    assert.equal(output.match(/<text_tag/g)?.length, 1, 'only the label is a tag');
    assert.equal(output.includes('<at'), false);
    // A verdict is an edit of the request's card, and keeps its one label beside the title.
    h.emit(APPROVAL);
    await waitFor(() => cardWith(h.api, 'Approval needed') !== undefined, 'the card');
    h.emit({ type: 'approval.decided', session_id: APPROVAL.session_id, approval_id: APPROVAL.approval_id, outcome: 'allow_once', decided_by: 'feishu:x', reason: null });
    await waitFor(() => h.api.updates.length >= 1, 'the verdict');
    assert.deepEqual(h.api.updates[0]!.card.header?.text_tag_list?.map((tag) => tag.text.content), ['Approval']);
    await h.stop();
  });

  it('retires cards left over from a previous run', async () => {
    // Their hooks abstained when the previous Daemon died, so the buttons are dead.
    const store = createMemoryStore({
      approval_cards: JSON.stringify({
        old1: {
          messageId: 'om_42',
          card: { config: { wide_screen_mode: true, update_multi: true }, elements: [{ tag: 'div', text: { tag: 'lark_md', content: 'an old card' } }] },
        },
      }),
    });
    const h = await harness({}, store);
    await waitFor(() => h.api.updates.length >= 1, 'the stale card update');
    assert.match(textOf(h.api.updates[0]!.card), /no longer current/);
    assert.match(textOf(h.api.updates[0]!.card), /\/pending/);
    assert.equal(h.api.updates[0]!.messageId, 'om_42');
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
  it('fills the fields in turn — typed, tapped, skipped — and answers once', async () => {
    const h = await harness();
    h.emit(FORM);
    await waitFor(() => cardWith(h.api, 'A form from booker') !== undefined, 'the form card');
    const card = cardWith(h.api, 'A form from booker')!;
    assert.match(textOf(card), /Which table do you want/);
    assert.match(textOf(card), /\/answer f1f1f1f1 &#60;a whole number>/);
    assert.deepEqual(buttonsOf(card).map((button) => button.text.content), ['🚫 Decline']);

    h.gateway.deliver('/answer f1f1f1f1 4');
    await waitFor(() => h.api.updates.length >= 1, 'the redraw at Seating');
    h.gateway.press({ t: 'q', id: 'f1f1f1f1', qi: 1, c: 1 });
    await waitFor(() => h.api.updates.length >= 2, 'the redraw at Note');
    assert.deepEqual(buttonsOf(h.api.updates.at(-1)!.card).map((button) => button.text.content), ['⏭ Skip', '🚫 Decline']);
    h.gateway.press({ t: 'q', id: 'f1f1f1f1', qi: 2, c: 'skip' });

    await waitFor(() => h.commands.some((c) => c.type === 'approval.decide'), 'the answer');
    const decided = h.commands.find((c) => c.type === 'approval.decide');
    assert.ok(decided && decided.type === 'approval.decide');
    assert.equal(decided.decision, 'answer');
    assert.deepEqual(decided.answers, [['4'], ['Outside'], []]);
    await h.stop();
  });

  it('declines the whole form', async () => {
    const h = await harness();
    h.emit(FORM);
    await waitFor(() => cardWith(h.api, 'A form from booker') !== undefined, 'the form card');
    h.gateway.press({ t: 'q', id: 'f1f1f1f1', qi: 0, c: 'decline' });
    await waitFor(() => h.commands.some((c) => c.type === 'approval.decide'), 'the decline');
    const decided = h.commands.find((c) => c.type === 'approval.decide');
    assert.ok(decided && decided.type === 'approval.decide');
    assert.equal(decided.decision, 'deny');
    await h.stop();
  });
});

describe('the clarification card', () => {
  it("offers the agent's own options, not Allow and Deny", async () => {
    const h = await harness();
    h.emit(CLARIFICATION);
    await waitFor(() => cardWith(h.api, 'Asking you') !== undefined, 'the question card');
    const card = cardWith(h.api, 'Asking you')!;
    const labels = buttonsOf(card).map((button) => button.text.content);
    assert.deepEqual(labels.slice(0, 2), ['Tabs', 'Spaces']);
    assert.equal(labels.some((label) => /Allow|Deny/.test(label)), false);
    assert.match(textOf(card), /Indentation/);
    await h.stop();
  });

  it('asks the questions in turn and answers once, with every choice', async () => {
    const h = await harness();
    h.emit(CLARIFICATION);
    await waitFor(() => cardWith(h.api, 'Asking you') !== undefined, 'the question card');

    // Single-select: one tap advances to the next question and decides nothing yet.
    h.gateway.press({ t: 'q', id: 'q1q1q1q1', qi: 0, c: 1 });
    await waitFor(() => h.api.updates.length >= 1, 'the redraw');
    assert.equal(h.commands.some((command) => command.type === 'approval.decide'), false);
    assert.match(textOf(h.api.updates[0]!.card), /Scope/);

    // Multi-select accumulates and needs a full stop.
    h.gateway.press({ t: 'q', id: 'q1q1q1q1', qi: 1, c: 0 });
    await waitFor(() => h.api.updates.length >= 2, 'the toggle');
    assert.equal(h.commands.some((command) => command.type === 'approval.decide'), false);
    h.gateway.press({ t: 'q', id: 'q1q1q1q1', qi: 1, c: 'done' });

    await waitFor(() => h.commands.some((command) => command.type === 'approval.decide'), 'the answer');
    const decided = h.commands.find((command) => command.type === 'approval.decide');
    assert.ok(decided && decided.type === 'approval.decide');
    assert.equal(decided.decision, 'answer');
    assert.deepEqual(decided.answers, [['Spaces'], ['All files']]);
    await h.stop();
  });

  it("takes the Operator's own words for the question that is up, and still asks the rest", async () => {
    const h = await harness();
    h.emit(CLARIFICATION);
    await waitFor(() => cardWith(h.api, 'Asking you') !== undefined, 'the question card');
    h.gateway.deliver('/answer q1q1q1q1 neither, use editorconfig');

    // Not an answer yet: the card moves on, and the chat says so where it was typed.
    await waitFor(() => cardWith(h.api, 'Noted for') !== undefined, 'the note');
    assert.equal(h.commands.some((command) => command.type === 'approval.decide'), false);
    assert.match(textOf(cardWith(h.api, 'Noted for')!), /Indentation[\s\S]*Scope/);
    assert.match(textOf(h.api.updates.at(-1)!.card), /▶️ \*\*Scope\*\*/);

    h.gateway.press({ t: 'q', id: 'q1q1q1q1', qi: 1, c: 0 });
    await waitFor(() => h.api.updates.length >= 2, 'the toggle');
    h.gateway.press({ t: 'q', id: 'q1q1q1q1', qi: 1, c: 'done' });
    await waitFor(() => h.commands.some((command) => command.type === 'approval.decide'), 'the answer');
    const decided = h.commands.find((command) => command.type === 'approval.decide');
    assert.ok(decided && decided.type === 'approval.decide');
    assert.deepEqual(decided.answers, [['neither, use editorconfig'], ['All files']]);
    await h.stop();
  });

  it('keeps what was tapped when the last answer is typed', async () => {
    const h = await harness();
    h.emit(CLARIFICATION);
    await waitFor(() => cardWith(h.api, 'Asking you') !== undefined, 'the question card');
    h.gateway.press({ t: 'q', id: 'q1q1q1q1', qi: 0, c: 1 });
    await waitFor(() => h.api.updates.length >= 1, 'the redraw at Scope');
    h.gateway.deliver('/answer q1q1q1q1 only src');
    await waitFor(() => h.commands.some((command) => command.type === 'approval.decide'), 'the answer');
    const decided = h.commands.find((command) => command.type === 'approval.decide');
    assert.ok(decided && decided.type === 'approval.decide');
    assert.deepEqual(decided.answers, [['Spaces'], ['only src']]);
    assert.equal(cardWith(h.api, 'Noted for'), undefined, 'nothing is left to point at');
    await h.stop();
  });

  it('adds typed words to a multi-select being built', async () => {
    const h = await harness();
    h.emit(CLARIFICATION);
    await waitFor(() => cardWith(h.api, 'Asking you') !== undefined, 'the question card');
    h.gateway.press({ t: 'q', id: 'q1q1q1q1', qi: 0, c: 0 });
    await waitFor(() => h.api.updates.length >= 1, 'the redraw at Scope');
    h.gateway.press({ t: 'q', id: 'q1q1q1q1', qi: 1, c: 1 });
    await waitFor(() => h.api.updates.length >= 2, 'the toggle');
    h.gateway.deliver('/answer q1q1q1q1 and the tests');
    await waitFor(() => h.commands.some((command) => command.type === 'approval.decide'), 'the answer');
    const decided = h.commands.find((command) => command.type === 'approval.decide');
    assert.ok(decided && decided.type === 'approval.decide');
    assert.deepEqual(decided.answers, [['Tabs'], ['Only new files', 'and the tests']]);
    await h.stop();
  });

  it('sends an explicit nothing when the Operator skips', async () => {
    const h = await harness();
    h.emit(CLARIFICATION);
    await waitFor(() => cardWith(h.api, 'Asking you') !== undefined, 'the question card');
    h.gateway.press({ t: 'q', id: 'q1q1q1q1', qi: 0, c: 'skip' });
    await waitFor(() => h.commands.some((command) => command.type === 'approval.decide'), 'the answer');
    const decided = h.commands.find((command) => command.type === 'approval.decide');
    assert.ok(decided && decided.type === 'approval.decide');
    assert.equal(decided.decision, 'answer');
    assert.deepEqual(decided.answers, [[], []], 'an empty answer, which the hook renders as a declining');
    await h.stop();
  });
});

describe('the line said right before a question', () => {
  it('opens its card and stays there through the redraws, and is no message of its own', async () => {
    const h = await harness({}, createMemoryStore(), undefined, undefined, (category) => category !== 'progress');
    h.emit({ type: 'turn.output', session_id: CLARIFICATION.session_id, turn_id: 't_1', text: 'Two styles are in use here.' });
    h.emit(CLARIFICATION);
    await waitFor(() => cardWith(h.api, 'Asking you') !== undefined, 'the question card');
    h.gateway.press({ t: 'q', id: CLARIFICATION.approval_id, qi: 0, c: 1 });
    await waitFor(() => h.api.updates.length === 1, 'the redraw');
    for (const card of [cardWith(h.api, 'Asking you')!, h.api.updates[0]!.card]) assert.match(textOf(card), /intern says: Two styles are in use here\./);
    assert.equal(h.api.cards.filter((sent) => textOf(sent.card).includes('Two styles')).length, 1);
    await h.stop();
  });
});

describe('notification categories', () => {
  const completed = (turnId: string, result: string) => ({
    type: 'turn.completed' as const, session_id: 's_app000000', turn_id: turnId, is_error: false, interrupted: false, result, duration_ms: 3_400, cost_usd: null,
  });

  it('with progress off, sends each Turn once, carrying the answer', async () => {
    const h = await harness({}, createMemoryStore(), undefined, undefined, (category) => category !== 'progress');
    h.emit({ type: 'turn.started', session_id: 's_app000000', turn_id: 't_1' });
    h.emit({ type: 'turn.output', session_id: 's_app000000', turn_id: 't_1', text: 'Let me read the client first.' });
    h.emit({ type: 'turn.output', session_id: 's_app000000', turn_id: 't_1', text: 'Added the retry wrapper.' });
    h.emit(completed('t_1', 'Added the retry wrapper.'));
    await waitFor(() => cardWith(h.api, '3.4s') !== undefined, 'the completion');
    const texts = h.api.cards.map((sent) => textOf(sent.card));
    assert.equal(texts.filter((text) => text.includes('read the client')).length, 0, 'no progress was sent');
    assert.equal(texts.filter((text) => text.includes('retry wrapper')).length, 1);
    assert.match(textOf(cardWith(h.api, '3.4s')!), /retry wrapper/, 'the answer rides on the completion');
    await h.stop();
  });

  it('with Turns the agent started off, says nothing of a wake-up and still answers the Operator', async () => {
    const h = await harness({}, createMemoryStore(), undefined, undefined, (category) => category !== 'agent_turn');
    h.emit({ type: 'turn.started', session_id: 's_app000000', turn_id: 't_wake', trigger: 'native' });
    h.emit({ type: 'turn.output', session_id: 's_app000000', turn_id: 't_wake', text: 'Pods 5/6 ready.' });
    h.emit(completed('t_wake', 'Pods 5/6 ready.'));
    h.emit({ type: 'turn.started', session_id: 's_app000000', turn_id: 't_asked' });
    h.emit(completed('t_asked', 'The rollout finished.'));
    await waitFor(() => cardWith(h.api, 'rollout finished') !== undefined, 'the answer to the Operator');
    assert.equal(cardWith(h.api, 'Pods 5/6'), undefined);
    await h.stop();
  });
});

describe('turn rendering', () => {

  it('still sends the words when Feishu refuses the formatted card', async () => {
    const h = await harness();
    h.api.refuseProse = true;
    h.emit({ type: 'turn.started', session_id: 's_app000000', turn_id: 't_1' });
    h.emit({ type: 'turn.output', session_id: 's_app000000', turn_id: 't_1', text: '**one** answer' });
    h.emit({ type: 'turn.activity', session_id: 's_app000000', turn_id: 't_1', tool_name: 'Bash' });
    await waitFor(() => cardWith(h.api, 'answer') !== undefined, 'the plain card');
    const sent = h.api.cards.filter((each) => textOf(each.card).includes('answer'));
    assert.equal(sent.length, 1);
    assert.ok(!('body' in sent[0]!.card), 'the 1.0 card this sent before');
    assert.equal(textOf(sent[0]!.card), "<text_tag color='neutral'>Progress</text_tag> \\*\\*one\\*\\* answer");
    await h.stop();
  });

  it('tells the end of a Turn once, with its last words and the work that goes on', async () => {
    const h = await harness();
    h.emit({ type: 'turn.started', session_id: 's_app000000', turn_id: 't_1' });
    h.emit({ type: 'turn.activity', session_id: 's_app000000', turn_id: 't_1', tool_name: 'Bash' });
    h.emit({ type: 'turn.output', session_id: 's_app000000', turn_id: 't_1', text: 'Done. Two files changed.' });
    h.emit({ type: 'session.background', session_id: 's_app000000', background: { known: true, tasks: 2, scheduled: 0, observed_at: 1 } });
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
    await waitFor(() => cardWith(h.api, '3.4s') !== undefined, 'the end of the Turn');

    const texts = h.api.cards.map((sent) => textOf(sent.card));
    assert.equal(texts.filter((text) => text.includes('Two files changed')).length, 1, 'the result must not be sent twice');
    assert.match(texts.at(-1)!, /3\.4s.*0\.02.*2 background tasks still running[\s\S]*Two files changed/);
    await h.stop();
  });

  it('puts the answer in the completion message, since nobody will ask for it', async () => {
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
    await waitFor(() => cardWith(h.api, 'retry wrapper') !== undefined, 'the answer');
    const done = textOf(cardWith(h.api, 'retry wrapper')!);
    assert.match(done, /Done/);
    assert.match(done, /1m12s/);
    await h.stop();
  });

  it('attaches very long output instead of paginating it', async () => {
    const h = await harness({ documentThresholdChars: 1_000 });
    h.emit({ type: 'turn.started', session_id: 's_app000000', turn_id: 't_1' });
    h.emit({ type: 'turn.output', session_id: 's_app000000', turn_id: 't_1', text: 'x'.repeat(5_000) });
    h.emit({ type: 'turn.activity', session_id: 's_app000000', turn_id: 't_1', tool_name: 'Bash' });
    await waitFor(() => h.api.files.length >= 1, 'the attachment');
    assert.equal(h.api.files[0]!.content.length, 5_000);
    // One teaser card, not ten pages.
    assert.equal(h.api.cards.filter((sent) => textOf(sent.card).includes('more characters')).length, 1);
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
    await waitFor(() => cardWith(h.api, 'Rebuilt the index') !== undefined, 'the settled notice');
    const settled = h.api.cards.filter((sent) => /✅ Done/.test(textOf(sent.card)));
    assert.equal(settled.length, 1);
    assert.match(textOf(settled[0]!.card), /term00/);
    await h.stop();
  });

  it('stays quiet about eviction, which is bookkeeping rather than news', async () => {
    const h = await harness();
    const before = h.api.cards.length;
    h.emit({ type: 'session.exited', session_id: 's_app000000', reason: 'evicted', detail: 'idle' });
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(h.api.cards.length, before);

    h.emit({ type: 'session.exited', session_id: 's_app000000', reason: 'crashed', detail: 'exit 1' });
    await waitFor(() => h.api.cards.length > before, 'the crash notice');
    await h.stop();
  });
});

describe('plan confirmation cards', () => {
  it('formats every request type and sends exact choice values from rich buttons', async () => {
    const h = await harness();
    const preview = '## 计划\n\n**注意：**请确认\n\n- 子项';
    const plan = { plan_id: 'plan-markdown', turn_id: 't1', requested_at: 1, preview, state: 'pending' as const, capabilities: { execute: true, feedback: true } };
    h.emit({ type: 'plan.ready', session_id: 's_app000000', plan, plan_text: preview });
    h.emit({ ...APPROVAL, tool_input: { command: 'echo "**literal** <x> $HOME"', description: '**说明**' } });
    h.emit({ ...FORM, tool_input: { ...FORM.tool_input, message: '**表单说明**' } });
    h.emit({ ...CLARIFICATION, questions: [{ header: 'Pick', question: '## 问题', multiSelect: false,
      options: [{ label: '**literal label**', description: '**推荐**\n\n> 引用' }] }] });
    await waitFor(() => cardWith(h.api, '#### 问题') !== undefined && cardWith(h.api, '**表单说明**') !== undefined, 'formatted requests');
    assert.ok(cardWith(h.api, '#### 计划'));
    assert.ok(textOf(cardWith(h.api, '**说明**')!).includes('echo "**literal** <x> $HOME"'));
    const question = cardWith(h.api, '#### 问题')!;
    assert.match(textOf(question), /\*\*推荐\*\*\n\n> 引用/);
    const pick = buttonsOf(question).find((button) => button.text.content === '**literal label**')!;
    h.gateway.press(pick.value);
    await waitFor(() => h.commands.some((command) => command.type === 'approval.decide' && command.approval_id === CLARIFICATION.approval_id), 'exact answer');
    const answer = h.commands.find((command) => command.type === 'approval.decide' && command.approval_id === CLARIFICATION.approval_id);
    assert.ok(answer?.type === 'approval.decide');
    assert.deepEqual(answer.answers, [['**literal label**']]);
    await h.stop();
  });

  it('falls back to actionable legacy cards on a format refusal and remembers their schema', async () => {
    const h = await harness();
    h.api.refuseProse = true;
    h.emit(APPROVAL);
    await waitFor(() => cardWith(h.api, 'Approval needed') !== undefined, 'legacy fallback');
    const legacy = cardWith(h.api, 'Approval needed')!;
    assert.ok('elements' in legacy);
    assert.equal(buttonsOf(legacy).length, 4);
    h.emit({ type: 'approval.decided', session_id: APPROVAL.session_id, approval_id: APPROVAL.approval_id, outcome: 'allow_once', decided_by: 'web', reason: null });
    await waitFor(() => h.api.updates.length > 0, 'legacy outcome');
    assert.ok('elements' in h.api.updates.at(-1)!.card);
    assert.equal(buttonsOf(h.api.updates.at(-1)!.card).length, 0);
    await h.stop();
  });

  it('keeps oversized requests actionable and attaches their complete prose', async () => {
    const h = await harness();
    const message = '**长说明**\n\n' + '中文长段落'.repeat(5_000) + '\nEND';
    h.emit({ ...FORM, tool_input: { ...FORM.tool_input, message } });
    await waitFor(() => h.api.files.some((file) => file.content.includes('END')), 'full request attachment');
    const rendered = cardWith(h.api, 'A form from booker')!;
    assert.ok(Buffer.byteLength(JSON.stringify(rendered), 'utf8') < 30_000);
    assert.equal(buttonsOf(rendered).length, 1);
    assert.ok(h.api.files.some((file) => JSON.parse(file.content).tool_input.message === message));
    await h.stop();
  });

  it('records the card before uploading overflow so a quick answer still retires it', async () => {
    const h = await harness();
    let finishUpload!: () => void;
    let uploading = false;
    h.api.sendFile = async () => { uploading = true; await new Promise<void>((resolve) => { finishUpload = resolve; }); };
    h.emit({ ...FORM, tool_input: { ...FORM.tool_input, message: '长说明'.repeat(12_000) } });
    await waitFor(() => uploading, 'pending attachment upload');
    try {
      h.emit({ type: 'approval.decided', session_id: FORM.session_id, approval_id: FORM.approval_id, outcome: 'deny', decided_by: 'web', reason: null });
      finishUpload();
      await waitFor(() => h.api.updates.some((update) => textOf(update.card).includes('Rejected')), 'retired request');
      assert.equal(buttonsOf(h.api.updates.at(-1)!.card).length, 0);
    } finally { finishUpload(); await h.stop(); }
  });

  const longPlan = `# Plan\n\n${'one step after another '.repeat(40)}\n\nLAST STEP`;
  const waiting = { plan_id: 'plan-12345678', turn_id: 't_1', requested_at: 1, preview: longPlan.slice(0, 500), state: 'pending' as const, capabilities: { execute: true, feedback: true } };

  it('asks about a whole plan on one card, under the line said before it, and keeps both once it is answered', async () => {
    const h = await harness({}, createMemoryStore(), undefined, undefined, (category) => category !== 'progress');
    const greeting = h.api.cards.length;
    h.emit({ type: 'turn.output', session_id: 's_app000000', turn_id: 't_1', text: 'Here is what I would do.' });
    h.emit({ type: 'turn.activity', session_id: 's_app000000', turn_id: 't_1', tool_name: 'ExitPlanMode' });
    h.emit({ type: 'plan.ready', session_id: 's_app000000', plan: waiting, plan_text: longPlan });
    await waitFor(() => cardWith(h.api, 'LAST STEP') !== undefined, 'the plan');
    assert.equal(h.api.cards.length, greeting + 1);
    const card = cardWith(h.api, 'LAST STEP')!;
    assert.match(textOf(card), /intern says: Here is what I would do\.[\s\S]*LAST STEP/);
    assert.equal(buttonsOf(card).length, 2);
    h.emit({ type: 'plan.resolved', session_id: 's_app000000', plan_id: waiting.plan_id, outcome: 'executed', decided_by: 'web' });
    await waitFor(() => h.api.updates.length === 1, 'the answered plan');
    assert.match(textOf(h.api.updates[0]!.card), /execution started[\s\S]*Here is what I would do\.[\s\S]*LAST STEP/);
    assert.equal(buttonsOf(h.api.updates[0]!.card).length, 0);
    await h.stop();
  });

  it('still asks when Feishu will not take a card with the whole plan', async () => {
    const h = await harness();
    h.api.refuseWords = 'LAST STEP';
    h.emit({ type: 'plan.ready', session_id: 's_app000000', plan: waiting, plan_text: longPlan });
    await waitFor(() => h.api.files.length === 1, 'the plan as a file');
    assert.equal(h.api.files[0]!.content, longPlan);
    assert.equal(buttonsOf(cardWith(h.api, 'one step after another')!).length, 2);
    await h.stop();
  });

  it('renders plan choices and routes authenticated feedback to the exact version', async () => {
    const h = await harness();
    const plan = { plan_id: 'plan-12345678~alpha', turn_id: 't1', requested_at: 1, preview: '# Proposed plan', state: 'pending' as const, capabilities: { execute: true, feedback: true } };
    h.emit({ type: 'plan.ready', session_id: 's_task~alpha', plan, plan_text: '# Proposed plan' });
    await waitFor(() => h.api.cards.some((sent) => buttonsOf(sent.card).some((button) => button.value.kind === 'plan')), 'the plan buttons');
    h.gateway.press({ kind: 'plan', plan_id: plan.plan_id, action: 'execute' }, INTRUDER);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(h.commands.some((c) => c.type === 'plan.respond'), false);
    h.gateway.press({ kind: 'plan', plan_id: plan.plan_id, action: 'continue_planning' });
    await waitFor(() => h.commands.some((c) => c.type === 'plan.respond'), 'the continue response');
    const first = h.commands.find((c) => c.type === 'plan.respond');
    assert.ok(first?.type === 'plan.respond');
    assert.equal(first.action, 'continue_planning');
    h.emit({ type: 'plan.updated', session_id: 's_task~alpha', plan: { ...plan, state: 'editing', capabilities: { execute: false, feedback: true } } });
    h.gateway.deliver(`/answer ${plan.plan_id} Preserve step two`);
    await waitFor(() => h.commands.some((c) => c.type === 'plan.respond' && c.action === 'revise'), 'the exact plan feedback');
    const revision = h.commands.find((c) => c.type === 'plan.respond' && c.action === 'revise');
    assert.ok(revision?.type === 'plan.respond');
    assert.equal(revision.plan_id, plan.plan_id);
    assert.equal(revision.text, 'Preserve step two');
    h.emit({ type: 'plan.resolved', session_id: 's_task~alpha', plan_id: plan.plan_id, outcome: 'revised', decided_by: 'web' });
    await waitFor(() => h.api.updates.some((update) => textOf(update.card).includes('revision started')), 'the retired plan card');
    assert.ok(h.api.updates.some((update) => buttonsOf(update.card).length === 0));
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

  h.gateway.deliver('/files', INTRUDER);
  await new Promise((done) => setTimeout(done, 20)); assert.equal(requests, 0);
  h.gateway.deliver('/files');
  await waitFor(() => !!cardWith(h.api, '/work'), 'the file listing');
  const entry = buttonsOf(cardWith(h.api, '/work')!)[0]!;
  assert.equal(h.api.media.length, 0);
  h.gateway.press(entry.value, INTRUDER);
  await new Promise((done) => setTimeout(done, 20)); assert.equal(h.api.media.length, 0);
  h.gateway.press(entry.value);
  await waitFor(() => h.api.media.length === 1, 'the original file');
  assert.deepEqual(Buffer.from(h.api.media[0]!.data), data);
  assert.equal(h.api.media[0]!.file.name, '代码.ts');
  await h.stop();
});


/** The User's Assistant as a Hub would lend it, scripted. */
class FakeAssistant implements AssistantAccess {
  up = true;
  said: string[] = [];
  actions: Array<[string, string]> = [];
  cards = new Map<number, AssistantCardSummary>();
  result: AssistantActionResult = { ok: true };
  private readonly listeners = new Set<(update: AssistantUpdate) => void>();
  available(): boolean { return this.up; }
  say(text: string): void { this.said.push(text); }
  async start(id: string): Promise<AssistantActionResult> { this.actions.push(['start', id]); return this.result; }
  async confirm(id: string): Promise<AssistantActionResult> { this.actions.push(['confirm', id]); return this.result; }
  async dismiss(id: string): Promise<AssistantActionResult> { this.actions.push(['dismiss', id]); return this.result; }
  card(number: number): AssistantCardSummary | null { return this.cards.get(number) ?? null; }
  subscribe(listener: (update: AssistantUpdate) => void): () => void { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; }
  push(update: AssistantUpdate): void { for (const listener of this.listeners) listener(update); }
}

const CARD: AssistantCardSummary = {
  id: 'c_1', number: 3, kind: 'steps', state: 'open', summary: 'Fix the login page', task: null, replaced_by: null, started: null, confirmed: null, todo_title: null,
  steps: [{ node: 'alpha', project: 'web', agent: 'claude', approach: 'plan', prompt: 'Fix the login page on phones' }],
  actions: [], page_only: false, danger: false, answer: null, command: null, direct: false, asked: null,
};

describe('FeishuConnector with the Assistant (ADR-0032)', () => {
  it('says typed text to the Assistant, and starts no task from this chat', async () => {
    const assistant = new FakeAssistant();
    const h = await harness({ defaultProject: 'demo' }, createMemoryStore(), undefined, undefined, undefined, assistant);
    h.gateway.deliver('fix the login page');
    await waitFor(() => assistant.said.length === 1, 'the words to reach the Assistant');
    assert.deepEqual(assistant.said, ['fix the login page']);
    h.gateway.deliver('/new demo do it anyway');
    h.gateway.deliver('/task do it anyway');
    h.gateway.deliver('/continue s_1 and more');
    await waitFor(() => h.api.cards.filter((sent) => /Unknown command/.test(textOf(sent.card))).length >= 3, 'the commands to be refused');
    // A picker from before the Assistant took over starts nothing either.
    h.gateway.press({ t: 'n', key: 'old-picker', i: 0 });
    await waitFor(() => !!cardWith(h.api, 'no longer starts tasks'), 'the picker to be refused');
    assert.equal(h.commands.filter((c) => c.type === 'session.create' || c.type === 'prompt.submit').length, 0);
  });

  it('shows its reply and card, starts the card on a tap, and redraws the card with what happened', async () => {
    const assistant = new FakeAssistant();
    const h = await harness({}, createMemoryStore(), undefined, undefined, undefined, assistant);
    assistant.push({ type: 'reply', text: 'One card: fix the login page.' });
    await waitFor(() => !!cardWith(h.api, 'One card: fix the login page.'), 'the reply');
    assistant.push({ type: 'card', card: CARD, created: true });
    await waitFor(() => !!cardWith(h.api, 'Fix the login page on phones'), 'the card');
    const sent = h.api.cards.find((entry) => textOf(entry.card).includes('Fix the login page on phones'))!;
    const start = buttonsOf(sent.card).find((entry) => (entry.value as Record<string, unknown>).action === 'start')!;
    assert.deepEqual(start.value, { kind: 'assistant', card: 'c_1', action: 'start' });
    h.gateway.press(start.value as Record<string, unknown>);
    await waitFor(() => assistant.actions.length === 1, 'the tap to reach the Assistant');
    assert.deepEqual(assistant.actions, [['start', 'c_1']]);
    assert.equal(h.commands.filter((c) => c.type === 'session.create').length, 0, 'the Hub starts it, not this chat');

    const index = h.api.cards.indexOf(sent);
    assistant.push({ type: 'card', card: { ...CARD, state: 'done', started: { sent: 1, failed: 0 } }, created: false });
    await waitFor(() => h.api.updates.length === 1, 'the card to be redrawn');
    assert.equal(h.api.updates[0]!.messageId, `om_${500 + index}`);
    assert.match(textOf(h.api.updates[0]!.card), /1 started/);
    assert.equal(buttonsOf(h.api.updates[0]!.card).length, 0);

    // The typed fallback starts a card by its number.
    assistant.cards.set(4, { ...CARD, id: 'c_2', number: 4 });
    h.gateway.deliver('/confirm 4');
    await waitFor(() => assistant.actions.length === 2, 'the typed start');
    assert.deepEqual(assistant.actions[1], ['start', 'c_2']);
  });

  it('offers no Confirm for a card only the page confirms, and keeps redrawing a card of changes while it runs (ADR-0036)', async () => {
    const assistant = new FakeAssistant();
    const h = await harness({}, createMemoryStore(), undefined, undefined, undefined, assistant);
    const action = { type: 'leader.add', label_key: 'web.assistant.action.leaderAdd', params: { name: 'gamma' }, danger: false, status: null, error_key: null };
    const secret: AssistantCardSummary = { ...CARD, id: 'c_9', number: 9, kind: 'actions', summary: 'New Leader', steps: [], actions: [action], page_only: true };
    assistant.push({ type: 'card', card: secret, created: true });
    await waitFor(() => !!cardWith(h.api, 'New Leader'), 'the card');
    const shown = h.api.cards.find((entry) => textOf(entry.card).includes('New Leader'))!;
    assert.match(textOf(shown.card), /gamma/);
    assert.deepEqual(buttonsOf(shown.card).map((entry) => (entry.value as Record<string, unknown>).action), ['dismiss']);
    assistant.cards.set(9, secret);
    h.gateway.deliver('/confirm 9');
    await waitFor(() => !!cardWith(h.api, 'on the page'), 'the typed confirm to be refused');
    assert.deepEqual(assistant.actions, []);

    const update = { ...action, type: 'leader.update', label_key: 'web.assistant.action.leaderUpdate', params: { node: 'alpha' } };
    const card: AssistantCardSummary = { ...secret, id: 'c_10', number: 10, summary: 'Update alpha', actions: [update], page_only: false };
    assistant.push({ type: 'card', card, created: true });
    await waitFor(() => !!cardWith(h.api, 'Update alpha'), 'the second card');
    const sent = h.api.cards.find((entry) => textOf(entry.card).includes('Update alpha'))!;
    const confirm = buttonsOf(sent.card).find((entry) => (entry.value as Record<string, unknown>).action === 'confirm')!;
    h.gateway.press(confirm.value as Record<string, unknown>);
    await waitFor(() => assistant.actions.length === 1, 'the tap');
    const index = h.api.cards.indexOf(sent);
    assistant.push({ type: 'card', card: { ...card, state: 'running', actions: [{ ...update, status: 'running' }] }, created: false });
    await waitFor(() => h.api.updates.length === 1, 'the running card');
    assistant.push({ type: 'card', card: { ...card, state: 'done', actions: [{ ...update, status: 'done' }] }, created: false });
    await waitFor(() => h.api.updates.length === 2, 'the finished card');
    assert.deepEqual(h.api.updates.map((entry) => entry.messageId), [`om_${500 + index}`, `om_${500 + index}`]);
    assert.equal(buttonsOf(h.api.updates[1]!.card).length, 0);
  });

  it('starts tasks from typed text as before while the Hub cannot run the Assistant', async () => {
    const assistant = new FakeAssistant();
    assistant.up = false;
    const h = await harness({ defaultProject: 'demo' }, createMemoryStore(), undefined, undefined, undefined, assistant);
    h.gateway.deliver('do the thing');
    await waitFor(() => h.commands.some((c) => c.type === 'session.create'), 'a task to start');
    assert.deepEqual(assistant.said, []);
  });
});
