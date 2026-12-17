/**
 * Translation, with nothing that needs Node: the Hub serves this file to the web page
 * as it is, so it imports nothing and touches neither the filesystem nor the DOM.
 *
 * A catalog is plain JSON, nested for the translator's sake and addressed by dotted
 * key (`web.card.allowOnce`). A leaf is either a string or, where a number changes the
 * words, an object of plural forms keyed by `Intl.PluralRules` category:
 *
 *     "lines": { "one": "{count} line", "other": "{count} lines" }
 *
 * Languages without plurals — Chinese, Japanese, Korean — give `other` alone.
 * `{name}` is replaced by the parameter of that name; anything else in braces is left
 * as written.
 */

export interface Catalog {
  [key: string]: string | Catalog;
}

export type Params = Readonly<Record<string, string | number>>;

export type Translate<K extends string = string> = (key: K, params?: Params) => string;

/** Markup a caller built itself, to be inserted into a marked-up message unescaped. */
export interface Markup {
  readonly markup: string;
}

export type MarkupParams = Readonly<Record<string, string | number | Markup>>;

/**
 * A translation into some markup — Telegram HTML, lark_md, DingTalk markdown. The
 * message's own words and every plain parameter are escaped; only a parameter wrapped
 * in `raw()` goes in as it is. Escaping is the default because parameters are so
 * often agent text, and agent text may have been written by whatever the agent read.
 */
export type TranslateMarkup<K extends string = string> = (key: K, params?: MarkupParams) => string;

export interface Translator<K extends string = string> {
  /** The language actually in use, after negotiation: always one there is a catalog for. */
  readonly language: string;
  readonly t: Translate<K>;
  /** Whether a key read off the wire, say, names a message this translator has. */
  readonly has: (key: string) => key is K;
  readonly markup: (escape: (text: string) => string) => TranslateMarkup<K>;
}

export function raw(markup: string): Markup {
  return { markup };
}

/** The source language. Every other catalog is a translation of this one. */
export const SOURCE_LANGUAGE = 'en';

export const PLURAL_CATEGORIES: readonly string[] = ['zero', 'one', 'two', 'few', 'many', 'other'];

/**
 * A translator for `language`. A key the catalog lacks falls back to `fallback` — the
 * English catalog — so a partial translation is still a working one; a key neither has
 * comes back as itself, which is wrong enough to be noticed and harmless otherwise.
 */
export function createTranslator<K extends string = string>(
  language: string,
  catalog: Catalog,
  fallback: Catalog | null = null,
): Translator<K> {
  const plurals = new Intl.PluralRules(language);
  const fallbackPlurals = new Intl.PluralRules(SOURCE_LANGUAGE);
  const render = (key: string, params: MarkupParams, escape: ((text: string) => string) | null): string => {
    const own = lookup(catalog, key);
    if (own !== undefined) return format(own, params, plurals, escape);
    const english = fallback ? lookup(fallback, key) : undefined;
    if (english !== undefined) return format(english, params, fallbackPlurals, escape);
    return escape ? escape(key) : key;
  };
  const t = (key: K, params: Params = {}): string => render(key, params, null);
  const has = (key: string): key is K => lookup(catalog, key) !== undefined || (fallback !== null && lookup(fallback, key) !== undefined);
  const markup = (escape: (text: string) => string) => (key: K, params: MarkupParams = {}): string => render(key, params, escape);
  return { language, t, has, markup };
}

/** Words that arrived with the catalog key they were made from — a Daemon notice, say. */
export interface Keyed {
  readonly text: string;
  readonly key?: string | undefined;
  readonly params?: Params | undefined;
}

/** `keyed` in the translator's language when it knows the key, else its own `text`. */
export function localise<K extends string>(i18n: Translator<K>, keyed: Keyed): string {
  return keyed.key !== undefined && i18n.has(keyed.key) ? i18n.t(keyed.key, keyed.params) : keyed.text;
}

/** The same, into markup: the translation's words and parameters, or the `text`, escaped. */
export function localiseMarkup<K extends string>(i18n: Translator<K>, escape: (text: string) => string, keyed: Keyed): string {
  return keyed.key !== undefined && i18n.has(keyed.key) ? i18n.markup(escape)(keyed.key, keyed.params) : escape(keyed.text);
}

