import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { describe, it } from 'node:test';
import vm from 'node:vm';
import { parseHTML } from 'linkedom';
import { Marked } from 'marked';
import { english } from '@boss/i18n';
import { fileHash, fileReference, inlineFileReference } from '@boss/protocol';
const { createFileViewer } = await import(new URL('../web/files.js', import.meta.url).href);
const { createMarkdownRenderer } = await import(new URL('../web/markdown.js', import.meta.url).href);
const require = createRequire(import.meta.url);

const workerSource = readFileSync(new URL('../web/file-highlight-worker.js', import.meta.url), 'utf8').replaceAll('import(', 'load(');
/** The page's highlight worker in a vm, its answer cloned to the page a turn later, as a browser hands it over. */
function highlightWorker(fail = false) {
  const worker: any = { ended: false, terminate() { worker.ended = true; } };
  const context = vm.createContext({ postMessage: (data: unknown) => queueMicrotask(() => { if (!worker.ended) worker.onmessage?.({ data: fail ? { runs: null } : structuredClone(data) }); }) });
  context.self = vm.runInContext('globalThis', context);
  context.load = async (path: string) => {
    vm.runInContext(readFileSync(require.resolve(`prismjs/components/prism-${/^\.\/prism\/([a-z]+)\.js$/.exec(path)![1]}.js`), 'utf8'), context);
  };
  vm.runInContext(`(async () => {\n${workerSource}\n})()`, context);
  worker.postMessage = (data: unknown) => context.onmessage({ data: structuredClone(data) });
  return worker;
}
/** Every turn the worker and the frames take has run. */
const settled = () => new Promise((resolve) => setImmediate(resolve));

