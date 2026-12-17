import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { HubConfigError, HubStore, HubStoreError, hashToken, tokenScope, verifyPassword } from '@boss/hub';
import {
  runAddNode,
  runAddUser,
  runHubInit,
  runListNodes,
  runListUsers,
  runResetPassword,
} from './hub.js';

/**
 * `boss hq …`, against a throwaway `BOSS_HOME`. Nothing here listens on a port:
 * enrolment works on the store directly, which is the point of it.
 */

function home(): { env: NodeJS.ProcessEnv; configPath: string; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), 'boss-hq-cli-'));
  return { env: { BOSS_HOME: dir }, configPath: join(dir, 'hub.json'), dir };
}

const mode = (path: string) => statSync(path).mode & 0o777;

describe('boss hq init', () => {
  it('writes a private config and creates the Admin, whose password it shows once', async () => {
    const { env, configPath, dir } = home();
    const result = await runHubInit({ configPath, env });
    assert.equal(result.created, true);
    assert.equal(result.admin?.username, 'admin');
    assert.equal(result.url, 'http://127.0.0.1:7878/');
    assert.equal(mode(configPath), 0o600);
    assert.deepEqual(JSON.parse(readFileSync(configPath, 'utf8')).listen, '127.0.0.1:7878');
    const store = new HubStore(join(dir, 'hub.db'));
    try {
      const admin = store.userByName('admin');
      assert.equal(admin?.role, 'admin');
      assert.ok(await verifyPassword(result.admin!.password, admin!.password_hash));
    } finally {
      store.close();
    }
    assert.equal(existsSync(join(dir, 'hub-operator.token')), false, 'no Operator token any more');
  });

  it('leaves an existing config alone', async () => {
    const { env, configPath } = home();
    await runHubInit({ configPath, env });
    const before = readFileSync(configPath, 'utf8');
    const again = await runHubInit({ configPath, env, listen: '127.0.0.1:9999' });
    assert.equal(again.created, false);
    assert.equal(again.admin, null, 'the Admin is made once');
    assert.equal(readFileSync(configPath, 'utf8'), before);
  });

  it('makes the Admin for a Hub from before accounts, config untouched', async () => {
    const { env, configPath, dir } = home();
    writeFileSync(configPath, `${JSON.stringify({ listen: '127.0.0.1:7878' })}\n`);
    const result = await runHubInit({ configPath, env });
    assert.equal(result.created, false);
    assert.equal(result.admin?.username, 'admin');
    const store = new HubStore(join(dir, 'hub.db'));
    try {
      assert.ok(store.hasAdmin());
    } finally {
      store.close();
    }
  });

  it('keeps the accounts on --force, so nobody is signed out', async () => {
    const { env, configPath } = home();
    await runHubInit({ configPath, env });
    const forced = await runHubInit({ configPath, env, force: true, listen: '127.0.0.1:9999' });
    assert.equal(forced.created, true);
    assert.equal(forced.admin, null);
    assert.equal(forced.url, 'http://127.0.0.1:9999/');
    assert.deepEqual(runListUsers({ configPath, env }).map((row) => row.username), ['admin']);
  });

  it('refuses a plain-text listen on the network, unless told it is private', async () => {
    const { env, configPath } = home();
    await assert.rejects(runHubInit({ configPath, env, listen: '0.0.0.0:7878' }), (error: Error) => {
      assert.ok(error instanceof HubConfigError);
      assert.match(error.message, /insecure/);
      return true;
    });
    assert.throws(() => statSync(configPath), 'nothing was written');

    const result = await runHubInit({ configPath, env, listen: '0.0.0.0:7878', insecure: true });
    assert.equal(result.created, true);
    assert.equal(result.url, 'http://<this-machine>:7878/');
    assert.equal(JSON.parse(readFileSync(configPath, 'utf8')).insecure, true);
  });
});

