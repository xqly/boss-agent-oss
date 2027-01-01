import { reveal } from './threads.js';

/**
 * What Activity shows and what the User's channels and phones send, one category at a
 * time (ADR-0029, ADR-0044): a row per category, grouped as the Hub lists them, with a
 * column for each surface. A cell holds a switch, the word for always, or a dash where
 * the category never appears. A switch saves at once, through
 * `/api/v1/notifications/<category>`. Each reply is trusted only for the cell it changed:
 * two switches flipped quickly may be applied and answered in either order, and an answer
 * that left before the other change must not undo it.
 *
 * The page reads the view when it starts, whenever any of the User's pages or the
 * Secretary changes it, and when the view is opened; `changed` tells the rest of the page,
 * which hides from Activity what the User hid.
 */

const SURFACES = ['activity', 'push'];

/** `elements` are the view's own: `groups`, where the tables go, and `result`, its status line. */
export function createNotifications({ elements, api, t, errorText, announce, changed = () => {} }) {
  const { groups: root, result } = elements;
  const doc = root.ownerDocument;
  const state = {
    /** `{groups: [{id, categories: [{id, locked, activity, push}]}]}`, as the Hub last said. */
    view: null,
    /** Every read moves it on, so an older read cannot undo a newer one. */
    request: 0,
    /** Cells with a change on its way, by `surface:category`, and what each asks for. */
    saving: new Map(),
    /** The category a label in Activity asked to see, marked until the view is next opened. */
    focus: null,
    /** Whether that row still has to be brought into view, which happens once. */
    reveal: false,
  };

  function el(tag, props = {}, ...children) {
    const node = doc.createElement(tag);
    for (const [key, value] of Object.entries(props)) {
      if (value === undefined || value === null || value === false) continue;
      if (key === 'class') node.className = value;
      else if (key === 'on') for (const [event, handler] of Object.entries(value)) node.addEventListener(event, handler);
      else if (key in node) node[key] = value;
      else node.setAttribute(key, String(value));
    }
    for (const child of children.flat()) {
      if (child === null || child === undefined || child === false) continue;
      node.append(typeof child === 'string' ? doc.createTextNode(child) : child);
    }
    return node;
  }

  function say(tone, text) {
    result.className = `result ${tone ?? ''}`;
    result.textContent = text ?? '';
  }

  /** Reads the view again. `quiet` keeps a failure off the status line, for reads the User did not ask for. */
  async function load({ quiet = false } = {}) {
    const request = ++state.request;
    const res = await api('GET', '/api/v1/notifications');
    if (request !== state.request) return;
    if (res.status === 200) {
      state.view = res.body;
      if (!quiet) say(null, '');
      changed();
    } else if (!quiet) say('error', errorText(res.status, res.body));
    render();
  }

  async function change(category, surface, on) {
    const key = `${surface}:${category}`;
    if (state.saving.has(key)) return;
    // A read already on its way may predate this change; its answer is no longer wanted.
    state.request++;
    state.saving.set(key, on);
    render();
    const res = await api('PUT', `/api/v1/notifications/${encodeURIComponent(category)}`, surface === 'push' ? { on } : { on, surface });
    state.saving.delete(key);
    if (res.status === 200) {
      const saved = categoryIn(res.body, category)?.[surface] ?? on;
      state.view = withCell(state.view, category, surface, saved);
      const name = t(`web.notifications.categories.${category}`);
      say(null, '');
      announce(t(surface === 'activity' ? saved ? 'web.notifications.shown' : 'web.notifications.hidden' : saved ? 'web.notifications.turnedOn' : 'web.notifications.turnedOff', { category: name }));
      changed();
    } else {
      const text = errorText(res.status, res.body);
      say('error', text);
      announce(text);
    }
    render();
  }

  /** Marks one category's row, and brings it into view once the view is drawn. */
  function focus(category) {
    state.focus = category;
    state.reveal = category !== null;
    render();
  }

  function render() {
    root.replaceChildren();
    if (!state.view) return;
    for (const group of state.view.groups) {
      const title = `notifications-${group.id}-title`;
      root.append(el('article', { class: 'group', 'aria-labelledby': title },
        el('div', { class: 'group-head' }, el('h3', { id: title }, t(`web.notifications.groups.${group.id}`))),
        el('div', { class: 'table-wrap' }, el('table', { class: 'sessions notification-categories' },
          el('thead', {}, el('tr', {},
            el('th', {}, t('web.notifications.columns.category')),
            // The widest word of the column under it, for its width to be the same in every group.
            ...SURFACES.map((surface) => el('th', { class: surface, 'data-widest': t('web.notifications.always') }, t(`web.notifications.columns.${surface}`))),
          )),
          el('tbody', {}, group.categories.map(row)),
        )),
      ));
    }
    const marked = state.reveal && root.querySelector(`tr[data-category="${state.focus}"]`);
    if (marked) {
      state.reveal = false;
      reveal(marked, 'center');
    }
  }

  function row(category) {
    const name = t(`web.notifications.categories.${category.id}`);
    return el('tr', { 'data-category': category.id, class: category.id === state.focus ? 'focused' : undefined },
      el('td', { class: 'category' }, name),
      ...SURFACES.map((surface) => el('td', { class: surface }, cell(category, surface, name))),
    );
  }

  function cell(category, surface, name) {
    const value = category[surface];
    if (value === null || value === undefined) return el('span', { class: 'absent', 'aria-label': t('web.notifications.absent') }, '—');
    if (category.locked) return el('span', { class: 'always' }, t('web.notifications.always'));
    const key = `${surface}:${category.id}`;
    const saving = state.saving.has(key);
    const box = el('input', {
      type: 'checkbox',
      disabled: saving,
      'aria-label': `${name} · ${t(`web.notifications.columns.${surface}`)}`,
      on: { change: (event) => void change(category.id, surface, event.target.checked) },
    });
    // Set as a property, never an attribute: the attribute is only the starting state.
    box.checked = saving ? state.saving.get(key) : value;
    return el('label', { class: 'check' }, box);
  }

  /** The categories Activity leaves out: every one the User hid there, and never a locked one. */
  function hiddenInActivity() {
    const hidden = new Set();
    for (const group of state.view?.groups ?? []) {
      for (const category of group.categories) if (category.activity === false && !category.locked) hidden.add(category.id);
    }
    return hidden;
  }

  return { state, load, render, focus, hiddenInActivity };
}

function categoryIn(view, id) {
  for (const group of view?.groups ?? []) for (const category of group.categories) if (category.id === id) return category;
  return null;
}

function withCell(view, id, surface, on) {
  return view && {
    ...view,
    groups: view.groups.map((group) => ({
      ...group,
      categories: group.categories.map((category) => (category.id === id ? { ...category, [surface]: on } : category)),
    })),
  };
}
