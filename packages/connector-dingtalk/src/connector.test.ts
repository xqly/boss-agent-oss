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
import type { DingTalkApi } from './api.js';
import type { DingTalkConfig } from './config.js';
import { DingTalkConnector } from './connector.js';
import type { DingTalkGateway, GatewayHandlers } from './gateway.js';
import type { ActionButton } from './render.js';

const OPERATOR = 'staff_op';
const INTRUDER = 'staff_intruder';

/**
 * A DingTalk transport that records instead of calling out.
 *
 * A markdown message and an ActionCard land in the same outbox: every visible
 * outcome on DingTalk is a message, since a robot cannot edit one it has already
 * sent. A markdown message simply has no buttons.
 */
class FakeDingTalkApi implements DingTalkApi {
  media: Array<{ file: FileInfo; data: Uint8Array }> = [];
  async sendMedia(_id: string | number, file: FileInfo, data: Uint8Array): Promise<'file'> { this.media.push({ file, data }); return 'file'; }

  sent: Array<{ title: string; text: string; buttons: ActionButton[] }> = [];

  async sendMarkdown(_staffId: string, title: string, text: string): Promise<void> {
    this.sent.push({ title, text, buttons: [] });
  }

  async sendActionCard(_staffId: string, card: { title: string; text: string; buttons: ActionButton[] }): Promise<void> {
    this.sent.push({ title: card.title, text: card.text, buttons: card.buttons });
  }

  async reach(): Promise<string> {
    return 'boss-robot';
  }
}

/** A gateway that hands the connector's own handlers back to the test to drive. */
class FakeGateway implements DingTalkGateway {
  constructor(private readonly handlers: GatewayHandlers) {}
  async start(): Promise<void> {}
  async stop(): Promise<void> {}
  deliver(text: string, staffId = OPERATOR): void {
    void this.handlers.onMessage({ staffId, text, nick: null });
  }
}

