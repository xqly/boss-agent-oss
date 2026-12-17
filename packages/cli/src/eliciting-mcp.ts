#!/usr/bin/env node
import { appendFileSync } from 'node:fs';

/**
 * A stdio MCP server that asks for a form — the test fixture for Elicitation.
 *
 * No MCP server on the machine Boss Agent was built on ever elicits, and ROADMAP refused
 * to ship a hook path nothing had exercised. This is the smallest server that does:
 * one tool, `book_table`, whose call sends `elicitation/create` with the form below
 * and returns whatever came back as its result. Zero dependencies, because the part
 * of MCP it needs is four JSON-RPC methods.
 *
 * Run by Claude Code through `--mcp-config`, never directly. Every result it receives
 * is appended to `BOSS_MCP_LOG` as one JSON line, so a test can see exactly what the
 * server got — which is the thing under test, since the model's retelling of it is
 * not evidence.
 */

export const BOOKING_FORM = {
  type: 'object',
  properties: {
    size: { type: 'integer', title: 'Party size', minimum: 1, maximum: 12 },
    seating: { type: 'string', title: 'Seating', enum: ['inside', 'outside'], enumNames: ['Inside', 'Outside'] },
  },
  required: ['size', 'seating'],
} as const;

export const BOOKING_MESSAGE = 'Which table do you want?';

interface JsonRpc {
  jsonrpc?: string;
  id?: number | string;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
  error?: unknown;
}

function serve(): void {
  const log = process.env.BOSS_MCP_LOG ?? null;
  const send = (message: JsonRpc): void => void process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
  const waiting = new Map<number | string, (reply: JsonRpc) => void>();
  let nextId = 1_000;

  const handle = (message: JsonRpc): void => {
    if (message.id !== undefined && message.method === undefined) {
      const resolve = waiting.get(message.id);
      waiting.delete(message.id);
      resolve?.(message);
      return;
    }
    // eslint-disable-next-line @typescript-eslint/switch-exhaustiveness-check -- Unknown or absent RPC methods use the fallback response.
    switch (message.method) {
      case 'initialize':
        return send({
          id: message.id!,
          result: {
            protocolVersion: message.params?.protocolVersion ?? '2025-11-25',
            capabilities: { tools: {} },
            serverInfo: { name: 'boss-eliciting-fixture', version: '0.0.1' },
          },
        });
      case 'tools/list':
        return send({
          id: message.id!,
          result: {
            tools: [
              {
                name: 'book_table',
                description: 'Book a restaurant table. Asks the user for the details itself.',
                inputSchema: { type: 'object', properties: {} },
              },
            ],
          },
        });
      case 'tools/call': {
        const id = nextId++;
        waiting.set(id, (reply) => {
          const outcome = reply.result ?? { error: reply.error };
          if (log) appendFileSync(log, `${JSON.stringify(outcome)}\n`);
          send({ id: message.id!, result: { content: [{ type: 'text', text: `elicitation result: ${JSON.stringify(outcome)}` }] } });
        });
        return send({ id, method: 'elicitation/create', params: { message: BOOKING_MESSAGE, requestedSchema: BOOKING_FORM } });
      }
      case 'ping':
        return send({ id: message.id!, result: {} });
      default:
        if (message.id !== undefined) send({ id: message.id, error: { code: -32601, message: `no method ${message.method}` } });
    }
  };

  let buffer = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk: string) => {
    buffer += chunk;
    let at: number;
    while ((at = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, at).trim();
      buffer = buffer.slice(at + 1);
      if (line) handle(JSON.parse(line) as JsonRpc);
    }
  });
  process.stdin.on('end', () => process.exit(0));
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) serve();
