import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';

/**
 * The names Boss Agent's files, services and processes carry. Everything that names a
 * file, a unit, a tmux option or the hooks' owner takes it from here.
 */
export interface Names {
  /** The home's directory name under the user's home, for the default home. */
  dir: string;
  /** The Leader's database, in the home. */
  database: string;
  /** systemd user units. */
  units: { leader: string; desk: string; terminal: string; hq: string };
  /** launchd labels. */
  labels: { leader: string; desk: string; hq: string };
  /** Prefixes of the transient units that run update jobs. */
  jobs: { update: string; hqUpdate: string };
  /** What the installed hooks pass as `--owner=`. */
  owner: string;
  /** Names inside the terminal host's tmux server. */
  tmux: { host: string; input: string; shell: string; session: string; buffer: string; term: string };
  /** The private toolchain under `~/.local/share/`. */
  tools: string;
  /** The word in the markers of files the installer owns (launcher, PATH file, wrapper). */
  marker: string;
}

export const NAMES: Readonly<Names> = {
  dir: '.boss',
  database: 'boss.db',
  units: { leader: 'boss-leader', desk: 'boss-desk', terminal: 'boss-terminal', hq: 'boss-hq' },
  labels: { leader: 'dev.boss.leader', desk: 'dev.boss.desk', hq: 'dev.boss.hq' },
  jobs: { update: 'boss-update-', hqUpdate: 'boss-hq-update-' },
  owner: 'boss',
  tmux: { host: '@boss_host', input: '@boss_input', shell: '@boss_shell', session: 'boss-', buffer: 'boss-', term: 'xterm-boss' },
  tools: 'boss-tools',
  marker: 'boss',
};

/** Config, databases, sockets, logs and update jobs: `BOSS_HOME`, else `~/.boss`. */
export function bossHome(env: NodeJS.ProcessEnv = process.env): string {
  const user = env.HOME?.trim() || homedir();
  const explicit = env.BOSS_HOME?.trim();
  if (!explicit) return join(user, NAMES.dir);
  if (explicit === '~') return user;
  if (explicit.startsWith('~/')) return join(user, explicit.slice(2));
  return isAbsolute(explicit) ? explicit : resolve(explicit);
}
