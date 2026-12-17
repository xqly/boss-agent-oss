import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { Message } from './model.js';
import { buildMessages, NOT_RUN } from './transcript.js';
import type { Entry } from './transcript.js';

/**
 * A request the API refuses leaves the window stuck on errors for good, so the shape
 * rules are tested where they are made: every tool call answered, results ahead of
 * text, roles alternating, and nothing from a turn still running.
 */

const budget = { budget: 1_000_000 };

function call(id: string, name = 'list_nodes'): Extract<Entry, { kind: 'model' }>['content'][number] {
  return { type: 'tool_use', id, name, input: {} };
}

function roles(messages: Message[]): string {
  return messages.map((m) => m.role[0]).join('');
}

describe('buildMessages', () => {
  it('answers a call the window holds no result for, before the next turn\'s words', () => {
    const entries: Entry[] = [
      { kind: 'operator', seq: 1, turn: 'a', text: 'check disks' },
      { kind: 'context', seq: 2, turn: 'a', text: '[Context] A' },
      { kind: 'model', seq: 3, turn: 'a', content: [{ type: 'thinking', thinking: 't', signature: 's' }, call('c1'), call('c2')] },
      // The Hub restarted here: no tools entry.
      { kind: 'operator', seq: 4, turn: 'b', text: 'well?' },
      { kind: 'context', seq: 5, turn: 'b', text: '[Context] B' },
    ];
    const messages = buildMessages(entries, budget);
    assert.equal(roles(messages), 'uau');
    assert.deepEqual(messages[1]!.content[0], { type: 'thinking', thinking: 't', signature: 's' });
    assert.deepEqual(messages[2]!.content.map((b) => b.type), ['tool_result', 'tool_result', 'text', 'text']);
    assert.deepEqual(messages[2]!.content.slice(0, 2), [
      { type: 'tool_result', tool_use_id: 'c1', content: NOT_RUN },
      { type: 'tool_result', tool_use_id: 'c2', content: NOT_RUN },
    ]);
  });

  it('keeps a message sent during a turn out of it, and puts it in the turn that answers it', () => {
    const entries: Entry[] = [
      { kind: 'operator', seq: 1, turn: 'a', text: 'first' },
      { kind: 'context', seq: 2, turn: 'a', text: '[Context] A' },
      { kind: 'model', seq: 3, turn: 'a', content: [call('c1')] },
      { kind: 'operator', seq: 4, turn: null, text: 'second, sent while a ran' },
      { kind: 'tools', seq: 5, turn: 'a', results: [{ tool_use_id: 'c1', content: '[]' }] },
    ];
    const running = buildMessages(entries, budget);
    assert.equal(roles(running), 'uau');
    assert.ok(!JSON.stringify(running).includes('second'));

    // Turn a ends; turn b claims the waiting message.
    const later: Entry[] = [
      ...entries.map((e) => (e.seq === 4 ? { ...e, turn: 'b' } : e)),
      { kind: 'model', seq: 6, turn: 'a', content: [{ type: 'text', text: 'done' }] },
      { kind: 'context', seq: 7, turn: 'b', text: '[Context] B' },
    ];
    const next = buildMessages(later, budget);
    assert.equal(roles(next), 'uauau');
    assert.deepEqual(next[3]!.content, [{ type: 'text', text: 'done' }]);
    assert.deepEqual(next[4]!.content, [{ type: 'text', text: 'second, sent while a ran' }, { type: 'text', text: '[Context] B' }]);
  });

  it('drops whole old turns past the budget and always keeps the newest', () => {
    const entries: Entry[] = [];
    let seq = 0;
    for (const turn of ['a', 'b', 'c']) {
      entries.push({ kind: 'operator', seq: ++seq, turn, text: `${turn} `.repeat(200) });
      entries.push({ kind: 'model', seq: ++seq, turn, content: [call(`${turn}1`)] });
      entries.push({ kind: 'tools', seq: ++seq, turn, results: [{ tool_use_id: `${turn}1`, content: 'x'.repeat(500) }] });
      entries.push({ kind: 'model', seq: ++seq, turn, content: [{ type: 'text', text: 'ok' }] });
    }
    const one = JSON.stringify(buildMessages(entries.filter((e) => e.turn === 'c'), budget)).length;
    const messages = buildMessages(entries, { budget: one * 2 + 10 });
    assert.equal(messages[0]!.role, 'user');
    assert.ok(JSON.stringify(messages[0]).includes('b b'));
    assert.ok(!JSON.stringify(messages).includes('a a'));
    // Every call kept has its result.
    const calls = messages.flatMap((m) => m.content).filter((b) => b.type === 'tool_use').map((b) => (b as { id: string }).id);
    const results = messages.flatMap((m) => m.content).filter((b) => b.type === 'tool_result').map((b) => (b as { tool_use_id: string }).tool_use_id);
    assert.deepEqual(calls, results);
    const tiny = buildMessages(entries, { budget: 1 });
    assert.ok(JSON.stringify(tiny).includes('c c'));
  });

  // Old turns teach by example (ADR-0039): past the newest few, a turn older than a day is not sent again.
  it('leaves out turns older than since, but always sends the newest few', () => {
    const hour = 60 * 60_000;
    const now = 100 * hour;
    const entries: Entry[] = [];
    let seq = 0;
    const turns: Array<[string, number]> = [['old1', now - 50 * hour], ['old2', now - 30 * hour], ['new1', now - 2 * hour], ['new2', now - hour]];
    for (const [turn, at] of turns) {
      entries.push({ kind: 'operator', seq: ++seq, turn, text: `${turn} asks`, at });
      entries.push({ kind: 'context', seq: ++seq, turn, text: '[Context]', at });
      entries.push({ kind: 'model', seq: ++seq, turn, content: [{ type: 'text', text: `${turn} answers` }], at });
    }
    const said = (keep: number) => JSON.stringify(buildMessages(entries, { budget: 1_000_000, since: now - 24 * hour, keep }));
    const recent = said(1);
    assert.ok(recent.includes('new1 asks') && recent.includes('new2 asks'));
    assert.ok(!recent.includes('old2 asks') && !recent.includes('old1 asks'));
    // A quiet day still leaves the newest turns, however old.
    const three = said(3);
    assert.ok(three.includes('old2 asks') && !three.includes('old1 asks'));
  });
});