/** The message at a dotted key: a string, a set of plural forms, or nothing. */
export function lookup(catalog: Catalog, key: string): string | Catalog | undefined {
  let node: string | Catalog | undefined = catalog;
  for (const part of key.split('.')) {
    if (typeof node !== 'object' || node === null) return undefined;
    node = node[part];
  }
  if (typeof node === 'string') return node;
  return node !== undefined && isPlural(node) ? node : undefined;
}

/** A group whose keys are all plural categories, `other` among them, is a plural message. */
export function isPlural(node: Catalog): boolean {
  const keys = Object.keys(node);
  return keys.includes('other') && keys.every((key) => PLURAL_CATEGORIES.includes(key) && typeof node[key] === 'string');
}

const PLACEHOLDER = /\{([A-Za-z_][A-Za-z0-9_]*)\}/g;

function format(message: string | Catalog, params: MarkupParams, plurals: Intl.PluralRules, escape: ((text: string) => string) | null): string {
  let chosen: string;
  if (typeof message === 'string') {
    chosen = message;
  } else {
    const count = Number(params.count ?? 0);
    chosen = (message[plurals.select(count)] ?? message.other) as string;
  }
  const words = escape ?? ((text: string) => text);
  let out = '';
  let at = 0;
  for (const match of chosen.matchAll(PLACEHOLDER)) {
    const name = match[1]!;
    const index = match.index ?? 0;
    out += words(chosen.slice(at, index));
    at = index + match[0].length;
    if (!Object.prototype.hasOwnProperty.call(params, name)) {
      out += words(match[0]);
      continue;
    }
    const value = params[name]!;
    out += typeof value === 'object' ? value.markup : words(String(value));
  }
  return out + words(chosen.slice(at));
}

/** The placeholders a message uses, across all of its plural forms. */
export function placeholders(message: string | Catalog): Set<string> {
  const found = new Set<string>();
  const forms = typeof message === 'string' ? [message] : Object.values(message).filter((v): v is string => typeof v === 'string');
  for (const form of forms) for (const match of form.matchAll(PLACEHOLDER)) found.add(match[1]!);
  return found;
}

/**
 * Picks the best available language for a list of wanted ones, most wanted first.
 *
 * An exact tag wins; failing that, the same language in the same script, so `zh-HK`
 * finds `zh-TW` (both Traditional) and `zh-SG` finds `zh-CN`; failing that, the same
 * language at all, so a bare `ja` finds `ja-JP`. Nothing wanted is available: English.
 */
export function negotiate(wanted: readonly (string | null | undefined)[], available: readonly string[]): string {
  const tags = available.map((tag) => ({ tag, parts: parts(tag) }));
  for (const raw of wanted) {
    if (!raw) continue;
    const want = parts(raw);
    if (!want) continue;
    const exact = tags.find(({ parts: have }) => have?.canonical.toLowerCase() === want.canonical.toLowerCase());
    if (exact) return exact.tag;
    const script = tags.find(({ parts: have }) => have?.language === want.language && have.script === want.script);
    if (script) return script.tag;
    const language = tags.find(({ parts: have }) => have?.language === want.language);
    if (language) return language.tag;
  }
  return available.includes(SOURCE_LANGUAGE) ? SOURCE_LANGUAGE : (available[0] ?? SOURCE_LANGUAGE);
}

function parts(tag: string): { canonical: string; language: string; script: string | undefined } | null {
  try {
    const locale = new Intl.Locale(tag.replace(/_/g, '-'));
    const full = locale.maximize();
    return { canonical: locale.toString(), language: full.language, script: full.script };
  } catch {
    return null;
  }
}

/**
 * What a language calls itself — "日本語", "한국어" — for a language picker. As plain
 * as `available` allows: the bare language when it is the only catalog of it, the
 * script when that tells two apart ("简体中文", "繁體中文"), the whole tag otherwise.
 */
export function nativeName(tag: string, available: readonly string[] = []): string {
  const mine = parts(tag);
  if (!mine) return tag;
  const kin = available.filter((other) => other !== tag && parts(other)?.language === mine.language);
  let shown = tag;
  if (kin.length === 0) shown = mine.language;
  else if (mine.script && kin.every((other) => parts(other)?.script !== mine.script)) shown = `${mine.language}-${mine.script}`;
  try {
    const name = new Intl.DisplayNames([tag], { type: 'language' }).of(shown);
    return name ? name.charAt(0).toLocaleUpperCase(tag) + name.slice(1) : tag;
  } catch {
    return tag;
  }
}
