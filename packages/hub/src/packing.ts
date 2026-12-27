import type { IncomingMessage, OutgoingHttpHeaders, ServerResponse } from 'node:http';
import { promisify } from 'node:util';
import { brotliCompress, constants, createBrotliCompress, createGzip, gzip } from 'node:zlib';

/**
 * What HQ answers, packed small when the browser can unpack it: on a phone's network the
 * page and a long conversation are most of the wait (ADR-0054).
 *
 * Packing an answer can tell somebody who sees its length what it holds, if they can also
 * have a signed-in browser ask for it with words of their own. Nobody can here: a sign-in
 * travels in a header that only HQ's own page writes, never in a cookie.
 */
export type Packing = 'br' | 'gzip';

/** Smaller than this fits in one packet as it is. */
const WORTH_PACKING = 1_400;
/** For files packed once and kept: past 9, a script takes half a second for a few percent. */
const KEPT_QUALITY = 9;
/** For answers packed as they are sent. */
const PASSING_QUALITY = 5;

const brotli = promisify(brotliCompress);
const gzipped = promisify(gzip);

/** The smallest packing `req` takes, or null for none. */
export function packingFor(req: IncomingMessage | undefined, size: number): Packing | null {
  if (size < WORTH_PACKING) return null;
  const takes = new Set<string>();
  for (const offer of String(req?.headers['accept-encoding'] ?? '').toLowerCase().split(',')) {
    const [name, ...params] = offer.split(';').map((part) => part.trim());
    if (name && !params.some((param) => /^q=0(\.0*)?$/.test(param))) takes.add(name);
  }
  return takes.has('br') ? 'br' : takes.has('gzip') ? 'gzip' : null;
}

/** The whole of a file, packed to be kept. */
export function pack(body: Buffer, packing: Packing): Promise<Buffer> {
  return packing === 'br'
    ? brotli(body, { params: { [constants.BROTLI_PARAM_QUALITY]: KEPT_QUALITY, [constants.BROTLI_PARAM_SIZE_HINT]: body.length } })
    : gzipped(body, { level: 9 });
}

/** Answers with `text`, packed on its way out when `req`, whose answer this is, takes that. */
export function sendText(req: IncomingMessage | undefined, res: ServerResponse, status: number, text: string, headers: OutgoingHttpHeaders): void {
  const size = Buffer.byteLength(text);
  const packing = packingFor(req, size);
  if (!packing) {
    res.writeHead(status, { ...headers, 'Content-Length': size });
    res.end(text);
    return;
  }
  const packer = packing === 'br'
    ? createBrotliCompress({ params: { [constants.BROTLI_PARAM_QUALITY]: PASSING_QUALITY, [constants.BROTLI_PARAM_SIZE_HINT]: size } })
    : createGzip();
  res.writeHead(status, { ...headers, 'Content-Encoding': packing, Vary: 'Accept-Encoding' });
  res.on('close', () => packer.destroy());
  packer.pipe(res);
  packer.end(text);
}
