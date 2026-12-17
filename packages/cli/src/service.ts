import { mkdirSync, writeFileSync } from 'node:fs';
import { homedir, platform } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '@boss/daemon';
import { NAMES, bossHome, type Names } from '@boss/protocol';
import { stageRuntimeRelease } from './runtime-release.js';
import { TerminalHostError } from '@boss/agent-claude';

/**
 * Process supervision.
 *
 * Two things here are easy to get wrong, and both were got wrong.
 *
 * A user service stops when the user logs out. On Linux that needs
 * `loginctl enable-linger`, which is why the instructions below say so rather than
 * assuming it.
 *
 * And a supervised service does **not** inherit the login shell's `PATH`. systemd
 * gives a user unit `/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin` and launchd
 * gives even less, neither of which contains `~/.local/bin` — where Claude Code
 * installs itself by default. An `agent.bin` of `"claude"` therefore resolves in a
 * terminal and dies as `spawn claude ENOENT` under the service, which is how it was
 * found. The agent also shells out (git, rg, node), so its children need a usable
 * `PATH` even when `agent.bin` is absolute.
 */

/**
 * The `PATH` a supervised Daemon should run with. `%h` is a systemd specifier for
 * the home directory; callers that cannot expand it pass a literal prefix instead.
 * The directory holding our own `node` comes along so that a version-managed
 * install (nvm, fnm, volta) stays reachable to anything the agent spawns.
 */
export function servicePath(homePrefix: string, darwin: boolean, tools = NAMES.tools): string {
  const entries = [
    `${homePrefix}/.local/share/${tools}/bin`,
    `${homePrefix}/.local/bin`,
    dirname(process.execPath),
    // Homebrew, where a Mac's node and much else tends to live.
    ...(darwin ? ['/opt/homebrew/bin'] : []),
    '/usr/local/sbin',
    '/usr/local/bin',
    '/usr/sbin',
    '/usr/bin',
    '/sbin',
    '/bin',
  ];
  return [...new Set(entries)].join(':');
}

export interface ServiceOptions {
  configPath?: string;
  /** Write the unit file rather than printing it. */
  install?: boolean;
  /** Supervise the Hub rather than this machine's Daemon. */
  hub?: boolean;
  runtime?: boolean;
  terminal?: boolean;
  env?: NodeJS.ProcessEnv;
  /** Overrides the host platform, so both supervisors are testable from either. */
  platform?: NodeJS.Platform;
}

export interface ServiceResult {
  kind: 'systemd' | 'launchd';
  path: string;
  contents: string;
  written: boolean;
  instructions: string[];
  additional?: ServiceResult[];
}

/**
 * What keeps one process that runs away with the memory from ending everyone's work.
 *
 * The kernel's OOM killer ends one process, the largest, and systemd's default
 * `OOMPolicy=stop` then stops its whole unit: one intern's test that grew to 22 GB
 * ended every task in the Desk with it, twice. `continue` leaves the unit running.
 * `MemoryMax` has the runaway killed inside its unit before the machine runs short,
 * so HQ, the Leader and whatever else the machine serves keep their memory.
 * containment.ts brings units installed before this to the same settings.
 */
export const CONTAINMENT = { OOMPolicy: 'continue', MemoryMax: '90%' } as const;
const containment = Object.entries(CONTAINMENT).map(([key, value]) => `${key}=${value}`).join('\n');

export function cliEntryPoint(): string {
  return fileURLToPath(new URL('./main.js', import.meta.url));
}

/** Native homes are configuration paths, never provider credentials. */
function homeEnvironment(options: ServiceOptions, darwin = false): string {
  const env = options.env ?? process.env;
  return ['BOSS_HOME', 'CLAUDE_CONFIG_DIR', 'CODEX_HOME'].flatMap((name) => {
    const value = env[name]?.trim();
    if (!value) return [];
    if (darwin) return [`<key>${name}</key><string>${escapeXml(value)}</string>`];
    const quoted = (name + '=' + value).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/%/g, '%%').replace(/\n/g, '\\n');
    return [`Environment="${quoted}"`];
  }).join('\n');
}

/** The names the units carry, and the home their macOS logs go to. */
function layoutOf(options: ServiceOptions): Names & { home: string } {
  return { home: bossHome(options.env ?? process.env), ...NAMES };
}

export function runService(options: ServiceOptions = {}): ServiceResult {
  if (options.terminal) return terminalService(options);
  const darwin = (options.platform ?? platform()) === 'darwin';
  if (options.hub) return darwin ? hubLaunchd(options) : hubSystemd(options);
  const runtime = executionService(options, darwin);
  if (options.runtime) return runtime;
  const result = darwin ? launchd(options) : systemd(options);
  result.additional = [runtime];
  result.instructions = [...runtime.instructions, ...result.instructions];
  return result;
}