describe('file preview DOM', () => {
  function fixture(t: any, respond: (address: string, options: RequestInit) => Promise<Response>, failHighlight = false, budget?: number) {
    const { document } = parseHTML(readFileSync(new URL('../web/index.html', import.meta.url), 'utf8'));
    const root: any = document.getElementById('files');
    const select = root.querySelector('[data-file="node"]');
    Object.defineProperty(select, 'value', { get() { return this.getAttribute('data-value') ?? ''; }, set(value) { this.setAttribute('data-value', value); } });
    let paused = 0; let loaded = 0;
    const original = document.createElement.bind(document);
    document.createElement = ((name: string) => { const el: any = original(name); if (name === 'audio') { el.pause = () => paused++; el.load = () => loaded++; } return el; }) as typeof document.createElement;
    t.mock.method(globalThis, 'fetch', respond);
    const revoked: string[] = [];
    const fakeUrl = { createObjectURL: () => 'blob:private-file', revokeObjectURL: (url: string) => revoked.push(url) };
    const documents = new Marked({ gfm: true, breaks: false });
    const render = createMarkdownRenderer((source: string, options?: { breaks?: boolean }) => (options?.breaks === false ? documents : new Marked({ gfm: true, breaks: true })).lexer(source), document, {});
    const viewer = createFileViewer({ root, t: english.t, getToken: () => 'private-sign-in', nodes: () => [{ name: 'alpha' }, { name: 'beta' }], show() {}, unauthorized() {}, hash: fileHash, url: fakeUrl,
      markdown: (source: string, options: object) => render.document(source, { ...options, budget }),
      workerFactory: () => highlightWorker(failHighlight), frame: (callback: () => void) => queueMicrotask(callback),
    });
    t.after(() => viewer.close());
    return { viewer, root, revoked, counts: () => ({ paused, loaded }) };
  }
  const file = (path: string, kind = 'text') => ({ path, name: path.split('/').at(-1), kind, mime: kind === 'audio' ? 'audio/mpeg' : 'text/plain', size: 30, modified_at: 1, revision: 'v', language: 'javascript' });
  it('highlights real tokens while keeping source markup inert', async (t) => {
    const source = 'const x = "<img src=x onerror=evil()>";\n// 中文';
    const r = fixture(t, async (address, options) => {
      assert.equal((options.headers as any).Authorization, 'Bearer private-sign-in');
      assert.equal(address.includes('private-sign-in'), false);
      return Response.json({ file: file('/work/x.js'), text: source, truncated: false });
    });
    await r.viewer.open('alpha', '/work/x.js', 2, false, 'file');
    await settled();
    assert.equal(r.root.querySelector('code').textContent, source);
    assert.ok(r.root.querySelector('.token.keyword'));
    assert.ok(r.root.querySelector('img, script') === null);
    assert.equal(r.root.querySelector('.file-gutter').textContent, '1\n2');
  });
  it('shows a long file in blocks with each line once, numbered, and coloured across a block\'s edge', async (t) => {
    // A comment that starts in the first block and ends in the second, and a final newline that starts no line.
    const lines = Array.from({ length: 120 }, (_, i) => (i === 47 ? '/* from here' : i === 52 ? 'to here */' : `let v${i} = "<b>${i}</b>";`));
    const source = `${lines.join('\n')}\n`;
    const r = fixture(t, async () => Response.json({ file: file('/work/long.js'), text: source, truncated: false }));
    await r.viewer.open('alpha', '/work/long.js', null, false, 'file');
    await settled();
    const blocks = [...r.root.querySelectorAll('.file-block')];
    assert.equal(blocks.length, 3);
    assert.equal(blocks.map((block: any) => block.querySelector('code').textContent).join('\n'), lines.join('\n'));
    assert.deepEqual(blocks.flatMap((block: any) => block.querySelector('.file-gutter').textContent.split('\n')), lines.map((_, i) => String(i + 1).padStart(3)));
    const comment = (block: any) => [...block.querySelectorAll('.token.comment')].map((span: any) => span.textContent).join('');
    assert.equal(comment(blocks[0]), '/* from here\nlet v48 = "<b>48</b>";\nlet v49 = "<b>49</b>";');
    assert.equal(comment(blocks[1]), 'let v50 = "<b>50</b>";\nlet v51 = "<b>51</b>";\nto here */');
    assert.ok(r.root.querySelector('b') === null);
  });
  it('ignores a stale Node response and falls back when highlighting fails', async (t) => {
    let done!: (response: Response) => void;
    const r = fixture(t, (address) => address.includes('old') ? new Promise((resolve) => { done = resolve; }) : Promise.resolve(Response.json({ file: file('/new'), text: 'const latest = 1;', truncated: true })), true);
    const old = r.viewer.open('alpha', '/old', null, false, 'file');
    await r.viewer.open('beta', '/new', null, false, 'file');
    done(Response.json({ file: file('/old'), text: 'old secret', truncated: false })); await old;
    await settled();
    assert.equal(r.root.querySelector('code').textContent, 'const latest = 1;');
    assert.ok(r.root.querySelector('[data-file="warning"]').textContent.includes(english.t('files.highlightFallback')));
    assert.equal(r.root.textContent.includes('old secret'), false);
  });
  it('fetches private media as blobs and stops audio and revokes URLs when closed', async (t) => {
    const r = fixture(t, async (address) => address.includes('/content') ? new Response(new Uint8Array([1, 2, 3]), { headers: { 'Content-Type': 'audio/mpeg' } }) : Response.json({ file: file('/song.mp3', 'audio'), text: null, truncated: false }));
    await r.viewer.open('alpha', '/song.mp3', null, false, 'file');
    const audio = r.root.querySelector('audio'); assert.ok(audio); assert.equal(audio.src, 'blob:private-file');
    r.viewer.close();
    assert.deepEqual(r.revoked, ['blob:private-file']); assert.deepEqual(r.counts(), { paused: 1, loaded: 1 });
  });
  it('opens Markdown in Reading, a line or a text file in Source, and Source when a document is too large', async (t) => {
    const texts: Record<string, string> = { '/work/a.md': '# A\n\nbody', '/work/b.txt': 'plain\ntext' };
    const respond = async (address: string) => {
      const path = new URL(address, 'http://hub').searchParams.get('path')!;
      return Response.json({ file: file(path), text: texts[path], truncated: false });
    };
    const r = fixture(t, respond);
    const views = () => [r.root.querySelector('[data-file="views"]').hidden, r.root.querySelector('[data-file="reading"]').getAttribute('aria-pressed')];
    await r.viewer.open('alpha', '/work/a.md', null, false, 'file');
    assert.deepEqual(views(), [false, 'true']);
    assert.equal(r.root.querySelector('[data-document] h1')?.textContent, 'A');
    await r.viewer.open('alpha', '/work/a.md', 2, false, 'file');
    assert.deepEqual(views(), [false, 'false']);
    assert.equal(r.root.querySelector('.file-gutter')?.textContent, '1\n2\n3');
    await r.viewer.open('alpha', '/work/b.txt', null, false, 'file');
    assert.deepEqual(views(), [false, 'false']);
    r.root.querySelector('[data-file="reading"]').click();
    assert.equal(r.root.querySelector('[data-document] p')?.innerHTML, 'plain<br>text');
    const tight = fixture(t, respond, false, 2);
    await tight.viewer.open('alpha', '/work/a.md', null, false, 'file');
    assert.equal(tight.root.querySelector('[data-file="views"]').hidden, true);
    assert.equal(tight.root.querySelector('code')?.textContent, '# A\n\nbody');
    assert.ok(tight.root.querySelector('[data-file="warning"]').textContent.includes(english.t('files.renderLimit')));
  });

});

