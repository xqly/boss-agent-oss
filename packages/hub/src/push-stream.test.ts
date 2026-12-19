import assert from 'node:assert/strict';
import { request } from 'node:http';
import type { IncomingMessage } from 'node:http';
import { after, before, describe, it } from 'node:test';
import { event } from '@boss/protocol';
import type { ControlEvent } from '@boss/protocol';
import { call, connectNode, enrol, sessionSummary, signIn, startHub, until, withTimeout } from './test-harness.js';
import type { FakeNode, Frame, TestHub } from './test-harness.js';

/**
 * The Android app's pushes come over its own connection to HQ (ADR-0046). What must not
 * go wrong: a request made while the phone was away never rings, one answered
 * elsewhere stays on the lock screen, another User's work reaches it, or it keeps
 * receiving after its sign-in has ended.
 */

interface PushEvent {
  id: string | null;
  event: string;
  data: Frame;
}

/** `GET /api/v1/push` read as Server-Sent Events, the way the app reads it. */
class PushStream {
  readonly events: PushEvent[] = [];
  readonly ended: Promise<void>;
  private text = '';
  private readonly changed = new Set<() => void>();

  private constructor(private readonly res: IncomingMessage) {
    res.setEncoding('utf8');
    res.on('data', (chunk: string) => this.read(chunk));
    this.ended = new Promise((done) => res.once('close', () => done()));
  }

  static open(hub: TestHub, options: { token?: string; lastEventId?: string } = {}): Promise<{ status: number; stream: PushStream }> {
    const headers: Record<string, string> = { authorization: `Bearer ${options.token ?? hub.token}`, accept: 'text/event-stream' };
    if (options.lastEventId) headers['last-event-id'] = options.lastEventId;
    return withTimeout(new Promise((done, fail) => {
      const req = request(`${hub.base}/api/v1/push`, { headers }, (res) => done({ status: res.statusCode ?? 0, stream: new PushStream(res) }));
      req.once('error', fail);
      req.end();
    }), 'the push stream to open');
  }

  /** The cursor the app would send on its next connection: the last `id:` it saw. */
  get cursor(): string | null {
    const ids = this.events.map((e) => e.id).filter((id) => id !== null);
    return ids.at(-1) ?? null;
  }

  find(match: (e: PushEvent) => boolean, what: string): Promise<PushEvent> {
    return withTimeout(new Promise((done) => {
      const check = () => {
        const found = this.events.find(match);
        if (!found) return;
        this.changed.delete(check);
        done(found);
      };
      this.changed.add(check);
      check();
    }), what);
  }

  close(): Promise<void> {
    this.res.destroy();
    return this.ended;
  }

  private read(chunk: string): void {
    this.text += chunk;
    let end: number;
    while ((end = this.text.indexOf('\n\n')) >= 0) {
      const block = this.text.slice(0, end);
      this.text = this.text.slice(end + 2);
      const fields = new Map<string, string>();
      for (const line of block.split('\n')) {
        if (line.startsWith(':')) continue;
        const colon = line.indexOf(':');
        fields.set(line.slice(0, colon), line.slice(colon + 1).replace(/^ /, ''));
      }
      if (!fields.has('data')) continue;
      this.events.push({ id: fields.get('id') ?? null, event: fields.get('event') ?? 'message', data: JSON.parse(fields.get('data')!) as Frame });
    }
    for (const listener of [...this.changed]) listener();
  }
}

function requested(approvalId: string, sessionId = 's_1'): ControlEvent {
  return event({
    type: 'approval.requested', session_id: sessionId, approval_id: approvalId, project: 'demo', origin: 'daemon', kind: 'approval',
    tool_name: 'Bash', tool_input: { command: 'deploy --token sk-live-hunter2' }, suggestions: [], questions: null, expires_at: null,
  });
}

function decided(approvalId: string, sessionId = 's_1'): ControlEvent {
  return event({ type: 'approval.decided', session_id: sessionId, approval_id: approvalId, outcome: 'allow_once', decided_by: 'hub:operator', reason: null });
}

