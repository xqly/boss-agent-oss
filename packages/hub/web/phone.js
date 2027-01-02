/**
 * What a phone has in place of a wide screen's layout (ADR-0053): the Interns as rows in groups,
 * the pages in a bar at the screen's foot, a page for a new conversation, the open conversations
 * as a list behind their number, a conversation's ⋯ page, and its box as one line until it is
 * written in. Activity's lines and the rows of Management's tables are rows like the Interns'
 * (ADR-0057), and so is what a search found, on a page with the field in its bar (ADR-0061).
 * Which it is, a phone or not, is `media`'s to say, as it is the stylesheet's.
 *
 * Only what is shown is decided here. The page's state, its requests to HQ and every action are
 * `app.js`'s, handed over in `app`.
 */
import { escapePressed } from './boxes.js';
import { afterLists } from './choices.js';
import { drawRows } from './threads.js';
import { marked } from './search.js';
import {
  agentLabel, canArchive, countdown, formatAge, formatDays, internMark, isArchived, isSideChat, modeLabel, newestWords, phoneGroups, phoneLines, plainWords,
  projectDisplayName, reasoningLabel, requestsByIntern, requestWords, sessionActions, sessionTitle, shellHash, shellLabel, shortState, t, waitingCounts,
  workModeLabel,
} from './logic.js';

/** The projects last given a new conversation here, on this browser. */
const PLACES_KEY = 'boss.hub.places';
const PLACES_KEPT = 8;
/** The projects a new conversation offers as buttons; the others are in a menu. */
const PLACE_BUTTONS = 3;
/** What was archived says so, with the way back, for this long. */
const OUTCOME_MS = 6_000;
/** Activity moves faster than a list can be read: what the Interns say is drawn again at most this often. */
const WORDS_MS = 500;
/** A screen this much shorter than it was has a keyboard over it. */
const KEYBOARD = 140;
/** A press on a chip or on Send takes the focus out of the box first: the box waits this long before it folds. */
const REST_MS = 150;
/** These have the whole screen, without the bar of pages. */
const WHOLE = ['task', 'new', 'shell', 'search'];
/** These list Interns, and are drawn again as more is heard of one. */
const LISTS = ['overview', 'search'];
const DAY = 86_400_000;

const GROUPS = {
  waiting: 'web.waiting.title', pinned: 'web.pins.title', unread: 'web.sessions.unreadResult', working: 'common.state.working',
  idle: 'common.state.settled', quiet: 'web.sessions.quiet', exited: 'common.state.exited',
};

