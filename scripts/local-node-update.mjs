import { createHash } from 'node:crypto';
import { createConnection } from 'node:net';
import { join } from 'node:path';
import { runsCheckout } from './update.mjs';
import { SERVICES } from './setup-common.mjs';

const failure = (name = 'nodeUnavailable') => Object.assign(new Error(name), { key: `hubUpdate.${name}` });

export function runtimeMaintenance(path, action = 'probe', updateId) {
  return new Promise((resolve, reject) => {
    const socket = createConnection(path);
    let text = '';
    const timer = setTimeout(() => finish(failure()), 5000);
    const finish = (error, answer) => {
      clearTimeout(timer);
      socket.destroy();
      if (error) reject(error); else resolve(answer);
    };
    socket.once('error', () => finish(failure()));
    socket.once('connect', () => socket.write(JSON.stringify({ kind: 'maintenance', v: 1, action, update_id: updateId }) + '\n'));
    socket.on('data', (data) => {
      text += data.toString();
      if (text.length > 16 * 1024) return finish(failure());
      if (!text.includes('\n')) return;
      try {
        const answer = JSON.parse(text.slice(0, text.indexOf('\n')));
        if (answer.ok !== true) return finish(failure(answer.error === 'busy' || answer.error === 'locked' ? 'nodeBusy' : 'nodeUnavailable'));
        if (!answer.features?.includes('runtime.pinned') || typeof answer.source !== 'string' || typeof answer.busy !== 'boolean') return finish(failure());
        finish(null, answer);
      } catch { finish(failure()); }
    });
    socket.once('end', () => finish(failure()));
  });
}

function words(value) {
  const result = [];
  let current = '', quote = '', started = false;
  for (let index = 0; index < value.length; index++) {
    const character = value[index];
    if (character === '\\') {
      const hex = /^x([0-9a-f]{2})/i.exec(value.slice(index + 1));
      if (hex) { current += String.fromCharCode(parseInt(hex[1], 16)); index += 3; }
      else { if (++index >= value.length) throw failure(); current += value[index]; }
      started = true;
    } else if (quote) {
      if (character === quote) quote = ''; else current += character;
    } else if (character === '"' || character === "'") { quote = character; started = true; }
    else if (/\s/.test(character)) {
      if (started) result.push(current);
      current = ''; started = false;
    } else { current += character; started = true; }
  }
  if (quote) throw failure();
  if (started) result.push(current);
  return result;
}

export async function localNodeDeployment({ root, env, platform, uid, capture, maintenance = runtimeMaintenance }) {
  const names = SERVICES;
  let definition;
  try {
    definition = platform === 'linux'
      ? capture('systemctl', ['--user', 'show', '--property=LoadState', '--property=ExecStart', '--property=Environment', '--property=EnvironmentFiles', '--property=MainPID', names.node], { cwd: root, env })
      : capture('launchctl', ['print', `gui/${uid}/${names.labels.node}`], { cwd: root, env });
  } catch (error) {
    if (platform === 'darwin' && error.status === 113) return null;
    throw failure();
  }
  if (platform === 'linux' && /^LoadState=not-found$/m.test(definition)) return null;
  const cli = join(root, 'packages/cli/dist/main.js');
  if (!runsCheckout(definition, cli)) return null;
  let args, entries, pid;
  if (platform === 'linux') {
    if (!/^LoadState=loaded$/m.test(definition) || /^EnvironmentFiles=.+/m.test(definition)) throw failure();
    args = words(/\bargv\[\]=(.*?) ;/m.exec(definition)?.[1] ?? '');
    entries = words(/^Environment=(.*)$/m.exec(definition)?.[1] ?? '');
    pid = Number(/^MainPID=(\d+)$/m.exec(definition)?.[1]);
  } else {
    args = (/\barguments = \{\n([\s\S]*?)\n\s*\}/.exec(definition)?.[1] ?? '').split('\n').map((line) => line.trim()).filter(Boolean);
    entries = [...definition.matchAll(/^\s*(HOME|BOSS_HOME|BOSS_CONFIG) => (.+)$/gm)].map((match) => `${match[1]}=${match[2]}`);
    pid = Number(/\bpid = (\d+)/.exec(definition)?.[1]);
  }
  if (!pid || args[1] !== cli || args[2] !== 'start' || !(args.length === 3 || args.length === 5 && args[3] === '--config')) throw failure();
  const nodeEnv = { ...env };
  delete nodeEnv.BOSS_HOME;
  delete nodeEnv.BOSS_CONFIG;
  for (const entry of entries) {
    const match = /^(HOME|BOSS_HOME|BOSS_CONFIG)=(.*)$/.exec(entry);
    if (match) nodeEnv[match[1]] = match[2];
  }
  let config;
  try {
    config = JSON.parse(capture(args[0], [join(root, 'packages/cli/dist/local-node-update.js'), ...args.slice(4)], { cwd: root, env: nodeEnv }));
  } catch { throw failure(); }
  if (!['config_path', 'home', 'socket_path', 'token_hash'].every((key) => typeof config[key] === 'string' && config[key])) throw failure();
  const runtime = await maintenance(config.socket_path);
  if (!runtime.build?.commit || runtime.build.dirty) throw failure();
  return { ...config, interpreter: args[0], pid, source: runtime.source, runtime_build: runtime.build, busy: runtime.busy,
    definition: createHash('sha256').update(JSON.stringify({ args, entries })).digest('hex') };
}

export function sameLocalNode(first, second) {
  return !!first && !!second && ['config_path', 'home', 'user_home', 'socket_path', 'token_hash', 'source', 'interpreter', 'definition', 'pid'].every((key) => first[key] === second[key]);
}
