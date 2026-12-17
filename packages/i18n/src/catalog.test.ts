import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { describe, it } from 'node:test';
import ts from 'typescript';
import { SOURCE_LANGUAGE, availableLanguages, english, loadCatalog, resolveLanguage, validateCatalog } from './index.js';

/**
 * Every catalog that ships, against the English. A missing key would fall back to
 * English and a broken one would show broken, so neither is allowed: a new English
 * string lands with its translations, in the same change.
 */

describe('the shipped catalogs', () => {
  const source = loadCatalog(SOURCE_LANGUAGE);

  for (const language of availableLanguages().filter((tag) => tag !== SOURCE_LANGUAGE)) {
    it(`${language} is a faithful translation of the English`, () => {
      assert.deepEqual(validateCatalog(loadCatalog(language), source).errors, []);
    });

    it(`${language} translates every message the English has`, () => {
      assert.deepEqual(validateCatalog(loadCatalog(language), source).missing, []);
    });

    it(`${language} is named by a tag Intl understands`, () => {
      assert.doesNotThrow(() => new Intl.Locale(language));
      assert.equal(resolveLanguage(language), language);
    });
  }
});

const packages = new URL('../../', import.meta.url);
const read = (dir: string, keep: (name: string) => boolean) =>
  readdirSync(new URL(dir, packages))
    .filter(keep)
    .map((name) => ({ name: `${dir}${name}`, text: readFileSync(new URL(`${dir}${name}`, packages), 'utf8') }));

/**
 * The Connectors' keys are checked by the compiler, against `en.json`. These are not:
 * the Daemon names its notices' keys without depending on this package, and the web
 * page is plain JavaScript. A key misspelt in either would show as itself.
 */
describe('keys used where no compiler checks them', () => {
  const keysIn = (files: { name: string; text: string }[], pattern: RegExp) =>
    files.flatMap(({ name, text }) => [...text.matchAll(pattern)].map((match) => ({ name, key: match[1]! })));
  const assertKnown = (found: { name: string; key: string }[]) => {
    assert.ok(found.length > 0, 'found no keys at all, so the pattern is wrong');
    const unknown = found.filter(({ key }) => !english.has(key)).map(({ name, key }) => `${name}: ${key}`);
    assert.deepEqual(unknown, []);
  };

  it('every notice key the Daemon sends', () => {
    const daemon = read('daemon/src/', (name) => name.endsWith('.ts') && !name.endsWith('.test.ts'));
    assertKnown(keysIn(daemon, /'(notice\.[A-Za-z0-9_.]+)'/g));
  });

  it('every key the web page asks for', () => {
    const scripts = read('hub/web/', (name) => name.endsWith('.js'));
    const html = read('hub/web/', (name) => name.endsWith('.html'));
    assertKnown([
      ...keysIn(scripts, /'((?:web|common)\.[A-Za-z0-9_.]+)'/g),
      ...keysIn(html, /data-i18n(?:-[a-z-]+)?="([^"]+)"/g),
    ]);
  });
});

/**
 * A key is only translated if the page asks for one. Words written straight into
 * the HTML or the scripts would show in English whatever language was chosen, so
 * every visible word on the page has to come through `data-i18n` or `t()`.
 */
