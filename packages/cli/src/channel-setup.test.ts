import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative } from 'node:path';
import { describe, it, type TestContext } from 'node:test';
import { ChannelSetupError, HubServer, HubStore, parseHubServerConfig, type HubConnectorConfig } from '@boss/hub';
import { silentLogger } from '@boss/protocol';
import { HubChannelSetup, type ChannelSetupDependencies } from './channel-setup.js';
import { type ChannelRegistrationOptions } from './channel-definitions.js';
import { resolveConnectorPaths, type ConnectorConfig, type ConnectorDependencies, type PreparedConnector } from './connectors.js';

interface FakeReceiver {
  raw: ConnectorConfig;
  deps: ConnectorDependencies;
  secret: string;
  started: number;
  stopped: number;
}

async function fixture(
  t: TestContext,
  entries: HubConnectorConfig[] = [],
  relativeConfig = false,
  register?: ChannelSetupDependencies['register'],
) {
  const dir = mkdtempSync(join(tmpdir(), 'boss-channel-setup-'));
  const path = join(dir, 'hub.json');
  writeFileSync(path, JSON.stringify({
    listen: '127.0.0.1:0', language: 'zh-CN', allowedOrigins: ['https://example.com'],
    databasePath: join(dir, 'hub.db'), custom: { keep: true }, connectors: entries,
  }), { mode: 0o600 });
  const config = parseHubServerConfig(JSON.parse(readFileSync(path, 'utf8')), { configPath: relativeConfig ? relative(process.cwd(), path) : path });
  const store = new HubStore(config.databasePath);
  const ann = store.addUser({ username: 'ann', role: 'user', passwordHash: 'x' });
  const bob = store.addUser({ username: 'bob', role: 'user', passwordHash: 'x' });
  const receivers: FakeReceiver[] = [];
  const probes: FakeReceiver[] = [];
  let releaseProbe: (() => void) | null = null;
  const prepare = (input: ConnectorConfig, deps: ConnectorDependencies): PreparedConnector => {
    const raw = resolveConnectorPaths(input, deps.baseDir, deps.env);
    const secretKey = raw.kind === 'telegram' ? 'token' : raw.kind === 'feishu' ? 'appSecret' : 'clientSecret';
    const file = raw[`${secretKey}Path`];
    const secret = typeof file === 'string' ? readFileSync(file, 'utf8').trim() : String(raw[secretKey] ?? '');
    if (!secret) throw new Error('credential missing');
    const identity = raw.kind === 'telegram' ? secret.split(':')[0]! : raw.kind === 'feishu' ? `${raw.domain === 'lark' ? 'lark' : 'feishu'}:${raw.appId}` : String(raw.clientId);
    const receiver: FakeReceiver = { raw, deps, secret, started: 0, stopped: 0 };
    receivers.push(receiver);
    return {
      credentialKey: `${raw.kind}:${createHash('sha256').update(identity).digest('hex')}`,
      connector: {
        async start() {
          receiver.started++;
          if (secret === 'start-fails') throw new Error(`unsafe SDK diagnostic ${secret}`);
        },
        async stop() { receiver.stopped++; },
      },
      async diagnose() {
        probes.push(receiver);
        if (secret === 'bad-secret') throw new Error(`unsafe request URL ${secret}`);
        if (secret === 'slow-secret') await new Promise<void>((done) => { releaseProbe = done; });
        return { identity: `${raw.kind}-app`, operator: null };
      },
    };
  };
  const setup = new HubChannelSetup(config, { store, logger: silentLogger, server: () => server, prepare, probeTimeoutMs: 100, register });
  const server: HubServer = new HubServer({ config, store, logger: silentLogger, version: 'test', channels: setup });
  await setup.start();
  const listening = await server.start();
  t.after(async () => {
    releaseProbe?.();
    await server.stop();
    await setup.stop();
    store.close();
  });
  return {
    dir, path, config, store, ann, bob, setup, server, receivers, probes, url: listening.url,
    disk: () => JSON.parse(readFileSync(path, 'utf8')),
    release: () => releaseProbe?.(),
    started: () => receivers.filter((receiver) => receiver.started > 0),
  };
}

