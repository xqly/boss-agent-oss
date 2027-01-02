import { enterPressed, escapePressed, written } from './boxes.js';

/**
 * Finding words in the open conversation (ADR-0061): the places its Leader counted, marked where
 * they stand, and gone through from the newest back.
 *
 * It looks through the words the page shows, message by message. The browser paints the marks
 * (`CSS.highlights`), so nothing on the page changes for them: a reply being written, a selection
 * and a button under a finger stay as they are. A browser without them is taken to each place all
 * the same.
 */

/** These stand on lines of their own, so a word does not run from one into the next. */
const BLOCKS = new Set(['P', 'DIV', 'UL', 'OL', 'LI', 'PRE', 'BLOCKQUOTE', 'TABLE', 'TR', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'HR', 'BR']);
/** While a reply is being written, its words are looked through this often. */
const AGAIN_MS = 250;

/** What an element says as one text, and where in it each of its text nodes begins. */
function wordsOf(element) {
  const nodes = [];
  let text = '';
  const walk = (parent) => {
    for (const child of parent.childNodes) {
      if (child.nodeType === 3) {
        nodes.push({ node: child, at: text.length });
        text += child.data;
      } else if (child.nodeType === 1) {
        const apart = BLOCKS.has(child.tagName) ? '\n' : /^T[DH]$/.test(child.tagName) && child.previousElementSibling ? ' · ' : '';
        text += apart;
        walk(child);
        if (apart === '\n') text += apart;
      }
    }
  };
  walk(element);
  return { text, nodes };
}

/** The text node that has the character `at` of a text, and where it begins. */
function nodeAt(nodes, at) {
  let [low, high] = [0, nodes.length - 1];
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (nodes[middle].at <= at) low = middle;
    else high = middle - 1;
  }
  return nodes[low];
}

/**
 * `list` holds the conversation's rows, of which one with a `.text` is a message, and `thread` is
 * its `createThread`. `bar`, with its `field`, `count`, `older`, `newer` and `close`, shows while
 * something is looked for. `closed()` is called once that is over.
 */
export function createFind({ bar, field, count, older, newer, close: closer, list, thread, createFinder, closed = () => {} }) {
  const view = list.ownerDocument.defaultView;
  const marks = view.Highlight && view.CSS?.highlights ? view.CSS.highlights : null;
  /** Each message's words, read again only when it is drawn again. */
  const read = new WeakMap();
  /** Every place, oldest first: `{ key, nth, range }`, by its message and its order in it. */
  let places = [];
  let at = -1;
  /** The conversation is still to be taken to the place it was opened for. */
  let landing = false;
  let again = 0;

  const on = () => !bar.hidden;

  /** A place as the browser marks it. There may be thousands, and this kind costs a page that changes nothing. */
  function rangeOf({ nodes }, { from, to }) {
    const [first, last] = [nodeAt(nodes, from), nodeAt(nodes, to - 1)];
    return new view.StaticRange({
      startContainer: first.node, startOffset: Math.min(from - first.at, first.node.data.length),
      endContainer: last.node, endOffset: Math.min(to - last.at, last.node.data.length),
    });
  }

  /** Finds every place anew; `best` is the one to be taken to first. */
  function look() {
    const finder = createFinder(field.value);
    const messages = finder ? [...list.children].flatMap((row) => {
      const element = row.querySelector(':scope > .text');
      if (!element) return [];
      // A row's own words never change: what does is another row.
      if (!read.has(element)) read.set(element, wordsOf(element));
      return [{ key: row.dataset.line, words: read.get(element) }];
    }) : [];
    const found = finder?.find(messages.map(({ words }) => words.text)) ?? { places: [], best: -1 };
    let nth = 0;
    let before = -1;
    places = found.places.map((place) => {
      nth = place.text === before ? nth + 1 : 0;
      before = place.text;
      return { key: messages[place.text].key, nth, range: rangeOf(messages[place.text].words, place) };
    });
    return found.best;
  }

  function paint() {
    count.textContent = places.length > 0 ? `${at + 1}/${places.length}` : field.value.trim() ? '0/0' : '';
    older.disabled = newer.disabled = places.length === 0;
    if (!marks) return;
    const [others, now] = [new view.Highlight(), new view.Highlight()];
    places.forEach(({ range }, index) => (index === at ? now : others).add(range));
    now.priority = 1;
    marks.set('found', others);
    marks.set('found-now', now);
  }

  /** Takes the conversation to the present place, by a range that knows when its message is drawn anew. */
  function show() {
    const { startContainer, startOffset, endContainer, endOffset } = places[at].range;
    const range = list.ownerDocument.createRange();
    range.setStart(startContainer, startOffset);
    range.setEnd(endContainer, endOffset);
    thread.show(range);
  }

  /** To the place that says the most of it, the newest of those. */
  function land() {
    at = look();
    paint();
    if (at >= 0) show();
  }

  /** The conversation was drawn again: the same place is found in it, wherever it stands now. */
  function update() {
    clearTimeout(again);
    again = 0;
    if (!on()) return;
    const was = places[at];
    const best = look();
    const same = was ? places.findIndex(({ key, nth }) => key === was.key && nth === was.nth) : -1;
    at = same >= 0 ? same : was ? Math.min(at, places.length - 1) : best;
    paint();
    if (thread.held && places[at]) show();
  }

  function step(by) {
    // The places may be in rows that were drawn again just now.
    if (again) update();
    if (places.length === 0) return;
    at = (at + by + places.length) % places.length;
    paint();
    show();
  }

  function open(text = '') {
    bar.hidden = false;
    field.value = text;
    places = [];
    at = -1;
    landing = text !== '';
    paint();
  }

  function close() {
    if (!on()) return;
    bar.hidden = true;
    clearTimeout(again);
    again = 0;
    landing = false;
    places = [];
    marks?.delete('found');
    marks?.delete('found-now');
    thread.release();
    closed();
  }

  const typed = (event) => {
    if (written(event)) land();
  };
  field.addEventListener('input', typed);
  field.addEventListener('compositionend', typed);
  bar.addEventListener('keydown', (event) => {
    if (escapePressed(event)) close();
    else if (event.target === field && enterPressed(event)) step(event.shiftKey ? 1 : -1);
    else return;
    event.preventDefault();
  });
  // A press leaves the cursor, and the phone's keyboard, as they are.
  bar.addEventListener('mousedown', (event) => { if (event.target.closest('button')) event.preventDefault(); });
  older.addEventListener('click', () => step(-1));
  newer.addEventListener('click', () => step(1));
  closer.addEventListener('click', close);

  return {
    get on() { return on(); },
    open,
    close,
    /** The conversation was drawn; `whole` once its history is in it. */
    redrawn(whole) {
      if (!on()) return;
      if (landing && whole) {
        landing = false;
        land();
      } else if (!landing) again ||= setTimeout(update, AGAIN_MS);
    },
  };
}
