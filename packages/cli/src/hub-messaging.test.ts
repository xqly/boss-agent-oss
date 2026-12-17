import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { describe, it, type TestContext } from 'node:test';
import {
  createLinkPair, silentLogger,
  type AgentAdapter, type AgentAnswer, type AgentEvent, type AgentSpawnSpec,
} from '@boss/protocol';
import { Daemon, validateConfig } from '@boss/daemon';
import { HubServer, HubStore, generateToken, hashToken, parseHubServerConfig, writeTokenFile } from '@boss/hub';
import {
  FeishuConnector, parseFeishuConfig,
  type FeishuApi, type FeishuGateway, type GatewayHandlers,
} from '@boss/connector-feishu';
import { translator } from '@boss/i18n';
import { buildHubConnectors } from './hub-connectors.js';
import { AGENT_MODES, buildUpstreams } from './start.js';
import type { RunningConnector } from './connectors.js';

/** The network, Daemon and Connector are real; the agent and IM platform are scripted. */
class ScriptedAgent implements AgentAdapter {
  readonly requestParkCapMs = null;
  agentSessionId: string | null = null;
  running = false;
  queueDepth = 0;
  prompts: string[] = [];
  answers: Array<{ requestId: string; answer: AgentAnswer }> = [];
  private handlers = new Set<(e: AgentEvent) => void>();
  constructor(readonly spec: AgentSpawnSpec) {}
  async start() { this.running = true; this.agentSessionId = 'native'; this.emit({ type: 'agent.ready', agent_session_id: 'native' }); }
  submit(text: string) { this.prompts.push(text); }
  onEvent(handler: (e: AgentEvent) => void) { this.handlers.add(handler); return () => { this.handlers.delete(handler); }; }
  answer(requestId: string, answer: AgentAnswer) { this.answers.push({ requestId, answer }); }
  handBack() {}
  findRecentToolUse() { return null; }
  interrupt() { return true; }
  async stop() { this.running = false; this.emit({ type: 'agent.exited', code: 0, signal: null }); }
  emit(e: AgentEvent) { for (const handler of this.handlers) handler(e); }
  ask(requestId: string) {
    this.emit({
      type: 'agent.request', request_id: requestId, kind: 'approval', tool_name: 'Bash', tool_input: { command: 'echo hello', description: '**Run** this command' },
      suggestions: [], questions: null, session_scope: true,
    });
  }
}

class RecordingApi implements FeishuApi {
  cards: Array<{ messageId: string; openId: string; card: unknown }> = [];
  updates: Array<{ messageId: string; card: unknown }> = [];
  async botName() { return 'test'; }
  async sendCard(openId: string, card: unknown) {
    const messageId = `message-${this.cards.length}`;
    this.cards.push({ messageId, openId, card });
    return { messageId };
  }
  async updateCard(messageId: string, card: unknown) { this.updates.push({ messageId, card }); }
  async sendFile() {}
}

class ScriptedGateway implements FeishuGateway {
  constructor(private readonly handlers: GatewayHandlers) {}
  async start() {}
  async stop() {}
  async deliver(text: string) { await this.handlers.onMessage({ openId: 'ou_operator', messageId: 'incoming', text }); }
  async press(value: Record<string, unknown>) { await this.handlers.onCardAction({ openId: 'ou_operator', messageId: 'button', value }); }
}

function values(card: unknown): Record<string, unknown>[] {
  if (!card || typeof card !== 'object') return [];
  if (Array.isArray(card)) return card.flatMap(values);
  const record = card as Record<string, unknown>;
  if ((record.tag === 'button' || record.type === 'callback') && record.value && typeof record.value === 'object') return [record.value as Record<string, unknown>];
  return Object.values(record).flatMap(values);
}

