import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { runInNewContext } from 'node:vm';
import { english } from '@boss/i18n';
import { NODE_STATUS_CATEGORY, notificationCategory } from '@boss/protocol';
import { parseHTML } from 'linkedom';
import { Marked } from 'marked';
import markedCjkFriendly from 'marked-cjk-friendly';
import ts from 'typescript';

const { bareAddresses, createMarkdownRenderer } = await import(new URL('../web/markdown.js', import.meta.url).href);
const { createIcons } = await import(new URL('../web/icons.js', import.meta.url).href);
const { drawRows } = await import(new URL('../web/threads.js', import.meta.url).href);
const logic: any = await import(new URL('../web/logic.js', import.meta.url).href);
logic.setTranslator(english);
const parser = new Marked({ gfm: true, breaks: true }, markedCjkFriendly(), bareAddresses);
const lexer = (source: string) => parser.lexer(source);

function render(source: string) {
  const { document } = parseHTML('<!doctype html><html><body></body></html>');
  const root = document.createElement('div');
  root.append(createMarkdownRenderer(lexer, document)(source));
  return root;
}

describe('agent Markdown on the web page', () => {
  it('renders headings, CJK emphasis, code, quotes, links and line breaks as semantic elements', () => {
    const root = render([
      '# 一级标题',
      '',
      '## 二级标题',
      '',
      '**注意：**后面紧跟中文，*强调*、~~删除~~和 `x < y && z`。',
      '下一行。',
      '',
      '> 引用 **重点**',
      '>',
      '> - 引用中的列表',
      '',
      '[文档](https://example.com?a=1&amp;b=2 "链接标题") 与 https://example.org',
      '',
      '[邮件](mailto:operator@example.com)',
      '',
      '---',
    ].join('\n'));
    assert.equal(root.querySelector('h1')?.textContent, '一级标题');
    assert.equal(root.querySelector('h2')?.textContent, '二级标题');
    assert.equal(root.querySelector('p strong')?.textContent, '注意：');
    assert.equal(root.querySelector('em')?.textContent, '强调');
    assert.equal(root.querySelector('del')?.textContent, '删除');
    assert.equal(root.querySelector('code')?.textContent, 'x < y && z');
    assert.ok(root.querySelector('p br'));
    assert.equal(root.querySelector('blockquote strong')?.textContent, '重点');
    assert.equal(root.querySelector('blockquote ul li')?.textContent, '引用中的列表');
    const links = [...root.querySelectorAll('a')];
    assert.deepEqual(links.map((a) => a.getAttribute('href')), ['https://example.com/?a=1&b=2', 'https://example.org/', 'mailto:operator@example.com']);
    assert.equal(links[0]!.getAttribute('title'), '链接标题');
    for (const link of links) {
      assert.equal(link.getAttribute('target'), '_blank');
      assert.equal(link.getAttribute('rel'), 'noopener noreferrer');
    }
    assert.ok(root.querySelector('hr'));
  });

  it('ends a bare address at Chinese punctuation, and still reads the words after it', () => {
    const source = '已合并（https://example.com/a/pull/1），**重点**见 https://example.com/文档/说明。另见 www.example.com：好；<https://example.com/a，b>';
    const root = render(source);
    assert.deepEqual([...root.querySelectorAll('a')].map((a: any) => [a.textContent, a.getAttribute('href')]), [
      ['https://example.com/a/pull/1', 'https://example.com/a/pull/1'],
      ['https://example.com/文档/说明', 'https://example.com/%E6%96%87%E6%A1%A3/%E8%AF%B4%E6%98%8E'],
      ['www.example.com', 'http://www.example.com/'],
      ['https://example.com/a，b', 'https://example.com/a%EF%BC%8Cb'],
    ]);
    assert.equal(root.querySelector('strong')?.textContent, '重点');
    assert.equal(root.textContent, source.replace(/\*\*|[<>]/g, ''));
  });

  it('preserves list nesting, ordered starts and read-only task checkboxes', () => {
    const root = render('3. 父项\n   - **子项**\n     1. 孙项\n4. 第二项\n\n- [x] 完成\n- [ ] 待办');
    assert.equal(root.querySelector('ol')?.getAttribute('start'), '3');
    assert.equal(root.querySelector('ol > li > ul > li > strong')?.textContent, '子项');
    assert.equal(root.querySelector('ol > li > ul > li > ol > li')?.textContent, '孙项');
    assert.equal(root.querySelectorAll('input').length, 2);
    const boxes = [...root.querySelectorAll('input')];
    assert.deepEqual(boxes.map((box) => [box.type, box.checked, box.disabled]), [['checkbox', true, true], ['checkbox', false, true]]);
  });

  it('renders aligned tables with inline formatting in a keyboard-scrollable container', () => {
    const root = render('| 名称 | 状态 | 数量 |\n| :--- | :---: | ---: |\n| **服务** | `a\\|b` | 12 |\n| 节点 | 正常 | 3 |');
    const wrapper = root.querySelector('.markdown-table');
    assert.equal(wrapper?.getAttribute('tabindex'), '0');
    assert.equal(root.querySelectorAll('thead th').length, 3);
    assert.equal(root.querySelectorAll('tbody tr').length, 2);
    assert.equal(root.querySelector('th.align-center')?.getAttribute('scope'), 'col');
    assert.equal(root.querySelector('td strong')?.textContent, '服务');
    assert.equal(root.querySelector('td code')?.textContent, 'a|b');
    assert.equal(root.querySelector('td.align-right')?.textContent, '12');
  });

  it('keeps fenced and indented code literal, including incomplete streaming fences', () => {
    const code = 'if (x < y) {\n  console.log("**raw** &amp;");\n}\n</code><script>alert(1)</script>';
    const root = render('```js\n' + code + '\n```\n\n    echo **literal**');
    assert.deepEqual([...root.querySelectorAll('pre code')].map((node) => node.textContent), [code, 'echo **literal**']);
    assert.ok(root.querySelector('script, strong') === null);
    assert.equal(render('```bash\nprintf "**still code**"').querySelector('pre code')?.textContent, 'printf "**still code**"');
  });

  it('renders raw HTML as text in blocks, prose, table cells and quotes', () => {
    const attacks = [
      '<script>alert(document.cookie)</script>',
      '<img src=x onerror="alert(1)">',
      '<svg><a href="javascript:alert(1)">x</a></svg>',
      '<iframe srcdoc="<script>alert(1)</script>"></iframe>',
      '<style>body{display:none}</style>',
      '<form action="/api/v1/sessions"><button>submit</button></form>',
      '<!-- hidden -->',
      'prefix <b onclick="alert(1)">bold</b> suffix',
      '> <img src=x onerror="alert(1)">',
      '| A |\n| --- |\n| <img src=x onerror="alert(1)"> |',
    ];
    for (const source of attacks) {
      const root = render(source);
      assert.ok(root.querySelector('script, img, svg, iframe, style, form, button, b') === null, source);
      assert.ok(root.textContent.includes('<'), source);
      for (const node of root.querySelectorAll('*')) {
        assert.equal([...node.attributes].some((attribute) => /^on/i.test(attribute.name)), false);
      }
    }
  });

  it('rejects executable, local and relative destinations and keeps image references as links', () => {
    for (const destination of [
      'javascript:alert(1)', 'JaVaScRiPt:alert(1)', 'javascript&#58;alert(1)',
      'java&#x73;cript&#58;alert(1)', 'java&#9;script&#58;alert(1)',
      'data:text/html,attack', 'vbscript:msgbox(1)', 'file:///etc/passwd',
      '//example.com/image', '/api/v1/account', '../account', '#nodes',
    ]) {
      const root = render(`[**标签**](${destination})`);
      assert.ok(root.querySelector('a') === null, destination);
      assert.equal(root.textContent, '标签', destination);
    }
    const root = render('![图片 **说明**](https://example.com/remote.png) ![bad](javascript:alert(1))');
    assert.ok(root.querySelector('img') === null);
    assert.equal(root.querySelectorAll('a').length, 1);
    assert.equal(root.querySelector('a')?.getAttribute('href'), 'https://example.com/remote.png');
    assert.equal(root.querySelector('a strong')?.textContent, '说明');
  });

  it('decodes character references once in prose, while keeping code and escaped punctuation literal', () => {
    const root = render('&lt;script&gt; &amp; &#x4e2d; &#25991; &amp;lt; \\*literal\\* \\&lt;\n\n`&lt; &amp; &#x4e2d;`');
    assert.equal(root.querySelector('p')?.textContent, '<script> & 中 文 &lt; *literal* &lt;');
    assert.ok(root.querySelector('script, em') === null);
    assert.equal(root.querySelector('code')?.textContent, '&lt; &amp; &#x4e2d;');
  });

  it('can render successive streaming snapshots and falls back to literal text on a parser failure', () => {
    const { document } = parseHTML('<!doctype html><html><body></body></html>');
    const markdown = createMarkdownRenderer(lexer, document);
    const root = document.createElement('div');
    for (const source of ['## 标题\n\n```js\nconst x = "<', '## 标题\n\n```js\nconst x = "<x>";\n```\n\n**完成**']) {
      root.replaceChildren(markdown(source));
      assert.equal(root.querySelectorAll('h2').length, 1);
      assert.equal(root.querySelectorAll('pre').length, 1);
      assert.ok(root.querySelector('x') === null);
    }
    assert.equal(root.querySelector('strong')?.textContent, '完成');
    const broken = createMarkdownRenderer(() => { throw new RangeError('parser limit'); }, document);
    root.replaceChildren(broken('<img src=x onerror=alert(1)> **text**'));
    assert.ok(root.querySelector('img, strong') === null);
    assert.equal(root.textContent, '<img src=x onerror=alert(1)> **text**');
  });
});

