import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { createLogger } from '@boss/protocol';
import {
  HubConfigError,
  hubEndpoints,
  isLoopbackHost,
  loadHubServerConfig,
  parseHubLinkConfig,
  parseHubServerConfig,
} from './config.js';
import { TokenError, generateToken, writeTokenFile } from './tokens.js';

/**
 * Both configurations guard one thing above all: a token must not cross a network in
 * the clear by accident. Plain text off loopback is refused unless it is asked for by
 * name.
 */

const env = { BOSS_HOME: '/srv/boss' };
const quiet = createLogger({ write: () => {} });

describe('parseHubServerConfig', () => {
  it('defaults to loopback, plain http, and paths under BOSS_HOME', () => {
    const config = parseHubServerConfig({}, { env });
    assert.deepEqual(config, {
      configPath: null,
      listen: { host: '127.0.0.1', port: 7878 },
      publicUrl: null,
      tls: null,
      insecure: false,
      databasePath: '/srv/boss/hub.db',
      eventBufferSize: 1000,
      logLevel: 'info',
      allowedOrigins: [],
      language: null,
      connectors: [],
      assistant: { keyPath: '/srv/boss/deepseek.key', model: 'deepseek-flash', baseUrl: 'https://api.deepseek.com/anthropic' },
    });
  });

  it('turns the Assistant off with false, and refuses a model address with credentials', () => {
    assert.equal(parseHubServerConfig({ assistant: false }, { env }).assistant, null);
    assert.deepEqual(parseHubServerConfig({ assistant: { keyPath: 'keys/ds.key', model: 'deepseek-v4-pro', baseUrl: 'http://127.0.0.1:18080/' } }, { env, configPath: '/etc/boss/hub.json' }).assistant,
      { keyPath: '/etc/boss/keys/ds.key', model: 'deepseek-v4-pro', baseUrl: 'http://127.0.0.1:18080' });
    for (const assistant of ['on', { model: 'bad model' }, { baseUrl: 'https://user:pass@api.example/' }, { baseUrl: 'ftp://x' }]) {
      assert.throws(() => parseHubServerConfig({ assistant }, { env }), HubConfigError);
    }
  });

  it('keeps upstream settings opaque, scoped to a User and kind', () => {
    const connectors = [
      { user: 'ann', kind: 'test', credentialPath: 'private.secret' },
      { user: 'bob', kind: 'test' },
      { user: 'ann', kind: 'other' },
    ];
    assert.deepEqual(parseHubServerConfig({ connectors }, { env }).connectors, connectors);
    for (const connectors of [{}, null, ['bad'], [{ kind: 'test' }], [{ user: 'Admin', kind: 'test' }], [{ user: 'ann', kind: '' }]]) {
      assert.throws(() => parseHubServerConfig({ connectors }, { env }), HubConfigError);
    }
    assert.throws(() => parseHubServerConfig({ connectors: [{ user: 'ann', kind: 'test' }, { user: 'ann', kind: 'test' }] }, { env }), /more than one/);
  });

  it('takes listen as host:port or as an object', () => {
    assert.deepEqual(parseHubServerConfig({ listen: '127.0.0.2:9000' }, { env }).listen, { host: '127.0.0.2', port: 9000 });
    assert.deepEqual(parseHubServerConfig({ listen: '[::1]:9000' }, { env }).listen, { host: '::1', port: 9000 });
    assert.deepEqual(parseHubServerConfig({ listen: ':9000' }, { env }).listen, { host: '127.0.0.1', port: 9000 });
    assert.deepEqual(parseHubServerConfig({ listen: { port: 0 } }, { env }).listen, { host: '127.0.0.1', port: 0 });
    assert.throws(() => parseHubServerConfig({ listen: 'nope' }, { env }), /listen "nope" is not host:port/);
    assert.throws(() => parseHubServerConfig({ listen: { port: 70000 } }, { env }), /listen.port/);
  });

  it('refuses a non-loopback address without tls', () => {
    assert.throws(() => parseHubServerConfig({ listen: '0.0.0.0:7878' }, { env }), (error: unknown) => {
      assert.ok(error instanceof HubConfigError);
      assert.match(error.message, /in the clear/);
      return true;
    });
  });

  it('allows it with insecure, or with tls resolved beside the config file', () => {
    assert.equal(parseHubServerConfig({ listen: '0.0.0.0:7878', insecure: true }, { env }).insecure, true);
    const config = parseHubServerConfig(
      { listen: '0.0.0.0:7878', tls: { cert: 'cert.pem', key: '/abs/key.pem' } },
      { env, configPath: '/etc/boss/hub.json' },
    );
    assert.deepEqual(config.tls, { certPath: '/etc/boss/cert.pem', keyPath: '/abs/key.pem' });
    assert.equal(config.configPath, '/etc/boss/hub.json');
  });

  it('reuses only an unambiguous trusted HTTPS origin for IM file links', () => {
    assert.equal(parseHubServerConfig({ allowedOrigins: ['https://a.example/'] }, { env }).publicUrl, 'https://a.example');
    for (const allowedOrigins of [[], ['https://a.example', 'https://b.example'], ['http://a.example'], ['https://a.example/path'], ['https://user:password@a.example']]) {
      assert.equal(parseHubServerConfig({ allowedOrigins }, { env }).publicUrl, null);
    }
    assert.equal(parseHubServerConfig({ publicUrl: null, allowedOrigins: ['https://a.example'] }, { env }).publicUrl, null);
    assert.equal(parseHubServerConfig({ publicUrl: 'https://b.example', allowedOrigins: ['https://a.example'] }, { env }).publicUrl, 'https://b.example');
  });

  it('loads from a file and says what to run when there is none', () => {
    const dir = mkdtempSync(join(tmpdir(), 'boss-hqconfig-'));
    const path = join(dir, 'hub.json');
    writeFileSync(path, JSON.stringify({ databasePath: 'hub.db' }));
    assert.equal(loadHubServerConfig(path, env).databasePath, join(dir, 'hub.db'));
    assert.throws(() => loadHubServerConfig(join(dir, 'missing.json'), env), /boss hq init/);
    writeFileSync(path, '[]');
    assert.throws(() => loadHubServerConfig(path, env), /JSON object/);
  });
});

