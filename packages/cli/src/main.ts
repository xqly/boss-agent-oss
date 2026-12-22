#!/usr/bin/env node
import './tool-path.js';
import { defaultSocketPath, defaultAuditLogPath, ConfigError, loadConfig } from '@boss/daemon';
import { buildHookCommand } from './hook-command.js';
import { formatChecks, runDoctor, worstStatus } from './doctor.js';
import { runInit } from './init.js';
import { runObserve } from './observe.js';
import { runService } from './service.js';
import { collectStatus, formatStatus } from './status.js';
import { LogFormatter, LogsSource, followLogs } from './logs.js';
import { runStart, runRuntime } from './start.js';
import { ServiceLogsError, formatLogEntry, runServiceLogs, serviceLogsLanguage } from './service-logs.js';
import {
  formatNodes,
  formatUsers,
  runAddNode,
  runAddUser,
  runHubInit,
  runHubStart,
  runListNodes,
  runListUsers,
  runRemoveNode,
  runResetPassword,
} from './hub.js';
import { BOSS_VERSION } from './version.js';
import { runTerminal, runAttach } from './terminal.js';
import { runAgentCommand } from './agent-command.js';
import { agentPaths, locateAgent } from './agent-locate.js';
import { resolveCodexHooksPath } from './codex-hooks.js';
import { trustOwnCodexHooks } from '@boss/agent-codex';
import { formatSecretaryLog, runSecretaryLog } from './secretary-log.js';
import { OWNER_SENTINEL, type LogLevel } from '@boss/protocol';
import { english, translator, type MessageKey } from '@boss/i18n';
import { TerminalHostError } from '@boss/agent-claude';

const USAGE = `boss — Boss Agent: your coding agents' interns, driven from an instant-messaging client

  boss init [--project <name>] [--cwd <dir>] [--connector telegram|feishu|dingtalk]
            [--hq <url>] [--force]
        ${english.t('hubConfig.initHelp')}

  boss desk start|stage [--config <path>] [--json]
        ${english.t('recovery.runtimeHelp')}

  boss start [--config <path>] [--log-level debug|info|warn|error] [--json]
        ${english.t('hubConfig.startHelp')}

  boss status [--config <path>] [--json]
        Interns, pending Approvals and the hook audit tail. Works with the
        Leader stopped.

  boss terminal install|uninstall|start [--config <path>]
        ${english.t('terminal.help')}

  boss attach <intern-id> [--config <path>]
        ${english.t('terminal.attachHelp')}

  boss agent list [--refresh] [--json] [--config <path>]
  boss agent install|update|remove claude|codex [--config <path>]
        This Leader's agents: which it runs, from where and at which version.
        install downloads Boss Agent's own copy from the agent's maker, update
        updates whichever copy it runs, remove removes Boss Agent's copy.

  boss logs [<intern-or-project>] [-f|--follow] [-n|--lines <n>] [--json]
                [--config <path>]
        What interns did, from the EventLog: prompts, output, tools, Approvals
        and how they were decided. Narrow it to one intern (any prefix of its id)
        or a Project. Works with the Leader stopped.

  boss service-logs [--source node|runtime|hub] [--level debug|info|warn|error]
                [-n|--lines <n>] [--since <15m|2h|1d|time>] [--grep <text>]
                [--json] [--config <path>]
  boss service-logs --hq <url> --user <username> [--leader <name>]
                [--password-path <file>] [--insecure] [the options above]
        ${english.t('serviceLogs.help')}

  boss doctor [--config <path>] [--offline] [--dir <dir>]
        Check everything that has to be true for an Approval to reach your phone.

  boss observe [--install-hooks | --uninstall-hooks] [--project] [--dir <dir>]
                [--agent claude|codex|all] [--forms]
        Watch interns you start in a terminal, anywhere on this machine: they
        announce themselves, report coming to rest, and forward Approvals you can
        decide remotely. No steering. Writes to ~/.claude/settings.json (and
        ~/.codex/hooks.json when Codex is installed) unless --project or --dir
        narrows it to one directory. --forms also sends forms from MCP servers
        to your phone; in a terminal the form then waits for the phone (up to ten
        minutes) instead of appearing on screen, so it is off by default.

  boss service [--install] [--config <path>] [--hq | --desk | --terminal]
        Print (or write) a systemd user unit or launchd agent. --hq supervises
        HQ instead of the Leader.

  boss hq init [--listen <host:port>] [--insecure] [--force] [--config <path>]
        Write HQ's hub.json and, if HQ has no Admin, create "admin" and print
        its password, once.

  boss hq start [--config <path>] [--log-level <level>] [--json]
        ${english.t('hubConfig.hubStartHelp')}

  boss hq add-user <username> [--admin] [--config <path>]
        Create an account and print its generated password, once. The Admin
        can also do this from the page.

  boss hq reset-password <username> [--config <path>]
        Give any account, the Admin's included, a new password, printed once,
        and sign it out everywhere.

  boss hq users [--config <path>] [--json]

  boss hq add-leader <name> --user <username> [--url <ws-url>] [--config <path>]
  boss hq add-leader <name> --rotate [--url <ws-url>] [--config <path>]
        Enrol a User's Leader and print its badge, once. Users can do this
        themselves from the page. --rotate gives an enrolled Leader a new badge.

  boss hq remove-leader <name> [--config <path>]
  boss hq leaders [--config <path>] [--json]

  boss hq secretary-log [<turn-id>] [-n|--lines <n>] [--json] [--config <path>]
        One Secretary turn in full, by the ID under the Boss's message on the
        page: their words, the model's thinking, replies, tool calls and
        results, times, tokens, cards and HQ's log lines. Without an ID, the
        newest turns. Run it on HQ's machine.

  boss hook-command [--config <path>]
        Print the hook command line, for inspecting what gets installed.

  boss version
`;

