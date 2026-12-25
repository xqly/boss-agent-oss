/** Only an Intern opens a tab. Tabs an earlier page saved for Leaders or Projects are dropped. */
function keyOf(tab) {
  if (tab?.kind !== 'task' || typeof tab.node !== 'string' || !tab.node || typeof tab.id !== 'string' || !tab.id) return null;
  return JSON.stringify([tab.kind, tab.node, tab.id]);
}

/**
 * The route owns selection. Leaving for any other page deselects, without closing anything.
 * `markOf(tab)` is what the Intern shows in the Workspace, `{word, tone, stale}`, or null
 * while it stands by: a dot in its hue before the ×, the word in the tooltip and for
 * screen readers. A phone lists the tabs instead (phone.js), and hears of each change.
 */
export function createWorkspaceTabs({ root, icon, t, navigate, onClose, changed = () => {}, markOf = () => null, storage = () => sessionStorage }) {
  const tabs = new Map();
  const rows = new Map();
  let user = null;
  let active = null;
  let recent = [];
  /** The last tab has closed with its page still on screen: the strip keeps its room until another page opens. */
  let holding = false;
  /** Closed from the list while its page is on screen: it gets a tab again once another page has been open. */
  let dismissed = null;
  const storageKey = () => `boss.hub.workspaceTabs:${user}`;

  function persist() {
    try {
      storage().setItem(storageKey(), JSON.stringify({ tabs: [...tabs.values()], recent }));
    } catch { /* Storage unavailable; navigation still works in memory. */ }
  }

  function setUser(id) {
    if (user === id) return;
    user = id;
    active = null;
    recent = [];
    holding = false;
    dismissed = null;
    tabs.clear();
    rows.clear();
    root.replaceChildren();
    if (user != null) {
      try {
        const saved = JSON.parse(storage().getItem(storageKey()));
        for (const tab of Array.isArray(saved?.tabs) ? saved.tabs : []) {
          const key = keyOf(tab);
          if (key && typeof tab.label === 'string' && tab.label) tabs.set(key, tab);
        }
        const order = Array.isArray(saved?.recent) ? saved.recent : [];
        recent = [...new Set([...order.filter((key) => tabs.has(key)), ...tabs.keys()])];
      } catch { /* Ignore unreadable state and keep the current route usable. */ }
    }
    render();
  }

  function visit(tab) {
    if (user == null) return;
    const key = keyOf(tab);
    if (key && key === dismissed) return;
    dismissed = null;
    const old = tabs.get(key);
    const label = key && (tab.label || old?.label || tab.id);
    if (key === active && (!key || label === old?.label)) return;
    active = key;
    if (key) {
      tabs.set(key, { kind: tab.kind, node: tab.node, id: tab.id, label });
      recent = [key, ...recent.filter((item) => item !== key)];
      persist();
    }
    render();
    if (key) reveal(key);
  }

  // Only move this strip; scrollIntoView can also jump the conversation or the page.
  function reveal(key) {
    const bounds = root.getBoundingClientRect();
    const tab = rows.get(key).row.getBoundingClientRect();
    if (tab.left < bounds.left) root.scrollLeft += tab.left - bounds.left;
    else if (tab.right > bounds.right) root.scrollLeft += tab.right - bounds.right;
  }

  /** Closing the selected tab opens the one visited before it; without `follow`, the page on screen stays and no tab is selected. */
  function close(key, follow = true) {
    if (!tabs.has(key)) return;
    const tab = tabs.get(key);
    const focused = rows.get(key).row.contains(root.ownerDocument.activeElement);
    tabs.delete(key);
    recent = recent.filter((item) => item !== key);
    rows.get(key).row.remove();
    rows.delete(key);
    const closingActive = key === active;
    if (closingActive) active = follow ? recent[0] ?? null : null;
    holding = !tabs.size && !(closingActive && follow);
    persist();
    render();
    if (closingActive && follow) {
      if (active) reveal(active);
      navigate(tabs.get(active) ?? null);
    }
    onClose?.(tab);
    if (focused) rows.get(active ?? recent[0])?.open.focus({ preventScroll: true });
  }

  function makeRow(key) {
    const doc = root.ownerDocument;
    const row = doc.createElement('div');
    row.className = 'workspace-tab';
    const open = doc.createElement('button');
    open.type = 'button';
    open.className = 'workspace-tab-open';
    const label = doc.createElement('span');
    label.className = 'workspace-tab-label';
    const dot = doc.createElement('span');
    dot.className = 'workspace-tab-state';
    dot.hidden = true;
    const spoken = doc.createElement('span');
    spoken.className = 'visually-hidden';
    open.append(icon('bot'), label, dot, spoken);
    open.addEventListener('click', () => { if (active !== key) navigate(tabs.get(key)); });
    const dismiss = doc.createElement('button');
    dismiss.type = 'button';
    dismiss.className = 'workspace-tab-close';
    dismiss.append(icon('x'));
    dismiss.addEventListener('click', () => close(key));
    row.append(open, dismiss);
    root.append(row);
    return { row, open, label, dot, spoken, dismiss };
  }

  function render() {
    root.hidden = !tabs.size && !holding;
    for (const [key, tab] of tabs) {
      if (!rows.has(key)) rows.set(key, makeRow(key));
      const { row, open, label, dot, spoken, dismiss } = rows.get(key);
      if (label.textContent !== tab.label) label.textContent = tab.label;
      const mark = markOf(tab);
      const word = mark && (mark.stale ? t('web.sessions.lastKnown', { status: mark.word }) : mark.word);
      dot.hidden = !mark;
      dot.className = mark ? `workspace-tab-state tone-${mark.tone}` : 'workspace-tab-state';
      // Read after the name, as the tooltip has it.
      spoken.textContent = mark ? ` · ${word}` : '';
      open.title = mark ? `${tab.label} · ${word}` : tab.label;
      dismiss.title = t('web.tabs.close', { name: tab.label });
      dismiss.setAttribute('aria-label', dismiss.title);
      row.classList.toggle('is-active', key === active);
      if (key === active) open.setAttribute('aria-current', 'page');
      else open.removeAttribute('aria-current');
    }
    changed();
  }

  return {
    setUser, visit, refresh: render,
    /** The open conversations, the last one visited first: `{ …tab, mark, current }`. */
    get open() { return recent.map((key) => ({ ...tabs.get(key), mark: markOf(tabs.get(key)), current: key === active })); },
    /** Closes tabs and nothing else: the page on screen stays, even when its own tab is one of them. */
    dismiss(...closed) {
      const keys = closed.length ? closed.map(keyOf) : [...tabs.keys()];
      if (keys.includes(active)) dismissed = active;
      for (const key of keys) close(key, false);
    },
    /** The Intern was archived: its tab closes, and whatever page is on screen stays where it is. */
    drop(tab) { close(keyOf(tab), false); },
    /** Another page opens: a strip kept for its room alone goes. */
    leave() {
      if (!holding) return;
      holding = false;
      render();
    },
    signOut() {
      if (user != null) {
        try { storage().removeItem(storageKey()); } catch { /* Storage unavailable. */ }
      }
      setUser(null);
    },
  };
}
