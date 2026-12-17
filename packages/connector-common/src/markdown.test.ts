import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { joinFlanked, parseInline, parseMarkdown, type MdBlock } from './markdown.js';

describe('parseMarkdown', () => {
  it('reads the blocks an agent answer is made of', () => {
    const blocks = parseMarkdown(['## Summary', '', 'Two files.', 'Both small.', '', '---', '', '> careful', '> now'].join('\n'));
    assert.deepEqual(blocks, [
      { kind: 'heading', level: 2, text: 'Summary' },
      { kind: 'paragraph', lines: ['Two files.', 'Both small.'] },
      { kind: 'rule' },
      { kind: 'quote', lines: ['careful', 'now'] },
    ]);
  });

  it('reads nesting from indentation, whatever width the agent used', () => {
    for (const step of [2, 3, 4]) {
      const pad = ' '.repeat(step);
      const [list] = parseMarkdown(['- top', `${pad}- under`, `${pad}${pad}- deeper`, '- back'].join('\n'));
      assert.ok(list?.kind === 'list');
      assert.deepEqual(
        list.items.map((item) => [item.depth, item.text]),
        [
          [0, 'top'],
          [1, 'under'],
          [2, 'deeper'],
          [0, 'back'],
        ],
        `indented by ${step}`,
      );
    }
  });

  it('keeps an ordered list’s numbers, its task boxes, and a loose list as one', () => {
    const blocks = parseMarkdown(['3. third', '', '4. fourth', '   more of it', '- [x] done', '- [ ] not yet'].join('\n'));
    assert.equal(blocks.length, 1);
    const [list] = blocks;
    assert.ok(list?.kind === 'list');
    assert.deepEqual(
      list.items.map((item) => [item.ordered, item.number, item.checked, item.text]),
      [
        [true, 3, null, 'third'],
        [true, 4, null, 'fourth\nmore of it'],
        [false, 0, true, 'done'],
        [false, 0, false, 'not yet'],
      ],
    );
  });

  it('closes a fence the text never closed, so a teaser cut mid-code is still code', () => {
    assert.deepEqual(parseMarkdown('Run:\n```bash\npnpm test\nnode x'), [
      { kind: 'paragraph', lines: ['Run:'] },
      { kind: 'code', text: 'pnpm test\nnode x', language: 'bash' },
    ]);
  });

  it('takes a fence inside a list item out of the list, dedented', () => {
    const blocks = parseMarkdown(['1. Build:', '   ```sh', '   pnpm build', '   ```', '2. Test'].join('\n'));
    assert.deepEqual(
      blocks.map((block) => block.kind),
      ['list', 'code', 'list'],
    );
    assert.deepEqual(blocks[1], { kind: 'code', text: 'pnpm build', language: 'sh' });
  });

  it('keeps the inside of a fence verbatim, Markdown and all', () => {
    const [code] = parseMarkdown('````md\n```js\n# not a heading\n```\n````');
    assert.deepEqual(code, { kind: 'code', text: '```js\n# not a heading\n```', language: 'md' });
  });

  it('reads a table, with pipes escaped or inside code kept in their cell', () => {
    const [table] = parseMarkdown(['| file | change |', '|:---|---:|', '| a.ts | `x | y` |', '| b.ts | a \\| b |', '| c.ts |'].join('\n'));
    assert.deepEqual(table, {
      kind: 'table',
      header: ['file', 'change'],
      rows: [
        ['a.ts', '`x | y`'],
        ['b.ts', 'a | b'],
        ['c.ts', ''],
      ],
    });
  });

  it('does not take every line with a pipe for a table', () => {
    assert.deepEqual(parseMarkdown('a | b\nplain text'), [{ kind: 'paragraph', lines: ['a | b', 'plain text'] }]);
  });

  it('tells a rule, a setext heading and a list apart', () => {
    const kinds = (source: string): string[] => parseMarkdown(source).map((block: MdBlock) => (block.kind === 'heading' ? `h${block.level}` : block.kind));
    assert.deepEqual(kinds('Title\n===\n\nSub\n---'), ['h1', 'h2']);
    assert.deepEqual(kinds('text\n\n---\n\n* * *'), ['paragraph', 'rule', 'rule']);
    assert.deepEqual(kinds('**bold** start\n#hashtag'), ['paragraph']);
    assert.deepEqual(kinds('#\n\n## '), [], 'an empty heading is nothing to show');
  });
});

