import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { runInNewContext } from 'node:vm';
import { parseHTML } from 'linkedom';
import ts from 'typescript';
import { english } from '@boss/i18n';

const logic: any = await import(new URL('../web/logic.js', import.meta.url).href);

function page() {
  const { document, window } = parseHTML('<html><body><button id="agents-update-all" hidden></button><section id="manage"><table id="manage-nodes"><tbody></tbody></table><p id="manage-empty"></p></section></body></html>');
  const table = document.getElementById('manage-nodes')!;
  Object.defineProperty(table, 'tBodies', { get: () => table.querySelectorAll('tbody') });
  Object.defineProperty(document, 'activeElement', { get: () => document.body });
  const source = ts.createSourceFile('app.js', readFileSync(new URL('../web/app.js', import.meta.url), 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  const names = ['el', 'clear', 'renderManage', 'onPhone', 'confirmation', 'showQuestion', 'inQuestion', 'focusedIn', 'onceUnder', 'fillRows', 'askNode', 'settleNode', 'updateNode', 'pollNodeUpdates', 'moreButton', 'actionsOpen', 'actionsRow', 'rowControl', 'inPlace'];
  const functions = source.statements.filter((node) => ts.isFunctionDeclaration(node) && names.includes(node.name!.text));
  assert.equal(functions.length, names.length);
  const state: any = {
    nodes: [{ name: 'alpha', online: true, build: { commit: 'a'.repeat(40), dirty: false }, update_supported: true, sessions: {} }],
    hubBuild: { commit: 'b'.repeat(40), dirty: false }, confirmNode: null,
    updateRequests: new Set(), nodeErrors: new Map(), once: null, updatePollAt: 0, updatePolling: false, me: { id: 'operator' },
  };
  let posts = 0;
  let release: (value: unknown) => void = () => {};
  const context = {
    document, window, state, $: (id: string) => document.getElementById(id),
    t: (key: any, params?: any) => english.t(key, params), reportCells: () => [], chips: () => null,
    icon: () => document.createElement('span'), scheduleNodeLayout: () => {},
    formatAgo: () => '', setTimeout: () => 0, CSS: { escape: (s: string) => s }, enc: encodeURIComponent, serverHash: (node: string) => `#server=${node}`,
    openServer: () => {}, errorText: () => 'failed', scheduleRefresh: () => {}, nodeUpdateLabel: logic.nodeUpdateLabel, renderAddNode: () => {},
    updatableAgents: () => [], reveal: () => {},
    api: async (method: string) => {
      if (method === 'POST') { posts++; return new Promise((resolve) => { release = resolve; }); }
      return { status: 200, body: { nodes: state.nodes, hub_build: state.hubBuild } };
    },
  };
  const api = runInNewContext(functions.map((node) => node.getText(source)).join('\n') + '\n({renderManage, updateNode, pollNodeUpdates});', context);
  return { ...api, state, document, window, posts: () => posts, release: (value: unknown) => release(value) };
}

describe('Node update controls', () => {
  it('confirms the exact node and commits, prevents double submits and renders recoverable progress', async () => {
    const p = page();
    p.renderManage();
    const button = p.document.querySelector('[data-role="update"]')!;
    assert.equal(button.hasAttribute('disabled'), false);
    button.dispatchEvent(new p.window.Event('click'));
    assert.match(p.document.querySelector('.confirm-row')!.textContent!, /alpha.*aaaaaaaaaaaa.*bbbbbbbbbbbb/);
    p.document.querySelector('[data-role="confirm"]')!.dispatchEvent(new p.window.Event('click'));
    const duplicate = p.updateNode('alpha');
    assert.equal(p.posts(), 1);
    p.release({ status: 202, body: { update: { update_id: 'job', stage: 'checking' } } });
    await duplicate; await Promise.resolve(); await Promise.resolve();
    p.renderManage();
    assert.match(p.document.body.textContent!, /Building/);
    assert.equal(p.document.querySelector('[data-role="update"]')!.hasAttribute('disabled'), true);
    p.state.nodes[0].update = { stage: 'failed', error_key: 'nodeUpdate.dirty' };
    p.renderManage();
    assert.match(p.document.body.textContent!, /uncommitted/);
    assert.equal(p.document.querySelector('[data-role="update"]')!.hasAttribute('disabled'), false);
    // Once the Leader matches HQ some other way, that failure is history, not its state.
    p.state.nodes[0].build = { commit: 'b'.repeat(40), dirty: false };
    p.renderManage();
    assert.doesNotMatch(p.document.body.textContent!, /uncommitted|Update failed/);
  });

  it('disables offline, old, current and unconfirmed Nodes and a dirty Hub', () => {
    for (const patch of [{ online: false }, { update_supported: false }, { build: { commit: 'b'.repeat(40), dirty: false } }, { update: { stage: 'unconfirmed' } }]) {
      const p = page(); Object.assign(p.state.nodes[0], patch); p.renderManage();
      assert.equal(p.document.querySelector('[data-role="update"]')!.hasAttribute('disabled'), true);
    }
    const p = page(); p.state.hubBuild.dirty = true; p.renderManage();
    assert.equal(p.document.querySelector('[data-role="update"]')!.hasAttribute('disabled'), true);
    assert.match(p.document.body.textContent!, /clean build/);
  });
});