describe('words written into the web page without a key', () => {
  const html = read('hub/web/', (name) => name.endsWith('.html'));
  const scripts = read('hub/web/', (name) => name.endsWith('.js'));
  /** The product's name, which no language translates. */
  const brand = new Set(['Boss', 'Agent', 'Boss Agent']);
  /** Words the agent reads rather than the Operator, which stay English (ADR-0009). */
  const forTheAgent = new Set(['Declined from the Hub.']);

  it('every piece of text in the HTML has a data-i18n key', () => {
    const found: string[] = [];
    for (const { name, text } of html) {
      const body = text.replace(/<!--[\s\S]*?-->/g, '').replace(/<(script|style|title)\b[\s\S]*?<\/\1>/g, '');
      // Text counts as keyed only when it sits directly in an element carrying data-i18n,
      // which replaces that element's whole text when the language is applied.
      for (const match of body.matchAll(/(<[^>]*>)([^<]*)/g)) {
        const words = match[2]!.trim();
        if (!/\p{L}/u.test(words) || brand.has(words)) continue;
        const tag = match[1]!;
        if (tag.startsWith('</') || !/\sdata-i18n="/.test(tag)) found.push(`${name}: "${words}"`);
      }
    }
    assert.deepEqual(found, []);
  });

  it('every label, placeholder and title in the HTML has a key', () => {
    const found: string[] = [];
    for (const { name, text } of html) {
      for (const [tag] of text.matchAll(/<[a-z][^>]*>/g)) {
        for (const [, attribute, value] of tag.matchAll(/\s(aria-label|placeholder|title|alt)="([^"]*)"/g)) {
          if (/\p{L}/u.test(value!) && !tag.includes(` data-i18n-${attribute}="`)) found.push(`${name}: ${attribute}="${value}"`);
        }
      }
    }
    assert.deepEqual(found, []);
  });

  it('no words are written into the scripts', () => {
    const found = scripts.flatMap(({ name, text }) =>
      writtenWords(name, text)
        .filter((words) => !forTheAgent.has(words) && !brand.has(words.replace(/[^\p{L}]+/gu, ' ').trim()))
        .map((words) => `${name}: ${words}`),
    );
    assert.deepEqual(found, []);
  });
});

/** Where the page hands a string to the Operator: `el()`'s children, `button()`, results, announcements. */
const shownArgument: Record<string, (index: number) => boolean> = {
  el: (index) => index >= 2,
  button: (index) => index === 0,
  setResult: (index) => index === 2,
  announce: (index) => index === 0,
};
const shownProperty = new Set(['textContent', 'innerText', 'placeholder', 'title', 'alt', 'aria-label']);

/**
 * The literal words in a page script that would reach the screen as they are: any
 * that sits where the page shows text, and any that reads as an English sentence
 * wherever it sits. `t()`'s keys and class names, selectors and the like are neither.
 */
function writtenWords(file: string, text: string): string[] {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  const found: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) || ts.isTemplateExpression(node)) {
      const words = ts.isTemplateExpression(node) ? [node.head.text, ...node.templateSpans.map((span) => span.literal.text)].join(' ').trim() : node.text;
      const sentence = /^[A-Z][a-z]+(?:[ ,]+[A-Za-z’'-]+)+[.!?…:]?$/.test(words);
      if (sentence || (/\p{L}{2}/u.test(words) && isShown(node))) found.push(words);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

function isShown(node: ts.Node): boolean {
  // Climb through what only passes the value on: `a ? 'x' : 'y'`, `a ?? 'x'`, `('x')`.
  let value = node;
  let parent = value.parent;
  while (
    ts.isParenthesizedExpression(parent) ||
    (ts.isConditionalExpression(parent) && parent.condition !== value) ||
    (ts.isBinaryExpression(parent) && [ts.SyntaxKind.QuestionQuestionToken, ts.SyntaxKind.BarBarToken].includes(parent.operatorToken.kind))
  ) {
    value = parent;
    parent = value.parent;
  }
  if (ts.isCallExpression(parent) && ts.isIdentifier(parent.expression)) {
    return shownArgument[parent.expression.text]?.(parent.arguments.indexOf(value as ts.Expression)) ?? false;
  }
  if (ts.isCallExpression(parent) && ts.isPropertyAccessExpression(parent.expression) && parent.expression.name.text === 'setAttribute') {
    const [attribute, given] = parent.arguments;
    return given === value && attribute !== undefined && ts.isStringLiteral(attribute) && shownProperty.has(attribute.text);
  }
  if (ts.isBinaryExpression(parent) && parent.operatorToken.kind === ts.SyntaxKind.EqualsToken && parent.right === value) {
    return ts.isPropertyAccessExpression(parent.left) && shownProperty.has(parent.left.name.text);
  }
  if (ts.isPropertyAssignment(parent) && parent.initializer === value) {
    return (ts.isIdentifier(parent.name) || ts.isStringLiteral(parent.name)) && shownProperty.has(parent.name.text);
  }
  return false;
}