describe('highlight worker', () => {
  it('answers a request that arrives before Prism has loaded', async () => {
    // A browser hands the page's message to a module worker as soon as its top-level code first awaits.
    const answers: unknown[] = [];
    const context = vm.createContext({ postMessage: (data: unknown) => answers.push(data) });
    context.self = vm.runInContext('globalThis', context);
    context.load = async (path: string) => {
      const name = /^\.\/prism\/([a-z]+)\.js$/.exec(path)![1];
      vm.runInContext(readFileSync(require.resolve(`prismjs/components/prism-${name}.js`), 'utf8'), context);
    };
    const source = readFileSync(new URL('../web/file-highlight-worker.js', import.meta.url), 'utf8').replaceAll('import(', 'load(');
    const started = vm.runInContext(`(async () => {\n${source}\n})()`, context);
    context.onmessage?.({ data: { text: 'int main() { return 0; }', language: 'cpp' } });
    await started;
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(answers.length, 1);
    const { tones, runs } = answers[0] as unknown as { tones: string[]; runs: Uint32Array };
    assert.deepEqual([...runs.slice(0, 2)], [3, tones.indexOf('keyword') + 1], '"int" is a keyword');
  });
});

describe('Markdown files', () => {
  it('shows what a file holds as text, and opens its links from its own folder', () => {
    const { document } = parseHTML('<html><body></body></html>');
    const opened: unknown[][] = [];
    const render = createMarkdownRenderer((source: string) => new Marked({ gfm: true, breaks: false }).lexer(source), document,
      { reference: fileReference, inlineReference: inlineFileReference, open: (...args: unknown[]) => opened.push(args) });
    const page = render.document([
      '---', 'name: x', 'description: <b>y</b>', '---', '',
      '# 安装（Linux）', '',
      'Run <Leader> then <script>evil()</script><!-- keys: a --> ![shot](img/a.png)', '',
      '<!-- a note for editors -->', '',
      '[next](../docs/next.md#第二节) [line](src/a.ts#L9) [here](#安装linux) [site](https://example.com/a#b)',
    ].join('\n'), { node: 'alpha', folder: '/work/notes' });
    assert.equal(page.querySelector('.front-matter code')?.textContent, 'name: x\ndescription: <b>y</b>');
    assert.ok(page.querySelector('hr, h2, b, script, img') === null);
    assert.ok(page.textContent.includes('Run <Leader> then <script>evil()</script>'));
    assert.equal(/keys: a|a note for editors/.test(page.textContent), false);
    let reached = '';
    page.querySelector('h1').scrollIntoView = () => { reached = page.querySelector('h1').getAttribute('data-anchor'); };
    for (const button of page.querySelectorAll('button')) button.click();
    assert.deepEqual(opened, [
      ['alpha', '/work/notes/img/a.png', null],
      ['alpha', '/work/notes/../docs/next.md', null, '第二节'],
      ['alpha', '/work/notes/src/a.ts', 9],
    ]);
    assert.equal(reached, '安装linux');
    assert.equal(page.querySelector('a')?.getAttribute('href'), 'https://example.com/a#b');
  });
});

