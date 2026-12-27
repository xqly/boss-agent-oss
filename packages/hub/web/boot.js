/**
 * What the page says until it has HQ's answer (ADR-0054): that it is connecting, that this is
 * slow, or what failed, and what the Boss can do. A page that could not reach HQ was white.
 *
 * It imports nothing, and HQ writes its words into the page, so it speaks even when app.js, a
 * module that one needs, or a catalog does not come. app.js hands it what to try with
 * `bossBoot.run`, and takes the screen away with `bossBoot.done` once there is something to
 * show. Should app.js itself not come, the page is loaded again as soon as HQ answers.
 */

/** A try is called slow after this long, and given up on after this long. */
const SLOW = 5_000;
const LIMIT = 10_000;
/** The wait before the next try. A network that is back, the Boss's return and Retry cut it short. */
const PAUSE = 3_000;
/** How long a try the Boss asked for shows, however soon it fails: else the press seems to do nothing. */
const SEEN = 500;

/** What a proxy answers with no HQ behind it; from 521 on, Cloudflare's own. */
const DOWN = [502, 503, 504, 521, 522, 523, 530];

const LANGUAGE_KEY = 'boss.hub.language';
/** In this tab, over a reload: HQ's new page is on its way; and how often in a row app.js did not come. */
const UPDATING_KEY = 'boss.hub.updating';
const RELOADS_KEY = 'boss.hub.reloads';

const $ = (id) => document.getElementById(id);

function read(storage, key) {
  try {
    return globalThis[storage].getItem(key);
  } catch {
    return null;
  }
}

/** Null forgets it. */
function keep(key, value) {
  try {
    if (value === null) sessionStorage.removeItem(key);
    else sessionStorage.setItem(key, value);
  } catch {
    // Not kept: the next page starts by saying that it is connecting.
  }
}