async function main(argv: string[]): Promise<number> {
  if (argv[0] === 'terminal') return runTerminal(argv.slice(1));
  const [subcommand, ...rest] = argv;
  const { flags, positionals } = parseArgs(rest);

  switch (subcommand) {
    case undefined:
    case '-h':
    case '--help':
    case 'help':
      process.stdout.write(USAGE);
      return 0;

    case 'version':
    case '--version':
      process.stdout.write(`boss ${BOSS_VERSION}\n`);
      return 0;

    case 'attach':
      return runAttach(positionals[0] ?? '', flags.get('config'));

    case 'agent':
      return runAgentCommand(positionals, flags);

    case 'init': {
      const connector = flags.get('connector');
      if (connector !== undefined && connector !== 'telegram' && connector !== 'feishu' && connector !== 'dingtalk') {
        process.stderr.write(`--connector must be telegram, feishu or dingtalk\n`);
        return 2;
      }
      const result = runInit({
        ...pick(flags, { configPath: 'config', projectName: 'project', projectCwd: 'cwd', hubUrl: 'hq' }),
        ...(connector === undefined ? {} : { connector }),
        force: flags.has('force'),
      });
      if (!result.created) {
        if (result.hubSnippet) {
          // Joining a Hub is an edit to a working Node, not a reason to overwrite it.
          process.stdout.write(
            `${result.configPath} already exists. To join the Hub, add this to it:\n\n${result.hubSnippet}\n\n` +
              `Then enrol this Leader on HQ (boss hq add-leader <name>), save the badge to\n` +
              `${result.secretPaths.at(-1)} with mode 600, and restart Boss Agent.\n`,
          );
          return 0;
        }
        process.stdout.write(`${result.configPath} already exists. Pass --force to overwrite it.\n`);
        return 1;
      }
      // The steps are worded per platform, because "talk to @BotFather" is not
      // advice a Feishu Operator can take.
      process.stdout.write(
        [
          `Wrote ${result.configPath}`,
          '',
          'Next:',
          ...result.nextSteps.flatMap((stepText, index) =>
            stepText.split('\n').map((line, at) => (at === 0 ? `  ${index + 1}. ${line}` : `     ${line}`)),
          ),
          '',
        ].join('\n'),
      );
      return 0;
    }

    case 'desk': {
      if (positionals[0] === 'stage') {
        const { stageRuntimeRelease, awaitRuntimeSwitch } = await import('./runtime-release.js');
        const { loadConfig } = await import('@boss/daemon');
        const status = () => collectStatus(flags.get('config'));
        const report = await status();
        if (!report.runtimeRunning || !report.runtimePinned) throw new Error(english.t('recovery.installRequired'));
        const config = loadConfig(flags.get('config'));
        const staged = stageRuntimeRelease(config);
        // Return with the Desk settled: what runs next reads `boss status`.
        const outcome = staged.pending ? await awaitRuntimeSwitch(config, staged.id, { status }) : null;
        if (outcome === 'absent') throw new Error(english.t('recovery.stageAbsent'));
        if (outcome === 'switched') process.stdout.write(`${english.t('recovery.stageSwitched')}\n`);
        if (outcome === 'deferred') process.stdout.write(`${english.t('recovery.stageDeferred')}\n`);
        return 0;
      }
      if (positionals[0] !== 'start') throw new Error(english.t('recovery.runtimeUsage'));
      await runRuntime({ ...pick(flags, { configPath: 'config' }), ...(flags.has('json') ? { json: true } : {}) });
      return 0;
    }

    case 'start': {
      await runStart({
        ...pick(flags, { configPath: 'config' }),
        ...(flags.get('log-level') ? { logLevel: flags.get('log-level') as LogLevel } : {}),
        ...(flags.has('json') ? { json: true } : {}),
      });
      return 0;
    }

    case 'status': {
      const report = await collectStatus(flags.get('config'));
      process.stdout.write(flags.has('json') ? `${JSON.stringify(report, null, 2)}\n` : `${formatStatus(report)}\n`);
      return report.daemonRunning ? 0 : 1;
    }

    case 'logs': {
      const lines = Number(flags.get('lines') ?? 50);
      if (!Number.isInteger(lines) || lines < 0) {
        process.stderr.write('--lines must be a whole number\n');
        return 2;
      }
      const source = new LogsSource({ ...pick(flags, { configPath: 'config' }), ...(positionals[0] ? { target: positionals[0] } : {}) });
      try {
        if (positionals[0] && source.sessionIds()?.length === 0) {
          process.stderr.write(`No intern or Project matches "${positionals[0]}".\n`);
          return 1;
        }
        const json = flags.has('json');
        const formatter = new LogFormatter((id) => source.label(id));
        const print = (rows: ReturnType<LogsSource['tail']>) => {
          for (const row of rows) {
            if (json) process.stdout.write(`${JSON.stringify(row)}\n`);
            else for (const line of formatter.format(row)) process.stdout.write(`${line}\n`);
          }
        };
        const initial = source.tail(lines);
        print(initial);
        if (!flags.has('follow')) return 0;
        const stop = new AbortController();
        process.once('SIGINT', () => stop.abort());
        process.once('SIGTERM', () => stop.abort());
        await followLogs(source, initial.at(-1)?.seq ?? source.tail(1).at(-1)?.seq ?? 0, print, stop.signal);
        return 0;
      } finally {
        source.close();
      }
    }

    case 'service-logs': {
      const text = serviceLogsLanguage(flags.get('config'));
      try {
        const report = await runServiceLogs({
          ...pick(flags, { configPath: 'config', level: 'level', lines: 'lines', source: 'source', since: 'since', grep: 'grep', hub: 'hq', user: 'user', passwordPath: 'password-path', node: 'leader' }),
          insecure: flags.has('insecure'),
        });
        for (const entry of report.entries) process.stdout.write(`${flags.has('json') ? JSON.stringify(entry) : formatLogEntry(entry)}\n`);
        if (report.entries.length === 0) process.stderr.write(`${text.t('serviceLogs.empty', { sources: report.sources.join(', ') || '-' })}\n`);
        else if (report.truncated) process.stderr.write(`${text.t('serviceLogs.truncated', { shown: report.entries.length })}\n`);
        return 0;
      } catch (error) {
        if (!(error instanceof ServiceLogsError)) throw error;
        process.stderr.write(`${text.t(error.key, error.params)}\n`);
        return error.key === 'serviceLogs.invalidOption' || error.key === 'serviceLogs.hubRequired' || error.key === 'serviceLogs.userRequired' ? 2 : 1;
      }
    }

    case 'doctor': {
      const checks = await runDoctor({
        ...pick(flags, { configPath: 'config', dir: 'dir' }),
        offline: flags.has('offline'),
      });
      process.stdout.write(flags.has('json') ? `${JSON.stringify(checks, null, 2)}\n` : `${formatChecks(checks)}\n`);
      const worst = worstStatus(checks);
      return worst === 'fail' ? 1 : 0;
    }

    case 'observe': {
      const agent = flags.get('agent');
      if (agent !== undefined && agent !== 'claude' && agent !== 'codex' && agent !== 'all') {
        process.stderr.write(`--agent must be claude, codex or all\n`);
        return 2;
      }
      const outcomes = runObserve({
        install: flags.has('install-hooks'),
        uninstall: flags.has('uninstall-hooks'),
        status: flags.has('status'),
        project: flags.has('project'),
        forms: flags.has('forms'),
        ...(agent === undefined ? {} : { agent }),
        ...pick(flags, { dir: 'dir', configPath: 'config' }),
      });
      for (const outcome of outcomes) {
        if (outcome.result) {
          process.stdout.write(
            `${outcome.agent}: ${outcome.result.action} ${outcome.result.events.join(', ') || '(nothing)'} in ${outcome.target}\n`,
          );
          if (outcome.result.backupPath) process.stdout.write(`  backup: ${outcome.result.backupPath}\n`);
        } else if (outcome.installed.length === 0) {
          process.stdout.write(`${outcome.agent}: no Boss Agent hooks in ${outcome.target}\n`);
        } else {
          process.stdout.write(
            `${outcome.agent}: ${outcome.target}\n${outcome.installed.map((hook) => `  ${hook.event}: ${hook.command}`).join('\n')}\n`,
          );
        }
        // Steps only the Operator can take. Printed after the write, because a hook
        // that is installed but not yet enabled looks identical to one that works.
        for (const step of outcome.todo) process.stdout.write(`  ⚠ ${step}\n`);
        // Boss Agent's own Codex hooks are trusted through Codex itself (ADR-0050).
        if (outcome.agent === 'codex' && outcome.result?.action === 'installed') {
          const trusted = await trustCodexHooksHere(flags.get('config'));
          if (!trusted) process.stdout.write(`  ⚠ ${english.t('setup.hookTrust')}\n`);
        }
      }
      return 0;
    }

    case 'service': {
      const result = runService({ install: flags.has('install'), hub: flags.has('hq'), runtime: flags.has('desk'), terminal: flags.has('terminal'), ...pick(flags, { configPath: 'config' }) });
      for (const unit of [...(result.additional ?? []), result]) {
        if (unit.written) process.stdout.write(`Wrote ${unit.path}\n\n`);
        else process.stdout.write(`${unit.contents}\n# would be written to ${unit.path}\n\n`);
      }
      process.stdout.write(`Then:\n${result.instructions.map((line) => `  ${line}`).join('\n')}\n`);
      return 0;
    }

    case 'hq':
      return hub(positionals, flags);

    case 'hook-command': {
      process.stdout.write(
        `${buildHookCommand({
          socketPath: flags.get('socket') ?? defaultSocketPath(),
          auditPath: flags.get('audit') ?? defaultAuditLogPath(),
          owner: OWNER_SENTINEL,
        })}\n`,
      );
      return 0;
    }

    default:
      process.stderr.write(`Unknown command "${subcommand}".\n\n${USAGE}`);
      return 2;
  }
}

