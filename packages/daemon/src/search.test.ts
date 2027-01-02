import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createFinder } from '@boss/protocol';
import { EventLog } from './eventlog.js';
import { readHistory } from './history.js';
import { searchSessions, shownWords, type SearchScope } from './search.js';

interface Kept { title?: string; project?: string; cwd?: string; repository?: string; archived?: boolean; listed?: boolean; sideOf?: string; said?: string[] }

/** A Leader's log with these Sessions, the first the least recently active. In `said`, the Operator and the agent take turns. */
function logWith(sessions: Record<string, Kept>): EventLog {
  const log = new EventLog(':memory:');
  const db = (log as unknown as { db: { prepare(sql: string): { run(...values: unknown[]): void } } }).db;
  let at = Date.now() - 1_000_000;
  for (const [id, { title, project = 'app', cwd = '/srv/app', repository, archived, listed, sideOf, said = [] }] of Object.entries(sessions)) {
    log.insertSession({ id, project, origin: 'daemon', cwd, agentSessionId: null, model: null, state: 'settled', repository, listed, sideOf });
    if (title) log.setSessionTitle(id, title);
    log.recordTranscriptMessages(id, said.map((text, index) => ({ id: `${id}-${index}`, at: at + index, turn_id: `${id}-${index}`, role: index % 2 ? 'assistant' as const : 'user' as const, text })));
    if (archived) log.setSessionArchived(id, at);
    db.prepare('UPDATE sessions SET last_activity_at = ? WHERE id = ?').run(at += 1000, id);
  }
  return log;
}

const scope = (text: string, more: Partial<SearchScope> = {}): SearchScope => ({ text, archive: 'all', project: null, repository: null, limit: 200, ...more });
const ids = async (log: EventLog, text: string, more?: Partial<SearchScope>) => (await searchSessions(log, scope(text, more))).found.map((hit) => hit.id);

