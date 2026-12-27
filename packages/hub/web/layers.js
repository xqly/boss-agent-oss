/**
 * What Back does on a phone (ADR-0053): it closes what lies over the page, then goes to the
 * page before, and leaves the app only from the whole list of Interns.
 *
 * Every page is a step in the browser's history. On a phone so is each layer over a page: the
 * menu, a conversation's Properties, its side chats, the open conversations.
 *
 * - Back takes the top step away; when that is a layer's, the layer closes and the page stays.
 * - A layer closed in any other way takes its step back, so no press of Back does nothing.
 * - A page opened from inside a layer takes the layer's step over: Back from it leads to the page
 *   the layer lay on.
 * - An address opened from outside, as a tapped notification opens a conversation, gets the list
 *   put under it: Back leads there first.
 *
 * `history` is the browser's own; the page writes to the one returned here instead, which keeps
 * count. `active()` says whether the page is laid out for a phone; elsewhere nothing is a layer.
 * `list()` is the whole list's `{ state, address }`, and `isList(hash)` whether an address is a
 * list's. `tell(can)` hears whether Back has somewhere to go in the page, each time that changes.
 */
export function createLayers({ history: browser, location, active, list, isList, tell = () => {} }) {
  /** The layer over the page: `{ name, close }`. */
  let open = null;
  /** The address the page itself is stepping back to: it is on screen already. */
  let returning = null;
  /** The browser has been asked to go past a step with nothing to show, and has not answered yet. */
  let passing = false;
  let told = null;

  const hashOf = (address) => {
    const text = String(address);
    return text.includes('#') ? text.slice(text.indexOf('#')) : '';
  };
  /** `depth` steps of the page's own lie under this one; `list` and `over` say whether it, and the one under it, is a list. */
  const step = () => browser.state?.bossStep ?? { depth: 0, list: isList(location.hash), over: false };

  function report() {
    // The whole list is the first page, however the Boss came to it.
    const can = !!open || (step().depth > 0 && location.hash !== '');
    if (can !== told) tell(told = can);
  }

  function push(state, title, address) {
    const here = step();
    // A file opened from a side chat lies over it: the side chat stays, and so does its step.
    const taken = !!browser.state?.bossLayer && !(open && state?.bossFile);
    const next = { depth: here.depth + (taken ? 0 : 1), list: isList(address === undefined ? location.hash : hashOf(address)), over: taken ? here.over : here.list };
    browser[taken ? 'replaceState' : 'pushState']({ ...state, bossStep: next }, title, address);
    report();
  }

  /** What the page says of the step it is on, which stays the step it was. */
  function replace(state, title, address) {
    const layer = browser.state?.bossLayer;
    const here = step();
    const hash = address === undefined ? location.hash : hashOf(address);
    const kept = layer && hash === location.hash ? { bossLayer: layer } : {};
    browser.replaceState({ ...state, ...kept, bossStep: { ...here, list: isList(hash) } }, title, address);
    report();
  }

  /** This address was opened from outside the page: on a phone the list goes under it. */
  function adopt(depth) {
    const { hash } = location;
    const state = browser.state;
    if (active() && !isList(hash)) {
      const under = list();
      browser.replaceState({ ...under.state, bossStep: { depth, list: true, over: false } }, '', under.address);
      browser.pushState({ ...state, bossStep: { depth: depth + 1, list: false, over: true } }, '', hash);
    } else browser.replaceState({ ...state, bossStep: { depth, list: isList(hash), over: false } }, '');
  }

  /** A layer that closed leaves its step behind, unless a page opened from it has taken it in the same turn. */
  function settle() {
    if (open || !browser.state?.bossLayer) return;
    returning = location.hash;
    browser.back();
  }

  let depth = 0;
  return {
    history: {
      get state() { return browser.state; },
      pushState: (state, title, address) => { push(state, title, address); depth = step().depth; },
      replaceState: replace,
      go: (by) => browser.go(by),
      back: () => browser.back(),
    },

    /** The page has loaded. A layer that was open before a reload is not any more, and its step goes too. */
    start() {
      if (!browser.state?.bossStep) adopt(0);
      depth = step().depth;
      report();
      settle();
    },

    /**
     * The browser is on another step: Back, Forward, or an address from outside. True when the
     * page has nothing to follow, because only a layer went.
     */
    arrived() {
      const left = open;
      const mine = returning === location.hash;
      returning = null;
      if (!browser.state?.bossStep) {
        open = null;
        left?.close();
        adopt(depth + 1);
        depth = step().depth;
        report();
        return false;
      }
      const same = step().depth === depth - 1 && !browser.state.bossLayer;
      depth = step().depth;
      if (left && browser.state.bossLayer !== left.name) {
        open = null;
        left.close();
        report();
        return same;
      }
      // The step of a layer that is not open has nothing to show: on to the page under it. One Back is heard twice where the address changes.
      if (!left && browser.state.bossLayer) {
        if (!passing) browser.back();
        passing = true;
        return true;
      }
      passing = false;
      report();
      return mine;
    },

    /** `name` opened over the page; `close()` closes it when Back is pressed. */
    opened(name, close) {
      if (open?.name === name) {
        open.close = close;
        return;
      }
      if (!active()) return;
      const here = step();
      const taken = !!browser.state?.bossLayer;
      browser[taken ? 'replaceState' : 'pushState']({ ...browser.state, bossLayer: name, bossStep: { ...here, depth: here.depth + (taken ? 0 : 1), over: here.list } }, '');
      depth = step().depth;
      open = { name, close };
      report();
    },

    /** `name` closed, whoever closed it. */
    closed(name) {
      if (open?.name !== name) return;
      open = null;
      setTimeout(settle, 0);
      report();
    },

    /** Closes whatever lies over the page, as Back would. */
    close() {
      open?.close();
    },

    /** Says where Back stands after a step that `arrived` did not follow: the Admin's page has no layers and no list. */
    report,

    /** The page on screen is done with: the next one takes its step, and Back does not lead to it again. */
    finish() {
      browser.replaceState({ ...browser.state, bossLayer: 'done' }, '');
    },

    /** Whether the step under this page is a list, so that Back is the way to it. */
    get overList() { return step().depth > 0 && step().over; },
    /** Whether the Boss came to this page from another. */
    get entered() { return step().depth > 0; },
  };
}