const values = (appId: string, appSecret = 'good-secret') => ({ values: { appId, appSecret } });
const rejectsWith = (status: number, code?: string) => (error: unknown) => {
  assert.ok(error instanceof ChannelSetupError);
  assert.equal(error.status, status);
  if (code) assert.equal(error.code, code);
  return true;
};

function registrations(ignoreAbort = false) {
  const attempts: Array<{
    options: ChannelRegistrationOptions;
    resolve: (values: Record<string, string>) => void;
    reject: (error: unknown) => void;
  }> = [];
  const register: NonNullable<ChannelSetupDependencies['register']> = (options) => new Promise((resolve, reject) => {
    attempts.push({ options, resolve, reject });
    if (!ignoreAbort) options.signal.addEventListener('abort', () => reject(new ChannelSetupError(422, 'cancelled', 'web.channels.scan.cancelled')), { once: true });
  });
  return { attempts, register };
}

async function scanState(setup: HubChannelSetup, userId: string, status: string) {
  for (let count = 0; count < 100; count++) {
    const scan = setup.scan(userId, 'feishu');
    if (scan?.status === status) return scan;
    await new Promise<void>((done) => setImmediate(done));
  }
  assert.fail(`scan did not reach ${status}`);
}

describe('web scan setup', () => {
  it('keeps the QR account-scoped and saves/pins credentials on the Hub without browser secrets', async (t) => {
    const r = registrations();
    const f = await fixture(t, [], false, r.register);
    const first = await f.setup.beginScan(f.ann.id, 'feishu');
    assert.equal(first.status, 'starting');
    assert.equal((await f.setup.beginScan(f.ann.id, 'feishu')).id, first.id);
    assert.equal(r.attempts.length, 1);
    assert.equal(f.setup.scan(f.bob.id, 'feishu'), null);
    r.attempts[0]!.options.onQRCodeReady({
      url: 'https://example.com/confirm', expires_at: Date.now() + 1000, qr: ['101', '010', '101'],
    });
    const waiting = f.setup.scan(f.ann.id, 'feishu')!;
    assert.equal(waiting.status, 'waiting');
    waiting.qr!.push('changed');
    assert.equal(f.setup.scan(f.ann.id, 'feishu')!.qr!.length, 3);
    r.attempts[0]!.resolve({
      appId: 'cli_scanned', appSecret: 'private-scan-secret', operatorOpenId: 'ou_scanner', domain: 'feishu',
    });
    const saved = await scanState(f.setup, f.ann.id, 'saved');
    assert.equal(saved.qr, null);
    assert.equal(saved.verification_url, null);
    assert.equal(JSON.stringify(saved).includes('private-scan-secret'), false);
    const channel = f.setup.list(f.ann.id).find((item) => item.definition.kind === 'feishu')!;
    assert.equal(channel.pinned, true);
    assert.equal(channel.operator, 'ou_scanner');
    assert.equal(channel.running, true);
    assert.ok(f.setup.list(f.bob.id).every((item) => !item.configured));
    assert.equal(f.disk().connectors[0].appSecret, undefined);
    assert.equal(readFileSync(f.disk().connectors[0].appSecretPath, 'utf8').trim(), 'private-scan-secret');
    assert.equal(statSync(f.disk().connectors[0].appSecretPath).mode & 0o777, 0o600);
  });

  it('cancels old QR attempts and prevents late credentials from replacing a manual save', async (t) => {
    const r = registrations(true);
    const f = await fixture(t, [], false, r.register);
    await f.setup.beginScan(f.ann.id, 'feishu');
    await f.setup.cancelScan(f.ann.id, 'feishu');
    assert.equal(r.attempts[0]!.options.signal.aborted, true);
    r.attempts[0]!.options.onQRCodeReady({ url: 'https://example.com/stale', expires_at: 10, qr: ['1'] });
    r.attempts[0]!.resolve({ appId: 'cli_stale', appSecret: 'stale-secret', operatorOpenId: 'ou_stale' });
    assert.equal(f.setup.scan(f.ann.id, 'feishu')!.verification_url, null);
    await f.setup.beginScan(f.ann.id, 'feishu');
    await f.setup.save(f.ann.id, 'feishu', values('cli_manual'));
    assert.equal(r.attempts[1]!.options.signal.aborted, true);
    r.attempts[1]!.resolve({ appId: 'cli_stale_again', appSecret: 'stale-secret', operatorOpenId: 'ou_stale' });
    await new Promise<void>((done) => setImmediate(done));
    assert.equal(f.disk().connectors.length, 1);
    assert.equal(f.disk().connectors[0].appId, 'cli_manual');
    await assert.rejects(f.setup.beginScan(f.ann.id, 'feishu'), rejectsWith(409, 'channel_configured'));
    assert.equal(r.attempts.length, 2);
  });

  it('supports retry after refusal or expiry, and aborts outstanding registration on shutdown', async (t) => {
    const r = registrations();
    const f = await fixture(t, [], false, r.register);
    const initial = await f.setup.beginScan(f.ann.id, 'feishu');
    r.attempts[0]!.reject(new ChannelSetupError(422, 'denied', 'web.channels.scan.denied'));
    assert.equal((await scanState(f.setup, f.ann.id, 'denied')).error, 'web.channels.scan.denied');
    const retry = await f.setup.beginScan(f.ann.id, 'feishu');
    assert.notEqual(retry.id, initial.id);
    r.attempts[1]!.reject(new ChannelSetupError(422, 'expired', 'web.channels.scan.expired'));
    await scanState(f.setup, f.ann.id, 'expired');
    await f.setup.beginScan(f.ann.id, 'feishu');
    await f.setup.stop();
    assert.equal(r.attempts[2]!.options.signal.aborted, true);
    assert.equal(f.disk().connectors.length, 0);
  });

  it('retains newly issued credentials when the identity check still needs approval or connectivity', async (t) => {
    const r = registrations();
    const f = await fixture(t, [], false, r.register);
    await f.setup.beginScan(f.ann.id, 'feishu');
    r.attempts[0]!.resolve({ appId: 'cli_waiting', appSecret: 'bad-secret', operatorOpenId: 'ou_scanner' });
    const scan = await scanState(f.setup, f.ann.id, 'failed');
    assert.equal(scan.error, 'web.channels.testFailed');
    const channel = f.setup.list(f.ann.id).find((item) => item.definition.kind === 'feishu')!;
    assert.equal(channel.configured, true);
    assert.equal(channel.enabled, false);
    assert.equal(channel.secretSet, true);
    assert.equal(channel.pinned, true);
    assert.equal(readFileSync(f.disk().connectors[0].appSecretPath, 'utf8').trim(), 'bad-secret');
    assert.equal(JSON.stringify(scan).includes('bad-secret'), false);
    await assert.rejects(f.setup.beginScan(f.ann.id, 'feishu'), rejectsWith(409, 'channel_configured'));
    assert.equal(r.attempts.length, 1);
  });

  it('rechecks user authorization before saving and rejects unsupported providers', async (t) => {
    const r = registrations();
    const f = await fixture(t, [], false, r.register);
    const admin = f.store.addUser({ username: 'owner', role: 'admin', passwordHash: 'x' });
    await assert.rejects(f.setup.beginScan(admin.id, 'feishu'), rejectsWith(403));
    await assert.rejects(f.setup.beginScan(f.ann.id, 'telegram'), rejectsWith(404, 'scan_unavailable'));
    assert.equal(r.attempts.length, 0);
    await f.setup.beginScan(f.ann.id, 'feishu');
    f.store.setDisabled(f.ann.id, true);
    r.attempts[0]!.resolve({ appId: 'cli_revoked', appSecret: 'revoked-secret', operatorOpenId: 'ou_revoked' });
    await new Promise<void>((done) => setImmediate(done));
    assert.equal(f.disk().connectors.length, 0);
    f.store.setDisabled(f.ann.id, false);
    assert.equal(f.setup.scan(f.ann.id, 'feishu')!.status, 'failed');
  });
});