describe('file references in Markdown', () => {
  function fixture() {
    const { document } = parseHTML('<html><body></body></html>');
    const opened: unknown[][] = [];
    const parser = new Marked();
    const render = createMarkdownRenderer((source: string) => parser.lexer(source), document, { reference: fileReference, inlineReference: inlineFileReference, open: (...args: unknown[]) => opened.push(args) });
    const root = document.createElement('div');
    return { root, render, opened };
  }
  it('turns local references into explicit actions only in a known Node context', () => {
    const { root, render, opened } = fixture();
    root.append(render('[file](src/a.ts#L7) and `b.ts:9`', { node: 'alpha', cwd: '/work' }));
    const buttons = root.querySelectorAll('button'); assert.equal(buttons.length, 2);
    assert.equal(opened.length, 0);
    for (const button of buttons) button.click();
    assert.deepEqual(opened, [['alpha', '/work/src/a.ts', 7], ['alpha', '/work/b.ts', 9]]);
    root.replaceChildren(render('[file](/etc/passwd) and `src/a.ts`'));
    assert.ok(root.querySelector('button') === null);
    root.replaceChildren(render('[file](src/a.ts) and `src/a.ts`', { node: 'alpha' }));
    assert.ok(root.querySelector('button') === null);
  });
  it('leaves the PR branch, remote branches, versions and package names as code', () => {
    const { root, render, opened } = fixture();
    root.append(render([
      '已创建 PR #121，分支为 `fix/session-name-width`。',
      '已同步最新 `origin/main` 并解决冲突，GitHub 确认当前无合并冲突。',
      '本地 `pnpm check` 通过：2024 项通过、1 项跳过；GitHub CI 正在运行。',
      '`feature/new-ui`、`release/v1.2.3`、`@scope/pkg`。',
    ].join('\n'), { node: 'alpha', cwd: '/work' }));
    assert.deepEqual([...root.querySelectorAll('code')].map((node) => node.textContent), [
      'fix/session-name-width', 'origin/main', 'pnpm check', 'feature/new-ui', 'release/v1.2.3', '@scope/pkg',
    ]);
    assert.ok(root.querySelector('button, a') === null);
    assert.equal(opened.length, 0);
  });
  it('preserves inline file previews, explicit directories and extensionless files', () => {
    const { root, render, opened } = fixture();
    root.append(render('`src/a.ts:42` `README.md` `Dockerfile` `./scripts/run` `./src/`', { node: 'alpha', cwd: '/work' }));
    const buttons = root.querySelectorAll('button');
    assert.equal(buttons.length, 5); assert.equal(opened.length, 0);
    for (const button of buttons) button.click();
    assert.deepEqual(opened, [
      ['alpha', '/work/src/a.ts', 42], ['alpha', '/work/README.md', null],
      ['alpha', '/work/Dockerfile', null], ['alpha', '/work/./scripts/run', null], ['alpha', '/work/./src/', null],
    ]);
  });
  it('uses external link destinations without turning their formatted labels into file actions', () => {
    const { root, render, opened } = fixture();
    const url = 'https://github.com/example/repo/tree/fix/session-name-width';
    root.append(render([
      '[`fix/session-name-width`](' + url + ')',
      '[**`src/a.ts`**](' + url + ')',
      '[![source](src/a.ts)](' + url + ')',
    ].join(' '), { node: 'alpha', cwd: '/work' }));
    assert.deepEqual([...root.querySelectorAll('a')].map((node) => node.getAttribute('href')), [url, url, url]);
    assert.equal(root.querySelector('a strong code')?.textContent, 'src/a.ts');
    assert.ok(root.querySelector('button, a a, img') === null);
    assert.equal(opened.length, 0);
  });
  it('uses only a local link destination while retaining file actions outside its label', () => {
    const { root, render, opened } = fixture();
    root.append(render('[**`label.ts`**](tools/run#L9) and **`other.ts:3`**', { node: 'alpha', cwd: '/work' }));
    assert.equal(root.querySelector('button strong code')?.textContent, 'label.ts');
    assert.ok(root.querySelector('button button') === null);
    const buttons = root.querySelectorAll('button'); assert.equal(buttons.length, 2);
    assert.equal(opened.length, 0);
    for (const button of buttons) button.click();
    assert.deepEqual(opened, [['alpha', '/work/tools/run', 9], ['alpha', '/work/other.ts', 3]]);
  });
});