describe('searchSessions', () => {
  it('finds those called so first, then those that said so, each newest first', async () => {
    const log = logWith({
      s_old: { said: ['Fix the Login page', 'Done.'] },
      s_named: { title: 'login keeps failing', said: ['nothing of it here'] },
      s_folder: { project: 'configured-name', cwd: '/srv/login-service' },
      s_other: { title: 'Write the notes', said: ['hello', 'hi'] },
      s_new: { title: 'Sessions', said: ['why?', 'Because the login expired. The login page reloads.'] },
    });
    const { found, more } = await searchSessions(log, scope('LOGIN'));
    assert.deepEqual(found.map((hit) => [hit.id, hit.named, hit.places, hit.said?.kind ?? null]), [
      ['s_folder', true, 0, null], ['s_named', true, 0, null], ['s_new', false, 2, 'output'], ['s_old', false, 1, 'prompt'],
    ]);
    assert.equal(more, false);
    const first = await searchSessions(log, scope('login', { limit: 3 }));
    assert.deepEqual([first.found.length, first.more], [3, true]);
    log.close();
  });

  it('wants every word, wherever its title, its Project and its conversation have them', async () => {
    const log = logWith({
      s_split: { title: '登录页', said: ['手机上打不开', '改好了'] },
      s_messages: { said: ['登录有问题', '手机上修好了'] },
      s_half: { said: ['登录有问题', '修好了'] },
    });
    assert.deepEqual(await ids(log, '登录 手机'), ['s_messages', 's_split']);
    assert.deepEqual(await ids(log, '   '), []);
    log.close();
  });

  it('looks in the whole archive and never in a side chat or in what was never published', async () => {
    const many = Object.fromEntries(Array.from({ length: 130 }, (_, n) => [`s_done${n}`, { archived: true, said: [n === 0 ? 'the needle' : 'hay'] }]));
    const log = logWith({
      ...many,
      s_open: { said: ['a needle'] },
      s_side: { sideOf: 's_open', said: ['a needle aside'] },
      s_unlisted: { listed: false, said: ['a needle unseen'] },
    });
    assert.deepEqual(await ids(log, 'needle', { archive: 'unarchived' }), ['s_open']);
    assert.deepEqual(await ids(log, 'needle', { archive: 'archived' }), ['s_done0']);
    assert.deepEqual(await ids(log, 'needle'), ['s_open', 's_done0']);
    log.close();
  });

  it('stays within one Project or one Repository', async () => {
    const log = logWith({
      s_app: { project: 'app', repository: 'example.com/team/app', said: ['needle'] },
      s_copy: { project: 'app-copy', cwd: '/srv/app-copy', repository: 'example.com/team/app', said: ['needle'] },
      s_web: { project: 'web', cwd: '/srv/web', said: ['needle'] },
    });
    assert.deepEqual(await ids(log, 'needle', { project: 'app' }), ['s_app']);
    assert.deepEqual(await ids(log, 'needle', { repository: 'example.com/team/app' }), ['s_copy', 's_app']);
    log.close();
  });

  it('takes what was typed literally, and finds it as the page shows it', async () => {
    const said = [
      'up 100% of the time', 'The **login** _form_ is in [the guide](https://example.com/hidden).',
      'say "hi" \\ there', '**Run `a_b --flag` twice**, then see R&amp;D.\n\n```python\nprint("*kept*")\n```',
      'ÉTÉ', '| Name | Size |\n| --- | --- |\n| **one** | 2 |',
    ];
    const log = logWith({ s_marks: { said }, s_plain: { said: ['100 things', 'axb'] } });
    for (const text of ['100%', 'login form', 'the guide.', '"hi" \\', 'a_b --flag twice, then', 'R&D', '"*kept*"', 'été', 'one 2']) {
      assert.deepEqual(await ids(log, text), ['s_marks'], text);
    }
    for (const text of ['hidden', '**login**', 'python', 'a%b', '.*', '---']) assert.deepEqual(await ids(log, text), [], text);
    log.close();
  });

  it('shows the sentence that says it, with the place in it however long the message is', async () => {
    const long = `${'在这之前还有很多话，'.repeat(200)}这里提到 needle 一次。`;
    const log = logWith({ s_long: { said: ['hello needle', long] }, s_both: { said: ['one', 'The red car stopped. A blue needle fell in the red barn.', 'red', 'blue'] } });
    const { found } = await searchSessions(log, scope('needle red'));
    assert.deepEqual(found.map((hit) => [hit.id, hit.places]), [['s_both', 4]]);
    assert.equal(found[0]!.said!.text, 'A blue needle fell in the red barn.');
    const last = (await searchSessions(log, scope('needle'))).found.find((hit) => hit.id === 's_long')!;
    assert.equal(last.places, 2);
    assert.match(last.said!.text, /^….{1,40}needle 一次。$/);
    log.close();
  });

  it('counts the places the opened conversation has', async () => {
    const log = logWith({ s_one: { said: ['登录', '**登录** 和登录', '再 `登录` 一次'] } });
    const texts = readHistory(log, 's_one').entries.flatMap((entry) => (entry.kind === 'prompt' || entry.kind === 'output' ? [shownWords(entry.text)] : []));
    const { found } = await searchSessions(log, scope('登录'));
    assert.equal(found[0]!.places, createFinder('登录')!.find(texts).places.length);
    assert.equal(found[0]!.places, 4);
    log.close();
  });

  it('ends when the Daemon stops', async () => {
    const log = logWith(Object.fromEntries(Array.from({ length: 400 }, (_, n) => [`s_${n}`, { said: [`needle ${'word '.repeat(4000)}`] }])));
    let asked = 0;
    const { found } = await searchSessions(log, scope('needle'), () => ++asked > 1);
    assert.ok(found.length < 200, `${found.length} were read after the stop`);
    log.close();
  });
});
