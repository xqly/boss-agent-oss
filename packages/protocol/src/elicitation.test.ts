import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { formContent, formHasRequired, formQuestions } from './elicitation.js';

/** The form the Elicitation spike sent through a real Claude Code (docs/research §4b). */
const BOOKING = {
  type: 'object',
  properties: {
    size: { type: 'integer', title: 'Party size', minimum: 1, maximum: 12 },
    seating: { type: 'string', title: 'Seating', enum: ['inside', 'outside'], enumNames: ['Inside', 'Outside'] },
    highchair: { type: 'boolean', title: 'High chair?' },
    note: { type: 'string', title: 'Note', description: 'Anything we should know' },
  },
  required: ['size', 'seating'],
};

describe('MCP forms as questions', () => {
  it('asks one question per field, in order, as choices where there are choices', () => {
    const questions = formQuestions(BOOKING)!;
    assert.deepEqual(
      questions.map((q) => [q.header, q.options.map((o) => o.label), q.freeText ?? null, q.required]),
      [
        ['Party size', [], 'a whole number', true],
        ['Seating', ['Inside', 'Outside'], null, true],
        ['High chair?', ['Yes', 'No'], null, false],
        ['Note', [], 'text', false],
      ],
    );
    assert.equal(questions[3]!.question, 'Anything we should know');
  });

  it('types the answers back into the content the server asked for', () => {
    const { content, complete } = formContent(BOOKING, [['4'], ['Outside'], ['Yes'], []]);
    assert.equal(complete, true);
    assert.deepEqual(content, { size: 4, seating: 'outside', highchair: true });
  });

  it('accepts a choice typed as its value or its label, in any case', () => {
    assert.deepEqual(formContent(BOOKING, [['2'], ['INSIDE'], ['no'], ['by the window']]).content, {
      size: 2,
      seating: 'inside',
      highchair: false,
      note: 'by the window',
    });
  });

  it('refuses to call a form complete that would fail the server’s own schema', () => {
    const blank = formContent(BOOKING, [[], ['Inside'], [], []]);
    assert.equal(blank.complete, false);
    assert.match(blank.problems.join(), /size is required/);
    const words = formContent(BOOKING, [['four'], ['Inside'], [], []]);
    assert.equal(words.complete, false);
    assert.match(words.problems.join(), /whole number/);
    assert.equal(formContent(BOOKING, [['4'], ['patio'], [], []]).complete, false);
  });

  it('reads oneOf choices and arrays of them', () => {
    const schema = {
      type: 'object',
      properties: {
        size: { type: 'string', oneOf: [{ const: 's', title: 'Small' }, { const: 'l', title: 'Large' }] },
        toppings: { type: 'array', items: { anyOf: [{ const: 'ham', title: 'Ham' }, { const: 'olive', title: 'Olive' }] } },
      },
    };
    const questions = formQuestions(schema)!;
    assert.deepEqual(questions.map((q) => [q.options.map((o) => o.label), q.multiSelect]), [
      [['Small', 'Large'], false],
      [['Ham', 'Olive'], true],
    ]);
    assert.deepEqual(formContent(schema, [['Large'], ['Ham', 'Olive']]).content, { size: 'l', toppings: ['ham', 'olive'] });
  });

  it('turns a form with no fields into a single confirmation', () => {
    const questions = formQuestions({ type: 'object', properties: {} })!;
    assert.equal(questions.length, 1);
    assert.deepEqual(formContent({ type: 'object', properties: {} }, [['Accept']]), { content: {}, complete: true, problems: [] });
    assert.equal(formHasRequired({ type: 'object', properties: {} }), false);
    assert.equal(formHasRequired(BOOKING), true);
  });

  it('refuses anything outside the MCP form spec rather than asking half of it', () => {
    assert.equal(formQuestions({ type: 'object', properties: { nested: { type: 'object', properties: {} } } }), null);
    assert.equal(formQuestions({ type: 'object', properties: { list: { type: 'array', items: { type: 'string' } } } }), null);
    assert.equal(formQuestions({ type: 'array' }), null);
    assert.equal(formQuestions('not a schema'), null);
  });
});