describe('push over the app\'s own connection (ADR-0046)', () => {
  let hub: TestHub;
  let alpha: FakeNode;

  before(async () => {
    hub = await startHub();
    alpha = await connectNode(hub, 'alpha', enrol(hub.store, 'alpha'), { inventory: { sessions: [sessionSummary('s_1')] } });
  });
  after(async () => {
    await alpha.close();
    await hub.stop();
  });

  it('catches a phone up on what it missed, and on what still waits', async () => {
    const first = await PushStream.open(hub);
    assert.equal(first.status, 200);
    await first.stream.find((e) => e.event === 'pending', 'the first pending list');
    alpha.send(requested('a1'));
    const live = await first.stream.find((e) => e.event === 'push', 'the live push');
    assert.equal(live.data.message.kind, 'approval.requested');
    assert.equal(live.data.message.collapse_id, 'alpha:a1');
    assert.match(live.data.message.title, /^\[Approval\] /);
    assert.doesNotMatch(JSON.stringify(live.data), /hunter2/);
    const cursor = first.stream.cursor!;
    await first.stream.close();

    // Away: a new request, and the first one answered on another screen.
    alpha.send(requested('a2'));
    alpha.send(decided('a1'));
    await until(() => hub.server.state.approval('alpha', 'a2') !== null && hub.server.state.approval('alpha', 'a1') === null, 'the Hub to take both');

    const back = await PushStream.open(hub, { lastEventId: cursor });
    const pending = await back.stream.find((e) => e.event === 'pending', 'the pending list after the gap');
    // a1 comes back as its decision only, which clears it; a2 rings.
    assert.deepEqual(back.stream.events.filter((e) => e.event === 'push').map((e) => [e.data.message.collapse_id, e.data.message.kind]), [
      ['alpha:a2', 'approval.requested'],
      ['alpha:a1', 'approval.decided'],
    ]);
    assert.deepEqual(pending.data.items.map((item: Frame) => item.message.collapse_id), ['alpha:a2']);
    await back.stream.close();

    // A cursor from another HQ run cannot be filled in; what still waits is still there.
    const restarted = await PushStream.open(hub, { lastEventId: `${'f'.repeat(12)}:${cursor.split(':')[1]!}` });
    const after = await restarted.stream.find((e) => e.event === 'pending', 'the pending list after a restart');
    assert.equal(restarted.stream.events.filter((e) => e.event === 'push').length, 0);
    assert.deepEqual(after.data.items.map((item: Frame) => item.message.collapse_id), ['alpha:a2']);
    await restarted.stream.close();
    alpha.send(decided('a2'));
    await until(() => hub.server.state.approval('alpha', 'a2') === null, 'a2 to be answered');
  });

  it('carries only the User\'s own Leaders, and ends with the sign-in', async () => {
    const bob = signIn(hub.store, 'bob');
    const beta = await connectNode(hub, 'beta', enrol(hub.store, 'beta', bob.user.id), { inventory: { sessions: [sessionSummary('s_2')] } });
    const own = signIn(hub.store, 'operator');
    const { stream } = await PushStream.open(hub, { token: own.token });
    const theirs = await PushStream.open(hub, { token: bob.token });
    await stream.find((e) => e.event === 'pending', 'the pending list');
    beta.send(requested('b1', 's_2'));
    await theirs.stream.find((e) => e.event === 'push', 'bob\'s push');
    alpha.send(requested('a3'));
    await stream.find((e) => e.event === 'push', 'operator\'s push');
    assert.deepEqual(stream.events.filter((e) => e.event === 'push').map((e) => e.data.message.collapse_id), ['alpha:a3']);

    const out = await call(hub, 'POST', '/api/v1/signout', { token: own.token });
    assert.equal(out.status, 204);
    await withTimeout(stream.ended, 'the stream to end at sign-out');
    const again = await PushStream.open(hub, { token: own.token });
    assert.equal(again.status, 401);
    await again.stream.close();
    await theirs.stream.close();
    await beta.close();
  });
});