function terminalService(options: ServiceOptions): ServiceResult {
  if ((options.platform ?? platform()) !== 'linux') throw new TerminalHostError('linuxOnly');
  const quote = (value: string) => '"' + value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/%/g, '%%') + '"';
  const args = [process.execPath, cliEntryPoint(), 'terminal', 'start', ...(options.configPath ? ['--config', options.configPath] : [])];
  // The host's private directory follows the socket path, which BOSS_HOME moves when the
  // config does not name one. The unit carries it, so the host is where the Leader looks.
  const home = (options.env ?? process.env).BOSS_HOME;
  const layout = layoutOf(options);
  const contents = `[Unit]
Description=Boss Agent persistent terminals

[Service]
Type=simple
ExecStart=${args.map(quote).join(' ')}
Restart=always
RestartSec=2
KillMode=control-group
TimeoutStopSec=20
${containment}
UMask=0077
Environment=PATH=${servicePath('%h', false, layout.tools)}
${home?.trim() ? `Environment=${quote('BOSS_HOME=' + home)}\n` : ''}
[Install]
WantedBy=default.target
`;
  const path = join(homedir(), '.config', 'systemd', 'user', `${layout.units.terminal}.service`);
  return { kind: 'systemd', path, contents, written: write(path, contents, options.install === true), instructions: [
    'systemctl --user daemon-reload', `systemctl --user enable --now ${layout.units.terminal}`, `loginctl enable-linger ${process.env.USER ?? '$USER'}`,
  ] };
}

/**
 * The Hub's maintenance jobs need the prepared toolchain too. It holds no
 * Session: a restart costs the Nodes one reconnect and the page one resync.
 */
function hubSystemd(options: ServiceOptions): ServiceResult {
  const layout = layoutOf(options);
  const configArgument = options.configPath ? ` --config ${options.configPath}` : '';
  const contents = `[Unit]
Description=Boss Agent HQ — one place to answer every Leader
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
ExecStart=${process.execPath} ${cliEntryPoint()} hq start${configArgument}
Restart=always
RestartSec=2
TimeoutStopSec=10
Environment=NODE_ENV=production
Environment=PATH=${servicePath('%h', false, layout.tools)}
${homeEnvironment(options)}

[Install]
WantedBy=default.target
`;
  const path = join(homedir(), '.config', 'systemd', 'user', `${layout.units.hq}.service`);
  const written = write(path, contents, options.install === true);
  return {
    kind: 'systemd',
    path,
    contents,
    written,
    instructions: [
      'systemctl --user daemon-reload',
      `systemctl --user enable --now ${layout.units.hq}`,
      `loginctl enable-linger ${process.env.USER ?? '$USER'}`,
      `journalctl --user -u ${layout.units.hq} -f`,
    ],
  };
}