async function hub(positionals: string[], flags: Map<string, string>): Promise<number> {
  const [action, name] = positionals;
  // eslint-disable-next-line @typescript-eslint/switch-exhaustiveness-check -- Unknown or absent CLI actions share the usage fallback.
  switch (action) {
    case 'init': {
      const result = await runHubInit({
        ...pick(flags, { configPath: 'config', listen: 'listen' }),
        insecure: flags.has('insecure'),
        force: flags.has('force'),
      });
      const admin = result.admin
        ? [
            `Created the Admin account. Its password is shown this once:`,
            '',
            `  username: ${result.admin.username}`,
            `  password: ${result.admin.password}`,
            '',
          ]
        : [];
      if (!result.created) {
        process.stdout.write([...admin, `${result.configPath} already exists. Pass --force to overwrite it.`, ''].join('\n'));
        return result.admin ? 0 : 1;
      }
      process.stdout.write(
        [
          `Wrote ${result.configPath}`,
          ...(admin.length > 0 ? ['', ...admin] : ['HQ already has an Admin; its accounts are unchanged.', '']),
          'Next:',
          '  1. boss hq start          (or: boss service --hq --install)',
          `  2. Open ${result.url}, sign in as the Admin, and create an account for`,
          '     each person. The Admin manages accounts and steers no Leader.',
          '  3. Each person signs in with their own account and adds their Leaders.',
          '',
        ].join('\n'),
      );
      return 0;
    }

    case 'start':
      await runHubStart({
        ...pick(flags, { configPath: 'config' }),
        ...(flags.get('log-level') ? { logLevel: flags.get('log-level') as LogLevel } : {}),
        ...(flags.has('json') ? { json: true } : {}),
      });
      return 0;

    case 'add-leader': {
      if (!name) {
        process.stderr.write('usage: boss hq add-leader <name> --user <username> [--url <ws-url>]\n       boss hq add-leader <name> --rotate\n');
        return 2;
      }
      const result = runAddNode({ name, rotate: flags.has('rotate'), ...pick(flags, { configPath: 'config', url: 'url', user: 'user' }) });
      process.stdout.write(
        [
          `${result.rotated ? 'Gave a new badge to' : 'Enrolled'} Leader "${result.node}". Its badge is shown this once:`,
          '',
          `  ${result.token}`,
          '',
          'On that Leader, save it in its home:',
          `  mkdir -p ~/.boss && install -m 600 /dev/stdin ~/.boss/${result.tokenPath} <<< '${result.token}'`,
          '',
          'add this to its config (boss init --hq <url> writes it for you):',
          '',
          ...result.snippet.split('\n').map((line) => `  ${line}`),
          '',
          'then restart Boss Agent there and check it with: boss doctor',
          '',
        ].join('\n'),
      );
      return 0;
    }

    case 'remove-leader': {
      if (!name) {
        process.stderr.write('usage: boss hq remove-leader <name>\n');
        return 2;
      }
      if (!runRemoveNode({ name, ...pick(flags, { configPath: 'config' }) })) {
        process.stderr.write(`No Node named "${name}" is enrolled.\n`);
        return 1;
      }
      // The running Hub re-checks every connected Node's token on its sweep.
      process.stdout.write(`Removed "${name}". A running Hub disconnects it within a minute.\n`);
      return 0;
    }

    case 'leaders': {
      const rows = runListNodes(pick(flags, { configPath: 'config' }));
      process.stdout.write(flags.has('json') ? `${JSON.stringify(rows, null, 2)}\n` : `${formatNodes(rows)}\n`);
      return 0;
    }

    case 'add-user': {
      if (!name) {
        process.stderr.write('usage: boss hq add-user <username> [--admin]\n');
        return 2;
      }
      const role = flags.has('admin') ? 'admin' : 'user';
      const result = await runAddUser({ username: name, role, ...pick(flags, { configPath: 'config' }) });
      process.stdout.write(
        [
          `Created ${role === 'admin' ? 'the Admin' : 'the User'} "${result.user.username}". The password is shown this once:`,
          '',
          `  ${result.password}`,
          '',
          'They can change it from the page once signed in.',
          '',
        ].join('\n'),
      );
      return 0;
    }

    case 'reset-password': {
      if (!name) {
        process.stderr.write('usage: boss hq reset-password <username>\n');
        return 2;
      }
      const password = await runResetPassword({ username: name, ...pick(flags, { configPath: 'config' }) });
      process.stdout.write(
        [`New password for "${name}", shown this once:`, '', `  ${password}`, '', 'Every sign-in it had has ended.', ''].join('\n'),
      );
      return 0;
    }

    case 'users': {
      const rows = runListUsers(pick(flags, { configPath: 'config' }));
      process.stdout.write(flags.has('json') ? `${JSON.stringify(rows, null, 2)}\n` : `${formatUsers(rows)}\n`);
      return 0;
    }

    case 'secretary-log': {
      const lines = Number(flags.get('lines') ?? 20);
      if (!Number.isInteger(lines) || lines < 1) {
        process.stderr.write('--lines must be a whole number above 0\n');
        return 2;
      }
      const report = runSecretaryLog({ ...pick(flags, { configPath: 'config' }), ...(name ? { turn: name } : {}), lines });
      if (report.kind === 'missing') {
        process.stderr.write(`${formatSecretaryLog(report)}\n`);
        return 1;
      }
      process.stdout.write(flags.has('json') ? `${JSON.stringify(report, null, 2)}\n` : `${formatSecretaryLog(report)}\n`);
      return 0;
    }

    default:
      process.stderr.write(`Unknown hub command${action ? ` "${action}"` : ''}.\n\n${USAGE}`);
      return 2;
  }
}