function parsed(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/* ── What the screen says ───────────────────────────────────────────────── */

const languages = parsed($('boot').dataset.words) ?? {};
const picked = read('localStorage', LANGUAGE_KEY);
/** The language picked on this browser, else the one HQ wrote the page in. */
const language = picked && languages[picked] ? picked : document.documentElement.lang;
const words = { ...languages.en, ...languages[language] };

/** The buttons stay once they have shown: that is where the Boss's finger is. */
function say(name, values = {}, actions = false) {
  const text = (words[name] ?? '').replace(/\{(\w+)\}/g, (_, key) => String(values[key] ?? ''));
  if (text && $('boot-state').textContent !== text) $('boot-state').textContent = text;
  if (actions) $('boot-actions').hidden = false;
  $('boot').classList.add('ready');
}

let slow = null;
function slowIn(ms) {
  clearTimeout(slow);
  slow = setTimeout(() => say('slow', {}, true), ms);
}

let failed = false;
function sayConnecting() {
  failed = false;
  say('connecting');
  slowIn(SLOW);
}

/** It stays while the page tries again by itself, so that nothing flickers every few seconds. */
function sayFailed({ status = 0, late = false }) {
  failed = true;
  clearTimeout(slow);
  if (navigator.onLine === false) say(globalThis.bossApp || matchMedia('(max-width: 760px)').matches ? 'phoneOffline' : 'offline', {}, true);
  else if (late) say('timedOut', {}, true);
  else if (!status) say('unreachable', {}, true);
  else if (DOWN.includes(status)) say('down', {}, true);
  else say('answered', { status }, true);
}

/* ── Trying ─────────────────────────────────────────────────────────────── */

const never = new Promise(() => {});
/** Which `run` is on: one that starts ends the one before, as when app.js comes after all. */
let turn = 0;
/** Ends the try or the wait under way, with null. */
let cutShort = () => {};
let trying = false;
let began = 0;
let pressed = -Infinity;

/** What `work` gives, `late` when that takes over `ms`, or null when it was cut short. */
function within(ms, work = null, late = null) {
  return new Promise((resolve) => {
    const end = (value) => {
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => end(late), ms);
    cutShort = () => end(null);
    trying = work !== null;
    began = performance.now();
    work?.then(end, () => end({ failure: {} }));
  });
}

/**
 * Runs `attempt` until it succeeds, saying how it goes, and resolves to what it gave. One that
 * failed gives `{ failure: { status, late } }`. An attempt given up on may still finish; what it
 * gives is dropped, so it must change nothing by itself.
 */
async function run(attempt) {
  const mine = ++turn;
  cutShort();
  for (;;) {
    const result = await within(LIMIT, Promise.resolve().then(attempt), { failure: { late: true } });
    if (mine !== turn) return never;
    if (!result) continue;
    if (!result.failure) {
      // HQ answers: what comes next is not the failure's to say.
      if (failed) sayConnecting();
      return result;
    }
    const unseen = pressed + SEEN - performance.now();
    if (unseen > 0) await new Promise((resolve) => setTimeout(resolve, unseen));
    if (mine !== turn) return never;
    sayFailed(result.failure);
    // With nobody looking, the next try waits for somebody.
    do await within(PAUSE); while (document.hidden && mine === turn);
    if (mine !== turn) return never;
  }
}

/** HQ's new page is on its way: this one has nothing left to try but to ask for it again. */
let leaving = false;

function again() {
  if (leaving) {
    say('updating');
    slowIn(SLOW);
    location.reload();
    return;
  }
  sayConnecting();
  cutShort();
}

/* ── app.js has not come ────────────────────────────────────────────────── */

/** Whether app.js has called, or was given up on. */
let called = false;
const reloads = Number(read('sessionStorage', RELOADS_KEY)) || 0;

/**
 * Both ways at once, and either answer will do: without credentials it is not the connection the
 * page came by, which may be what died; a proxy that wants its cookie turns that one away.
 */
async function askHealth() {
  const answers = ['same-origin', 'omit'].map((credentials) =>
    fetch('/api/v1/health', { cache: 'no-store', credentials, signal: AbortSignal.timeout?.(LIMIT) }));
  try {
    await Promise.any(answers.map(async (answer) => {
      if (!(await answer).ok) throw new Error('not HQ');
    }));
    return {};
  } catch {
    const [usual, beside] = await Promise.allSettled(answers);
    return { failure: { status: (usual.value ?? beside.value)?.status } };
  }
}

/** HQ may answer and its page still not run here, so each reload in a row waits longer than the last. */
async function replacePage() {
  called = true;
  await run(askHealth);
  if (reloads > 0) {
    const mine = turn;
    say('slow', {}, true);
    await within(Math.min(60_000, PAUSE * 2 ** reloads));
    if (mine !== turn) return;
  }
  keep(RELOADS_KEY, String(reloads + 1));
  location.reload();
}

/** Its own `error` says that it or a module it needs failed. One that hangs says nothing: then nothing else comes either. */
document.querySelector('script[src$="/app.js"]')?.addEventListener('error', () => {
  if (!called) void replacePage();
});
const started = performance.now();
const watching = setInterval(() => {
  if (called) return clearInterval(watching);
  const last = performance.getEntriesByType('resource').reduce((at, entry) => Math.max(at, entry.responseEnd), started);
  if (performance.now() - last > LIMIT) void replacePage();
}, 1_000);

/* ── What app.js, the Boss and the phone tell it ────────────────────────── */

globalThis.bossBoot = {
  run(attempt) {
    called = true;
    keep(RELOADS_KEY, null);
    return run(attempt);
  },
  done() {
    turn++;
    cutShort();
    clearTimeout(slow);
    $('boot').hidden = true;
  },
  /** HQ has a new page, which is about to replace this one. */
  updating() {
    leaving = true;
    keep(UPDATING_KEY, '1');
    $('boot-actions').hidden = true;
    say('updating');
    slowIn(SLOW);
    $('boot').hidden = false;
    // This page runs until the new one comes, and nothing tells it of a reload that hangs or was called off.
    setInterval(() => {
      if (!document.hidden) location.reload();
    }, LIMIT);
  },
  /** The conversation of a notification tapped before app.js could take it. */
  opened: null,
};

/** The app opens a tapped notification's conversation with this. app.js puts its own in this one's place. */
globalThis.bossOpen = (hash) => {
  globalThis.bossBoot.opened = hash;
  if (location.hash !== hash) location.hash = hash;
};

$('boot-retry').addEventListener('click', () => {
  pressed = performance.now();
  again();
  if (!called) void replacePage();
});
addEventListener('online', () => {
  if (!$('boot').hidden) again();
});
document.addEventListener('visibilitychange', () => {
  // A try from before the phone slept has most likely lost its connection.
  if (!document.hidden && (!trying || performance.now() - began > 1_000)) cutShort();
});

/* ── How it starts ──────────────────────────────────────────────────────── */

for (const node of $('boot').querySelectorAll('[data-i18n]')) {
  const text = words[node.getAttribute('data-i18n').split('.').pop()];
  if (text) node.textContent = text;
}
// app.js puts its words into every `data-i18n`, and this one says something else by now.
$('boot-state').removeAttribute('data-i18n');
$('boot-address').textContent = location.host;
if (read('sessionStorage', UPDATING_KEY)) say('updating');
else if (reloads > 0) say('slow', {}, true);
else say('connecting');
keep(UPDATING_KEY, null);
slowIn(Math.max(0, SLOW - performance.now()));

/**
 * The Android app shows a screen like this one until the page speaks. One that answers can also
 * change HQ's address; a browser has no app, and an app from before does not answer.
 */
const app = globalThis.bossApp;
if (app) {
  const tell = (message) => {
    try {
      app.postMessage(JSON.stringify(message));
    } catch {
      // The app's own screen goes once the page has loaded.
    }
  };
  app.addEventListener?.('message', (event) => {
    if (parsed(event.data)?.t === 'boot') $('boot-change').hidden = false;
  });
  $('boot-change').addEventListener('click', () => tell({ t: 'address' }));
  tell({ t: 'boot' });
}

// Asked for now, the catalogs are here by the time app.js wants them.
for (const tag of new Set(['en', language])) {
  if (!languages[tag]) continue;
  const link = document.createElement('link');
  Object.assign(link, { rel: 'preload', as: 'fetch', crossOrigin: 'anonymous', href: new URL(`./locales/${tag}.json`, import.meta.url).href });
  document.head.append(link);
}
