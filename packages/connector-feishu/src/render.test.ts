import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { CARD_TEXT_LIMIT, larkMdForProse, markdownToCard } from './render.js';

describe('markdownToCard', () => {
  it('keeps what a JSON 2.0 markdown element draws, sized for a card', () => {
    const [content] = markdownToCard(
      [
        '# Title',
        '## Summary',
        '',
        'Changed **two** files',
        'in `src/`.',
        '',
        '| file | change |',
        '|---|---|',
        '| a.ts | **new** |',
        '',
        '> careful',
        '> now',
        '',
        '```ts',
        'const a = b < c;',
        '```',
        '',
        '---',
      ].join('\n'),
    );
    assert.equal(
      content,
      [
        '### Title',
        '',
        '#### Summary',
        '',
        'Changed **two** files<br>in `src/`.',
        '',
        '| file | change |\n| --- | --- |\n| a.ts | **new** |',
        '',
        '> careful<br>now',
        '',
        '```ts\nconst a = b < c;\n```',
        '',
        '<hr>',
      ].join('\n'),
    );
  });

  it('re-indents nesting to the four spaces Feishu wants, whatever the agent used', () => {
    assert.deepEqual(markdownToCard('- top\n  - under\n    - deeper\n1. one\n   [ ] two'), [
      '- top\n    - under\n        - deeper\n1. one<br>&#91; &#93; two',
    ]);
    assert.deepEqual(markdownToCard('- [x] done\n- [ ] not yet'), ['- ☑ done\n- ☐ not yet']);
  });

  it('escapes the agent’s text with the entities Feishu documents, and leaves code alone', () => {
    assert.deepEqual(markdownToCard('snake_case, 2 * 3, ~/x, [a], \\ and `a_b*c<d>`'), [
      'snake&#95;case, 2 &#42; 3, &#126;/x, &#91;a&#93;, &#92; and `a_b*c<d>`',
    ]);
  });

  it('lets an agent write no HTML into the chat', () => {
    // `<at id=all>` would page everyone in a group; `<font>` would dress up a lie.
    const [content] = markdownToCard('<at id=all></at> <font color="red">urgent</font> costs $5');
    assert.equal(content, '&#60;at id=all>&#60;/at> &#60;font color="red">urgent&#60;/font> costs &#36;5');
  });

  it('links web addresses only, and keeps a table cell’s pipes in the cell', () => {
    const [content] = markdownToCard(
      '[docs](https://x.dev/a_(b)) [file](src/a.ts:12)\n\n| k | v |\n|---|---|\n| `a|b` | c \\| d |',
    );
    assert.equal(content, '[docs](https://x.dev/a_%28b%29) file\n\n| k | v |\n| --- | --- |\n| `a\\|b` | c &#124; d |');
  });

  it('gives a fence enough backticks that the code cannot close it', () => {
    assert.deepEqual(markdownToCard('````md\n```js\nx\n```\n````'), ['````md\n```js\nx\n```\n````']);
  });

  it('starts a new element at Feishu’s four tables, and at the text ceiling', () => {
    const table = '| a | b |\n|---|---|\n| 1 | 2 |';
    const contents = markdownToCard(Array.from({ length: 9 }, () => table).join('\n\n'));
    assert.deepEqual(
      contents.map((content) => content.split('| --- |').length - 1),
      [4, 4, 1],
    );

    const long = markdownToCard(
      [
        Array.from({ length: 400 }, (_, at) => `- item ${at} ${'x'.repeat(40)}`).join('\n'),
        `\`\`\`\n${Array.from({ length: 400 }, (_, at) => `line ${at} ${'y'.repeat(40)}`).join('\n')}\n\`\`\``,
        `| k | v |\n|---|---|\n${Array.from({ length: 400 }, (_, at) => `| ${at} | ${'z'.repeat(40)} |`).join('\n')}`,
      ].join('\n\n'),
    );
    assert.ok(long.length > 3);
    for (const content of long) {
      assert.ok(content.length <= CARD_TEXT_LIMIT, `an element of ${content.length} characters`);
      assert.equal((content.match(/```/g) ?? []).length % 2, 0, 'a fence cut in two is two whole fences');
    }
    // A table cut in two is two tables, each under its own header.
    assert.ok(long.filter((content) => content.startsWith('| k | v |\n| --- | --- |')).length > 1);
  });

  it('keeps oversized inline code, links and entities from being split into active markup', () => {
    const dangerousCode = '`<at id=all>` '.repeat(1_000);
    const sources = [dangerousCode, '# ' + dangerousCode, '> ' + dangerousCode, '- ' + dangerousCode, `[docs](https://example.com/${'x'.repeat(9_000)})`,
      `| ${dangerousCode} |\n| --- |\n| row |`, `| col |\n| --- |\n| ${dangerousCode} |`];
    for (const source of sources) {
      const parts = markdownToCard(source);
      assert.ok(parts.length > 1);
      for (const part of parts) {
        assert.ok(part.length <= CARD_TEXT_LIMIT);
        assert.doesNotMatch(part, /<at id=all>/);
        assert.doesNotMatch(part.replace(/&#\d+;/g, ''), /&#\d*/);
      }
    }
  });
});

describe('proseCard', () => {

  it('carries this Connector’s own lark_md over, a cost and all', () => {
    assert.equal(larkMdForProse('✅ **Done** · **app/s\\_1** · 3.4s · $0.02 <x>'), '✅ **Done** · **app/s&#95;1** · 3.4s · &#36;0.02 &#60;x>');
  });
});
