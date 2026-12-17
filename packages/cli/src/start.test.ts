import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { createLinkPair, createLogger, createMemoryStore, event, silentLogger, type LogRecord } from '@boss/protocol';
import { validateConfig, type RuntimeClient } from '@boss/daemon';
import { HubClient, HubServer, HubStore, generateToken, hashToken, parseHubServerConfig, writeTokenFile } from '@boss/hub';
import { TelegramConnector } from '@boss/connector-telegram';
import { AGENT_MODE_DEFAULTS, RUNTIME_FEATURES, buildAgentOptionsReader, buildSessionModeResolver, buildUpstreams, relayedFeatures } from './start.js';
import { resolveConnectorPaths } from './connectors.js';

describe('native agent option discovery', () => {
  it('owns Claude Auto as the managed default and falls back only on explicit model capability', async () => {
    assert.deepEqual(AGENT_MODE_DEFAULTS, { claude: 'auto' });
    const resolver = buildSessionModeResolver(async () => ({
      models: [
        { id: 'deep', label: 'Deep', reasoning_efforts: [], default_reasoning_effort: null, supports_auto_mode: true },
        { id: 'quick', label: 'Quick', reasoning_efforts: [], default_reasoning_effort: null, supports_auto_mode: false },
      ],
      reasoning_efforts: [], work_modes: [], default_model: 'deep', default_reasoning_effort: null,
    }));
    assert.equal(await resolver({ agentKind: 'claude', cwd: '/work', model: 'deep', mode: 'auto' }), 'auto');
    assert.equal(await resolver({ agentKind: 'claude', cwd: '/work', model: 'quick', mode: 'auto' }), 'acceptEdits');
    assert.equal(await resolver({ agentKind: 'claude', cwd: '/work', model: 'quick', mode: 'plan' }), 'plan');
    assert.equal(await resolver({ agentKind: 'codex', cwd: '/work', model: null, mode: 'auto' }), 'auto');
    const unavailable = buildSessionModeResolver(async () => { throw new Error('unavailable'); });
    assert.equal(await unavailable({ agentKind: 'claude', cwd: '/work', model: null, mode: 'auto' }), 'auto');
  });

  function setup() {
    const cwd = mkdtempSync(join(tmpdir(), 'boss-option-cache-'));
    const bin = join(cwd, 'agent.cjs');
    const log = join(cwd, 'processes.jsonl');
    const partial = join(cwd, 'partial');
    writeFileSync(bin, `#!/usr/bin/env node
const fs = require('node:fs');
const readline = require('node:readline');
const kind = process.argv.includes('app-server') ? 'codex' : 'claude';
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ kind, cwd: process.cwd() }) + '\\n');
const lines = readline.createInterface({ input: process.stdin });
const say = (value) => process.stdout.write(JSON.stringify(value) + '\\n');
lines.on('line', (line) => {
  const message = JSON.parse(line);
  if (kind === 'claude') {
    if (message.request.subtype === 'get_settings' && fs.existsSync(${JSON.stringify(partial)})) {
      return say({ type: 'control_response', response: { subtype: 'error', request_id: message.request_id, error: 'unavailable' } });
    }
    const response = message.request.subtype === 'initialize'
      ? { models: [{ value: 'claude-native', supportsEffort: false }], current_permission_mode: 'manual' }
      : { effective: {} };
    say({ type: 'control_response', response: { subtype: 'success', request_id: message.request_id, response } });
  } else if (message.id !== undefined) {
    const result = message.method === 'model/list' ? { data: [{ model: 'codex-native', supportedReasoningEfforts: [] }] }
      : message.method === 'config/read' ? { config: {} }
      : message.method === 'collaborationMode/list' ? { data: [{ mode: 'default' }] } : {};
    say({ id: message.id, result });
  }
});
lines.on('close', () => process.exit(0));
`);
    chmodSync(bin, 0o755);
    const config = validateConfig({
      agent: { kind: 'claude', claude: { bin }, codex: { bin } },
      projects: [{ name: 'app', cwd }],
      connector: { kind: 'none' },
    }, {});
    return {
      cwd, partial, reader: buildAgentOptionsReader(config),
      processes: () => readFileSync(log, 'utf8').trim().split('\n').map((line) => JSON.parse(line)),
    };
  }

  it('uses each configured executable and isolates the cache by agent and folder', async () => {
    const rig = setup();
    const first = rig.reader('claude', rig.cwd);
    assert.equal(rig.reader('claude', rig.cwd), first, 'concurrent reads share a bounded metadata process');
    assert.equal((await first).models[0]?.id, 'claude-native');
    assert.equal((await rig.reader('claude', rig.cwd)).models[0]?.id, 'claude-native');
    assert.equal((await rig.reader('codex', rig.cwd)).models[0]?.id, 'codex-native');
    const other = join(rig.cwd, 'other');
    mkdirSync(other);
    assert.equal((await rig.reader('claude', other)).models[0]?.id, 'claude-native');
    assert.deepEqual(rig.processes(), [
      { kind: 'claude', cwd: rig.cwd }, { kind: 'codex', cwd: rig.cwd }, { kind: 'claude', cwd: other },
    ]);
  });

  it('retries incomplete Claude metadata instead of caching the failure', async () => {
    const rig = setup();
    writeFileSync(rig.partial, 'unavailable');
    assert.equal((await rig.reader('claude', rig.cwd)).incomplete, true);
    rmSync(rig.partial);
    assert.equal((await rig.reader('claude', rig.cwd)).incomplete, undefined);
    assert.equal(rig.processes().length, 2);
  });
});