/** The few one-letter spellings, for the commands people type often. */
const SHORT_FLAGS: Record<string, string> = { f: 'follow', n: 'lines' };

/** Flags that never take a value, so the word after one is a positional argument. */

const BARE_FLAGS = new Set(['follow', 'json', 'force', 'offline', 'install', 'install-hooks', 'uninstall-hooks', 'status', 'forms', 'rotate', 'insecure']);

/** `--key value`, `--key=value`, bare `--flag`, `-f`/`-n <n>`, and positional arguments. */
/** Trusts Boss Agent's own Codex hooks through the Codex this Leader runs; false when Codex did not keep it. */
async function trustCodexHooksHere(configPath: string | undefined): Promise<boolean> {
  try {
    const config = loadConfig(configPath);
    const command = config.agent.perKind.codex?.bin ?? (config.agent.kind === 'codex' && config.agent.bin !== 'codex' ? config.agent.bin : null);
    const located = locateAgent({ kind: 'codex', command, paths: agentPaths(process.env, config.home), pathDirs: (process.env.PATH ?? '').split(':').filter(Boolean) });
    if (!located) return false;
    await trustOwnCodexHooks({ bin: located.path, cwd: process.env.HOME ?? '/', hooksPath: resolveCodexHooksPath(process.env), owns: (hook) => hook.includes(`--owner=${OWNER_SENTINEL}`) });
    return true;
  } catch {
    return false;
  }
}