function hubLaunchd(options: ServiceOptions): ServiceResult {
  const layout = layoutOf(options);
  const label = layout.labels.hq;
  const args = [process.execPath, cliEntryPoint(), 'hq', 'start'];
  if (options.configPath) args.push('--config', options.configPath);
  const log = join(layout.home, 'hub.log');
  const contents = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${label}</string>
  <key>ProgramArguments</key>
  <array>
${args.map((argument) => `    <string>${escapeXml(argument)}</string>`).join('\n')}
  </array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>EnvironmentVariables</key>
  <dict>
    <key>NODE_ENV</key><string>production</string>
    <key>PATH</key><string>${escapeXml(servicePath(homedir(), true, layout.tools))}</string>
    ${homeEnvironment(options, true)}
  </dict>
  <key>ThrottleInterval</key><integer>2</integer>
  <key>StandardOutPath</key><string>${log}</string>
  <key>StandardErrorPath</key><string>${log}</string>
</dict>
</plist>
`;
  const path = join(homedir(), 'Library', 'LaunchAgents', `${label}.plist`);
  const written = write(path, contents, options.install === true);
  return {
    kind: 'launchd',
    path,
    contents,
    written,
    instructions: [`launchctl bootstrap gui/$(id -u) ${path}`, `launchctl kickstart -k gui/$(id -u)/${label}`, `tail -f ${log}`],
  };
}

function executionService(options: ServiceOptions, darwin: boolean): ServiceResult {
  const entry = options.install ? stageRuntimeRelease(loadConfig(options.configPath)).entry : cliEntryPoint();
  const config = options.configPath ? ['--config', options.configPath] : [];
  const layout = layoutOf(options);
  const args = [process.execPath, entry, 'desk', 'start', ...config];
  const quote = (value: string) => '"' + value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/%/g, '%%') + '"';
  const label = layout.labels.desk;
  const contents = darwin ? `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>${label}</string>
<key>ProgramArguments</key><array>${args.map((arg) => `<string>${escapeXml(arg)}</string>`).join('')}</array>
<key>RunAtLoad</key><true/><key>KeepAlive</key><true/>
<key>ThrottleInterval</key><integer>2</integer>
<key>EnvironmentVariables</key><dict><key>NODE_ENV</key><string>production</string><key>PATH</key><string>${escapeXml(servicePath(homedir(), true, layout.tools))}</string>${homeEnvironment(options, true)}</dict>
<key>StandardOutPath</key><string>${escapeXml(join(layout.home, 'runtime.log'))}</string>
<key>StandardErrorPath</key><string>${escapeXml(join(layout.home, 'runtime.log'))}</string>
</dict></plist>
` : `[Unit]
Description=Boss Agent Desk — where a Leader's interns work
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
ExecStart=${args.map(quote).join(' ')}
Restart=always
RestartSec=2
KillSignal=SIGTERM
KillMode=mixed
TimeoutStopSec=40
${containment}
Environment=NODE_ENV=production
Environment=PATH=${servicePath('%h', false, layout.tools)}
${homeEnvironment(options)}

[Install]
WantedBy=default.target
`;
  const path = darwin ? join(homedir(), 'Library', 'LaunchAgents', label + '.plist') : join(homedir(), '.config', 'systemd', 'user', `${layout.units.desk}.service`);
  return { kind: darwin ? 'launchd' : 'systemd', path, contents, written: write(path, contents, options.install === true), instructions: darwin
    ? [`launchctl bootstrap gui/$(id -u) ${path}`]
    : ['systemctl --user daemon-reload', `systemctl --user enable --now ${layout.units.desk}`] };
}

function systemd(options: ServiceOptions): ServiceResult {
  const layout = layoutOf(options);
  const configArgument = options.configPath ? ` --config ${options.configPath}` : '';
  const contents = `[Unit]
Description=Boss Agent Leader — coding-agent interns over instant messaging
After=network-online.target ${layout.units.desk}.service
Wants=network-online.target ${layout.units.desk}.service

[Service]
Type=simple
ExecStart=${process.execPath} ${cliEntryPoint()} start${configArgument}
Restart=always
# The 150-second callback TTL means a slow restart silently loses button presses,
# so come back fast (ARCHITECTURE §4.4).
RestartSec=2
# SIGTERM reaps the whole agent tree including any blocked hook; SIGKILL orphans it.
KillSignal=SIGTERM
KillMode=mixed
TimeoutStopSec=20
# The Leader runs the commands a confirmed Proposal asks for (ADR-0038).
${containment}
Environment=NODE_ENV=production
# A user unit does not get the login shell's PATH, and the default omits
# ~/.local/bin where Claude Code installs itself: without this, agent.bin="claude"
# is "spawn claude ENOENT" even though claude --version works in a terminal.
Environment=PATH=${servicePath('%h', false, layout.tools)}
${homeEnvironment(options)}

[Install]
WantedBy=default.target
`;
  const path = join(homedir(), '.config', 'systemd', 'user', `${layout.units.leader}.service`);
  const written = write(path, contents, options.install === true);
  return {
    kind: 'systemd',
    path,
    contents,
    written,
    instructions: [
      'systemctl --user daemon-reload',
      `systemctl --user enable --now ${layout.units.leader}`,
      // Without this, the Leader dies at logout and the Boss's phone goes quiet.
      `loginctl enable-linger ${process.env.USER ?? '$USER'}`,
      `journalctl --user -u ${layout.units.leader} -f`,
    ],
  };
}

function launchd(options: ServiceOptions): ServiceResult {
  const layout = layoutOf(options);
  const label = layout.labels.leader;
  const args = [process.execPath, cliEntryPoint(), 'start'];
  if (options.configPath) args.push('--config', options.configPath);
  const contents = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${label}</string>
  <key>ProgramArguments</key>
  <array>
${args.map((argument) => `    <string>${escapeXml(argument)}</string>`).join('\n')}
  </array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <!-- launchd hands a job an even barer PATH than systemd does, and it contains
       neither ~/.local/bin nor Homebrew, so the agent would not be spawnable. -->
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key><string>${escapeXml(servicePath(homedir(), true, layout.tools))}</string>
    <key>NODE_ENV</key><string>production</string>
    ${homeEnvironment(options, true)}
  </dict>
  <key>ThrottleInterval</key><integer>2</integer>
  <key>StandardOutPath</key><string>${join(layout.home, 'daemon.log')}</string>
  <key>StandardErrorPath</key><string>${join(layout.home, 'daemon.log')}</string>
</dict>
</plist>
`;
  const path = join(homedir(), 'Library', 'LaunchAgents', `${label}.plist`);
  const written = write(path, contents, options.install === true);
  return {
    kind: 'launchd',
    path,
    contents,
    written,
    instructions: [`launchctl bootstrap gui/$(id -u) ${path}`, `launchctl kickstart -k gui/$(id -u)/${label}`, `tail -f ${join(layout.home, 'daemon.log')}`],
  };
}

function write(path: string, contents: string, install: boolean): boolean {
  if (!install) return false;
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, contents, { mode: 0o644 });
  return true;
}

function escapeXml(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
