import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { event } from '@boss/protocol';
import type { ControlEvent } from '@boss/protocol';
import { EventFeed } from './feed.js';
import { HubStore } from './store.js';
import type { FeedFrame } from './wire.js';

/**
 * The feed restores recent activity and bridges a client's reconnect. A client
 * resuming from `since` either gets every frame it missed or is told plainly to
 * `resync` — never a silent hole.
 */

const output = (text = 'hi'): ControlEvent => event({ type: 'turn.output', session_id: 's_1', turn_id: 't', text });
const delta = (): ControlEvent => event({ type: 'turn.delta', session_id: 's_1', turn_id: 't', text: 'h' });

describe('EventFeed publishing', () => {
  it('numbers kept frames monotonically, across events and node status', () => {
    const feed = new EventFeed(100);
    assert.equal(feed.seq, 0);
    const a = feed.publishEvent('a', 'u', output(), 5);
    const b = feed.publishStatus('b', 'u', true, false, 6);
    const c = feed.publishEvent('b', 'u', output());
    assert.deepEqual([a?.seq, b.seq, c?.seq], [1, 2, 3]);
    assert.equal(feed.seq, 3);
    assert.equal(a?.node, 'a');
    assert.equal(a?.received_at, 5);
    assert.equal(a?.hub_epoch, feed.epoch);
  });

  it('streams deltas and activity live, unnumbered and not kept', () => {
    const feed = new EventFeed(100);
    const seen: FeedFrame[] = [];
    feed.subscribe((frame) => seen.push(frame));
    const d = feed.publishEvent('a', 'u', delta());
    const act = feed.publishEvent('a', 'u', event({ type: 'turn.activity', session_id: 's_1', turn_id: 't', tool_name: 'Bash' }));
    assert.equal(d?.seq, null);
    assert.equal(act?.seq, null);
    assert.equal(seen.length, 2);
    assert.equal(feed.seq, 0);
    assert.deepEqual(feed.since(0, 'u').frames, []);
  });

  it('keeps query replies out of the feed entirely', () => {
    const feed = new EventFeed(100);
    const seen: FeedFrame[] = [];
    feed.subscribe((frame) => seen.push(frame));
    const inventory = event({ type: 'inventory.result', request_id: 'r', sessions: [], approvals: [] });
    const projects = event({ type: 'projects.result', request_id: 'r', projects: [] });
    assert.equal(feed.publishEvent('a', 'u', inventory), null);
    assert.equal(feed.publishEvent('a', 'u', projects), null);
    assert.equal(feed.publishEvent('a', 'u', event({ type: 'project.removed', request_id: 'r', project: 'app' })), null);
    assert.equal(feed.publishEvent('a', 'u', event({ type: 'directory.created', request_id: 'r', path: '/work/app', created: true })), null);
    assert.equal(seen.length, 0);
    assert.equal(feed.seq, 0);
  });

  it('isolates a throwing subscriber, and unsubscribes', () => {
    const errors: unknown[] = [];
    const feed = new EventFeed(100, (error) => errors.push(error));
    const seen: FeedFrame[] = [];
    feed.subscribe(() => {
      throw new Error('boom');
    });
    const unsubscribe = feed.subscribe((frame) => seen.push(frame));
    feed.publishEvent('a', 'u', output());
    assert.equal(seen.length, 1);
    assert.equal(errors.length, 1);
    unsubscribe();
    feed.publishEvent('a', 'u', output());
    assert.equal(seen.length, 1);
  });
});

