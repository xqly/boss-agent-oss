import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createMemoryStore } from '@boss/protocol';
import { CompletionMessages } from './completion-messages.js';
import { displaySessionLabel, projectPickerLabels } from './session-label.js';
import { translator } from '@boss/i18n';

describe('recent completion messages', () => {
  it('retains the latest message across restarts, without extending its lifetime on a rename', () => {
    const store = createMemoryStore();
    const messages = new CompletionMessages<{ id: number }>(store);
    const at = Date.now() - 1_000;
    messages.remember('s_1', 'Unnamed-1', { id: 1 }, at);
    messages.remember('s_1', 'Named', { id: 1 }, at);
    const restored = new CompletionMessages<{ id: number }>(store);
    assert.deepEqual(restored.get('s_1'), { at, label: 'Named', message: { id: 1 } });
    restored.remember('s_1', 'Next Turn', { id: 2 });
    assert.equal(restored.get('s_1')?.message.id, 2);
  });

  it('drops expired records, bounds storage, and tolerates corrupt state', () => {
    const store = createMemoryStore();
    store.set('completion_messages', '[broken');
    const messages = new CompletionMessages<number>(store);
    messages.remember('expired', 'Old', 1, Date.now() - 25 * 3_600_000);
    assert.equal(messages.get('expired'), undefined);
    for (let n = 0; n < 201; n++) messages.remember(`s_${n}`, `Label ${n}`, n + 1);
    assert.equal(messages.get('s_0'), undefined);
    assert.equal(messages.get('s_200')?.message, 201);
    assert.equal(new CompletionMessages<number>(store).get('s_0'), undefined);
    store.set('completion_messages', '[null,["bad",{"at":"yesterday"}],["missing",null]]');
    assert.equal(new CompletionMessages<number>(store).get('bad'), undefined);
  });
});

describe('translated unnamed Session labels', () => {
  it('uses the catalog and a stable short id', () => {
    const i18n = translator('zh-CN');
    assert.equal(displaySessionLabel('s_abc123xyz', 'app', null, i18n), `app · ${i18n.t('common.unnamedSession', { id: 'abc123' })}`);
    assert.equal(displaySessionLabel('s_abc123xyz', 'app', 'Native title', i18n), 'app · Native title');
    assert.equal(displaySessionLabel('s_abc123xyz', 'home-codex', null, i18n, '/home/op/boss-agent'), `boss-agent · ${i18n.t('common.unnamedSession', { id: 'abc123' })}`);
    assert.equal(displaySessionLabel('s_abc123xyz', 'home-codex', 'Native title', i18n, '/home/op/boss-agent'), 'boss-agent · Native title');
  });
});

describe('folder names in a Project picker', () => {
  it('distinguishes duplicate folder names while keeping the configured targets intact', () => {
    const projects = [
      { name: 'web-a', cwd: '/a/web' }, { name: 'web-b', cwd: '/b/web' },
      { name: 'home-codex', cwd: '/home/op' }, { name: 'home-claude', cwd: '/home/op' },
      { name: 'configured-id', cwd: '/work/boss-agent' },
    ].map((project) => ({ ...project, description: null }));
    assert.deepEqual(projectPickerLabels(projects), ['web · /a/web', 'web · /b/web', 'op · home-codex', 'op · home-claude', 'boss-agent']);
    assert.equal(projects[4]!.name, 'configured-id');
  });
});