describe('host helpers', () => {
  it('knows loopback when it sees it', () => {
    for (const host of ['127.0.0.1', '127.1.2.3', 'localhost', '::1', '[::1]', 'LOCALHOST']) assert.ok(isLoopbackHost(host), host);
    for (const host of ['0.0.0.0', '10.0.0.1', '::', 'hub.example', '128.0.0.1']) assert.equal(isLoopbackHost(host), false, host);
  });
});

describe('parseHubLinkConfig', () => {
  it('reads the Node token from a file resolved against the base dir', () => {
    const dir = mkdtempSync(join(tmpdir(), 'boss-hqlink-'));
    const token = generateToken('node');
    writeTokenFile(join(dir, 'hub-node.token'), token);
    const config = parseHubLinkConfig(
      { url: 'https://hub.example:7878/', tokenPath: 'hub-node.token' },
      { logger: quiet, env: {}, baseDir: dir },
    );
    assert.deepEqual(config, {
      url: 'https://hub.example:7878/',
      nodeUrl: 'wss://hub.example:7878/node/v1',
      httpBase: 'https://hub.example:7878',
      token,
      tokenPath: join(dir, 'hub-node.token'),
      caPath: null,
      allowInsecure: false,
    });
  });

  it('falls back to BOSS_HUB_TOKEN, and refuses a sign-in token there', () => {
    const token = generateToken('node');
    const config = parseHubLinkConfig({ url: 'https://hub.example' }, { logger: quiet, env: { BOSS_HUB_TOKEN: ` ${token}\n` } });
    assert.equal(config.token, token);
    assert.equal(config.tokenPath, null);
    assert.throws(
      () => parseHubLinkConfig({ url: 'https://hub.example' }, { logger: quiet, env: { BOSS_HUB_TOKEN: generateToken('user') } }),
      TokenError,
    );
  });

  it('refuses to guess when there is no token or no url', () => {
    assert.throws(() => parseHubLinkConfig({ url: 'https://hub.example' }, { logger: quiet, env: {} }), /BOSS_HUB_TOKEN is empty/);
    assert.throws(() => parseHubLinkConfig({}, { logger: quiet, env: {} }), HubConfigError);
  });

  it('never puts the token in an error', () => {
    const token = generateToken('node');
    assert.throws(
      () => parseHubLinkConfig({ url: 'ws://hub.example' }, { logger: quiet, env: { BOSS_HUB_TOKEN: token } }),
      (error: unknown) => !(error as Error).message.includes(token),
    );
  });
});

describe('hubEndpoints', () => {
  it('maps http to ws and https to wss, keeping a path prefix', () => {
    assert.deepEqual(hubEndpoints('http://127.0.0.1:7878', false), {
      nodeUrl: 'ws://127.0.0.1:7878/node/v1',
      httpBase: 'http://127.0.0.1:7878',
    });
    assert.deepEqual(hubEndpoints('wss://hub.example/boss//', false), {
      nodeUrl: 'wss://hub.example/boss/node/v1',
      httpBase: 'https://hub.example/boss',
    });
  });

  it('refuses plain text to a non-loopback host unless allowed', () => {
    assert.throws(() => hubEndpoints('ws://hub.example:7878', false), /in the clear/);
    assert.throws(() => hubEndpoints('http://10.0.0.5:7878', false), HubConfigError);
    assert.equal(hubEndpoints('ws://hub.example:7878', true).nodeUrl, 'ws://hub.example:7878/node/v1');
    assert.equal(hubEndpoints('ws://[::1]:7878', false).httpBase, 'http://[::1]:7878');
  });

  it('refuses other schemes and non-URLs', () => {
    assert.throws(() => hubEndpoints('ftp://hub.example', true), /not ftp:/);
    assert.throws(() => hubEndpoints('hub.example:7878x', true), HubConfigError);
  });
});
