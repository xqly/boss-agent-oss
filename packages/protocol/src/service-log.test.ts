import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync, appendFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { createLogger } from './logging.js';
import {
  LOGS_DEFAULT_LIMIT,
  LOGS_RESULT_BYTES,
  SERVICE_LOG_FIELD_CHARS,
  createServiceLog,
  logsQuery,
  readServiceLog,
  validLogsQuery,
  validLogsResult,
  type LogsQuery,
  type LogsQueryInput,
} from './service-log.js';

const scratch = () => mkdtempSync(join(tmpdir(), 'service-log-'));
const query = (input: LogsQueryInput = {}): LogsQuery => {
  const made = logsQuery(input);
  assert.ok(!('invalid' in made), JSON.stringify(made));
  return made;
};
const read = (directory: string, input: LogsQueryInput = {}) => {
  const result = readServiceLog(directory, query(input));
  assert.ok(!('error' in result));
  return result;
};

describe('the service log', () => {
  it('records debug whatever the journal level is, in its own file', () => {
    const directory = join(scratch(), 'logs');
    const journal: string[] = [];
    const logger = createLogger({ level: 'info', json: true, component: 'runtime', write: (line) => journal.push(line), sink: createServiceLog(directory, 'runtime').write });
    logger.debug('reading the transcript', { session_id: 's1' });
    logger.info('Session started');
    logger.child({ node: 'alpha' }).warn('lost the Hub', { code: 1006 });

    assert.deepEqual(journal.map((line) => JSON.parse(line).msg), ['Session started', 'lost the Hub']);
    assert.deepEqual(readdirSync(directory).sort(), ['runtime.debug.log', 'runtime.info.log']);
    assert.equal(statSync(directory).mode & 0o777, 0o700);
    assert.equal(statSync(join(directory, 'runtime.info.log')).mode & 0o777, 0o600);

    assert.deepEqual(read(directory).entries.map((entry) => [entry.level, entry.source, entry.msg]), [
      ['info', 'runtime', 'Session started'],
      ['warn', 'runtime', 'lost the Hub'],
    ]);
    const everything = read(directory, { level: 'debug' });
    assert.deepEqual(everything.entries.map((entry) => entry.msg), ['reading the transcript', 'Session started', 'lost the Hub']);
    assert.deepEqual(everything.entries[0]!.fields, { component: 'runtime', session_id: 's1' });
    assert.deepEqual(everything.entries[2]!.fields, { component: 'runtime', node: 'alpha', code: 1006 });
    assert.deepEqual(read(directory, { level: 'warn' }).entries.map((entry) => entry.msg), ['lost the Hub']);
  });

  it('keeps two generations of each tier, and debug noise never rotates info away', () => {
    const directory = scratch();
    const log = createServiceLog(directory, 'node', { rotateBytes: 2_000 });
    log.write({ ts: 1, level: 'info', msg: 'the one info line', fields: {} });
    for (let index = 0; index < 200; index++) log.write({ ts: 2 + index, level: 'debug', msg: `noise ${index}`, fields: { padding: 'x'.repeat(40) } });

    assert.deepEqual(readdirSync(directory).sort(), ['node.debug.log', 'node.debug.log.1', 'node.info.log']);
    for (const name of readdirSync(directory)) assert.ok(statSync(join(directory, name)).size <= 2_000, name);
    const all = read(directory, { level: 'debug', limit: 1000 });
    assert.equal(all.entries[0]!.msg, 'the one info line');
    assert.equal(all.entries.at(-1)!.msg, 'noise 199');
    // Oldest first across the rotated file and the current one, with none repeated.
    const noise = all.entries.slice(1).map((entry) => Number(entry.msg.slice(6)));
    assert.ok(noise.length > 10 && noise.length < 200);
    assert.deepEqual(noise, noise.map((_, index) => noise[0]! + index));
  });

  it('continues a file another run of the service left behind', () => {
    const directory = scratch();
    createServiceLog(directory, 'hub', { rotateBytes: 300 }).write({ ts: 1, level: 'info', msg: 'a'.repeat(200), fields: {} });
    createServiceLog(directory, 'hub', { rotateBytes: 300 }).write({ ts: 2, level: 'info', msg: 'b'.repeat(200), fields: {} });
    assert.deepEqual(readdirSync(directory).sort(), ['hub.info.log', 'hub.info.log.1']);
    assert.deepEqual(read(directory).entries.map((entry) => entry.msg[0]), ['a', 'b']);
  });

  it('cuts long fields and the tokens this system mints', () => {
    const directory = scratch();
    const log = createServiceLog(directory, 'hub');
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    log.write({
      ts: 1, level: 'error', msg: 'failed',
      fields: {
        stack: 'x'.repeat(SERVICE_LOG_FIELD_CHARS * 3),
        header: `Bearer bau_${'A'.repeat(43)}`,
        nested: { token: `bal_${'b'.repeat(43)}` },
        // An account's Secretary key, which the Admin who reads this log must not see (ADR-0049).
        model: `DeepSeek said: key sk-${'c'.repeat(32)} is invalid`,
        error: new Error('boom'),
        circular,
        skipped: undefined,
        count: 3,
      },
    });
    const raw = readFileSync(join(directory, 'hub.info.log'), 'utf8');
    assert.ok(!raw.includes('A'.repeat(20)) && !raw.includes('b'.repeat(20)) && !raw.includes('c'.repeat(20)), 'a token reached the file');
    const [entry] = read(directory).entries;
    assert.equal((entry!.fields.stack as string).length, SERVICE_LOG_FIELD_CHARS + 1);
    assert.equal(entry!.fields.header, 'Bearer bau_[redacted]');
    assert.deepEqual(entry!.fields.nested, { token: 'bal_[redacted]' });
    assert.equal(entry!.fields.model, 'DeepSeek said: key sk-[redacted] is invalid');
    assert.match(entry!.fields.error as string, /^Error: boom/);
    assert.equal(entry!.fields.circular, '[object Object]');
    assert.equal(entry!.fields.count, 3);
    assert.ok(!('skipped' in entry!.fields));
  });

  it('never throws where it cannot write, and refuses a name that could leave the directory', () => {
    const file = join(scratch(), 'not-a-directory');
    writeFileSync(file, '');
    const log = createServiceLog(join(file, 'logs'), 'node');
    assert.doesNotThrow(() => log.write({ ts: 1, level: 'info', msg: 'lost', fields: {} }));
    assert.throws(() => createServiceLog(scratch(), '../escape'));
    assert.deepEqual(readServiceLog(join(file, 'logs'), query()), { error: 'unavailable' });
    assert.deepEqual(read(join(scratch(), 'never-made')), { entries: [], truncated: false, sources: [] });
  });

  it('merges services by time and filters by source, window and text', () => {
    const directory = scratch();
    const node = createServiceLog(directory, 'node');
    const runtime = createServiceLog(directory, 'runtime');
    node.write({ ts: 10, level: 'info', msg: 'connected to the Hub', fields: { node: 'alpha' } });
    runtime.write({ ts: 20, level: 'warn', msg: 'agent exited', fields: { session_id: 'S-42' } });
    node.write({ ts: 30, level: 'debug', msg: 'queued send failed', fields: {} });
    runtime.write({ ts: 40, level: 'error', msg: 'Runtime is crashing', fields: {} });
    // A line cut short by a crash, and a file that is somebody else's.
    appendFileSync(join(directory, 'runtime.info.log'), '{"ts":50,"level":"info","msg":"half');
    writeFileSync(join(directory, 'notes.txt'), 'not a log');

    const all = read(directory, { level: 'debug' });
    assert.deepEqual(all.entries.map((entry) => [entry.ts, entry.source]), [[10, 'node'], [20, 'runtime'], [30, 'node'], [40, 'runtime']]);
    assert.deepEqual(all.sources, ['node', 'runtime']);
    assert.equal(all.truncated, false);
    assert.deepEqual(read(directory, { sources: 'runtime' }).entries.map((entry) => entry.ts), [20, 40]);
    assert.deepEqual(read(directory, { sources: ['hub'] }), { entries: [], truncated: false, sources: ['node', 'runtime'] });
    assert.deepEqual(read(directory, { level: 'debug', since: 20, until: 40 }).entries.map((entry) => entry.ts), [20, 30]);
    assert.deepEqual(read(directory, { contains: 's-42' }).entries.map((entry) => entry.ts), [20]);
    assert.deepEqual(read(directory, { contains: 'HUB' }).entries.map((entry) => entry.ts), [10]);
    // The words of the envelope are not the entry's own.
    assert.deepEqual(read(directory, { contains: 'fields' }).entries, []);

    // Written in one millisecond, to both tiers: read back in the order they were said.
    const burst = createServiceLog(directory, 'hub');
    for (const [level, msg] of [['info', 'a'], ['debug', 'b'], ['warn', 'c'], ['debug', 'd']] as const) burst.write({ ts: 99, level, msg, fields: {} });
    assert.deepEqual(read(directory, { level: 'debug', sources: 'hub' }).entries.map((entry) => entry.msg), ['a', 'b', 'c', 'd']);

    const newest = read(directory, { level: 'debug', limit: 2, sources: 'node,runtime' });
    assert.deepEqual(newest.entries.map((entry) => entry.ts), [30, 40]);
    assert.equal(newest.truncated, true);
  });

  it('bounds one answer by bytes as well as by count', () => {
    const directory = scratch();
    const log = createServiceLog(directory, 'node', { rotateBytes: 8 * 1024 * 1024 });
    for (let index = 0; index < 600; index++) log.write({ ts: index, level: 'info', msg: 'm', fields: { text: 'y'.repeat(3_000) } });
    const result = read(directory, { limit: 1000 });
    assert.equal(result.truncated, true);
    assert.equal(result.entries.at(-1)!.ts, 599);
    assert.ok(Buffer.byteLength(JSON.stringify(result.entries)) <= LOGS_RESULT_BYTES + 1024);
    assert.ok(validLogsResult(result));
  });

  it('fills in a query\'s defaults and names what is wrong with one', () => {
    assert.deepEqual(logsQuery(), { level: 'info', limit: LOGS_DEFAULT_LIMIT, sources: null, since: null, until: null, contains: null });
    assert.deepEqual(logsQuery({ level: 'debug', limit: '50', sources: 'node, runtime', since: '1000', contains: 'x' }),
      { level: 'debug', limit: 50, sources: ['node', 'runtime'], since: 1000, until: null, contains: 'x' });
    assert.deepEqual(logsQuery({ level: 'trace' }), { invalid: 'level' });
    assert.deepEqual(logsQuery({ limit: '0' }), { invalid: 'limit' });
    assert.deepEqual(logsQuery({ limit: '1001' }), { invalid: 'limit' });
    assert.deepEqual(logsQuery({ sources: '../etc' }), { invalid: 'sources' });
    assert.deepEqual(logsQuery({ since: 'yesterday' }), { invalid: 'since' });
    assert.deepEqual(logsQuery({ until: '-1' }), { invalid: 'until' });
    assert.deepEqual(logsQuery({ contains: 'x'.repeat(201) }), { invalid: 'contains' });

    assert.ok(validLogsQuery(query({ level: 'debug', sources: 'node' })));
    assert.ok(!validLogsQuery({ limit: 10, sources: null, since: null, until: null, contains: null }));
    assert.ok(!validLogsQuery({ ...query(), limit: '10' }));
    assert.ok(!validLogsQuery({ ...query(), sources: 'node' }));
    assert.ok(!validLogsQuery(null));
    assert.ok(validLogsResult({ error: 'unavailable' }));
    assert.ok(!validLogsResult({ error: 'other' }));
    assert.ok(!validLogsResult({ entries: [{ ts: 1, level: 'info', msg: 'no source', fields: {} }], truncated: false, sources: [] }));
  });
});
