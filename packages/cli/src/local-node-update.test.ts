import assert from 'node:assert/strict';
import { it } from 'node:test';

const helper = await import(new URL('../../../scripts/local-node-update.mjs', import.meta.url).href) as {
  localNodeDeployment(options: Record<string, unknown>): Promise<Record<string, any> | null>;
  sameLocalNode(first: unknown, second: unknown): boolean;
};

function fixture(platform = 'linux') {
  const root = '/srv/boss';
  let definition = `LoadState=loaded\nMainPID=1234\nExecStart={ path=/opt/node ; argv[]=/opt/node ${root}/packages/cli/dist/main.js start --config "/srv/node config.json" ; ignore_errors=no ; }\nEnvironment=BOSS_HOME=/srv/node-home HOME=/home/node\nEnvironmentFiles=\n`;
  const children: Array<{ command: string; args: string[]; env: Record<string, string> }> = [];
  let probes = 0;
  const options = { root, platform, uid: 500, env: { HOME: '/home/hub', BOSS_HOME: '/srv/hub', BOSS_CONFIG: '/srv/hub-config.json' },
    capture: (command: string, args: string[], options: { env: Record<string, string> }) => {
      if (command === 'systemctl' || command === 'launchctl') return definition;
      children.push({ command, args, env: options.env });
      return JSON.stringify({ config_path: args[1], home: options.env.BOSS_HOME, user_home: options.env.HOME, token_hash: 'hash', socket_path: '/srv/runtime.sock' });
    },
    maintenance: async (path: string) => { probes++; assert.equal(path, '/srv/runtime.sock'); return { busy: false, source: 'source', build: { commit: 'a'.repeat(40), dirty: false } }; },
  };
  return { options, children, probes: () => probes, definition: (value: string) => { definition = value; } };
}

it('uses the Node service interpreter, explicit config and environment instead of the Hub configuration', async () => {
  const fixtureState = fixture();
  const result = await helper.localNodeDeployment(fixtureState.options);
  assert.equal(result?.pid, 1234);
  assert.equal(result?.source, 'source');
  assert.equal(result?.config_path, '/srv/node config.json');
  assert.equal(fixtureState.children[0]?.command, '/opt/node');
  assert.equal(fixtureState.children[0]?.env.BOSS_HOME, '/srv/node-home');
  assert.equal(fixtureState.children[0]?.env.HOME, '/home/node');
  assert.equal(fixtureState.children[0]?.env.BOSS_CONFIG, undefined);
  assert.equal(helper.sameLocalNode(result, { ...result, pid: 999 }), false);
  assert.equal(helper.sameLocalNode(result, { ...result, token_hash: 'another' }), false);
});

it('ignores missing or separately deployed Nodes and refuses an unreadable environment or stopped shared service', async () => {
  for (const definition of ['LoadState=not-found\n', 'LoadState=loaded\nExecStart=/another/packages/cli/dist/main.js start\n']) {
    const fixtureState = fixture();
    fixtureState.definition(definition);
    assert.equal(await helper.localNodeDeployment(fixtureState.options), null);
    assert.equal(fixtureState.probes(), 0);
  }
  for (const properties of ['MainPID=0\n', 'MainPID=123\nEnvironmentFiles=/private/environment\n']) {
    const fixtureState = fixture();
    fixtureState.definition(`LoadState=loaded\nExecStart={ argv[]=/opt/node /srv/boss/packages/cli/dist/main.js start ; }\n${properties}`);
    await assert.rejects(helper.localNodeDeployment(fixtureState.options), { key: 'hubUpdate.nodeUnavailable' });
  }
});

it('reads the loaded macOS service arguments and environment without claiming other checkouts', async () => {
  const fixtureState = fixture('darwin');
  fixtureState.definition('state = running\npid = 456\narguments = {\n /opt/node\n /srv/boss/packages/cli/dist/main.js\n start\n --config\n /srv/mac.json\n}\nenvironment = {\n BOSS_HOME => /srv/mac-home\n HOME => /Users/op\n}\n');
  const result = await helper.localNodeDeployment(fixtureState.options);
  assert.equal(result?.pid, 456);
  assert.equal(result?.config_path, '/srv/mac.json');
  assert.equal(fixtureState.children[0]?.env.HOME, '/Users/op');
  assert.equal(fixtureState.children[0]?.env.BOSS_HOME, '/srv/mac-home');
});
