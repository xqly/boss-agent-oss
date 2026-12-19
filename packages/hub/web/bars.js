/**
 * On a phone, the bars around the work fold away while the Boss reads (ADR-0045): the bar and
 * the tabs into a strip that names the page, the box to write in down to its words and Send.
 *
 * Only the Boss's own scrolling folds them, in either direction, once it has moved past
 * `FOLD_AFTER` pixels; the page's own scrolling never does: following a reply as it is
 * written, opening a conversation at its newest end, Jump to latest. They come back at the
 * page's home end (a conversation's newest message, a list's top), on a tap on the strip or
 * the box, and whenever `expand` is called: another page, another tab, a panel opened.
 */
export const FOLD_AFTER = 40;
/** How long after the finger leaves a fling's scrolling still counts as the Boss's. */
const FLING = 1000;
const SCROLL_KEYS = new Set(['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' ']);

/**
 * `scroller()` names the open page's own scroller, or null where nothing folds (a Terminal);
 * `home(scroller)` says whether it is at its home end; `foldable()` whether anything may fold
 * now, and `dockFoldable()` whether the box to write in may too (it is empty and not in use).
 */
export function createBarFolding({ app, media, scroller, home, foldable, dockFoldable, now = () => performance.now() }) {
  const doc = app.ownerDocument;
  const last = new WeakMap();
  let folded = false;
  let moved = 0;
  let touching = false;
  let touchMoved = false;
  let inputAt = -Infinity;

  function set(next) {
    if (folded === next) return;
    folded = next;
    moved = 0;
    app.classList.toggle('bars-folded', next);
    app.classList.toggle('dock-folded', next && dockFoldable());
  }

  const byBoss = () => touching || now() - inputAt < FLING;

  function onScroll(event) {
    const target = event.target;
    if (!(target instanceof doc.defaultView.Element)) return;
    const before = last.get(target);
    last.set(target, target.scrollTop);
    if (!media.matches) return;
    const own = scroller();
    // A table scrolled sideways, side chats, a menu: none of them is the page's own scrolling.
    if (!own || (target !== own && !target.contains(own))) return;
    if (before === undefined) return;
    if (home(own)) {
      set(false);
      moved = 0;
      return;
    }
    if (folded || !byBoss()) return;
    moved += Math.abs(target.scrollTop - before);
    if (moved >= FOLD_AFTER && foldable()) set(true);
  }

  doc.addEventListener('scroll', onScroll, { capture: true, passive: true });
  doc.addEventListener('touchstart', () => { touching = true; touchMoved = false; }, { capture: true, passive: true });
  doc.addEventListener('touchmove', () => { touchMoved = true; inputAt = now(); }, { capture: true, passive: true });
  const lift = () => {
    touching = false;
    // A tap that only pressed a button starts no fling; a scroll the page makes after it is the page's.
    if (touchMoved) inputAt = now();
  };
  doc.addEventListener('touchend', lift, { capture: true, passive: true });
  doc.addEventListener('touchcancel', lift, { capture: true, passive: true });
  doc.addEventListener('wheel', () => { inputAt = now(); }, { capture: true, passive: true });
  doc.addEventListener('keydown', (event) => {
    const field = event.target?.closest?.('input, textarea, select, [contenteditable="true"]');
    if (!field && SCROLL_KEYS.has(event.key)) inputAt = now();
  }, { capture: true });
  // Folded, the strip is one target: a tap on it brings the bars back, and presses nothing in them.
  const bar = app.querySelector('.topbar');
  bar?.addEventListener('click', (event) => {
    if (!folded) return;
    event.preventDefault();
    event.stopPropagation();
    set(false);
  }, { capture: true });
  // Pressing into the box to write in brings back its choices, and the bar with them.
  doc.addEventListener('focusin', (event) => {
    if (folded && event.target?.closest?.('.dock')) set(false);
  });
  media.addEventListener?.('change', () => { if (!media.matches) set(false); });

  return {
    expand: () => set(false),
    get folded() { return folded; },
  };
}