describe('EventFeed.since', () => {
  it('replays what followed, honouring limit, and says where to continue', () => {
    const feed = new EventFeed(100);
    for (let i = 0; i < 5; i++) feed.publishEvent('a', 'u', output(String(i)));
    const all = feed.since(2, 'u');
    assert.equal(all.resync, false);
    assert.deepEqual(all.frames.map((f) => f.seq), [3, 4, 5]);
    assert.equal(all.next, 5);

    const page = feed.since(0, 'u', { limit: 2, epoch: feed.epoch });
    assert.deepEqual(page.frames.map((f) => f.seq), [1, 2]);
    assert.equal(page.next, 2);
    assert.deepEqual(feed.since(page.next, 'u', { limit: 2 }).frames.map((f) => f.seq), [3, 4]);

    const caughtUp = feed.since(5, 'u');
    assert.deepEqual(caughtUp, { hub_epoch: feed.epoch, frames: [], next: 5, resync: false });
  });

  it('lets a fresh client start from 0 on an empty feed', () => {
    const feed = new EventFeed(10);
    assert.deepEqual(feed.since(0, 'u'), { hub_epoch: feed.epoch, frames: [], next: 0, resync: false });
  });

  it('resyncs a client whose seq came from another Hub process', () => {
    const feed = new EventFeed(100);
    feed.publishEvent('a', 'u', output());
    const replay = feed.since(0, 'u', { epoch: 'someone-else' });
    assert.deepEqual(replay, { hub_epoch: feed.epoch, frames: [], next: 1, resync: true });
  });

  it('resyncs a client asking for more than the buffer still holds', () => {
    const feed = new EventFeed(10);
    for (let i = 0; i < 15; i++) feed.publishEvent('a', 'u', output(String(i)));
    // Buffer holds 6..15: resuming from 5 needs 6 onwards, which is there; from 4 it is not.
    const edge = feed.since(5, 'u');
    assert.equal(edge.resync, false);
    assert.deepEqual(edge.frames.map((f) => f.seq), [6, 7, 8, 9, 10, 11, 12, 13, 14, 15]);
    const gone = feed.since(4, 'u');
    assert.equal(gone.resync, true);
    assert.equal(gone.next, 15);
    assert.deepEqual(gone.frames, []);
  });

  it('resyncs a seq from the future, or one that is not a seq', () => {
    const feed = new EventFeed(10);
    feed.publishEvent('a', 'u', output());
    assert.equal(feed.since(2, 'u').resync, true);
    assert.equal(feed.since(-1, 'u').resync, true);
    assert.equal(feed.since(0.5, 'u').resync, true);
    assert.equal(feed.since(Number.NaN, 'u').resync, true);
  });
});

describe('EventFeed.recent', () => {
  it('starts with the newest retained frames even when resuming from 0 is too old', () => {
    const feed = new EventFeed(10);
    for (let i = 0; i < 15; i++) feed.publishEvent('a', 'u', output(String(i)));
    assert.equal(feed.since(0, 'u').resync, true);
    const recent = feed.recent('u', 3);
    assert.deepEqual(recent.frames.map((frame) => frame.seq), [13, 14, 15]);
    assert.equal(recent.next, 15);
    assert.equal(recent.resync, false);
    assert.deepEqual(feed.since(recent.next, 'u', { epoch: recent.hub_epoch }).frames, []);
  });

  it('applies the limit to the User\'s own frames, and gives everyone the current cursor', () => {
    const feed = new EventFeed(10);
    feed.publishEvent('a', 'ann', output('one'));
    feed.publishEvent('b', 'bob', output('private'));
    feed.publishEvent('a', 'ann', output('two'));
    feed.publishStatus('b', 'bob', false, false);
    assert.deepEqual(feed.recent('ann', 2).frames.map((frame) => frame.seq), [1, 3]);
    assert.equal(feed.recent('ann', 2).next, 4);
    assert.deepEqual(feed.recent('carol').frames, []);
    assert.equal(feed.recent('carol').next, 4);
    assert.deepEqual(feed.recent('ann', 0).frames, []);
  });
});

