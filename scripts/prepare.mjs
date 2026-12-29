import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { ensureDependencies } from './dependencies.mjs';
import { capture, checkout, run, SERVICES, toolsEnvironment } from './setup-common.mjs';

/** A lifecycle hook must never configure a developer's machine or another checkout. */
export function deploymentTargets({ root = checkout, env = process.env, platform = process.platform, read = capture } = {}) {
  const cli = join(realpathSync(root), 'packages/cli/dist/main.js');
  const targets = [];
  const names = SERVICES;
  for (const [role, unit, label] of [['node', names.node, names.labels.node], ['hub', names.hub, names.labels.hub]]) {
    let matched = false;
    try {
      if (platform === 'linux') {
        const properties = read('systemctl', ['--user', 'show', unit, '-p', 'LoadState', '-p', 'MainPID', '-p', 'ExecStart', '-p', 'EnvironmentFiles', '-p', 'DropInPaths'], { env });
        if (!/^LoadState=loaded$/m.test(properties)) continue;
        const escaped = cli.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        if (!new RegExp(`(?:^|[\\s="])${escaped}(?=$|[\\s;"])`).test(properties)) continue;
        matched = true;
        const pid = /^MainPID=(\d+)$/m.exec(properties)?.[1];
        let serviceEnv = { ...env };
        let args;
        if (pid && pid !== '0') {
          serviceEnv = Object.fromEntries(readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0').filter((line) => line.includes('=')).map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]));
          args = readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').filter(Boolean);
          if (!args.includes(cli)) continue;
        } else {
          // An unstarted custom service has no effective environment to inspect.
          if (/^(EnvironmentFiles|DropInPaths)=.*\S/m.test(properties)) continue;
          const argv = /\bargv\[\]=(.*?) ;/.exec(properties)?.[1];
          if (!argv || /["'\\]/.test(argv)) continue;
          args = argv.split(/\s+/);
        }
        const at = args.indexOf('--config');
        targets.push({ role, configPath: at < 0 ? undefined : args[at + 1], env: serviceEnv, ...interpreterOf(args) });
      } else if (platform === 'darwin') {
        const definition = read('launchctl', ['print', `gui/${process.getuid()}/${label}`], { env });
        if (!definition.includes(cli)) continue;
        // The installer writes standard plists; inspect only those, never guess a
        // custom launchd environment from a different deployment.
        matched = true;
        const path = join(env.HOME, 'Library/LaunchAgents', label + '.plist');
        const plist = JSON.parse(read('plutil', ['-convert', 'json', '-o', '-', path], { env }));
        if (!Array.isArray(plist.ProgramArguments) || !plist.ProgramArguments.includes(cli)) continue;
        const at = plist.ProgramArguments.indexOf('--config');
        targets.push({ role, configPath: at < 0 ? undefined : plist.ProgramArguments[at + 1], env: { ...env, ...plist.EnvironmentVariables }, ...interpreterOf(plist.ProgramArguments) });
      }
    } catch (error) {
      // A deployment we identified must not silently miss preparation merely
      // because its effective environment could not be inspected.
      if (matched) throw error;
    }
  }
  return targets;
}

/**
 * The interpreter a service runs, the first word of its command. The checkout's
 * native modules are built for it, so whatever integration writes for that service
 * to run later, the Claude wrapper, the terminal host, the hooks and the launcher,
 * names it too, and never the Node that happened to run the build.
 */
function interpreterOf(args) {
  const first = args[0];
  return typeof first === 'string' && isAbsolute(first) ? { interpreter: first } : {};
}

export async function prepareDeployment({ root = checkout, integrate = false, targets = deploymentTargets({ root }), prepare = ensureDependencies, execute = run } = {}) {
  for (const target of targets) {
    // Check each service's tools in the environment its integration runs with.
    // Services' PATHs can differ: a Hub unit from before managed tools lacks
    // ~/.local/bin, so the user's pnpm the Node finds is not the Hub's.
    const env = toolsEnvironment(target.env);
    // A service does not know the language of the installation that this is part of.
    if (process.env.BOSS_SETUP_LANGUAGE) env.BOSS_SETUP_LANGUAGE = process.env.BOSS_SETUP_LANGUAGE;
    if (!integrate) await prepare({ root, roles: [target.role], env });
    else {
      const args = [join(root, 'scripts/install.mjs'), '--integrate', '--role', target.role, ...(target.configPath ? ['--config', target.configPath] : [])];
      // Integration runs on the service's own interpreter: an update builds on whatever
      // Node its PATH finds first, and what it wrote from there pointed at that one.
      await execute(target.interpreter ?? process.execPath, args, { cwd: root, env });
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    // The hook is in the new checkout: even an updater from before this feature
    // executes the new dependency policy on its very first pnpm install/build.
    if (existsSync(join(checkout, 'package.json'))) await prepareDeployment({ integrate: process.argv.includes('--integrate') });
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}
