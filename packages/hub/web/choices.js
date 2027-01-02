/**
 * The page's lists of choices (ADR-0060).
 *
 * Where the browser lets it, the page draws a select's list itself (`appearance: base-select` in
 * app.css); elsewhere the system draws it, and the page hears of nothing but the choice. A list
 * the page draws is a part of the page, so the page must not take it apart while it is open, nor
 * turn to another view under it.
 */

/** How long a press that closed a list has to end before what was held back for the list is drawn. */
const PRESS_MS = 400;
/** One list may open as another closes; only after this is none of them open. */
const NEXT_MS = 100;

/** The select whose list is open, or null. While one is, one of its options has the focus. */
export function openList(doc = document) {
  const at = doc.activeElement;
  return at?.localName === 'option' ? at.closest('select') : null;
}

/** Closes the open list, if there is one, before its select is hidden: hidden first, it would be open again with it. */
export function closeList(doc = document) {
  const select = openList(doc);
  if (!select) return;
  // There is no call for it, but a list is a popover, and one that opens closes the others.
  const other = doc.createElement('div');
  other.popover = 'auto';
  doc.body.append(other);
  other.showPopover();
  other.remove();
  select.focus({ preventScroll: true });
}

/**
 * Gives `select` these options, with `value` chosen. Options it has already are left alone: new
 * ones would take the keyboard's row out of an open list.
 */
export function setChoices(select, options, value) {
  const doc = select.ownerDocument;
  const row = openList(doc) === select ? doc.activeElement.value : null;
  const same = select.children.length === options.length && options.every((option, at) => option.isEqualNode(select.children[at]));
  if (!same) select.replaceChildren(...options);
  select.value = value;
  if (same || row === null) return;
  const rows = [...select.options];
  (rows.find((option) => option.value === row) ?? rows[select.selectedIndex])?.focus({ preventScroll: true });
}

/**
 * `draw`, for a part of the page that makes its selects anew each time: held back while a list in
 * `root` is open, which would go with its select, and called once it has closed.
 */
export function afterLists(root, draw) {
  let held = null;
  const now = (args) => {
    held = null;
    draw(...args);
  };
  return (...args) => {
    const select = openList(root.ownerDocument);
    if (!select || !root.contains(select)) return now(args);
    const waiting = held !== null;
    held = args;
    if (waiting) return;
    select.addEventListener('focusout', function left({ relatedTarget }) {
      if (relatedTarget?.localName === 'option') return;
      select.removeEventListener('focusout', left);
      // Closed by a press elsewhere, which may be on something the drawing would replace.
      setTimeout(() => { if (held) now(held); }, relatedTarget === select ? 0 : PRESS_MS);
    });
  };
}

/** The mouse itself moved: a row that scrolls under it, or a finger that scrolls the list, chooses nothing. */
export function mouseMoved(event) {
  return event.pointerType === 'mouse' && (event.movementX !== 0 || event.movementY !== 0);
}

/**
 * A list opens from anywhere on its select's label, as from any part of a chip, and closes there
 * too. On a phone Back closes it and stays on the page (ADR-0053); in a menu, it closes the menu.
 */
export function wireLists(doc, layers) {
  /** The select whose list the press found open: the press closes it before its click is heard. */
  let pressed = null;
  doc.addEventListener('pointerdown', () => { pressed = openList(doc); }, { capture: true });
  doc.addEventListener('click', (event) => {
    const select = event.target.closest?.('label')?.querySelector('select');
    if (!select || select.contains(event.target) || event.defaultPrevented) return;
    // What the browser does for a label would open it again, or put the focus on the box under the open list.
    event.preventDefault();
    if (select.disabled || pressed === select) return;
    select.focus({ preventScroll: true });
    try { select.showPicker(); } catch { /* The select has the focus: a key opens it. */ }
  });
  // The row the mouse moves onto is the one Enter takes and the arrows go on from: the browser would leave those behind.
  doc.addEventListener('pointermove', (event) => {
    if (!mouseMoved(event)) return;
    const row = event.target.closest?.('option');
    const select = openList(doc);
    if (row && select?.contains(row) && row !== doc.activeElement) row.focus({ preventScroll: true });
  });
  doc.addEventListener('focusin', ({ target }) => {
    if (target.localName === 'option' && !target.closest('[popover]')) layers.opened('choices', () => closeList(doc));
  });
  doc.addEventListener('focusout', ({ target, relatedTarget }) => {
    if (target.localName !== 'option' || relatedTarget?.localName === 'option') return;
    setTimeout(() => { if (!openList(doc)) layers.closed('choices'); }, NEXT_MS);
  });
}
