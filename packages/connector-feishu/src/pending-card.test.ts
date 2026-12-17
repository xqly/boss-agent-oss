import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { code, markdown, text } from '@boss/connector-common';
import { actionRow, button, div } from './render.js';
import { pendingCard, retirePendingCard } from './pending-card.js';

describe('actionable Markdown cards', () => {
  it('uses JSON 2.0 callbacks and renders prose while preserving commands and metadata', () => {
    const command = 'echo "**literal** <at id=all> $HOME"\n```';
    const value = { kind: 'plan', plan_id: 'plan-version', action: 'execute' };
    const rendered = pendingCard([
      div('**Session**'), markdown('## 计划\n\n**注意：**请确认\n\n| 列 |\n| --- |\n| 值 |\n\n<at id=all>'),
      code(command, 'bash'), text('/work/**literal**.md'), actionRow([button('Execute', value, 'primary')]),
    ]);
    assert.ok('body' in rendered);
    const prose = rendered.body.elements.flatMap((element) => element.tag === 'markdown' ? [element.content] : []).join('\n');
    assert.match(prose, /#### 计划/);
    assert.match(prose, /\*\*注意：\*\* 请确认/);
    assert.match(prose, /\| 列 \|/);
    assert.match(prose, /&#60;at id=all>/);
    assert.ok(prose.includes('````bash\n' + command + '\n````'));
    assert.ok(prose.includes('/work/&#42;&#42;literal&#42;&#42;.md'));
    const row = rendered.body.elements.at(-1);
    assert.ok(row?.tag === 'column_set');
    assert.deepEqual(row.columns[0]!.elements[0]!.behaviors, [{ type: 'callback', value }]);
    assert.equal(row.columns[0]!.elements[0]!.text.tag, 'plain_text');
    const retired = retirePendingCard(rendered, 'Allowed by <operator>');
    assert.ok('body' in retired);
    assert.equal(retired.body.elements.some((element) => element.tag === 'column_set'), false);
    assert.deepEqual(retired.body.elements.slice(0, -2), rendered.body.elements.slice(0, -1));
  });

  it('can redraw and retire a legacy card with every callback intact', () => {
    const value = { t: 'q', id: 'q1234567', qi: 0, c: 0 };
    const legacy = pendingCard([div('**Session <at id=all>**'), markdown('## Plain fallback\n\n<at id=all>'), text(' '), actionRow([button('Pick', value)])], undefined, true);
    assert.ok('elements' in legacy);
    assert.equal(legacy.elements.length, 3);
    const metadata = legacy.elements[0];
    const prose = legacy.elements[1];
    assert.ok(metadata?.tag === 'div' && prose?.tag === 'div');
    assert.equal(metadata.text.tag, 'plain_text');
    assert.equal(metadata.text.content, 'Session <at id=all>');
    assert.equal(prose.text.tag, 'plain_text');
    assert.equal(prose.text.content, '## Plain fallback\n\n<at id=all>');
    const action = legacy.elements.at(-1);
    assert.ok(action?.tag === 'action');
    assert.deepEqual(action.actions[0]!.value, value);
    const retired = retirePendingCard(legacy, 'Done');
    assert.ok('elements' in retired);
    assert.equal(retired.elements.some((element) => element.tag === 'action'), false);
  });
});