describe('parseInline', () => {
  it('reads emphasis, strikethrough and code', () => {
    assert.deepEqual(parseInline('a **b** *c* ~~d~~ `e`'), [
      { kind: 'text', text: 'a ' },
      { kind: 'strong', children: [{ kind: 'text', text: 'b' }] },
      { kind: 'text', text: ' ' },
      { kind: 'em', children: [{ kind: 'text', text: 'c' }] },
      { kind: 'text', text: ' ' },
      { kind: 'strike', children: [{ kind: 'text', text: 'd' }] },
      { kind: 'text', text: ' ' },
      { kind: 'code', text: 'e' },
    ]);
  });

  it('bolds Chinese that ends in punctuation, which strict CommonMark leaves as asterisks', () => {
    assert.deepEqual(parseInline('**注意：**请重启'), [
      { kind: 'strong', children: [{ kind: 'text', text: '注意：' }] },
      { kind: 'text', text: '请重启' },
    ]);
  });

  it('leaves arithmetic, snake_case and lone delimiters alone', () => {
    for (const value of ['2 * 3 * 4', 'snake_case_name', 'a ~ b', '**open only', 'x_1 and y_2']) {
      assert.deepEqual(parseInline(value), [{ kind: 'text', text: value }], value);
    }
  });

  it('nests emphasis, and reads *** as both', () => {
    assert.deepEqual(parseInline('*a **b** c*'), [
      {
        kind: 'em',
        children: [
          { kind: 'text', text: 'a ' },
          { kind: 'strong', children: [{ kind: 'text', text: 'b' }] },
          { kind: 'text', text: ' c' },
        ],
      },
    ]);
    assert.deepEqual(parseInline('***x***'), [{ kind: 'strong', children: [{ kind: 'em', children: [{ kind: 'text', text: 'x' }] }] }]);
  });

  it('keeps a code span literal, delimiters included', () => {
    assert.deepEqual(parseInline('`**not bold**` and `` a`b ``'), [
      { kind: 'code', text: '**not bold**' },
      { kind: 'text', text: ' and ' },
      { kind: 'code', text: 'a`b' },
    ]);
  });

  it('reads links, images and autolinks', () => {
    assert.deepEqual(parseInline('[docs](https://x.dev/a_(b) "t") ![](https://x.dev/i.png) <https://y.dev>'), [
      { kind: 'link', href: 'https://x.dev/a_(b)', children: [{ kind: 'text', text: 'docs' }] },
      { kind: 'text', text: ' ' },
      { kind: 'link', href: 'https://x.dev/i.png', children: [{ kind: 'text', text: 'https://x.dev/i.png' }] },
      { kind: 'text', text: ' ' },
      { kind: 'link', href: 'https://y.dev', children: [{ kind: 'text', text: 'https://y.dev' }] },
    ]);
  });

  it('honours backslash escapes', () => {
    assert.deepEqual(parseInline('\\*not em\\* \\[x](y)'), [{ kind: 'text', text: '*not em* [x](y)' }]);
  });
});

describe('joinFlanked', () => {
  const strong = (inner: string) => ({ open: '**', inner, close: '**' });

  it('spaces a delimiter off a letter only where punctuation inside would stop it closing', () => {
    assert.equal(joinFlanked([strong('注意：'), '请重启']), '**注意：** 请重启');
    assert.equal(joinFlanked(['改了', strong('`a.ts`'), '文件']), '改了 **`a.ts`** 文件');
    assert.equal(joinFlanked(['中文', strong('粗体'), '中文']), '中文**粗体**中文');
    assert.equal(joinFlanked([strong('注意：'), ' 请重启']), '**注意：** 请重启');
    assert.equal(joinFlanked([strong('a.'), '。']), '**a.**。');
  });
});
