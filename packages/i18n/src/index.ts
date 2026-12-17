import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type en from '../locales/en.json';
import { SOURCE_LANGUAGE, createTranslator, negotiate, type Catalog, type Translator } from './core.js';

/**
 * The catalogs, as the rest of Boss Agent sees them.
 *
 * A language is a file in `locales/` named by its tag — `zh-CN.json`, `ja-JP.json` —
 * holding a translation of `en.json`. That is the whole of adding one: nothing lists
 * the languages, they are whatever files are there. Removing one is deleting its file;
 * a config that still names it gets the nearest language left, or English.
 */

export * from './core.js';
export { validateCatalog, type CatalogReport } from './validate.js';

/** Every key in the English catalog: `t()` refuses a key that is not one of these. */
export type MessageKey = Leaves<typeof en>;

type Leaves<T, Prefix extends string = ''> = {
  [K in keyof T & string]: T[K] extends string | { other: string } ? `${Prefix}${K}` : Leaves<T[K], `${Prefix}${K}.`>;
}[keyof T & string];

export type BossTranslator = Translator<MessageKey>;

/** `locales/` beside `dist/`, which is where the package ships it. */
export function localesDir(): string {
  return resolve(dirname(fileURLToPath(import.meta.url)), '..', 'locales');
}

/** The languages there are catalogs for, English first. Read afresh each call. */
export function availableLanguages(dir: string = localesDir()): string[] {
  const tags = readdirSync(dir)
    .filter((name) => name.endsWith('.json'))
    .map((name) => name.slice(0, -'.json'.length))
    .filter((tag) => tag !== SOURCE_LANGUAGE)
    .sort();
  return [SOURCE_LANGUAGE, ...tags];
}

/** One catalog, parsed. Throws on a file that is missing or not JSON. */
export function loadCatalog(language: string, dir: string = localesDir()): Catalog {
  const path = join(dir, `${language}.json`);
  const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'));
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error(`${path} must hold a JSON object`);
  return parsed as Catalog;
}

const cache = new Map<string, BossTranslator>();

/**
 * A translator for the language a config asked for, negotiated against the catalogs
 * there are. Null, or a language with no catalog and no near relative, is English.
 */
export function translator(wanted: string | null | undefined = null): BossTranslator {
  const language = resolveLanguage(wanted);
  let found = cache.get(language);
  if (!found) {
    const english = loadCatalog(SOURCE_LANGUAGE);
    found = createTranslator<MessageKey>(language, language === SOURCE_LANGUAGE ? english : loadCatalog(language), english);
    cache.set(language, found);
  }
  return found;
}

/** Which catalog `wanted` gets. Differs from `wanted` when there is no catalog for it. */
export function resolveLanguage(wanted: string | null | undefined): string {
  return negotiate([wanted], availableLanguages());
}

/** English: the default wherever nobody chose a language. */
export const english: BossTranslator = translator(SOURCE_LANGUAGE);
