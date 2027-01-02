import { createHash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { availableLanguages, localesDir, negotiate, resolveLanguage } from '@boss/i18n';
import { SHELL_DOCUMENT_HEADERS } from './csp.js';
import { pack, packingFor, type Packing } from './packing.js';

/**
 * The web page's files, by name.
 *
 * An allowlist rather than a directory: nothing that is not named here is served, so
 * there is no path to traverse and no stray file — an editor's backup, a token someone
 * saved next to the page — to leak.
 */
const FILES: Record<string, { file: string; type: string; headers?: Readonly<Record<string, string>> }> = {
  '/index.html': { file: 'index.html', type: 'text/html; charset=utf-8' },
  '/app.js': { file: 'app.js', type: 'text/javascript; charset=utf-8' },
  // What the page says until it has HQ's answer (ADR-0054).
  '/boot.js': { file: 'boot.js', type: 'text/javascript; charset=utf-8' },
  '/logic.js': { file: 'logic.js', type: 'text/javascript; charset=utf-8' },
  '/workspace-tabs.js': { file: 'workspace-tabs.js', type: 'text/javascript; charset=utf-8' },
  '/skills.js': { file: 'skills.js', type: 'text/javascript; charset=utf-8' },
  '/boxes.js': { file: 'boxes.js', type: 'text/javascript; charset=utf-8' },
  // Selects, and the lists the page draws for them (ADR-0060).
  '/choices.js': { file: 'choices.js', type: 'text/javascript; charset=utf-8' },
  '/threads.js': { file: 'threads.js', type: 'text/javascript; charset=utf-8' },
  '/side-chats.js': { file: 'side-chats.js', type: 'text/javascript; charset=utf-8' },
  '/attachments.js': { file: 'attachments.js', type: 'text/javascript; charset=utf-8' },
  '/session-settings.js': { file: 'session-settings.js', type: 'text/javascript; charset=utf-8' },
  '/enrol.js': { file: 'enrol.js', type: 'text/javascript; charset=utf-8' },
  '/files.js': { file: 'files.js', type: 'text/javascript; charset=utf-8' },
  '/file-highlight-worker.js': { file: 'file-highlight-worker.js', type: 'text/javascript; charset=utf-8' },
  '/markdown.js': { file: 'markdown.js', type: 'text/javascript; charset=utf-8' },
  '/icons.js': { file: 'icons.js', type: 'text/javascript; charset=utf-8' },
  '/status.js': { file: 'status.js', type: 'text/javascript; charset=utf-8' },
  '/agents.js': { file: 'agents.js', type: 'text/javascript; charset=utf-8' },
  '/sound.js': { file: 'sound.js', type: 'text/javascript; charset=utf-8' },
  '/shells.js': { file: 'shells.js', type: 'text/javascript; charset=utf-8' },
  '/todos.js': { file: 'todos.js', type: 'text/javascript; charset=utf-8' },
  '/assistant.js': { file: 'assistant.js', type: 'text/javascript; charset=utf-8' },
  '/secretary-settings.js': { file: 'secretary-settings.js', type: 'text/javascript; charset=utf-8' },
  '/notifications.js': { file: 'notifications.js', type: 'text/javascript; charset=utf-8' },
  '/bars.js': { file: 'bars.js', type: 'text/javascript; charset=utf-8' },
  // A phone's own layout, and what Back does there (ADR-0053).
  '/phone.js': { file: 'phone.js', type: 'text/javascript; charset=utf-8' },
  '/layers.js': { file: 'layers.js', type: 'text/javascript; charset=utf-8' },
  // Searching the Interns, and finding words in an open conversation (ADR-0061).
  '/search.js': { file: 'search.js', type: 'text/javascript; charset=utf-8' },
  '/find.js': { file: 'find.js', type: 'text/javascript; charset=utf-8' },
  // A Shell's own document, framed by the page (ADR-0024), and what it loads.
  '/shell.html': { file: 'shell.html', type: 'text/html; charset=utf-8', headers: SHELL_DOCUMENT_HEADERS },
  '/shell-frame.js': { file: 'shell-frame.js', type: 'text/javascript; charset=utf-8' },
  '/shell-bridge.js': { file: 'shell-bridge.js', type: 'text/javascript; charset=utf-8' },
  // A finger on it, and a touch keyboard (ADR-0058).
  '/shell-touch.js': { file: 'shell-touch.js', type: 'text/javascript; charset=utf-8' },
  '/shell-typing.js': { file: 'shell-typing.js', type: 'text/javascript; charset=utf-8' },
  '/shell-frame.css': { file: 'shell-frame.css', type: 'text/css; charset=utf-8' },
  '/shell-marks.woff2': { file: 'shell-marks.woff2', type: 'font/woff2' },
  '/app.css': { file: 'app.css', type: 'text/css; charset=utf-8' },
  '/favicon.svg': { file: 'favicon.svg', type: 'image/svg+xml' },
  '/favicon-lit.svg': { file: 'favicon-lit.svg', type: 'image/svg+xml' },
  // Added to a phone's home screen, the page opens on its own, with this name and mark (ADR-0045).
  '/manifest.webmanifest': { file: 'manifest.webmanifest', type: 'application/manifest+json; charset=utf-8' },
  '/icon-192.png': { file: 'icon-192.png', type: 'image/png' },
  '/icon-512.png': { file: 'icon-512.png', type: 'image/png' },
  '/icon-maskable.png': { file: 'icon-maskable.png', type: 'image/png' },
  '/apple-touch-icon.png': { file: 'apple-touch-icon.png', type: 'image/png' },
};

/** Installed modules served locally; the page never loads a CDN script. */
const SCRIPTS: Record<string, string> = {
  '/file-reference.js': fileURLToPath(import.meta.resolve('@boss/protocol/file-reference')),
  // Every message's category, by the same rule HQ and the channels use (ADR-0044).
  '/categories.js': fileURLToPath(import.meta.resolve('@boss/protocol/notifications')),
  // What counts as found, by the same rule a Leader finds it with (ADR-0061).
  '/finder.js': fileURLToPath(import.meta.resolve('@boss/protocol/search')),
  '/i18n.js': fileURLToPath(import.meta.resolve('@boss/i18n/core')),
  '/marked.js': fileURLToPath(import.meta.resolve('marked')),
  '/marked-cjk.js': fileURLToPath(import.meta.resolve('marked-cjk-friendly')),
  // An ES module build; the package has no exports map, so the path resolves as named.
  '/xterm.js': fileURLToPath(import.meta.resolve('@xterm/xterm/lib/xterm.mjs')),
};

/** Installed stylesheets, served the same way. */
const STYLES: Record<string, string> = {
  '/xterm.css': fileURLToPath(import.meta.resolve('@xterm/xterm/css/xterm.css')),
};

for (const language of ['core', 'markup', 'css', 'clike', 'javascript', 'typescript', 'jsx', 'tsx', 'python', 'go', 'rust', 'c', 'cpp', 'java', 'bash', 'json', 'yaml', 'sql', 'markdown', 'toml', 'ini', 'docker', 'makefile']) {
  SCRIPTS[`/prism/${language}.js`] = fileURLToPath(import.meta.resolve(`prismjs/components/prism-${language}.js`));
}

/** `web/` beside `dist/`, which is where the package ships it. */
export function defaultWebRoot(): string {
  return resolve(dirname(fileURLToPath(import.meta.url)), '..', 'web');
}

/** How a file is answered: its type, and the headers it has of its own. */
interface Kind {
  type: string;
  headers?: Readonly<Record<string, string>>;
}

/** One file of the page, as it was when its version was read. */
interface Served extends Kind {
  body: Buffer;
  packed?: Map<Packing, Promise<Buffer>>;
}

/** One version of the page: every file of it, by the name it is served under, and its document in each language asked for. */
interface Page {
  version: string;
  files: ReadonlyMap<string, Served>;
  documents: Map<string, Served>;
}

/** Where every file of the page is, catalogs included, by the name it is served under. */
function pageFiles(webRoot: string): Array<Kind & { name: string; path: string }> {
  return [
    ...Object.entries(FILES).map(([name, { file, ...kind }]) => ({ name, path: join(webRoot, file), ...kind })),
    ...Object.entries(SCRIPTS).map(([name, path]) => ({ name, path, type: 'text/javascript; charset=utf-8' })),
    ...Object.entries(STYLES).map(([name, path]) => ({ name, path, type: 'text/css; charset=utf-8' })),
    ...availableLanguages().map((tag) => ({ name: `/locales/${tag}.json`, path: join(localesDir(), `${tag}.json`), type: 'application/json; charset=utf-8' })),
  ];
}

const pages = new Map<string, { seen: string; page: Page }>();
const looks = new Map<string, Promise<Page>>();

/**
 * The page as its files are now. They are looked at on every request, so a fast-forward of
 * the checkout changes the page, and its version, with no restart; they are read again only
 * when one's size or time has changed. A page asks for its files all at once, so requests
 * that come during a look share it.
 */
function currentPage(webRoot: string): Promise<Page> {
  let look = looks.get(webRoot);
  if (!look) {
    look = lookAt(webRoot).finally(() => looks.delete(webRoot));
    looks.set(webRoot, look);
  }
  return look;
}

/** All of them at once: what a version names is exactly what was hashed into it, so it can be kept under that name. */
async function lookAt(webRoot: string): Promise<Page> {
  const listed = pageFiles(webRoot);
  const seen = (await Promise.all(listed.map(async ({ name, path }) => {
    const found = await stat(path).catch(() => null);
    return `${name}:${found ? `${found.size}:${found.mtimeMs}` : '-'}`;
  }))).join('\n');
  const known = pages.get(webRoot);
  if (known?.seen === seen) return known.page;
  const bodies = await Promise.all(listed.map(({ path }) => readFile(path).catch(() => null)));
  const hash = createHash('sha256');
  const files = new Map<string, Served>();
  for (const [index, { name, type, headers }] of listed.entries()) {
    const body = bodies[index] ?? null;
    hash.update(`${name}\0${body ? body.length : -1}\0`);
    if (!body) continue;
    hash.update(body);
    files.set(name, { body, type, ...(headers ? { headers } : {}) });
  }
  const page: Page = { version: hash.digest('hex').slice(0, 16), files, documents: new Map() };
  pages.set(webRoot, { seen, page });
  return page;
}

/**
 * Which page HQ serves now: a digest of all its files. A page compares it with the one it
 * was served with, and reloads when they differ (ADR-0047).
 */
export async function pageVersion(webRoot: string): Promise<string> {
  return (await currentPage(webRoot)).version;
}

/** Where index.html takes the version of the page it was served with, and which languages there are. */
const VERSION_MARK = '<meta name="boss-page" content="" />';
const LANGUAGES_MARK = '<meta name="boss-languages" content="" />';
/** What index.html loads, by the name it has in `web/`. */
const LOADED = /(<(?:link rel="stylesheet" href|script type="module" src|img class="[\w-]+" src)=")(\/[\w-]+\.\w+)"/g;
const ENTRY = '<script type="module" src="/app.js"></script>';

const escapeHtml = (text: string): string => text.replace(/[&<>"]/g, (char) => `&#${char.charCodeAt(0)};`);

/**
 * The modules `entry` needs before it runs, itself first. The browser is told of them all
 * at once; else it learns of each only once the one that imports it has arrived.
 */
function modulesOf(files: Page['files'], entry: string): string[] {
  const found = new Set([entry]);
  for (const name of found) {
    const text = files.get(name)?.body.toString('utf8') ?? '';
    for (const match of text.matchAll(/^(?:import\s[^'";]*?\sfrom\s+|import\s+|const \w+ = await import\()'\.(\/[\w-]+\.js)'/gm)) {
      if (files.has(match[1]!)) found.add(match[1]!);
    }
  }
  return [...found];
}

/**
 * index.html as `language` reads it. It names its files by version, so that a phone keeps
 * them, and says which version it is, which languages there are, and what to say while HQ
 * has not answered: those words are needed when a catalog may not come (ADR-0054).
 */
function documentIn(page: Page, language: string, fallback: string): Served | null {
  const key = `${language} ${fallback}`;
  const known = page.documents.get(key);
  if (known) return known;
  const source = page.files.get('/index.html');
  if (!source) return null;
  const languages = availableLanguages();
  const words = Object.fromEntries(languages.map((tag) => [tag, bootWords(page, tag)]));
  const own = { ...words.en, ...words[language] };
  const at = (name: string) => `/v/${page.version}${name}`;
  const body = source.body.toString('utf8')
    .replace(ENTRY, () => `${modulesOf(page.files, '/app.js').map((name) => `<link rel="modulepreload" href="${at(name)}" />`).join('\n    ')}\n    ${ENTRY}`)
    .replace(LOADED, (match, start: string, name: string) => (page.files.has(name) ? `${start}${at(name)}"` : match))
    .replace('<html lang="en">', () => `<html lang="${escapeHtml(language)}">`)
    .replace(VERSION_MARK, () => `<meta name="boss-page" content="${page.version}" />`)
    .replace(LANGUAGES_MARK, () => `<meta name="boss-languages" content="${escapeHtml(JSON.stringify({ languages, default: fallback }))}" />`)
    .replace(' data-words=""', () => ` data-words="${escapeHtml(JSON.stringify(words))}"`)
    .replace(/(data-i18n="web\.boot\.(\w+)"[^>]*>)[^<]*</g, (match, start: string, name: string) => (own[name] ? `${start}${escapeHtml(own[name])}<` : match));
  const served = { body: Buffer.from(body), type: source.type };
  page.documents.set(key, served);
  return served;
}

function bootWords(page: Page, tag: string): Record<string, string> {
  try {
    const catalog = JSON.parse(page.files.get(`/locales/${tag}.json`)?.body.toString('utf8') ?? '') as { web?: { boot?: Record<string, string> } };
    return catalog.web?.boot ?? {};
  } catch {
    return {};
  }
}

/** The catalog a browser's own languages get, else HQ's `language`. */
function languageFor(req: IncomingMessage, language: string | null): string {
  const wanted = String(req.headers['accept-language'] ?? '').split(',', 20).map((entry) => entry.split(';')[0]!.trim());
  return negotiate([...wanted, language], availableLanguages());
}

/**
 * A browser restoring a page (a phone's app or tab brought back, Back) uses a kept copy
 * without asking, even one marked no-cache, and then reads the catalogs afresh: an old
 * page with new words shows the keys the new one dropped.
 */
const NEVER_KEPT = 'no-store';
/** One version's file never changes, so a phone that has it does not ask again (ADR-0054). */
const KEPT = 'public, max-age=31536000, immutable';

/**
 * Serves the page, and the words it needs: `/i18n.js`, `/locales/index.json` (which
 * languages there are, and the Hub's own), and `/locales/<tag>.json` for each of them.
 * A file is found only by a name on the list, so no path is built from what the request
 * said.
 *
 * `/v/<version>/<name>` is the same file, for the browser to keep. A page older than the
 * files are now gets the file as it is now, which is not kept: that page learns that it is
 * old, and reloads (ADR-0047).
 */
export async function serveStatic(req: IncomingMessage, res: ServerResponse, webRoot: string, language: string | null = null): Promise<void> {
  const path = new URL(req.url ?? '/', 'http://hub.invalid').pathname;
  if (req.method !== 'GET' && req.method !== 'HEAD') return notFound(res);
  if (path === '/locales/index.json') {
    const body = Buffer.from(JSON.stringify({ languages: availableLanguages(), default: resolveLanguage(language) }));
    return send(req, res, { body, type: 'application/json; charset=utf-8' }, NEVER_KEPT);
  }
  const page = await currentPage(webRoot);
  if (path === '/' || path === '/index.html') {
    const document = documentIn(page, languageFor(req, language), resolveLanguage(language));
    if (!document) return notFound(res);
    res.setHeader('Vary', 'Accept-Language');
    return send(req, res, document, NEVER_KEPT);
  }
  const versioned = /^\/v\/([0-9a-f]{16})(\/.+)$/.exec(path);
  const name = versioned?.[2] ?? path;
  const served = name === '/index.html' ? null : page.files.get(name);
  if (!served) return notFound(res);
  // A document with its own policy replaces the page's: its CSP and framing headers.
  for (const [header, value] of Object.entries(served.headers ?? {})) res.setHeader(header, value);
  return send(req, res, served, versioned?.[1] === page.version ? KEPT : NEVER_KEPT);
}

/** What is packed as it is. */
const PACKED = new Set(['image/png', 'font/woff2']);

async function send(req: IncomingMessage, res: ServerResponse, served: Served, cache: string): Promise<void> {
  const packs = !PACKED.has(served.type);
  const packing = packs ? packingFor(req, served.body.length) : null;
  let body = served.body;
  if (packing) {
    served.packed ??= new Map();
    let packed = served.packed.get(packing);
    if (!packed) served.packed.set(packing, packed = pack(served.body, packing));
    body = await packed;
    res.setHeader('Content-Encoding', packing);
  }
  if (packs) res.appendHeader('Vary', 'Accept-Encoding');
  res.writeHead(200, { 'Content-Type': served.type, 'Content-Length': body.length, 'Cache-Control': cache });
  res.end(req.method === 'HEAD' ? undefined : body);
}

function notFound(res: ServerResponse): void {
  res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }).end('not found\n');
}