describe('EventFeed persistence', () => {
  it('restores activity without a subscriber, isolates owners, and resumes numbering after reopening', () => {
    const path = join(mkdtempSync(join(tmpdir(), 'boss-feed-')), 'hub.db');
    let store = new HubStore(path);
    try {
      const ann = store.addUser({ username: 'ann', role: 'user', passwordHash: 'x' }).id;
      const bob = store.addUser({ username: 'bob', role: 'user', passwordHash: 'x' }).id;
      const first = new EventFeed(10, undefined, store);
      first.publishEvent('laptop', ann, output('ann\'s answer'), 100);
      first.publishEvent('laptop', ann, delta());
      first.publishEvent('laptop', ann, event({ type: 'turn.activity', session_id: 's_1', turn_id: 't', tool_name: 'Bash' }));
      first.publishEvent('laptop', ann, event({ type: 'inventory.result', request_id: 'r', sessions: [], approvals: [] }));
      // The name may now belong to someone else; ownership was stamped on the event.
      first.publishEvent('laptop', bob, output('bob\'s answer'), 101);
      first.publishStatus('laptop', bob, false, false, 102);
      store.close();
      store = new HubStore(path);

      const restored = new EventFeed(10, undefined, store);
      assert.notEqual(restored.epoch, first.epoch, 'a restart still requires a fresh inventory');
      assert.equal(restored.seq, 3, 'progress and query replies were never saved');
      const annFrames = restored.recent(ann).frames;
      assert.deepEqual(annFrames, [{ ...first.recent(ann).frames[0], hub_epoch: restored.epoch }]);
      assert.deepEqual(restored.recent(bob).frames.map((frame) => frame.seq), [2, 3]);
      assert.equal(restored.since(1, ann, { epoch: first.epoch }).resync, true);
      const next = restored.publishEvent('laptop', ann, output('next'));
      assert.equal(next?.seq, 4);
      assert.deepEqual(store.loadFeed(10).frames.map((row) => row.seq), [1, 2, 3, 4]);
    } finally {
      store.close();
    }
  });

  it('bounds the saved history and honours a smaller capacity on restart', () => {
    const path = join(mkdtempSync(join(tmpdir(), 'boss-feed-')), 'hub.db');
    let store = new HubStore(path);
    try {
      const owner = store.addUser({ username: 'ann', role: 'user', passwordHash: 'x' }).id;
      const first = new EventFeed(20, undefined, store);
      for (let i = 0; i < 30; i++) first.publishEvent('a', owner, output(String(i)));
      assert.equal(store.loadFeed(20).frames.length, 20);
      store.close();
      store = new HubStore(path);
      const restored = new EventFeed(10, undefined, store);
      assert.deepEqual(restored.recent(owner).frames.map((frame) => frame.seq), [21, 22, 23, 24, 25, 26, 27, 28, 29, 30]);
      assert.equal(store.loadFeed(20).frames.length, 10, 'trimmed on disk before any new event');
      assert.equal(restored.publishStatus('a', owner, true, true).seq, 31);
      assert.equal(store.loadFeed(20).frames.length, 10);
    } finally {
      store.close();
    }
  });
});