describe('a Node selects one messaging upstream', () => {
  function setup(raw: Record<string, unknown>) {
    const dir = mkdtempSync(join(tmpdir(), 'boss-select-'));
    const tokenPath = join(dir, 'hub-node.token');
    writeTokenFile(tokenPath, generateToken('node'));
    const config = validateConfig({
      projects: [{ name: 'app', cwd: dir }],
      ...raw,
    }, { configPath: join(dir, 'config.json') });
    const pair = createLinkPair();
    const stores: string[] = [];
    const daemon = { keyValueStore: (kind: string) => { stores.push(kind); return createMemoryStore(); } };
    return { dir, config, tokenPath, pair, stores, daemon };
  }

  it('keeps the local Connector for an unbound Node', async () => {
    const rig = setup({ connector: { kind: 'telegram', token: '12345:test-token', operatorId: 1 } });
    const running = buildUpstreams(rig.config, { link: rig.pair.upstream, daemon: rig.daemon, logger: silentLogger });
    assert.ok(running.connector instanceof TelegramConnector);
    assert.equal(running.hub, null);
    assert.deepEqual(rig.stores, ['telegram']);
    await running.connector.stop();
    rig.pair.daemon.close();
  });

  it('never builds or reads credentials for a bound Node’s local Connector', () => {
    const rig = setup({
      connector: { kind: 'obsolete', tokenPath: '/nonexistent/local-token' },
      hub: { url: 'http://127.0.0.1:7878', tokenPath: 'hub-node.token' },
    });
    const running = buildUpstreams(rig.config, { link: rig.pair.upstream, daemon: rig.daemon, logger: silentLogger });
    assert.equal(running.connector, null);
    assert.ok(running.hub instanceof HubClient);
    assert.deepEqual(rig.stores, []);
    rig.pair.daemon.close();
  });

  it('refuses a broken Hub binding without falling back to a local bot', () => {
    const rig = setup({
      connector: { kind: 'telegram', token: '12345:test-token' },
      hub: { url: 'http://127.0.0.1:7878', tokenPath: 'missing.token' },
    });
    assert.throws(() => buildUpstreams(rig.config, { link: rig.pair.upstream, daemon: rig.daemon, logger: silentLogger }), /cannot read/);
    assert.deepEqual(rig.stores, []);
    rig.pair.daemon.close();
  });

  it('resolves a standalone credential beside its config, including home expansion', async () => {
    const rig = setup({ connector: { kind: 'telegram', tokenPath: 'telegram.token' } });
    writeFileSync(join(rig.dir, 'telegram.token'), '12345:test-token', { mode: 0o600 });
    const running = buildUpstreams(rig.config, { link: rig.pair.upstream, daemon: rig.daemon, logger: silentLogger });
    assert.ok(running.connector instanceof TelegramConnector);
    assert.deepEqual(resolveConnectorPaths({ kind: 'test', tokenPath: '~/private/token' }, rig.dir, { HOME: rig.dir }), {
      kind: 'test', tokenPath: join(rig.dir, 'private/token'),
    });
    await running.connector.stop();
    rig.pair.daemon.close();
  });
});

