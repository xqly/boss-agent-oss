import { SOURCE_LANGUAGE, availableLanguages, loadCatalog, nativeName, validateCatalog } from './index.js';

/**
 * `pnpm i18n:check`: anything a catalog still shows in English, and anything in one
 * that is broken. Exits non-zero for either, so no page or bot ships English-only.
 */

const languages = availableLanguages();
const source = loadCatalog(SOURCE_LANGUAGE);
let broken = false;

for (const language of languages.filter((tag) => tag !== SOURCE_LANGUAGE)) {
  let report;
  try {
    report = validateCatalog(loadCatalog(language), source);
  } catch (error) {
    broken = true;
    console.log(`✗ ${language}: ${error instanceof Error ? error.message : String(error)}`);
    continue;
  }
  const mark = report.errors.length > 0 || report.missing.length > 0 ? '✗' : '✓';
  const status = report.missing.length > 0 ? `${report.missing.length} message(s) still in English` : 'complete';
  console.log(`${mark} ${language} (${nativeName(language, languages)}): ${status}`);
  for (const error of report.errors) console.log(`    error: ${error}`);
  for (const key of report.missing) console.log(`    missing: ${key}`);
  if (report.errors.length > 0 || report.missing.length > 0) broken = true;
}

process.exitCode = broken ? 1 : 0;
