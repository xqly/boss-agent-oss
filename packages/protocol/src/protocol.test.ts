import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { command, event } from './control.js';
import { newApprovalId } from './ids.js';
import { createLinkPair, splitUpstream } from './link.js';
import { createLineDecoder } from './ndjson.js';
import type { ControlCommand, ControlEvent } from './control.js';

describe('ids', () => {
  it('produces approval ids that are short and unambiguous on a phone keyboard', () => {
    for (let index = 0; index < 200; index++) {
      const id = newApprovalId();
      assert.equal(id.length, 8);
      assert.match(id, /^[0-9a-hjkmnp-tv-z]{8}$/, `${id} must avoid i, l, o and u`);
    }
  });
});

describe('createLinkPair', () => {

  it('holds messages sent before anyone subscribed', () => {
    // The Daemon starts emitting as soon as it starts; the Connector attaches a
    // moment later. Nothing may be lost in that gap.
    const { daemon, upstream } = createLinkPair();
    daemon.send(event({ type: 'session.settled', session_id: 's_early', summary: null }));
    const seen: ControlEvent[] = [];
    upstream.onMessage((message) => seen.push(message));
    assert.equal(seen.length, 1);
    assert.equal((seen[0] as Extract<ControlEvent, { type: 'session.settled' }>).session_id, 's_early');
  });

  it('contains a throwing handler instead of failing the sender', () => {
    const errors: unknown[] = [];
    const { daemon, upstream } = createLinkPair({ onHandlerError: (error) => errors.push(error) });
    upstream.onMessage(() => {
      throw new Error('bad renderer');
    });
    daemon.send(event({ type: 'session.settled', session_id: 's_1', summary: null }));
    assert.equal(errors.length, 1);
  });

  it('contains an asynchronous handler rejection while delivering to other handlers', async () => {
    const errors: unknown[] = [];
    const failure = new Error('renderer rejected');
    const { daemon, upstream } = createLinkPair({ onHandlerError: (error) => errors.push(error) });
    let delivered = 0;
    upstream.onMessage(async () => { throw failure; });
    upstream.onMessage(() => { delivered++; });
    assert.doesNotThrow(() => daemon.send(event({ type: 'session.settled', session_id: 's_1', summary: null })));
    assert.equal(delivered, 1);
    await Promise.resolve();
    assert.deepEqual(errors, [failure]);
    daemon.close();
  });

  it('closes both ends together', () => {
    const { daemon, upstream } = createLinkPair();
    let closed = false;
    upstream.onClose(() => {
      closed = true;
    });
    daemon.close();
    assert.equal(closed, true);
    assert.equal(upstream.closed, true);
  });
});

describe('splitUpstream', () => {
  const settled = (id: string) => event({ type: 'session.settled', session_id: id, summary: null });

  it('gives every branch every event, and merges their commands', () => {
    const { daemon, upstream } = createLinkPair();
    const [left, right] = splitUpstream(upstream, 2);
    const seenLeft: ControlEvent[] = [];
    const seenRight: ControlEvent[] = [];
    const seenDaemon: ControlCommand[] = [];
    left!.onMessage((message) => seenLeft.push(message));
    right!.onMessage((message) => seenRight.push(message));
    daemon.onMessage((message) => seenDaemon.push(message));

    daemon.send(settled('s_1'));
    left!.send(command({ type: 'inventory.query', request_id: 'r_left' }));
    right!.send(command({ type: 'inventory.query', request_id: 'r_right' }));

    assert.deepEqual(seenLeft.map((message) => message.type), ['session.settled']);
    assert.deepEqual(seenRight.map((message) => message.type), ['session.settled']);
    assert.deepEqual(
      seenDaemon.map((message) => (message as Extract<ControlCommand, { type: 'inventory.query' }>).request_id),
      ['r_left', 'r_right'],
    );
  });

  it('holds early events for each branch until that branch subscribes', () => {
    // The Daemon's start-up notice goes out before either upstream is listening: one
    // is waiting on a network handshake, the other on its platform. Neither may lose it.
    const { daemon, upstream } = createLinkPair();
    const [early, late] = splitUpstream(upstream, 2);
    daemon.send(settled('s_early'));

    const seenEarly: ControlEvent[] = [];
    early!.onMessage((message) => seenEarly.push(message));
    daemon.send(settled('s_second'));
    assert.equal(seenEarly.length, 2);

    const seenLate: ControlEvent[] = [];
    late!.onMessage((message) => seenLate.push(message));
    assert.deepEqual(
      seenLate.map((message) => (message as Extract<ControlEvent, { type: 'session.settled' }>).session_id),
      ['s_early', 's_second'],
    );
  });

  it('detaches a closed branch and leaves the others alone', () => {
    const { daemon, upstream } = createLinkPair();
    const [gone, kept] = splitUpstream(upstream, 2);
    const seen: ControlEvent[] = [];
    kept!.onMessage((message) => seen.push(message));
    gone!.close();
    daemon.send(settled('s_1'));
    assert.equal(gone!.closed, true);
    assert.equal(kept!.closed, false);
    assert.equal(upstream.closed, false);
    assert.equal(seen.length, 1);
  });

  it('closes every branch when the root closes', () => {
    const { daemon, upstream } = createLinkPair();
    const branches = splitUpstream(upstream, 2);
    daemon.close();
    assert.ok(branches.every((branch) => branch.closed));
  });

  it('does not let one branch\'s throwing handler starve another', () => {
    const errors: unknown[] = [];
    const { daemon, upstream } = createLinkPair();
    const [bad, good] = splitUpstream(upstream, 2, { onHandlerError: (error) => errors.push(error) });
    bad!.onMessage(() => {
      throw new Error('bad renderer');
    });
    const seen: ControlEvent[] = [];
    good!.onMessage((message) => seen.push(message));
    daemon.send(settled('s_1'));
    assert.equal(errors.length, 1);
    assert.equal(seen.length, 1);
  });
});

describe('ndjson', () => {
  it('reassembles lines split across chunks', () => {
    const decoder = createLineDecoder();
    assert.deepEqual(decoder.push('{"a":1}\n{"b'), ['{"a":1}']);
    assert.deepEqual(decoder.push('":2}\n'), ['{"b":2}']);
    assert.equal(decoder.flush(), null);
  });

  it('keeps a trailing partial line until flush', () => {
    const decoder = createLineDecoder();
    decoder.push('{"a":1}\n{"partial":');
    assert.equal(decoder.flush(), '{"partial":');
  });

  it('tolerates CRLF and skips blank lines', () => {
    const decoder = createLineDecoder();
    assert.deepEqual(decoder.push('{"a":1}\r\n\n{"b":2}\n'), ['{"a":1}', '{"b":2}']);
  });

  it('refuses an unbounded line rather than growing forever', () => {
    const decoder = createLineDecoder({ maxLineBytes: 16 });
    assert.throws(() => decoder.push('x'.repeat(32)), /exceeded 16 bytes/);
  });
});