describe('a gateway names to its Hub only the features it can carry', () => {
  /** A real Hub, and a gateway built for it whose Runtime offers `offered`. */
  async function bound(t: { after(fn: () => Promise<void>): void }, offered: string[]) {
    const dir = mkdtempSync(join(tmpdir(), 'boss-features-'));
    const nodeToken = generateToken('node');
    writeTokenFile(join(dir, 'hub-node.token'), nodeToken);
    const store = new HubStore(join(dir, 'hub.db'));
    store.addNode('node', store.addUser({ username: 'operator', role: 'user', passwordHash: 'unset' }).id, hashToken(nodeToken));
    const hub = new HubServer({
      config: parseHubServerConfig({ listen: '127.0.0.1:0' }, { configPath: join(dir, 'hub.json'), env: { BOSS_HOME: dir } }),
      store, logger: silentLogger, version: 'fixture', queryTimeoutMs: 2000,
    });
    const { url } = await hub.start();
    const config = validateConfig({ projects: [{ name: 'app', cwd: dir }], hub: { url, tokenPath: 'hub-node.token' } }, { configPath: join(dir, 'config.json') });
    const pair = createLinkPair();
    // The Runtime's side of the link: it answers the inventory the Hub reads on connect.
    pair.daemon.onMessage((command) => {
      if (command.type === 'inventory.query') pair.daemon.send(event({ type: 'inventory.result', request_id: command.request_id, sessions: [], approvals: [] }));
    });
    const warnings: LogRecord[] = [];
    const logger = createLogger({ write: () => {}, sink: (record) => { if (record.level === 'warn') warnings.push(record); } });
    const runtime = {
      source: null, features: offered, build: { commit: 'b'.repeat(40), dirty: false },
      acknowledge: () => {}, replay: (_cursor: unknown, ready?: () => void) => ready?.(),
    } as unknown as RuntimeClient;
    const running = buildUpstreams(config, { link: pair.upstream, daemon: { keyValueStore: () => createMemoryStore() }, logger, runtime });
    t.after(async () => { await running.hub?.stop(); await hub.stop(); store.close(); pair.daemon.close(); });
    await running.hub!.start();
    const deadline = Date.now() + 10_000;
    while (!hub.registry.isOnline('node')) {
      if (Date.now() > deadline) throw new Error('the gateway did not reach its Hub');
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    return { hub, warnings };
  }

  it('carries every feature a Runtime of its own build offers', async (t) => {
    const offered = [...RUNTIME_FEATURES, 'runtime.pinned'];
    assert.deepEqual(relayedFeatures(offered), { relayed: offered, withheld: [] });
    const rig = await bound(t, offered);
    for (const feature of offered) assert.equal(rig.hub.registry.supports('node', feature), true, feature);
    assert.deepEqual(rig.warnings, []);
  });

  it('keeps a newer Runtime’s feature from the Hub, which would ask for it through a gateway that drops the command', async (t) => {
    // An update that failed after the Runtime switched release: the gateway was not restarted.
    const rig = await bound(t, [...RUNTIME_FEATURES, 'runtime.pinned', 'later.feature']);
    assert.equal(rig.hub.registry.supports('node', 'later.feature'), false);
    assert.equal(rig.hub.registry.supports('node', 'session.settings'), true, 'what both builds know is still offered');
    assert.equal(rig.hub.registry.supports('node', 'runtime.pinned'), true);
    assert.equal(rig.warnings.length, 1);
    assert.match(rig.warnings[0]!.msg, /gateway build cannot carry/);
    assert.deepEqual(rig.warnings[0]!.fields.withheld, ['later.feature']);
    assert.equal(rig.warnings[0]!.fields.runtime_build, 'b'.repeat(40));
  });
});
