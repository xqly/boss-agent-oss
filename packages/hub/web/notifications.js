/**
 * What reaches the User unasked (ADR-0029): one switch per category, grouped as the
 * Hub lists them. A switch saves at once, through `/api/v1/notifications/<category>`,
 * and applies to the next message. Each reply is trusted only for the category it
 * changed: two switches flipped quickly may be applied and answered in either order,
 * and an answer that left before the other change must not undo it. Opening the view
 * reads it all again, which is how another device's changes arrive.
 */

/** `elements` are the view's own: `groups`, where the tables go, and `result`, its status line. */
export function createNotifications({ elements, api, t, errorText, announce }) {
  const { groups: root, result } = elements;
  const doc = root.ownerDocument;
  const state = {
    /** `{groups: [{id, categories: [{id, locked, on}]}]}`, as the Hub last said. */
    view: null,
    /** Every read moves it on, so an older read cannot undo a newer one. */
    request: 0,
    /** Categories with a change on its way, and what each asks for. */
    saving: new Map(),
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

  async function load() {
    const request = ++state.request;
    const res = await api('GET', '/api/v1/notifications');
    if (request !== state.request) return;
    if (res.status === 200) {
      state.view = res.body;
      say(null, '');
    } else say('error', errorText(res.status, res.body));
    render();
  }

  async function change(category, on) {
    if (state.saving.has(category)) return;
    // A read already on its way may predate this change; its answer is no longer wanted.
    state.request++;
    state.saving.set(category, on);
    render();
    const res = await api('PUT', `/api/v1/notifications/${encodeURIComponent(category)}`, { on });
    state.saving.delete(category);
    if (res.status === 200) {
      const saved = categoryIn(res.body, category)?.on ?? on;
      state.view = withCategory(state.view, category, saved);
      const name = t(`web.notifications.categories.${category}`);
      say(null, '');
      announce(t(saved ? 'web.notifications.turnedOn' : 'web.notifications.turnedOff', { category: name }));
    } else {
      const text = errorText(res.status, res.body);
      say('error', text);
      announce(text);
    }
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
            el('th', { class: 'send' }, t('web.notifications.columns.send')),
          )),
          el('tbody', {}, group.categories.map(row)),
        )),
      ));
    }
  }

  function row(category) {
    const name = t(`web.notifications.categories.${category.id}`);
    const saving = state.saving.has(category.id);
    const box = el('input', {
      type: 'checkbox',
      disabled: category.locked || saving,
      'aria-label': name,
      on: { change: (event) => void change(category.id, event.target.checked) },
    });
    // Set as a property, never an attribute: the attribute is only the starting state.
    box.checked = saving ? state.saving.get(category.id) : category.on;
    return el('tr', { 'data-category': category.id },
      el('td', { class: 'category' }, name),
      el('td', { class: 'send' }, el('label', { class: 'check' }, box, category.locked ? el('span', {}, t('web.notifications.always')) : null)),
    );
  }

  return { state, load, render };
}

function categoryIn(view, id) {
  for (const group of view?.groups ?? []) for (const category of group.categories) if (category.id === id) return category;
  return null;
}

function withCategory(view, id, on) {
  return view && {
    ...view,
    groups: view.groups.map((group) => ({
      ...group,
      categories: group.categories.map((category) => (category.id === id ? { ...category, on } : category)),
    })),
  };
}