async function until<T>(probe: () => T | undefined, what: string): Promise<T> {
  const deadline = Date.now() + 5_000;
  for (;;) {
    const result = probe();
    if (result !== undefined) return result;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

async function rig(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'boss-hq-im-'));
  const store = new HubStore(':memory:');
  const owner = store.addUser({ username: 'operator', role: 'user', passwordHash: 'x' });
  const nodeToken = generateToken('node');
  store.addNode('node-a', owner.id, hashToken(nodeToken));
  writeTokenFile(join(dir, 'hub-node.token'), nodeToken);
  const api = new RecordingApi();
  let gateway!: ScriptedGateway;
  let runtimes: RunningConnector[] = [];
  let hub!: HubServer;
  let daemon: Daemon | null = null;
  let upstream: RunningConnector | null = null;
  let agent: ScriptedAgent | null = null;
  let config = parseHubServerConfig({
    listen: '127.0.0.1:0',
    connectors: [{ user: 'operator', kind: 'feishu', appId: 'cli_test', appSecret: 'fake', operatorOpenId: 'ou_operator' }],
  }, { configPath: join(dir, 'hub.json') });
  t.after(async () => {
    await daemon?.stop();
    await upstream?.stop();
    for (const runtime of runtimes) await runtime.stop();
    await hub?.stop();
    store.close();
  });
  async function startHub() {
    hub = new HubServer({ config, store, logger: silentLogger, version: 'test', queryTimeoutMs: 500 });
    runtimes = buildHubConnectors(config, {
      server: hub, store, logger: silentLogger,
      prepare(raw, deps) {
        return {
          credentialKey: 'test-app',
          connector: new FeishuConnector({
            link: deps.link, store: deps.store, logger: deps.logger,
            i18n: translator(deps.language),
            config: { ...parseFeishuConfig(raw, { logger: silentLogger, env: {} }), nodeName: 'Hub', minSendIntervalMs: 1 },
            api,
            createGateway(handlers) { gateway = new ScriptedGateway(handlers); return gateway; },
          }),
        };
      },
    });
    for (const runtime of runtimes) await runtime.start();
    return hub.start();
  }
  const address = await startHub();
  config = { ...config, listen: { host: address.host, port: address.port } };
  const nodeConfig = validateConfig({
    home: dir, socketPath: join(dir, 'daemon.sock'), databasePath: join(dir, 'boss.db'), auditLogPath: join(dir, 'audit.log'),
    projects: [{ name: 'app', cwd: dir }],
    connector: { kind: 'feishu', appSecretPath: 'a-local-credential-that-does-not-exist' },
    hub: { url: address.url, tokenPath: 'hub-node.token' },
  }, { configPath: join(dir, 'config.json') });
  const pair = createLinkPair();
  daemon = new Daemon({
    config: nodeConfig, logger: silentLogger, link: pair.daemon, hookCommand: 'test-hook', modes: AGENT_MODES, tickMs: 60_000,
    createAdapter(spec) { agent = new ScriptedAgent(spec); return agent; },
  });
  const selected = buildUpstreams(nodeConfig, { link: pair.upstream, daemon, logger: silentLogger });
  assert.equal(selected.connector, null);
  upstream = selected.hub!;
  await daemon.start();
  await upstream.start();
  await until(() => hub.registry.isOnline('node-a') ? true : undefined, 'the Node to connect');
  return {
    api, store,
    get hub() { return hub; },
    get gateway() { return gateway; },
    get agent() { assert.ok(agent); return agent; },
    async task() {
      await gateway.deliver('/new node-a/app --codex --read-only do the work');
      return until(() => agent?.running ? agent : undefined, 'the task to start');
    },
    async restartHub() {
      await hub.stop();
      for (const runtime of runtimes) await runtime.stop();
      await startHub();
      await until(() => hub.registry.isOnline('node-a') ? true : undefined, 'the Node to reconnect');
    },
  };
}

