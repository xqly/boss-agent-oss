import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { code, escapeHtml, markdown, renderBlocks, renderMarkdown, renderedLength, splitPlain, text, truncateHtml } from './render.js';
import { summariseTool } from './summarise.js';
import { parseCallbackData, buildCallbackData } from './connector.js';

describe('escaping', () => {
  it('escapes only what HTML parse mode cares about', () => {
    assert.equal(escapeHtml('a < b & c > d'), 'a &lt; b &amp; c &gt; d');
    // Apostrophes and quotes are the reason HTML beats MarkdownV2 here: they need
    // no escaping at all, and agent output is full of them.
    assert.equal(escapeHtml(`it's "fine" *ok* _yes_`), `it's "fine" *ok* _yes_`);
  });

  it('measures rendered length, not markup length', () => {
    // The 4096 limit counts what the reader sees, so a naive byte count would
    // reject messages that actually fit.
    assert.equal(renderedLength('<b>hi</b>'), 2);
    assert.equal(renderedLength('<pre>a &lt; b</pre>'), 5);
  });
});

describe('renderBlocks', () => {

  // Regression: this asserted `...ls -la</pre>`, leaving `<code>` unclosed, so it
  // pinned the bug instead of the behaviour. Telegram rejects that with a 400 and
  // drops the message, which for an Approval card means the Operator is never
  // asked and the hook parks until it is abandoned. Balance every tag, not just
  // `<pre>`, and cover the language path — the case the bug lived in.
  it('closes every tag it opens, with and without a language', () => {
    for (const blocks of [[code('ls -la', 'bash')], [code('ls -la')]]) {
      for (const chunk of renderBlocks(blocks)) {
        for (const tag of ['pre', 'code'] as const) {
          const opens = chunk.split(new RegExp(`<${tag}(?:\\s[^>]*)?>`)).length - 1;
          const closes = chunk.split(`</${tag}>`).length - 1;
          assert.equal(opens, closes, `unbalanced <${tag}> in ${chunk}`);
        }
      }
    }
  });

  it('never leaves a <pre> unclosed when a code block is too long', () => {
    // Splitting inside a <pre> would be an entity parse error, not a long message.
    const long = Array.from({ length: 400 }, (_, index) => `line ${index} ${'x'.repeat(30)}`).join('\n');
    const chunks = renderBlocks([code(long)], 500);
    assert.ok(chunks.length > 1);
    for (const chunk of chunks) {
      const opens = chunk.split('<pre>').length - 1;
      const closes = chunk.split('</pre>').length - 1;
      assert.equal(opens, closes, 'every chunk must contain balanced <pre> tags');
      assert.ok(renderedLength(chunk) <= 500, `chunk of ${renderedLength(chunk)} rendered chars exceeds the limit`);
    }
    // The same, with a language: every chunk carries its own `<pre><code …>` and so
    // must close both. This is the combination that reached Telegram as a 400.
    for (const chunk of renderBlocks([code(long, 'bash')], 500)) {
      assert.equal(chunk.split('<code').length - 1, chunk.split('</code>').length - 1, `unbalanced <code> in ${chunk}`);
      assert.equal(chunk.split('<pre>').length - 1, chunk.split('</pre>').length - 1, `unbalanced <pre> in ${chunk}`);
    }
    // Nothing is lost in the split: each chunk boundary is a message boundary, so
    // the newline that fell on it is the join.
    const recovered = chunks.join('\n').replace(/<\/?pre>/g, '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
    assert.equal(recovered.split('\n').length, long.split('\n').length);
  });

  it('splits text on line boundaries, and only hard-cuts an unbroken line', () => {
    assert.deepEqual(splitPlain('aaa\nbbb\nccc', 7), ['aaa\nbbb', 'ccc']);
    assert.deepEqual(splitPlain('abcdefghij', 4), ['abcd', 'efgh', 'ij']);
  });

  it('respects the limit across a mixture of blocks', () => {
    const chunks = renderBlocks([text('x'.repeat(60)), code('y'.repeat(60)), text('z'.repeat(60))], 100);
    for (const chunk of chunks) assert.ok(renderedLength(chunk) <= 100);
    assert.ok(chunks.length >= 2);
  });

  it('formats only explicit prose and closes every truncated entity, link and code block', () => {
    const literal = '**literal** <img src=x> & $HOME';
    const html = renderBlocks([markdown('## 计划\n\n**注意：**请确认'), code(literal), text(literal)]).join('\n');
    assert.match(html, /<b>计划<\/b>/);
    assert.match(html, /<b>注意：<\/b>/);
    assert.match(html, /<pre>\*\*literal\*\* &lt;img src=x&gt; &amp; \$HOME<\/pre>/);
    for (let limit = 1; limit < renderedLength(html); limit++) {
      const clipped = truncateHtml(html, limit);
      assertTelegramHtml(clipped);
      assert.ok(renderedLength(clipped) <= limit);
    }
    const linked = '<b><a href="https://example.com">中&amp;😀文</a></b>';
    for (let limit = 1; limit < renderedLength(linked); limit++) assertTelegramHtml(truncateHtml(linked, limit));
  });
});

/**
 * Fails unless `html` is something Telegram's HTML parse mode will take: only its
 * tags, every one closed in order, no stray `<`, `>` or `&`, and the nesting rules —
 * nothing inside `pre`/`code` but `pre`'s own `code`, no `code` or link inside
 * another entity, no quote inside a quote. A message that breaks any of these is
 * a 400, and the Operator gets nothing.
 */
function assertTelegramHtml(html: string): void {
  const stack: string[] = [];
  for (const token of html.split(/(<[^>]*>)/)) {
    const tag = /^<(\/?)([a-z]+)(?:\s[^>]*)?>$/.exec(token);
    if (!tag) {
      assert.doesNotMatch(token, /[<>]|&(?!(?:amp|lt|gt|quot);)/, `stray markup in ${JSON.stringify(token)}`);
      continue;
    }
    const [, closing, name] = tag as unknown as [string, string, string];
    assert.ok(['b', 'i', 's', 'a', 'code', 'pre', 'blockquote'].includes(name), `<${name}> is not a Telegram tag`);
    if (closing) {
      assert.equal(stack.pop(), name, `</${name}> closes something else in ${html}`);
      continue;
    }
    const inside = new Set(stack);
    if (name === 'code') assert.ok(stack.length === 0 || (stack.length === 1 && stack[0] === 'pre'), `<code> inside ${stack.join('>')}`);
    if (name === 'pre') assert.equal(stack.length, 0, '<pre> inside another entity');
    if (name === 'a') assert.ok(!inside.has('a') && !inside.has('blockquote') && !inside.has('code'), `<a> inside ${stack.join('>')}`);
    if (name === 'blockquote') assert.equal(stack.length, 0, '<blockquote> inside another entity');
    if (inside.has('code') || inside.has('pre')) assert.equal(name, 'code', `<${name}> inside code`);
    stack.push(name);
  }
  assert.deepEqual(stack, [], `unclosed tags in ${html}`);
}

describe('renderMarkdown', () => {
  it('draws an agent answer in the HTML Telegram has', () => {
    const [html] = renderMarkdown(
      [
        '## Summary',
        '',
        'Changed **two** files, *carefully*, in `src/`.',
        '',
        '- [x] the parser',
        '  - nested <here>',
        '2. second',
        '',
        '| file | change |',
        '|---|---|',
        '| a.ts | new |',
        '',
        '> **Note**: restart',
        '',
        '```ts',
        'const a = b < c;',
        '```',
      ].join('\n'),
    );
    assert.ok(html);
    assertTelegramHtml(html);
    assert.match(html, /^<b>Summary<\/b>\n\n/);
    assert.match(html, /Changed <b>two<\/b> files, <i>carefully<\/i>, in <code>src\/<\/code>\./);
    assert.match(html, /• ☑ the parser\n {3}◦ nested &lt;here&gt;/);
    assert.match(html, /2\. second/);
    assert.match(html, /• <b>a\.ts<\/b> — new/);
    assert.match(html, /<blockquote><b>Note<\/b>: restart<\/blockquote>/);
    assert.match(html, /<pre><code class="language-ts">const a = b &lt; c;<\/code><\/pre>/);
  });

  it('keeps code and links where Telegram allows them, and drops only the tag elsewhere', () => {
    const [html] = renderMarkdown(
      ['**see `a.ts`** and [`b.ts`](https://x.dev/b)', '> quoted [link](https://x.dev) and `code`', '[a file](src/a.ts:12) and [x](javascript:alert(1))'].join('\n\n'),
    );
    assert.ok(html);
    assertTelegramHtml(html);
    assert.match(html, /<b>see a\.ts<\/b> and <a href="https:\/\/x\.dev\/b">b\.ts<\/a>/);
    assert.match(html, /<blockquote>quoted link and code<\/blockquote>/);
    assert.match(html, /\na file and x$/, 'a path or a script is shown as its label, not linked');
  });

  it('escapes what an agent writes, link addresses included', () => {
    const [html] = renderMarkdown('<b>not bold</b> & [x](https://x.dev/?a=1&b=2) [y](https://x.dev/"><b>)');
    assert.ok(html);
    assertTelegramHtml(html);
    assert.equal(html, '&lt;b&gt;not bold&lt;/b&gt; &amp; <a href="https://x.dev/?a=1&amp;b=2">x</a> y');
  });

  it('splits a long answer between blocks and lines, each page whole and within the limit', () => {
    const source = [
      '# Report',
      Array.from({ length: 40 }, (_, at) => `- item **${at}** ${'x'.repeat(40)}`).join('\n'),
      Array.from({ length: 30 }, (_, at) => `> quoted ${at} ${'y'.repeat(40)}`).join('\n'),
      `\`\`\`\n${Array.from({ length: 60 }, (_, at) => `line ${at} ${'z'.repeat(30)}`).join('\n')}\n\`\`\``,
      'w'.repeat(1_500),
    ].join('\n\n');
    const pages = renderMarkdown(source, 500);
    assert.ok(pages.length > 5);
    for (const page of pages) {
      assertTelegramHtml(page);
      assert.ok(renderedLength(page) <= 500, `a page of ${renderedLength(page)} shown characters`);
    }
    // A quote cut in two is two whole quotes, never one left open.
    assert.ok(pages.filter((page) => page.includes('<blockquote>')).length > 1);
  });

  it('never produces HTML Telegram would refuse, whatever it is given', () => {
    // Seeded, so a failure is the same failure on every run.
    let seed = 7;
    const random = (): number => (seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648) / 2_147_483_648;
    const pieces = ['*', '**', '_', '__', '`', '```', '~~', '[', ']', '(', ')', '](', 'https://x.dev', '<', '>', '> ', '- ', '1. ', '  ', '|', '|---|', '\n', '\n\n', '# ', '\\', '&', 'a', '中', '：', ' '];
    for (let round = 0; round < 2_000; round++) {
      const source = Array.from({ length: 1 + Math.floor(random() * 40) }, () => pieces[Math.floor(random() * pieces.length)]!).join('');
      for (const page of renderMarkdown(source, 120)) {
        assertTelegramHtml(page);
        assert.ok(renderedLength(page) <= 120, `${JSON.stringify(source)} made a page too long`);
      }
    }
  });
});

describe('summariseTool', () => {
  it('shows a Bash command as the command line', () => {
    const card = summariseTool('Bash', { command: 'rm -rf build', description: 'Clean the build' });
    assert.equal(card.headline, 'Bash');
    const rendered = renderBlocks(card.blocks)[0]!;
    assert.match(rendered, /rm -rf build/);
    assert.match(rendered, /Clean the build/);
    // The exact payload is one button away, never paraphrased.
    assert.deepEqual(JSON.parse(card.full), { command: 'rm -rf build', description: 'Clean the build' });
  });

  it('shows an Edit as a path plus a line delta', () => {
    const card = summariseTool('Edit', {
      file_path: '/srv/app/src/index.ts',
      old_string: 'a\nb',
      new_string: 'a\nb\nc\nd',
    });
    assert.equal(card.headline, 'Edit');
    const rendered = renderBlocks(card.blocks)[0]!;
    assert.match(rendered, /\/srv\/app\/src\/index\.ts/);
    assert.match(rendered, /\+2 lines/);
    assert.equal(card.filename, 'index.ts.diff');
  });

  it('renders an MCP tool as server::tool', () => {
    const card = summariseTool('mcp__github__create_issue', { title: 'Bug', body: 'x'.repeat(500) });
    assert.equal(card.headline, 'github::create_issue');
    const rendered = renderBlocks(card.blocks)[0]!;
    assert.match(rendered, /title: Bug/);
    assert.ok(renderedLength(rendered) < 400, 'a long argument must be clamped, not pasted');
  });

  it('truncates a huge payload instead of pasting it into the card', () => {
    const card = summariseTool('Write', { file_path: '/tmp/big', content: 'line\n'.repeat(5_000) });
    const rendered = renderBlocks(card.blocks)[0]!;
    assert.match(rendered, /more line\(s\) — tap Expand/);
    assert.ok(renderedLength(rendered) < 2_000);
  });

  it('falls back to a field list for an unknown tool', () => {
    const card = summariseTool('SomeFutureTool', { a: 1, b: 'two', c: [1, 2, 3] });
    assert.equal(card.headline, 'SomeFutureTool');
    assert.match(renderBlocks(card.blocks)[0]!, /a: 1/);
  });

  it('survives a tool with no arguments at all', () => {
    const card = summariseTool('Whatever', {});
    assert.match(renderBlocks(card.blocks)[0]!, /no arguments/);
  });
});

describe('callback data', () => {
  it('round-trips a decision well inside the 64-byte cap', () => {
    for (const decision of ['allow_once', 'allow_session', 'deny'] as const) {
      const data = buildCallbackData('a1b2c3d4', decision);
      assert.ok(Buffer.byteLength(data) <= 64);
      assert.deepEqual(parseCallbackData(data), { kind: 'decision', approvalId: 'a1b2c3d4', decision });
    }
  });

  it('parses an expand press and rejects anything else', () => {
    assert.deepEqual(parseCallbackData('x:a1b2c3d4'), { kind: 'expand', approvalId: 'a1b2c3d4' });
    assert.equal(parseCallbackData('a:a1b2c3d4:z'), null);
    assert.equal(parseCallbackData('INVALID'), null);
    assert.equal(parseCallbackData(''), null);
  });
});
