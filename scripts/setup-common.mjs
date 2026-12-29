import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const checkout = fileURLToPath(new URL('../', import.meta.url));

/** Available before pnpm, TypeScript, or dist exists. HQ's install command says which language its page is in. */
export function setupTranslator(root = checkout, locale = process.env.BOSS_SETUP_LANGUAGE || Intl.DateTimeFormat().resolvedOptions().locale) {
  const dir = join(root, 'packages/i18n/locales');
  const tags = readdirSync(dir).filter((name) => name.endsWith('.json')).map((name) => name.slice(0, -5));
  const wanted = new Intl.Locale(locale).maximize();
  const language = tags.find((tag) => tag.toLowerCase() === wanted.baseName.toLowerCase()) ?? tags.find((tag) => {
    const candidate = new Intl.Locale(tag).maximize();
    return candidate.language === wanted.language && candidate.script === wanted.script;
  }) ?? 'en';
  const english = JSON.parse(readFileSync(join(dir, 'en.json'), 'utf8'));
  const own = language === 'en' ? english : JSON.parse(readFileSync(join(dir, language + '.json'), 'utf8'));
  const lookup = (catalog, key) => key.split('.').reduce((value, part) => value?.[part], catalog);
  return { t(key, params = {}) {
    let text = lookup(own, key) ?? lookup(english, key) ?? key;
    if (typeof text === 'object') text = (params.count === 1 ? text.one : text.other) ?? text.other;
    return text.replace(/\{(\w+)\}/g, (placeholder, name) => params[name] === undefined ? placeholder : String(params[name]));
  } };
}

/** The names Boss Agent's services and private toolchain carry. */
export const SERVICES = { node: 'boss-leader', runtime: 'boss-desk', terminal: 'boss-terminal', hub: 'boss-hq', labels: { node: 'dev.boss.leader', runtime: 'dev.boss.desk', hub: 'dev.boss.hq' }, tools: 'boss-tools', home: '.boss' };

export function toolsHome(env = process.env) { return join(env.HOME || homedir(), '.local/share', SERVICES.tools); }
export function toolsEnvironment(env = process.env) {
  return { ...env, PATH: [join(toolsHome(env), 'bin'), ...(env.PATH ?? '').split(':')].filter((part, i, all) => part && all.indexOf(part) === i).join(':') };
}
export function capture(command, args, options = {}) {
  return execFileSync(command, args, { encoding: 'utf8', timeout: 20_000, stdio: ['ignore', 'pipe', 'pipe'], ...options }).trim();
}
export function run(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: 'inherit', ...options });
    let failed;
    child.once('error', (error) => { failed = error; });
    child.once('close', (code) => code === 0 && !failed ? resolve() : reject(failed ?? new Error(`${command}: ${code}`)));
  });
}
export function atomicJson(path, value) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = path + '.' + process.pid + '.tmp';
  writeFileSync(temporary, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
  renameSync(temporary, path);
}
export const shellQuote = (value) => "'" + String(value).replace(/'/g, "'\"'\"'") + "'";