/** Exercise the actual page renderers with a DOM, without sign-in or a real agent. */
function page() {
  const { document } = parseHTML('<!doctype html><html lang="en"><body><main id="main-content"><section id="task"><div id="task-thread"><ol id="task-lines"></ol><p id="task-empty"></p></div><button id="task-jump" hidden></button><form id="task-composer"></form></section></main><ol id="feed"></ol><p id="feed-empty"></p></body></html>');
  const source = readFileSync(new URL('../web/app.js', import.meta.url), 'utf8');
  const parsed = ts.createSourceFile('app.js', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  const names = new Set(['el', 'clear', 'agentBody', 'speaker', 'copyButton', 'messageFacts', 'messageRow', 'renderTask', 'renderActivity', 'renderFeed', 'tail', 'addToFeed', 'withCategory', 'visibleActivity', 'sayEmpty']);
  const functions = parsed.statements.filter((statement) => ts.isFunctionDeclaration(statement) && names.has(statement.name!.text));
  assert.equal(functions.length, names.size);
  const state: any = {
    task: { session_id: 's_1', entries: [], draft: '', pending: null, session: {} },
    feed: logic.emptyFeed(),
    activity: new Map(),
    project: null, repository: null,
  };
  const app = runInNewContext(`${functions.map((statement) => statement.getText(parsed)).join('\n')}\n({ renderTask, renderFeed, addToFeed });`, {
    ...logic,
    document,
    state,
    domKey: (item: any) => `${item.node}/${item.session_id}`,
    drawRows,
    markdown: createMarkdownRenderer(lexer, document),
    icon: createIcons(document),
    taskThread: { follow() {}, keep: (redraw: () => unknown) => redraw() },
    announce: () => {},
    $: (id: string) => document.getElementById(id),
    taskSession: () => ({ agent: 'claude' }),
    renderTaskHead: () => {},
    renderTaskPlanning: () => {},
    renderArchiveOutcome: () => {},
    timeOf: () => '12:00',
    visible: () => true,
    knownSession: () => null,
    scheduleFeed: () => {},
    notePanelFeed: () => {},
    notificationCategory, NODE_STATUS_CATEGORY,
    notifications: { hiddenInActivity: () => new Set() },
    openCategory: () => {},
    innerHeight: 1000,
  });
  return { document, state, app };
}

describe('Markdown integration in the task and Activity', () => {
  it('formats recorded and live agent replies while retaining literal prompts', () => {
    const { document, state, app } = page();
    state.task.entries = [
      { kind: 'prompt', at: 1, text: '**literal prompt** <img src=x>' },
      { kind: 'output', at: 2, text: '## 回答\n\n- **内容**\n  - 子项' },
    ];
    state.task.pending = { at: 3, text: '_pending_' };
    state.task.draft = '```bash\necho "**literal code**"';
    app.renderTask();
    assert.equal(document.querySelector('.you:not(.pending) .text')?.textContent, '**literal prompt** <img src=x>');
    assert.ok(document.querySelector('.you strong, .you img, .you em') === null);
    assert.equal(document.querySelector('.pending .text')?.textContent, '_pending_');
    assert.equal(document.querySelector('.agent h2')?.textContent, '回答');
    assert.equal(document.querySelector('.agent ul li strong')?.textContent, '内容');
    assert.equal(document.querySelector('.draft pre code')?.textContent, 'echo "**literal code**"');
    state.task.draft = '';
    app.renderTask();
    assert.ok(document.querySelector('.draft') === null);
    assert.equal(document.querySelectorAll('.agent h2').length, 1);
  });

  it('formats words being written, a line on the way and each recorded answer event, retaining literal metadata', () => {
    const { document, app } = page();
    const frame = (event: any) => ({ t: 'event', node: 'alpha', received_at: 1, event: { session_id: 's_1', turn_id: 't_1', ...event } });
    app.addToFeed(frame({ type: 'turn.delta', text: '## 实时\n\n- 内容' }));
    app.renderFeed();
    assert.equal(document.querySelector('#feed .draft h2')?.textContent, '实时');
    const completed = [
      { type: 'turn.output', text: '## 最终输出' },
      { type: 'turn.completed', result: '**完成回答**', duration_ms: 1 },
      { type: 'session.settled', outcome: 'completed', summary: '> 终端总结' },
      { type: 'plan.ready', plan: { plan_id: 'plan-1', preview: '# 开头' }, plan_text: '1. 第一步' },
      { type: 'turn.output', text: '先看 *配置*。' },
    ];
    for (const event of completed) app.addToFeed(frame(event));
    app.addToFeed(frame({ type: 'session.created', cwd: '/work/**literal-directory**', origin: 'terminal' }));
    app.renderFeed();
    assert.ok(document.querySelector('#feed .draft') === null);
    assert.equal(document.querySelector('#feed h2')?.textContent, '最终输出');
    assert.equal(document.querySelector('#feed strong')?.textContent, '完成回答');
    assert.equal(document.querySelector('#feed blockquote')?.textContent, '终端总结');
    assert.equal(document.querySelector('#feed ol li')?.textContent, '第一步');
    assert.equal(document.querySelector('#feed em')?.textContent, '配置');
    const metadata = document.querySelector('#feed > li:first-child .body');
    assert.ok(metadata?.textContent.includes('/work/**literal-directory**'));
    assert.ok(metadata?.querySelector('strong') === null);
  });
});
