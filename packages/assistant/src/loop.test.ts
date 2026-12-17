import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { runTurn } from './loop.js';
import type { Recorded } from './loop.js';
import type { ContentBlock, ModelClient, ModelReply, ModelRequest } from './model.js';
import { buildMessages } from './transcript.js';
import type { Entry } from './transcript.js';

/**
 * The loop against a scripted model. What matters: a model that never stops asking
 * still has to answer, proposals keep their order, and a Stop that lands while tools
 * run still records what they did, because a card may already exist.
 */

function scripted(replies: ContentBlock[][], requests: ModelRequest[] = []): ModelClient {
  let i = 0;
  return {
    async send(request) {
      requests.push(structuredClone({ ...request, signal: undefined, onText: undefined }));
      const content = replies[Math.min(i++, replies.length - 1)]!;
      const reply: ModelReply = { content, stopReason: content.some((b) => b.type === 'tool_use') ? 'tool_use' : 'end_turn', usage: {} };
      return reply;
    },
  };
}

function harness(client: ModelClient, execute: (name: string, input: unknown) => Promise<string>, signal = new AbortController().signal) {
  const entries: Entry[] = [{ kind: 'operator', seq: 1, turn: 't', text: 'go' }];
  const recorded: Recorded[] = [];
  const promise = runTurn({
    client, model: 'm', maxTokens: 100, system: 'p', tools: [],
    messages: () => buildMessages(entries, { budget: 1e9 }),
    execute: (name, input) => execute(name, input),
    concurrent: (name) => !name.startsWith('propose'),
    record: (entry) => {
      recorded.push(entry);
      const seq = entries.length + 1;
      entries.push(entry.kind === 'model' ? { kind: 'model', seq, turn: 't', content: entry.content } : { kind: 'tools', seq, turn: 't', results: entry.results });
    },
    signal,
    maxRounds: 3,
  });
  return { promise, recorded };
}

const use = (id: string, name: string): ContentBlock => ({ type: 'tool_use', id, name, input: { id } });

describe('runTurn', () => {
  it('sends the last round without tools, so a model that keeps asking still answers', async () => {
    const requests: ModelRequest[] = [];
    const { promise, recorded } = harness(scripted([[use('a', 'list_nodes')]], requests), async () => '[]');
    const result = await promise;
    assert.equal(result.rounds, 3);
    assert.deepEqual(requests.map((r) => r.toolChoice), ['auto', 'auto', 'none']);
    // Each request carried every earlier call with its result.
    assert.equal(requests[2]!.messages.length, 5);
    assert.deepEqual(recorded.map((r) => r.kind), ['model', 'tools', 'model', 'tools', 'model']);
  });

  it('runs reads side by side and proposals in the order they were made', async () => {
    const order: string[] = [];
    let releaseRead!: () => void;
    const readHeld = new Promise<void>((resolve) => { releaseRead = resolve; });
    const client = scripted([[use('r1', 'list_projects'), use('p1', 'propose_steps'), use('p2', 'propose_steps'), use('r2', 'list_nodes')], [{ type: 'text', text: 'ok' }]]);
    const { promise, recorded } = harness(client, async (_name, input) => {
      const id = (input as { id: string }).id;
      order.push(`start ${id}`);
      if (id === 'r1') await readHeld;
      if (id === 'r2') releaseRead();
      order.push(`end ${id}`);
      return id;
    });
    await promise;
    assert.ok(order.indexOf('start r2') < order.indexOf('end r1'), 'reads overlap');
    assert.ok(order.indexOf('end p1') < order.indexOf('start p2'), 'proposals in turn');
    const tools = recorded.find((r) => r.kind === 'tools') as Extract<Recorded, { kind: 'tools' }>;
    assert.deepEqual(tools.results.map((r) => r.tool_use_id), ['r1', 'p1', 'p2', 'r2']);
  });

  it('records what the tools did when Stop lands while they run', async () => {
    const controller = new AbortController();
    const client = scripted([[use('p1', 'propose_steps')], [{ type: 'text', text: 'never asked' }]]);
    const { promise, recorded } = harness(client, async () => { controller.abort(); return '{"card":1}'; }, controller.signal);
    await assert.rejects(promise, /stopped/);
    assert.deepEqual(recorded.map((r) => r.kind), ['model', 'tools']);
  });
});
