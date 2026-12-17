import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, describe, it } from 'node:test';
import { deepseekClient, ModelError, ReplyParser } from './model.js';

/**
 * The stream is another program's output: DeepSeek's Anthropic-compatible SSE, with the
 * corners its documentation names (keep-alive comments, an error sent as a bare data
 * frame, no [DONE]) and the one every network has, a stream cut short.
 */

function sse(type: string, data: Record<string, unknown>): string {
  return `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
}

const START = sse('message_start', { message: { id: 'm1', model: 'deepseek-flash', usage: { input_tokens: 10 } } });
const STOP = sse('message_delta', { delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 5 } }) + sse('message_stop', {});

function reply(...frames: string[]): string {
  return START + frames.join('') + STOP;
}

describe('ReplyParser', () => {
  it('keeps thinking with its signature, joins split tool input, and skips keep-alives', () => {
    const text: string[] = [];
    const parser = new ReplyParser((delta) => text.push(delta));
    const stream = reply(
      ': keep-alive\n\n',
      sse('content_block_start', { index: 0, content_block: { type: 'thinking', thinking: '' } }),
      sse('content_block_delta', { index: 0, delta: { type: 'thinking_delta', thinking: 'Let me ' } }),
      sse('content_block_delta', { index: 0, delta: { type: 'thinking_delta', thinking: 'look.' } }),
      sse('content_block_delta', { index: 0, delta: { type: 'signature_delta', signature: 'sig-abc' } }),
      sse('content_block_stop', { index: 0 }),
      sse('content_block_start', { index: 1, content_block: { type: 'text', text: '' } }),
      sse('content_block_delta', { index: 1, delta: { type: 'text_delta', text: '看一下' } }),
      sse('content_block_stop', { index: 1 }),
      sse('content_block_start', { index: 2, content_block: { type: 'tool_use', id: 'call_1', name: 'list_projects', input: {} } }),
      sse('content_block_delta', { index: 2, delta: { type: 'input_json_delta', partial_json: '{"no' } }),
      sse('content_block_delta', { index: 2, delta: { type: 'input_json_delta', partial_json: 'de":"gpu-box"}' } }),
      sse('content_block_stop', { index: 2 }),
      'event: ping\ndata: {"type":"ping"}\n\n',
    );
    // Delivered in awkward pieces, as a network does.
    for (let i = 0; i < stream.length; i += 7) parser.push(stream.slice(i, i + 7));
    const result = parser.finish();
    assert.deepEqual(result.content, [
      { type: 'thinking', thinking: 'Let me look.', signature: 'sig-abc' },
      { type: 'text', text: '看一下' },
      { type: 'tool_use', id: 'call_1', name: 'list_projects', input: { node: 'gpu-box' } },
    ]);
    assert.equal(result.stopReason, 'tool_use');
    assert.deepEqual(result.usage, { input_tokens: 10, output_tokens: 5 });
    assert.equal(text.join(''), '看一下');
  });

  it('drops a tool call the stream never finished, so it is never run half-read', () => {
    const parser = new ReplyParser();
    parser.push(START);
    parser.push(sse('content_block_start', { index: 0, content_block: { type: 'tool_use', id: 'call_1', name: 'propose_steps', input: {} } }));
    parser.push(sse('content_block_delta', { index: 0, delta: { type: 'input_json_delta', partial_json: '{"summary":"half' } }));
    parser.push(sse('message_delta', { delta: { stop_reason: 'max_tokens' } }) + sse('message_stop', {}));
    const result = parser.finish();
    assert.deepEqual(result.content, []);
    assert.equal(result.stopReason, 'max_tokens');
  });

  it('fails on an error frame, typed or bare', () => {
    const typed = new ReplyParser();
    typed.push(START);
    assert.throws(() => typed.push(sse('error', { error: { type: 'overloaded_error', message: 'Overloaded' } })), (e: unknown) => e instanceof ModelError && e.kind === 'stream' && /Overloaded/.test(e.message));
    const bare = new ReplyParser();
    bare.push(START);
    assert.throws(() => bare.push('data: {"error":{"message":"Internal error"}}\n\n'), (e: unknown) => e instanceof ModelError && /Internal error/.test(e.message));
  });

  it('fails a stream that ends before message_stop', () => {
    const parser = new ReplyParser();
    parser.push(START);
    parser.push(sse('content_block_start', { index: 0, content_block: { type: 'text', text: '' } }));
    parser.push(sse('content_block_delta', { index: 0, delta: { type: 'text_delta', text: 'partial' } }));
    assert.throws(() => parser.finish(), (e: unknown) => e instanceof ModelError && e.kind === 'stream');
  });
});

describe('deepseekClient', () => {
  const bodies: Array<{ headers: Record<string, unknown>; body: Record<string, unknown> }> = [];
  let mode: 'ok' | 'http' | 'hang' = 'ok';
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      bodies.push({ headers: req.headers, body: JSON.parse(raw) });
      if (mode === 'http') {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'The supported API model names are deepseek-flash' } }));
        return;
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      if (mode === 'hang') { res.write(START); return; }
      res.end(START + sse('content_block_start', { index: 0, content_block: { type: 'text', text: '' } })
        + sse('content_block_delta', { index: 0, delta: { type: 'text_delta', text: 'hi' } })
        + sse('content_block_stop', { index: 0 })
        + sse('message_delta', { delta: { stop_reason: 'end_turn' } }) + sse('message_stop', {}));
    });
  });
  const listening = new Promise<string>((resolve) => server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}`)));
  after(() => { server.closeAllConnections(); server.close(); });

  const request = { model: 'deepseek-flash', system: 's', messages: [{ role: 'user' as const, content: [{ type: 'text' as const, text: 'hi' }] }], tools: [], toolChoice: 'auto' as const, maxTokens: 100 };

  it('streams a reply with the key in x-api-key, never in the body', async () => {
    mode = 'ok';
    const client = deepseekClient({ baseUrl: `${await listening}/anthropic/`, key: () => 'sk-test' });
    const result = await client.send(request);
    assert.deepEqual(result.content, [{ type: 'text', text: 'hi' }]);
    const sent = bodies.at(-1)!;
    assert.equal(sent.headers['x-api-key'], 'sk-test');
    assert.equal(sent.body.stream, true);
    assert.deepEqual(sent.body.tool_choice, { type: 'auto' });
    assert.ok(!JSON.stringify(sent.body).includes('sk-test'));
  });

  it('says what the API refused', async () => {
    mode = 'http';
    const client = deepseekClient({ baseUrl: await listening, key: () => 'k' });
    await assert.rejects(client.send(request), (e: unknown) => e instanceof ModelError && e.kind === 'http' && e.status === 400 && /model names/.test(e.message));
  });

  it('gives up on a silent stream, and stops when asked', async () => {
    mode = 'hang';
    const quiet = deepseekClient({ baseUrl: await listening, key: () => 'k', idleTimeoutMs: 100 });
    await assert.rejects(quiet.send(request), (e: unknown) => e instanceof ModelError && e.kind === 'timeout');
    const controller = new AbortController();
    const patient = deepseekClient({ baseUrl: await listening, key: () => 'k' });
    const pending = patient.send({ ...request, signal: controller.signal });
    setTimeout(() => controller.abort(), 50);
    await assert.rejects(pending, (e: unknown) => e instanceof ModelError && e.kind === 'aborted');
  });
});

describe('wordsOf', () => {
  it('drops the tool-call markup DeepSeek writes as text when no tool may be called', async () => {
    const { wordsOf } = await import('./model.js');
    assert.equal(wordsOf('Here is what I found.\n<｜｜DSML｜｜ calls>\n<｜｜DSML｜｜ invoke name="read_files">'), 'Here is what I found.');
    assert.equal(wordsOf(' <｜DSML｜ calls> <｜DSML｜ invoke name="x">'), '');
    assert.equal(wordsOf('A plain answer | with a bar.'), 'A plain answer | with a bar.');
  });
});