describe('Hub messaging round-trip', () => {
  it('starts a task from IM, answers an Approval and question on the right Node, and sends the result', async (t) => {
    const r = await rig(t);
    const agent = await r.task();
    assert.deepEqual([agent.spec.agentKind, agent.spec.mode, agent.prompts], ['codex', 'read-only', ['do the work']]);
    agent.ask('permission');
    const allow = await until(() => r.api.cards.flatMap((sent) => values(sent.card)).find((value) => value.t === 'a' && value.d === 'o'), 'the approval button');
    assert.ok(r.api.cards.some((sent) => {
      const rendered = JSON.stringify(sent.card);
      return rendered.includes('"schema":"2.0"') && rendered.includes('**Run** this command');
    }), 'a formatted actionable card crosses the real Node and Hub connection');
    assert.match(String(allow.id), /~node-a$/);
    assert.ok(r.api.cards.some((sent) => JSON.stringify(sent.card).includes(`${basename(agent.spec.cwd)} ·`)));
    await r.gateway.press(allow);
    await until(() => agent.answers.length === 1 ? true : undefined, 'the agent’s answer');
    assert.deepEqual(agent.answers[0], { requestId: 'permission', answer: { decision: 'allow_once', message: null, answers: null } });
    agent.emit({
      type: 'agent.request', request_id: 'question', kind: 'clarification', tool_name: 'question', tool_input: {}, suggestions: [], session_scope: false,
      questions: [{ header: 'Choose', question: 'Which?', options: [{ label: '原样的选项', description: 'Keep this label' }], multiSelect: false }],
    });
    const choice = await until(() => r.api.cards.flatMap((sent) => values(sent.card)).find((value) => value.t === 'q' && value.c === 0), 'the question button');
    await r.gateway.press(choice);
    await until(() => agent.answers.length === 2 ? true : undefined, 'the original question’s answer');
    assert.equal(agent.answers[1]?.requestId, 'question');
    assert.deepEqual(agent.answers[1]?.answer.answers, [['原样的选项']]);
    agent.emit({ type: 'agent.text', text: 'Finished through the Hub' });
    agent.emit({ type: 'agent.turn_completed', is_error: false, interrupted: false, result: 'Finished through the Hub', duration_ms: 100, cost_usd: null });
    await until(() => r.api.cards.some((sent) => JSON.stringify(sent.card).includes('Finished through the Hub')) ? true : undefined, 'the IM result');
    await r.gateway.press(allow);
    assert.equal(agent.answers.length, 2, 'a stale button cannot answer twice');
    const localId = String(allow.id).slice(0, -'~node-a'.length);
    assert.equal(r.hub.state.resolution('node-a', localId)?.decided_by, 'hub:operator:feishu:ou_operator');
    assert.ok(r.api.cards.some((sent) => {
      const card = JSON.stringify(sent.card);
      return card.includes('Finished through the Hub') && card.includes(`${basename(agent.spec.cwd)} · Unnamed-`);
    }), 'the prose identifies its source even when tasks interleave');
  });

  it('recovers a still-pending request after a Hub restart without creating a new agent Turn', async (t) => {
    const r = await rig(t);
    const agent = await r.task();
    agent.ask('still-waiting');
    const original = await until(() => r.api.cards.find((sent) => values(sent.card).some((value) => value.t === 'a')), 'the first card');
    const originalId = values(original.card).find((value) => value.t === 'a')!.id;
    await r.restartHub();
    const restored = await until(() => r.api.cards.find((sent) => sent.messageId !== original.messageId &&
      values(sent.card).some((value) => value.t === 'a' && value.id === originalId)), 'the recovered card');
    assert.ok(r.api.updates.some((update) => update.messageId === original.messageId && values(update.card).length === 0), 'old controls are retired');
    assert.deepEqual(agent.prompts, ['do the work'], 'recovery only reads inventory');
    assert.equal(r.hub.state.approvals('node-a').length, 1);
    const before = r.api.cards.filter((sent) => values(sent.card).some((value) => value.t === 'a')).length;
    await r.gateway.deliver('/status');
    await until(() => r.api.cards.some((sent) => JSON.stringify(sent.card).includes('Hub —')) ? true : undefined, 'fleet status');
    assert.equal(r.api.cards.filter((sent) => values(sent.card).some((value) => value.t === 'a')).length, before, 'a snapshot does not duplicate a waiting card');
    await r.gateway.press(values(restored.card).find((value) => value.t === 'a' && value.d === 'o')!);
    await until(() => agent.answers.length === 1 ? true : undefined, 'the recovered request’s answer');
    assert.equal(agent.answers[0]?.requestId, 'still-waiting');
  });
});
