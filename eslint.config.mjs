import js from '@eslint/js';
import json from '@eslint/json';
import { defineConfig, globalIgnores } from 'eslint/config';
import globals from 'globals';
import tseslint from 'typescript-eslint';
import catalog from './scripts/eslint-catalog.mjs';
import tests from './scripts/eslint-tests.mjs';
import page from './scripts/eslint-page.mjs';
import messages from './scripts/eslint-messages.mjs';

/** This repository's own rules, under one name. */
const boss = { meta: { name: 'boss' }, rules: { ...catalog.rules, ...tests.rules, ...page.rules, ...messages.rules } };

export default defineConfig(
  globalIgnores([
    '**/node_modules/', '**/.pnpm-store/', '**/dist/', '**/build/',
    '**/coverage/', '**/.nyc_output/', '**/.tmp/', '**/*.tsbuildinfo',
  ]),
  {
    files: ['**/*.{js,mjs,cjs}'],
    extends: [js.configs.recommended],
  },
  {
    files: ['*.{js,mjs,cjs}', 'scripts/**/*.{js,mjs,cjs}'],
    languageOptions: { globals: globals.node },
  },
  {
    files: ['packages/hub/web/**/*.js'],
    ignores: ['packages/hub/web/file-highlight-worker.js'],
    languageOptions: { globals: globals.browser },
  },
  {
    files: ['packages/hub/web/file-highlight-worker.js'],
    languageOptions: { globals: globals.worker },
  },
  {
    // Every box on the page sends, acts and composes the same way, through boxes.js (ADR-0040).
    files: ['packages/hub/web/**/*.js'],
    ignores: ['packages/hub/web/boxes.js'],
    plugins: { boss },
    rules: { 'boss/box-keys': 'error', 'boss/box-kind': 'error' },
  },
  {
    // Every conversation opens, follows and keeps its place the same way, through threads.js (ADR-0041).
    files: ['packages/hub/web/**/*.js'],
    ignores: ['packages/hub/web/threads.js'],
    plugins: { boss },
    rules: { 'boss/thread-scroll': 'error' },
  },
  {
    // No press moves a page from where the Boss has it (ADR-0051). A Terminal's frame is a page of its own.
    files: ['packages/hub/web/**/*.js'],
    ignores: ['packages/hub/web/threads.js', 'packages/hub/web/shell-bridge.js'],
    plugins: { boss },
    rules: { 'boss/page-place': 'error' },
  },
  {
    // A native DOM insertion writes null and false as text, as "null" on a Secretary card once.
    files: ['packages/hub/web/**/*.js'],
    plugins: { boss },
    rules: { 'boss/no-null-append': 'error' },
  },
  {
    files: ['packages/hub/web/**/*.html'],
    plugins: { boss },
    languageOptions: { parser: page.parsers.text },
    rules: { 'boss/box-kind': 'error' },
  },
  {
    // The page's text comes in a few sizes, so what stands side by side lines up (ADR-0056).
    files: ['packages/hub/web/**/*.css'],
    plugins: { boss },
    languageOptions: { parser: page.parsers.text },
    rules: { 'boss/text-sizes': 'error' },
  },
  {
    files: ['packages/*/src/**/*.ts'],
    extends: [js.configs.recommended, tseslint.configs.recommended],
    languageOptions: {
      globals: globals.node,
      parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname },
    },
    rules: {
      // TypeScript already checks names and unused declarations in every package.
      'no-undef': 'off',
      'no-unused-vars': 'off',
      '@typescript-eslint/no-unused-vars': 'off',
      // Dynamic wire data and test fixtures are outside this first lint pass.
      '@typescript-eslint/no-explicit-any': 'off',
      '@typescript-eslint/no-floating-promises': ['error', { ignoreVoid: true }],
      '@typescript-eslint/no-misused-promises': 'error',
      '@typescript-eslint/switch-exhaustiveness-check': 'error',
    },
  },
  {
    // Every message a channel sends names its category, through one outbox (ADR-0044).
    files: ['packages/*/src/**/*.ts'],
    ignores: ['packages/connector-*/src/outbox.ts', 'packages/hub/src/push.ts', 'packages/*/src/**/*.test.ts'],
    plugins: { boss },
    rules: { 'boss/message-sends': 'error' },
  },
  {
    files: ['packages/*/src/**/*.test.ts'],
    plugins: { boss },
    rules: {
      // A failing assert prints and diffs an element's whole tree: it once stopped the Desk.
      'boss/no-element-in-assert': 'error',
      '@typescript-eslint/no-floating-promises': ['error', {
        ignoreVoid: true,
        // The runner owns registration promises; async work inside tests is checked.
        allowForKnownSafeCalls: [{ from: 'package', package: 'node:test', name: ['it', 'describe'] }],
      }],
    },
  },
  {
    linterOptions: { reportUnusedDisableDirectives: 'error' },
    rules: { 'no-empty': ['error', { allowEmptyCatch: true }] },
  },
  {
    // Every word on the Hub page is a message here: AGENTS.md, "Words on the page".
    files: ['packages/i18n/locales/en.json'],
    plugins: { json, boss },
    language: 'json/json',
    rules: { 'boss/page-words': 'error' },
  },
);
