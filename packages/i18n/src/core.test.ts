import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createTranslator, localise, localiseMarkup, negotiate, raw, type Catalog } from './core.js';
import { validateCatalog } from './validate.js';

const english: Catalog = {
  greet: 'Hello, {name}',
  lines: { one: '{count} line', other: '{count} lines' },
  group: { deep: 'Deep <b>{what}</b>' },
  only: 'English only',
};

const escapeHtml = (text: string) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

describe('createTranslator', () => {
  const en = createTranslator('en', english);
  const ja = createTranslator('ja-JP', { greet: 'こんにちは、{name}', lines: { other: '{count} 行' } }, english);

  it('fills placeholders and picks plural forms by count', () => {
    assert.equal(en.t('greet', { name: 'Ada' }), 'Hello, Ada');
    assert.equal(en.t('lines', { count: 1 }), '1 line');
    assert.equal(en.t('lines', { count: 3 }), '3 lines');
    assert.equal(ja.t('lines', { count: 1 }), '1 行');
  });

  it('falls back to English, then to the key itself', () => {
    assert.equal(ja.t('only'), 'English only');
    assert.equal(ja.t('group.deep', { what: 'x' }), 'Deep <b>x</b>');
    assert.equal(ja.t('nowhere.at.all'), 'nowhere.at.all');
    assert.equal(ja.has('only'), true);
    assert.equal(ja.has('group'), false, 'a group is not a message');
    assert.equal(ja.has('nowhere'), false);
  });

  it('escapes the message and every plain parameter in markup, but not raw()', () => {
    const html = en.markup(escapeHtml);
    assert.equal(html('group.deep', { what: '<script>' }), 'Deep &lt;b&gt;&lt;script&gt;&lt;/b&gt;');
    assert.equal(html('greet', { name: raw('<b>Ada</b>') }), 'Hello, <b>Ada</b>');
    assert.equal(html('nowhere<'), 'nowhere&lt;');
  });
});

describe('localise', () => {
  const en = createTranslator('en', english);

  it('translates words that carry a known key, and shows the text of any other', () => {
    assert.equal(localise(en, { text: 'Hi, Ada', key: 'greet', params: { name: 'Ada' } }), 'Hello, Ada');
    assert.equal(localise(en, { text: 'From a newer Daemon', key: 'notice.unheardOf' }), 'From a newer Daemon');
    assert.equal(localise(en, { text: 'No key at all' }), 'No key at all');
    assert.equal(localiseMarkup(en, escapeHtml, { text: '<b>', key: 'greet', params: { name: '<i>' } }), 'Hello, &lt;i&gt;');
    assert.equal(localiseMarkup(en, escapeHtml, { text: '<b>' }), '&lt;b&gt;');
  });
});

describe('negotiate', () => {
  const available = ['en', 'ja-JP', 'ko-KR', 'zh-CN', 'zh-TW'];

  it('prefers an exact tag, then the same script, then the same language', () => {
    assert.equal(negotiate(['zh-TW'], available), 'zh-TW');
    assert.equal(negotiate(['zh-tw'], available), 'zh-TW');
    assert.equal(negotiate(['zh_CN'], available), 'zh-CN');
    assert.equal(negotiate(['zh-HK'], available), 'zh-TW');
    assert.equal(negotiate(['zh-Hant'], available), 'zh-TW');
    assert.equal(negotiate(['zh-SG'], available), 'zh-CN');
    assert.equal(negotiate(['zh'], available), 'zh-CN');
    assert.equal(negotiate(['ja'], available), 'ja-JP');
    assert.equal(negotiate(['en-GB'], available), 'en');
  });

  it('walks the wanted list in order and ends at English', () => {
    assert.equal(negotiate(['fr-FR', 'ko'], available), 'ko-KR');
    assert.equal(negotiate(['fr-FR', null, 'not a tag!'], available), 'en');
    assert.equal(negotiate([], available), 'en');
  });
});

describe('validateCatalog', () => {
  it('finds nothing wrong with a faithful translation, and lists what is missing', () => {
    const report = validateCatalog({ greet: 'Hola, {name}', lines: { other: '{count} líneas' } }, english);
    assert.deepEqual(report.errors, []);
    assert.deepEqual(report.missing, ['group.deep', 'only']);
  });

  it('reports what would show the Operator something broken', () => {
    const report = validateCatalog(
      {
        greet: 'Hola',
        lines: { one: 'una línea', other: '{count} líneas', lots: 'x' },
        group: { deep: 'Profundo {extra}' },
        only: 3 as unknown as string,
        stray: 'x',
      },
      english,
    );
    assert.deepEqual(report.errors, [
      'greet: {name} from the English is missing',
      'lines: lots is not a plural form (zero, one, two, few, many, other)',
      'group.deep: {extra} is not in the English, so it would never be filled in',
      'group.deep: {what} from the English is missing',
      'only: must be a string, or an object of plural forms',
      'stray: not in the English catalog, so nothing uses it',
    ]);
  });

  it('tells a group from a message', () => {
    assert.deepEqual(validateCatalog({ group: 'flat', only: { x: 'y' } }, english).errors, [
      'group: should be a group of messages, like the English',
      'only: x is not a plural form (zero, one, two, few, many, other)',
    ]);
    assert.deepEqual(validateCatalog({ lines: { one: '{count} línea' } }, english).errors, [
      'lines: plural forms must include "other"',
    ]);
  });
});
