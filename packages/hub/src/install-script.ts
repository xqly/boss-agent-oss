import { readFile } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { join } from 'node:path';
import { SOURCE_LANGUAGE, availableLanguages, loadCatalog, resolveLanguage, type Catalog } from '@boss/i18n';
import { isLoopbackHost, type HubServerConfig } from './config.js';
import { checkoutRoot } from './node-source.js';

const PATH = /^\/(?:([\w-]+)\/)?install\.sh$/;
/** The lines of the script that HQ writes: its address, the language and the words. */
const WORDS = /(?<=^# words: begin\n)[^]*?(?=^# words: end$)/m;

/**
 * `/install.sh`, and `/<language>/install.sh` as the page gives it: what makes a computer a
 * Leader (ADR-0055). It is scripts/install-leader.sh of the checkout that
 * `/node/v1/install.bundle` takes the program from, so the two always fit together. There is
 * no secret in it, so nobody has to sign in for it. False when the path is another one.
 */
export async function serveInstallScript(req: IncomingMessage, res: ServerResponse, config: HubServerConfig): Promise<boolean> {
  const match = PATH.exec(new URL(req.url ?? '/', 'http://hub.invalid').pathname);
  if (!match || (req.method !== 'GET' && req.method !== 'HEAD')) return false;
  const language = match[1] ?? resolveLanguage(config.language);
  if (!availableLanguages().includes(language)) return false;
  const script = await readFile(join(checkoutRoot(), 'scripts/install-leader.sh'), 'utf8');
  const words = { ...wordsIn(SOURCE_LANGUAGE), ...wordsIn(language) };
  const lines = [
    `boss_hub=${quote(addressFor(req, config))}`,
    `boss_language=${quote(language)}`,
    ...Object.entries(words).map(([name, text]) => `say_${name}=${quote(text)}`),
  ];
  const body = Buffer.from(script.replace(WORDS, () => `${lines.join('\n')}\n`));
  res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Content-Length': body.length, 'Cache-Control': 'no-store' });
  res.end(req.method === 'HEAD' ? undefined : body);
  return true;
}

function wordsIn(language: string): Record<string, string> {
  return ((loadCatalog(language).setup as Catalog).leader ?? {}) as Record<string, string>;
}

/**
 * Where the computer that asks reaches HQ: the address it asked at. HQ's `publicUrl` stands
 * in when that one names only this machine, as behind a proxy that does not pass it on.
 * Empty when there is none that a badge may be sent to: the script then asks for one.
 */
function addressFor(req: IncomingMessage, { publicUrl, tls, insecure }: HubServerConfig): string {
  let asked: URL | null = null;
  try {
    asked = new URL(`https://${req.headers.host ?? ''}`);
  } catch {
    // Not an address.
  }
  if (asked && !isLoopbackHost(asked.hostname)) {
    // Without `insecure`, HQ takes plain HTTP only from this machine: a proxy with TLS sent this.
    if (tls || !insecure || req.headers['x-forwarded-proto'] === 'https') return asked.origin;
  } else if (asked && !publicUrl) {
    return `${tls ? 'https' : 'http'}://${asked.host}`;
  }
  return publicUrl ?? '';
}

/** As one word of a shell, whatever is in it: the request names the address. */
function quote(text: string): string {
  return `'${text.replaceAll("'", `'"'"'`)}'`;
}
