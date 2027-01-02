/**
 * Searching the Interns (ADR-0061): by what they are called, by their Projects and by what was said
 * in their conversations.
 *
 * Each Leader looks through its own and is asked by itself, so that a slow one holds up nobody;
 * what they find is one list. A search stays within the Leader, Project or Repository whose list
 * it was opened from, and within what Show shows, until the Boss widens either.
 *
 * Here is what is asked and what has come of it. The page draws it: in the table on a wide screen,
 * and as a page of its own on a phone (phone.js).
 */
import { historyArchiveFor, isSideChat, showsSession, t } from './logic.js';

/** The Leaders are asked once the typing has rested this long. */
const REST_MS = 300;
/** What has been found by then is shown; a Leader still looking adds its own when it answers. */
const WAIT_MS = 1_000;
/** So many Interns are listed at first, and with each press on. */
const LISTED = 50;
/** The searches offered while nothing is typed, on this browser, for each account. */
const RECENT = 5;
export const RECENT_KEY = 'boss.hub.searches:';
/** Every Leader, and every Project and Repository of theirs. */
const EVERYWHERE = { node: null, project: null, repository: null };

/**
 * `ask(node, { text, archive, scope })` asks one Leader and gives its answer, `{ status, body }`.
 * `nodes()` are the Leaders, `known(node, id)` an Intern as the page has it now, and `user()` who
 * is signed in. `changed(anew)` is called when there is something else to show; `anew` when that
 * is another search's.
 */
export function createSearch({ ask, nodes, known, user, createFinder, changed, store = () => localStorage }) {
  /** What is looked for while a search is open: `{ text, filter, scope }`. */
  let open = null;
  /** The question whose answers are shown, kept for when the Boss comes back to them; and the one that takes its place once it has some. */
  let shown = null;
  let next = null;
  let listed = LISTED;
  let rest = 0;

  const covers = ({ node }, name) => node === null || node === name;
  /** Whether every Leader that is there has answered. */
  const complete = (question) => nodes().every(({ name, online }) => !online || !covers(question.scope, name) || question.answers.has(name));

  function show(question) {
    const anew = question === next;
    if (anew) {
      shown = next;
      next = null;
      listed = LISTED;
    }
    changed(anew);
  }

  /** Asks the Leaders that are there and have not been asked this: one that has come back is asked then. */
  function askLeaders(question) {
    for (const { name, online } of nodes()) {
      if (!online) question.asked.delete(name);
      if (!online || !covers(question.scope, name) || question.asked.has(name)) continue;
      question.asked.add(name);
      void ask(name, question).then((answer) => {
        // Something else is being looked for by now.
        if (question !== next && question !== shown) return;
        // HQ could not be reached: it is asked again once it can.
        if (answer.status === 0) question.asked.delete(name);
        question.answers.set(name, answer);
        if (question === shown || question.late || complete(question)) show(question);
      });
    }
  }

  function run() {
    clearTimeout(rest);
    const finder = open && createFinder(open.text);
    if (!finder) {
      shown = next = null;
      return changed(true);
    }
    const archive = historyArchiveFor(open.filter);
    const { scope } = open;
    const key = JSON.stringify([finder.words, archive, scope.node, scope.project, scope.repository]);
    if (next?.key === key) return changed(false);
    if (shown?.key === key) {
      next = null;
      return changed(false);
    }
    const question = next = { key, text: finder.words.join(' '), archive, scope, finder, answers: new Map(), asked: new Set(), late: false };
    askLeaders(question);
    if (complete(question)) return show(question);
    setTimeout(() => {
      question.late = true;
      if (question === next && question.answers.size > 0) show(question);
    }, WAIT_MS);
    changed(false);
  }

  function start({ text = '', filter, scope }) {
    open = { text, filter, scope: { ...EVERYWHERE, ...scope } };
    run();
  }

  /** The list is itself again. What was found is kept: Back may lead to it. */
  function end() {
    clearTimeout(rest);
    open = next = null;
  }

  const recentKey = () => `${RECENT_KEY}${user() ?? ''}`;

  function recent() {
    try {
      const kept = JSON.parse(store().getItem(recentKey()));
      return Array.isArray(kept) ? kept.filter((text) => typeof text === 'string').slice(0, RECENT) : [];
    } catch {
      return [];
    }
  }

  return {
    get on() { return open !== null; },
    get text() { return open?.text ?? ''; },
    get filter() { return open?.filter ?? null; },
    get scope() { return open?.scope ?? null; },
    start,
    end,
    recent,

    /** The words in the field changed. */
    type(text) {
      open.text = text;
      clearTimeout(rest);
      if (createFinder(text)) rest = setTimeout(run, REST_MS);
      else run();
    },

    /** Looks at once, without waiting for the typing to rest. */
    now: run,

    /** Show was changed here, which leaves the list's own as it is. */
    show(filter) {
      open.filter = filter;
      listed = LISTED;
      run();
    },

    /** The same words, among every Leader's Interns. */
    widen() {
      open.scope = EVERYWHERE;
      run();
    },

    more() {
      listed += LISTED;
      changed(false);
    },

    /** The Leaders may have come or gone, or HQ be there again. */
    refresh() {
      if (open && shown) askLeaders(shown);
      if (next) askLeaders(next);
    },

    /** The search was of use: it is offered again. */
    remember() {
      const text = open?.text.trim();
      if (!text) return;
      try {
        store().setItem(recentKey(), JSON.stringify([text, ...recent().filter((each) => each !== text)].slice(0, RECENT)));
      } catch { /* A refused store: nothing is offered. */ }
    },

    /** What a step of the browser's history keeps of the search made there, and takes up again. */
    saved: () => open && { user: user(), ...open },
    take(saved) {
      if (saved && saved.user === user()) start(saved);
      else end();
    },

    /** The Interns in the answers, for what the page hears of one to be noted in them too. */
    sessions: () => [...(shown?.answers.values() ?? [])].flatMap(({ status, body }) => (status === 200 ? body.hits.map((hit) => hit.session) : [])),

    /**
     * What was found, or null while there is nothing to show yet: `{ finder, rows, total, rest, more, looking, missing }`.
     * `rows` are those to list now, the ones found by name first, each group most recently active first, and `total` how
     * many each group has; `rest`, whether more can be listed; `more`, whether a Leader found more than it named;
     * `looking`, whether one has yet to answer; `missing`, those that were not searched and why.
     */
    found() {
      if (!open || !shown) return null;
      const rows = [];
      let more = false;
      for (const [node, { status, body }] of shown.answers) {
        if (status !== 200) continue;
        more ||= body.more;
        for (const hit of body.hits) {
          // The page hears what becomes of an Intern before its Leader is asked again.
          const session = known(node, hit.session.session_id) ?? hit.session;
          if (!isSideChat(session) && showsSession(session, open.filter)) rows.push({ ...hit, session, at: hit.session.last_activity_at });
        }
      }
      // By when it was active as it was found: a row does not move while its Intern works.
      rows.sort((a, b) => b.named - a.named || b.at - a.at);
      const named = rows.filter((row) => row.named).length;
      return {
        finder: shown.finder, rows: rows.slice(0, listed), total: { named, said: rows.length - named }, rest: rows.length > listed, more,
        looking: next !== null || !complete(shown),
        missing: nodes().flatMap(({ name, online }) => {
          const status = shown.answers.get(name)?.status;
          if (!covers(shown.scope, name) || status === 200 || online && status === undefined) return [];
          return [{ name, why: !online ? 'offline' : status === 409 ? 'outdated' : 'failed' }];
        }),
      };
    },
    /** Whether the Leaders are being asked with nothing found to show meanwhile. */
    get looking() { return open !== null && shown === null && next !== null; },
  };
}

