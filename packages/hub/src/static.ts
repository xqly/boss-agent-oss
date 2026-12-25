import { createHash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { availableLanguages, localesDir, resolveLanguage } from '@boss/i18n';
import { SHELL_DOCUMENT_HEADERS } from './csp.js';

/**
 * The web page's files, by name.
 *
 * An allowlist rather than a directory: nothing that is not named here is served, so
 * there is no path to traverse and no stray file — an editor's backup, a token someone
 * saved next to the page — to leak.
 */
const FILES: Record<string, { file: string; type: string; headers?: Readonly<Record<string, string>> }> = {
  '/': { file: 'index.html', type: 'text/html; charset=utf-8' },
  '/index.html': { file: 'index.html', type: 'text/html; charset=utf-8' },
  '/app.js': { file: 'app.js', type: 'text/javascript; charset=utf-8' },
  '/logic.js': { file: 'logic.js', type: 'text/javascript; charset=utf-8' },
  '/workspace-tabs.js': { file: 'workspace-tabs.js', type: 'text/javascript; charset=utf-8' },
  '/skills.js': { file: 'skills.js', type: 'text/javascript; charset=utf-8' },
  '/boxes.js': { file: 'boxes.js', type: 'text/javascript; charset=utf-8' },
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
  // A Shell's own document, framed by the page (ADR-0024), and what it loads.
  '/shell.html': { file: 'shell.html', type: 'text/html; charset=utf-8', headers: SHELL_DOCUMENT_HEADERS },
  '/shell-frame.js': { file: 'shell-frame.js', type: 'text/javascript; charset=utf-8' },
  '/shell-bridge.js': { file: 'shell-bridge.js', type: 'text/javascript; charset=utf-8' },
  '/shell-frame.css': { file: 'shell-frame.css', type: 'text/css; charset=utf-8' },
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
  '/i18n.js': fileURLToPath(import.meta.resolve('@boss/i18n/core')),
  '/marked.js': fileURLToPath(import.meta.resolve('marked')),
  '/marked-cjk.js': fileURLToPath(import.meta.resolve('marked-cjk-friendly')),
  // ES module builds; neither package has an exports map, so the paths resolve as named.
  '/xterm.js': fileURLToPath(import.meta.resolve('@xterm/xterm/lib/xterm.mjs')),
  '/xterm-fit.js': fileURLToPath(import.meta.resolve('@xterm/addon-fit/lib/addon-fit.mjs')),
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

/** Where index.html takes the version of the page it was served with. */
const VERSION_MARK = '<meta name="boss-page" content="" />';

/** Every file of the page, by the name it is served under, catalogs included. */
function pageFiles(webRoot: string): Array<[name: string, path: string]> {
  const own = new Map(Object.values(FILES).map(({ file }) => [`/${file}`, join(webRoot, file)] as [string, string]));
  const catalogs = availableLanguages().map((tag) => [`/locales/${tag}.json`, join(localesDir(), `${tag}.json`)] as [string, string]);
  return [...own, ...Object.entries(SCRIPTS), ...Object.entries(STYLES), ...catalogs];
}

const versions = new Map<string, { seen: string; version: string }>();

/**
 * Which page HQ serves now: a digest of all its files. They are read from the checkout on
 * every request, so a fast-forward changes the page, and this, with no restart. A page
 * compares it with the one it was served with, and reloads when they differ (ADR-0047).
 * The files are read again only when one's size or time has changed.
 */
export async function pageVersion(webRoot: string): Promise<string> {
  const files = pageFiles(webRoot);
  const seen = (await Promise.all(files.map(async ([name, path]) => {
    const found = await stat(path).catch(() => null);
    return `${name}:${found ? `${found.size}:${found.mtimeMs}` : '-'}`;
  }))).join('\n');
  const known = versions.get(webRoot);
  if (known?.seen === seen) return known.version;
  const hash = createHash('sha256');
  for (const [name, path] of files) {
    const body = await readFile(path).catch(() => null);
    hash.update(`${name}\0${body ? body.length : -1}\0`);
    if (body) hash.update(body);
  }
  const version = hash.digest('hex').slice(0, 16);
  versions.set(webRoot, { seen, version });
  return version;
}

/**
 * Serves the page, and the words it needs: `/i18n.js`, `/locales/index.json` (which
 * languages there are, and the Hub's own), and `/locales/<tag>.json` for each of them.
 * A catalog is named only if it is one of the languages found, so the path is never
 * built from what the request said.
 */
export async function serveStatic(req: IncomingMessage, res: ServerResponse, webRoot: string, language: string | null = null): Promise<void> {
  const path = new URL(req.url ?? '/', 'http://hub.invalid').pathname;
  if (req.method !== 'GET' && req.method !== 'HEAD') return notFound(res);
  if (path === '/locales/index.json') {
    const available = availableLanguages();
    const body = Buffer.from(JSON.stringify({ languages: available, default: resolveLanguage(language) }));
    return send(req, res, body, 'application/json; charset=utf-8');
  }
  const locale = /^\/locales\/([A-Za-z0-9-]+)\.json$/.exec(path)?.[1];
  const file: { path: string; type: string; headers?: Readonly<Record<string, string>> } | null =
    SCRIPTS[path]
      ? { path: SCRIPTS[path], type: 'text/javascript; charset=utf-8' }
      : STYLES[path]
        ? { path: STYLES[path], type: 'text/css; charset=utf-8' }
      : locale !== undefined
        ? availableLanguages().includes(locale)
          ? { path: join(localesDir(), `${locale}.json`), type: 'application/json; charset=utf-8' }
          : null
        : FILES[path]
          ? { path: join(webRoot, FILES[path].file), type: FILES[path].type, headers: FILES[path].headers }
          : null;
  if (!file) return notFound(res);
  // Taken before the file is read: a page newer than its version only reloads once more.
  const version = FILES[path]?.file === 'index.html' ? await pageVersion(webRoot) : null;
  let body: Buffer;
  try {
    body = await readFile(file.path);
  } catch {
    return notFound(res);
  }
  if (version !== null) body = Buffer.from(body.toString('utf8').replace(VERSION_MARK, `<meta name="boss-page" content="${version}" />`));
  // A document with its own policy replaces the page's: its CSP and framing headers.
  for (const [name, value] of Object.entries(file.headers ?? {})) res.setHeader(name, value);
  send(req, res, body, file.type);
}

function send(req: IncomingMessage, res: ServerResponse, body: Buffer, type: string): void {
  // Never kept. A browser restoring a page (a phone's app or tab brought back, Back)
  // uses a kept copy without asking, even one marked no-cache, and then reads the
  // catalogs afresh: an old page with new words shows the keys the new one dropped.
  // Nothing is lost: with no validator, every load already fetched every file whole.
  res.writeHead(200, { 'Content-Type': type, 'Content-Length': body.length, 'Cache-Control': 'no-store' });
  res.end(req.method === 'HEAD' ? undefined : body);
}

function notFound(res: ServerResponse): void {
  res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }).end('not found\n');
}
