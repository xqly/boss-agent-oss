import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { command, createLinkPair, silentLogger, type ControlEvent, type PullRequestLookup, type SessionPullRequestReader, type SessionTranscript } from '@boss/protocol';
import { validateConfig } from './config.js';
import { Daemon } from './daemon.js';

async function until<T>(probe: () => T | undefined): Promise<T> {
  const deadline = Date.now() + 3_000;
  for (let found = probe(); ; found = probe()) {
    if (found !== undefined) return found;
    if (Date.now() > deadline) throw new Error('timed out');
    await new Promise((done) => setTimeout(done, 5));
  }
}

describe('the pull requests a Session names', () => {
  it('answers each request with the pull requests of the conversation asked about, as its agent recorded it', async (t) => {
    const home = mkdtempSync(join(tmpdir(), 'pull-requests-'));
    const config = validateConfig({ socketPath: join(home, 'd.sock'), databasePath: join(home, 'db'), auditLogPath: join(home, 'audit'),
      projects: [{ name: 'app', cwd: home }], connector: { kind: 'none' } }, {});
    const link = createLinkPair();
    const events: ControlEvent[] = [];
    link.upstream.onMessage((event) => events.push(event));
    const read: SessionTranscript[] = [];
    const looked: boolean[] = [];
    const readSessionPullRequests: SessionPullRequestReader = async (source) => {
      read.push(source);
      return source.agentSessionId === 'native-one' ? [{ repository: 'acme/boss-agent', number: 154 }] : [];
    };
    const lookupPullRequests: PullRequestLookup = async (refs, { refresh }) => {
      looked.push(refresh);
      return { pull_requests: refs.map((ref) => ({ ...ref, title: 'Side chats', state: 'merged' as const })), error: null };
    };
    const daemon = new Daemon({ config, link: link.daemon, logger: silentLogger, modes: {}, hookCommand: 'unused',
      createAdapter: () => { throw new Error('reading pull requests never starts an agent'); },
      readSessionPullRequests, lookupPullRequests, historyPollMs: 60_000, tickMs: 60_000 });
    t.after(() => daemon.stop());
    await daemon.start();
    for (const [id, native] of [['s_one', 'native-one'], ['s_two', 'native-two']] as const) {
      daemon.log.insertSession({ id, project: 'app', origin: 'terminal', cwd: home, agentSessionId: native, agentKind: 'claude', model: null, state: 'exited', listed: true });
    }
    daemon.log.keyValueStore('session_transcripts').set('s_one', join(home, 'one.jsonl'));
    const ask = (request_id: string, session_id: string, refresh: boolean) =>
      link.upstream.send(command({ type: 'pull_requests.query', request_id, session_id, refresh }));
    const answer = (request_id: string) => until(() => events.find((e): e is Extract<ControlEvent, { type: 'pull_requests.result' }> =>
      e.type === 'pull_requests.result' && e.request_id === request_id));

    ask('r1', 's_one', true);
    ask('r2', 's_two', false);
    ask('r3', 's_unknown', false);
    const [one, two, unknown] = await Promise.all([answer('r1'), answer('r2'), answer('r3')]);
    assert.deepEqual([one.session_id, one.pull_requests, one.error], ['s_one', [{ repository: 'acme/boss-agent', number: 154, title: 'Side chats', state: 'merged' }], null]);
    assert.deepEqual([two.session_id, two.pull_requests, two.error], ['s_two', [], null]);
    assert.deepEqual([unknown.session_id, unknown.pull_requests, unknown.error], ['s_unknown', [], null]);
    // The saved path, and the agent's own identity, are what is read.
    assert.deepEqual(read.find((source) => source.agentSessionId === 'native-one'),
      { agent: 'claude', agentSessionId: 'native-one', cwd: home, transcriptPath: join(home, 'one.jsonl') });
    // GitHub is asked only about pull requests that were found, with the refresh asked for.
    assert.deepEqual(looked, [true]);
  });
});