describe('EventFeed categories', () => {
  it('names again what an older HQ called output, and keeps every stamp whose reasons are gone (ADR-0052)', () => {
    const path = join(mkdtempSync(join(tmpdir(), 'boss-feed-')), 'hub.db');
    const store = new HubStore(path);
    try {
      const owner = store.addUser({ username: 'ann', role: 'user', passwordHash: 'x' }).id;
      const long = 'x'.repeat(300);
      const completed = (turnId: string, result: string) => event({
        type: 'turn.completed', session_id: 's_1', turn_id: turnId, is_error: false, interrupted: false, result, duration_ms: 1, cost_usd: null,
      });
      const said = (turnId: string, text: string) => event({ type: 'turn.output', session_id: 's_1', turn_id: turnId, text });
      const kept: Array<[ControlEvent, string | undefined, string]> = [
        [said('t_1', 'On it.'), 'output', 'progress'],
        [said('t_1', long), 'output', 'output'],
        // Both Turns began before the oldest frame kept: only the stamps say the agent started them.
        [said('t_wake', long), 'agent_turn', 'agent_turn'],
        [completed('t_wake', long), 'agent_turn', 'agent_turn'],
        [event({ type: 'session.background', session_id: 's_1', background: { tasks: 1, scheduled: 0, known: true, observed_at: 1 } }), undefined, 'null'],
        [completed('t_wake2', 'Still running.'), 'agent_turn', 'progress'],
        [completed('t_wake3', 'Still running.'), 'progress', 'progress'],
        [event({ type: 'approval.decided', session_id: 's_1', approval_id: 'a_gone', outcome: 'answer', decided_by: null, reason: null }), 'question', 'question'],
      ];
      kept.forEach(([controlEvent, category], at) => store.saveFeedFrame({
        seq: at + 1, owner_id: owner,
        frame: JSON.stringify({ t: 'event', seq: at + 1, hub_epoch: 'old', node: 'alpha', received_at: 1, event: controlEvent, ...(category ? { category } : {}) }),
      }, 100));
      const frames = new EventFeed(100, undefined, store).recent(owner).frames;
      assert.deepEqual(frames.map((frame) => ('category' in frame ? String(frame.category) : 'absent')), kept.map(([, , now]) => now));
    } finally {
      store.close();
    }
  });

  it('says on a completion how much of its background work goes on', () => {
    const feed = new EventFeed(100);
    const end = event({ type: 'turn.completed', session_id: 's_1', turn_id: 't_1', is_error: false, interrupted: false, result: 'ok', duration_ms: 1, cost_usd: null });
    const background = (tasks: number) => event({ type: 'session.background', session_id: 's_1', background: { tasks, scheduled: 0, known: true, observed_at: 1 } });
    feed.publishEvent('a', 'u', background(2));
    assert.equal(feed.publishEvent('a', 'u', end)?.running, 2);
    assert.equal(feed.publishEvent('b', 'u', end)?.running, undefined, 'the same Session id on another Node is another Session');
    // The settlement that follows a completion says nothing new.
    assert.equal(feed.publishEvent('a', 'u', event({ type: 'session.settled', session_id: 's_1', summary: null, completion: false }))?.running, undefined);
    feed.publishEvent('a', 'u', background(0));
    assert.equal(feed.publishEvent('a', 'u', end)?.running, undefined);
  });
});

describe('EventFeed owners', () => {
  it('hands each User only the frames of their own Nodes, live and replayed', () => {
    const feed = new EventFeed(100);
    const seen: [number | null, string][] = [];
    feed.subscribe((frame, owner) => seen.push([frame.seq, owner]));
    feed.publishEvent('laptop', 'ann', output());
    feed.publishStatus('desk', 'bob', true, true);
    feed.publishEvent('laptop', 'ann', output());
    assert.deepEqual(seen, [[1, 'ann'], [2, 'bob'], [3, 'ann']]);

    const ann = feed.since(0, 'ann');
    assert.deepEqual(ann.frames.map((f) => f.seq), [1, 3]);
    assert.equal(ann.next, 3);
    const bob = feed.since(0, 'bob');
    assert.deepEqual(bob.frames.map((f) => f.seq), [2]);
    // Past ann's last frame too, so bob does not ask for it again.
    assert.equal(bob.next, 3);
    assert.deepEqual(feed.since(0, 'carol'), { hub_epoch: feed.epoch, frames: [], next: 3, resync: false });
  });

  it('keeps a frame with the owner it was published for, whoever holds the name later', () => {
    const feed = new EventFeed(100);
    feed.publishEvent('laptop', 'ann', output('ann\'s secret'));
    // ann removes "laptop"; bob enrols a Node of the same name.
    feed.publishEvent('laptop', 'bob', output('bob\'s'));
    const bob = feed.since(0, 'bob');
    assert.deepEqual(bob.frames.map((f) => (f.t === 'event' && f.event.type === 'turn.output' ? f.event.text : null)), ['bob\'s']);
  });
});
