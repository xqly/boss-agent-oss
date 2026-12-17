import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it, type TestContext } from 'node:test';
import { HubServer, HubStore, parseHubServerConfig } from '@boss/hub';
import { silentLogger } from '@boss/protocol';
import { buildHubConnectors } from './hub-connectors.js';
import type { ConnectorDependencies, RunningConnector } from './connectors.js';

async function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'boss-hq-connectors-'));
  const config = parseHubServerConfig({ listen: '127.0.0.1:0' }, { configPath: join(dir, 'hub.json') });
  const store = new HubStore(':memory:');
  const ann = store.addUser({ username: 'ann', role: 'user', passwordHash: 'x' });
  const bob = store.addUser({ username: 'bob', role: 'user', passwordHash: 'x' });
  const server = new HubServer({ config, store, logger: silentLogger, version: 'test' });
  await server.start();
  const running: RunningConnector[] = [];
  t.after(async () => {
    for (const connector of running) await connector.stop();
    await server.stop();
    store.close();
  });
  return { dir, config, store, server, ann, bob, running };
}

describe('the Hub composes messaging Connectors', () => {
  it('isolates persistent state per User and kind and closes each link on stop', async (t) => {
    const f = await fixture(t);
    const config = { ...f.config, connectors: [{ user: 'ann', kind: 'one' }, { user: 'bob', kind: 'one' }, { user: 'ann', kind: 'two' }] };
    const received: ConnectorDependencies[] = [];
    const stopped: boolean[] = [];
    const connectors = buildHubConnectors(config, {
      ...f, logger: silentLogger,
      prepare(raw, deps) {
        received.push(deps);
        deps.store.set('operator', `${raw.user}:${raw.kind}`);
        return {
          credentialKey: `${raw.user}:${raw.kind}`,
          connector: { async start() {}, async stop() { stopped.push(deps.link.closed); } },
        };
      },
    });
    f.running.push(...connectors);
    for (const connector of connectors) await connector.start();
    assert.deepEqual(received.map((deps) => deps.store.get('operator')), ['ann:one', 'bob:one', 'ann:two']);
    assert.ok(received.every((deps) => deps.baseDir === f.dir && deps.nodeName === 'Hub'));
    for (const connector of connectors) await connector.stop();
    assert.deepEqual(stopped, [true, true, true]);
    f.running.length = 0;
  });

  it('gives each Connector its own User\'s choice of notifications, read anew for every message', async (t) => {
    const f = await fixture(t);
    const config = { ...f.config, connectors: [{ user: 'ann', kind: 'one' }, { user: 'bob', kind: 'one' }] };
    const received: ConnectorDependencies[] = [];
    f.running.push(...buildHubConnectors(config, {
      ...f, logger: silentLogger,
      prepare(raw, deps) {
        received.push(deps);
        return { credentialKey: `${raw.user}:${raw.kind}`, connector: { async start() {}, async stop() {} } };
      },
    }));
    const [ann, bob] = received.map((deps) => deps.notifications!);
    assert.equal(ann!('output'), true);
    // Switched on the page while the Connector runs: the next message already obeys it.
    f.store.setNotification(f.ann.id, 'output', false);
    assert.equal(ann!('output'), false);
    assert.equal(bob!('output'), true, 'another User\'s Connector is untouched');
  });

  it('refuses missing, disabled and Admin users before creating a Connector', async (t) => {
    const f = await fixture(t);
    f.store.addUser({ username: 'admin', role: 'admin', passwordHash: 'x' });
    f.store.setDisabled(f.bob.id, true);
    for (const user of ['missing', 'admin', 'bob']) {
      assert.throws(() => buildHubConnectors({ ...f.config, connectors: [{ user, kind: 'test' }] }, {
        ...f, logger: silentLogger, prepare() { throw new Error('must not prepare'); },
      }), /existing, enabled Boss/);
    }
  });

  it('refuses the same real credential in different files and closes every prepared link', async (t) => {
    const f = await fixture(t);
    const token = '123456:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    writeFileSync(join(f.dir, 'one.token'), token, { mode: 0o600 });
    writeFileSync(join(f.dir, 'two.token'), token, { mode: 0o600 });
    const config = {
      ...f.config,
      connectors: [
        { user: 'ann', kind: 'telegram', tokenPath: 'one.token', operatorId: 1 },
        { user: 'bob', kind: 'telegram', tokenPath: 'two.token', operatorId: 2 },
      ],
    };
    assert.throws(() => buildHubConnectors(config, { ...f, logger: silentLogger }), (error: Error) => {
      assert.match(error.message, /configured more than once/);
      assert.equal(error.message.includes(token), false);
      return true;
    });
    const links: ConnectorDependencies['link'][] = [];
    assert.throws(() => buildHubConnectors(config, {
      ...f, logger: silentLogger,
      prepare(_raw, deps) {
        links.push(deps.link);
        return { credentialKey: 'duplicate', connector: { async start() {}, async stop() {} } };
      },
    }), /configured more than once/);
    assert.equal(links.length, 2);
    assert.ok(links.every((link) => link.closed));
  });
});
