#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { SERVICES } from './setup-common.mjs';

const targets = ['node', 'hub', 'all'];
/** What each target is called on the command line. */
const TARGETS = { leader: 'node', hq: 'hub', all: 'all' };
const defaultTranslator = async () => {
  const { translator } = await import('../packages/i18n/dist/index.js');
  return translator(Intl.DateTimeFormat().resolvedOptions().locale);
};

export async function assertNoPendingApprovals(status, i18n) {
  let report;
  try {
    report = await status();
    if (!Array.isArray(report?.pendingApprovals)) throw new Error();
  } catch {
    throw new Error(i18n.t('serviceRestart.statusFailed'));
  }
  if (report.pendingApprovals.length > 0 && !(report.runtimeRunning && report.runtimePinned)) {
    throw new Error(i18n.t('serviceRestart.pending', { count: report.pendingApprovals.length }));
  }
}

/**
 * Use the installed service definitions, preserving their executable, config and
 * environment. Check every selected service and pending Node Approvals before
 * sending any restart request.
 */
export async function restartServices(target, {
  platform = process.platform,
  uid = process.getuid?.(),
  run = (command, args) => execFileSync(command, args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 60_000,
  }),
  status = async () => {
    const { collectStatus } = await import('../packages/cli/dist/status.js');
    return collectStatus();
  },
  i18n,
  log = console.log,
  names = SERVICES,
} = {}) {
  const units = { node: names.node, hub: names.hub };
  const labels = { node: names.labels.node, hub: names.labels.hub };
  i18n ??= await defaultTranslator();
  if (!targets.includes(target)) throw new Error(i18n.t('serviceRestart.usage'));
  if (platform !== 'linux' && platform !== 'darwin') {
    throw new Error(i18n.t('serviceRestart.unsupportedPlatform', { platform }));
  }

  const selected = target === 'all' ? ['hub', 'node'] : [target];
  const serviceNames = selected.map((name) => platform === 'linux' ? units[name] : `gui/${uid}/${labels[name]}`);
  const execute = (command, args) => {
    try {
      return run(command, args);
    } catch {
      throw new Error(i18n.t('serviceRestart.commandFailed', { command: [command, ...args].join(' ') }));
    }
  };

  for (const service of serviceNames) {
    if (platform === 'linux') {
      const state = execute('systemctl', ['--user', 'show', '--property=LoadState', '--value', service]).trim();
      if (state !== 'loaded') {
        throw new Error(i18n.t('serviceRestart.unavailable', { service, state }));
      }
    } else {
      execute('launchctl', ['print', service]);
    }
  }

  if (selected.includes('node')) {
    await assertNoPendingApprovals(status, i18n);
  }

  log(i18n.t('serviceRestart.restarting', { services: serviceNames.join(', ') }));
  if (platform === 'linux') {
    execute('systemctl', ['--user', 'restart', ...serviceNames]);
    for (const service of serviceNames) {
      execute('systemctl', ['--user', 'is-active', '--quiet', service]);
    }
  } else {
    for (const service of serviceNames) {
      execute('launchctl', ['kickstart', '-k', service]);
      if (!/\bstate = running\b/.test(execute('launchctl', ['print', service]))) {
        throw new Error(i18n.t('serviceRestart.notRunning', { service }));
      }
    }
  }
  log(i18n.t('serviceRestart.restarted', { services: serviceNames.join(', ') }));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const argv = process.argv.slice(2);
  const i18n = await defaultTranslator();
  if (argv.length === 1 && (argv[0] === '--help' || argv[0] === '-h')) {
    console.log(i18n.t('serviceRestart.usage'));
  } else if (argv.length !== 1 || !Object.hasOwn(TARGETS, argv[0])) {
    console.error(i18n.t('serviceRestart.usage'));
    process.exitCode = 2;
  } else {
    try {
      await restartServices(TARGETS[argv[0]], { i18n });
    } catch (error) {
      console.error(error.message);
      process.exitCode = 1;
    }
  }
}
