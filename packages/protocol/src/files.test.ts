import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createLinkPair, event } from './index.js';
import { fileReference, fileHash, inlineFileReference } from './file-reference.js';
import { FileClient, fileRequester, validFileOperation, validFileResult, FILE_CHUNK_LIMIT } from './files.js';

describe('file references and private query responses', () => {
  it('resolves local references and line suffixes without accepting remote schemes', () => {
    for (const source of ['src/a.ts:42:3', 'src/a.ts#L42', 'file:///work/a.ts#L42', 'src/a.ts:42-50,61']) assert.equal(fileReference(source)?.line, 42);
    for (const source of ['https://example.org/a.ts', 'javascript:evil()', 'file://other/work/a.ts', '//example.org/a.ts', 'npm install', 'hello\0.ts']) assert.equal(fileReference(source), null, source);
    assert.equal(fileReference('代码 with spaces.ts')?.path, '代码 with spaces.ts');
    assert.deepEqual(fileReference('src/a%20b.ts#L7', true), { path: 'src/a b.ts', line: 7 });
    assert.ok(fileHash('node-a', '/a b/汉.ts', 7).includes('line=7'));
  });
  it('keeps branches, versions and package names in inline code literal', () => {
    for (const source of [
      'fix/session-name-width', 'feature/new-ui', 'origin/main', 'refs/heads/main',
      'release/v1.2.3', 'release/v1.2.3-rc1', 'v1.2', '@scope/pkg',
      'fix\\session-name-width', 'fix/topic:42', 'fix/topic#L42', 'src.dir/run', 'src/',
      'main', 'npm install',
    ]) assert.equal(inlineFileReference(source), null, source);
  });
  it('keeps addresses, hosts, dotted names, commands and patterns in inline code literal', () => {
    for (const source of [
      'name@example.ai', 'example.ai', 'mail.example.com:993', 'github.com/example/repo/blob/main/README.md', '@scope/pkg/index.js',
      'turn.started', 'process.env', '.aside', '.md',
      'sudo cat /root/password.txt', 'node scripts/test.mjs', '/btw', '/', 'src/{a,b}.ts', '~/.boss/…',
    ]) assert.equal(inlineFileReference(source), null, source);
  });
  it('retains clear inline paths, filenames and line suffixes', () => {
    for (const [source, path, line] of [
      ['src/a.ts:42:3', 'src/a.ts', 42],
      ['src/a.ts#L42C3-L50', 'src/a.ts', 42],
      ['README.md', 'README.md', null],
      ['docs/Guide.MD', 'docs/Guide.MD', null],
      ['feature/example.ts', 'feature/example.ts', null],
      ['Dockerfile', 'Dockerfile', null],
      ['build/Makefile:7', 'build/Makefile', 7],
      ['build/Dockerfile', 'build/Dockerfile', null],
      ['.env', '.env', null],
      ['代码.ts', '代码.ts', null],
      ['assets/logo@2x.png', 'assets/logo@2x.png', null],
      ['app.css:776-779', 'app.css', 776],
      ['src\\a.ts', 'src\\a.ts', null],
      ['./scripts/run', './scripts/run', null],
      ['./src/', './src/', null],
      ['../bin/run', '../bin/run', null],
      ['~/bin/run', '~/bin/run', null],
      ['/work/bin/run:3', '/work/bin/run', 3],
      ['file:///work/a%20b#L7', '/work/a b', 7],
    ] as const) assert.deepEqual(inlineFileReference(source), { path, line }, source);
  });
  it('preserves explicit relative links and refuses unsafe inline references', () => {
    assert.deepEqual(fileReference('tools/run#L7', true), { path: 'tools/run', line: 7 });
    assert.deepEqual(fileReference('tools/my%20script#L3', true), { path: 'tools/my script', line: 3 });
    for (const source of [
      'https://example.org/a.ts', 'javascript:evil()', 'file://other/work/a.ts',
      '//example.org/a.ts', './a?b.ts', '<script>.ts', 'hello\0.ts', 'a\nb.ts',
    ]) assert.equal(inlineFileReference(source), null, source);
  });
  it('validates offsets, sizes, base64 and result shapes at the wire boundary', () => {
    assert.equal(validFileOperation({ op: 'read', path: '/x', revision: 'v1', offset: 0, length: FILE_CHUNK_LIMIT }), true);
    for (const length of [0, -1, Infinity, FILE_CHUNK_LIMIT + 1]) assert.equal(validFileOperation({ op: 'read', path: '/x', revision: 'v', offset: 0, length }), false);
    assert.equal(validFileResult({ op: 'read', revision: 'v', offset: 0, bytes: 2, data: 'YQ==' }), true); // The client additionally checks decoded length.
    assert.equal(validFileResult({ op: 'read', revision: 'v', offset: 0, bytes: 2, data: '!!!!' }), false);
    assert.equal(validFileResult({ op: 'list', path: '/', parent: null, entries: [{ name: 'x' }], truncated: false }), false);
  });
  it('correlates concurrent requests and refuses corrupt or mismatched chunks', async () => {
    const pair = createLinkPair();
    const reader = fileRequester(pair.upstream);
    const pending: string[] = [];
    pair.daemon.onMessage((c) => { if (c.type === 'files.query') pending.push(c.request_id); });
    const a = reader({ op: 'stat', path: '/a' }); const b = reader({ op: 'list', path: '/' });
    pair.daemon.send(event({ type: 'files.result', request_id: pending[1]!, result: { op: 'error', error: 'unavailable' } }));
    pair.daemon.send(event({ type: 'files.result', request_id: pending[0]!, result: { op: 'error', error: 'changed' } }));
    assert.deepEqual(await a, { op: 'error', error: 'changed' }); assert.deepEqual(await b, { op: 'error', error: 'unavailable' });
    pair.daemon.close();
    await assert.rejects(reader({ op: 'stat', path: '/x' }));
    const file = { path: '/x', name: 'x', size: 2, modified_at: 1, revision: 'v', kind: 'binary' as const, mime: 'application/octet-stream', language: null };
    const client = new FileClient(async (op) => op.op === 'stat' ? { op: 'stat', file } : { op: 'read', revision: 'v', offset: 0, bytes: 2, data: 'YQ==' });
    await assert.rejects(client.content('/x'), /invalid/);
    const partial = new FileClient(async (op) => op.op === 'stat' ? { op: 'stat', file } : op.op === 'read'
      ? { op: 'read', revision: 'v', offset: op.offset, bytes: 1, data: Buffer.from([65 + op.offset]).toString('base64') }
      : { op: 'error', error: 'invalid' });
    assert.equal(Buffer.from((await partial.content('/x')).data).toString(), 'AB');
  });
});
