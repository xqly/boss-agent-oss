import { PLURAL_CATEGORIES, isPlural, placeholders, type Catalog } from './core.js';

/**
 * What is wrong with a translation, measured against the English catalog.
 *
 * `errors` would show the Operator something broken — a key nothing asks for, a
 * placeholder that will never be filled, a lost path or count. `missing` would
 * show them English: those keys fall back to it at runtime, but a shipped catalog
 * may not leave any out, so a new English string lands with its translations.
 */
export interface CatalogReport {
  errors: string[];
  missing: string[];
}

export function validateCatalog(translation: Catalog, english: Catalog): CatalogReport {
  const report: CatalogReport = { errors: [], missing: [] };
  walk(translation, english, '', report);
  return report;
}

function walk(mine: Catalog, source: Catalog, prefix: string, report: CatalogReport): void {
  for (const [key, want] of Object.entries(source)) {
    const path = `${prefix}${key}`;
    const have = mine[key];
    if (have === undefined) {
      collectMissing(want, path, report);
      continue;
    }
    const wantKind = kind(want);
    const haveKind = kind(have);
    if (haveKind === 'invalid') {
      report.errors.push(`${path}: must be a string, or an object of plural forms`);
      continue;
    }
    if (wantKind === 'group') {
      if (haveKind !== 'group') report.errors.push(`${path}: should be a group of messages, like the English`);
      else walk(have as Catalog, want as Catalog, `${path}.`, report);
      continue;
    }
    if (haveKind === 'group') {
      // Most likely plural forms with a misspelt category ("others"), or no `other`.
      const forms = Object.keys(have as Catalog);
      const unknown = forms.filter((form) => !PLURAL_CATEGORIES.includes(form));
      if (unknown.length > 0) report.errors.push(`${path}: ${unknown.join(', ')} is not a plural form (${PLURAL_CATEGORIES.join(', ')})`);
      else if (!forms.includes('other')) report.errors.push(`${path}: plural forms must include "other"`);
      else report.errors.push(`${path}: should be a message, not a group`);
      continue;
    }
    const expected = placeholders(want);
    const got = placeholders(have);
    const extra = [...got].filter((name) => !expected.has(name));
    if (extra.length > 0) report.errors.push(`${path}: {${extra.join('}, {')}} is not in the English, so it would never be filled in`);
    // A plural form may leave out the count ("a line"), so only a plain message must
    // carry everything; a plural must carry everything else across its forms.
    const required = [...expected].filter((name) => haveKind === 'text' || name !== 'count');
    const lost = required.filter((name) => !got.has(name));
    if (lost.length > 0) report.errors.push(`${path}: {${lost.join('}, {')}} from the English is missing`);
  }
  for (const key of Object.keys(mine)) {
    if (!(key in source)) report.errors.push(`${prefix}${key}: not in the English catalog, so nothing uses it`);
  }
}

function collectMissing(node: string | Catalog, path: string, report: CatalogReport): void {
  if (kind(node) !== 'group') {
    report.missing.push(path);
    return;
  }
  for (const [key, child] of Object.entries(node as Catalog)) collectMissing(child, `${path}.${key}`, report);
}

function kind(node: unknown): 'text' | 'plural' | 'group' | 'invalid' {
  if (typeof node === 'string') return 'text';
  if (typeof node !== 'object' || node === null || Array.isArray(node)) return 'invalid';
  return isPlural(node as Catalog) ? 'plural' : 'group';
}
