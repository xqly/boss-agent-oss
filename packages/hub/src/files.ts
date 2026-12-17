import { once } from 'node:events';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { FileAccessError, FileClient, FILE_BYTES_LIMIT, type FileAccess, type FileErrorCode } from '@boss/protocol';
import { english } from '@boss/i18n';
import { NodeOfflineError, QueryTimeoutError, type NodeRegistry } from './registry.js';
import type { HubStore } from './store.js';

/** A fresh owner check on both sides of every await, including every content chunk. */
export function nodeFiles(store: HubStore, registry: NodeRegistry, userId: string, publicUrl: string | null = null): FileAccess {
  const active = () => { const user = store.user(userId); return user?.role === 'user' && user.disabled_at === null; };
  const owns = (node: string) => active() && store.node(node)?.owner_id === userId;
  return {
    publicUrl,
    async nodes() { return active() ? registry.nodes(userId).map(({ name, online }) => ({ name, online })) : []; },
    async request(node, operation, signal) {
      signal?.throwIfAborted();
      if (!node || !owns(node)) throw new FileAccessError('forbidden');
      if (!registry.isOnline(node)) throw new FileAccessError('offline');
      if (!registry.supports(node, 'files.preview')) throw new FileAccessError('unsupported');
      try {
        const result = await registry.query(node, { kind: 'files', operation });
        signal?.throwIfAborted();
        if (!owns(node)) throw new FileAccessError('forbidden');
        return result.result;
      } catch (error) {
        if (error instanceof NodeOfflineError || error instanceof QueryTimeoutError) throw new FileAccessError('offline');
        throw error;
      }
    },
  };
}

export async function serveFiles(req: IncomingMessage, res: ServerResponse, client: FileClient, tail: string[], authorize: () => void): Promise<void> {
  const abort = new AbortController();
  const cancel = () => abort.abort();
  res.on('close', cancel);
  try {
    const url = new URL(req.url!, 'http://hub.invalid');
    const path = url.searchParams.get('path');
    if (path !== null && (!path.length || path.includes('\0')) || tail.length && path === null) throw new FileAccessError('invalid');
    authorize();
    if (!tail.length) return json(res, 200, await client.list(path, abort.signal));
    if (tail[0] === 'preview') return json(res, 200, await client.preview(path!, abort.signal));
    const file = await client.stat(path!, abort.signal);
    if (file.size > FILE_BYTES_LIMIT) throw new FileAccessError('too_large');
    authorize();
    res.writeHead(200, { 'Content-Type': file.mime, 'Content-Length': file.size,
      'Content-Disposition': `attachment; filename="download"; filename*=UTF-8''${encodeURIComponent(file.name).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16)}`)}` });
    for await (const chunk of client.chunks(file, FILE_BYTES_LIMIT, abort.signal)) {
      authorize();
      if (!res.write(chunk)) await once(res, 'drain', { signal: abort.signal });
    }
    res.end();
  } catch (error) {
    if (res.headersSent || abort.signal.aborted) { res.destroy(); return; }
    if (!(error instanceof FileAccessError)) throw error;
    const status: Record<FileErrorCode, number> = { invalid: 400, unavailable: 422, changed: 409, too_large: 413, unsupported: 409, offline: 503, forbidden: 404 };
    json(res, status[error.code], { error: { code: `file_${error.code}`, message: english.t(`files.error.${error.code}`), key: `files.error.${error.code}` } });
  } finally { res.off('close', cancel); }
}
function json(res: ServerResponse, status: number, value: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' }).end(JSON.stringify(value));
}
