import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { english } from '@boss/i18n';
import { parseHTML } from 'linkedom';

const { createWorkspaceTabs } = await import(new URL('../web/workspace-tabs.js', import.meta.url).href);

type Tab = { kind: string; node: string; id?: string; label: string };
function page(data = new Map<string, string>()) {
  const { document, Event } = parseHTML('<html><body><nav hidden></nav></body></html>');
  const root = document.querySelector('nav')!;
  const routes: (Tab | null)[] = [];
  const tabs = createWorkspaceTabs({
    root, icon: () => document.createElement('i'), t: english.t,
    navigate(tab: Tab | null) { routes.push(tab); tabs.visit(tab); },
    storage: () => ({
      getItem: (key: string) => data.get(key) ?? null,
      setItem: (key: string, value: string) => data.set(key, value),
      removeItem: (key: string) => data.delete(key),
    }),
  });
  return {
    tabs, routes, root,
    names: () => [...root.querySelectorAll('.workspace-tab-open')].map((button) => button.textContent),
    close: (index: number) => root.querySelectorAll('.workspace-tab-close')[index]!.dispatchEvent(new Event('click')),
  };
}

const one = { kind: 'task', node: 'one', id: 's1', label: 'Intern' };
const two = { ...one, node: 'two' };
const other = { kind: 'task', node: 'one', id: 's2', label: 'Other' };

describe('workspace tabs', () => {
  it('returns to the last visited Intern, not the adjacent or same-named one', () => {
    const { tabs, routes, names, close, root } = page();
    tabs.setUser('operator');
    for (const tab of [one, two, other, one, other]) tabs.visit(tab);
    assert.deepEqual(names(), ['Intern', 'Intern', 'Other']);
    close(2);
    assert.deepEqual(routes, [one]);
    close(1);
    assert.deepEqual(routes, [one]);
    assert.deepEqual(names(), ['Intern']);
    close(0);
    assert.deepEqual(routes, [one, null]);
    assert.equal(root.hidden, true);
  });

  it('restores open Interns on refresh without selecting them over another page or leaking them to the next account', () => {
    const data = new Map<string, string>();
    const first = page(data);
    first.tabs.setUser('operator');
    first.tabs.visit(one);
    first.tabs.visit(other);
    first.tabs.visit(null);
    const reload = page(data);
    reload.tabs.setUser('operator');
    assert.deepEqual(reload.names(), ['Intern', 'Other']);
    assert.ok(!reload.root.querySelector('[aria-current]'));
    reload.close(0);
    assert.deepEqual(reload.routes, []);
    reload.tabs.setUser('another');
    assert.deepEqual(reload.names(), []);
    reload.tabs.setUser('operator');
    assert.deepEqual(reload.names(), ['Other']);
    reload.tabs.signOut();
    reload.tabs.setUser('operator');
    assert.deepEqual(reload.names(), []);
  });

  it('drops the Leader and Project tabs an earlier page saved and keeps its Interns', () => {
    const leader = { kind: 'leader', node: 'one', label: 'one' };
    const project = { kind: 'project', node: 'one', id: 'repo', label: 'Repo' };
    const saved = {
      tabs: [leader, one, project, other],
      recent: [['project', 'one', 'repo'], ['task', 'one', 's2'], ['leader', 'one'], ['task', 'one', 's1']].map((key) => JSON.stringify(key)),
    };
    const { tabs, routes, names, close } = page(new Map([['boss.hub.workspaceTabs:operator', JSON.stringify(saved)]]));
    tabs.setUser('operator');
    assert.deepEqual(names(), ['Intern', 'Other']);
    tabs.visit(other);
    close(1);
    assert.deepEqual(routes, [one]);
  });
});
