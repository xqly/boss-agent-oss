import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { english } from '@boss/i18n';

const logic: any = await import(new URL('../web/logic.js', import.meta.url).href);
logic.setTranslator(english);





describe('the guide\'s words', () => {
  it('names only words the catalog has, each sentence once', () => {
    const sentences = logic.HELP_TOPICS.flatMap((topic: any) => [topic.heading, ...topic.lines, ...(topic.after ?? [])]);
    assert.equal(new Set(sentences).size, sentences.length);
    for (const key of [...sentences, ...logic.HELP_COMMANDS, ...Object.values(logic.HELP_WORDS)] as string[]) assert.ok(english.has(key), key);
  });
});