/**
 * What the page says around what was found: `{ only, looking, none, all, tail }`. `only` are the
 * words before and after the one Leader, Project or Repository that is searched, `place`, or null;
 * `looking` whether more may be found yet; `none` that nothing was, and `all` what looks among
 * every Intern instead; `tail` the lines under what was found. `show(filter)` names a choice of Show.
 */
export function searchLines(search, found, { place, show }) {
  const empty = !!found && found.rows.length === 0;
  const none = empty && !found.looking;
  const narrowed = none && search.filter !== 'all';
  return {
    only: place === null ? null : t('web.search.only', { place: '\u0000' }).split('\u0000'),
    looking: search.looking || found?.looking === true,
    none: !none ? '' : narrowed ? t('web.search.noneIn', { show: show(search.filter) }) : t('web.search.none'),
    all: narrowed ? t('web.search.inAll', { show: show('all') }) : '',
    tail: [
      found?.more ? t('web.search.more') : '',
      found?.missing.length ? t('web.search.missing', { leaders: found.missing.map(({ name, why }) => t(`web.search.${why}`, { node: name })).join(' · ') }) : '',
    ].filter(Boolean),
  };
}

/** `text` as the page writes it, with what was looked for marked in it: strings and elements, for `el` or `append`. */
export function marked(text, finder, doc = document) {
  const { places } = finder.find([text]);
  const parts = [];
  let end = 0;
  for (const { from, to } of places) {
    if (from > end) parts.push(text.slice(end, from));
    const mark = doc.createElement('mark');
    mark.textContent = text.slice(from, to);
    parts.push(mark);
    end = to;
  }
  if (end < text.length) parts.push(text.slice(end));
  return parts;
}