export function createPhone(app) {
  const { $, el, icon, state, media, layers, view, known, online, keyOf, domKey, timeOf } = app;
  const doc = $('app').ownerDocument;
  const window = doc.defaultView;
  const now = () => Date.now() + state.skew;
  const language = () => doc.documentElement.lang;

  /** A button whose press leaves the focus where it is, so that the keyboard stays up. */
  const keepFocus = (event) => event.preventDefault();

  function age(at, live = null, short = false) {
    return el('time', {
      class: 'phone-age', 'data-at': String(at), 'data-activity': live, 'data-short': short ? '' : null,
      datetime: new Date(at).toISOString(), title: timeOf(at),
    }, ageText(now() - at, short));
  }

  /** A row of one line has room for a number alone. */
  const ageText = (ms, short) => (short && ms >= DAY ? formatDays(ms) : formatAge(ms));

  function stateWords({ text, tone, expires }) {
    return el('span', { class: `phone-state tone-${tone}`, 'data-expires': expires ?? null }, text);
  }

  /** The ages and the time left to answer, each second, without drawing a row again. */
  function tick() {
    if (!media.matches) return;
    for (const time of doc.querySelectorAll('.phone-age')) {
      const text = ageText(now() - Number(time.dataset.at), time.dataset.short !== undefined);
      if (time.textContent !== text) time.textContent = text;
    }
    for (const left of doc.querySelectorAll('.phone-state[data-expires]')) {
      const text = countdown(Number(left.dataset.expires), Date.now(), state.skew).text;
      if (left.textContent !== text) left.textContent = text;
    }
    typing();
  }

  /* ── the list of Interns ──────────────────────────────────────────────── */

  let wordsTimer = 0;
  const plain = new Map();

  /** An Intern's words without their marks, worked out again only when they change. */
  function plainOf(key, text) {
    if (!text) return '';
    if (plain.get(key)?.text !== text) plain.set(key, { text, words: plainWords(text) });
    return plain.get(key).words;
  }

  /** What an Intern's row says of it, and in which hue. */
  function stateOf({ session, requests, mark, kind }) {
    if (requests.length > 0) {
      const [first] = requests;
      const word = mark?.word ?? t('common.state.parked');
      if (first.stale) return { text: t('web.sessions.lastKnown', { status: word }), tone: 'neutral' };
      const left = countdown(first.expires_at, Date.now(), state.skew);
      return { text: left?.text ?? word, tone: left?.expired ? 'neutral' : 'waiting', expires: left && !left.expired ? first.expires_at : null };
    }
    if (isArchived(session)) return { text: t('web.archive.show.archived'), tone: 'neutral' };
    if (kind === 'working' && mark.tone === 'settled') return { text: t('web.background.running', { count: session.background.tasks }), tone: 'working' };
    if (mark) return { text: mark.stale ? t('web.sessions.lastKnown', { status: mark.word }) : mark.word, tone: mark.tone };
    return shortState(session, online(session.node));
  }

  function internRow(group, row, { words, shared, grouped }) {
    const { session, requests, kind } = row;
    // A pinned one with nothing to show is there to be found, not read.
    const oneLine = (kind === 'quiet' || kind === 'exited' || group === 'pinned' && kind === 'idle') && !isArchived(session);
    // Away from the pinned ones' own group, a pin says what it is.
    const pinned = state.pins?.has(row.key) && !isArchived(session) && !(grouped && group === 'pinned');
    const title = sessionTitle(session);
    const said = oneLine ? '' : requests.length > 0 ? requestWords(requests[0])
      : plainOf(row.key, (kind === 'working' && words.get(row.key)?.body) || session.last_turn?.text);
    const status = stateOf(row);
    const more = requests.length > 1 ? t('web.task.pendingRequests', { count: requests.length }) : '';
    // The list of one Project says its name once, in the bar.
    const place = state.project !== null ? '' : placeIn(session, shared);
    // What waits on the Boss is answered, not put away.
    const act = isArchived(session) ? 'unarchive' : group !== 'waiting' && canArchive(session) ? 'archive' : null;
    const away = !online(session.node);
    const held = away || state.archiving.has(row.key);
    const key = domKey(session);
    const at = requests.length > 0 ? row.at : session.last_activity_at ?? row.at;
    const live = requests.length > 0 ? null : key;
    const lines = kind === 'waiting' || kind === 'unread' ? 3 : 2;
    return {
      key: `intern:${key}`, said,
      // An age moves by itself, and so do the words of one that is speaking (below): neither draws the row again.
      facts: [group, kind, pinned, away, title, !!said, status.expires ? null : status.text, status.tone, status.expires ?? null, more, place, act, held, live ? null : at, language()],
      draw: () => {
        const action = act && t(act === 'archive' ? 'web.archive.action' : 'web.archive.restore');
        return el('li', { class: `phone-row is-${kind}${oneLine ? ' one-line' : ''}${away && group === 'pinned' ? ' away' : ''}`, 'data-line': `intern:${key}`, 'data-key': key },
          el('a', {
            class: 'phone-row-open', href: app.taskHash(session.node, session.session_id), 'data-role': 'open',
            on: { click: app.inPlace(() => app.openTask(session.node, session.session_id)) },
          },
            el('span', { class: 'phone-row-title' }, pinned ? [icon('pin'), el('span', { class: 'visually-hidden' }, `${t('web.pins.title')} · `)] : null, title),
            said ? el('span', { class: `phone-row-words lines-${lines}` }, said) : null,
            oneLine ? age(at, live, true) : el('span', { class: 'phone-row-facts' }, stateWords(status),
              more ? el('span', {}, more) : null, place ? el('span', {}, place) : null, age(at, live))),
          act ? el('button', {
            type: 'button', class: 'ghost icon-button phone-row-act', 'data-role': act, disabled: held, 'aria-label': `${action} · ${title}`,
            on: { click: () => app.archive(session, act === 'archive') },
          }, act === 'archive' ? icon('archive') : action) : null);
      },
    };
  }

  const groupHead = (name, label, count) => ({
    key: `group:${name}`, facts: [count, language()],
    draw: () => el('li', { class: 'phone-group', 'data-line': `group:${name}` },
      el('h3', {}, t(label), count === null ? null : el('span', { class: 'phone-group-count' }, String(count)))),
  });

  /** The names of Projects that two Leaders have in these rows: each is told apart by its Leader. */
  function sharedNames(rows) {
    const leaders = new Map();
    for (const { session } of rows) {
      const project = projectDisplayName(session.project, session.cwd);
      leaders.set(project, new Set([...(leaders.get(project) ?? []), session.node]));
    }
    return new Set([...leaders].filter(([, nodes]) => nodes.size > 1).map(([project]) => project));
  }

  /** The Project an Intern works in, as its row says it. */
  function placeIn(session, shared) {
    const project = projectDisplayName(session.project, session.cwd);
    return project && shared.has(project) ? `${project} · ${session.node}` : project;
  }

  /** A Leader's open terminals, a line each: a phone has no Workspace beside the list to find them in. */
  function shellRows(node) {
    const shells = state.shellViews?.list(node)?.shells ?? [];
    return shells.length === 0 ? [] : [groupHead('shells', 'web.shell.title', shells.length), ...shells.map((shell) => {
      const key = `shell:${shell.shell_id}`;
      const label = shellLabel(shell, t);
      const at = shell.activity_at ?? shell.created_at;
      return {
        key, facts: [label, at, language()],
        draw: () => el('li', { class: 'phone-row one-line', 'data-line': key, 'data-key': key },
          el('a', {
            class: 'phone-row-open', href: shellHash(node, shell.shell_id), 'data-role': 'open',
            on: { click: app.inPlace(() => app.openShell(node, shell.shell_id)) },
          }, icon('terminal'), el('span', { class: 'phone-row-title' }, label), age(at, null, true))),
      };
    })];
  }

  /**
   * Draws the Interns in view as a phone lists them, and says so; elsewhere the table does.
   * `sessions` are the rows the filter leaves, in its order. The groups are the default list's:
   * any other shows one kind of Intern, or all of them, and keeps its order.
   */
  function list(sessions) {
    const box = $('phone-list');
    box.hidden = !media.matches;
    if (!media.matches) return false;
    // What became of a dismissal is told as the rows are drawn, and it was asked for in the conversation.
    if (state.task) dismissal(app.taskSession());
    const grouped = state.states === 'unarchived';
    const listed = new Set(sessions.map(keyOf));
    const requests = app.waiting().filter((item) => item.kind !== 'unread' && app.inView(item)
      && (grouped || listed.has(keyOf({ node: item.node, session_id: item.session_id }))));
    const groups = phoneGroups(sessions, requests, { now: Date.now(), skew: state.skew, known, pins: state.pins ?? undefined });
    const context = { grouped, words: newestWords(state.feed), shared: sharedNames(groups.flatMap((group) => group.rows)) };
    let rows;
    if (grouped) {
      rows = groups.map(({ name, rows: interns }) => [groupHead(name, GROUPS[name], interns.length), ...interns.map((row) => internRow(name, row, context))]);
      // Only what waits on the Boss and what is pinned come before them.
      if (state.selected !== null && state.project === null) {
        rows.splice(groups.filter(({ name }) => name === 'waiting' || name === 'pinned').length, 0, shellRows(state.selected));
      }
      rows = rows.flat();
    } else {
      const placed = new Map(groups.flatMap(({ name, rows: interns }) => interns.map((row) => [row.key, [name, row]])));
      rows = sessions.filter((session) => placed.has(keyOf(session))).map((session) => internRow(...placed.get(keyOf(session)), context));
    }
    drawSaid(box, rows);
    $('sessions-empty').hidden = groups.length > 0 || !grouped;
    return true;
  }

  /* ── what a search found (ADR-0061) ───────────────────────────────────── */

  /** An Intern that was found: what the list says of it, with the words looked for marked, or the sentence of its conversation that has them. */
  function foundRow(hit, { finder, requests, words, shared, within }) {
    const { session, places } = hit;
    const key = keyOf(session);
    const id = domKey(session);
    const own = requests.get(key) ?? [];
    const mark = internMark(session, own);
    const title = sessionTitle(session);
    const status = stateOf({ session, requests: [], mark, kind: mark ? 'working' : 'idle' });
    const live = hit.said ? null : own.length > 0 ? requestWords(own[0])
      : plainOf(key, (mark?.tone === 'working' && words.get(key)?.body) || session.last_turn?.text);
    const place = within ? '' : placeIn(session, shared);
    const at = session.last_activity_at;
    const write = (text) => marked(text, finder, doc);
    return {
      key: `found:${id}`, said: live, write,
      facts: [finder.words.join(' '), hit.said?.kind, hit.said?.text, !!live, places, title, !!mark, status.text, status.tone, place, language()],
      draw: () => el('li', { class: `phone-row is-${mark ? 'working' : 'idle'}`, 'data-line': `found:${id}`, 'data-key': id },
        el('a', {
          class: 'phone-row-open', href: app.taskHash(session.node, session.session_id), 'data-role': 'open', on: { click: app.inPlace(() => app.openFound(hit)) },
        },
          el('span', { class: 'phone-row-title' }, write(title)),
          hit.said ? el('span', { class: 'phone-row-words lines-2' }, hit.said.kind === 'prompt' ? t('web.search.you') : null, write(hit.said.text))
            : live ? el('span', { class: 'phone-row-words lines-2' }, write(live)) : null,
          el('span', { class: 'phone-row-facts' }, stateWords(status), place ? el('span', {}, write(place)) : null, age(at, id),
            places > 1 ? el('span', { class: 'whole' }, t('web.search.places', { count: places })) : null))),
    };
  }

  /** A line among the rows that is no Intern's: what the page says around them. */
  const line = (name, facts, ...parts) => ({
    key: `line:${name}`, facts: [...facts, language()],
    draw: () => el('li', { class: `search-${name}`, 'data-line': `line:${name}` }, ...parts),
  });

  /** One of the searches made last, a press away. */
  const recentRow = (text) => ({
    key: `recent:${text}`, facts: [],
    draw: () => el('li', { class: 'phone-row one-line', 'data-line': `recent:${text}`, 'data-key': `recent:${text}` },
      el('button', { type: 'button', class: 'phone-row-open', 'data-role': 'open', on: { click: () => app.searchFor(text) } },
        icon('search'), el('span', { class: 'phone-row-title' }, text))),
  });

  /** Draws the search page: what was found, or what was searched for last while nothing is typed. */
  function found() {
    const { search } = app;
    const now = search.found();
    const lines = app.searchLines(now);
    const rows = [];
    if (lines.only) {
      const [before, after] = lines.only;
      const place = app.searchPlace();
      rows.push(line('only', [place], el('span', {}, before, el('b', {}, place), after),
        el('button', { type: 'button', on: { click: () => search.widen() } }, t('web.search.everywhere'))));
    }
    if (!search.text.trim()) {
      const recent = search.recent();
      if (recent.length > 0) rows.push(groupHead('recent', 'web.search.recent', null), ...recent.map(recentRow));
    } else if (now) {
      const context = {
        finder: now.finder, words: newestWords(state.feed), shared: sharedNames(now.rows), within: search.scope.project !== null,
        requests: requestsByIntern(app.waiting().filter((item) => item.kind !== 'unread'), { now: Date.now(), skew: state.skew, known }),
      };
      for (const name of ['named', 'said']) {
        const own = now.rows.filter((hit) => hit.named === (name === 'named'));
        if (own.length > 0) rows.push(groupHead(name, `web.search.${name}`, now.total[name]), ...own.map((hit) => foundRow(hit, context)));
      }
    }
    if (lines.none) {
      rows.push(line('none', [lines.none, lines.all], el('p', {}, lines.none),
        lines.all ? el('button', { type: 'button', on: { click: () => search.show('all') } }, lines.all) : null));
    }
    if (lines.looking) rows.push(line('looking', [], t('web.search.looking')));
    if (lines.tail.length > 0) rows.push(line('tail', lines.tail, ...lines.tail.map((text) => el('p', {}, text))));
    const box = $('search-list');
    drawSaid(box, rows);
    app.watchEnd(box.lastElementChild, now?.rest === true);
  }

  /**
   * Draws `rows` in `box`; `said` is a row's words, which are changed in place, as `write` has them. A row
   * drawn again under a finger would lose the press, and an Intern speaks twice a second.
   */
  function drawSaid(box, rows) {
    const focused = box.contains(doc.activeElement)
      ? { key: doc.activeElement.closest('[data-key]')?.dataset.key, role: doc.activeElement.dataset.role } : null;
    drawRows(box, rows);
    const drawn = new Map([...box.children].map((node) => [node.dataset.line, node]));
    for (const { key, said, write = (text) => [text] } of rows) {
      const words = said && drawn.get(key).querySelector('.phone-row-words');
      if (words && words.textContent !== said) words.replaceChildren(...write(said));
    }
    if (focused && !box.contains(doc.activeElement)) {
      [...box.children].find((row) => row.dataset.key === focused.key)?.querySelector(`[data-role="${focused.role}"]`)?.focus({ preventScroll: true });
    }
  }

  /** Something the list says has changed: it is drawn again, soon. */
  function heard(ms = WORDS_MS) {
    if (!media.matches || wordsTimer || !LISTS.includes(view())) return;
    wordsTimer = setTimeout(() => {
      wordsTimer = 0;
      if (LISTS.includes(view())) app.redraw();
    }, ms);
  }

  /* ── Activity ─────────────────────────────────────────────────────────── */

  const told = new WeakMap();

  /** What a line of Activity says, in running words. A line whose words change is another item. */
  function toldIn(item) {
    if (!told.has(item)) {
      const words = item.spoken ? plainWords(item.body) : item.body;
      // The agent's words speak for themselves, unless there are none or the Turn went wrong.
      const alone = item.spoken && words && !['error', 'info'].includes(item.tone);
      told.set(item, alone ? words : [item.writing ? t('web.feed.writing') : item.title, words].filter(Boolean).join(' · '));
    }
    return told.get(item);
  }

  /** A line of Activity: who, its category and how long ago, over what was said. All but the category opens the conversation. */
  function activityRow(item) {
    const { node, session: id, category, at } = item;
    const key = `line:${item.line}`;
    const said = toldIn(item);
    // One that has ended is in no list, and the page may still have heard its Title.
    const title = id ? sessionTitle(known(node, id) ?? state.sessionProjects.get(keyOf({ node, session_id: id })) ?? { session_id: id }) : node;
    return {
      key, said, facts: ['phone', title, category, at, !!said, language()],
      draw: () => el('li', { class: 'phone-row', 'data-line': key, 'data-key': key },
        el('a', {
          class: 'phone-row-title', href: id ? app.taskHash(node, id) : app.serverHash(node), 'data-role': 'open',
          on: { click: app.inPlace(() => (id ? app.openTask(node, id) : app.openServer(node))) },
        }, title),
        el('button', { type: 'button', class: 'chip kind', 'data-role': 'category', on: { click: () => app.openCategory(category) } }, t(`web.notifications.categories.${category}`)),
        age(at),
        said ? el('span', { class: 'phone-row-words' }, said) : null),
    };
  }

  /** Draws Activity's lines as a phone has them, and says so. */
  function activity(items) {
    if (media.matches) drawSaid($('feed'), items.map(activityRow));
    return media.matches;
  }

  /* ── a management page's rows ─────────────────────────────────────────── */

  /** One part of a line (`leaderLines` in logic.js): an age, which moves by itself, whether a machine is there, with its dot, or words. */
  function part({ text, tone = null, whole = false, at, parts }) {
    if (parts) return el('span', {}, parts.map(part));
    if (at !== undefined) return age(at);
    if (tone === 'online' || tone === 'offline') return stateWords({ text, tone });
    return el('span', { class: [tone && `tone-${tone}`, whole && 'whole'].filter(Boolean).join(' ') || null }, text);
  }

  /**
   * A table's row as a phone has it (ADR-0057): its name, then a line for each of `lines`, all of it the
   * way in, and its ⋮ after them. `open` is what a press does, at `href` where that has an address.
   */
  function row({ key, name, role = 'open', href = null, open = null, lines, more = null, how = '' }) {
    const words = [
      el('span', { class: 'phone-row-title' }, name),
      ...lines.filter((parts) => parts.length > 0).map((parts) => el('span', { class: 'phone-row-line' },
        parts.flatMap((each, index) => (index > 0 ? ['\u00a0· ', part(each)] : [part(each)])))),
    ];
    const said = !open ? el('div', { class: 'phone-row-open' }, words)
      : href ? el('a', { class: 'phone-row-open', href, 'data-role': role, on: { click: app.inPlace(open) } }, words)
        : el('button', { type: 'button', class: 'phone-row-open', 'data-role': role, on: { click: open } }, words);
    return el('tr', { class: `phone-row ${how}`.trim(), 'data-key': key }, el('td', {}, said), more ? el('td', { class: 'row-actions' }, more) : null);
  }

  /* ── what was just archived, and the way back ─────────────────────────── */

  const notice = el('div', { id: 'phone-notice', class: 'phone-notice', hidden: true });
  $('app').append(notice);
  let noticed = null;
  let noticeTimer = 0;

  /** `outcome` is the last archive or restore: its row has gone, so what became of it stands over the bar of pages. */
  function archived(outcome, text, tone) {
    const said = outcome && !WHOLE.includes(view()) && media.matches ? `${keyOf(outcome.session)} ${outcome.archived} ${outcome.status}` : null;
    if (said === noticed) return;
    noticed = said;
    clearTimeout(noticeTimer);
    notice.hidden = said === null;
    if (said === null) return;
    const done = outcome.status === 200;
    notice.replaceChildren(el('p', { class: `result ${tone}` }, text), ...(done && outcome.archived ? [el('button', {
      type: 'button', class: 'ghost', on: { click: () => app.archive(outcome.session, false) },
    }, t('web.archive.restore'))] : []));
    if (outcome.status !== null) noticeTimer = setTimeout(() => { notice.hidden = true; }, OUTCOME_MS);
  }

  /* ── the bar of pages, and the one at the top ─────────────────────────── */

  let tallest = 0;
  let width = 0;
  let under = false;

  /** Whether the Boss is typing: a field has the focus and the keyboard has taken its part of the screen. */
  function typing() {
    if (window.innerWidth !== width) { width = window.innerWidth; tallest = 0; }
    tallest = Math.max(tallest, window.innerHeight);
    const field = doc.activeElement?.matches('textarea, input:not([type=checkbox], [type=radio], [type=file])');
    const next = !!field && tallest - window.innerHeight > KEYBOARD;
    if (next !== under) {
      under = next;
      $('app').classList.toggle('typing', next);
    }
  }

  /** The requests of other Interns, while one's conversation is open. */
  function others() {
    const task = state.task;
    const own = (item) => item.node === task.node && (item.session_id === task.session_id || known(item.node, item.session_id)?.side_of === task.session_id);
    return waitingCounts(app.waiting().filter((item) => item.kind !== 'unread' && !(task && own(item))), Date.now(), state.skew).open;
  }

  /** `count` is what waits on the Boss, as the Workspace counts it, and `label` the same in words. */
  function counts({ open, held }, label) {
    $('phone-nav-count').textContent = open > 0 ? String(open) : held > 0 ? String(held) : '';
    $('phone-nav-count').classList.toggle('quiet', open === 0);
    $('phone-nav-label').textContent = label;
    heard(0);
  }

  function unseen(on) {
    $('phone-nav-unseen').hidden = !on;
  }

  function bars() {
    const page = view();
    $('app').dataset.view = page;
    const whole = WHOLE.includes(page);
    $('phone-nav').hidden = !media.matches || whole;
    for (const button of $('phone-nav').querySelectorAll('[data-page]')) {
      if (button.dataset.page === page) button.setAttribute('aria-current', 'page');
      else button.removeAttribute('aria-current');
    }
    const back = $('phone-back');
    back.hidden = !media.matches || !whole;
    back.dataset.kind = page === 'new' ? 'close' : 'back';
    const waiting = media.matches && page === 'task' ? others() : 0;
    $('phone-back-count').textContent = waiting > 0 ? String(waiting) : '';
    $('phone-back-label').textContent = waiting > 0 ? t('web.nodes.pending', { count: waiting }) : '';
    $('phone-filter').hidden = !LISTS.includes(page);
    $('search-open').hidden = !media.matches || page !== 'overview';
    // Files and terminals are a Leader's or a Project's: the list of everyone has neither to offer.
    $('files-open').hidden = media.matches && state.selected === null;
    if (!media.matches) archived(null);
    rest();
  }

  $('phone-nav').addEventListener('click', (event) => {
    const page = event.target.closest('[data-page]')?.dataset.page;
    if (!page) return;
    const here = view() === page && (page !== 'overview' || state.selected === null && state.repository === null);
    if (here) app.toTop(page);
    else if (page === 'overview') app.openList();
    else app.openPage(page);
  });
  // ‹ leads to the list, whichever page the conversation was opened from; ✕ to where ＋ was pressed.
  $('phone-back').addEventListener('click', () => {
    if (view() === 'task' ? layers.overList : layers.entered) layers.history.back();
    else app.openList();
  });
  window.addEventListener('resize', typing);
  for (const type of ['focusin', 'focusout']) doc.addEventListener(type, () => setTimeout(typing, 0));

  /* ── the open conversations ───────────────────────────────────────────── */

  let shownTabs = null;

  function tabs() {
    const open = app.tabs()?.open ?? [];
    $('open-tabs-toggle').hidden = !media.matches || open.length === 0;
    $('open-tabs-count').textContent = open.length > 99 ? '99+' : String(open.length);
    if (!shownTabs) return;
    if (open.length === 0) return closeTabs();
    drawRows($('open-tabs-list'), open.map((tab) => {
      const key = JSON.stringify([tab.node, tab.id]);
      const session = known(tab.node, tab.id);
      const status = session ? shortState(session, online(tab.node)) : { tone: 'neutral', text: '' };
      const tone = tab.mark?.tone ?? status.tone;
      const word = tab.mark?.word ?? status.text;
      const at = session?.last_activity_at;
      return {
        key, facts: [tab.label, tone, word, tab.current, Number.isFinite(at), language()],
        draw: () => el('li', { class: 'phone-row one-line', 'data-line': key, 'data-key': key },
          el('a', {
            class: 'phone-row-open', href: app.taskHash(tab.node, tab.id), 'aria-current': tab.current ? 'page' : null,
            on: { click: app.inPlace(() => {
              if (!tab.current) app.openTask(tab.node, tab.id);
              closeTabs();
            }) },
          },
            el('span', { class: `phone-state tone-${tone}` }, el('span', { class: 'visually-hidden' }, word)),
            el('span', { class: 'phone-row-title' }, tab.label),
            Number.isFinite(at) ? age(at, domKey({ node: tab.node, session_id: tab.id })) : null),
          el('button', {
            type: 'button', class: 'ghost icon-button phone-row-act', 'aria-label': t('web.tabs.close', { name: tab.label }),
            on: { click: () => app.tabs().dismiss(tab) },
          }, icon('x'))),
      };
    }));
  }

  function openTabs() {
    if (shownTabs) return;
    const box = $('open-tabs');
    box.hidden = false;
    box.setAttribute('role', 'dialog');
    box.setAttribute('aria-modal', 'true');
    shownTabs = { inert: app.isolate(box), opener: doc.activeElement };
    layers.opened('tabs', closeTabs);
    tabs();
    $('open-tabs-close').focus({ preventScroll: true });
  }

  function closeTabs() {
    if (!shownTabs) return;
    const { inert, opener } = shownTabs;
    shownTabs = null;
    for (const [node, was] of inert) node.inert = was;
    $('open-tabs').hidden = true;
    layers.closed('tabs');
    if (opener?.isConnected && !opener.closest('[hidden]')) opener.focus({ preventScroll: true });
  }

  $('open-tabs').addEventListener('keydown', (event) => {
    if (!escapePressed(event)) return;
    event.preventDefault();
    closeTabs();
  });
  $('open-tabs-toggle').addEventListener('click', openTabs);
  $('open-tabs-close').addEventListener('click', closeTabs);
  $('open-tabs-clear').addEventListener('click', () => {
    app.tabs()?.dismiss();
    closeTabs();
  });

  /* ── a new conversation ───────────────────────────────────────────────── */

  /** The project the next conversation runs in, `{ node, project }`, and where ＋ was pressed. */
  let place = null;
  let from = null;

  const same = (a, b) => a?.node === b?.node && a?.project === b?.project;
  const placesKey = () => `${PLACES_KEY}:${state.me?.id ?? ''}`;

  function kept() {
    try {
      const saved = JSON.parse(window.localStorage.getItem(placesKey()));
      return Array.isArray(saved) ? saved.filter((entry) => typeof entry?.node === 'string' && typeof entry.project === 'string' && Number.isFinite(entry.at)) : [];
    } catch {
      return [];
    }
  }

  /** A conversation was created in this project: the next ＋ offers it first. */
  function used(node, project) {
    try {
      window.localStorage.setItem(placesKey(), JSON.stringify([{ node, project, at: now() }, ...kept().filter((entry) => !same(entry, { node, project }))].slice(0, PLACES_KEPT)));
    } catch { /* The newest conversations still say where the last one was. */ }
  }

  /** Every project, the one a conversation was last created in first; those never used follow by name. */
  function projects() {
    const last = new Map();
    const note = (node, project, at) => {
      const key = `${node}\u0000${project}`;
      if (project && !(last.get(key) > at)) last.set(key, at);
    };
    for (const session of [...state.sessions, ...state.history]) if (!isSideChat(session)) note(session.node, session.project, session.created_at ?? 0);
    for (const entry of kept()) note(entry.node, entry.project, entry.at);
    const all = new Map();
    for (const { projects: members } of state.overview?.groups ?? []) {
      for (const { node, name, cwd } of members) {
        const key = `${node}\u0000${name}`;
        all.set(key, { node, project: name, cwd, label: projectDisplayName(name, cwd), at: last.get(key) ?? 0 });
      }
    }
    return [...all.values()].sort((a, b) => b.at - a.at || (a.label < b.label ? -1 : a.label > b.label ? 1 : a.node < b.node ? -1 : 1));
  }

  function choose(next) {
    place = { node: next.node, project: next.project };
    app.pick(place);
    places();
  }

  /** The project the new conversation runs in: the one ＋ was pressed on, else the one last used. */
  const places = afterLists($('new-places'), () => {
    if (!media.matches || view() !== 'new' || !state.overview) return;
    const all = projects();
    if (place && !all.some((entry) => same(entry, place))) place = null;
    if (!place) {
      const own = all.filter((entry) => entry.node === from?.node);
      const first = own.find((entry) => entry.project === from.project) ?? own.find((entry) => online(entry.node)) ?? all.find((entry) => online(entry.node));
      if (first) return choose(first);
    } else if (online(place.node) && $('new-node').value !== place.node && !state.creating) app.pick(place);
    const twice = new Set(all.map((entry) => entry.label).filter((label, at, labels) => labels.indexOf(label) !== at));
    const name = (entry) => (twice.has(entry.label) ? `${entry.label} · ${entry.node}` : entry.label);
    const reachable = all.filter((entry) => online(entry.node));
    // One project left over is a button too: a menu of one is a press more.
    const buttons = all.length === PLACE_BUTTONS + 1 ? all : reachable.slice(0, PLACE_BUTTONS);
    const others = all.filter((entry) => !buttons.includes(entry));
    const rows = buttons.map((entry) => {
      const key = JSON.stringify([entry.node, entry.project]);
      const chosen = same(entry, place);
      const held = state.creating || !online(entry.node);
      return { key, facts: [name(entry), chosen, held], draw: () => el('button', {
        type: 'button', class: 'place', 'data-line': key, 'aria-pressed': String(chosen), disabled: held, title: entry.cwd,
        on: { mousedown: keepFocus, click: () => choose(entry) },
      }, el('span', {}, name(entry))) };
    });
    if (others.length > 0) {
      const chosen = others.find((entry) => same(entry, place));
      const nodes = [...new Set(others.map((entry) => entry.node))].sort();
      const options = nodes.map((node) => [node, online(node), others.filter((entry) => entry.node === node).map((entry) => [entry.project, entry.label])]);
      rows.push({ key: 'others', facts: [JSON.stringify(options), chosen ? JSON.stringify(place) : '', state.creating, language()], draw: () => {
        const select = el('select', {
          disabled: state.creating, 'aria-label': t('web.newTask.otherProject'),
          on: { change: () => choose(others.find((entry) => JSON.stringify([entry.node, entry.project]) === select.value)) },
        },
          el('option', { value: '', disabled: true, hidden: true }, t('web.newTask.otherProject')),
          options.map(([node, up, entries]) => el('optgroup', { label: up ? node : t('web.newTask.offlineNode', { node }) },
            entries.map(([project, label]) => el('option', { value: JSON.stringify([node, project]), disabled: !up }, label)))));
        select.value = chosen ? JSON.stringify([chosen.node, chosen.project]) : '';
        return el('label', { class: `place composer-field${chosen ? ' chosen' : ''}`, 'data-line': 'others' }, select);
      } });
    }
    drawRows($('new-places'), rows);
  });

  /** ＋ was pressed with this Leader's or Project's list open, if either was. */
  function openNew(scope) {
    from = scope;
    place = null;
    places();
    $('new-prompt').focus({ preventScroll: true });
  }

  /** The conversation takes the place of the page it was written on: Back from it leads past that. */
  function created(node, project) {
    used(node, project);
    if (view() === 'new') layers.finish();
  }

  /* ── a conversation ───────────────────────────────────────────────────── */

  const lines = (all) => (media.matches ? phoneLines(all, now()) : all);

  /** The state under a conversation's title, as its row in the list says it. */
  const brief = (session) => (media.matches ? stateWords(shortState(session, online(session.node))) : null);

  const fact = (name, label, ...value) => el('div', { class: `session-fact fact-${name}` }, el('dt', {}, t(label)), el('dd', {}, ...value));

  /** "opus-5" for "claude-opus-5": the agent's name stands before it. */
  const modelName = (agent, model) => (model.toLowerCase().startsWith(`${agent}-`) ? model.slice(agent.length + 1) : model);

  /**
   * The facts of a conversation's ⋯ page, what the Boss looks for first at the top and the ids
   * last; null on a wide screen, which shows `own` and then `work` as they are.
   */
  function facts(task, session, own, work) {
    if (!media.matches) return null;
    $('task-summary-name').textContent = sessionTitle(session ?? { session_id: task.session_id });
    dismissal(session);
    if (!session) return [fact('node', 'web.sessions.node', task.node)];
    const at = session.last_activity_at;
    const model = session.model || session.configured_model;
    const settings = [
      [agentLabel(session.agent), model ? modelName(session.agent, model) : null].filter(Boolean).join(' '),
      session.reasoning_effort ? reasoningLabel(session.reasoning_effort) : null,
      session.work_mode ? workModeLabel(session.agent, session.work_mode) : null,
      session.mode ? modeLabel(session.agent, session.mode) : null,
    ].filter(Boolean).join(' · ');
    return [
      fact('state', 'web.sessions.state', stateWords(shortState(session, online(task.node))),
        ...(Number.isFinite(at) ? [' · ', age(at, domKey({ node: task.node, session_id: session.session_id }))] : [])),
      fact('project', 'web.newTask.project', [projectDisplayName(session.project, session.cwd), task.node].filter(Boolean).join(' · ')),
      ...(session.agent ? [fact('agent', 'web.sessions.agent', settings)] : []),
      ...(session.cwd ? [fact('directory', 'web.sessions.directory', el('code', {}, session.cwd))] : []),
      ...work,
      ...['origin', 'desk-build', 'debug-id', 'session-id'].flatMap((name) => own.filter((row) => row.classList.contains(`fact-${name}`))),
    ];
  }

  let asking = null;

  /** Letting an Intern go: at the foot of its ⋯ page, asked once more, as in the table's row. */
  function dismissal(session) {
    const box = $('task-dismiss');
    const key = session ? keyOf(session) : null;
    if (asking && asking !== key) asking = null;
    const steering = key && state.steering.get(key);
    const shown = !!session && (sessionActions(session, online(session.node)).kill || !!steering);
    box.hidden = !shown;
    const signature = JSON.stringify([key, asking === key, steering ?? null, language()]);
    if (box.dataset.signature === signature) return;
    box.dataset.signature = signature;
    if (!shown) return;
    const settle = (yes) => {
      asking = null;
      if (yes) app.kill(session);
      dismissal(session);
    };
    const said = steering ? [el('p', { class: `result ${steering.tone}`, role: 'status' }, steering.text)] : [];
    box.replaceChildren(...said, asking === key
      ? app.confirmation(null, app.killQuestion(session), t('web.sessions.kill'), () => settle(true), () => settle(false))
      : el('button', { type: 'button', class: 'danger ghost', disabled: !!steering?.busy, on: { click: () => { asking = key; dismissal(session); } } }, t('web.sessions.kill')));
  }

  /* ── the box to write in, one line until it is written in ─────────────── */

  const box = $('task-composer');

  /** Set while the focus has just left the box: a press on a choice in it takes it out for a moment too, and nothing may fold the box under the finger. */
  let leaving = null;

  /** Nobody is in the box, and nothing waits in it: no words, no files, no plan to answer. */
  function rest() {
    if (leaving) return;
    box.classList.toggle('at-rest', media.matches && !box.contains(doc.activeElement) && !$('task-text').value
      && !box.querySelector('.composer-attachments > li') && !box.querySelector('.plan-confirmation:not([hidden])'));
  }

  const settled = () => {
    clearTimeout(leaving);
    leaving = null;
    rest();
  };
  box.addEventListener('focusin', settled);
  box.addEventListener('blur', () => {
    clearTimeout(leaving);
    leaving = setTimeout(settled, REST_MS);
  }, { capture: true });
  box.addEventListener('input', rest);
  new window.MutationObserver(rest).observe(box, { childList: true, subtree: true, attributes: true, attributeFilter: ['hidden'] });

  /* ── what a phone keeps elsewhere on the page ─────────────────────────── */

  const ofFile = (name) => $('files').querySelector(`[data-file="${name}"]`);
  const moves = [
    [$('new-title').parentElement, $('new')],
    [$('sessions-filter'), $('phone-filter')],
    [$('search-field'), $('phone-search')], [$('find'), $('app-topbar')],
    [$('account-open'), $('phone-account')], [$('sign-out'), $('phone-account')], [$('hub-version'), $('phone-account')],
    // A file has the screen under one row: how it shows stays there, and what else can be done is behind its ⋮.
    ...('popover' in window.HTMLElement.prototype ? [
      [ofFile('views'), $('files').querySelector('.view-head')],
      ...['info', 'download', 'copy', 'refresh', 'up', 'home', 'form'].map((name) => [ofFile(name), $('files-menu')]),
    ] : []),
  ].map(([node, to]) => {
    const home = doc.createComment('');
    node.before(home);
    return { node, to, home };
  });

  /** Puts each of them where this screen has it; a moved node keeps its words and its listeners. */
  function arrange() {
    for (const { node, to, home } of moves) {
      if (media.matches) to.append(node);
      else home.after(node);
    }
    $('phone-account').hidden = !media.matches;
    if (!media.matches) closeTabs();
    tabs();
    bars();
  }

  media.addEventListener('change', () => {
    arrange();
    app.rearranged();
  });

  return {
    activity, arrange, archived, bars, brief, counts, created, facts, found, heard, lines, list, openNew, places, rest, row, tabs, tick, unseen,
    get on() { return media.matches; },
  };
}
