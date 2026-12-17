import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { markdownToDingTalk } from './render.js';

describe('markdownToDingTalk', () => {
  it('keeps what DingTalk draws, and sizes headings for a chat', () => {
    assert.equal(
      markdownToDingTalk(['# Title', '### Part', '', 'Changed **two** files, *carefully*, in `src/`.', '', '> careful', '', '---'].join('\n')),
      ['### Title', '', '#### Part', '', 'Changed **two** files, *carefully*, in `src/`.', '', '> careful', '', '---'].join('\n'),
    );
  });

  it('reads a table row by row, since DingTalk draws none', () => {
    assert.equal(
      markdownToDingTalk('| file | change |\n|---|---|\n| a.ts | **new** |\n| b.ts | gone |'),
      '- **a.ts** — **new**\n- **b.ts** — gone',
    );
    assert.equal(markdownToDingTalk('| file | change | lines |\n|---|---|---|\n| a.ts | new | 12 |'), '- **a.ts** · change: new · lines: 12');
  });

  it('escapes the agent’s text, and links web addresses only', () => {
    assert.equal(
      markdownToDingTalk('snake_case and 2 * 3 [docs](https://x.dev/a(b)) [file](src/a.ts)'),
      'snake\\_case and 2 \\* 3 [docs](https://x.dev/a%28b%29) file',
    );
  });

  it('keeps lists, their nesting and their numbers', () => {
    assert.equal(markdownToDingTalk('3. three\n  - under\n- [x] done'), '3. three\n    - under\n- ☑ done');
  });

  it('keeps raw HTML and executable links out of request prose', () => {
    assert.equal(markdownToDingTalk('<at id=all> [bad](javascript:alert(1))'), '&lt;at id=all&gt; bad');
  });
});