function parseArgs(argv: string[]): { flags: Map<string, string>; positionals: string[] } {
  const flags = new Map<string, string>();
  const positionals: string[] = [];
  for (let index = 0; index < argv.length; index++) {
    const argument = argv[index]!;
    const short = /^-([a-z])$/.exec(argument)?.[1];
    if (!argument.startsWith('--') && short === undefined) {
      positionals.push(argument);
      continue;
    }
    const [name, inline] = short !== undefined ? [SHORT_FLAGS[short] ?? short, null] : splitOnce(argument.slice(2), '=');
    if (inline !== null) {
      flags.set(name, inline);
      continue;
    }
    const next = argv[index + 1];
    if (next !== undefined && !next.startsWith('-') && !BARE_FLAGS.has(name)) {
      flags.set(name, next);
      index++;
    } else {
      flags.set(name, 'true');
    }
  }
  return { flags, positionals };
}

function splitOnce(value: string, separator: string): [string, string | null] {
  const at = value.indexOf(separator);
  return at === -1 ? [value, null] : [value.slice(0, at), value.slice(at + 1)];
}

/** Copies present flags onto option names, omitting absent ones entirely. */
function pick<K extends string>(flags: Map<string, string>, mapping: Record<K, string>): Partial<Record<K, string>> {
  const out: Partial<Record<K, string>> = {};
  for (const [option, flag] of Object.entries(mapping) as Array<[K, string]>) {
    const value = flags.get(flag);
    if (value !== undefined && value !== 'true') out[option] = value;
  }
  return out;
}

main(process.argv.slice(2))
  .then((code) => {
    process.exitCode = code;
  })
  .catch((error: unknown) => {
    if (error instanceof TerminalHostError) {
      const args = process.argv.slice(2);
      const at = args.indexOf('--config');
      const config = loadConfig(at >= 0 ? args[at + 1] : undefined);
      process.stderr.write(translator(config.language).t(error.key as MessageKey, error.params) + '\n');
    } else if (error instanceof ConfigError) {
      process.stderr.write(`${error.message}\n`);
    } else {
      process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    }
    process.exitCode = 1;
  });