describe('web channel setup on the composer', () => {
  it('saves private credentials, preserves Hub settings and exposes only the caller’s values', async (t) => {
    const f = await fixture(t);
    const saved = await f.setup.save(f.ann.id, 'feishu', values('cli_ann'));
    assert.equal(saved.running, true);
    assert.equal(saved.identity, 'feishu-app');
    assert.equal(saved.secretSet, true);
    assert.equal(saved.values.appId, 'cli_ann');
    assert.equal(saved.values.appSecret, undefined);
    assert.equal(JSON.stringify(saved).includes('good-secret'), false);
    assert.ok(f.setup.list(f.bob.id).every((channel) => !channel.configured && !channel.secretSet));
    assert.equal(JSON.stringify(f.setup.list(f.bob.id)).includes('cli_ann'), false);
    const raw = f.disk();
    assert.equal(raw.listen, '127.0.0.1:0');
    assert.equal(raw.language, 'zh-CN');
    assert.deepEqual(raw.allowedOrigins, ['https://example.com']);
    assert.deepEqual(raw.custom, { keep: true });
    assert.equal(raw.connectors[0].user, 'ann');
    assert.equal(raw.connectors[0].appSecret, undefined);
    assert.equal(readFileSync(f.path, 'utf8').includes('good-secret'), false);
    const secretPath = raw.connectors[0].appSecretPath;
    assert.equal(readFileSync(secretPath, 'utf8').trim(), 'good-secret');
    assert.equal(statSync(secretPath).mode & 0o777, 0o600);
    assert.equal(statSync(join(f.dir, 'channel-secrets')).mode & 0o777, 0o700);
    assert.equal(statSync(f.path).mode & 0o777, 0o600);
  });

  it('also works when the Hub was started with a relative custom config path', async (t) => {
    const f = await fixture(t, [], true);
    const saved = await f.setup.save(f.ann.id, 'feishu', values('cli_relative'));
    assert.equal(saved.running, true);
    assert.equal(isAbsolute(f.disk().connectors[0].appSecretPath), true);
    assert.equal((await f.setup.test(f.ann.id, 'feishu', {})).identity, 'feishu-app');
  });

  it('tests all supported platforms without saving, starting a receiver or touching account state', async (t) => {
    const f = await fixture(t);
    const original = readFileSync(f.path, 'utf8');
    const inputs = [
      ['feishu', values('cli_test')],
      ['telegram', { values: { token: '123456:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' } }],
      ['dingtalk', { values: { clientId: 'ding_test', clientSecret: 'good-secret' } }],
    ] as const;
    for (const [kind, input] of inputs) {
      const result = await f.setup.test(f.ann.id, kind, input);
      assert.equal(result.identity, `${kind}-app`);
      assert.ok(result.checked_at > 0);
    }
    assert.equal(readFileSync(f.path, 'utf8'), original);
    assert.equal(f.started().length, 0);
    assert.ok(f.probes.every((receiver) => receiver.deps.link.closed && receiver.stopped === 1));
    assert.equal(existsSync(join(f.dir, 'channel-secrets')), false);
    assert.ok(f.setup.list(f.ann.id).every((channel) => !channel.configured));
  });

  it('retains a blank saved secret and reconnects only the edited channel', async (t) => {
    const f = await fixture(t);
    await f.setup.save(f.ann.id, 'feishu', values('cli_ann'));
    await f.setup.save(f.bob.id, 'feishu', values('cli_bob', 'bob-secret'));
    const [ann, bob] = f.started();
    const oldPath = f.disk().connectors.find((entry: any) => entry.user === 'ann').appSecretPath;
    ann!.deps.store.set('operator_open_id', 'ou_ann');
    const learned = f.setup.list(f.ann.id).find((channel) => channel.definition.kind === 'feishu')!;
    assert.equal(learned.operator, 'ou_ann');
    assert.equal(learned.pinned, false);
    const saved = await f.setup.save(f.ann.id, 'feishu', { values: { appSecret: '', operatorOpenId: learned.operator! } });
    assert.equal(saved.operator, 'ou_ann');
    assert.equal(saved.pinned, true);
    assert.equal(saved.running, true);
    assert.equal(ann!.stopped, 1);
    assert.equal(ann!.deps.link.closed, true);
    assert.equal(bob!.stopped, 0);
    assert.equal(bob!.deps.link.closed, false);
    assert.equal(existsSync(oldPath), false);
    assert.equal(f.started().at(-1)?.secret, 'good-secret');
    assert.equal(f.setup.list(f.bob.id).find((channel) => channel.definition.kind === 'feishu')?.running, true);
  });

  it('rejects unsafe fields, missing independent inputs and malformed identities before writing anything', async (t) => {
    const f = await fixture(t);
    const original = readFileSync(f.path, 'utf8');
    const inputs = [
      { user: 'bob', ...values('cli_a') },
      { values: { appId: 'cli_a', appSecret: 'good-secret', appSecretPath: '/arbitrary' } },
      { values: { appSecret: 'good-secret' } },
      { values: { appId: 'cli_a' } },
      { values: { appId: 'wrong', appSecret: 'good-secret' } },
      { values: { appId: 'cli_a', appSecret: 'good-secret', operatorOpenId: 'name' } },
      { values: { appId: 'cli_a', appSecret: 'good-secret', domain: 'elsewhere' } },
      { values: { appId: 'cli_a', appSecret: 'good-secret', defaultProject: 'unqualified' } },
      { values: { appId: 'cli_a', appSecret: 'good-secret', apiBaseUrl: 'http://example.com' } },
      { values: { appId: 'cli_a', appSecret: 'good-secret\n' } },
      { values: { appId: 'cli_a', appSecret: 'good-secret' }, enabled: 'yes' },
    ];
    for (const input of inputs) await assert.rejects(f.setup.save(f.ann.id, 'feishu', input), rejectsWith(400));
    await assert.rejects(f.setup.save(f.ann.id, 'telegram', { values: { token: 'bad' } }), rejectsWith(400));
    await assert.rejects(f.setup.save(f.ann.id, 'unknown', {}), rejectsWith(404));
    const admin = f.store.addUser({ username: 'admin', role: 'admin', passwordHash: 'x' });
    await assert.rejects(f.setup.save(admin.id, 'feishu', values('cli_a')), rejectsWith(403));
    assert.equal(readFileSync(f.path, 'utf8'), original);
    assert.equal(existsSync(join(f.dir, 'channel-secrets')), false);
    assert.equal(f.probes.length, 0);
  });

  it('reserves an app across accounts, including disabled entries, without revealing its owner', async (t) => {
    const f = await fixture(t);
    await f.setup.save(f.ann.id, 'feishu', { ...values('cli_shared'), enabled: false });
    await assert.rejects(f.setup.save(f.bob.id, 'feishu', values('cli_shared', 'different-secret')), (error: unknown) => {
      assert.ok(error instanceof ChannelSetupError);
      assert.equal(error.code, 'credential_in_use');
      assert.equal(error.message, 'web.channels.duplicate');
      return true;
    });
    assert.equal(f.probes.length, 0);
    assert.equal(f.disk().connectors.length, 1);
  });

  it('a rejected or timed-out credential check leaves the working receiver and configuration intact', async (t) => {
    const f = await fixture(t);
    await f.setup.save(f.ann.id, 'feishu', values('cli_ann'));
    const receiver = f.started()[0]!;
    const original = readFileSync(f.path, 'utf8');
    for (const secret of ['bad-secret', 'slow-secret']) {
      await assert.rejects(f.setup.save(f.ann.id, 'feishu', values('cli_ann', secret)), (error: unknown) => {
        assert.ok(error instanceof ChannelSetupError);
        assert.equal(error.code, 'check_failed');
        assert.equal(error.message.includes(secret), false);
        return true;
      });
      assert.equal(readFileSync(f.path, 'utf8'), original);
      assert.equal(receiver.stopped, 0);
    }
    assert.equal(readdirSync(join(f.dir, 'channel-secrets')).length, 1);
    assert.equal(f.setup.list(f.ann.id).find((channel) => channel.definition.kind === 'feishu')?.running, true);
  });

  it('keeps the page and other receivers available when a receiver fails to start', async (t) => {
    const f = await fixture(t);
    await f.setup.save(f.bob.id, 'feishu', values('cli_bob'));
    const failed = await f.setup.save(f.ann.id, 'feishu', values('cli_ann', 'start-fails'));
    assert.equal(failed.running, false);
    assert.equal(failed.error, 'web.channels.startFailed');
    assert.equal(f.setup.list(f.bob.id).find((channel) => channel.definition.kind === 'feishu')?.running, true);
    assert.equal((await fetch(`${f.url}/api/v1/health`)).status, 200);
    const fixed = await f.setup.save(f.ann.id, 'feishu', values('cli_ann'));
    assert.equal(fixed.running, true);
  });

  it('persists disable, enable and removal, deleting only web-managed credentials and account state', async (t) => {
    const f = await fixture(t);
    await f.setup.save(f.ann.id, 'feishu', values('cli_ann'));
    const receiver = f.started()[0]!;
    receiver.deps.store.set('operator_open_id', 'ou_ann');
    const disabled = await f.setup.save(f.ann.id, 'feishu', { enabled: false });
    assert.equal(disabled.enabled, false);
    assert.equal(disabled.running, false);
    assert.equal(receiver.stopped, 1);
    assert.equal(f.disk().connectors[0].enabled, false);
    const enabled = await f.setup.reconnect(f.ann.id, 'feishu');
    assert.equal(enabled.running, true);
    assert.equal(enabled.operator, 'ou_ann');
    const secretPath = f.disk().connectors[0].appSecretPath;
    await f.setup.remove(f.ann.id, 'feishu');
    assert.equal(f.disk().connectors.length, 0);
    assert.equal(existsSync(secretPath), false);
    assert.equal(f.store.keyValueStore(f.ann.id, 'feishu').get('operator_open_id'), undefined);
    assert.equal(f.setup.list(f.ann.id)[0]?.configured, false);
  });

  it('does not carry recipients or controls to another app identity', async (t) => {
    const f = await fixture(t);
    await f.setup.save(f.ann.id, 'feishu', { values: { ...values('cli_old').values, operatorOpenId: 'ou_old' } });
    const receiver = f.started()[0]!;
    receiver.deps.store.set('operator_open_id', 'ou_old');
    receiver.deps.store.set('approval_cards', 'old controls');
    const fresh = await f.setup.save(f.ann.id, 'feishu', { values: { ...values('cli_new').values, operatorOpenId: 'ou_old' } });
    assert.equal(fresh.operator, null);
    assert.equal(f.disk().connectors[0].operatorOpenId, undefined);
    assert.equal(f.store.keyValueStore(f.ann.id, 'feishu').get('approval_cards'), undefined);
  });

  it('keeps the recipient through token rotation, and reserves the same bot identity across accounts', async (t) => {
    const f = await fixture(t);
    await f.setup.save(f.ann.id, 'telegram', { values: { token: '123456:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', operatorId: '123' } });
    const first = f.started()[0]!;
    first.deps.store.set('operator_id', '123');
    first.deps.store.set('chat_id', '123');
    const rotated = await f.setup.save(f.ann.id, 'telegram', { values: { token: '123456:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb' } });
    assert.equal(rotated.operator, '123');
    assert.equal(rotated.pinned, true);
    assert.equal(f.store.keyValueStore(f.ann.id, 'telegram').get('chat_id'), '123');
    await assert.rejects(f.setup.save(f.bob.id, 'telegram', { values: { token: '123456:cccccccccccccccccccccccccccccccc' } }), rejectsWith(409, 'credential_in_use'));
    const changed = await f.setup.save(f.ann.id, 'telegram', { values: { token: '654321:dddddddddddddddddddddddddddddddd', operatorId: '123' } });
    assert.equal(changed.operator, null);
    assert.equal(changed.pinned, false);
    assert.equal(f.store.keyValueStore(f.ann.id, 'telegram').get('chat_id'), undefined);
  });

  it('keeps a broken or disabled startup entry from starting a receiver while the page remains usable', async (t) => {
    const f = await fixture(t, [
      { user: 'ann', kind: 'feishu', appId: 'cli_broken', appSecret: 'bad-secret' },
      { user: 'bob', kind: 'feishu', appId: 'cli_disabled', appSecret: 'good-secret', enabled: false },
    ]);
    const broken = f.setup.list(f.ann.id)[0]!;
    assert.equal(broken.running, false);
    assert.equal(broken.error, 'web.channels.testFailed');
    assert.equal(broken.starting, false);
    assert.equal(f.setup.list(f.bob.id)[0]?.enabled, false);
    assert.equal(f.started().length, 0);
    assert.equal((await fetch(`${f.url}/api/v1/health`)).status, 200);
    await f.setup.save(f.ann.id, 'feishu', { enabled: false });
    assert.equal(f.disk().connectors.find((entry: any) => entry.user === 'ann').enabled, false);
  });

  it('serializes concurrent account saves and refuses to overwrite a separately edited channel config', async (t) => {
    const f = await fixture(t);
    await Promise.all([
      f.setup.save(f.ann.id, 'feishu', values('cli_ann')),
      f.setup.save(f.bob.id, 'feishu', values('cli_bob')),
    ]);
    assert.deepEqual(f.disk().connectors.map((entry: any) => entry.user).sort(), ['ann', 'bob']);
    const changed = f.disk();
    changed.connectors[0].defaultProject = 'node/manual-edit';
    writeFileSync(f.path, JSON.stringify(changed));
    const original = readFileSync(f.path, 'utf8');
    await assert.rejects(f.setup.save(f.ann.id, 'feishu', values('cli_ann')), rejectsWith(409, 'settings_changed'));
    assert.equal(readFileSync(f.path, 'utf8'), original);
    assert.equal(readdirSync(join(f.dir, 'channel-secrets')).length, 2);
    assert.equal(f.started().every((receiver) => receiver.stopped === 0), true);
  });

  it('loads existing private-file configuration without deleting the user-managed file', async (t) => {
    const privateDir = mkdtempSync(join(tmpdir(), 'boss-existing-secret-'));
    const secretPath = join(privateDir, 'existing.secret');
    writeFileSync(secretPath, 'legacy-secret', { mode: 0o600 });
    const f = await fixture(t, [{ user: 'ann', kind: 'feishu', appId: 'cli_existing', appSecretPath: secretPath, operatorOpenId: 'ou_ann' }]);
    assert.equal(f.setup.list(f.ann.id)[0]?.running, true);
    assert.equal(f.setup.list(f.ann.id)[0]?.pinned, true);
    await f.setup.remove(f.ann.id, 'feishu');
    assert.equal(existsSync(secretPath), true);
  });
});
