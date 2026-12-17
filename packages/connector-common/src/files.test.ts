import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { english } from '@boss/i18n';
import { event, type FileAccess, type FileInfo } from '@boss/protocol';
import { FileInbox, type FileButton } from './files.js';

describe('shared file browsing flow', () => {
  function fixture() {
    const requests: Array<{ node: string | null; op: string; path: string | null }> = [];
    const messages: Array<{ text: string; buttons: FileButton[] }> = [];
    const delivered: Uint8Array[] = [];
    const data = Buffer.from('const 汉字 = 42;');
    const file: FileInfo = { path: '/work/代码.ts', name: '代码.ts', size: data.length, modified_at: 1, revision: 'v', mime: 'text/plain', kind: 'text', language: 'typescript' };
    const access: FileAccess = { publicUrl: 'https://hub.example', nodes: async () => [{ name: 'alpha', online: true }, { name: 'beta', online: true }], request: async (node, op) => {
      requests.push({ node, op: op.op, path: op.path });
      if (op.op === 'list') return { op: 'list', path: '/work', parent: '/', truncated: false, entries: [{ path: file.path, name: file.name, kind: 'file', size: file.size }] };
      if (op.op === 'stat') return { op: 'stat', file };
      return { op: 'read', offset: op.offset, revision: 'v', bytes: op.length, data: data.subarray(op.offset, op.offset + op.length).toString('base64') };
    } };
    const inbox = new FileInbox({ access, i18n: english, sessions: new Map([['s_one~alpha', { cwd: '/work', project: 'app', origin: 'daemon', title: null }]]),
      say: async (text, buttons) => { messages.push({ text, buttons }); }, deliver: async (_file, bytes) => { delivered.push(bytes); return 'file'; } });
    const tap = (button: FileButton) => inbox.text('/files', button.command!.slice(7));
    return { inbox, requests, messages, delivered, tap, data };
  }
  it('requires an explicit fleet target and keeps directory selections as directory queries', async () => {
    const r = fixture();
    await r.inbox.text('/files', '/work');
    assert.equal(r.requests.length, 0);
    assert.deepEqual(r.messages[0]!.buttons.map((b) => b.label), ['alpha', 'beta']);
    await r.tap(r.messages[0]!.buttons[1]!);
    assert.equal(r.requests[0]!.node, 'beta'); assert.equal(r.requests[0]!.op, 'list');
    assert.equal(r.delivered.length, 0);
    await r.tap(r.messages.at(-1)!.buttons[0]!);
    assert.deepEqual(Buffer.from(r.delivered[0]!), r.data);
    assert.ok(r.messages.some((m) => m.buttons.some((b) => b.url?.startsWith('https://hub.example#files=beta'))));
    r.inbox.stop();
  });
  it('offers references after completion without reading or sending them automatically', async () => {
    const r = fixture();
    await r.inbox.handle(event({ type: 'session.settled', session_id: 's_one~alpha', summary: 'See [source](代码.ts#L3) and `other.ts:8`.', completion: true }));
    assert.equal(r.requests.length, 0); assert.equal(r.delivered.length, 0);
    assert.equal(r.messages[0]!.buttons.length, 2);
    await r.tap(r.messages[0]!.buttons[0]!);
    assert.equal(r.requests[0]!.path, '/work/代码.ts'); assert.equal(r.requests[0]!.node, 'alpha');
    assert.ok(r.messages[1]!.buttons[0]!.url!.includes('line=3'));
    r.inbox.stop();
  });
  it('offers files once per completed Turn, including when a later Turn mentions the same file', async () => {
    const r = fixture();
    const session_id = 's_one~alpha';
    for (const turn_id of ['first', 'second']) {
      await r.inbox.handle(event({ type: 'turn.started', session_id, turn_id }));
      await r.inbox.handle(event({ type: 'turn.output', session_id, turn_id, text: 'See `代码.ts`.' }));
      const result = event({ type: 'turn.completed', session_id, turn_id, result: '', is_error: false, interrupted: false, duration_ms: 1, cost_usd: null });
      await r.inbox.handle(result);
      await r.inbox.handle(event({ type: 'session.settled', session_id, summary: 'See `代码.ts`.', completion: false }));
      await r.inbox.handle(result);
    }
    assert.equal(r.messages.length, 2); assert.equal(r.requests.length, 0);
    r.inbox.stop();
  });
  it('does not offer files for branches, versions, packages or code inside external links', async () => {
    const r = fixture();
    const summary = [
      '已创建 PR #121，分支为 `fix/session-name-width`。',
      '`origin/main`、`feature/new-ui`、`release/v1.2.3`、`@scope/pkg`。',
      '[`fix/session-name-width`](https://github.com/example/repo/tree/fix/session-name-width)',
      '[**`src/a.ts`**](https://github.com/example/repo/blob/main/src/a.ts)',
    ].join('\n');
    await r.inbox.handle(event({ type: 'session.settled', session_id: 's_one~alpha', summary, completion: true }));
    assert.equal(r.messages.length, 0); assert.equal(r.requests.length, 0); assert.equal(r.delivered.length, 0);
    r.inbox.stop();
  });
  it('offers link destinations and clear inline files without reading them before a tap', async () => {
    const r = fixture();
    const session_id = 's_one~alpha';
    await r.inbox.handle(event({ type: 'turn.started', session_id, turn_id: 'first' }));
    await r.inbox.handle(event({ type: 'turn.output', session_id, turn_id: 'first', text: '[**`label.ts`**](tools/run#L9), **`src/a.ts:42`**, `./scripts/run` and `fix/session-name-width`.' }));
    await r.inbox.handle(event({ type: 'turn.completed', session_id, turn_id: 'first', result: '', is_error: false, interrupted: false, duration_ms: 1, cost_usd: null }));
    assert.equal(r.requests.length, 0); assert.equal(r.delivered.length, 0);
    assert.equal(r.messages.length, 1);
    const buttons = r.messages[0]!.buttons;
    assert.deepEqual(buttons.map((button) => button.label), ['run', 'a.ts', 'run']);
    const paths = ['/work/tools/run', '/work/src/a.ts', '/work/scripts/run'];
    for (const [index, button] of buttons.entries()) {
      const requestIndex: number = r.requests.length;
      await r.tap(button);
      assert.deepEqual(r.requests[requestIndex], { node: 'alpha', op: 'stat', path: paths[index] });
    }
    assert.ok(r.messages.some((message) => message.buttons.some((button) => button.url?.includes('line=9'))));
    assert.ok(r.messages.some((message) => message.buttons.some((button) => button.url?.includes('line=42'))));
    r.inbox.stop();
  });
  it('resolves relative paths only with a known session and reports expired controls', async () => {
    const r = fixture();
    await r.inbox.text('/preview', '代码.ts'); assert.equal(r.requests.length, 0);
    await r.inbox.text('/preview', '--node nonexistent /work/代码.ts'); assert.equal(r.requests.length, 0);
    await r.inbox.text('/preview', '--session s_one 代码.ts');
    assert.equal(r.requests[0]!.path, '/work/代码.ts');
    await r.inbox.text('/files', '--ref 0123456789abcdef');
    assert.equal(r.messages.at(-1)!.text, english.t('files.expired'));
    r.inbox.stop();
  });
});