describe('boss hq add-user / reset-password / users', () => {
  it('adds a User with a generated password, and refuses a taken or bad name', async () => {
    const { env, configPath, dir } = home();
    await runHubInit({ configPath, env });
    const { user, password } = await runAddUser({ configPath, env, username: 'ann' });
    assert.equal(user.role, 'user');
    assert.equal(password.length, 16);
    assert.doesNotMatch(readFileSync(join(dir, 'hub.db')).toString('latin1'), new RegExp(password), 'only the hash is kept');
    await assert.rejects(runAddUser({ configPath, env, username: 'ann' }), /already exists/);
    await assert.rejects(runAddUser({ configPath, env, username: 'Ann Smith' }), /username/);
    assert.equal((await runAddUser({ configPath, env, username: 'root', role: 'admin' })).user.role, 'admin');
  });

  it('resets any password, the Admin\'s included', async () => {
    const { env, configPath, dir } = home();
    await runHubInit({ configPath, env });
    const password = await runResetPassword({ configPath, env, username: 'admin' });
    const store = new HubStore(join(dir, 'hub.db'));
    try {
      assert.ok(await verifyPassword(password, store.userByName('admin')!.password_hash));
    } finally {
      store.close();
    }
    await assert.rejects(runResetPassword({ configPath, env, username: 'ghost' }), /no User named "ghost"/);
  });

  it('lists the accounts, never a hash', async () => {
    const { env, configPath } = home();
    await runHubInit({ configPath, env });
    await runAddUser({ configPath, env, username: 'ann' });
    runAddNode({ configPath, env, name: 'edge', user: 'ann' });
    const rows = runListUsers({ configPath, env });
    assert.deepEqual(rows.map((row) => [row.username, row.role, row.nodes]), [['admin', 'admin', 0], ['ann', 'user', 1]]);
    assert.doesNotMatch(JSON.stringify(rows), /scrypt/);
  });
});

describe('boss hq add-leader / remove-leader / leaders', () => {
  async function initialised() {
    const h = home();
    await runHubInit({ configPath: h.configPath, env: h.env });
    await runAddUser({ configPath: h.configPath, env: h.env, username: 'ann' });
    return h;
  }

  function storedHash(dir: string, name: string): string | undefined {
    const store = new HubStore(join(dir, 'hub.db'));
    try {
      return store.node(name)?.token_hash;
    } finally {
      store.close();
    }
  }

  it('enrols a Node, keeping only the hash of the token it shows', async () => {
    const { env, configPath, dir } = await initialised();
    const result = runAddNode({ configPath, env, name: 'edge', user: 'ann' });
    assert.equal(result.node, 'edge');
    assert.equal(result.rotated, false);
    assert.equal(tokenScope(result.token), 'node');
    assert.equal(storedHash(dir, 'edge'), hashToken(result.token));
    assert.doesNotMatch(readFileSync(join(dir, 'hub.db')).toString('latin1'), new RegExp(result.token));
  });

  it('gives the Node its hub section', async () => {
    const { env, configPath } = await initialised();
    const result = runAddNode({ configPath, env, name: 'edge', user: 'ann' });
    // Relative to the Leader's config directory, `~/.boss`.
    assert.deepEqual(JSON.parse(result.snippet), { hub: { url: 'ws://127.0.0.1:7878', tokenPath: 'hub-node.token' } });
    assert.equal(result.tokenPath, 'hub-node.token');
    const proxied = runAddNode({ configPath, env, name: 'other', user: 'ann', url: 'wss://hub.example.com' });
    assert.equal(JSON.parse(proxied.snippet).hub.url, 'wss://hub.example.com');
  });

  it('refuses a duplicate and a bad name', async () => {
    const { env, configPath } = await initialised();
    runAddNode({ configPath, env, name: 'edge', user: 'ann' });
    assert.throws(() => runAddNode({ configPath, env, name: 'edge', user: 'ann' }), HubStoreError);
    assert.throws(() => runAddNode({ configPath, env, name: 'Bad_Name', user: 'ann' }), /not a Node name/);
    assert.throws(() => runAddNode({ configPath, env, name: '-leading', user: 'ann' }), /not a Node name/);
  });

  it('gives every Node an owner, and never the Admin', async () => {
    const { env, configPath } = await initialised();
    assert.throws(() => runAddNode({ configPath, env, name: 'edge' }), /--user/);
    assert.throws(() => runAddNode({ configPath, env, name: 'edge', user: 'ghost' }), /no User named "ghost"/);
    assert.throws(() => runAddNode({ configPath, env, name: 'edge', user: 'admin' }), /Admin owns no Nodes/);
    runAddNode({ configPath, env, name: 'edge', user: 'ann' });
    assert.deepEqual(runListNodes({ configPath, env }).map((row) => [row.name, row.owner]), [['edge', 'ann']]);
  });

  it('rotates an enrolled Node’s token, and only an enrolled one', async () => {
    const { env, configPath, dir } = await initialised();
    const first = runAddNode({ configPath, env, name: 'edge', user: 'ann' });
    const rotated = runAddNode({ configPath, env, name: 'edge', rotate: true });
    assert.equal(rotated.rotated, true);
    assert.notEqual(rotated.token, first.token);
    assert.equal(storedHash(dir, 'edge'), hashToken(rotated.token));
    assert.throws(() => runAddNode({ configPath, env, name: 'ghost', rotate: true }), /no Node named "ghost"/);
  });
});
