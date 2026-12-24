import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { event, NotificationGate, turnCompletion, type NotificationCategory } from '@boss/protocol';
import { TurnWords } from './turn-words.js';

const LINE = 'Let me read the client first.';
const REPORT = 'Two things broke it:\n\n- the retry\n- the clock';
const PLAN = '# Plan\n\n1. Read\n2. Write';

const turn = { session_id: 's_1', turn_id: 't_1' };
const said = (text: string) => ({ type: 'turn.output' as const, ...turn, text });
const used = (tool_name: string) => ({ type: 'turn.activity' as const, ...turn, tool_name });
const ended = (result: string | null, more: { is_error?: boolean; plan_ready?: boolean } = {}) => ({
  type: 'turn.completed' as const, ...turn, is_error: false, interrupted: false, result, duration_ms: 1_000, cost_usd: null, ...more,
});
const asks = (approval_id: string, tool_name = 'Bash') => ({
  type: 'approval.requested' as const, session_id: 's_1', approval_id, project: 'app', origin: 'daemon' as const, kind: 'approval' as const,
  tool_name, tool_input: {}, suggestions: [], questions: null, expires_at: null, terminal_prompt: false,
});
const plans = (plan_text: string) => ({
  type: 'plan.ready' as const, session_id: 's_1', plan_text,
  plan: { plan_id: 'plan-1', turn_id: 't_1', requested_at: 1, preview: plan_text, state: 'pending' as const, capabilities: { execute: true, feedback: true } },
});

/** A channel that writes down each message as its category and words, and each request with the line on its card. */
function channel(off: NotificationCategory[] = ['progress'], holdMs = 60_000) {
  const sent: string[] = [];
  const due: Array<() => Promise<void>> = [];
  const notifications = new NotificationGate((category) => !off.includes(category));
  const words = new TurnWords({
    notifications, holdMs,
    send: async (message, category) => { sent.push(`${category}: ${message.text}`); },
    later: (work) => { due.push(work); },
  });
  const give = async (...values: Array<Parameters<typeof event>[0]>): Promise<string[]> => {
    for (const value of values) {
      const e = event(value);
      notifications.observe(e);
      if (e.type === 'turn.output') await words.output(e);
      if (e.type === 'turn.activity') await words.activity(e);
      if (e.type === 'approval.requested' || e.type === 'plan.ready') sent.push(`card: ${await words.asked(e)}`);
      if (e.type === 'turn.completed') {
        const message = await words.completed(e, turnCompletion(e)!);
        if (message) sent.push(`${message.category}: ${message.words}`);
      }
    }
    return sent;
  };
  return { sent, due, words, give };
}

describe('what an agent says in a Turn', () => {
  it('tells the result once, on the message of the Turn\'s end, and earlier words by themselves', async () => {
    const events = [said(LINE), used('Read'), said(REPORT), used('Edit'), said('All green.'), ended('All green.')];
    assert.deepEqual(await channel().give(...events), [`output: ${REPORT}`, 'done: All green.']);
    assert.deepEqual(await channel([]).give(...events), [`progress: ${LINE}`, `output: ${REPORT}`, 'done: All green.']);
  });

  it('loses neither the last words nor a result that is not them', async () => {
    assert.deepEqual(await channel().give(said(REPORT), ended('API error', { is_error: true })), [`output: ${REPORT}`, 'failed: API error']);
    assert.deepEqual(await channel().give(said(LINE), ended(null, { is_error: true })), [`failed: ${LINE}`]);
    // Said, then followed by a tool and nothing more: the result repeats a line nobody was sent.
    assert.deepEqual(await channel().give(said(LINE), used('TodoWrite'), ended(LINE)), [`done: ${LINE}`]);
    assert.deepEqual(await channel().give(said(REPORT), used('TodoWrite'), ended(REPORT)), [`output: ${REPORT}`, 'done: null']);
  });

  it('sends words that waited too long, and never after the message that carried them', async () => {
    const late = channel(['progress'], 1);
    await late.give(said(REPORT));
    while (late.due.length === 0) await new Promise((resolve) => setTimeout(resolve, 1));
    await late.due.shift()!();
    assert.deepEqual(await late.give(ended(REPORT)), [`output: ${REPORT}`, 'done: null']);

    const raced = channel(['progress'], 1);
    await raced.give(said(REPORT));
    while (raced.due.length === 0) await new Promise((resolve) => setTimeout(resolve, 1));
    await raced.give(ended(REPORT));
    await raced.due.shift()!();
    assert.deepEqual(raced.sent, [`done: ${REPORT}`]);
  });

  it('sends what waits when the agent goes or the channel closes', async () => {
    const gone = channel();
    await gone.give(said(REPORT));
    await gone.words.exited('s_1');
    assert.deepEqual(gone.sent, [`output: ${REPORT}`]);
    const closing = channel();
    await closing.give(said(REPORT));
    await closing.words.stop();
    assert.deepEqual(closing.sent, [`output: ${REPORT}`]);
  });

  it('puts a line on the card of the request it was said for, and on no other', async () => {
    assert.deepEqual(await channel().give(said(LINE), asks('a1'), asks('a2')), [`card: ${LINE}`, 'card: null']);
    assert.deepEqual(await channel().give(said(LINE), used('Bash'), asks('a1')), [`card: ${LINE}`]);
    assert.deepEqual(await channel().give(said(LINE), used('Read'), asks('a1')), ['card: null']);
    assert.deepEqual(await channel().give(said(LINE), used('Bash'), used('Bash'), asks('a1')), ['card: null']);
    // In the chat already, as a message of its own.
    assert.deepEqual(await channel([]).give(said(LINE), used('Bash'), asks('a1')), [`progress: ${LINE}`, 'card: null']);
    assert.deepEqual(await channel().give(said(REPORT), asks('a1')), [`output: ${REPORT}`, 'card: null']);
  });

  it('leaves a plan to its own card', async () => {
    assert.deepEqual(await channel().give(said(PLAN), ended(PLAN, { plan_ready: true }), plans(PLAN)), ['card: null']);
    assert.deepEqual(await channel().give(said(LINE), used('ExitPlanMode'), plans(PLAN)), [`card: ${LINE}`]);
  });

  it('makes a line of a report from an agent whose background work goes on, unless the Operator asked', async () => {
    const running = { type: 'session.background' as const, session_id: 's_1', background: { known: true, tasks: 1, scheduled: 0, observed_at: 1 } };
    const own = [{ type: 'turn.started' as const, ...turn, trigger: 'native' as const }, said('3 of 5 done.'), running, ended('3 of 5 done.')];
    assert.deepEqual(await channel().give(...own), []);
    assert.deepEqual(await channel([]).give(...own), ['progress: 3 of 5 done.']);
    assert.deepEqual(await channel().give(said('Started.'), running, ended('Started.')), ['done: Started.']);
  });
});
