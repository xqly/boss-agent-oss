import { listKey } from './boxes.js';
import { mouseMoved } from './choices.js';
import { reveal } from './threads.js';

/**
 * One selection, bound to a Node, agent and directory, in either prompt box. `commands`
 * are Boss Agent's own, such as `/btw` (ADR-0027): listed ahead of the agent's, in place of
 * any skill of the agent's with the same name, and written into the box as text. `ceiling()`
 * is the line on the screen the list stays under, the bar's.
 */
export function createSkillPicker(input, { api, t, changed = () => {}, commands = () => [], ceiling = () => 0 }) {
  const doc = input.ownerDocument;
  const make = (tag, className, text) => {
    const node = doc.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  };
  const wrapper = make('div', 'skill-input');
  input.before(wrapper);
  wrapper.append(input);
  const menu = make('div', 'skill-menu');
  menu.hidden = true;
  wrapper.append(menu);
  const head = make('div', 'skill-menu-head');
  const title = make('strong');
  const refresh = make('button', 'ghost');
  refresh.type = 'button';
  head.append(title, refresh);
  const status = make('p', 'note');
  status.setAttribute('role', 'status');
  const list = make('ul', 'skill-options');
  list.id = input.id + '-skills';
  list.setAttribute('role', 'listbox');
  menu.append(head, status, list);
  input.setAttribute('role', 'combobox');
  input.setAttribute('aria-autocomplete', 'list');
  input.setAttribute('aria-haspopup', 'listbox');
  input.setAttribute('aria-controls', list.id);
  input.setAttribute('aria-expanded', 'false');
  let context = null, key = null, selection = null, catalog = null, error = null;
  let loading = false, request = 0, active = 0, matches = [], dismissed = false, loadedAt = 0;

  function close() {
    menu.hidden = true;
    input.setAttribute('aria-expanded', 'false');
    input.removeAttribute('aria-activedescendant');
  }
  function selected() {
    if (selection && !matchesInvocation(input.value, selection.invocation)) selection = null;
    return selection;
  }
  function setContext(next) {
    const nextKey = next?.node && next.agent && next.cwd ? JSON.stringify([next.node, next.agent, next.cwd]) : null;
    if (key === nextKey) { if (input.disabled) close(); return; }
    // Remove only the inserted marker, preserving the Operator's requirement.
    const previous = selected();
    if (previous) input.value = input.value.trimStart().slice(previous.invocation.length).replace(/^ /, '');
    context = nextKey ? next : null; key = nextKey;
    request++; selection = null; catalog = null; loading = false; error = null; active = 0;
    close();
    if (previous) changed();
  }
  async function load(force = false) {
    if (!context || loading && !force) return;
    const revision = ++request;
    const { node, agent, cwd } = context;
    loading = true; error = null; render();
    let result;
    try {
      result = await api('GET', `/api/v1/nodes/${encodeURIComponent(node)}/agent-skills?agent=${encodeURIComponent(agent)}&cwd=${encodeURIComponent(cwd)}${force ? '&refresh=1' : ''}`);
    } catch { result = { status: 0 }; }
    if (revision !== request) return;
    loading = false; loadedAt = Date.now();
    if (result.status === 200 && Array.isArray(result.body?.skills)) {
      catalog = result.body.skills;
      error = result.body.error ? 'skills.unavailable' : null;
    } else {
      catalog = [];
      // The Hub says which: an update for this Node, or only for its tasks to finish.
      error = result.body?.error?.code === 'skills_unsupported' ? result.body.error.key ?? 'skills.unsupported' : 'skills.unavailable';
    }
    render();
  }
  function render() {
    const query = slashQuery(input.value, input.selectionStart ?? input.value.length);
    if (dismissed || input.disabled || query === null || doc.activeElement !== input) { close(); return; }
    title.textContent = t('skills.title');
    refresh.textContent = t('skills.refresh');
    refresh.disabled = !context || loading;
    list.setAttribute('aria-label', t('skills.title'));
    menu.hidden = false;
    input.setAttribute('aria-expanded', 'true');
    const needle = query.toLocaleLowerCase();
    const own = commands().filter((command) => command.name.toLocaleLowerCase().startsWith(needle));
    const taken = new Set(commands().map((command) => command.name.toLocaleLowerCase()));
    matches = (catalog ?? []).filter((skill) => !taken.has(skill.name.toLocaleLowerCase()) && `${skill.name} ${skill.description}`.toLocaleLowerCase().includes(needle));
    matches.sort((a, b) => Number(b.name.toLocaleLowerCase().startsWith(needle)) - Number(a.name.toLocaleLowerCase().startsWith(needle)) || a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
    matches = [...own, ...matches];
    active = Math.max(0, Math.min(active, matches.length - 1));
    status.textContent = !context ? t('skills.chooseContext') : loading ? t('skills.loading') : error ? t(error) : !matches.length ? t('skills.empty') : '';
    status.hidden = !status.textContent;
    list.replaceChildren();
    for (const [index, skill] of matches.entries()) {
      const row = make('li', 'skill-option');
      row.id = `${list.id}-${index}`;
      row.setAttribute('role', 'option');
      row.append(make('strong', '', skill.name));
      if (skill.argument_hint) row.append(make('code', 'skill-arguments', skill.argument_hint));
      if (skill.description) row.append(make('span', 'skill-description', skill.description));
      if (!skill.own && matches.some((other) => other !== skill && other.name === skill.name)) row.append(make('small', 'skill-description', skill.id));
      row.addEventListener('pointerdown', (event) => event.preventDefault());
      row.addEventListener('pointermove', (event) => { if (mouseMoved(event) && index !== active) light(index); });
      row.addEventListener('click', () => choose(skill));
      list.append(row);
    }
    light(active);
    place();
  }
  /** The one row that Enter takes: the arrows' or the mouse's. */
  function light(index) {
    active = index;
    [...list.children].forEach((row, at) => row.setAttribute('aria-selected', String(at === active)));
    if (matches.length) input.setAttribute('aria-activedescendant', `${list.id}-${active}`);
    else input.removeAttribute('aria-activedescendant');
  }
  /** Over the whole box, or, where the bar leaves it no room there, under the line being written. */
  function place() {
    const frame = menu.offsetParent?.getBoundingClientRect?.();
    if (!frame) return;
    const view = doc.defaultView;
    const top = view.visualViewport?.offsetTop ?? 0;
    const style = view.getComputedStyle(input);
    const lines = input.value.slice(0, input.selectionStart ?? 0).split('\n').length;
    const line = input.getBoundingClientRect().top + parseFloat(style.paddingTop) + lines * parseFloat(style.lineHeight);
    const above = frame.top - Math.max(top, ceiling());
    const under = top + (view.visualViewport?.height ?? view.innerHeight) - line;
    const below = above < 240 && under > above;
    menu.dataset.side = below ? 'below' : 'above';
    menu.style.top = below ? `${line - frame.top + 4}px` : '';
    const rest = menu.offsetHeight - list.offsetHeight + 12;
    list.style.maxHeight = `${Math.max(60, Math.min(260, (below ? under : above) - rest))}px`;
  }
  function choose(skill) {
    const caret = input.selectionStart ?? input.value.length;
    if (slashQuery(input.value, caret) === null) return;
    const end = input.value.slice(caret);
    input.value = skill.invocation + ' ' + end.replace(/^ /, '');
    // Boss Agent's own command is text the box's sender reads, never a skill for the agent.
    selection = skill.own ? null : skill;
    dismissed = true; close();
    input.focus({ preventScroll: true });
    input.setSelectionRange?.(skill.invocation.length + 1, skill.invocation.length + 1);
    changed();
  }
  function update() {
    selected(); dismissed = false; active = 0;
    render();
    if (!menu.hidden && context && (catalog === null || Date.now() - loadedAt >= 60_000) && !loading) void load();
  }
  input.addEventListener('input', () => { update(); changed(); });
  input.addEventListener('focus', update);
  input.addEventListener('click', update);
  input.addEventListener('blur', () => { if (!menu.contains(doc.activeElement)) close(); });
  input.addEventListener('keydown', (event) => {
    const key = menu.hidden ? null : listKey(event);
    if (!key) return;
    if (key === 'tab' && !matches.length) { close(); return; }
    event.preventDefault(); event.stopImmediatePropagation();
    if (key === 'close') { dismissed = true; close(); }
    else if (key === 'down' || key === 'up') {
      if (!matches.length) return;
      light((active + (key === 'down' ? 1 : -1) + matches.length) % matches.length);
      reveal(list.children[active]);
    } else if (!loading && matches[active]) choose(matches[active]);
  }, true);
  refresh.addEventListener('pointerdown', (event) => event.preventDefault());
  refresh.addEventListener('click', () => { input.focus({ preventScroll: true }); dismissed = false; void load(true); });
  doc.defaultView?.visualViewport?.addEventListener('resize', render);
  return {
    setContext,
    selection: () => selected() ? { id: selection.id } : undefined,
    snapshot: () => selected() ? { context: key, skill: { id: selection.id, name: selection.name, invocation: selection.invocation } } : null,
    restore(saved) {
      selection = saved?.context === key && typeof saved?.skill?.id === 'string' && typeof saved.skill.invocation === 'string'
        && matchesInvocation(input.value, saved.skill.invocation) ? saved.skill : null;
      close();
    },
    reset() { request++; selection = null; context = null; key = null; catalog = null; loading = false; close(); },
    close,
    render,
  };
}

export function slashQuery(text, caret) {
  if (caret < 0 || caret > text.length || text[caret] && !/\s/.test(text[caret])) return null;
  const match = /^\s*\/([^\s/\\]*)$/.exec(text.slice(0, caret));
  return match ? match[1] : null;
}

function matchesInvocation(text, invocation) {
  const start = text.trimStart();
  return start === invocation || start.startsWith(invocation + ' ') || start.startsWith(invocation + '\n');
}