function config(overrides: Partial<DingTalkConfig> = {}): DingTalkConfig {
  return {
    clientId: 'ding_test',
    clientSecret: 'shh',
    clientSecretPath: null,
    robotCode: 'ding_test',
    operatorStaffId: OPERATOR,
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
  api: FakeDingTalkApi;
  gateway: FakeGateway;
  connector: DingTalkConnector;
  commands: ControlCommand[];
  emit: (value: Parameters<typeof event>[0]) => void;
  store: KeyValueStore;
  stop(): Promise<void>;
}

const running: DingTalkConnector[] = [];
after(async () => {
  for (const connector of running) await connector.stop().catch(() => {});
});

async function harness(overrides: Partial<DingTalkConfig> = {}, store = createMemoryStore(), i18n?: BossTranslator, files?: FileAccess, notifications?: NotificationFilter): Promise<Harness> {
  const api = new FakeDingTalkApi();
  const { daemon, upstream } = createLinkPair();
  const commands: ControlCommand[] = [];
  daemon.onMessage((message) => commands.push(message));
  let gateway!: FakeGateway;
  const connector = new DingTalkConnector({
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

type Sent = { title: string; text: string; buttons: ActionButton[] };

/** Title and body together: some copy the test cares about is the card's title. */
function textOf(sent: Sent): string {
  return `${sent.title}\n${sent.text}`;
}

function messageWith(api: FakeDingTalkApi, needle: string): Sent | undefined {
  return api.sent.find((sent) => textOf(sent).includes(needle));
}

/** The command a `dtmd://` button carries — what the client would send on a tap. */
function commandOf(button: ActionButton): string {
  const match = /content=(.+)$/.exec(button.url);
  assert.ok(match, `button ${button.title} is not a dtmd command: ${button.url}`);
  return decodeURIComponent(match[1]!);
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
        const messages = () => h.api.sent.map(textOf);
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
      await waitFor(() => messageWith(h.api, headline) !== undefined, 'the control picker');
      const buttons = messageWith(h.api, headline)!.buttons;
      assert.deepEqual(buttons.map(commandOf), [`/${action} s_managed001`, `/${action} s_native0001`]);
      h.gateway.deliver(commandOf(buttons[1]!));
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
    await waitFor(() => messageWith(h.api, 'Relayed prose') !== undefined, 'the relayed output');
    assert.match(messageWith(h.api, 'Relayed prose')!.text, /alpha/);
    const snapshot = {
      type: 'inventory.result' as const, request_id: 'snapshot', sessions: [],
      approvals: [{ ...APPROVAL, session_id: 's_task~alpha', approval_id: 'ab12cd34~alpha', project: 'alpha/app', requested_at: Date.now(), reminders_sent: 0 }],
    };
    h.emit(snapshot);
    await waitFor(() => h.api.sent.some((sent) => sent.buttons.some((button) => commandOf(button) === '/approve ab12cd34~alpha')), 'the restored card');
    h.emit(snapshot);
    h.emit({ type: 'notice', level: 'info', session_id: null, request_id: null, text: 'snapshot handled' });
    await waitFor(() => messageWith(h.api, 'snapshot handled') !== undefined, 'the repeated snapshot');
    assert.equal(h.api.sent.filter((sent) => sent.buttons.some((button) => commandOf(button) === '/approve ab12cd34~alpha')).length, 1);
    h.emit({ ...snapshot, approvals: [] });
    await waitFor(() => messageWith(h.api, 'can no longer be answered here') !== undefined, 'the retired card');
    h.gateway.deliver('/approve ab12cd34~alpha');
    await waitFor(() => messageWith(h.api, 'not pending') !== undefined, 'the old tap refusal');
    assert.equal(h.commands.some((c) => c.type === 'approval.decide'), false);
    await h.stop();
  });
});

describe('operator allowlist', () => {
  it('ignores a stranger entirely, without replying', async () => {
    const h = await harness();
    const before = h.api.sent.length;
    h.gateway.deliver('/status', INTRUDER);
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(h.api.sent.length, before);
    assert.equal(h.commands.length, 0);
    await h.stop();
  });

  it('checks who sent a command, not just anyone who can see the button', async () => {
    // A dtmd button is only a pre-filled message; a stranger can type the same text.
    // The staff id is what is checked, not the fact that a command arrived.
    const h = await harness();
    h.emit(APPROVAL);
    await waitFor(() => messageWith(h.api, 'Approval needed') !== undefined, 'the approval card');
    h.gateway.deliver('/approve ab12cd34', INTRUDER);
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(h.commands.filter((command) => command.type === 'approval.decide').length, 0);
    await h.stop();
  });

  it('claims an Operator on the first message when none is configured', async () => {
    const store = createMemoryStore();
    const h = await harness({ operatorStaffId: null }, store);
    h.gateway.deliver('hello there', 'staff_newcomer');
    await waitFor(() => h.api.sent.length >= 1, 'the welcome');
    assert.equal(store.get('operator_staff_id'), 'staff_newcomer');
    const welcome = textOf(h.api.sent[0]!);
    assert.match(welcome, /staff_newcomer/);
    assert.match(welcome, /operatorStaffId/);
    // The claiming message is not also run as a task.
    assert.equal(h.commands.some((command) => command.type === 'session.create'), false);
    await h.stop();
  });

  it('refuses to be claimed once the bootstrap window has closed', async () => {
    const store = createMemoryStore();
    const h = await harness({ operatorStaffId: null, bootstrapWindowMs: 10 }, store);
    await new Promise((resolve) => setTimeout(resolve, 40));
    h.gateway.deliver('hello there', 'staff_latecomer');
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(store.get('operator_staff_id'), undefined);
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
    assert.equal(h.commands.some((command) => command.type === 'projects.query'), false);
    await h.stop();
  });

  it('allocates the Session id itself on /new', async () => {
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

  it('reads flags in /new and bare text, and carries them through the picker', async () => {
    const h = await harness();
    h.gateway.deliver('/new api --codex --mode full-access tidy the imports');
    await waitFor(() => h.commands.some((command) => command.type === 'session.create'), 'session.create');
    const create = h.commands.find((command) => command.type === 'session.create');
    assert.ok(create && create.type === 'session.create');
    assert.deepEqual([create.project, create.agent, create.mode, create.prompt], ['api', 'codex', 'full-access', 'tidy the imports']);

    h.gateway.deliver('--accept-edits --claude fix the flaky retry test');
    await waitFor(() => h.commands.some((command) => command.type === 'projects.query'), 'projects.query');
    const query = h.commands.find((command) => command.type === 'projects.query')!;
    h.emit({
      type: 'projects.result',
      request_id: (query as Extract<ControlCommand, { type: 'projects.query' }>).request_id,
      projects: [
        { name: 'app', cwd: '/srv/app', description: null },
        { name: 'api', cwd: '/srv/api', description: null },
      ],
      modes: { claude: ['acceptEdits', 'plan', 'auto', 'dontAsk', 'bypassPermissions'] },
      mode_defaults: { claude: 'auto' },
    });
    await waitFor(() => messageWith(h.api, 'Which Project') !== undefined, 'the picker');
    const picker = messageWith(h.api, 'Which Project')!;
    assert.match(picker.text, /Intern: Claude · Edit automatically/, "the flag read as Claude's own Mode");
    h.gateway.deliver(commandOf(picker.buttons[0]!));
    await waitFor(() => h.commands.filter((command) => command.type === 'session.create').length === 2, 'the second session.create');
    const second = h.commands.filter((command) => command.type === 'session.create')[1];
    assert.ok(second && second.type === 'session.create');
    // As written: the Node reads it against the agent's own Modes, or refuses it.
    assert.deepEqual([second.project, second.agent, second.mode], ['app', 'claude', 'accept-edits']);

    h.gateway.deliver('/new api --mode');
    await waitFor(() => messageWith(h.api, 'needs a value') !== undefined, 'the refusal');
    assert.equal(h.commands.filter((command) => command.type === 'session.create').length, 2);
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
    await waitFor(() => messageWith(h.api, 'awaiting your call') !== undefined, 'the status message');
    const status = textOf(messageWith(h.api, 'awaiting your call')!);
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
    await waitFor(() => messageWith(h.api, 'Which Project') !== undefined, 'the picker');
    const picker = messageWith(h.api, 'Which Project')!;
    assert.deepEqual(picker.buttons.map((button) => button.title), ['app', 'api']);
    assert.equal(h.commands.some((command) => command.type === 'session.create'), false);

    // The button's dtmd command carries a key into the persisted pending table.
    h.gateway.deliver(commandOf(picker.buttons[1]!));
    await waitFor(() => h.commands.some((command) => command.type === 'session.create'), 'session.create');
    const create = h.commands.find((command) => command.type === 'session.create');
    assert.ok(create && create.type === 'session.create');
    assert.equal(create.project, 'api');
    assert.equal(create.prompt, 'fix the flaky retry test');
    await h.stop();
  });

  it('says so rather than starting something when a pending prompt has gone', async () => {
    const h = await harness();
    h.gateway.deliver('/proj deadbeef 0');
    await waitFor(() => messageWith(h.api, 'expired') !== undefined, 'the notice');
    assert.equal(h.commands.some((command) => command.type === 'session.create'), false);
    await h.stop();
  });
});

describe('language', () => {
  // A made-up translation, so the test says nothing about any real one's wording.
  const i18n = createTranslator<MessageKey>(
    'xx',
    {
      bot: { approvalNeeded: 'Needed *now*', button: { allowOnce: 'Once!' } },
      dingtalk: { restartLoss: 'Lost_in_restart' },
      notice: { queued: 'Behind {count} & *waiting*' },
    },
    loadCatalog('en'),
  );

  it("writes cards and buttons in the Operator's language, escaping the translation too", async () => {
    const h = await harness({}, createMemoryStore(), i18n);
    h.emit(APPROVAL);
    await waitFor(() => messageWith(h.api, 'Needed') !== undefined, 'the card');
    const card = messageWith(h.api, 'Needed')!;
    // The title is plain text, which markdown escaping must not touch.
    assert.equal(card.title, '[Approval] ⏸️ Needed *now*');
    assert.match(card.text, /_Answerable for about .*_ _Lost\\_in\\_restart_/);
    const buttons = card.buttons.map((button) => button.title);
    assert.deepEqual(buttons, ['✅ Once!', '⛔ Reject', '🔓 Approve for this intern', '🔍 Expand'], 'untranslated keys fall back to English');
    // The command a button sends is never translated: it is what the Connector parses.
    assert.equal(commandOf(card.buttons[0]!), '/approve ab12cd34');
    await h.stop();
  });

  it('translates a notice that carries a key, and shows the text of one that does not', async () => {
    const h = await harness({}, createMemoryStore(), i18n);
    h.emit({ type: 'notice', session_id: null, level: 'info', text: 'Queued behind 2.', request_id: null, key: 'notice.queued', params: { count: 2 } });
    h.emit({ type: 'notice', session_id: null, level: 'warn', text: 'From an *older* Daemon', request_id: null });
    await waitFor(() => messageWith(h.api, 'older') !== undefined && messageWith(h.api, 'Behind') !== undefined, 'both notices');
    assert.equal(messageWith(h.api, 'Behind')!.text, '[Notice] ℹ️ Behind 2 & \\*waiting\\*');
    assert.equal(messageWith(h.api, 'older')!.text, '[Warning] ⚠️ From an \\*older\\* Daemon');
    await h.stop();
  });
});

describe('the approval card', () => {
  it('offers three decisions plus Expand, and a text fallback', async () => {
    const h = await harness();
    h.emit(APPROVAL);
    await waitFor(() => messageWith(h.api, 'Approval needed') !== undefined, 'the card');
    const card = messageWith(h.api, 'Approval needed')!;

    assert.match(textOf(card), /rm -rf build/);
    // The fallback is mandatory: a tap while the Daemon restarts is lost silently.
    assert.match(textOf(card), /\/approve ab12cd34/);
    assert.match(textOf(card), /\/deny ab12cd34/);

    // Each button is a dtmd command. Three decisions, not two.
    assert.deepEqual(card.buttons.map(commandOf), ['/approve ab12cd34', '/deny ab12cd34', '/allow ab12cd34', '/expand ab12cd34']);
    await h.stop();
  });

  it('offers Allow for session only where the agent offered it, and refuses /allow otherwise', async () => {
    const h = await harness();
    h.emit({ ...APPROVAL, suggestions: [], session_scope: false });
    await waitFor(() => messageWith(h.api, 'Approval needed') !== undefined, 'the card');
    const card = messageWith(h.api, 'Approval needed')!;
    assert.deepEqual(card.buttons.map(commandOf), ['/approve ab12cd34', '/deny ab12cd34', '/expand ab12cd34']);

    h.gateway.deliver('/allow ab12cd34');
    await waitFor(() => messageWith(h.api, 'cannot be approved for the whole internship') !== undefined, 'the refusal');
    assert.equal(h.commands.some((command) => command.type === 'approval.decide'), false, 'not quietly made into once');
    await h.stop();
  });

  it('sends the decision on a tap, attributed to the Operator', async () => {
    const h = await harness();
    h.emit(APPROVAL);
    await waitFor(() => messageWith(h.api, 'Approval needed') !== undefined, 'the card');
    const card = messageWith(h.api, 'Approval needed')!;

    h.gateway.deliver(commandOf(card.buttons[2]!)); // Allow for this Session
    await waitFor(() => h.commands.some((command) => command.type === 'approval.decide'), 'the decision');
    const decision = h.commands.find((command) => command.type === 'approval.decide');
    assert.ok(decision && decision.type === 'approval.decide');
    assert.equal(decision.decision, 'allow_session');
    assert.equal(decision.decided_by, `dingtalk:${OPERATOR}`);
    await h.stop();
  });

  it('confirms the outcome as a follow-up, since a card cannot be rewritten', async () => {
    const h = await harness();
    h.emit(APPROVAL);
    await waitFor(() => messageWith(h.api, 'Approval needed') !== undefined, 'the card');
    const before = h.api.sent.length;

    h.emit({
      type: 'approval.decided',
      session_id: APPROVAL.session_id,
      approval_id: APPROVAL.approval_id,
      outcome: 'deny',
      decided_by: 'dingtalk:staff_op',
      reason: null,
    });
    await waitFor(() => h.api.sent.length > before, 'the verdict message');
    const verdict = textOf(h.api.sent.at(-1)!);
    assert.match(verdict, /Rejected/);
    assert.match(verdict, /ab12cd34/);
    await h.stop();
  });

  it('says the agent’s own deadline passed, and what to do about it', async () => {
    const h = await harness();
    h.emit(APPROVAL);
    await waitFor(() => messageWith(h.api, 'Approval needed') !== undefined, 'the card');
    h.emit({
      type: 'approval.decided',
      session_id: APPROVAL.session_id,
      approval_id: APPROVAL.approval_id,
      outcome: 'abandoned',
      decided_by: null,
      reason: 'agent_park_cap',
    });
    await waitFor(() => messageWith(h.api, 'Ran out of time') !== undefined, 'the announcement');
    const announcement = textOf(messageWith(h.api, 'Ran out of time')!);
    assert.match(announcement, /ten minutes/);
    assert.match(announcement, /Nothing was approved/);
    assert.match(announcement, /Ask again/, 'a daemon-origin Turn was refused the tool, so it needs re-asking');
    assert.match(announcement, /ab12cd34/);
    await h.stop();
  });

  it('still says how a timed-out request ended when reminders are switched off', async () => {
    // A robot cannot edit the card, so this follow-up is the only verdict there is.
    const h = await harness({}, createMemoryStore(), undefined, undefined, (category) => category !== 'reminder');
    h.emit(APPROVAL);
    await waitFor(() => messageWith(h.api, 'Approval needed') !== undefined, 'the card');
    const before = h.api.sent.length;
    h.emit({
      type: 'approval.decided',
      session_id: APPROVAL.session_id,
      approval_id: APPROVAL.approval_id,
      outcome: 'abandoned',
      decided_by: null,
      reason: 'agent_park_cap',
    });
    await waitFor(() => h.api.sent.length > before, 'the verdict');
    assert.equal(messageWith(h.api, 'Ran out of time'), undefined);
    assert.match(textOf(h.api.sent.at(-1)!), /ab12cd34/);
    // It stands in for an edit of the card, so it is the request's, not a switched-off reminder.
    assert.match(h.api.sent.at(-1)!.text, /^\[Approval\] /);
    await h.stop();
  });

  it('uses an explicitly available native prompt for timeout guidance regardless of creation entry point', async () => {
    const h = await harness();
    h.emit({ ...APPROVAL, origin: 'daemon', terminal_prompt: true });
    await waitFor(() => messageWith(h.api, 'Approval needed') !== undefined, 'the card');
    h.emit({
      type: 'approval.decided',
      session_id: APPROVAL.session_id,
      approval_id: APPROVAL.approval_id,
      outcome: 'abandoned',
      decided_by: null,
      reason: 'agent_park_cap',
    });
    await waitFor(() => messageWith(h.api, 'Ran out of time') !== undefined, 'the announcement');
    const announcement = textOf(messageWith(h.api, 'Ran out of time')!);
    assert.match(announcement, /still up in the terminal/);
    assert.doesNotMatch(announcement, /Ask again/);
    await h.stop();
  });

  it('says a restart killed an Approval, rather than blaming the agent', async () => {
    const h = await harness();
    h.emit(APPROVAL);
    await waitFor(() => messageWith(h.api, 'Approval needed') !== undefined, 'the card');
    const before = h.api.sent.length;
    h.emit({
      type: 'approval.decided',
      session_id: APPROVAL.session_id,
      approval_id: APPROVAL.approval_id,
      outcome: 'abandoned',
      decided_by: null,
      reason: 'daemon_shutdown',
    });
    await waitFor(() => h.api.sent.length > before, 'the verdict');
    assert.match(textOf(h.api.sent.at(-1)!), /restart/);
    await h.stop();
  });

  it('honours the text fallback, and then declines a late tap', async () => {
    const h = await harness();
    h.emit(APPROVAL);
    await waitFor(() => messageWith(h.api, 'Approval needed') !== undefined, 'the card');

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
      decided_by: 'dingtalk:staff_op',
      reason: null,
    });
    await waitFor(() => messageWith(h.api, 'Rejected') !== undefined, 'the verdict');

    h.gateway.deliver('/approve ab12cd34');
    await waitFor(() => messageWith(h.api, 'not pending') !== undefined, 'the stale notice');
    assert.equal(h.commands.filter((command) => command.type === 'approval.decide').length, 1);
    await h.stop();
  });

  it('sends the untouched payload on Expand, inline since there are no files', async () => {
    const h = await harness();
    h.emit(APPROVAL);
    await waitFor(() => messageWith(h.api, 'Approval needed') !== undefined, 'the card');
    const card = messageWith(h.api, 'Approval needed')!;
    h.gateway.deliver(commandOf(card.buttons[3]!)); // Expand
    await waitFor(() => messageWith(h.api, 'Full payload') !== undefined, 'the payload');
    assert.match(textOf(messageWith(h.api, 'Full payload')!), /rm -rf build/);
    await h.stop();
  });

  it('says how long is left on a late heartbeat, and looks different when it is short', async () => {
    const h = await harness();
    h.emit(APPROVAL);
    await waitFor(() => messageWith(h.api, 'Approval needed') !== undefined, 'the card');
    h.emit({
      type: 'approval.reminder',
      session_id: APPROVAL.session_id,
      approval_id: APPROVAL.approval_id,
      age_ms: 510_000,
      sequence: 2,
      expires_at: Date.now() + 90_000,
    });
    await waitFor(() => messageWith(h.api, 'Still waiting') !== undefined, 'the reminder');
    const reminder = textOf(messageWith(h.api, 'Still waiting')!);
    assert.match(reminder, /left/);
    assert.match(reminder, /⚠️/);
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
    await waitFor(() => messageWith(h.api, 'A form from booker') !== undefined, 'the form card');
    const first = messageWith(h.api, 'A form from booker')!;
    assert.match(textOf(first), /Which table do you want/);
    assert.match(textOf(first), /\/answer f1f1f1f1 <a whole number>/);
    assert.deepEqual(first.buttons.map((button) => button.title), ['🚫 Decline']);

    h.gateway.deliver('/answer f1f1f1f1 4');
    await waitFor(() => h.api.sent.some((sent) => sent.buttons.some((button) => button.title === 'Outside')), 'the Seating step');
    const seating = h.api.sent.filter((sent) => sent.buttons.some((button) => button.title === 'Outside')).at(-1)!;
    h.gateway.deliver(commandOf(seating.buttons[1]!));
    await waitFor(() => h.api.sent.some((sent) => sent.buttons.some((button) => button.title === '⏭ Skip')), 'the Note step');
    const note = h.api.sent.filter((sent) => sent.buttons.some((button) => button.title === '⏭ Skip')).at(-1)!;
    h.gateway.deliver(commandOf(note.buttons[0]!));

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
    await waitFor(() => messageWith(h.api, 'A form from booker') !== undefined, 'the form card');
    h.gateway.deliver(commandOf(messageWith(h.api, 'A form from booker')!.buttons[0]!));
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
    await waitFor(() => messageWith(h.api, 'Asking you') !== undefined, 'the question card');
    const card = messageWith(h.api, 'Asking you')!;
    const titles = card.buttons.map((button) => button.title);
    assert.deepEqual(titles.slice(0, 2), ['Tabs', 'Spaces']);
    assert.equal(titles.some((title) => /Allow|Deny/.test(title)), false);
    assert.match(textOf(card), /Indentation/);
    await h.stop();
  });

  it('asks the questions in turn and answers once, with every choice', async () => {
    const h = await harness();
    h.emit(CLARIFICATION);
    await waitFor(() => messageWith(h.api, 'Asking you') !== undefined, 'the first question');
    const first = messageWith(h.api, 'Asking you')!;

    // Single-select: one tap advances and decides nothing yet. The next card is the
    // one that actually offers the Scope options — the first card lists Scope only as
    // a not-yet-reached bullet, so key off the button, not the header text.
    h.gateway.deliver(commandOf(first.buttons[1]!)); // Spaces
    await waitFor(() => h.api.sent.some((sent) => sent.buttons.some((button) => /All files/.test(button.title))), 'the next question');
    assert.equal(h.commands.some((command) => command.type === 'approval.decide'), false);
    const second = h.api.sent.filter((sent) => sent.buttons.some((button) => /All files/.test(button.title))).at(-1)!;

    // Multi-select accumulates and needs a full stop.
    h.gateway.deliver(commandOf(second.buttons[0]!)); // All files
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(h.commands.some((command) => command.type === 'approval.decide'), false);
    const built = h.api.sent.at(-1)!;
    const done = built.buttons.find((button) => /That.s all/.test(button.title))!;
    h.gateway.deliver(commandOf(done));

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
    await waitFor(() => messageWith(h.api, 'Asking you') !== undefined, 'the question card');
    h.gateway.deliver('/answer q1q1q1q1 neither, use editorconfig');

    // Not an answer yet: a fresh card asks Scope, right under the typed words.
    const scopeCard = (): Sent | undefined => h.api.sent.filter((sent) => /▶️ \*\*Scope\*\*/.test(textOf(sent))).at(-1);
    await waitFor(() => scopeCard() !== undefined, 'the next question');
    assert.equal(h.commands.some((command) => command.type === 'approval.decide'), false);
    assert.equal(messageWith(h.api, 'Noted for'), undefined, 'the fresh card says it already');

    h.gateway.deliver(commandOf(scopeCard()!.buttons[0]!)); // All files
    await waitFor(() => h.api.sent.some((sent) => sent.buttons.some((button) => button.title === '✓ All files')), 'the toggle');
    const done = h.api.sent.at(-1)!.buttons.find((button) => /That.s all/.test(button.title))!;
    h.gateway.deliver(commandOf(done));
    await waitFor(() => h.commands.some((command) => command.type === 'approval.decide'), 'the answer');
    const decided = h.commands.find((command) => command.type === 'approval.decide');
    assert.ok(decided && decided.type === 'approval.decide');
    assert.deepEqual(decided.answers, [['neither, use editorconfig'], ['All files']]);
    await h.stop();
  });

  it('keeps what was tapped when the last answer is typed', async () => {
    const h = await harness();
    h.emit(CLARIFICATION);
    await waitFor(() => messageWith(h.api, 'Asking you') !== undefined, 'the question card');
    h.gateway.deliver(commandOf(messageWith(h.api, 'Asking you')!.buttons[1]!)); // Spaces
    await waitFor(() => h.api.sent.some((sent) => sent.buttons.some((button) => /All files/.test(button.title))), 'the next question');
    h.gateway.deliver('/answer q1q1q1q1 only src');
    await waitFor(() => h.commands.some((command) => command.type === 'approval.decide'), 'the answer');
    const decided = h.commands.find((command) => command.type === 'approval.decide');
    assert.ok(decided && decided.type === 'approval.decide');
    assert.deepEqual(decided.answers, [['Spaces'], ['only src']]);
    await h.stop();
  });

  it('adds typed words to a multi-select being built', async () => {
    const h = await harness();
    h.emit(CLARIFICATION);
    await waitFor(() => messageWith(h.api, 'Asking you') !== undefined, 'the question card');
    h.gateway.deliver(commandOf(messageWith(h.api, 'Asking you')!.buttons[0]!)); // Tabs
    await waitFor(() => h.api.sent.some((sent) => sent.buttons.some((button) => /Only new files/.test(button.title))), 'the next question');
    const scope = h.api.sent.filter((sent) => sent.buttons.some((button) => /Only new files/.test(button.title))).at(-1)!;
    h.gateway.deliver(commandOf(scope.buttons[1]!)); // Only new files
    await waitFor(() => h.api.sent.some((sent) => sent.buttons.some((button) => button.title === '✓ Only new files')), 'the toggle');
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
    await waitFor(() => messageWith(h.api, 'Asking you') !== undefined, 'the question card');
    const card = messageWith(h.api, 'Asking you')!;
    const skip = card.buttons.find((button) => /Skip/.test(button.title))!;
    h.gateway.deliver(commandOf(skip));
    await waitFor(() => h.commands.some((command) => command.type === 'approval.decide'), 'the answer');
    const decided = h.commands.find((command) => command.type === 'approval.decide');
    assert.ok(decided && decided.type === 'approval.decide');
    assert.equal(decided.decision, 'answer');
    assert.deepEqual(decided.answers, [[], []]);
    await h.stop();
  });
});

describe('turn rendering', () => {

  it('tells the end of a Turn once, with its last words', async () => {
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
    await waitFor(() => messageWith(h.api, '3.4s') !== undefined, 'the end of the Turn');

    const texts = h.api.sent.map(textOf);
    assert.equal(texts.filter((text) => text.includes('Two files changed')).length, 1);
    assert.match(texts.at(-1)!, /3\.4s.*\$0\.02[\s\S]*Two files changed/);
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
    await waitFor(() => messageWith(h.api, 'retry wrapper') !== undefined, 'the answer');
    const done = textOf(messageWith(h.api, 'retry wrapper')!);
    assert.match(done, /Done/);
    assert.match(done, /1m12s/);
    await h.stop();
  });

  it('cuts very long output down instead of paginating, having no file to attach', async () => {
    const h = await harness({ documentThresholdChars: 1_000 });
    h.emit({ type: 'turn.started', session_id: 's_app000000', turn_id: 't_1' });
    h.emit({ type: 'turn.output', session_id: 's_app000000', turn_id: 't_1', text: 'x'.repeat(5_000) });
    h.emit({ type: 'turn.activity', session_id: 's_app000000', turn_id: 't_1', tool_name: 'Bash' });
    await waitFor(() => messageWith(h.api, 'more characters') !== undefined, 'the cut message');
    const cut = h.api.sent.filter((sent) => textOf(sent).includes('more characters'));
    assert.equal(cut.length, 1, 'one cut message, not ten pages');
    assert.match(textOf(cut[0]!), /4000 more characters/);
    await h.stop();
  });

  it("keeps the agent's opening heading a heading under the category's label", async () => {
    // Markdown reads one only at the start of a line: a label in front would make it text.
    const h = await harness();
    h.emit({ type: 'turn.started', session_id: 's_app000000', turn_id: 't_1' });
    h.emit({ type: 'turn.output', session_id: 's_app000000', turn_id: 't_1', text: '## Summary\n\nTwo files changed.' });
    h.emit({ type: 'turn.activity', session_id: 's_app000000', turn_id: 't_1', tool_name: 'Bash' });
    await waitFor(() => messageWith(h.api, 'Summary') !== undefined, 'the output');
    assert.equal(messageWith(h.api, 'Summary')!.text, '[Output]\n\n### Summary\n\nTwo files changed.');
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
    await waitFor(() => messageWith(h.api, 'Rebuilt the index') !== undefined, 'the settled notice');
    const settled = h.api.sent.filter((sent) => /✅ Done/.test(textOf(sent)));
    assert.equal(settled.length, 1);
    assert.match(textOf(settled[0]!), /term00/);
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
  it('keeps oversized requests within the configured budget with complete fences and controls', async () => {
    const h = await harness({ documentThresholdChars: 1_000 });
    h.emit({ ...FORM, tool_input: { ...FORM.tool_input, message: '## 长表单\n\n```sh\n' + 'echo "$HOME"\n'.repeat(300) } });
    await waitFor(() => messageWith(h.api, '长表单') !== undefined, 'bounded form');
    const request = messageWith(h.api, '长表单')!;
    assert.ok(request.text.length <= 1_000);
    assert.ok(request.text.includes('echo "$HOME"'));
    assert.equal((request.text.match(/^```/gm) ?? []).length % 2, 0);
    assert.ok(request.buttons.some((button) => button.title.includes('Decline')));
    await h.stop();
  });

  it('formats each request type and keeps the original option behind the button', async () => {
    const h = await harness();
    const preview = '## 计划\n\n**注意：**请确认\n\n| 列 |\n| --- |\n| 值 |';
    const plan = { plan_id: 'plan-markdown', turn_id: 't1', requested_at: 1, preview, state: 'pending' as const, capabilities: { execute: true, feedback: true } };
    h.emit({ type: 'plan.ready', session_id: 's_app000000', plan, plan_text: preview });
    h.emit({ ...APPROVAL, tool_input: { command: 'echo "**literal** <x> $HOME"', description: '**说明**' } });
    h.emit({ ...FORM, tool_input: { ...FORM.tool_input, message: '**表单说明**' } });
    h.emit({ ...CLARIFICATION, questions: [{ header: 'Pick', question: '## 问题', multiSelect: false,
      options: [{ label: '**literal label**', description: '**推荐**\n\n> 引用' }] }] });
    await waitFor(() => messageWith(h.api, '### 问题') !== undefined && messageWith(h.api, '**表单说明**') !== undefined, 'formatted requests');
    assert.match(messageWith(h.api, '### 计划')!.text, /- \*\*值\*\*/);
    assert.ok(messageWith(h.api, '**说明**')!.text.includes('echo "**literal** <x> $HOME"'));
    const question = messageWith(h.api, '### 问题')!;
    assert.match(question.text, /\*\*推荐\*\*\n\n> 引用/);
    const pick = question.buttons.find((button) => button.title === '**literal label**')!;
    h.gateway.deliver(new URL(pick.url).searchParams.get('content')!);
    await waitFor(() => h.commands.some((command) => command.type === 'approval.decide' && command.approval_id === CLARIFICATION.approval_id), 'exact answer');
    const answer = h.commands.find((command) => command.type === 'approval.decide' && command.approval_id === CLARIFICATION.approval_id);
    assert.ok(answer?.type === 'approval.decide');
    assert.deepEqual(answer.answers, [['**literal label**']]);
    await h.stop();
  });

  it('holds the whole plan on its card, under the line said before it, and keeps its answers when the plan is cut', async () => {
    const h = await harness({ documentThresholdChars: 1_000 });
    const greeting = h.api.sent.length;
    const plan_text = `${'one step after another '.repeat(25)}LAST STEP`;
    const plan = { plan_id: 'plan-12345678', turn_id: 't_1', requested_at: 1, preview: plan_text.slice(0, 500), state: 'pending' as const, capabilities: { execute: true, feedback: true } };
    h.emit({ type: 'turn.output', session_id: 's_app000000', turn_id: 't_1', text: 'Here is what I would do.' });
    h.emit({ type: 'plan.ready', session_id: 's_app000000', plan, plan_text });
    await waitFor(() => messageWith(h.api, 'LAST STEP') !== undefined, 'the plan');
    assert.equal(h.api.sent.length, greeting + 1);
    assert.match(messageWith(h.api, 'LAST STEP')!.text, /intern says: Here is what I would do\.[\s\S]*LAST STEP/);
    h.emit({ type: 'plan.ready', session_id: 's_app000000', plan: { ...plan, plan_id: 'plan-87654321' }, plan_text: 'one step after another '.repeat(100) });
    await waitFor(() => messageWith(h.api, 'more characters') !== undefined, 'the cut plan');
    const cut = messageWith(h.api, 'more characters')!;
    assert.ok(cut.text.includes('plan-87654321'));
    assert.equal(cut.buttons.length, 2);
    await h.stop();
  });

  it('renders plan choices and routes authenticated feedback to the exact version', async () => {
    const h = await harness();
    const plan = { plan_id: 'plan-12345678~alpha', turn_id: 't1', requested_at: 1, preview: '# Proposed plan', state: 'pending' as const, capabilities: { execute: true, feedback: true } };
    h.emit({ type: 'plan.ready', session_id: 's_task~alpha', plan, plan_text: '# Proposed plan' });
    await waitFor(() => h.api.sent.some((sent) => sent.buttons.some((button) => commandOf(button) === `/approve ${plan.plan_id}`)), 'the plan buttons');
    h.gateway.deliver(`/answer ${plan.plan_id}`);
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
    await waitFor(() => h.api.sent.some((sent) => sent.text.includes('revision started')), 'the plan outcome');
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
  await waitFor(() => !!messageWith(h.api, '/work'), 'the file listing');
  const entry = messageWith(h.api, '/work')!.buttons[0]!;
  assert.equal(h.api.media.length, 0);
  h.gateway.deliver(commandOf(entry));
  await waitFor(() => h.api.media.length === 1, 'the original file');
  assert.deepEqual(Buffer.from(h.api.media[0]!.data), data);
  assert.equal(h.api.media[0]!.file.name, '代码.ts');
  await h.stop();
});
