import { createSkillPicker } from './skills.js';
import {
  activates, commandKeyboard, enterPressed, escapePressed, fitToText, keepDraft, putBack, readDraft, readSendKey, touchKeyboard,
  wireSendBoxes, writeSendKey, written,
} from './boxes.js';
import { closeList, setChoices, wireLists } from './choices.js';
import { createSettingsEditor } from './session-settings.js';
import { createSideChats } from './side-chats.js';
import { createPlace, createThread, drawRows, forgetPlaces, reveal } from './threads.js';
import { attachmentCards, createAttachmentTray, createThumbnails, wireDrop, wirePaste } from './attachments.js';
import { createFileViewer } from './files.js';
import { fileHash, fileReference, inlineFileReference } from './file-reference.js';
import { NODE_STATUS_CATEGORY, notificationCategory } from './categories.js';
/**
 * The Hub's page. A User sees their own Nodes' Approvals, Sessions and activity, in
 * one place, and adds and removes those Nodes; the Admin sees the accounts.
 *
 * Tool input and agent text are written by an agent that may have read something
 * hostile. Markdown is rendered as an allowlist of DOM elements, with raw HTML
 * kept as text; commands and parameter readouts stay literal. The CSP forbids inline script besides.
 *
 * Every word the page says is a catalog key, translated by `t`; see `logic.js`.
 */
import { createTranslator, nativeName, negotiate } from './i18n.js';
import { createStatusView } from './status.js';
import { agentOffered, agentUnusable, agentUsable, createAgentsView, updateTarget } from './agents.js';
import { createSoundNotifier } from './sound.js';
import { createTodos } from './todos.js';
import { createAssistant } from './assistant.js';
import { createSecretarySettings } from './secretary-settings.js';
import { createNotifications } from './notifications.js';
import { createBarFolding } from './bars.js';
import { createLayers } from './layers.js';
import { createPhone } from './phone.js';
import { createFinder, sentenceAt } from './finder.js';
import { createSearch, marked, RECENT_KEY, searchLines } from './search.js';
import { createFind } from './find.js';
import { Marked } from './marked.js';
import markedCjkFriendly from './marked-cjk.js';
import { bareAddresses, createMarkdownRenderer } from './markdown.js';
import { createIcons, mountIcons } from './icons.js';
import { canInstallFromHub, installLeaderCommand, saveNodeToken } from './enrol.js';
import {
  activityOf,
  activityStep,
  agentLabel,
  agentModelOption,
  appUpdateView,
  backgroundView,
  SHELL_HASH,
  shellHash,
  shellLabel,
  statusKey,
  buildAnswers,
  canAnswer,
  canContinue,
  backoff,
  originParts,
  promptUnavailableKey,
  canArchive,
  canUpdateHub,
  channelState,
  changesHistory,
  changesLists,
  countChips,
  conversationMode,
  countdown,
  createChannelScanReader,
  createAgentOptionsReader,
  createDirectoryBrowser,
  createHubUpdateReader,
  createLink,
  createPageFreshness,
  createProjectReader,
  createReader,
  createServerReader,
  createStatusReader,
  decideResult,
  describeOutcome,
  drawQr,
  ellipsise,
  effectiveModeDefault,
  prosePreview,
  emptyFeed,
  errorText,
  formInfo,
  formatAgo,
  HELP_COMMANDS,
  HELP_TOPICS,
  helpWords,
  historyLines,
  internLine,
  isCold,
  isArchived,
  leaderLines,
  localise,
  modelChoices,
  modelConfigured,
  modelHint,
  matchesScope,
  missingFeatureKey,
  modeLabel,
  newestWords,
  normaliseSessionOptions,
  noteActivity,
  OTHER_MODEL,
  orderApprovals,
  isSideChat,
  pinnedInterns,
  plainWords,
  pressingState,
  requestLabel,
  requestsByIntern,
  parseSideChatCommand,
  projectLines,
  projectRow,
  projectTableRows,
  projectDisplayName,
  projectsOnNode,
  projectHash,
  readProjectRoute,
  promptModeOptions,
  reduceActivity,
  reduceFeed,
  retellFeed,
  reportSummary,
  reasoningDefault,
  reasoningEfforts,
  reasoningEffortsKnown,
  reasoningLabel,
  repositoryLabel,
  runsOn,
  sessionActions,
  historyArchiveFor,
  inListOrder,
  sessionRuntimeState,
  sessionAtWork,
  mergeSessionSnapshot,
  sessionControls,
  nodeUpdateLabel,
  sessionLabel,
  sessionTitle,
  serverMetrics,
  SESSION_FILTERS,
  sessionRows,
  seedActivity,
  sessionScope,
  setTranslator,
  showsSession,
  shortSession,
  skipAnswers,
  statusLabel,
  streamUrl,
  summariseTool,
  t,
  tabStorage,
  terminalPromptHint,
  waitingByProject,
  waitingCounts,
  workModeLabel,
  workspaceInterns,
} from './logic.js';

const TOKEN_KEY = 'boss.hub.token';
/** The language picked on this page, which outranks the browser's. */
const LANGUAGE_KEY = 'boss.hub.language';
/** The Sessions state filter, kept across reloads. The Leader is part of browser history. */
const STATES_KEY = 'boss.hub.states';
/** A task's unsent words, per account and task, in this tab only (`tabStorage`). */
const DRAFT_KEY = 'boss.hub.draft';
const READING_KEY = 'boss.hub.reading:';
const READING_KEPT = 86_400_000;
/** Choices for each signed-in account, Node and agent. */
const OPTIONS_KEY = 'boss.hub.sessionOptions';
/** The panel beside the work, folded away or not and its width; side chats' width. On this browser. */
const PANEL_KEY = 'boss.hub.panel';
const WORKSPACE_KEY = 'boss.hub.workspacePanel';
const SIDE_WIDTH_KEY = 'boss.hub.sideWidth';
/** When the newest Activity entry the Boss has had in view arrived, on this browser. */
const FEED_SEEN_KEY = 'boss.hub.feedSeen';
/**
 * The panel as kept (`width` and `side` are null until dragged), the newest Activity entry,
 * and the work's half of the screen beside the sidebar, which neither panel may pass.
 */
const panelState = { folded: false, width: null, side: null, seen: 0, newest: 0, room: 0, dragging: false, moving: 0, frame: 0 };
/** How narrow the panel and side chats may go, and the drag under which the panel folds away. */
const PANEL_MIN = 260;
const PANEL_FOLD_BELOW = 180;
const SIDE_MIN = 320;
/** The panel's width until it is dragged: `--rail-w` in app.css. */
const PANEL_DEFAULT = 320;
const WORKSPACE_MIN = 240;
const WORKSPACE_MAX = 400;
const workspacePanel = { folded: false, width: WORKSPACE_MIN };
/** How far one arrow key moves an edge. */
const EDGE_STEP = 16;
const panelWide = matchMedia('(min-width: 1280px)');
/** The address of an open task: `#task=<node>/<session>`. */
const TASK_HASH = /^#task=([^/]+)\/(.+)$/;
const SERVER_HASH = /^#server=(.+)$/;
/** A Leader's agents (ADR-0050): `#agents=<node>`. */
const AGENTS_HASH = /^#agents=(.+)$/;
/** The addresses of the other views a User can open; those in PHONE_PAGES are pages on a phone alone (ADR-0053). */
const PANELS = { '#new': 'new', '#activity': 'activity', '#search': 'search', '#assistant': 'assistant', '#todos': 'todos', '#nodes': 'manage', '#projects': 'projects', '#account': 'account', '#channels': 'channels', '#notifications': 'notifications', '#status': 'system', '#settings': 'settings', '#help': 'help' };
const PHONE_PAGES = ['new', 'activity', 'search'];
/** Every view of the main column; one shows at a time. */
const VIEWS = ['shell', 'overview', 'new', 'activity', 'search', 'task', 'assistant', 'todos', 'manage', 'projects', 'account', 'channels', 'notifications', 'server', 'agents', 'system', 'settings', 'help'];
/** A phone: one column, with the pages in a bar at its foot (ADR-0053), as the stylesheet has it. */
const phoneWide = matchMedia('(max-width: 760px)');
/** Whether an address lists Interns: all of them, a Leader's, a Project's, or those a search found. */
const isListHash = (hash) => !hash || hash === '#search' || /^#(leader=|card-)/.test(hash) || !!readProjectRoute(hash);
/** The page writes its steps through this, which knows what Back closes on a phone. */
const layers = createLayers({
  history: window.history, location, active: () => phoneWide.matches,
  list: () => ({ state: { bossScope: { user: state.me?.id, node: null, project: null, repository: null } }, address: location.pathname + location.search }),
  isList: isListHash,
  // The app's Back key asks the page first; whether it has anywhere to go is the page's to say.
  tell: (can) => tellApp({ t: 'back', can }),
});
const history = layers.history;
/** The Hub's own rules, checked here too so a typo is caught before the round trip. */
const NODE_NAME = /^[a-z0-9][a-z0-9-]{0,31}$/;
const USERNAME = /^[a-z0-9][a-z0-9._-]{0,31}$/;
const MIN_PASSWORD = 8;
const RESOLVED_CARD_MS = 30_000;
/** How long entering waits for HQ before it is tried again, and then for the lists, before the page shows without them. */
const ENTER_LIMIT = 10_000;
const LISTS_WAIT = 1_000;
/** A link back sooner than this was not worth a word; the first one, opened with the page, has longer. */
const LOSS_SEEN = 2_000;
const FIRST_LOSS_SEEN = 5_000;
/** What the page says of a lost link stays until it has caught up, but no longer than this while HQ answers. It is also the longest wait before trying that again. */
const CATCH_UP_LIMIT = 10_000;

const state = {
  token: null,
  /** How the User's agents are kept updated (ADR-0050): `off`, `remind` or `auto`, from HQ's settings. */
  agentUpdates: 'remind',
  /** Whether Update agents is asking each Leader now. */
  updatingAgents: false,
  /** What lies over the page on a phone, and what a phone shows in place of a wide screen's layout (ADR-0053). */
  layers: null,
  phone: null,
  /** Searching the Interns, and finding words in the open conversation (ADR-0061). */
  search: null,
  find: null,
  fileViewer: null,
  /** What opened the file over the page, to be focused again when the file closes. */
  filesReturn: null,
  /** The Shells (ADR-0024), loaded once a Node can have them; see `loadShellViews`. */
  shellViews: null,
  shellViewsLoading: null,
  /** Who is signed in, including their extra permissions. */
  me: null,
  /** What this page is called in `decided_by`, `hub:<username>`: it sends no device id. */
  mine: null,
  /** The Node whose Remove or new token is waiting to be confirmed: `{name, action}`. */
  confirmNode: null,
  hubBuild: null,
  updateRequests: new Set(),
  /** What last failed for a Leader, by its name, said in its row. */
  nodeErrors: new Map(),
  /** A token or password shown this once, under the row it was asked on: `{table, key, row}`. */
  once: null,
  /** Moves on with every read and change of the settings HQ keeps, so an older read cannot undo a change. */
  settingsRequest: 0,
  /**
   * What the Android app said of itself (ADR-0048), null in a browser and in an app too old to
   * say; where its own update is; and the release of it HQ offers, from HQ's health.
   */
  app: null,
  appUpdate: null,
  androidOffer: null,
  updatePollAt: 0,
  updatePolling: false,
  /** The Admin's list of accounts, and the one whose reset or disable awaits confirming. */
  users: [],
  confirmUser: null,
  /** What last failed for an account, said in its row: `{username, text}`. */
  userError: null,
  permissionRequests: new Map(),
  usersRequest: 0,
  hubPermissionRequest: 0,
  nodes: [],
  channels: [],
  channelsLoaded: false,
  channelsRequest: 0,
  channelKind: null,
  channelBusy: false,
  /** Null shows every Node. */
  selected: null,
  project: null,
  expandedNodes: new Map(),
  /** The open Intern, kept in the Workspace where it was first listed until it is closed: `{node, session_id, group, at}`. */
  keptIntern: null,
  /** What each Intern listed in the Workspace shows there and on its tab, by `node\0session_id`. */
  internMarks: new Map(),
  newTaskScope: null,
  navigationOpen: false,
  /** Which tasks the list shows: 'unarchived', one state or residency of those, 'archived' or 'all'. */
  states: 'unarchived',
  /** Only the Sessions in this Repository, when one was picked on the Projects view. */
  repository: null,
  /** `GET /projects`: every Project grouped by Repository, and when it was asked. */
  overview: null,
  overviewAt: 0,
  overviewTimer: null,
  overviewRequest: 0,
  overviewLoading: false,
  overviewError: null,
  overviewDirty: false,
  approvals: [],
  sessions: [],
  cards: new Map(),
  planRequests: new Map(),
  finishedPlans: new Set(),
  /** Confirmed requests stay retired for this page, including across stale inventories and replay. */
  resolvedApprovals: new Set(),
  /** Announce newly arrived cards only once the first inventory has been shown. */
  announcing: false,
  /** The card the address's `#` pointed at, once it has been scrolled to. */
  followed: null,
  /** The Session whose Kill is waiting to be confirmed, by `keyOf`. */
  confirmKill: null,
  /** What became of the last Stop or Kill sent from a row, by `keyOf`: `{tone, text}`. */
  steering: new Map(),
  /** Why a task's message was refused after the Boss left the task, by its draft key, until it opens again. */
  unsent: new Map(),
  /** The one row whose folded actions a ⋯ opened: `{table, key}` by ids, or null. */
  openActions: null,
  /**
   * What the Boss pinned (ADR-0059), by `keyOf` and in the order they pinned it: each Intern as HQ
   * lists it now, else as HQ last knew it. Null until HQ has said, and with an HQ that keeps none.
   */
  pins: null,
  pinsRequest: 0,
  /** The Interns whose pin is on its way in or out, by `keyOf`; and why the last one failed: `{key, at, text}`. */
  pinning: new Set(),
  pinFailure: null,
  archiving: new Set(),
  archiveOutcome: null,
  archiveRevision: 0,
  /** Archive markers not yet applied to the tabs: the last one for each Intern, by `[node, id]`. */
  tabArchives: new Map(),
  tabArchivesTimer: 0,
  feed: emptyFeed(),
  sessionProjects: new Map(),
  /** A create is in flight; another click must not start a second conversation. */
  creating: false,
  projectSaving: false,
  /** The New folder row is open in the Add-project folder browser. */
  directoryCreateOpen: false,
  /** A folder is being made; another click must not send a second request. */
  directoryCreating: false,
  projectNodes: null,
  confirmProject: null,
  removingProjects: new Set(),
  /** The knowledge being edited (ADR-0033): `{key, node, project, text}`. */
  knowledgeEdit: null,
  /** Knowledge entries with a request on its way, by group key. */
  knowledgeBusy: new Set(),
  /** The group whose Re-initialize waits to be confirmed, and what the last request said, by key. */
  knowledgeConfirm: null,
  /** The group whose profile is open under its row in Project management. */
  knowledgeOpen: null,
  knowledgeResult: null,
  knowledgeComposing: false,
  knowledgePending: false,
  projectRemoval: null,
  /** Every task on the Nodes asked, finished ones too, each with its `node`. */
  history: [],
  /** Which tasks the Nodes were last asked for: 'unarchived', 'archived' or 'all'. */
  historyArchive: 'unarchived',
  historyRequest: 0,
  historyTimer: null,
  /**
   * The task open in the task view: `{node, session_id, session, entries, truncated,
   * draft, error, pending}`. `draft` is the reply as it streams, a preview only;
   * `pending` is a prompt sent and not yet in the history.
   */
  task: null,
  /** The conversation still displayed while a route change replaces state.task. */
  readingTask: null,
  taskTimer: null,
  taskFrame: 0,
  /**
   * What each Session's Turn in progress has been doing, from its tool calls: kept for
   * every Session while the page is open, so opening one mid-Turn shows it at once.
   */
  activity: new Map(),
  activityFrame: 0,
  /** The connection to HQ's stream (`createLink`), and the timer that says it is lost. */
  link: null,
  linkTimer: null,
  /** Since when what the page shows may be old, `{ at, shown }`, until it has caught up; null while it is current. */
  behind: null,
  /** Whether something may have been missed that has not been read again yet: `{ resync }`, else null. */
  missed: null,
  /** Moves on with each catching up, so that only the last one ends both. */
  catchUps: 0,
  catchUpTimer: null,
  rereadTimer: null,
  /** The next catching up after a read HQ gave no answer to, and how many there have been on this link. */
  againTimer: null,
  misses: 0,
  /** How many reads HQ answered, how many it gave no answer to, and the page that was opened to one of those: it is read again with the link. */
  heard: 0,
  unheard: 0,
  unreadPage: null,
  /** When the page first read the lists. */
  startedAt: 0,
  /** The Hub's clock minus ours. */
  skew: 0,
  /** Where to resume the stream: the last `hub_epoch` and `seq` seen. */
  resume: null,
  /** The newest frame there was when HQ last sent its saved ones: those up to it are not news. */
  backlog: 0,
  refreshTimer: null,
  listsRequest: 0,
  /** How often the Interns were read, and whether the Leaders have been asked: see `internsKnown`. */
  listsRead: 0,
  inventoried: false,
  /** The conversation a tapped notification opens, by `keyOf`: at its newest, wherever it was left. */
  toNewest: null,
  feedFrame: 0,
  /** This page's sound preference, playback resources and live-event cursor. */
  sound: null,
};
state.layers = layers;

const $ = (id) => document.getElementById(id);
/**
 * The screen the page shows until it has HQ's answer (boot.js, ADR-0054). An HQ that has not
 * restarted since the page changed does not serve it: the screen then only waits.
 */
const boot = globalThis.bossBoot ?? {
  async run(attempt) {
    for (;;) {
      const result = await attempt();
      if (!result.failure) return result;
      await new Promise((resolve) => setTimeout(resolve, 3_000));
    }
  },
  done: () => { $('boot').hidden = true; },
  updating: () => {},
};
/** The task's conversation, read as every conversation on the page is (threads.js, ADR-0041). */
const taskThread = createThread({ scroller: $('task-thread'), list: $('task-lines'), jump: $('task-jump') });
const taskReadings = new Map();
/** Every other page stays where the Boss has it (ADR-0051): the work, the Admin's, a file's, and the sidebar, which scrolls whole on a phone. */
const mainPlace = createPlace({ scroller: $('main-content'), key: 'boss.hub.place:work', said: '[data-in-sight]' });
const adminPlace = createPlace({ scroller: $('admin').querySelector('.content'), key: 'boss.hub.place:admin' });
const filesPlace = createPlace({ scroller: $('files'), key: 'boss.hub.place:files', except: '.view-head' });
createPlace({ scroller: $('navigation'), key: 'boss.hub.place:drawer' });
createPlace({ scroller: $('navigation').querySelector('nav'), key: 'boss.hub.place:sidebar' });
const markdownParser = new Marked({ gfm: true, breaks: true }, markedCjkFriendly(), bareAddresses);
// A file reads as GitHub shows one: a single newline continues its paragraph (ADR-0043).
const documentParser = new Marked({ gfm: true, breaks: false }, markedCjkFriendly(), bareAddresses);
const icon = createIcons(document);
const markdown = createMarkdownRenderer((source, options) => (options?.breaks === false ? documentParser : markdownParser).lexer(source), document, {
  reference: fileReference, inlineReference: inlineFileReference,
  open: (node, path, line, anchor = null) => state.fileViewer.open(node, path, line, true, 'auto', { anchor }),
});

/* ── DOM helpers: text only ─────────────────────────────────────────────── */

function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value === undefined || value === null || value === false) continue;
    if (key === 'class') node.className = value;
    else if (key === 'on') for (const [event, handler] of Object.entries(value)) node.addEventListener(event, handler);
    else if (key in node) node[key] = value;
    else node.setAttribute(key, String(value));
  }
  for (const child of children.flat()) {
    if (child === null || child === undefined || child === false) continue;
    node.append(typeof child === 'string' ? document.createTextNode(child) : child);
  }
  return node;
}

/** At once: taken out one by one, the rows left behind are laid out in between, and the page is pulled up (ADR-0051). */
function clear(node) {
  node.replaceChildren();
}

function agentBody(text, className, title, context) {
  return el('div', { class: `${className} markdown`, title }, markdown(text, context));
}

/** What an empty page says: `key` once HQ has answered, and until then that it is being read. */
function sayEmpty(id, key, answered) {
  const node = $(id);
  const name = answered ? key : 'web.loading';
  if (node.dataset.i18n === name) return;
  node.dataset.i18n = name;
  node.textContent = t(name);
}

function setResult(node, tone, text) {
  node.className = `result ${tone ?? ''}`;
  node.textContent = text ?? '';
}

const keyOf = (item) => `${item.node}\u0000${item.approval_id ?? item.session_id}`;
/** `keyOf` fit for an attribute and a selector, which a NUL is not. */
const domKey = (item) => keyOf(item).replace('\u0000', '/');
const enc = encodeURIComponent;

/** The User's Todos (ADR-0026), drawn into the Todos view and counted in the navigation. */
const todos = createTodos({
  elements: {
    list: $('todo-list'), doneList: $('todo-done-list'), done: $('todos-done'), doneCount: $('todos-done-count'),
    empty: $('todos-empty'), result: $('todos-result'), form: $('todo-add'), title: $('todo-add-title'),
    add: $('todo-add-submit'), addResult: $('todo-add-result'), count: $('todos-count'),
  },
  api, t, errorText, confirmation, icon,
  ago: (at) => formatAgo(Date.now() + state.skew - at),
  when: (at) => timeOf(at),
  plan: (todo) => {
    openPanel('assistant');
    return assistant.plan(todo);
  },
  openTask: (node, sessionId) => openTask(node, sessionId),
  stateLabel: (status) => t(`common.state.${status}`),
  loaded: () => renderApprovals(),
});

/** The User's Assistant window (ADR-0032): one conversation, and the cards it proposes. */
/** Files sent to the Secretary (ADR-0038): kept on HQ until a proposal hands them to an intern's Leader. */
async function uploadAssistantFile(file) {
  try {
    const response = await underway(() => hq.send(`/api/v1/assistant/files?name=${enc(file.name || 'file')}`, {
      method: 'POST', cache: 'no-store', body: file,
      headers: { Authorization: `Bearer ${state.token}`, 'Content-Type': 'application/octet-stream' },
    }));
    let body = null;
    try { body = await response.json(); } catch { body = null; }
    if (response.status === 401 && state.me) void signOut('web.login.signedOut');
    if (!response.ok || !body?.file) return { ok: false, error: errorText(response.status, body) };
    return { ok: true, attachment: body.file };
  } catch {
    return { ok: false, error: t('web.login.unreachable') };
  }
}
const assistantTray = createAttachmentTray({ list: $('assistant-attachments'), t, icon, upload: uploadAssistantFile, changed: () => assistant.renderSend() });
assistantTray.select('secretary');

/** A Secretary window's unsent words, in this tab, per account. */
const secretaryDrafts = (name) => ({
  load: () => readDraft(tabStorage(), `${DRAFT_KEY}:${state.me?.id ?? ''}:${name}`),
  save: (text) => keepDraft(tabStorage(), `${DRAFT_KEY}:${state.me?.id ?? ''}:${name}`, text),
});

const assistant = createAssistant({
  tray: assistantTray,
  drafts: secretaryDrafts('secretary'),
  elements: {
    timeline: $('assistant-timeline'), more: $('assistant-more'), form: $('assistant-form'), input: $('assistant-input'),
    send: $('assistant-send'), stop: $('assistant-stop'), status: $('assistant-status'), result: $('assistant-result'),
    unavailable: $('assistant-unavailable'), thread: $('assistant-thread'), jump: $('assistant-jump'),
  },
  api, t, errorText, icon,
  markdown: (text) => agentBody(text, 'assistant-prose'),
  nodes: () => state.nodes,
  openTodos: () => openPanel('todos'),
  modeLabel, agentLabel,
  when: (at) => timeOf(at),
  copyButton: (text) => copyButton(text, 'web.assistant.copyDebugId'),
  // A badge a confirmed card got from HQ is shown where adding a Leader shows one, this once.
  showSecret: (secret) => {
    if (secret.kind !== 'badge') return;
    openPanel('manage');
    showEnrol(secret.node, secret.token, secret.rotated === true);
  },
  // A channel set up by a scan shows its code in the channel's own view.
  openChannel: (kind) => {
    state.channelKind = kind;
    openPanel('channels');
  },
  openSettings: () => openPanel('settings'),
});

/**
 * The Admin's own Secretary (ADR-0037): accounts and HQ, never a Leader. The Admin has no
 * stream, so its window is read every two seconds while it is open.
 */
const adminAssistant = createAssistant({
  drafts: secretaryDrafts('admin-secretary'),
  elements: {
    timeline: $('admin-assistant-timeline'), more: $('admin-assistant-more'), form: $('admin-assistant-form'), input: $('admin-assistant-input'),
    send: $('admin-assistant-send'), stop: $('admin-assistant-stop'), status: $('admin-assistant-status'), result: $('admin-assistant-result'),
    unavailable: $('admin-assistant-unavailable'), thread: $('admin-assistant-thread'), jump: $('admin-assistant-jump'),
  },
  api, t, errorText, icon,
  markdown: (text) => agentBody(text, 'assistant-prose'),
  nodes: () => [],
  openTodos: () => {},
  modeLabel, agentLabel,
  when: (at) => timeOf(at),
  copyButton: (text) => copyButton(text, 'web.assistant.copyDebugId'),
  // A password a confirmed card got from HQ is shown where creating or resetting one shows it, this once.
  showSecret: (secret) => {
    if (secret.kind !== 'password') return;
    showAdminAssistant(false);
    showPassword(secret.username, secret.password, secret.created ? 'web.admin.createdOnce' : 'web.admin.resetOnce');
  },
  openChannel: () => {},
  openSettings: () => showAdminSettings(true),
});

/* ── Each account's own Secretary in Settings (ADR-0049) ─────────────────── */

const secretarySettings = createSecretarySettings({
  root: $('secretary-settings'), api, t, errorText,
  confirm: (question, yes, onYes, onKeep) => confirmation(null, question, yes, onYes, onKeep),
});
const adminSecretarySettings = createSecretarySettings({
  root: $('admin-secretary-settings'), api, t, errorText,
  confirm: (question, yes, onYes, onKeep) => confirmation(null, question, yes, onYes, onKeep),
});

/** What Activity shows and what the User's channels and phones send (ADR-0029, ADR-0044), one switch per category and surface. */
const notifications = createNotifications({
  elements: { groups: $('notification-groups'), result: $('notifications-result') },
  api, t, errorText, announce,
  changed: () => scheduleFeed(),
});

const statusReader = createStatusReader(
  () => api('GET', '/api/v1/status'),
  (node, range, admin) => api('GET', admin ? `/api/v1/hub/metrics?range=${enc(range)}` : `/api/v1/nodes/${enc(node)}/metrics?range=${enc(range)}`),
  renderSystem,
);
const statusActions = {
  refresh: () => {
    void statusReader.refresh();
    if (state.me?.role === 'user') void refreshHubPermission();
  },
  select: (node, range) => statusReader.select(node, range),
  details: (node) => openServer(node),
  channels: (kind) => {
    if (kind) state.channelKind = kind;
    openPanel('channels');
  },
  onPhone,
  phoneRow: (row) => state.phone.row(row),
};
const userStatus = createStatusView($('system-content'), statusActions);
$('system-refresh').addEventListener('click', () => {
  if (!statusReader.state.loading && !statusReader.state.historyLoading) statusActions.refresh();
});
const adminStatus = createStatusView($('admin-system-content'), statusActions);
const hubUpdates = createHubUpdateReader((method, path, body) => api(method, path, body), () => renderHubUpdate(), { reload: reloadPage });
/** The page HQ served this one as; HQ's health says which it serves now (ADR-0047). */
const pageFreshness = createPageFreshness(
  document.querySelector('meta[name="boss-page"]')?.getAttribute('content') || null,
  () => hq.health().then((answer) => {
    if (answer.status === 200) noteHealth(answer.body);
    return answer;
  }),
  () => renderHubReload(),
  { busy: pageBusy, reload: reloadPage },
);

/** HQ has a new page: the old one goes with words on the screen, not with a white one (ADR-0054). */
function reloadPage() {
  boot.updating();
  location.reload();
}

function renderSystem() {
  (state.me?.role === 'admin' ? adminStatus : userStatus).render(statusReader.state);
  // The Boss's System status has its title and Refresh in the bar (ADR-0045).
  $('system-refresh').setAttribute('aria-disabled', String(!!(statusReader.state.loading || statusReader.state.historyLoading)));
  renderHubUpdate();
}

/** An existing sign-in picks up grants and revocations on entering or refreshing System status. */
async function refreshHubPermission() {
  const request = ++state.hubPermissionRequest;
  const account = state.me;
  if (account?.role !== 'user' || $('system').hidden) return;
  // A known grant can resume watching while /me is unreachable during a restart.
  const wasOpen = hubUpdates.state.open;
  if (canUpdateHub(account) && !wasOpen) hubUpdates.open();
  const { status, body } = await api('GET', '/api/v1/me');
  if (request !== state.hubPermissionRequest || state.me?.id !== account.id || $('system').hidden || status !== 200) return;
  state.me = body.user;
  if (canUpdateHub(state.me)) {
    if (!hubUpdates.state.open) hubUpdates.open();
    else if (wasOpen) void hubUpdates.refresh();
  } else hubUpdates.close();
  renderHubUpdate();
}

/* ── the API ────────────────────────────────────────────────────────────── */

/** Reads from HQ over a connection that works, and says which one does, for a request that changes something (ADR-0054). */
const hq = createReader((path, options) => fetch(path, options), { silent: () => readAgain() });

const uncertainSubmissions = new Map();
function newSubmissionId() {
  return globalThis.crypto.randomUUID?.() ?? Array.from(globalThis.crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

/**
 * Requests that change something and have no answer yet. Reloading now could lose one's
 * answer, or send it twice, so the page does not reload by itself while any is out.
 */
let changesUnderway = 0;
async function underway(work) {
  changesUnderway++;
  try {
    return await work();
  } finally {
    changesUnderway--;
  }
}

async function api(method, path, body, submissionKey, limits) {
  return method === 'GET' ? apiRequest(method, path, body, submissionKey, limits) : underway(() => apiRequest(method, path, body, submissionKey));
}

/**
 * `limits` are a read's own: `{ within, slow }` (`createReader` in logic.js). The status is 0 when
 * HQ gave no answer: `late` says that none came in time, and `down` is what a proxy said instead.
 */
async function apiRequest(method, path, body, submissionKey, limits) {
  const identity = JSON.stringify([state.me?.id, method, path, body]);
  const key = submissionKey ?? (method === 'POST' ? uncertainSubmissions.get(identity) ?? newSubmissionId() : null);
  if (key) uncertainSubmissions.set(identity, key);
  const options = {
    method,
    cache: 'no-store',
    headers: { Authorization: `Bearer ${state.token}`, ...(key ? { 'Idempotency-Key': key } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  };
  const answer = method === 'GET' ? await hq.read(path, options, limits) : await change(path, options);
  // With no HQ behind it a proxy answers in its place, without HQ's words for what is wrong: a read has no answer then either.
  const down = method === 'GET' && answer.status >= 502 && !answer.body?.error;
  if (answer.status === 0 || down) {
    if (method === 'GET') {
      state.unheard++;
      readAgain();
    }
    return { status: 0, ...(down ? { down: answer.status } : {}), late: answer.late === true, body: { error: { message: t('web.login.unreachable') } } };
  }
  if (method === 'GET') state.heard++;
  if (answer.status < 500) uncertainSubmissions.delete(identity);
  if (answer.status === 401 && state.me) void signOut('web.login.signedOut');
  return answer;
}

/** What changes something goes out once, never again by itself. */
async function change(path, options) {
  try {
    const response = await hq.send(path, options);
    return { status: response.status, body: response.status === 204 ? null : await response.json().catch(() => null) };
  } catch {
    return { status: 0, body: null };
  }
}

/* ── signing in ─────────────────────────────────────────────────────────── */

function storedToken() {
  return sessionStorage.getItem(TOKEN_KEY) ?? localStorage.getItem(TOKEN_KEY);
}

function forgetToken() {
  sessionStorage.removeItem(TOKEN_KEY);
  localStorage.removeItem(TOKEN_KEY);
}

/**
 * Tells the Android app's frame who is signed in, for its own connection to HQ's pushes
 * (ADR-0046). `bossApp` is there only inside the app, and only on the HQ it was given.
 */
function tellApp(message) {
  try {
    globalThis.bossApp?.postMessage(JSON.stringify(message));
  } catch {
    // An app that cannot take it shows the page all the same.
  }
}

/**
 * What the Android app says back (ADR-0048): which release it is, `{t:'app'}`, where an update
 * it was asked for is, `{t:'update'}`, and what its clipboard holds, `{t:'clipboard'}` (ADR-0058).
 * An app too old to say leaves `state.app` null.
 */
function listenToApp() {
  const app = globalThis.bossApp;
  if (!app) return;
  const hear = (event) => {
    let said;
    try {
      said = JSON.parse(event.data);
    } catch {
      return;
    }
    if (said?.t === 'app' && Number.isSafeInteger(said.code)) {
      state.app = { code: said.code, name: String(said.name ?? ''), updates: said.updates === true, clipboard: said.clipboard === true };
    } else if (said?.t === 'update' && typeof said.step === 'string') {
      state.appUpdate = { step: said.step, percent: Number(said.percent) || 0, reason: typeof said.reason === 'string' ? said.reason : null };
    } else if (said?.t === 'clipboard') {
      for (const resolve of clipboardAsked.splice(0)) resolve(typeof said.text === 'string' ? said.text : '');
      return;
    } else return;
    renderAppUpdate();
  };
  if (typeof app.addEventListener === 'function') app.addEventListener('message', hear);
  else app.onmessage = hear;
  tellApp({ t: 'app' });
}

/** The Pastes that wait for the app. */
const clipboardAsked = [];

/** What the clipboard holds. The app's WebView never lets a page read it, so there the app does. */
function readClipboard() {
  if (!state.app?.clipboard) return navigator.clipboard.readText();
  return new Promise((resolve, reject) => {
    clipboardAsked.push(resolve);
    setTimeout(reject, 2_000);
    tellApp({ t: 'clipboard' });
  });
}

/** The release of the Android app HQ offers now, from its health (ADR-0048). */
function noteHealth(body) {
  const android = body?.android;
  const offer = android && Number.isSafeInteger(android.code) ? { code: android.code, name: String(android.name ?? '') } : null;
  if (offer?.code === state.androidOffer?.code) return;
  state.androidOffer = offer;
  renderAppUpdate();
}

/** The Update button in the bar and the app's row in Settings. */
function renderAppUpdate() {
  const view = appUpdateView(state.app, state.androidOffer, state.appUpdate);
  for (const button of document.querySelectorAll('.app-update-open')) button.hidden = !view.update;
  for (const row of document.querySelectorAll('.app-setting')) {
    row.hidden = view.row === null;
    const name = row.querySelector('.app-setting-name');
    name.dataset.i18n = view.row === 'download' ? 'web.settings.androidApp' : 'web.settings.app';
    name.textContent = t(name.dataset.i18n);
    row.querySelector('.app-setting-version').textContent = view.version;
    const update = row.querySelector('.app-setting-update');
    update.hidden = !view.update;
    update.disabled = view.underway;
    update.dataset.i18n = `web.appUpdate.${view.label}`;
    update.textContent = t(update.dataset.i18n, { percent: state.appUpdate?.percent ?? 0 });
    row.querySelector('.app-setting-download').hidden = view.row !== 'download';
    const result = row.closest('.view')?.querySelector('.app-setting-result');
    if (result) setResult(result, view.error ? 'error' : null, view.error ? t(`web.appUpdate.errors.${view.error}`) : '');
  }
}

/** Has the app download the release HQ offers and install it over itself (ADR-0048). */
function updateApp() {
  if (appUpdateView(state.app, state.androidOffer, state.appUpdate).underway) return;
  state.appUpdate = { step: 'downloading', percent: 0, reason: null };
  renderAppUpdate();
  tellApp({ t: 'update' });
}

/**
 * Trades a username and password for a sign-in token, kept for this tab or, with
 * Remember, this browser. The password itself is kept nowhere.
 */
async function signIn(username, password, remember) {
  let response;
  try {
    response = await hq.send('/api/v1/signin', {
      method: 'POST',
      cache: 'no-store',
      // The button waits for this answer.
      signal: AbortSignal.timeout?.(30_000),
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password }),
    });
  } catch {
    return t('web.login.unreachable');
  }
  const body = await response.json().catch(() => null);
  // A wrong password and an unknown username are one answer, on purpose.
  if (response.status === 401) return t('web.login.wrongPassword');
  if (response.status === 429) return t('web.login.throttled');
  if (response.status !== 200) return body?.error ? errorText(response.status, body) : t('web.login.answered', { status: response.status });
  (remember ? localStorage : sessionStorage).setItem(TOKEN_KEY, body.token);
  const answer = await ask(body.token);
  if (answer.failure) return answer.failure.text;
  if (answer.ended) {
    forgetToken();
    return t('web.login.signedOut');
  }
  await enter(body.token, answer);
  return null;
}

/**
 * Asks HQ who the token is for, together with what the page shows first: on a phone each round
 * trip is seen. It changes nothing, so it can be asked again while an older one still waits.
 * Only HQ's word ends a sign-in, `ended`; an HQ that gives no answer may be back in a moment.
 */
async function ask(token) {
  state.token = token;
  // The browser may still hold a connection from before the phone slept.
  hq.doubt();
  const read = (path, limits) => apiRequest('GET', path, undefined, undefined, limits);
  const lists = Promise.all([read('/api/v1/approvals'), read('/api/v1/sessions?include=exited'), read('/api/v1/pins')]);
  const [me, nodes] = await Promise.all(['/api/v1/me', '/api/v1/nodes'].map((path) => read(path, { within: ENTER_LIMIT })));
  if (me.status === 401 || me.status === 403) return { ended: true };
  // Without its Leaders the page would say that the User has none. The Admin has none.
  const failed = [me, me.body?.user?.role === 'admin' ? null : nodes].find((answer) => answer && answer.status !== 200);
  if (failed) {
    const { late, body } = failed;
    const status = failed.down ?? failed.status;
    return { failure: { status, late, text: body?.error ? errorText(status, body) : t('web.login.answered', { status }) } };
  }
  return { me: me.body, nodes: nodes.body, lists };
}

/** Opens the page for whoever HQ said the token is for: the Admin gets the accounts, a User their Nodes. */
async function enter(token, { me, nodes, lists }) {
  state.me = me.user;
  state.mine = me.decided_by;
  if (state.me.role === 'admin') {
    $('login').hidden = true;
    boot.done();
    $('admin').hidden = false;
    // Words left unsent in this tab wait in their boxes.
    adminAssistant.restoreDraft();
    startAdmin();
    return;
  }
  // A User's pushes reach the app too; the Admin has none.
  tellApp({ t: 'signin', token });
  state.nodes = nodes.nodes;
  state.hubBuild = nodes.hub_build;
  // Most often they are here by now, and the page shows with them; else it says that it is reading them.
  const known = await Promise.race([lists, new Promise((resolve) => setTimeout(resolve, LISTS_WAIT, null))]);
  if (known) takeLists(known);
  $('account-open').textContent = state.me.username;
  $('account-open').title = state.me.username;
  $('login').hidden = true;
  boot.done();
  $('app').hidden = false;
  workspaceTabs?.setUser(state.me.id);
  forgetOldReadings();
  assistant.restoreDraft();
  restoreNewPrompt();
  start(known ? null : lists);
  // Read once: it decides whether newer agent releases are offered on the Leaders view.
  void loadSettings();
}

/**
 * `reason` is a catalog key, shown on the sign-in page after the reload. Without
 * one, signing out was asked for, and the token is ended on the Hub too.
 */
async function signOut(reason) {
  const token = state.token;
  workspaceTabs?.signOut();
  forgetPlaces();
  taskReadings.clear();
  closeFiles(false);
  state.shellViews?.dispose();
  state.hubPermissionRequest++;
  state.me = null;
  state.sound?.dispose();
  state.sound = null;
  state.overviewRequest++;
  clearTimeout(state.overviewTimer);
  setNavigationOpen(false, false);
  statusReader.close();
  hubUpdates.close();
  channelScan.close();
  const scanRoot = $('channel-scan');
  if (scanRoot) clear(scanRoot);
  state.sideChats?.forget();
  state.attachments?.reset();
  state.newAttachments?.reset();
  forgetToken();
  tellApp({ t: 'signout' });
  try {
    for (const key of Object.keys(tabStorage())) {
      if (key.startsWith(`${DRAFT_KEY}:`) || key.startsWith(READING_KEY)) tabStorage().removeItem(key);
    }
    for (const key of Object.keys(localStorage)) if (key.startsWith(RECENT_KEY)) localStorage.removeItem(key);
  } catch {
    // Nothing kept, or nothing reachable.
  }
  state.link?.stop();
  if (reason) sessionStorage.setItem('boss.hub.reason', reason);
  else if (token) {
    // The page forgets the sign-in whether or not HQ hears of it.
    await hq.send('/api/v1/signout', {
      method: 'POST', signal: AbortSignal.timeout?.(5_000), headers: { Authorization: `Bearer ${token}` },
    }).catch(() => {});
  }
  location.reload();
}

/* ── start-up and refresh ───────────────────────────────────────────────── */

/** `lists` are HQ's own, when they had not come by the time the page showed. */
function start(lists) {
  state.startedAt = Date.now();
  // Whatever got no answer while the page was opening is all read now.
  state.missed = null;
  startSound();
  state.layers?.start();
  restoreOverviewScope();
  history.replaceState(overviewState(), '');
  void hq.health().then(({ body }) => {
    if (body?.version) $('hub-version').textContent = `v${body.version}`;
    noteHealth(body);
  });
  renderNodes();
  void refreshAll();
  const asked = state.listsRequest;
  // Unless the Leaders, or the stream, were quicker.
  void lists?.then((answers) => {
    if (asked !== state.listsRequest || state.listsRead > 0) return;
    takeLists(answers);
    renderAll();
  });
  void loadChannels();
  // What Activity leaves out, before the first frames are drawn.
  void notifications.load({ quiet: true });
  connect();
  setInterval(tick, 1_000);
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) tick();
  });
  followHash();
  // Somebody new has nothing to see yet but the way to add a Node.
  if (state.nodes.length === 0 && !location.hash) openPanel('manage');
}

/** HQ's own picture of what waits on the Boss and of the Interns, and what they pinned when that was read too. */
function takeLists([approvals, sessions, pins]) {
  if (approvals.status === 200) setApprovals(approvals.body.approvals);
  if (sessions.status === 200) takeSessions(sessions.body.sessions);
  if (pins) takePins(pins);
}

function takeSessions(sessions) {
  state.sessions = sessions;
  state.listsRead++;
  freshenPins();
}

/**
 * Whether a list without Interns is one that has none. Just after HQ started its own picture is
 * empty, until the Leaders have been asked.
 */
function internsKnown() {
  return state.sessions.length > 0 || state.inventoried && state.listsRead > 0;
}

/** Asks every online Node afresh. Used on sign-in and whenever the stream says it lost track. False when HQ gave no answer. */
async function refreshAll() {
  const request = ++state.listsRequest;
  const inventory = api('GET', '/api/v1/inventory?include=exited');
  const nodes = await api('GET', '/api/v1/nodes');
  if (request === state.listsRequest) takeNodes(nodes, true);
  // Each of these asks the Leaders itself: one that is slow to answer the inventory holds up only that.
  void loadHistory();
  void loadOverview(true);
  void todos.load();
  void loadPins();
  const answer = await inventory;
  const heard = nodes.status !== 0 && answer.status !== 0;
  if (answer.status !== 0) state.inventoried = true;
  if (request !== state.listsRequest) {
    renderSessions();
    return heard;
  }
  if (answer.status === 200) {
    setApprovals(answer.body.nodes.flatMap((entry) => entry.approvals));
    takeSessions(answer.body.nodes.flatMap((entry) => entry.sessions));
  }
  renderAll();
  state.announcing = true;
  return heard;
}

function takeNodes(nodes, force = false) {
  if (nodes.status !== 200) return;
  state.nodes = nodes.body.nodes;
  state.hubBuild = nodes.body.hub_build;
  syncShells(force);
}

/** The Hub's own view, which the stream has just changed. No Node is asked. */
function scheduleRefresh() {
  state.listsRequest++;
  if (state.refreshTimer) return;
  state.refreshTimer = setTimeout(async () => {
    state.refreshTimer = null;
    await refreshLists();
  }, 150);
}

/** False when HQ gave no answer. */
async function refreshLists() {
  const request = state.listsRequest;
  const [approvals, sessions, nodes] = await Promise.all([
    api('GET', '/api/v1/approvals'),
    api('GET', '/api/v1/sessions?include=exited'),
    api('GET', '/api/v1/nodes'),
  ]);
  const heard = [approvals, sessions, nodes].every((answer) => answer.status !== 0);
  if (request !== state.listsRequest) return heard;
  takeLists([approvals, sessions]);
  takeNodes(nodes);
  renderAll();
  state.announcing = true;
  return heard;
}

function renderAll() {
  rememberSessionProjects(state.sessions);
  renderHubReload();
  renderNodes();
  renderScope();
  renderApprovals();
  state.search?.refresh();
  renderSessions();
  renderNewTaskNodes();
  if (!$('project-add-panel').hidden && state.projectNodes !== JSON.stringify(state.nodes.map(({ name, online }) => [name, online]))) renderProjectNodes();
  renderTaskHead();
  if (state.task) renderTaskPlanning();
  renderArchiveOutcome();
  if (!$('manage').hidden) renderManage();
  if (!$('projects').hidden) {
    renderProjects();
    scheduleOverview();
  }
  if (!$('server').hidden && serverReader.state.info) {
    const current = state.nodes.find((node) => node.name === serverReader.state.node);
    if (current && current.online !== serverReader.state.info.online) {
      serverReader.state.info.online = current.online;
      renderServer();
    }
  }
  scheduleFeed();
}

const visible = (item) => state.selected === null || item.node === state.selected;
const visibleSession = (session) => matchesScope(session, state.selected, state.project, state.repository);
const nodeOnline = (name) => state.nodes.some((node) => node.name === name && node.online);

function rememberSessionProjects(sessions) {
  for (const session of sessions) state.sessionProjects.set(keyOf(session), session);
}

function visibleWaiting(item) {
  // Requests carry their Project, but only their Session carries the Repository.
  return matchesScope(item, state.selected, state.project) && (state.repository === null || state.repository ===
    (item.repository ?? state.sessionProjects.get(keyOf({ node: item.node, session_id: item.session_id }))?.repository));
}

function visibleActivity(item) {
  if (!visible(item)) return false;
  const side = item.session_id ?? item.session;
  if (side && isSideChat(state.sessionProjects?.get(keyOf({ node: item.node, session_id: side })))) return false;
  if (state.project === null && state.repository === null) return true;
  const id = item.session_id ?? item.session;
  // Connection events explain why the selected project's work may be stale.
  if (!id) return true;
  const session = state.sessionProjects.get(keyOf({ node: item.node, session_id: id }));
  return !!session && visibleSession(session);
}

/* ── the stream ─────────────────────────────────────────────────────────── */

function connect() {
  state.link = createLink({
    open: () => new WebSocket(streamUrl(location, state.resume)),
    auth: () => ({ t: 'auth', token: state.token }),
    frame: onFrame,
    changed: (unbroken) => {
      if (unbroken) {
        // It only seemed lost. What was to be read again already still is.
        if (state.missed) scheduleCatchUp();
        else state.behind = null;
      }
      // The browser's connection for everything else went the same way, most likely.
      if (!state.link.state.live && state.resume) hq.doubt();
      renderLink();
    },
    ended: () => void signOut('web.login.signedOut'),
    hidden: () => document.hidden,
  });
  state.link.start();
}

/** The Boss is back, or the phone's network is. Either way the connections may have died, with neither end told. */
function returned() {
  hq.doubt();
  state.link?.check();
}

/**
 * Says that the link is lost, and how old what the page shows is, until the page has caught up:
 * on a phone in a line under the bar, which folds there, and elsewhere on the bar itself.
 */
function renderLink() {
  const { live, lostAt, heardAt } = state.link.state;
  clearTimeout(state.linkTimer);
  if (!live) {
    // Lost again before it caught up, the page is as old as it was.
    state.behind ??= { at: heardAt, shown: false };
    const wait = lostAt + (state.resume ? LOSS_SEEN : FIRST_LOSS_SEEN) - Date.now();
    if (wait > 0) state.linkTimer = setTimeout(renderLink, wait);
    else state.behind.shown = true;
  }
  const shown = state.behind?.shown === true;
  const text = shown ? t('web.topbar.lost', { time: momentOf(state.behind.at) }) : '';
  const line = $('link-line');
  line.textContent = text;
  if (line.hidden === shown) {
    // It takes room on a phone: what is being read in a conversation stays still all the same (ADR-0041).
    const turn = () => { line.hidden = !shown; };
    [taskThread, state.sideChats, assistant].reduce((change, thread) => () => thread.keep(change), turn)();
  }
  const status = $('link-status');
  if (status.textContent !== text) status.replaceChildren(...(shown ? [el('span', { class: 'pill warn' }, text)] : []));
}

/** The hour, and the day too unless that is today. */
function momentOf(at) {
  const today = new Date(at).toDateString() === new Date().toDateString();
  return new Date(at).toLocaleString(document.documentElement.lang, today ? { timeStyle: 'short' } : { dateStyle: 'short', timeStyle: 'short' });
}

/**
 * Reads again, in place, what may have changed without the page being told: the link was lost, or
 * HQ says that it lost track (`resync`), when only the Leaders have the whole picture. The Boss
 * stays where they are reading (ADR-0041, ADR-0051).
 */
async function catchUp() {
  const mine = ++state.catchUps;
  const resync = state.missed?.resync === true;
  clearTimeout(state.againTimer);
  state.againTimer = null;
  const read = Promise.allSettled([resync ? refreshAll() : refreshLists(), reread()]);
  if (!resync) {
    scheduleHistory(0);
    scheduleOverview(true);
    todos.schedule();
    void loadPins();
  }
  if (assistant.state.loaded) assistant.schedule();
  void notifications.load({ quiet: true });
  readUnread();
  syncShells(true);
  const caughtUp = () => {
    if (state.link.state.live) state.behind = null;
    else if (state.behind) state.behind.at = Date.now();
    renderLink();
  };
  const { heard: before } = state;
  const patience = setTimeout(() => {
    if (mine !== state.catchUps) return;
    // A Leader that is slow to answer does not keep the line up for longer. An HQ that has answered nothing does.
    if (state.heard > before) caughtUp();
    else sayBehind();
  }, CATCH_UP_LIMIT);
  const heard = (await read).every(({ value }) => value !== false);
  clearTimeout(patience);
  // Without an answer from HQ this has been put on for again (`readAgain`).
  if (mine !== state.catchUps || !heard) return;
  state.missed = null;
  state.misses = 0;
  caughtUp();
}

/** The connection is a new one. A `resync` comes right after the `hello`: one catching up is for both. */
function scheduleCatchUp(resync = false) {
  state.catchUps++;
  state.missed = { resync: resync || state.missed?.resync === true };
  clearTimeout(state.catchUpTimer);
  state.catchUpTimer = setTimeout(() => void catchUp(), 20);
}

/** The link is up, and still what the page shows is old. */
function sayBehind() {
  state.behind = { at: state.behind?.at ?? state.link.state.heardAt, shown: true };
  renderLink();
}

/**
 * HQ gave no answer to a read, or gives none to one that waits. With the link up what the page
 * shows would stay old: it is read again soon, and the page says so once that has failed too.
 * With the link down its return sees to that.
 */
function readAgain() {
  state.missed ??= { resync: false };
  if (state.againTimer || !state.link?.state.live) return;
  if (state.misses > 0) sayBehind();
  state.againTimer = setTimeout(() => void catchUp(), backoff(state.misses++, document.hidden ? undefined : CATCH_UP_LIMIT));
}

/**
 * The open conversation and its side chats, as their Leader has them now. A reply half written
 * when the link went has a hole in it: what was written of it by now goes when the answer comes.
 * False when HQ gave none.
 */
async function reread() {
  clearTimeout(state.rereadTimer);
  if (state.task) state.task.torn = state.task.draft.length;
  return (await Promise.all([loadTask(), state.sideChats?.reread()])).every((heard) => heard !== false);
}

/** A Leader came back, or sent what it had kept while it was away: the frames say that something changed, not all of it. */
function scheduleReread() {
  clearTimeout(state.rereadTimer);
  state.rereadTimer = setTimeout(() => void reread(), 200);
}

function onFrame(frame) {
  if (!frame.historical) state.sound?.handleFrame(frame);
  switch (frame.t) {
    case 'hello':
      state.skew = frame.now - Date.now();
      state.misses = 0;
      if (state.resume) {
        // HQ may have restarted on another page.
        void pageFreshness.check();
        // Replayed frames follow and refresh what they touch; not everything has a frame, though.
        scheduleCatchUp();
        // A Terminal's own connection went with the others.
        state.shellViews?.suspend();
        state.shellViews?.resume();
      } else {
        state.resume = { epoch: frame.hub_epoch, seq: frame.seq };
        state.backlog = frame.seq;
        // What the page read as it opened got no answer, or is from well before this.
        if (state.missed || Date.now() - state.startedAt > LOSS_SEEN) scheduleCatchUp();
        else state.behind = null;
        renderLink();
        scheduleFeed();
      }
      return;
    case 'resync':
      // Recent saved frames follow this reset; the current lists still come from
      // the Nodes, which may have changed while the page was away.
      state.resume = { epoch: frame.hub_epoch, seq: frame.seq };
      state.backlog = frame.seq;
      addToFeed(frame);
      scheduleCatchUp(true);
      return;
    case 'node.status':
      state.resume = { epoch: frame.hub_epoch, seq: frame.seq };
      addToFeed(frame);
      scheduleRefresh();
      scheduleOverview(true);
      // Which Nodes can list their finished tasks has changed.
      scheduleHistory();
      state.shellViews?.nodeStatus(frame.node, frame.online);
      if (frame.online && frame.node === state.task?.node) scheduleReread();
      return;
    case 'todo.changed':
      todos.schedule();
      return;
    case 'pins.changed':
      void loadPins();
      return;
    case 'notifications.changed':
      void notifications.load({ quiet: true });
      return;
    case 'knowledge.changed':
      if (state.overview) scheduleOverview(true);
      return;
    case 'assistant.changed':
      if (assistant.state.loaded || !$('assistant').hidden) assistant.schedule();
      return;
    case 'assistant.delta':
      if (assistant.state.loaded) assistant.delta(frame);
      return;
    case 'assistant.activity':
      if (assistant.state.loaded) assistant.activity(frame);
      return;
    case 'session.read':
      state.resume = { epoch: frame.hub_epoch, seq: frame.seq };
      applyReadReceipt(frame.node, frame.session_id, frame.result_id);
      scheduleRefresh();
      scheduleOverview(true);
      return;
    case 'event': {
      if (frame.seq !== null) state.resume = { epoch: frame.hub_epoch, seq: frame.seq };
      const { event } = frame;
      if (event.type === 'session.created') rememberSessionProjects([{ ...event, node: frame.node }]);
      addToFeed(frame);
      // What a Leader kept while it was away. The feed has it; the conversation is read again rather than told piece by piece.
      if (frame.historical) {
        scheduleRefresh();
        if (frame.node === state.task?.node && frame.seq > state.backlog && changesHistory(event)) scheduleReread();
        return;
      }
      if (state.task && event.session_id === state.task.session_id && frame.node === state.task.node) state.task.heard = (state.task.heard ?? 0) + 1;
      reduceActivity(state.activity, frame.node, event, typeof event.ts === 'number' ? event.ts : Date.now());
      noteActivity(state.sessions, frame.node, event);
      if (event.type === 'session.archived' || event.type === 'session.unarchived') {
        applyArchiveMarker(frame.node, event.session_id, event.session.archived_at, event.session);
        noteArchiveForTabs(frame.node, event.session_id, event.session.archived_at != null);
        state.historyRequest++;
      }
      if (event.type.startsWith('plan.')) applyPlanEvent(frame.node, event);
      if (event.type === 'approval.decided') {
        finishApproval({ node: frame.node, approval_id: event.approval_id },
          event.outcome === 'abandoned' ? 'warn' : 'ok', describeOutcome(event, state.mine));
      }
      if (changesLists(event)) scheduleRefresh();
      if (event.type === 'session.created' || event.type === 'session.exited' || event.type === 'session.archived' || event.type === 'session.unarchived') scheduleHistory();
      state.sideChats?.onEvent(frame.node, event);
      onTaskEvent(frame.node, event);
      return;
    }
  }
}

/* ── sound ──────────────────────────────────────────────────────────────── */

function startSound() {
  state.sound?.dispose();
  state.sound = createSoundNotifier({
    account: state.me.id,
    sessionOrigin: (node, id) => state.sessions.find((session) => session.node === node && session.session_id === id)?.origin,
    // A category hidden from Activity makes no sound either (ADR-0044).
    hidden: (category) => notifications.hiddenInActivity().has(category),
    onChange: renderSound,
  });
  if (state.resume) state.sound.handleFrame({ t: 'hello', hub_epoch: state.resume.epoch, seq: state.resume.seq });
  state.sound.restore();
  renderSound();
}

function renderSound() {
  const status = state.sound?.status ?? 'off';
  const box = $('sound-toggle');
  box.checked = state.sound?.enabled ?? false;
  box.disabled = status === 'unavailable';
  box.title = box.disabled ? t('web.sound.unavailable') : '';
  $('sound-resume').hidden = status !== 'blocked';
}

/** Saved preferences can be activated by an ordinary click or keystroke too. */
function restoreSound(event) {
  if (event.isTrusted && !event.target.closest?.('#sound-setting, #sound-resume')) state.sound?.restore();
}

/* ── Nodes ──────────────────────────────────────────────────────────────── */

function renderNodes() {
  const previousScope = [state.selected, state.project];
  if (state.selected !== null && !state.nodes.some((node) => node.name === state.selected)) selectNode(null);
  if (state.project !== null && state.overview && !state.overviewLoading && !state.overviewError
      && !state.overview.errors?.some((error) => error.node === state.selected)
      && !projectsOnNode(state.overview, state.selected).some((project) => project.name === state.project)) {
    selectNode(state.selected);
  }
  const route = readProjectRoute(location.hash) || location.hash.startsWith('#leader=');
  if (route && (previousScope[0] !== state.selected || previousScope[1] !== state.project)) {
    history.replaceState(overviewState(), '', overviewAddress());
  }
  const list = $('nodes');
  const focused = $('navigation').contains(document.activeElement) ? document.activeElement.dataset.navigationKey : undefined;
  clear(list);
  const now = Date.now();
  const items = waitingItems();
  const all = waitingCounts(items, now, state.skew);
  const { pinned, listings } = listInterns(items);
  renderPinned(pinned);
  list.append(nodeButton(null, t('web.nodes.all'), null, all));
  // Keep the existing connection and character order, including names with digits.
  const nodes = [...state.nodes].sort((a, b) =>
    Number(b.online) - Number(a.online) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0),
  );
  // A phone's menu leaves the Interns to its list, and gives each Project its part of its Leader's count.
  const phone = !!state.phone?.on;
  const placed = phone && (state.overview || state.overviewError);
  for (const node of nodes) {
    const own = items.filter((item) => item.node === node.name);
    const waiting = placed ? waitingByProject(own, projectsOnNode(state.overview, node.name), now, state.skew) : null;
    list.append(nodeButton(node.name, node.name, node.online, waitingCounts(own, now, state.skew), node, phone ? null : listings.get(node.name), waiting));
  }
  workspaceTabs?.refresh();
  if (focused !== undefined) $('navigation').querySelector(`[data-navigation-key="${CSS.escape(focused)}"]`)?.focus({ preventScroll: true });
  $('nodes-none').hidden = state.nodes.length > 0;
  const scoped = waitingCounts(items.filter(visibleWaiting), now, state.skew);
  $('waiting-count').textContent = scoped.open > 0 ? String(scoped.open) : '';
  $('waiting-held').textContent = scoped.held > 0 ? String(scoped.held) : '';
  const label = ({ open, held }) => [
    open > 0 ? t('web.waiting.countOpen', { count: open }) : null,
    held > 0 ? t('web.waiting.countHeld', { count: held }) : null,
  ].filter(Boolean).join(', ');
  $('waiting-count-label').textContent = label(scoped);
  $('waiting-global-count').textContent = all.open > 0 ? String(all.open) : all.held > 0 ? String(all.held) : '';
  $('waiting-global-count').classList.toggle('quiet', all.open === 0);
  $('waiting-global-label').textContent = label(all);
  state.phone?.counts(all, label(all));
  document.title = all.open > 0 ? `(${all.open}) Boss Agent` : 'Boss Agent';
  const favicon = all.open > 0 ? '/favicon-lit.svg' : '/favicon.svg';
  if ($('favicon').getAttribute('href') !== favicon) $('favicon').setAttribute('href', favicon);
  renderNavigation();
}

/**
 * The Interns as the Workspace lists them, the pinned ones and then each Leader's under its
 * Projects, and what each shows there and on its tab. A Leader's are not listed before the
 * Projects first arrive, when every Intern would land in a folder of its own. The open Intern
 * stays where it was first listed until another page opens.
 */
function listInterns(items) {
  const requests = items.filter((item) => item.kind !== 'plan' && item.kind !== 'unread');
  const open = state.task && !$('task').hidden ? state.task : null;
  const kept = state.keptIntern;
  if (kept && (kept.node !== open?.node || kept.session_id !== open?.session_id)) state.keptIntern = null;
  const pinned = pinnedInterns(state.pins ?? new Map(), requestsByIntern(requests, { now: Date.now(), skew: state.skew, known: knownSession }));
  const listings = new Map();
  state.internMarks = new Map(pinned.filter(({ mark }) => !mark.resting).map(({ session, mark }) => [keyOf(session), mark]));
  if (!state.overview && !state.overviewError) return { pinned, listings };
  for (const node of state.nodes) {
    const keep = state.keptIntern?.node === node.name ? state.keptIntern : null;
    const listing = workspaceInterns(node.name, state.sessions, requests, projectsOnNode(state.overview, node.name), keep, state.pins ?? undefined);
    listings.set(node.name, listing);
    for (const entry of listing.entries) {
      if (!entry.mark.resting) state.internMarks.set(`${node.name}\u0000${entry.session.session_id}`, entry.mark);
      if (open && !state.keptIntern && open.node === node.name && open.session_id === entry.session.session_id) {
        state.keptIntern = { node: node.name, session_id: open.session_id, group: entry.group, at: entry.at };
      }
    }
  }
  return { pinned, listings };
}

/**
 * Interns listed in the Workspace, each opening its conversation; under the pointer its pin takes
 * the place of its state. `placed` says in the title where each works, when nothing over it does.
 */
function internEntries(interns, placed = false) {
  return interns.map(({ session, mark }) => {
    const { node } = session;
    const name = sessionTitle(session);
    const label = [name, mark.stale ? t('web.sessions.lastKnown', { status: mark.word }) : mark.word].join(' · ');
    const key = `${enc(node)}/${session.session_id}`;
    const pin = pinButton(session, 'navigation', { 'data-navigation-key': `pin:${key}` });
    const failure = pinFailed(session, 'navigation');
    return el('li', { class: 'intern' }, el('button', {
      type: 'button', class: mark.stale ? 'intern-entry stale' : 'intern-entry', 'aria-label': label,
      title: placed ? `${label}\n${[projectDisplayName(session.project, session.cwd), node].filter(Boolean).join(' · ')}` : label,
      'data-intern-node': node, 'data-intern': session.session_id, 'data-navigation-key': `intern:${key}`,
      on: { click: () => openTask(node, session.session_id) },
    }, el('span', { class: 'intern-name' }, name), el('span', { class: `intern-state tone-${mark.tone}` }, mark.word)),
    pin, failure ? el('p', { class: 'result error' }, failure.text) : null);
  });
}

/** What the Boss pinned, of every Leader, over the Leaders; a phone's menu leaves it to the list. */
function renderPinned(pinned) {
  const shown = pinned.length > 0 && !state.phone?.on;
  $('pinned').hidden = !shown;
  $('pinned-interns').replaceChildren(...(shown ? internEntries(pinned, true) : []));
}

function selectNode(name) {
  state.selected = name;
  state.project = null;
  state.repository = null;
  // A search is its own list's.
  state.search?.end();
  if (name !== null) state.expandedNodes.set(name, true);
}

function openProject(node, project, navigate = true) {
  selectNode(node);
  state.project = project;
  state.newTaskScope = null;
  if (!navigate) state.search?.take(history.state?.bossSearch);
  showOverview(false);
  if (navigate && location.hash !== projectHash(node, project)) history.pushState(overviewState(), '', projectHash(node, project));
  renderAll();
  history.replaceState(overviewState(), '');
  void loadHistory();
}

function renderScope() {
  const project = projectsOnNode(state.overview, state.selected).find((entry) => entry.name === state.project);
  $('overview-title').textContent = state.project !== null
    ? t('web.navigation.projectScope', { node: state.selected, project: project ? projectDisplayName(project.name, project.cwd) : state.project })
    : state.repository !== null ? t('web.sessions.onlyRepository', { repository: repositoryLabel(state.repository) })
      : state.selected ?? t('web.nodes.all');
  const node = state.nodes.find((entry) => entry.name === state.selected);
  $('shell-new').hidden = !node?.shell_supported || !node.online;
  if ($('shell-new').hidden) setResult($('shell-new-result'), '', '');
}

/** What waits on the Boss, in violet; quiet when nothing of it can be answered now, and no badge when nothing waits. */
function waitingBadge({ open, held }) {
  if (open + held === 0) return [];
  return [
    el('span', { class: open > 0 ? 'count' : 'count quiet', 'aria-hidden': 'true' }, String(open || held)),
    el('span', { class: 'visually-hidden' }, open > 0 ? t('web.nodes.pending', { count: open }) : t('web.waiting.countHeld', { count: held })),
  ];
}

/** `listing` is a Leader's Interns under its Projects, and `waiting`, on a phone, what each Project has in their place. */
function nodeButton(name, label, online, counts, node, listing, waiting) {
  const title = node
    ? [label, t(node.online ? 'web.nodes.online' : 'web.nodes.offline'),
        node.version ? t('web.nodes.version', { version: node.version }) : null,
        node.last_seen_at ? t('web.nodes.lastSeen', { ago: formatAgo(Date.now() - node.last_seen_at) }) : null,
      ].filter(Boolean).join(' · ')
    : t('web.nodes.every');
  const button = el('button', {
    type: 'button', 'data-node': name ?? '', 'data-navigation-key': `node:${name ?? ''}`, title,
    on: { click: () => openLeader(name) },
  },
    // A Leader's dot follows its name, which starts where every other name in the Workspace does.
    online === null ? icon('layers') : null,
    el('span', { class: 'name' }, label),
    online === null ? null : el('span', { class: `dot ${online ? 'online' : ''}` }),
    ...waitingBadge(counts),
  );
  if (!node) return el('li', {}, button);
  const expanded = state.expandedNodes.get(name) ?? state.selected === name;
  const children = el('ul', { id: `node-projects-${name}`, class: 'node-projects' });
  const toggle = el('button', {
    type: 'button', class: 'node-expand', 'data-navigation-key': `expand:${name}`,
    'aria-label': t(node.shell_supported ? 'web.navigation.nodeContents' : 'web.navigation.nodeProjects', { node: name }), 'aria-controls': children.id, 'aria-expanded': String(expanded),
    on: { click: () => {
      state.expandedNodes.set(name, toggle.getAttribute('aria-expanded') !== 'true');
      renderNodes();
    } },
  }, icon('chevron-right'));
  // Folded, a Leader still shows each Project with Interns listed, and those Interns; on a phone, each with a violet count.
  const unlessFolded = (item) => {
    item.hidden = !expanded;
    return item;
  };
  const projects = projectsOnNode(state.overview, name);
  const names = projects.map((project) => projectDisplayName(project.name, project.cwd));
  for (const project of projects) {
    const display = projectDisplayName(project.name, project.cwd);
    const interns = listing?.byProject.get(project.name) ?? [];
    const asked = waiting?.byProject.get(project.name) ?? { open: 0, held: 0 };
    const item = el('li', {}, el('button', {
      type: 'button', 'data-project-node': name, 'data-project': project.name,
      'data-navigation-key': `project:${enc(name)}/${enc(project.name)}`, title: project.cwd,
      on: { click: () => openProject(name, project.name) },
    }, el('span', { class: 'project-name' }, display),
      names.filter((value) => value === display).length > 1 ? el('span', { class: 'project-location' }, project.cwd) : null,
      ...waitingBadge(asked),
    ), interns.length ? el('ul', { class: 'node-interns' }, internEntries(interns)) : null);
    children.append(interns.length || asked.open > 0 ? item : unlessFolded(item));
  }
  // A folder that is no Project is only a heading over the Interns that run in it.
  for (const folder of listing?.folders ?? []) {
    children.append(el('li', {}, el('span', { class: 'intern-folder', title: folder.cwd }, folder.name), el('ul', { class: 'node-interns' }, internEntries(folder.interns))));
  }
  // On a phone it has no Interns to head, and leads to the Leader's list, which has them first.
  for (const { cwd, name: folder, counts: asked } of waiting?.folders ?? []) {
    const item = el('li', {}, el('button', {
      type: 'button', class: 'folder-entry', 'data-navigation-key': `folder:${enc(name)}/${enc(cwd)}`, title: cwd,
      on: { click: () => openLeader(name) },
    }, el('span', { class: 'project-name' }, folder), ...waitingBadge(asked)));
    children.append(asked.open > 0 ? item : unlessFolded(item));
  }
  const failed = state.overviewError || state.overview?.errors?.some((error) => error.node === name);
  if (!projects.length) children.append(unlessFolded(el('li', { class: 'aside' }, t(
    state.overviewLoading && !state.overview ? 'web.navigation.loadingProjects'
      : failed || !node.online ? 'web.navigation.projectsUnavailable'
        : state.overview ? 'web.projects.empty' : 'web.navigation.loadingProjects',
  ))));
  else if (failed || !node.online) children.append(unlessFolded(el('li', { class: 'aside project-stale' }, t('web.navigation.cachedProjects'))));
  // A phone has no other place that shows them from every page.
  if (node.shell_supported) children.append(...shellEntries(name).map(phoneWide.matches ? (item) => item : unlessFolded));
  children.hidden = [...children.children].every((item) => item.hidden);
  return el('li', {}, el('div', { class: 'node-row' }, toggle, button), children);
}

/** A Node's Shells under it in the sidebar, each until it is closed. */
function shellEntries(name) {
  const list = state.shellViews?.list(name);
  return (list?.shells ?? []).map((shell) => el('li', {}, el('button', {
    type: 'button', class: 'shell-entry', 'data-shell-node': name, 'data-shell-id': shell.shell_id,
    'data-navigation-key': `shell:${enc(name)}/${shell.shell_id}`, title: shell.cwd ?? '',
    on: { click: () => void openShell(name, shell.shell_id) },
  }, icon('terminal'), el('span', { class: 'project-name' }, shellLabel(shell, t)))));
}

/**
 * The Shells, from a module the page loads only once some Node can have them: a Hub
 * that has not restarted since this page changed does not serve it, and the rest of
 * the page must still work there.
 */
function loadShellViews() {
  if (state.shellViews) return Promise.resolve(state.shellViews);
  state.shellViewsLoading ??= import('./shells.js').then(({ createShellViews }) => {
    state.shellViews = createShellViews({
      // Its state and buttons stand in the bar, its frames in the work (ADR-0045).
      root: $('app'), t, api, getToken: () => state.token, submissionId: newSubmissionId,
      confirm: (question, yes, onYes, onKeep) => confirmation(null, question, yes, onYes, onKeep),
      onChange: () => {
        renderNodes();
        // A phone's list of a Leader has its terminals as well.
        if (phoneWide.matches && !$('overview').hidden) renderSessions();
      },
      onLayer: (name, open, close) => (open ? layers.opened(name, close) : layers.closed(name)),
      readClipboard,
      onClosed: (node) => {
        if ($('shell').hidden) return;
        selectNode(node);
        showOverview();
        renderAll();
      },
      unauthorized: () => void signOut('web.login.signedOut'),
    });
    state.shellViews.visible(!$('shell').hidden);
    return state.shellViews;
  }, () => {
    state.shellViewsLoading = null;
    return null;
  });
  return state.shellViewsLoading;
}

/** Keeps each Node's list of Shells fresh, once any Node can have them. */
function syncShells(force = false) {
  if (!state.nodes.some((node) => node.shell_supported)) return;
  void loadShellViews().then((views) => views?.refreshNodes(state.nodes, force));
}

async function openShell(node, shellId, navigate = true) {
  const views = await loadShellViews();
  if (!views) {
    showOverview(false);
    renderAll();
    return;
  }
  state.task = null;
  clearTimeout(state.taskTimer);
  state.expandedNodes.set(node, true);
  if (navigate && location.hash !== shellHash(node, shellId)) history.pushState(overviewState(), '', shellHash(node, shellId));
  showView('shell');
  views.show(node, shellId);
  if (!views.list(node)) void views.refresh(node);
  renderNodes();
}

/** Opens a new Shell on a Node, from its overview, and shows it once it runs. */
async function newShell(node, cwd) {
  const views = await loadShellViews();
  if (!views) return;
  if (state.selected !== node || $('overview').hidden) {
    selectNode(node);
    showOverview();
    renderAll();
  }
  const list = views.list(node);
  if (list?.status && list.status !== 'ready') {
    setResult($('shell-new-result'), 'error', t(statusKey(list.status) ?? 'web.shell.failed'));
    return;
  }
  setResult($('shell-new-result'), '', t('web.shell.opening'));
  const opened = await views.open(node, cwd);
  if (opened.error) {
    setResult($('shell-new-result'), 'error', opened.error);
    return;
  }
  setResult($('shell-new-result'), '', '');
  void openShell(node, opened.shellId);
}

/* ── Waiting on you ────────────────────────────────────────────────────── */

function waitingItems() {
  return [...state.approvals, ...state.sessions.flatMap((session) => {
    if (isArchived(session)) return [];
    const plan = session.plan_confirmation;
    if (plan?.state === 'pending') return [{
      ...session, kind: 'plan', plan, approval_id: plan.plan_id,
      requested_at: plan.requested_at, expires_at: plan.expires_at ?? null, reminders_sent: 0,
      stale: session.stale || !plan.capabilities.execute,
    }];
    return session.unread_result && !isSideChat(session) ? [{
      ...session, kind: 'unread', approval_id: `unread-${session.session_id}-${session.unread_result}`,
      requested_at: session.last_turn?.at ?? 0, expires_at: null, reminders_sent: 0,
    }] : [];
  })].filter((item) => !state.resolvedApprovals.has(keyOf(item)));
}

function applyPlanEvent(node, event) {
  const key = keyOf({ node, approval_id: event.plan_id ?? event.plan?.plan_id });
  if (event.type !== 'plan.resolved' && state.finishedPlans.has(key)) return;
  if (event.type === 'plan.resolved') state.finishedPlans.add(key);
  for (const session of [...state.sessions.filter((entry) => entry.node === node), ...(state.task?.node === node && state.task.session ? [state.task.session] : [])]) {
    if (session.session_id !== event.session_id) continue;
    if (event.session) Object.assign(session, mergeSessionSnapshot(session, event.session));
    if (event.type === 'plan.resolved') {
      if (session.plan_confirmation?.plan_id === event.plan_id) session.plan_confirmation = null;
    } else session.plan_confirmation = event.plan;
  }
  const id = event.plan_id ?? event.plan?.plan_id;
  if (event.type !== 'plan.updated' || event.plan.state !== 'submitting') state.planRequests.delete(id);
  if (event.type === 'plan.resolved' || (event.type === 'plan.updated' && event.plan.state === 'editing')) {
    finishApproval({ node, approval_id: id }, 'ok', t(event.type === 'plan.resolved' ? `plan.outcome.${event.outcome}` : 'plan.editing'));
  }
}

async function respondToPlan(session, action, text, skill) {
  const plan = session.plan_confirmation ?? session.plan;
  if (!plan || !nodeOnline(session.node) || state.planRequests.has(plan.plan_id)) return;
  if (action === 'execute' ? !plan.capabilities.execute : !plan.capabilities.feedback) return;
  state.planRequests.set(plan.plan_id, true);
  renderAll();
  const payload = { plan_id: plan.plan_id, action, ...(text !== undefined ? { text } : {}), ...(skill ? { skill } : {}) };
  const identity = JSON.stringify([session.node, session.session_id, payload]);
  state.planRetries ??= new Map();
  const submissionKey = state.planRetries.get(identity) ?? newSubmissionId();
  state.planRetries.set(identity, submissionKey);
  const result = await api('POST', `/api/v1/nodes/${enc(session.node)}/sessions/${enc(session.session_id)}/plan`, payload, submissionKey);
  if (result.status === 200 || result.status === 202 || result.status >= 400 && result.status < 500) state.planRetries.delete(identity);
  if (state.planRetries.size > 32) state.planRetries.delete(state.planRetries.keys().next().value);
  if (result.status === 200) {
    applyPlanEvent(session.node, result.body.plan);
    if (action === 'continue_planning') {
      if (state.task?.node !== session.node || state.task?.session_id !== session.session_id) openTask(session.node, session.session_id);
      $('task-text').focus({ preventScroll: true });
    }
  } else if (result.status !== 202) state.planRequests.delete(plan.plan_id);
  const message = result.status === 202 ? t('web.task.sentPending') : result.status === 200 ? t(action === 'continue_planning' ? 'plan.editing' : action === 'execute' ? 'plan.outcome.executed' : 'plan.outcome.revised') : errorText(result.status, result.body);
  const card = state.cards.get(keyOf({ node: session.node, approval_id: plan.plan_id }));
  if (card && !card.done) setResult(card.root.querySelector('.result'), result.status >= 400 ? 'error' : 'info', message);
  if (state.task?.node === session.node && state.task?.session_id === session.session_id) setResult($('task-result'), result.status >= 400 ? 'error' : 'info', message);
  renderAll();
  scheduleRefresh();
  return result;
}

function setApprovals(approvals) {
  state.approvals = approvals.filter((approval) => !state.resolvedApprovals.has(keyOf(approval)));
}

/** A verdict can arrive before the card, or before the HTTP request has returned. */
function finishApproval(approval, tone, text) {
  const key = keyOf(approval);
  state.resolvedApprovals.add(key);
  setApprovals(state.approvals);
  state.cards.get(key)?.finish(tone, text);
  renderNodes();
  renderApprovals();
}

/**
 * The overview shows the selected scope, answerable first. Keep filtered cards
 * detached so a partially answered question survives a change of scope.
 */
function renderApprovals() {
  const container = $('approvals');
  // With a task open, dock its requests; plans and unread results stay on the overview.
  const dock = state.task && !$('task').hidden ? $('task-requests') : null;
  // An open side chat's requests are answered in its panel, beside its answers; the
  // task's other side chats' wait with the task's own, named as theirs (ADR-0027).
  const side = dock ? state.sideChats?.dock() ?? null : null;
  const ofTask = (approval) => approval.node === state.task.node && (approval.session_id === state.task.session_id
    ? approval.kind !== 'plan' : knownSession(approval.node, approval.session_id)?.side_of === state.task.session_id);
  // In the Assistant's window, what its Todos' tasks ask waits beside the conversation (ADR-0032).
  const assistantDock = !$('assistant').hidden ? $('assistant-requests') : null;
  const linked = new Set(assistantDock ? todos.state.todos.flatMap((todo) => (todo.steps ?? []).filter((step) => step.session_id).map((step) => `${step.node}\u0000${step.session_id}`)) : []);
  const homeOf = (approval) => assistantDock && approval.kind !== 'unread' && linked.has(`${approval.node}\u0000${approval.session_id}`) ? assistantDock
    : side && approval.kind !== 'unread' && approval.node === side.node && approval.session_id === side.session_id ? side.container
      : dock && approval.kind !== 'unread' && ofTask(approval) ? dock : visibleWaiting(approval) ? container : null;
  const current = new Map(waitingItems().map((approval) => [keyOf(approval), approval]));
  for (const [key, card] of state.cards) {
    if (card.done) {
      // Keep the result where it was answered, only while it belongs there.
      const home = card.root.parentElement;
      if (home === container ? visibleWaiting(card.approval) : home && home === homeOf(card.approval)) continue;
    } else if (current.has(key)) continue;
    card.root.remove();
    state.cards.delete(key);
  }
  const arrived = [];
  const at = new Map([[container, 0], [dock, 0], ...(side ? [[side.container, 0]] : []), ...(assistantDock ? [[assistantDock, 0]] : [])]);
  let open = 0;
  for (const approval of orderApprovals([...current.values()], Date.now(), state.skew)) {
    const key = keyOf(approval);
    const home = homeOf(approval);
    let card = state.cards.get(key);
    if (!card) {
      card = buildCard(approval);
      state.cards.set(key, card);
      if (home) arrived.push(card);
    } else {
      if (!home) card.root.remove();
      card.update(approval);
    }
    if (!home || card.done) continue;
    if (home === container) open++;
    // Move only what is out of place, so a card being typed into keeps its focus.
    const index = at.get(home);
    if (home.children[index] !== card.root) home.insertBefore(card.root, home.children[index] ?? null);
    at.set(home, index + 1);
  }
  sayEmpty('waiting-empty', 'web.waiting.empty', internsKnown());
  $('waiting-empty').hidden = open > 0;
  const docked = dock ? [...dock.children].filter((node) => !node.classList.contains('done')).length : 0;
  $('task-requests-panel').hidden = !dock || dock.children.length === 0;
  $('assistant-requests-panel').hidden = !assistantDock || assistantDock.children.length === 0;
  const assistantDocked = assistantDock ? [...assistantDock.children].filter((node) => !node.classList.contains('done')).length : 0;
  $('assistant-requests-count').textContent = assistantDocked > 0 ? t('web.task.pendingRequests', { count: assistantDocked }) : '';
  $('task-requests-count').textContent = docked > 0 ? t('web.task.pendingRequests', { count: docked }) : '';
  if (state.announcing && arrived.length > 0) {
    announce(arrived.map((card) => t('web.waiting.arrived', { what: card.headline, node: card.approval.node })).join('. '));
  }
  follow();
}

function announce(text) {
  const announcer = $('announcer');
  announcer.textContent = '';
  // A fresh text node after a beat, so the same words twice are still read twice.
  setTimeout(() => (announcer.textContent = text), 50);
}

/** A `#card-…` address, as a notification might link to, scrolls to its card once. */
function follow() {
  const hash = location.hash.slice(1);
  if (!hash.startsWith('card-') || state.followed === hash) return;
  const target = document.getElementById(hash);
  if (!target) return;
  state.followed = hash;
  reveal(target, 'center');
  target.focus({ preventScroll: true });
}

const cardId = (approval) => `card-${`${approval.node}-${approval.approval_id}`.replace(/[^A-Za-z0-9_-]/g, '_')}`;

function buildCard(approval) {
  const root = el('article', { class: 'card', id: cardId(approval), tabIndex: -1 });
  const when = el('span', { class: 'when' });
  const reminder = el('span', { class: 'meta' });
  const result = el('p', { class: 'result', role: 'status' });
  const controls = [];
  const card = { root, done: false, expired: false, approval, headline: '', primary: null, keys: {}, update, finish };

  const where = el(
    'span',
    { class: 'meta' },
    `${approval.node} · ${requestLabel(knownSession(approval.node, approval.session_id) ?? approval, (side) => knownSession(approval.node, side))}${approval.origin === 'terminal' ? ` · ${t('web.card.inTerminal')}` : ''}`,
  );
  // Only the request's source knows whether the native prompt is available too.
  const promptHint = terminalPromptHint(approval);
  const race = promptHint ? el('p', { class: 'aside' }, promptHint) : null;
  const button = (label, cls, onClick) => {
    const node = el('button', { type: 'button', class: cls, on: { click: onClick } }, label);
    controls.push(node);
    return node;
  };
  // On a phone no heading stands over the cards: each says what it is, and that a side chat asks.
  const side = knownSession(approval.node, approval.session_id)?.side_of ? el('span', { class: 'card-kind card-side' }, `${t('web.side.title')} · `) : null;
  // What answers the request stays together, as one piece a panel keeps in sight while the rest is read:
  // why an answer did not go, the answers, and what the lasting one grants.
  const foot = (answers, scope = null) => el('div', { class: 'card-foot' }, result, el('div', { class: 'actions answer' }, answers), scope);

  if (approval.kind === 'unread') {
    card.headline = t('common.unreadResult');
    root.append(el('div', { class: 'card-head' }, el('span', { class: 'headline' }, card.headline), where));
    if (approval.last_turn?.text) root.append(agentBody(prosePreview(approval.last_turn.text, 600), 'card-body'));
    const view = button(t('web.card.viewSession'), 'primary', () => openTask(approval.node, approval.session_id));
    card.primary = view;
    root.append(el('div', { class: 'actions' }, view), result);
  } else if (approval.kind === 'plan') {
    card.headline = t('plan.ready');
    root.append(el('div', { class: 'card-head' }, el('span', { class: 'headline' }, card.headline), where, when));
    root.append(agentBody(approval.plan.preview, 'card-body'));
    const view = button(t('web.card.viewSession'), 'ghost', () => openTask(approval.node, approval.session_id));
    const execute = button(t('web.task.implement'), 'primary', () => void respondToPlan(approval, 'execute'));
    const revise = button(t('web.task.keepPlanning'), '', () => void respondToPlan(approval, 'continue_planning'));
    card.primary = execute;
    root.append(foot([execute, revise, view]));
  } else if (approval.kind === 'approval') {
    const summary = summariseTool(approval.tool_name, approval.tool_input);
    card.headline = summary.headline;
    root.append(el('div', { class: 'card-head' }, el('span', { class: 'headline' },
      side, el('span', { class: 'card-kind' }, t('web.card.kind', { what: t('web.notifications.categories.approval') })), summary.headline), where, reminder, when));
    for (const block of summary.blocks) root.append(block.kind === 'markdown' ? agentBody(block.text, 'card-body', block.full) : el('pre', { class: block.kind === 'code' ? undefined : 'plain', title: block.full }, block.text));
    root.append(el('details', {}, el('summary', {}, t('web.card.fullInput')), el('pre', {}, summary.full)));
    if (race) root.append(race);
    const allowOnce = button(t('web.card.allowOnce'), 'primary', () => decide({ decision: 'allow_once' }));
    const deny = button(t('web.card.deny'), 'danger', () => decide({ decision: 'deny', message: null }));
    card.primary = allowOnce;
    card.keys = { a: allowOnce, d: deny };
    // Only where the agent offered it: with no offer "for the session" means nothing, and
    // Boss Agent does not quietly make it mean "once" (ADR-0011). An older Node sends no word.
    const allowSession = approval.session_scope === false ? null : button(t('web.card.allowSession'), '', () => decide({ decision: 'allow_session' }));
    const scope = sessionScope(approval.suggestions);
    root.append(foot([allowOnce, allowSession, deny],
      scope && el('p', { class: 'scope' }, scope.kind === 'rules' ? withCode('web.card.scopeRules', 'rules', scope.text) : withCode('web.card.scopeMode', 'mode', scope.text))));
    // The rarer answers wait behind one more step, so the three that matter stand alone.
    const reason = el('input', {
      type: 'text',
      placeholder: t('web.card.reasonPlaceholder'),
      'aria-label': t('web.card.reasonLabel'),
      maxLength: 500,
    });
    controls.push(reason);
    const denyWithReason = button(t('web.card.denyWithReason'), 'danger', () => decide({ decision: 'deny', message: reason.value.trim() || null }));
    reason.addEventListener('keydown', (event) => {
      if (enterPressed(event)) denyWithReason.click();
    });
    root.append(
      el(
        'details',
        { class: 'more' },
        el('summary', {}, t('web.card.moreAnswers')),
        el('div', { class: 'actions' }, reason, denyWithReason),
        el('div', { class: 'actions cancel' }, button(t('web.card.cancel'), '', () => cancel())),
      ),
    );
  } else {
    const form = approval.kind === 'elicitation';
    const info = form ? formInfo(approval) : null;
    card.headline = form ? t('web.card.formFrom', { server: info.server }) : t('web.card.asking');
    root.append(el('div', { class: 'card-head' }, el('span', { class: 'headline' }, side, card.headline), where, reminder, when));
    if (form && info.message) root.append(agentBody(prosePreview(info.message, 2000), 'card-body', info.message));
    const questions = approval.questions ?? [];
    const readers = questions.map((question, index) => questionField(approval, question, index, form, controls, root));
    if (race) root.append(race);
    const submit = button(t('web.card.submit'), 'primary', () => {
      const built = buildAnswers(questions, readers.map((read) => read()), { form });
      if (!built.complete) return setResult(result, 'error', t('web.card.unanswered', { questions: built.missing.join(', ') }));
      void decide({ decision: 'answer', answers: built.answers });
    });
    const refuse = button(t(form ? 'web.card.decline' : 'web.card.skip'), 'danger', () =>
      // Declining a form refuses it; skipping a question answers "none of these". The
      // agent reads the reason, so it stays in English whatever the page speaks.
      form ? decide({ decision: 'deny', message: 'Declined from the Hub.' }) : decide({ decision: 'answer', answers: skipAnswers(questions) }),
    );
    card.primary = submit;
    root.append(foot([submit, refuse]));
  }
  root.setAttribute('aria-label', t('web.card.label', { what: card.headline, node: approval.node }));
  update(approval);
  return card;

  function update(next) {
    card.approval = next;
    if (card.done) return;
    if (next.kind === 'unread') where.textContent = `${next.node} · ${sessionLabel(next)}${next.origin === 'terminal' ? ` · ${t('web.card.inTerminal')}` : ''}`;
    root.classList.toggle('stale', next.stale);
    root.classList.toggle('reminded', next.reminders_sent > 0);
    reminder.textContent = next.reminders_sent > 0 ? t('web.card.reminder', { count: next.reminders_sent }) : '';
    for (const control of controls) control.disabled = next.stale || card.busy === true || (next.kind === 'plan' && state.planRequests.has(next.plan.plan_id));
    const offline = t(next.kind === 'unread' ? 'web.card.resultOffline' : 'web.card.nodeOffline');
    if (next.stale) setResult(result, 'warn', offline);
    else if (result.textContent === offline) setResult(result, '', '');
    tickCard(card, when);
  }

  function finish(tone, text) {
    if (card.done) return;
    const focused = root.contains(document.activeElement);
    card.done = true;
    card.removeAt = Date.now() + RESOLVED_CARD_MS;
    root.classList.remove('stale', 'expired', 'reminded');
    root.classList.add('done');
    for (const control of controls) control.disabled = true;
    card.primary = null;
    card.keys = {};
    setResult(result, tone, text);
    where.textContent = `${approval.node} · ${sessionLabel(knownSession(approval.node, approval.session_id) ?? approval)}`;
    where.title = where.textContent;
    const view = el('button', {
      type: 'button', class: 'ghost', 'data-i18n': 'web.card.viewSession',
      on: { click: () => openTask(approval.node, approval.session_id) },
    }, t('web.card.viewSession'));
    const dismiss = el('button', {
      type: 'button', class: 'ghost dismiss', 'data-i18n': 'web.card.dismiss',
      on: { click: () => dismissCard(card) },
    }, t('web.card.dismiss'));
    root.replaceChildren(result, where, el('div', { class: 'card-done-actions' }, view, dismiss));
    // Answered cards sit below everything still open, where they were answered.
    root.parentElement?.append(root);
    if (focused) root.focus({ preventScroll: true });
  }

  async function decide(body) {
    await send('decide', { ...body, message: body.message ?? null, session_id: card.approval.session_id });
  }

  async function cancel() {
    await send('cancel', { session_id: card.approval.session_id });
  }

  async function send(action, body) {
    if (card.done || card.busy) return;
    card.busy = true;
    for (const control of controls) control.disabled = true;
    setResult(result, 'info', t('web.card.sending'));
    const { node, approval_id: id } = card.approval;
    const { status, body: response } = await api('POST', `/api/v1/nodes/${enc(node)}/approvals/${enc(id)}/${action}`, body);
    // A stream verdict wins over a late response, even after its result row is gone.
    if (card.done) return;
    const outcome = decideResult(status, response);
    if (outcome.done) return finishApproval(card.approval, outcome.tone, outcome.text);
    if (state.cards.get(keyOf(card.approval)) !== card) return;
    setResult(result, outcome.tone, outcome.text);
    // A 202 went out and the stream will say how it ended; anything else can be retried.
    if (status !== 202) {
      card.busy = false;
      update(card.approval);
    }
  }
}

function dismissCard(card) {
  const key = keyOf(card.approval);
  const focused = card.root.contains(document.activeElement);
  const home = card.root.parentElement ?? $('approvals');
  card.root.remove();
  if (state.cards.get(key) === card) state.cards.delete(key);
  renderNodes();
  renderApprovals();
  const docked = home === $('task-requests');
  if (focused) (home.querySelector('.card:not(.done)') ?? $(docked ? 'task-text' : 'waiting-title')).focus({ preventScroll: true });
}

/** A sentence from the catalog with one value set as a readout, in `<code>`. */
function withCode(key, name, value) {
  const [before, after = ''] = t(key, { [name]: '\u0000' }).split('\u0000');
  return [before, el('code', {}, value), after];
}

/** One question's inputs. Returns a reader for `{labels, text}`. */
function questionField(approval, question, index, form, controls, root) {
  const name = `q-${approval.node}-${approval.approval_id}-${index}`;
  const header = question.header || t('web.card.question', { number: index + 1 });
  const fieldset = el('fieldset', {}, el('legend', { title: header }, ellipsise(header, 120)));
  if (question.question && question.question !== question.header) fieldset.append(agentBody(question.question, 'question-body'));
  const boxes = [];
  for (const [at, option] of question.options.entries()) {
    const id = `${name}-${at}`;
    const input = el('input', { id, type: question.multiSelect ? 'checkbox' : 'radio', name, value: option.label, 'aria-describedby': option.description ? `${id}-description` : undefined });
    boxes.push(input);
    controls.push(input);
    const description = option.description ? agentBody(option.description, 'desc') : null;
    if (description) description.id = `${id}-description`;
    fieldset.append(el('div', { class: 'option' }, input, el('label', { for: id }, option.label), description));
  }
  let text = null;
  if (question.freeText || !form) {
    // To a form's text field typing is the answer; to the agent's own question it is
    // the "none of these" the agent's own dialog would offer.
    text = el('input', {
      type: 'text',
      class: 'other',
      placeholder: question.freeText ? t('web.card.typeFreeText', { what: question.freeText }) : t('web.card.ownWords'),
      'aria-label': t('web.card.otherLabel'),
      maxLength: 2000,
    });
    if (!question.multiSelect && boxes.length > 0) {
      // A single choice is either a pick or typed words, not both.
      text.addEventListener('input', () => {
        if (text.value.trim() !== '') for (const box of boxes) box.checked = false;
      });
      for (const box of boxes) box.addEventListener('change', () => (text.value = ''));
    }
    controls.push(text);
    fieldset.append(text);
  }
  if (form && question.required === false) fieldset.append(el('p', { class: 'muted' }, t('web.card.optional')));
  root.append(fieldset);
  return () => ({ labels: boxes.filter((box) => box.checked).map((box) => box.value), text: text ? text.value : '' });
}

/**
 * Brings one card's countdown up to date. Returns true when the card has just
 * expired, which moves it down the list. An expired card can still be answered — the
 * agent may yet be waiting — but it no longer claims to be the thing to do.
 */
function tickCard(card, when = card.root.querySelector('.when')) {
  if (card.done || !when) return false;
  const left = countdown(card.approval.expires_at, Date.now(), state.skew);
  when.textContent = left ? left.text : '';
  const urgent = left?.urgent === true;
  const expired = left?.expired === true;
  const changed = expired !== card.expired;
  // Said aloud once each: a countdown only the eye can see runs out unheard. Not on
  // the first tick, whose news is that the card arrived at all.
  if (state.announcing && card.ticked && card.root.parentElement && !card.approval.stale) {
    const where = { what: card.headline, node: card.approval.node };
    if (urgent && !when.classList.contains('urgent')) announce(t('web.waiting.urgent', where));
    if (expired && !card.expired) announce(t('web.waiting.expired', where));
  }
  when.classList.toggle('urgent', urgent);
  card.ticked = true;
  card.expired = expired;
  card.root.classList.toggle('expired', expired);
  // The lamp is lit only where the Operator can act, and act first.
  card.primary?.classList.toggle('primary', !expired && !card.approval.stale);
  return changed;
}

function tick() {
  void markTaskRead();
  void pollNodeUpdates();
  // Each Node's list is asked again only once a minute; Shells opened elsewhere appear.
  if (!document.hidden) syncShells();
  if (!document.hidden && (!$('overview').hidden || state.phone?.on && !$('new').hidden)) void loadAgentStates(newProjects.state.node);
  // Only the ages move on their own; redrawing the rows on a timer would take a
  // button out from under a click.
  if (!document.hidden) {
    refreshAges();
    refreshRowWords();
  }
  let moved = false;
  const now = Date.now();
  for (const card of state.cards.values()) {
    if (card.done && now >= card.removeAt) dismissCard(card);
    else if (tickCard(card)) moved = true;
  }
  if (moved) {
    renderApprovals();
    // An expired card no longer counts as waiting on you.
    renderNodes();
  }
}

/* ── keyboard ───────────────────────────────────────────────────────────── */

/**
 * j and k move between the open cards; on a focused card, a allows once and d denies. Nothing
 * grants a whole Session from one key: that answer is only ever clicked.
 */
function onKey(event) {
  // A file over the page keeps its keys: the cards under it are out of reach.
  if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey || $('app').hidden || fileLayerOpen()) return;
  // On a task, its own requests above the box; elsewhere, Waiting on you, when it shows.
  const cards = $('task').hidden ? $('approvals') : $('task-requests');
  if (state.navigationOpen || (cards === $('approvals') && $('waiting').hidden)) return;
  const target = event.target instanceof Element ? event.target : null;
  if (target?.closest('input, textarea, select, [contenteditable]')) return;
  const open = [...cards.children].filter((node) => !node.classList.contains('done'));
  if (event.key === 'j' || event.key === 'k') {
    if (open.length === 0) return;
    const at = open.indexOf(target?.closest('.card'));
    const step = event.key === 'j' ? 1 : -1;
    const next = at === -1 ? (step === 1 ? 0 : open.length - 1) : Math.min(open.length - 1, Math.max(0, at + step));
    event.preventDefault();
    open[next].focus({ preventScroll: true });
    reveal(open[next]);
    return;
  }
  // Only on the card itself: with a button focused, a letter must not press another one.
  const root = target?.matches('.card') ? target : null;
  if (!root) return;
  const button = [...state.cards.values()].find((card) => card.root === root && !card.done)?.keys[event.key];
  if (!button) return;
  event.preventDefault();
  button.click();
}

/* ── Sessions ───────────────────────────────────────────────────────────── */

const FILTERS = ['unarchived', ...SESSION_FILTERS.state, ...SESSION_FILTERS.residency, ...SESSION_FILTERS.archive];

function debugIdValue(id) {
  const feedback = el('small', { class: 'hint', hidden: true });
  const button = copyButton(id, 'web.task.copyDebugId', (copied) => {
    feedback.textContent = copied ? '' : t('web.once.copyFailed');
    feedback.hidden = copied;
  });
  return el('div', {}, el('div', { class: 'session-debug-id' }, el('code', {}, id), button), feedback);
}

/** Labelled facts for the open conversation's summary. */
function sessionFacts(node, session) {
  const facts = [['node', 'web.sessions.node', node]];
  if (session) {
    facts.push(['debug-id', 'web.task.debugId', session.debug_id
      ? debugIdValue(session.debug_id)
      : t('web.task.debugIdUnavailable')]);
    facts.push(['session-id', 'web.task.sessionId', el('code', {}, session.session_id)]);
    if (session.agent) facts.push(['agent', 'web.newTask.agent', agentLabel(session.agent)]);
    if (session.work_mode) facts.push(['work-mode', 'web.newTask.mode', workModeLabel(session.agent, session.work_mode)]);
    if (session.agent || session.mode) facts.push(['permissions', 'web.newTask.permissions', modeLabel(session.agent, session.mode)]);
    const model = session.model || (session.configured_model ? t('web.newTask.configuredModel', { model: session.configured_model }) : null);
    if (model) facts.push(['model', 'web.newTask.model', model]);
    if (session.reasoning_effort) facts.push(['effort', 'web.newTask.reasoningEffort', reasoningLabel(session.reasoning_effort)]);
    if (session.origin) {
      // Where it started, then the Node's lasting reason a message cannot reach it (ADR-0025).
      const origin = originParts(session);
      facts.push(['origin', 'web.sessions.origin', el('span', {}, origin.text, origin.note ? el('span', { class: 'origin-note', title: origin.title }, origin.note) : null)]);
    }
    if (Number.isFinite(session.last_activity_at)) {
      const at = session.last_activity_at;
      facts.push(['active', 'web.sessions.lastActivity', el('time', {
        class: 'session-age', 'data-at': String(at), 'data-activity': domKey({ node, session_id: session.session_id }),
        datetime: new Date(at).toISOString(), title: timeOf(at),
      }, formatAgo(Date.now() + state.skew - at))]);
    }
    if (session.cwd) facts.push(['directory', 'web.sessions.workingDirectory', el('code', {}, session.cwd)]);
    // A live switch carried its agent over: older Desk code runs it until its process ends.
    if (session.desk_build?.commit) facts.push(['desk-build', 'web.task.deskBuild', t('web.task.deskBuildOld', { commit: session.desk_build.commit.slice(0, 12) })]);
  }
  return facts.map(([name, label, value]) => el('div', { class: `session-fact fact-${name}` },
    el('dt', {}, t(label)), el('dd', {}, value),
  ));
}

const PULL_REQUEST_REPOSITORY = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9._-]{1,100}$/;
const PULL_REQUEST_STATES = {
  open: ['web.task.pullRequest.open', 'working'],
  draft: ['web.task.pullRequest.draft', ''],
  merged: ['web.task.pullRequest.merged', 'waiting'],
  closed: ['web.task.pullRequest.closed', 'error'],
  unavailable: ['web.task.pullRequest.unavailable', ''],
};
const PULL_REQUEST_ERRORS = {
  gh_missing: 'web.task.pullRequestError.ghMissing',
  gh_auth: 'web.task.pullRequestError.ghAuth',
  gh_failed: 'web.task.pullRequestError.failed',
};

/** The GitHub row: each pull request the task names, linked, with its state. None when it names none. */
function pullRequestFacts(node, pullRequests) {
  // The link is rebuilt from its parts, never taken from what the agent wrote.
  const list = (pullRequests?.list ?? []).filter((pr) => typeof pr?.repository === 'string' && PULL_REQUEST_REPOSITORY.test(pr.repository)
    && Number.isSafeInteger(pr.number) && pr.number > 0);
  if (list.length === 0) return [];
  const rows = list.map((pr) => {
    const [label, tone] = Object.hasOwn(PULL_REQUEST_STATES, pr.state) ? PULL_REQUEST_STATES[pr.state] : [null, ''];
    return el('li', { class: 'pull-request' },
      el('a', { href: `https://github.com/${pr.repository}/pull/${pr.number}`, target: '_blank', rel: 'noopener noreferrer' },
        el('span', { class: 'pull-request-ref' }, el('span', { class: 'pull-request-owner' }, pr.repository.slice(0, pr.repository.indexOf('/') + 1)), `${pr.repository.slice(pr.repository.indexOf('/') + 1)}#${pr.number}`),
        typeof pr.title === 'string' && pr.title ? el('span', { class: 'pull-request-title' }, pr.title) : null),
      label ? el('span', { class: ['session-state', 'session-badge', 'pull-request-state', tone ? `badge-${tone}` : ''].filter(Boolean).join(' ') }, t(label)) : null);
  });
  const error = Object.hasOwn(PULL_REQUEST_ERRORS, pullRequests.error) ? PULL_REQUEST_ERRORS[pullRequests.error] : null;
  return [el('div', { class: 'session-fact fact-github' }, el('dt', {}, t('web.task.github')),
    el('dd', {}, el('ul', { class: 'pull-requests' }, rows), error ? el('p', { class: 'result error' }, t(error, { node })) : null))];
}

/**
 * The background work a task's agent reports, as its last list had it (ADR-0031): what
 * runs, and what it has scheduled. A Node that sends no list says what it needs.
 */
function backgroundFacts(node, background, opened = new Set()) {
  if (!background) return [];
  if (background.unsupported) {
    return [el('div', { class: 'session-fact fact-background' }, el('dt', {}, t('web.task.background.tasks')),
      el('dd', {}, t(missingFeatureKey(state.nodes, node, 'web.task.background.unsupported'))))];
  }
  const kinds = {
    shell: 'web.task.background.kinds.shell',
    subagent: 'web.task.background.kinds.subagent',
    monitor: 'web.task.background.kinds.monitor',
    workflow: 'web.task.background.kinds.workflow',
    mcp: 'web.task.background.kinds.mcp',
    cloud: 'web.task.background.kinds.cloud',
    teammate: 'web.task.background.kinds.teammate',
  };
  // One line of the agent's words; the row opens to show all of them.
  const cell = (name, text, mono = false) => el('td', { class: ['background-cell', name, mono ? 'mono' : ''].filter(Boolean).join(' ') },
    el('span', { class: 'cell-text', title: text }, text));
  // A row stays open across the redraws that every event brings.
  const toggle = (row, key) => {
    const open = !opened.has(key);
    if (open) opened.add(key); else opened.delete(key);
    row.classList.toggle('expanded', open);
    row.setAttribute('aria-expanded', String(open));
  };
  const table = (labelKey, columns, rows, omitted) => {
    const body = el('tbody', {}, ...rows.map(({ key, cells }) => el('tr', {
      class: opened.has(key) ? 'expanded' : null, tabindex: '0', 'aria-expanded': String(opened.has(key)),
      on: {
        click: (event) => toggle(event.currentTarget, key),
        keydown: (event) => { if (activates(event)) { event.preventDefault(); toggle(event.currentTarget, key); } },
      },
    }, ...cells)));
    if (omitted > 0) body.append(el('tr', { class: 'background-more' }, el('td', { colspan: String(columns.length) }, t('web.task.background.more', { count: omitted }))));
    return el('div', { class: 'table-wrap' }, el('table', { class: 'sessions background-list', 'aria-label': t(labelKey) },
      el('thead', {}, el('tr', {}, ...columns.map((key) => el('th', { scope: 'col' }, t(key))))), body));
  };
  const facts = [];
  // The first table says when the agent's registry was read.
  const heading = (key) => el('dt', {}, t(key), facts.length === 0
    ? el('time', { class: 'background-at', datetime: new Date(background.at).toISOString() }, t('web.task.background.updated', { time: timeOf(background.at) }))
    : null);
  if (background.tasks.length > 0) {
    const rows = background.tasks.map((task) => ({ key: `task:${task.id}`, cells: [
      cell('what', task.description || task.detail || task.id),
      cell('kind', task.kind ? t(kinds[task.kind]) : task.label || t('web.task.background.kinds.other')),
      cell('detail', task.detail, true),
      el('td', { class: 'background-cell started' }, task.started_at ? el('time', {
        class: 'session-age', 'data-at': String(task.started_at), datetime: new Date(task.started_at).toISOString(), title: timeOf(task.started_at),
      }, formatAgo(Date.now() + state.skew - task.started_at)) : null),
    ] }));
    facts.push(el('div', { class: 'session-fact fact-background' }, heading('web.task.background.tasks'), el('dd', {},
      table('web.task.background.tasks', ['web.task.background.what', 'web.task.background.kind', 'web.task.background.detail', 'web.task.background.started'], rows, background.omitted.tasks))));
  }
  if (background.scheduled.length > 0) {
    const rows = background.scheduled.map((entry) => ({ key: `scheduled:${entry.id}`, cells: [
      cell('what', entry.prompt || entry.id),
      cell('schedule', entry.schedule, true),
      cell('repeats', t(entry.recurring ? 'web.task.background.recurring' : 'web.task.background.once')),
    ] }));
    facts.push(el('div', { class: 'session-fact fact-scheduled' }, heading('web.task.background.scheduled'), el('dd', {},
      table('web.task.background.scheduled', ['web.task.background.what', 'web.task.background.schedule', 'web.task.background.repeats'], rows, background.omitted.scheduled))));
  }
  return facts;
}

/** Opens a task's Properties at its background work, from the state that counts it. */
function showBackgroundFacts() {
  if (!$('task-state').classList.contains('session-state-link')) return;
  // Folded away beside the work, Properties come back first; with side chats open they sit atop the conversation.
  if (panelState.folded && panelWide.matches && !$('app').classList.contains('side-open')) foldPanel(false);
  $('task-facts').open = true;
  reveal($('task-meta').querySelector('.fact-background, .fact-scheduled'));
}

function renderSessionState(element, session) {
  const status = session ? statusLabel(session, nodeOnline(session.node)) : null;
  element.textContent = status?.text ?? '';
  element.className = ['session-state', 'session-badge', status ? `badge-${status.tone}` : '',
    session && isCold(session) ? 'badge-cold' : ''].filter(Boolean).join(' ');
  element.title = status?.title ?? '';
  return element;
}

function renderSessionsFilter() {
  setChoices($('sessions-filter'), [
    el('option', { value: 'unarchived' }, t('web.archive.show.unarchived')),
    el(
      'optgroup',
      { label: t('web.sessions.state') },
      SESSION_FILTERS.state.map((name) => el('option', { value: name }, t(`common.state.${name}`))),
    ),
    el(
      'optgroup',
      { label: t('web.sessions.residency') },
      SESSION_FILTERS.residency.map((name) => el('option', { value: name }, t(`common.residency.${name}`))),
    ),
    ...SESSION_FILTERS.archive.map((name) => el('option', { value: name }, t(`web.archive.show.${name}`))),
  ], showing());
}

/**
 * A list is a table, but on a phone (`onPhone`): too wide for its place, it scrolls sideways with
 * its name and actions pinned. While the whole table fits, a row's actions are its
 * buttons; past that, they fold into one ⋯. Measured with the buttons showing, so
 * folding them never decides the next measurement. One that is too wide even so has a
 * hairline where its columns pass under the pinned ones.
 */
function watchTableFit(table) {
  const wrap = table.parentElement;
  let frame = null;
  let observedWidth = null;
  const schedule = () => {
    if (frame !== null) return;
    frame = requestAnimationFrame(() => {
      frame = null;
      const available = wrap.clientWidth;
      if (table.hidden || !available || table.classList.contains('phone-rows')) return;
      // The class changes happen before paint and preserve the controls' focus.
      table.classList.remove('compact-actions');
      const folds = table.scrollWidth > available + 1;
      table.classList.toggle('compact-actions', folds);
      table.classList.toggle('scrolls', folds && table.scrollWidth > available + 1);
    });
  };
  new ResizeObserver(([entry]) => {
    const width = entry.contentRect.width;
    // Opening a row changes height too; only a width change needs another measurement.
    if (width === observedWidth) return;
    observedWidth = width;
    schedule();
  }).observe(wrap);
  return schedule;
}

/** Whether a table's rows are drawn as a phone has them (phone.js), each with its actions behind ⋮ whatever the width. */
function onPhone(table) {
  const phone = state.phone?.on === true;
  table.classList.toggle('phone-rows', phone);
  if (phone) {
    table.classList.add('compact-actions');
    table.classList.remove('scrolls');
  }
  return phone;
}

const scheduleSessionLayout = watchTableFit($('sessions'));
const scheduleNodeLayout = watchTableFit($('manage-nodes'));
const scheduleUserLayout = watchTableFit($('users'));
const scheduleProjectLayout = watchTableFit($('projects-table'));

/** The columns a row spanning the whole table needs, without those the table hides (app.css). */
function columnCount(table) {
  const hidden = (th) => (table.classList.contains('one-node') && th.classList.contains('node'))
    || (table.classList.contains('one-project') && th.classList.contains('project'))
    || (table.classList.contains('no-profile') && th.classList.contains('knowledge'));
  return [...table.querySelectorAll('thead th')].filter((th) => !hidden(th)).length;
}

/** A link that opens its view in place; a modified click is left to the browser, for another tab. */
function inPlace(open) {
  return (event) => {
    if (event.button > 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    open();
  };
}

/** A Session's Title, and the way into its conversation. */
function taskLink(session, label, title, open = () => openTask(session.node, session.session_id)) {
  return el('a', {
    class: 'label', href: taskHash(session.node, session.session_id), title, 'data-role': 'open',
    on: { click: inPlace(open) },
  }, label);
}

/**
 * The ⋯ that stands for a row's actions where its table cannot show them all. `key` is
 * the row's `data-key` and `render` draws the table again; one row's are open at a time.
 */
function moreButton(table, key, render) {
  const open = actionsOpen(table, key);
  return el('button', {
    type: 'button', class: 'ghost icon-button row-more', 'data-role': 'more', 'aria-expanded': String(open),
    'aria-label': t('web.sessions.actions'), title: t('web.sessions.actions'),
    on: {
      click: () => {
        state.openActions = open ? null : { table: table.id, key };
        render();
        // Some browsers do not focus a clicked button; the redraw would leave focus nowhere.
        rowControl(table, key, '[data-role=more]')?.focus({ preventScroll: true });
        reveal(table.querySelector('.actions-row'));
      },
    },
  }, icon('ellipsis'));
}

/** The actions a ⋯ opened, in a row under its own. Escape closes it and returns to the ⋯. */
function actionsRow(table, key, columns, buttons, render) {
  return el(
    'tr',
    {
      class: 'actions-row', 'data-key': key, 'data-part': 'actions',
      on: {
        keydown: (event) => {
          if (event.key !== 'Escape') return;
          event.preventDefault();
          state.openActions = null;
          render();
          rowControl(table, key, '[data-role=more]')?.focus({ preventScroll: true });
        },
      },
    },
    el('td', { colSpan: columns }, el('div', { class: 'row-detail actions' }, buttons)),
  );
}

function actionsOpen(table, key) {
  return state.openActions?.table === table.id && state.openActions.key === key;
}

/**
 * The control to focus in a row after a redraw. Where the table folds a row's actions
 * into ⋯, the buttons left in the row are hidden: the open ⋯ row's count, else the ⋯.
 */
function rowControl(table, key, selector) {
  const rows = [...table.querySelectorAll('tbody > tr')].filter((row) => row.dataset.key === key);
  const folded = table.classList.contains('compact-actions');
  const usable = (control) => !control.disabled
    && !(folded && control.dataset.role !== 'more' && control.closest('td.row-actions')?.querySelector('.row-more'));
  const pick = (query) => rows.flatMap((row) => [...row.querySelectorAll(query)]).find(usable);
  return pick(selector) ?? pick('[data-role=more]') ?? pick('button, a[href]') ?? null;
}

/* ── Searching the Interns (ADR-0061) ───────────────────────────────────── */

/** Which Interns are shown: a search has a choice of its own, which leaves the list's as it is. */
function showing() {
  return state.search?.on ? state.search.filter : state.states;
}

/** The Leader, Project or Repository whose Interns are listed. */
const listScope = () => ({ node: state.selected, project: state.project, repository: state.repository });

/** What one Show choice is called. */
const showLabel = (name) => t(name === 'unarchived' || SESSION_FILTERS.archive.includes(name) ? `web.archive.show.${name}`
  : SESSION_FILTERS.residency.includes(name) ? `common.residency.${name}` : `common.state.${name}`);

/** The one Leader, Project or Repository a search stays within; null when it is among them all. */
function searchPlace() {
  const { node, project, repository } = state.search.scope ?? {};
  if (project != null) {
    const known = projectsOnNode(state.overview, node).find((entry) => entry.name === project);
    return known ? projectDisplayName(known.name, known.cwd) : project;
  }
  return repository != null ? repositoryLabel(repository) : node ?? null;
}

/** What the page says around what was found; the same on a phone, among its rows. */
const linesOfSearch = (found) => searchLines(state.search, found, { place: searchPlace(), show: showLabel });

/** Something else is looked for, or was found. */
function searchChanged(anew) {
  const own = !$('search').hidden;
  if ((own || !$('overview').hidden) && searchedElse()) history.replaceState(overviewState(), '');
  // What another search found is read from its top; on a wide screen the field stands over it, and stays where it is.
  if (anew && own) mainPlace.turn(placeOf('search'), { top: true });
  renderSessions();
  const found = anew ? state.search.found() : null;
  if (found && !found.looking) announce(t('web.search.found', { count: found.total.named + found.total.said }));
}

/** On a wide screen: the list is itself again. */
function stopSearch() {
  state.search.end();
  $('search-text').value = '';
  history.replaceState(overviewState(), '');
  renderSessions();
}

/** Looks for `text`, as it stands in the field now or as it was typed once. */
function searchFor(text) {
  $('search-text').value = text;
  state.search.start({ text, filter: showing(), scope: state.search.scope ?? listScope() });
}

/** Opens an Intern that was found: at the words looked for, when its conversation says them. */
function openFound({ session, said }) {
  state.search.remember();
  openTask(session.node, session.session_id, said ? state.search.text.trim() : '');
}

/** A phone's page of its own opens: with the field to write in, or as it was left. */
function openSearchPage() {
  if (!state.search.on) state.search.start({ filter: state.states, scope: listScope() });
  // Left as it was, it is still where it was being read.
  if (!state.search.text) mainPlace.turn(placeOf('search'), { top: true });
  renderSessions();
  (state.search.text ? $('search-title') : $('search-text')).focus({ preventScroll: true });
}

/** The field, and on a wide screen what stands around the table: a phone has that among its rows. */
function renderSearch(found) {
  const { search } = state;
  const field = $('search-text');
  // While the Boss writes in it, it is theirs.
  if (document.activeElement !== field) field.value = search.text;
  $('search-clear').hidden = field.value === '';
  $('sessions-filter').value = showing();
  if (state.phone?.on) return;
  const lines = search.on ? linesOfSearch(found) : null;
  const only = $('search-only');
  only.hidden = !lines?.only;
  if (lines?.only) only.firstElementChild.replaceChildren(lines.only[0], el('b', {}, searchPlace()), lines.only[1]);
  $('search-none').hidden = !lines?.none;
  $('search-none-text').textContent = lines?.none ?? '';
  $('search-in-all').hidden = !lines?.all;
  $('search-in-all').textContent = lines?.all ?? '';
  $('search-tail').hidden = !lines?.tail.length;
  $('search-tail').textContent = lines?.tail.join(' ') ?? '';
  $('search-looking').hidden = !lines?.looking;
  renderRecentSearches();
}

/** What was searched for last, under an empty field while the Boss is in it. */
function renderRecentSearches() {
  const list = $('search-recent');
  const offered = !state.phone.on && $('search-text').value === '' && $('search-field').contains(document.activeElement) ? state.search.recent() : [];
  list.hidden = offered.length === 0;
  if (list.dataset.offered === JSON.stringify(offered)) return;
  list.dataset.offered = JSON.stringify(offered);
  list.replaceChildren(...offered.map((text) => el('li', {}, el('button', { type: 'button', class: 'ghost', on: { click: () => searchFor(text) } }, icon('search'), el('span', {}, text)))));
}

/** More Interns are listed as the end of those listed comes near. */
const foundEnd = new IntersectionObserver(([entry]) => { if (entry.isIntersecting) state.search.more(); }, { root: $('main-content'), rootMargin: '600px' });

function watchFoundEnd(last, rest) {
  foundEnd.disconnect();
  if (last && rest) foundEnd.observe(last);
}

/** A group of what was found, in the table. */
function foundHead(table, name, count) {
  return el('tr', { class: 'group-row', 'data-key': `found:${name}` },
    el('th', { colSpan: columnCount(table), scope: 'colgroup' }, t(`web.search.${name}`), el('span', { class: 'group-count' }, String(count))));
}

/** How much of a sentence the table has room for before the words looked for, as `sentenceAt` counts it. */
const TABLE_LEAD = 12;

/** The line under a title in the table: the sentence that says what was looked for, and in how many places it is said. */
function foundLine({ said, places }, finder) {
  const [first] = finder.find([said.text]).places;
  const line = first ? sentenceAt(said.text, first.from, TABLE_LEAD) : said.text;
  return el('span', { class: 'found-line' },
    el('span', { class: 'last quiet', title: said.text }, said.kind === 'prompt' ? t('web.search.you') : null, marked(line, finder)),
    places > 1 ? el('span', { class: 'second' }, t('web.search.places', { count: places })) : null);
}

function renderSessions() {
  if (!$('search').hidden) {
    renderSearch();
    return state.phone.found();
  }
  const table = $('sessions');
  const body = table.tBodies[0];
  // Redrawn whole, so whatever had focus is found again by its Session and role.
  const focused = body.contains(document.activeElement)
    ? { key: document.activeElement.closest('[data-key]')?.dataset.key, role: document.activeElement.dataset.role }
    : null;
  clear(body);
  const requests = requestsByIntern(waitingItems().filter((item) => item.kind !== 'unread'), { now: Date.now(), skew: state.skew, known: knownSession });
  // On a wide screen what was found takes the list's place, once there is some of it. A phone has a page for it.
  const found = state.phone?.on ? null : state.search?.found() ?? null;
  const hits = new Map(found?.rows.map((hit) => [keyOf(hit.session), hit]));
  // The Hub's own rows are current; the Nodes' answers add what has ended or been archived, and HQ remembers the pinned ones.
  const rows = found ? found.rows.map((hit) => hit.session) : inListOrder(sessionRows(state.sessions, state.history, [...(state.pins?.values() ?? [])])
    .filter((session) => !isSideChat(session))
    .filter(visibleSession)
    .filter((session) => showsSession(session, state.states, state.repository)), state.states, { requests, pins: state.pins ?? undefined });
  renderSearch(found);
  sayEmpty('sessions-empty', 'web.sessions.empty', internsKnown());
  $('sessions-empty').hidden = !!found || rows.length > 0 || state.states !== 'unarchived';
  $('sessions-none').hidden = !!found || rows.length > 0 || state.states === 'unarchived';
  // A phone has the same Interns as rows of its own (phone.js).
  const listed = state.phone?.list(rows) === true;
  table.hidden = rows.length === 0 || listed;
  // A column that says the same on every row earns no room: the scope names it, or there is only one.
  const scope = found ? state.search.scope : listScope();
  table.classList.toggle('one-node', scope.node !== null
    || (new Set(state.sessions.map((session) => session.node)).size <= 1 && state.nodes.length <= 1));
  table.classList.toggle('one-project', scope.project !== null);
  if (!rows.some((session) => keyOf(session) === state.confirmKill)) state.confirmKill = null;
  for (const key of state.steering.keys()) if (!state.sessions.some((session) => keyOf(session) === key)) state.steering.delete(key);
  const now = Date.now() + state.skew;
  const words = newestWords(state.feed);
  let group = null;
  for (const session of listed ? [] : rows) {
    const key = keyOf(session);
    const request = requests.get(key)?.[0] ?? null;
    const online = nodeOnline(session.node);
    const actions = sessionActions(session, online);
    const confirming = state.confirmKill === key;
    const steering = state.steering.get(key);
    const status = steering ?? archiveHeld(session) ?? pinFailed(session, 'list');
    const archived = isArchived(session);
    const live = session.state !== 'exited' && !archived;
    // Each place that shows the actions gets its own buttons: the row, and the ⋯ row under it.
    const buttons = () => {
      const list = [];
      if (archived || canArchive(session)) list.push(archiveButton(session));
      // A Session at rest has nothing to stop; one that runs says why it cannot be stopped.
      if (live && sessionRuntimeState(session) !== 'settled') {
        list.push(el('button', {
          type: 'button', 'data-role': 'stop', disabled: !actions.stop || steering?.busy,
          title: actions.stop ? undefined : !online ? t('web.task.offline', { node: session.node }) : t('notice.stopUnavailable'),
          on: { click: () => steer(session, 'interrupt') },
        }, t('web.sessions.stop')));
      }
      if (live) {
        list.push(el('button', {
          type: 'button', class: 'danger', 'data-role': 'kill', disabled: !actions.kill || confirming || steering?.busy,
          title: !actions.kill ? online ? t('notice.killUnavailable') : t('web.task.offline', { node: session.node }) : undefined,
          on: { click: () => askKill(session) },
        }, t('web.sessions.kill')));
      }
      return list;
    };
    const inline = buttons();
    // Under the name, one line and no more: what became of a Stop, a Kill or an Archive while there is that to say.
    const last = status ?? (archived && session.archive_reason === 'empty' ? { tone: 'quiet', text: t('web.archive.empty') }
      : internLine(session, now, { request, said: words.get(key)?.body }));
    const speaks = !status && !request && live && sessionRuntimeState(session) !== 'settled';
    const origin = originParts(session);
    const unfolded = inline.length > 1 && actionsOpen(table, domKey(session)) && !confirming;
    const hit = hits.get(key);
    const own = hit && (hit.named ? 'named' : 'said');
    if (own && own !== group) body.append(foundHead(table, group = own, found.total[own]));
    const title = sessionTitle(session);
    const line = hit?.said && !status ? foundLine(hit, found.finder)
      // One at work keeps its line though it has said nothing yet: its words come into it (refreshRowWords).
      : last || speaks ? el('span', { class: `last ${last?.tone ?? 'quiet'}`, title: last?.title, 'data-speaks': speaks && !hit ? '' : null }, hit && last ? marked(last.text, found.finder) : last?.text ?? '') : null;
    body.append(
      el(
        'tr',
        { class: [confirming ? 'confirming' : '', unfolded ? 'unfolded' : ''].filter(Boolean).join(' '), 'data-key': domKey(session) },
        el(
          'td',
          { class: 'session' },
          el('div', { class: 'session-name' },
            taskLink(session, hit ? marked(title, found.finder) : title, `${sessionLabel(session)}\n${session.cwd ?? ''}\n${session.session_id}`, hit ? () => openFound(hit) : undefined), pinButton(session, 'list')),
          line,
        ),
        statusCell(session, !!request && canAnswer(request, Date.now(), state.skew), now),
        // The full path stays on hover; the open conversation lists it in full.
        el('td', { class: 'project', title: session.cwd },
          el('span', { class: 'line' }, projectDisplayName(session.project, session.cwd)),
          el('span', { class: 'second node' }, session.node)),
        el(
          'td',
          { class: 'origin' },
          el('span', { class: 'line' }, origin.text,
            origin.note ? el('span', { class: 'origin-note', title: origin.title }, origin.note) : null),
          runsOn(session) ? el('span', { class: 'second runs-on', title: runsOn(session) }, runsOn(session)) : null,
        ),
        el('td', { class: 'row-actions' }, inline, inline.length > 1 ? moreButton(table, domKey(session), renderSessions) : null),
      ),
    );
    if (confirming) body.append(confirmRow(session));
    else if (unfolded) body.append(actionsRow(table, domKey(session), columnCount(table), buttons(), renderSessions));
  }
  watchFoundEnd(body.lastElementChild, found?.rest === true);
  if (focused?.key) rowControl(table, focused.key, `[data-role="${focused.role}"]`)?.focus({ preventScroll: true });
  scheduleSessionLayout();
}

/** The State cell: the one state that most wants the Boss's eye, the rest of it on hover, and when it last did anything. */
function statusCell(session, asked, now) {
  const { text, tone, title } = pressingState(session, nodeOnline(session.node), asked);
  const at = session.last_activity_at;
  return el('td', { class: 'state' },
    el('span', { class: `session-state session-badge badge-${tone}${isCold(session) ? ' badge-cold' : ''}`, title: title === text ? null : title }, el('span', {}, text)),
    Number.isFinite(at) ? el('time', {
      class: 'second session-age', 'data-at': String(at), 'data-activity': domKey(session),
      datetime: new Date(at).toISOString(), title: timeOf(at),
    }, formatAgo(now - at)) : null);
}

/** The newest words of the Interns at work, in the rows already drawn: Activity hears them before the list is read again. */
function refreshRowWords() {
  const lines = $('sessions').querySelectorAll('[data-speaks]');
  if ($('sessions').hidden || lines.length === 0) return;
  const words = newestWords(state.feed);
  for (const line of lines) {
    const said = words.get(line.closest('[data-key]').dataset.key.replace('/', '\u0000'))?.body;
    const text = said && plainWords(said);
    if (!text || line.textContent === text) continue;
    line.textContent = text;
    line.title = said;
  }
}

/** Each age, as of now; a Session's last activity as the stream has moved it since the row was drawn. */
function refreshAges() {
  const now = Date.now() + state.skew;
  const latest = new Map(state.sessions.map((session) => [domKey(session), session.last_activity_at]));
  for (const age of document.querySelectorAll('[data-activity]')) {
    const at = latest.get(age.dataset.activity);
    if (!Number.isFinite(at) || age.dataset.at === String(at)) continue;
    age.dataset.at = String(at);
    if (age.hasAttribute('datetime')) {
      age.setAttribute('datetime', new Date(at).toISOString());
      age.title = timeOf(at);
    }
  }
  let widened = false;
  let projectsWidened = false;
  for (const cell of document.querySelectorAll('.session-age[data-at], .todo-age[data-at]')) {
    const text = formatAgo(now - Number(cell.dataset.at));
    if (cell.textContent === text) continue;
    cell.textContent = text;
    widened ||= $('sessions').contains(cell);
    projectsWidened ||= $('projects-table').contains(cell);
  }
  if (widened) scheduleSessionLayout();
  if (projectsWidened) scheduleProjectLayout();
  state.phone?.tick();
}

/** Kill asks once more, in the row itself: what ends, and a way back. */
function confirmRow(session) {
  const keep = el('button', { type: 'button', class: 'keep', 'data-role': 'keep', on: { click: () => settleKill(null) } }, t('web.sessions.keep'));
  const kill = el('button', { type: 'button', class: 'danger', 'data-role': 'confirm', on: { click: () => settleKill(session) } }, t('web.sessions.kill'));
  return el(
    'tr',
    { class: 'confirm-row', 'data-key': domKey(session), 'data-part': 'question' },
    el('td', { colSpan: columnCount($('sessions')) }, el('div', { class: 'row-detail' },
      el('p', {}, killQuestion(session)), el('div', { class: 'actions' }, kill, keep))),
  );
}

/** What a Kill of this Session ends. */
function killQuestion(session) {
  // Cold, nothing is running: what a Kill takes away is the chance to resume.
  const question = session.origin === 'terminal' && (session.agent === 'codex' || session.controls?.interrupt)
    ? 'web.sessions.confirmKillCodex'
    : isCold(session) ? 'web.sessions.confirmKillCold' : 'web.sessions.confirmKill';
  return t(question, { session: sessionLabel(session), node: session.node });
}

function askKill(session) {
  const key = keyOf(session);
  state.confirmKill = key;
  renderSessions();
  showQuestion($('sessions'));
  // Left alone, the question withdraws itself rather than waiting armed.
  setTimeout(() => {
    if (state.confirmKill === key) settleKill(null);
  }, 15_000);
}

function settleKill(session) {
  const asked = state.sessions.find((item) => keyOf(item) === state.confirmKill);
  const answered = inQuestion($('sessions'));
  state.confirmKill = null;
  renderSessions();
  if (session) void steer(session, 'kill');
  // Kept: focus goes back to the Kill it came from.
  else if (asked && answered) rowControl($('sessions'), domKey(asked), '[data-role="kill"]')?.focus({ preventScroll: true });
}

/** Says in the row what became of a Stop or Kill, and keeps a line of it in Activity. */
async function steer(session, action) {
  const key = keyOf(session);
  const what = sessionLabel(session);
  state.steering.set(key, { tone: 'info', busy: true, text: t(action === 'kill' ? 'web.sessions.killing' : 'web.sessions.stopping') });
  renderSessions();
  const { status, body } = await api('POST', `/api/v1/nodes/${enc(session.node)}/sessions/${enc(session.session_id)}/${action}`, {});
  const sent = action === 'kill' ? 'web.sessions.killSent' : 'web.sessions.stopSent';
  const text = status === 202 ? t(sent, { session: what }) : errorText(status, body);
  const outcome = { tone: status === 202 ? 'ok' : 'error', busy: false, text };
  state.steering.set(key, outcome);
  renderSessions();
  announce(text);
  // Long enough to be read; an error, which wants doing something about, longer.
  setTimeout(() => {
    if (state.steering.get(key) === outcome) {
      state.steering.delete(key);
      renderSessions();
    }
  }, status === 202 ? 8_000 : 20_000);
  addToFeed({
    t: 'event',
    node: session.node,
    received_at: Date.now(),
    event: {
      type: 'notice',
      session_id: session.session_id,
      level: status === 202 ? 'info' : 'error',
      text,
      key: status === 202 ? sent : null,
      params: { session: what },
      request_id: null,
    },
  });
}

/* ── New task ───────────────────────────────────────────────────────────── */

const newProjects = createProjectReader(
  (node) => api('GET', `/api/v1/nodes/${enc(node)}/projects`),
  renderNewProjects,
);
const addProjectInfo = createProjectReader(
  (node) => api('GET', `/api/v1/nodes/${enc(node)}/projects`),
  renderProjectDirectories,
);
const directories = createDirectoryBrowser(
  (node, path) => api('GET', `/api/v1/nodes/${enc(node)}/directories${path === null ? '' : `?path=${enc(path)}`}`),
  renderProjectDirectories,
);
const agentOptions = createAgentOptionsReader(
  (node, agent, cwd) => api('GET', `/api/v1/nodes/${enc(node)}/agent-options?agent=${enc(agent)}&cwd=${enc(cwd)}`),
  renderNewOptions,
);
const underBar = () => $('app-topbar').getBoundingClientRect().bottom;
state.newSkills = createSkillPicker($('new-prompt'), { api, t, changed: () => newPromptChanged(), ceiling: underBar });
state.taskSkills = createSkillPicker($('task-text'), {
  api, t, changed: () => { composerChanged(); renderSendButton(); }, ceiling: underBar,
  // Where this task's Node starts side chats, `/btw` and `/side` are Boss Agent's (ADR-0027).
  commands: () => state.sideChats?.available() ? ['btw', 'side'].map((name) => ({
    id: `boss:${name}`, name, invocation: `/${name}`, description: t('web.side.command'), argument_hint: t('web.side.argument'), own: true,
  })) : [],
});
/** Each file goes to the task's Leader as it is chosen; the message then names it (ADR-0035). */
async function uploadAttachment(file, node) {
  try {
    const response = await underway(() => hq.send(`/api/v1/nodes/${enc(node)}/attachments?name=${enc(file.name || 'file')}`, {
      method: 'POST', cache: 'no-store', body: file,
      headers: { Authorization: `Bearer ${state.token}`, 'Content-Type': 'application/octet-stream' },
    }));
    let body = null;
    try { body = await response.json(); } catch { body = null; }
    if (response.status === 401 && state.me) void signOut('web.login.signedOut');
    if (!response.ok || !body?.attachment) return { ok: false, error: errorText(response.status, body) };
    if (body.attachment.image) state.thumbnails.seed(node, body.attachment.path, file);
    return { ok: true, attachment: body.attachment };
  } catch {
    return { ok: false, error: t('web.login.unreachable') };
  }
}
state.attachments = createAttachmentTray({ list: $('task-attachments'), t, icon, upload: uploadAttachment, changed: () => renderSendButton() });
/** A new conversation's files, on the Leader chosen in its form; they go again to another one chosen (ADR-0035). */
state.newAttachments = createAttachmentTray({ list: $('new-attachments'), t, icon, upload: uploadAttachment, changed: () => updateNewTaskStart() });
state.thumbnails = createThumbnails({
  load: async (node, path) => {
    const response = await hq.send(`/api/v1/nodes/${enc(node)}/files/content?path=${enc(path)}`, { cache: 'no-store', headers: { Authorization: `Bearer ${state.token}` } });
    return response.ok ? response.blob() : null;
  },
});
/** Files go with a message where the task's Leader keeps them and the task takes them from here. */
function attachmentsAvailable() {
  const task = state.task;
  const session = taskSession();
  return !!task?.attachmentsSupported && !!session && session.origin !== 'terminal' && !session.plan_confirmation && taskSendable(session, nodeOnline(task.node));
}
function addAttachments(files) {
  if (!files.length || !state.task || !attachmentsAvailable()) return;
  const refused = state.attachments.add(files, state.task.node, state.task.attachmentLimit);
  setResult($('task-result'), refused ? 'error' : '', refused ?? '');
}
/** The new conversation's form takes files once its Leader is known to start a conversation with them. */
function newAttachmentsAvailable() {
  const info = newProjects.state;
  return !!info.node && !info.loading && info.session_attachments && nodeOnline(info.node) && !state.creating;
}
function addNewAttachments(files) {
  if (!files.length || !newAttachmentsAvailable()) return;
  const refused = state.newAttachments.add(files, newProjects.state.node, newProjects.state.attachment_limit);
  setResult($('new-result'), refused ? 'error' : '', refused ?? '');
}
/** The paperclip where the form's Leader takes files, and the files already chosen sent on to it. */
function renderNewAttachments() {
  const available = newAttachmentsAvailable();
  $('new-attach').hidden = !available;
  $('new-attach').title = t('attachments.attach');
  if (available) state.newAttachments?.retarget(newProjects.state.node);
}

/** Where the form's choices are kept: `model` for the Project and agent, `others` for the Leader and agent. */
let newOptionsKeys = null;
/** What the Boss chose, now or last time. An effort the model does not offer stays here, though the form shows the default. */
let newOptionsDraft = { model: '', reasoning_effort: '', work_mode: '', mode: '' };
/** The `newOptionsKeys.model` the Boss chose a model for in this conversation, which no configured one replaces. */
let newModelChosen = null;
/** "Other model ID…" is chosen, so the model is typed into its own field. */
let newModelOther = false;
let newAgentFolder = null;
let projectNodeRequest = 0;
let renderedProjectListing = null;
let directoryCreateRequest = 0;

/** The Leaders as a select offers them: one that is offline is there, not chosen. */
function leaderOptions() {
  return [
    el('option', { value: '', hidden: true }, t('web.newTask.chooseNode')),
    ...state.nodes.map((node) => el('option', { value: node.name, disabled: !node.online }, node.online ? node.name : t('web.newTask.offlineNode', { node: node.name }))),
  ];
}

function renderNewTaskNodes() {
  const select = $('new-node');
  const previous = select.value;
  const scope = state.project === null ? null : `${state.selected}/${state.project}`;
  const changedScope = scope !== state.newTaskScope;
  state.newTaskScope = scope;
  // A Node's workspace creates on that Node, even while it is offline, so there is no Node to choose.
  const fixed = state.selected;
  const online = state.nodes.filter((node) => node.online);
  // With one place to start a Task there is nothing to choose.
  setChoices(select, leaderOptions(), fixed !== null ? fixed
    : online.some((node) => node.name === previous) ? previous : online.length === 1 ? online[0].name : '');
  select.disabled = state.creating;
  $('new-node-field').hidden = fixed !== null;
  // A Start that cannot be pressed says why: the workspace's Node is offline, no Node is online, or none has enrolled.
  const scoped = state.nodes.find((node) => node.name === fixed);
  $('new-nowhere').hidden = fixed !== null ? !scoped || scoped.online : online.length > 0;
  $('new-nowhere').textContent = fixed !== null ? t('web.newTask.scopeOffline', { node: fixed })
    : t(state.nodes.length === 0 ? 'web.newTask.noNode' : 'web.newTask.noOnlineNode');
  if (changedScope || newProjects.state.node !== (select.value || null)) void loadNewTaskNode(changedScope ? state.project : null);
  renderNewProjects();
}

function loadNewTaskNode(preferred = null) {
  setResult($('new-result'), '', '');
  return newProjects.open($('new-node').value || null, state.project ?? (typeof preferred === 'string' ? preferred : null));
}

function newTaskSelection() {
  const info = newProjects.state;
  // A project workspace fixes the target, even if a refreshed list auto-selects another project.
  const project = state.project === null ? info.selected
    : info.node === state.selected ? info.projects.find((entry) => entry.name === state.project) : null;
  return project ? {
    ...project, node: info.node, path: project.cwd, agents: info.agents, modes: info.modes,
    mode_defaults: info.mode_defaults, session_options: info.session_options,
  } : null;
}

function renderNewProjects() {
  const info = newProjects.state;
  const scoped = state.project !== null;
  const selected = newTaskSelection();
  const select = $('new-project');
  const names = info.projects.map((project) => projectDisplayName(project.name, project.cwd));
  setChoices(select, [
    el('option', { value: '', hidden: true }, t(!info.node ? 'web.newTask.chooseNodeFirst' : info.loading ? 'web.newTask.loading' : 'web.projects.choose')),
    ...info.projects.map((project, at) => el('option', { value: project.name },
      names.filter((entry) => entry === names[at]).length > 1 ? `${names[at]} · ${project.cwd}` : names[at])),
  ], selected?.name ?? '');
  select.disabled = scoped || !info.node || info.loading || state.creating || !nodeOnline(info.node);
  $('new-project-field').hidden = scoped;
  $('new-project-path').hidden = scoped || !selected;
  $('new-project-path').textContent = selected?.cwd ?? '';
  $('new-prompt').disabled = state.creating;
  renderNewAttachments();
  const result = $('new-project-result');
  if (info.error) setResult(result, 'error', errorText(info.error.status, info.error.body));
  else if (info.node && !info.loading && info.projects.length === 0) setResult(result, 'info', t('web.projects.addFirst'));
  else setResult(result, '', '');
  renderAgents();
  updateNewTaskStart();
  state.phone?.places();
}

function updateNewTaskStart() {
  const selected = newTaskSelection();
  // Create waits for every file chosen to reach the Leader.
  $('new-start').disabled = state.creating || newProjects.state.loading || agentOptions.state.loading || !selected || !nodeOnline(selected.node)
    || !!state.newAttachments?.blocking();
}

function openAddProject() {
  if (state.projectSaving) return;
  const wanted = state.selected;
  openPanel('projects');
  mainPlace.away($('project-add-panel'));
  $('project-add-panel').hidden = false;
  renderProjectNodes(wanted);
  setResult($('project-add-result'), '', '');
  $('project-node').focus({ preventScroll: true });
}

function renderProjectNodes(wanted = $('project-node').value) {
  state.projectNodes = JSON.stringify(state.nodes.map(({ name, online }) => [name, online]));
  const select = $('project-node');
  const online = state.nodes.filter((node) => node.online);
  setChoices(select, leaderOptions(), state.projectSaving && state.nodes.some((node) => node.name === wanted) ? wanted : online.some((node) => node.name === wanted) ? wanted : online.length === 1 ? online[0].name : '');
  select.disabled = state.projectSaving;
  $('project-nowhere').hidden = online.length > 0;
  $('project-nowhere').textContent = t(state.nodes.length === 0 ? 'web.newTask.noNode' : 'web.newTask.noOnlineNode');
  if (directories.state.node !== (select.value || null)) void loadProjectNode();
  renderProjectDirectories();
}

async function loadProjectNode() {
  const request = ++projectNodeRequest;
  const node = $('project-node').value || null;
  setResult($('project-add-result'), '', '');
  resetDirectoryCreate();
  directories.reset(node);
  await addProjectInfo.open(node);
  if (request === projectNodeRequest && node && directories.state.node === node && addProjectInfo.state.project_add) void directories.browse();
}

function renderProjectDirectories() {
  const browse = directories.state;
  const info = addProjectInfo.state;
  const listing = browse.loading ? null : browse.listing;
  const allowed = info.node === browse.node && info.project_add;
  $('project-node').disabled = state.projectSaving;
  $('project-cancel').disabled = state.projectSaving;
  // A Leader's folders show as soon as it is chosen; the path box names the one to add.
  $('project-directory-controls').hidden = !browse.node || !allowed;
  $('project-directory-controls').disabled = !allowed || state.projectSaving;
  const path = $('project-directory-path');
  if (listing && listing !== renderedProjectListing) path.value = listing.path;
  else if (browse.loading && browse.requested !== null) path.value = browse.requested;
  else if (!listing && !browse.loading && !browse.error) path.value = '';
  renderedProjectListing = listing;
  path.disabled = browse.loading;
  for (const id of ['project-directory-go', 'project-directory-home', 'project-directory-refresh']) $(id).disabled = browse.loading;
  $('project-directory-up').disabled = browse.loading || !listing?.parent;
  clear($('project-directory-list'));
  for (const entry of listing?.directories ?? []) {
    const button = el('button', { type: 'button', title: entry.path }, el('span', {}, entry.name));
    button.addEventListener('click', () => void directories.browse(entry.path));
    $('project-directory-list').append(el('li', {}, button));
  }
  $('project-directory-empty').hidden = !listing || listing.directories.length > 0;
  $('project-directory-truncated').hidden = !listing?.truncated;
  const result = $('project-directory-result');
  if (info.loading || browse.loading) setResult(result, 'info', t('web.newTask.loading'));
  else if (info.error || browse.error) {
    const error = info.error ?? browse.error;
    setResult(result, 'error', errorText(error.status, error.body));
  } else if (browse.node && !allowed) setResult(result, 'error', t(missingFeatureKey(state.nodes, browse.node, 'web.projects.addUnsupported')));
  else setResult(result, '', '');
  renderProjectSave();
  renderDirectoryCreate();
}

/**
 * The folder to add is the one listed, and only while the path box still names it: a
 * path typed but not yet opened is not added.
 */
function projectFolder() {
  const browse = directories.state;
  const listing = browse.loading ? null : browse.listing;
  const info = addProjectInfo.state;
  const ready = !!listing && listing.node === browse.node && info.node === browse.node && info.project_add
    && $('project-directory-path').value === listing.path && nodeOnline(browse.node);
  return ready ? listing : null;
}

function renderProjectSave() {
  $('project-save').disabled = state.projectSaving || !projectFolder();
}

/** The New folder controls alone, so typing a name does not rebuild the folder list. */
function renderDirectoryCreate() {
  const browse = directories.state;
  const listing = browse.loading ? null : browse.listing;
  const supported = !listing || listing.directory_create === true;
  const ready = !!listing && listing.node === browse.node && supported && nodeOnline(browse.node)
    && addProjectInfo.state.node === browse.node && addProjectInfo.state.project_add;
  const button = $('project-directory-new');
  button.disabled = !ready || state.projectSaving || state.directoryCreating;
  const unsupported = $('project-directory-create-unsupported');
  // The key stays on it, so a change of language says the same thing again.
  const reason = missingFeatureKey(state.nodes, browse.node, 'web.directory.createUnsupported');
  unsupported.setAttribute('data-i18n', reason);
  unsupported.textContent = t(reason);
  button.title = supported ? '' : t(reason);
  unsupported.hidden = supported;
  button.setAttribute('aria-expanded', String(state.directoryCreateOpen));
  $('project-directory-create').hidden = !state.directoryCreateOpen;
  $('project-directory-name').disabled = state.directoryCreating;
  $('project-directory-create-go').disabled = !ready || state.projectSaving || state.directoryCreating || !$('project-directory-name').value.trim();
  $('project-directory-create-cancel').disabled = state.directoryCreating;
}

function openDirectoryCreate() {
  if ($('project-directory-new').disabled) return;
  state.directoryCreateOpen = true;
  setResult($('project-directory-create-result'), '', '');
  renderDirectoryCreate();
  $('project-directory-name').focus({ preventScroll: true });
  reveal($('project-directory-create'));
}

function cancelDirectoryCreate() {
  if (state.directoryCreating) return;
  state.directoryCreateOpen = false;
  $('project-directory-name').value = '';
  renderDirectoryCreate();
  $('project-directory-new').focus({ preventScroll: true });
}

/** A Node change or a closed panel drops the row; a reply still on its way is ignored. */
function resetDirectoryCreate() {
  directoryCreateRequest++;
  state.directoryCreateOpen = false;
  state.directoryCreating = false;
  $('project-directory-name').value = '';
  setResult($('project-directory-create-result'), '', '');
}

/** Enter creates instead of submitting the Add-project form; Escape closes the row. */
function directoryNameKey(event) {
  if (enterPressed(event)) {
    event.preventDefault();
    void createProjectDirectory();
  } else if (escapePressed(event)) {
    event.preventDefault();
    cancelDirectoryCreate();
  }
}

/** Makes a folder inside the one being browsed, then opens it. It is not added as a project. */
async function createProjectDirectory() {
  const browse = directories.state;
  const listing = browse.loading ? null : browse.listing;
  const node = browse.node;
  const name = $('project-directory-name').value.trim();
  if (state.directoryCreating || $('project-directory-new').disabled || !listing || !name) return;
  const request = ++directoryCreateRequest;
  state.directoryCreating = true;
  renderDirectoryCreate();
  setResult($('project-directory-create-result'), 'info', t('web.directory.creating'));
  const { status, body } = await api('POST', `/api/v1/nodes/${enc(node)}/directories`, { parent: listing.path, name });
  if (request !== directoryCreateRequest) return;
  state.directoryCreating = false;
  if (status !== 200 && status !== 201) {
    setResult($('project-directory-create-result'), 'error', errorText(status, body));
    renderDirectoryCreate();
    $('project-directory-name').focus({ preventScroll: true });
    return;
  }
  state.directoryCreateOpen = false;
  $('project-directory-name').value = '';
  setResult($('project-directory-create-result'), 'info', t(status === 201 ? 'web.directory.created' : 'web.directory.exists', { path: body.path }));
  await directories.browse(body.path);
  if (request === directoryCreateRequest && directories.state.listing?.path === body.path) $('project-save').focus({ preventScroll: true });
}

function cancelAddProject() {
  if (state.projectSaving) return;
  mainPlace.back();
  $('project-add-panel').hidden = true;
  projectNodeRequest++;
  resetDirectoryCreate();
  directories.reset(null);
  void addProjectInfo.open(null);
  $('projects-add').focus({ preventScroll: true });
}

async function saveProject(event) {
  event.preventDefault();
  if (state.projectSaving || !projectFolder() || !directories.choose()) return;
  const selected = directories.state.selected;
  if (selected.node !== $('project-node').value) return;
  state.projectSaving = true;
  renderProjectDirectories();
  setResult($('project-add-result'), 'info', t('web.projects.adding'));
  const { status, body } = await api('POST', `/api/v1/nodes/${enc(selected.node)}/projects`, { cwd: selected.path });
  state.projectSaving = false;
  renderProjectDirectories();
  if (status !== 200 && status !== 201) {
    setResult($('project-add-result'), 'error', errorText(status, body));
    return;
  }
  setResult($('project-add-result'), 'info', t(status === 201 ? 'web.projects.added' : 'web.projects.alreadyAdded', { path: body.project.cwd }));
  if ($('project-initialize').checked) {
    const init = await api('POST', knowledgePath({ node: selected.node, name: body.project.name }));
    if (init.status !== 202) setResult($('project-add-result'), 'error', errorText(init.status, init.body));
  }
  void loadOverview(true);
  if (newProjects.state.node === selected.node) {
    await newProjects.open(selected.node, body.project.name);
  }
}

/**
 * Both agents are offered by the Node. Start with the selected Project's default.
 */
function renderAgents() {
  const select = $('new-agent');
  const previous = select.value;
  const selected = newTaskSelection();
  const agents = selected?.agents ?? [];
  const folder = selected ? JSON.stringify([selected.node, selected.path]) : null;
  $('new-agent-field').hidden = agents.length === 0;
  // What the Leader says of its agents (ADR-0050): one it cannot run now is there, not chosen.
  const known = selected ? agentStates.get(selected.node) : undefined;
  if (selected && !known) void loadAgentStates(selected.node);
  const kept = known?.state?.agents ?? null;
  const found = (agent) => kept?.find((entry) => entry.kind === agent);
  const why = (agent) => (found(agent) ? agentUnusable(found(agent)) : null);
  // One switched off is not offered at all; one that cannot run is there, greyed, with why.
  const offered = agents.filter((agent) => !found(agent) || agentOffered(found(agent)));
  const usable = offered.filter((agent) => !why(agent));
  const wanted = folder === newAgentFolder && usable.includes(previous) ? previous : selected?.agent ?? '';
  setChoices(select, offered.map((agent) => el('option', { value: agent, disabled: !!why(agent) }, why(agent) ? t(why(agent), { agent: agentLabel(agent) }) : agentLabel(agent))),
    usable.includes(wanted) ? wanted : kept ? usable[0] ?? '' : wanted);
  newAgentFolder = folder;
  select.disabled = state.creating;
  // Agents are kept in Leader management, not here: with none that can run, the form says so and leads there.
  const none = !!kept && !kept.some(agentUsable);
  $('new-no-agent').hidden = !none;
  if (none) $('new-no-agent-open').setAttribute('href', `#agents=${enc(selected.node)}`);
  renderModes();
}

/** The agent explicitly selected for a new conversation. */
function newTaskAgent() {
  return $('new-agent').value || null;
}

/**
 * That agent's own Modes, as its Node lists them, after "Agent default" — which is what
 * leaving it alone does, and is said so. No list, no field: a Node from before Modes
 * were the agent's own, or an agent it names none for, runs the agent's default.
 */
function renderModes() {
  syncNewOptions();
}

function renderPermissionModes() {
  const select = $('new-mode');
  const agent = newTaskAgent();
  const selected = newTaskSelection();
  const modes = (agent && selected?.modes[agent]) || [];
  const { options, loading } = agentOptions.state;
  const managed = effectiveModeDefault(agent, selected?.mode_defaults, options, newOptionsDraft.model);
  select.disabled = state.creating || loading;
  $('new-mode-field').hidden = modes.length === 0;
  const label = $('new-mode-label');
  label.dataset.i18n = agent === 'claude' ? 'web.newTask.claudeMode' : 'web.newTask.permissions';
  label.textContent = t(label.dataset.i18n);
  if (!modes.includes(newOptionsDraft.mode)) newOptionsDraft.mode = '';
  const chosen = newOptionsDraft.mode || managed || '';
  setChoices(select, [
    ...(managed ? [] : [el('option', { value: '' }, modeLabel(agent, null, options?.default_permission_mode))]),
    ...modes.map((mode) => el('option', { value: mode }, modeLabel(agent, mode))),
  ], agent === 'claude' && chosen === 'auto' && agentModelOption(options, newOptionsDraft.model)?.supports_auto_mode === false ? 'acceptEdits' : chosen);
  renderModeHint();
}

function syncNewOptions() {
  const selected = newTaskSelection();
  const agent = newTaskAgent();
  const keyFor = (...project) => `${OPTIONS_KEY}.${JSON.stringify([state.me?.id, selected.node, agent, ...project])}`;
  const keys = selected && agent ? { model: keyFor(selected.name), others: keyFor() } : null;
  if (keys?.model !== newOptionsKeys?.model) {
    newOptionsKeys = keys;
    newOptionsDraft = { model: '', reasoning_effort: '', work_mode: '', mode: '' };
    newModelOther = false;
    try {
      const read = (key) => JSON.parse(localStorage.getItem(key) ?? 'null');
      const saved = keys && { ...read(keys.others), model: read(keys.model)?.model };
      for (const key of Object.keys(newOptionsDraft)) if (typeof saved?.[key] === 'string') newOptionsDraft[key] = saved[key];
    } catch { /* A broken preference must not stop conversation creation. */ }
  }
  if (selected?.session_options && agent) void agentOptions.open(selected.node, agent, selected.path);
  else agentOptions.close();
  renderNewOptions();
}

function saveNewOptions() {
  if (!newOptionsKeys) return;
  const { model, ...others } = newOptionsDraft;
  localStorage.setItem(newOptionsKeys.others, JSON.stringify(others));
  if (newModelChosen === newOptionsKeys.model) localStorage.setItem(newOptionsKeys.model, JSON.stringify({ model }));
}

function chooseNewModel(model) {
  newOptionsDraft.model = model;
  newModelChosen = newOptionsKeys?.model ?? null;
}

/** The new conversation's unsent prompt, kept in this tab as a task's is (ADR-0040). */
function newDraftKey() {
  return `${DRAFT_KEY}:${state.me?.id ?? ''}:new`;
}

function newPromptChanged() {
  const text = $('new-prompt').value;
  const skill = text ? state.newSkills?.snapshot() ?? state.newSkillDraft : null;
  keepDraft(tabStorage(), newDraftKey(), skill ? JSON.stringify({ bossSkillDraft: 1, text, skill }) : text);
}

function restoreNewPrompt() {
  let text = readDraft(tabStorage(), newDraftKey());
  try {
    const draft = JSON.parse(text);
    if (draft?.bossSkillDraft === 1 && typeof draft.text === 'string') {
      text = draft.text;
      state.newSkillDraft = draft.skill ?? null;
    }
  } catch { /* Plain words. */ }
  if (!$('new-prompt').value) $('new-prompt').value = text;
  fitToText($('new-prompt'));
}

function clearNewPrompt() {
  $('new-prompt').value = '';
  state.newSkillDraft = null;
  fitToText($('new-prompt'));
  newPromptChanged();
}

function renderNewOptions() {
  const selected = newTaskSelection();
  state.newSkills?.setContext(selected && newTaskAgent() ? { node: selected.node, agent: newTaskAgent(), cwd: selected.path } : null);
  // A skill left in a reloaded prompt is picked again once its Leader, agent and folder are.
  if (state.newSkillDraft && selected && newTaskAgent()) {
    state.newSkills?.restore(state.newSkillDraft);
    state.newSkillDraft = null;
  }
  const supported = selected?.session_options === true;
  const { options, loading, error } = agentOptions.state;
  // The Project's model, else the Leader's, comes before the one last chosen in the Project.
  if (modelConfigured(options) && newModelChosen !== newOptionsKeys?.model) newOptionsDraft.model = '';
  for (const id of ['new-model-field', 'new-effort-field']) $(id).hidden = !supported;
  renderNewModels(supported);
  renderNewModelHint();
  renderNewEfforts();
  renderPermissionModes();
  const work = $('new-work-mode');
  const modes = options?.work_modes ?? [];
  const agent = newTaskAgent();
  setChoices(work, ['', ...modes].map((mode) => el('option', { value: mode }, workModeLabel(agent, mode || null))), normaliseSessionOptions(options, newOptionsDraft).work_mode);
  work.disabled = state.creating || loading;
  $('new-work-mode-field').hidden = !supported || modes.length === 0;
  $('new-options-status').hidden = !selected;
  $('new-options-hint').textContent = !supported ? t(missingFeatureKey(state.nodes, selected?.node, 'web.newTask.optionsUnsupported')) : loading ? t('web.newTask.optionsLoading') : error ? t('web.newTask.optionsUnavailable') : '';
  $('new-options-refresh').hidden = !supported;
  $('new-options-refresh').disabled = state.creating || loading;
  updateNewTaskStart();
}

/**
 * The menu keeps every model the Node lists, whichever one is chosen. "Other model ID…"
 * opens a field that starts from the current model, so a listed ID can be edited.
 */
function renderNewModels(supported) {
  const menu = $('new-model');
  const chosen = newModelOther ? '' : newOptionsDraft.model;
  setChoices(menu, modelChoices(agentOptions.state.options, chosen, state.phone?.on ? chosen : null).map((choice) => el('option', { value: choice.value }, choice.label)),
    newModelOther ? OTHER_MODEL : newOptionsDraft.model);
  menu.disabled = state.creating || !supported;
  const typed = $('new-model-id');
  $('new-model-id-field').hidden = !supported || !newModelOther;
  typed.disabled = state.creating || !supported;
  if (typed.value.trim() !== newOptionsDraft.model) typed.value = newOptionsDraft.model;
}

function renderNewModelHint() {
  const { options, loading } = agentOptions.state;
  const hint = $('new-model-hint');
  hint.textContent = modelHint(options, newOptionsDraft.model);
  hint.hidden = $('new-model-field').hidden || loading || !hint.textContent;
}

function renderNewEfforts() {
  const { options, loading } = agentOptions.state;
  const efforts = [...reasoningEfforts(options, newOptionsDraft.model)];
  // Missing capabilities must not silently erase an explicit remembered choice.
  if (!reasoningEffortsKnown(options, newOptionsDraft.model) && newOptionsDraft.reasoning_effort && !efforts.includes(newOptionsDraft.reasoning_effort)) efforts.push(newOptionsDraft.reasoning_effort);
  const select = $('new-effort');
  setChoices(select, [
    el('option', { value: '' }, reasoningDefault(options, newOptionsDraft.model)),
    ...efforts.map((effort) => el('option', { value: effort }, reasoningLabel(effort))),
  ], normaliseSessionOptions(options, newOptionsDraft).reasoning_effort);
  select.disabled = state.creating || loading || efforts.length === 0;
  const hint = $('new-effort-hint');
  hint.textContent = t('web.newTask.effortUnsupported');
  hint.hidden = $('new-effort-field').hidden || loading || !agentModelOption(options, newOptionsDraft.model) || !reasoningEffortsKnown(options, newOptionsDraft.model) || efforts.length !== 0;
}

/** Says so only while the chosen model keeps Claude from running in Auto. */
function renderModeHint() {
  const hint = $('new-mode-hint');
  const agent = newTaskAgent();
  const mode = $('new-mode').value || null;
  const options = agentOptions.state.options;
  const requested = newOptionsDraft.mode || (agent ? newTaskSelection()?.mode_defaults?.[agent] : null);
  const auto = mode === 'auto' || (mode === null && options?.default_permission_mode === 'auto') || (mode === 'acceptEdits' && requested === 'auto');
  const unsupported = agent === 'claude' && auto && agentModelOption(options, newOptionsDraft.model)?.supports_auto_mode === false;
  hint.textContent = unsupported ? t('web.newTask.autoUnsupported') : '';
  hint.hidden = $('new-mode-field').hidden || !unsupported;
}

async function startTask(event) {
  event.preventDefault();
  const files = state.newAttachments?.items ?? [];
  // The send key submits with no button, and needs words or files to send; Create can start an empty conversation.
  if (event.submitter === null && !$('new-prompt').value.trim() && !files.length) return;
  if (state.creating || agentOptions.state.loading) return;
  const node = $('new-node').value;
  const selected = newTaskSelection();
  const result = $('new-result');
  if (!node || !selected || selected.node !== node) return setResult(result, 'error', t('web.newTask.chooseBoth'));
  // Files chosen for another Leader stay until this one takes them.
  if (files.length && !newAttachmentsAvailable()) return setResult(result, 'error', t(missingFeatureKey(state.nodes, node, 'attachments.unsupported')));
  if (files.length && (state.newAttachments.blocking() || files.some((file) => file.node !== node))) return;
  const prompt = $('new-prompt').value.trim();
  const skill = state.newSkills?.selection();
  const agent = newTaskAgent();
  const mode = $('new-mode-field').hidden ? null : $('new-mode').value || null;
  const overrides = selected.session_options ? {
    model: newOptionsDraft.model || null,
    reasoning_effort: $('new-effort').value || null,
    work_mode: $('new-work-mode-field').hidden ? null : $('new-work-mode').value || null,
  } : {};
  saveNewOptions();
  state.creating = true;
  $('new-node').disabled = true;
  renderNewProjects();
  setResult(result, 'info', t('web.newTask.starting'));
  const attachments = files.map((file) => file.info.id);
  const payload = { project: selected.name, prompt: prompt || null, agent, mode, ...overrides, ...(skill ? { skill } : {}), ...(attachments.length ? { attachments } : {}) };
  const identity = JSON.stringify([node, payload]);
  if (state.createIdentity !== identity || !state.createKey) state.createKey = newSubmissionId();
  state.createIdentity = identity;
  // The files go with the request; a refused one gives them back, ahead of any added since.
  const taken = files.length ? state.newAttachments.take() : [];
  const { status, body } = await api('POST', `/api/v1/nodes/${enc(node)}/sessions`, payload, state.createKey);
  state.creating = false;
  if (status >= 400 && status < 500) { state.createKey = null; state.createIdentity = null; }
  $('new-node').disabled = false;
  if (taken.length) {
    if (status === 201 || status === 202) state.newAttachments.release(taken);
    else state.newAttachments.restore(taken);
  }
  // The next conversation starts from its default model again.
  if (status === 201 || status === 202) { newModelChosen = null; newModelOther = false; }
  renderNewProjects();
  if (status === 201) {
    setResult(result, '', '');
    clearNewPrompt();
    state.newSkills?.reset(); state.createKey = null; state.createIdentity = null;
    state.phone?.created(node, selected.name);
    openTask(node, body.session_id);
  } else if (status === 202) {
    // Sent, though the Leader has not said so yet: the prompt is not left to be sent twice.
    clearNewPrompt();
    state.createKey = null; state.createIdentity = null;
    setResult(result, 'info', t('web.newTask.pending', { node, session: t('common.unnamedSession', { id: shortSession(body.session_id) }) }));
  } else {
    setResult(result, 'error', errorText(status, body));
  }
}

/* ── Ended and archived tasks ───────────────────────────────────────────── */

/**
 * Asks each Node in view for its tasks, finished ones too, as many as the Show filter
 * needs. The Hub keeps no record of its own: the Node's log is the history, so an
 * offline Node's finished tasks cannot be listed.
 */
async function loadHistory() {
  clearTimeout(state.historyTimer);
  const request = ++state.historyRequest;
  const archive = state.historyArchive = historyArchiveFor(state.states);
  const names = state.nodes.filter((node) => node.online && visible({ node: node.name })).map((node) => node.name);
  const answers = await Promise.all(names.map(async (node) => ({ node, ...(await api('GET', `/api/v1/nodes/${enc(node)}/history?limit=100&archive=${enc(archive)}`)) })));
  // HQ out of reach takes nothing from the list, and the link's own line says so; it is read again with the link.
  if (request !== state.historyRequest || answers.some((answer) => answer.status === 0)) return;
  const failed = answers.filter((answer) => answer.status !== 200);
  state.history = answers
    .filter((answer) => answer.status === 200)
    .flatMap((answer) => answer.body.sessions.map((session) => ({ ...session, node: answer.node })));
  rememberSessionProjects(state.history);
  setResult($('sessions-result'), failed.length > 0 ? 'error' : '', failed.map((answer) => `${answer.node}: ${errorText(answer.status, answer.body)}`).join(' · '));
  renderSessions();
}

/** A task began or ended somewhere, or a Node came or went: the Nodes are asked again once things are quiet. */
function scheduleHistory(delay = 1_500) {
  clearTimeout(state.historyTimer);
  state.historyTimer = setTimeout(() => void loadHistory(), delay);
}

function archiveButton(session) {
  const archived = isArchived(session);
  return el('button', {
    type: 'button', 'data-role': archived ? 'unarchive' : 'archive',
    disabled: !nodeOnline(session.node) || state.archiving.has(keyOf(session)),
    on: { click: () => void changeArchive(session, !archived) },
  }, t(archived ? 'web.archive.restore' : 'web.archive.action'));
}

/** Applies only a confirmed marker. The runtime state and recorded Turn stay intact. */
function applyArchiveMarker(node, sessionId, at, summary = null) {
  state.archiveRevision++;
  const matches = (session) => session.node === node && session.session_id === sessionId;
  // A pinned one is most often the very same Session as HQ's list has.
  for (const known of new Set([state.sessions, state.history, [...(state.pins?.values() ?? [])], state.search?.sessions() ?? []].map((list) => list.find(matches)))) {
    if (known) Object.assign(known, mergeSessionSnapshot(known, { ...summary, archived_at: at ?? null, archive_reason: at == null ? null : summary?.archive_reason ?? 'manual' }));
  }
  if (state.task?.node === node && state.task.session_id === sessionId) {
    state.task.archiveRevision = (state.task.archiveRevision ?? 0) + 1;
    if (state.task.session) Object.assign(state.task.session, mergeSessionSnapshot(state.task.session, { ...summary, archived_at: at ?? null, archive_reason: at == null ? null : summary?.archive_reason ?? 'manual' }));
  }
}

/**
 * An archived Intern's tab closes, whoever archived it. A connecting page is replayed recent
 * markers in one burst, which may archive an Intern and restore it again: only the last counts.
 */
function noteArchiveForTabs(node, sessionId, archived) {
  state.tabArchives.set(JSON.stringify([node, sessionId]), { kind: 'task', node, id: sessionId, archived });
  clearTimeout(state.tabArchivesTimer);
  state.tabArchivesTimer = setTimeout(() => {
    for (const tab of state.tabArchives.values()) if (tab.archived) workspaceTabs?.drop(tab);
    state.tabArchives.clear();
  }, 300);
}

async function changeArchive(session, archived) {
  const key = keyOf(session);
  if (state.archiving.has(key)) return;
  state.archiving.add(key);
  const revision = state.archiveRevision;
  const outcome = { session, archived, status: null, body: null };
  state.archiveOutcome = outcome;
  renderAll();
  const result = await api('POST', `/api/v1/nodes/${enc(session.node)}/sessions/${enc(session.session_id)}/${archived ? 'archive' : 'unarchive'}`, {});
  state.archiving.delete(key);
  Object.assign(outcome, result);
  if (result.status === 200 && revision === state.archiveRevision) {
    applyArchiveMarker(session.node, session.session_id, result.body.archived_at, result.body);
  }
  renderAll();
  announce(archiveOutcomeText(outcome));
  if (result.status === 200 || result.status === 202) {
    scheduleRefresh();
    void loadHistory();
    if (state.task?.node === session.node && state.task.session_id === session.session_id) void loadTask();
  }
}

function archiveOutcomeText(outcome) {
  if (outcome.status === null) return t(outcome.archived ? 'web.archive.archiving' : 'web.archive.restoring');
  if (outcome.status === 202) return t('web.archive.pending');
  if (outcome.status !== 200) return errorText(outcome.status, outcome.body);
  return t(outcome.archived ? 'web.archive.archived' : 'web.archive.restored', { session: sessionLabel(outcome.session) });
}

/** For its row: why an intern is not archived or restored yet, as the last press asked. */
function archiveHeld(session) {
  const outcome = state.archiveOutcome;
  if (!outcome || [null, 200].includes(outcome.status) || outcome.archived === isArchived(session) || keyOf(outcome.session) !== keyOf(session)) return null;
  return { tone: outcome.status === 202 ? 'info' : 'error', text: archiveOutcomeText(outcome) };
}

function renderArchiveOutcome() {
  const outcome = state.archiveOutcome;
  const tone = !outcome || outcome.status === null || outcome.status === 202 ? 'info' : outcome.status === 200 ? 'ok' : 'error';
  for (const id of ['archive-result', 'task-archive-result']) {
    // Over the list, only what took the row away: anything else is said in the row.
    const relevant = outcome && (id === 'archive-result' ? [null, 200].includes(outcome.status)
      : state.task?.node === outcome.session.node && state.task.session_id === outcome.session.session_id);
    setResult($(id), relevant ? tone : '', relevant ? archiveOutcomeText(outcome) : '');
  }
  state.phone?.archived(outcome, outcome && archiveOutcomeText(outcome), tone);
}

/* ── What the Boss pinned (ADR-0059) ────────────────────────────────────── */

async function loadPins() {
  const request = ++state.pinsRequest;
  const answer = await api('GET', '/api/v1/pins');
  if (request === state.pinsRequest && takePins(answer)) renderAll();
}

/** False when HQ did not say: it is out of reach, or older than pins. */
function takePins({ status, body }) {
  if (status !== 200) return false;
  state.pins = new Map(body.pins.map(({ session }) => [keyOf(session), session]));
  freshenPins();
  return true;
}

/** A pinned Intern is the one HQ lists while it does, and stays as it was last known once it does not. */
function freshenPins() {
  for (const session of state.sessions) if (state.pins?.has(keyOf(session))) state.pins.set(keyOf(session), session);
}

/** Whether an Intern is pinned. Null for what cannot be, an archived one or a side chat, and while HQ has not said what is. */
function pinState(session) {
  return !session || !state.pins || isArchived(session) || isSideChat(session) ? null : state.pins.has(keyOf(session));
}

/** Pins an Intern, or unpins it. `at` is where it stands: the list, the navigation or the bar of its conversation. */
function pinButton(session, at, attributes = {}) {
  const pinned = pinState(session);
  if (pinned === null) return null;
  const action = t(pinned ? 'web.pins.unpin' : 'web.pins.pin');
  return el('button', {
    type: 'button', class: `ghost icon-button pin${pinned ? ' is-pinned' : ''}`, 'data-role': 'pin', title: action, 'aria-label': `${action} · ${sessionTitle(session)}`,
    ...attributes, on: { click: () => void changePin(session, at) },
  }, icon('pin'));
}

/** HQ alone keeps the pins: the Intern's Leader may be away. */
async function changePin(session, at) {
  const key = keyOf(session);
  const pinned = pinState(session);
  if (pinned === null || state.pinning.has(key)) return;
  state.pinning.add(key);
  const { status, body } = await api('POST', `/api/v1/nodes/${enc(session.node)}/sessions/${enc(session.session_id)}/${pinned ? 'unpin' : 'pin'}`, {});
  state.pinning.delete(key);
  const failure = state.pinFailure = status === 200 ? null : { key, at, text: errorText(status, body) };
  if (failure) {
    announce(failure.text);
    setTimeout(() => {
      if (state.pinFailure !== failure) return;
      state.pinFailure = null;
      renderAll();
    }, 20_000);
  } else {
    if (pinned) state.pins.delete(key);
    else state.pins.set(key, session);
    void loadPins();
  }
  renderAll();
}

/** Where the pin was pressed: why it did nothing. */
function pinFailed(session, at) {
  return state.pinFailure?.key === keyOf(session) && state.pinFailure.at === at ? { tone: 'error', text: state.pinFailure.text } : null;
}

/* ── One task ───────────────────────────────────────────────────────────── */

function readingKey(node, sessionId) {
  return READING_KEY + JSON.stringify([state.me.id, node, sessionId]);
}

function readTaskReading(key) {
  if (taskReadings.has(key)) return taskReadings.get(key);
  try {
    const at = JSON.parse(tabStorage().getItem(key));
    // The app keeps them after the page is gone: a day later the Boss comes for what is new.
    if (at?.on < Date.now() - READING_KEPT) return null;
    if (Number.isFinite(at?.y) && Number.isFinite(at.offset) && (at.key === undefined || typeof at.key === 'string')) {
      return { key: at.key, y: at.y, offset: at.offset };
    }
  } catch { /* No saved reading position. */ }
  return null;
}

function writeTaskReading(key, at) {
  if (at) taskReadings.set(key, at);
  else taskReadings.delete(key);
  try {
    if (at) tabStorage().setItem(key, JSON.stringify({ ...at, on: Date.now() }));
    else tabStorage().removeItem(key);
  } catch { /* In-memory positions still work when storage is refused. */ }
}

function rememberTaskReading() {
  // Some routes clear state.task before hiding the view. Capture the task still on screen.
  const task = state.readingTask;
  if (state.me && task?.historyLoaded && !task.resumeAt && !$('task').hidden) {
    writeTaskReading(readingKey(task.node, task.session_id), taskThread.bookmark());
  }
}

/** Those too old to be used, of conversations not opened since. */
function forgetOldReadings() {
  try {
    const storage = tabStorage();
    for (const key of Object.keys(storage)) {
      if (key.startsWith(READING_KEY) && JSON.parse(storage.getItem(key))?.on < Date.now() - READING_KEPT) storage.removeItem(key);
    }
  } catch { /* Nothing kept, or nothing reachable. */ }
}

function forgetTaskReading(node, sessionId) {
  if (state.me) writeTaskReading(readingKey(node, sessionId), null);
}

/** `words` are looked for in the conversation: it opens at the place that says the most of them, the newest of those (ADR-0061). */
function openTask(node, sessionId, words = '') {
  // The task is already under the open file: going to it only takes the file away (ADR-0043).
  if (fileLayerOpen() && !$('task').hidden && state.task?.node === node && state.task?.session_id === sessionId) {
    leaveFiles();
    return;
  }
  // A side chat is opened where it lives: beside its task (ADR-0027).
  const side = knownSession(node, sessionId);
  if (isSideChat(side) && knownSession(node, side.side_of)) {
    openTask(node, side.side_of);
    state.sideChats?.open(sessionId, { focus: false });
    return;
  }
  rememberTaskReading();
  state.taskSkills?.reset();
  state.sideChats?.close(false);
  state.task = { node, session_id: sessionId, session: null, entries: [], truncated: false, draft: '', error: null, pending: null };
  state.task.resumeAt = words || state.toNewest === keyOf(state.task) ? null : readTaskReading(readingKey(node, sessionId));
  state.toNewest = null;
  state.readingTask = state.task;
  taskThread.follow();
  // A Leader keeps its fold: an Intern at work or waiting is listed under it either way.
  if (location.hash !== taskHash(node, sessionId)) history.pushState(overviewState(), '', taskHash(node, sessionId));
  showView('task');
  if (words) openFind(words);
  renderNodes();
  // Words left unsent in this task, in this tab, are waiting where they were left.
  let unsent = '';
  try { unsent = tabStorage().getItem(draftKey(state.task)) ?? ''; } catch { /* storage refused: start empty */ }
  try {
    const draft = JSON.parse(unsent);
    if (draft?.bossSkillDraft === 1 && typeof draft.text === 'string' && draft.skill) { unsent = draft.text; state.task.skillDraft = draft.skill; }
  } catch { /* Older drafts are plain text. */ }
  $('task-text').value = unsent;
  state.attachments?.select(draftKey(state.task));
  composerChanged();
  setResult($('task-result'), state.unsent.has(draftKey(state.task)) ? 'error' : '', state.unsent.get(draftKey(state.task)) ?? '');
  state.unsent.delete(draftKey(state.task));
  renderTask();
  // On a short screen the work scrolls round a task's conversation: another task starts at its top.
  mainPlace.turn(null, { top: true });
  $('task-thread').focus({ preventScroll: true });
  void loadTask();
}

function showView(name) {
  closePanelSheet(false);
  state.find?.close();
  state.bars?.expand();
  workspaceTabs?.leave();
  mainPlace.turn(placeOf(name));
  if (name !== 'task' && state.readingTask) {
    rememberTaskReading();
    state.readingTask = null;
  }
  closeFiles(false);
  if (name !== 'task') state.sideChats?.close(false);
  state.shellViews?.visible(name === 'shell');
  if (name !== 'channels') channelScan.close();
  if (name !== 'agents') agentsView.close();
  // Activity stands beside the overview, and is a page of its own on a phone.
  for (const view of VIEWS) $(view).hidden = view !== name && !(view === 'activity' && name === 'overview');
  if (name === 'system') {
    statusReader.open();
    if (state.me?.role === 'user') void refreshHubPermission();
  } else {
    statusReader.close();
    if (state.me?.role === 'user') {
      state.hubPermissionRequest++;
      hubUpdates.close();
      renderHubUpdate();
    }
  }
  const working = name === 'overview' || name === 'task';
  // A task shows its own requests above its box, and its facts where Activity stands on the overview.
  $('waiting').hidden = name !== 'overview';
  $('app').classList.toggle('focused-view', !working);
  setNavigationOpen(false);
  // The open Intern's row in the Workspace stays only while it is open.
  const kept = state.keptIntern;
  if (kept && (name !== 'task' || state.task?.node !== kept.node || state.task?.session_id !== kept.session_id)) renderNodes();
  else renderNavigation();
  renderApprovals();
  syncWorkspaceTab(name);
}

/**
 * Only an Intern opens a tab, and an archived one has none, even while it is open. A Leader,
 * a Project or any other page leaves the tabs unselected.
 */
function syncWorkspaceTab(view) {
  if (!workspaceTabs) return;
  const task = view === 'task' ? state.task : null;
  // Before its history loads, an Intern opened from the archived list is known by its row.
  const session = task && (taskSession() ?? state.history.find((row) => row.node === task.node && row.session_id === task.session_id));
  const tab = task && { kind: 'task', node: task.node, id: task.session_id, label: session && sessionTitle(session) };
  if (tab && session && isArchived(session)) {
    workspaceTabs.drop(tab);
    workspaceTabs.visit(null);
  } else workspaceTabs.visit(tab);
}

/** What a view shows, as the name its place is kept under; null for one that scrolls by itself. */
function placeOf(view) {
  if (view === 'task' || view === 'assistant' || view === 'shell') return null;
  if (view === 'overview') return JSON.stringify([view, state.selected, state.project, state.repository]);
  return view === 'server' || view === 'agents' ? view + location.hash : view;
}

/** With the last tab closed, the list shows again, as the task's Back shows it. */
function navigateWorkspaceTab(tab) {
  if (tab) openTask(tab.node, tab.id);
  else {
    showOverview();
    $('overview-title').focus({ preventScroll: true });
  }
}

/** The same navigation becomes a modal drawer below the existing phone breakpoint. */
function setNavigationOpen(open, restore = true) {
  if (open) closePanelSheet(false);
  const narrow = matchMedia('(max-width: 760px)').matches;
  const wasOpen = state.navigationOpen;
  state.navigationOpen = narrow && open;
  const sidebar = $('navigation');
  const focusWasInside = sidebar.contains(document.activeElement);
  const folded = !narrow && $('app').classList.contains('workspace-folded');
  sidebar.inert = folded;
  sidebar.hidden = narrow && !state.navigationOpen;
  $('navigation-backdrop').hidden = !state.navigationOpen;
  $('navigation-open').setAttribute('aria-expanded', String(state.navigationOpen));
  document.body.classList.toggle('navigation-open', state.navigationOpen);
  if (state.navigationOpen) {
    sidebar.setAttribute('role', 'dialog');
    sidebar.setAttribute('aria-modal', 'true');
  } else {
    sidebar.removeAttribute('role');
    sidebar.removeAttribute('aria-modal');
  }
  for (const child of $('app').children) {
    if (child !== sidebar && child !== $('navigation-backdrop')) child.inert = state.navigationOpen;
  }
  if (state.navigationOpen) state.layers?.opened('menu', () => setNavigationOpen(false));
  else state.layers?.closed('menu');
  if (state.navigationOpen) $('navigation-close').focus({ preventScroll: true });
  else if (restore && (wasOpen || (narrow || folded) && focusWasInside || !narrow && document.activeElement === $('navigation-open'))) {
    (narrow ? $('navigation-open') : folded ? $('workspace-toggle') : sidebar).focus({ preventScroll: true });
  }
}

function onNavigationKey(event) {
  if (!state.navigationOpen) return;
  if (event.key === 'Escape') {
    event.preventDefault();
    setNavigationOpen(false);
  } else if (event.key === 'Tab') {
    const controls = [...$('navigation').querySelectorAll('button:not(:disabled), a[href]')].filter((node) => !node.closest('[hidden]'));
    const first = controls[0];
    const last = controls.at(-1);
    if (event.shiftKey && document.activeElement === first || !event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      const next = event.shiftKey ? last : first;
      next?.focus({ preventScroll: true });
      reveal(next);
    }
  }
}

/** The current destination follows the visible view, independently of the saved Node filter. */
function renderNavigation() {
  const markCurrent = (button, current) => {
    if (current) button.setAttribute('aria-current', 'page');
    else button.removeAttribute('aria-current');
  };
  for (const name of ['assistant', 'todos', 'projects', 'manage', 'channels', 'notifications', 'system', 'settings', 'help', 'account']) {
    markCurrent($(`${name}-open`), !$(name).hidden || (name === 'manage' && (!$('server').hidden || !$('agents').hidden)));
  }
  const task = !$('task').hidden;
  const node = (task ? state.task?.node : state.selected) ?? '';
  const project = task ? taskSession()?.project ?? null : state.project;
  // The open Intern's own row when it is listed, else its Project, else its Leader while folded. A phone's closed menu
  // is hidden as a whole, which folds nothing.
  const interns = [...$('navigation').querySelectorAll('button[data-intern]')];
  const intern = task ? interns.find((button) => button.dataset.internNode === node && button.dataset.intern === state.task?.session_id) : null;
  const projectButton = intern ? null : [...$('nodes').querySelectorAll('button[data-project]')]
    .find((button) => !button.closest('#nodes [hidden]') && button.dataset.projectNode === node && button.dataset.project === project);
  const nodes = !$('overview').hidden || task;
  for (const button of $('nodes').querySelectorAll('button[data-node]')) {
    markCurrent(button, nodes && !intern && !projectButton && button.dataset.node === node);
  }
  for (const button of $('nodes').querySelectorAll('button[data-project]')) markCurrent(button, nodes && button === projectButton);
  for (const button of interns) markCurrent(button, button === intern);
  const shell = !$('shell').hidden ? state.shellViews?.current : null;
  for (const button of $('nodes').querySelectorAll('button[data-shell-id]')) {
    markCurrent(button, !!shell && button.dataset.shellNode === shell.node && button.dataset.shellId === shell.shellId);
  }
  state.phone?.bars();
}

/**
 * The bar over the work names where the Operator is: the visible view's own heading is
 * its last step, and is not shown again in the work (ADR-0045). Each step before it
 * opens its own list: Workspace every Leader, a Leader its overview, a Project its own;
 * a Node's details lead back to the Leaders. A task's title opens its Properties.
 */
function renderCrumbs() {
  const view = VIEWS.find((name) => !$(name).hidden);
  if (!view) return;
  if (!fileLayerOpen()) mainPlace.turn(placeOf(view));
  syncWorkspaceTab(view);
  renderBarActions(fileLayerOpen() ? null : view);
  const heading = (id) => $(id).textContent.trim();
  const workspace = { label: t('web.navigation.workspace'), open: clearOverviewScope };
  const leader = (node) => ({ label: node ?? '', open: node ? () => openLeader(node) : null });
  let trail;
  if (view === 'overview') {
    trail = state.project !== null ? [workspace, leader(state.selected), { label: scopeProjectLabel() }]
      : state.repository !== null ? [workspace, { label: heading('overview-title') }]
        : state.selected !== null ? [workspace, { label: state.selected }]
          : [{ label: t('web.navigation.workspace') }, { label: heading('overview-title') }];
  } else if (view === 'task') {
    const task = state.task;
    const project = taskSession()?.project ?? null;
    trail = [workspace, leader(task?.node),
      { label: heading('task-project'), open: task && project ? () => openProject(task.node, project) : null },
      { label: heading('task-title'), task: true }];
  } else if (view === 'shell') {
    trail = [workspace, leader(heading('shell-node') || null), { label: heading('shell-title'), shell: true }];
  } else if (view === 'server') {
    trail = [{ label: t('web.manage.title'), open: () => openPanel('manage') }, { label: heading('server-title') }];
  } else if (view === 'agents') {
    trail = [{ label: t('web.manage.title'), open: () => openPanel('manage') }, { label: heading('agents-title') }];
  } else {
    trail = [{ label: view === 'system' ? t('web.status.title') : view === 'manage' && state.phone?.on ? t('web.nodes.manage')
      : heading(view === 'activity' ? 'feed-title' : `${view}-title`) }];
  }
  let crumbs = trail.filter((crumb) => crumb.label);
  if (fileLayerOpen()) {
    crumbs = [...crumbs.map((crumb) => (crumb.open ? crumb : { ...crumb, task: false, open: leaveFiles })), { label: state.fileViewer?.label() || t('files.title') }];
  }
  const last = crumbs.at(-1);
  const facts = last?.task ? taskCrumbFacts() : last?.shell && phoneWide.matches ? shellCrumbFacts() : null;
  // A phone pins from the conversation's ⋮ page.
  const session = last?.task && !phoneWide.matches ? taskSession() : null;
  const list = $('crumbs');
  const signature = JSON.stringify([crumbs.map((crumb) => [crumb.label, !!crumb.open, !!crumb.task]), facts?.signature ?? null, pinState(session)]);
  if (list.dataset.signature === signature) return;
  list.dataset.signature = signature;
  list.classList.toggle('single', crumbs.length === 1);
  const onPin = list.contains(document.activeElement) && document.activeElement.dataset.role === 'pin';
  clear(list);
  crumbs.forEach((crumb, index) => {
    const current = crumb === last;
    list.append(el('li', { class: current && (crumb.task || facts) ? 'task-crumb' : null },
      index > 0 ? icon('chevron-right', 'crumb-separator') : null,
      crumb.task && current
        ? el('button', {
          type: 'button', class: 'crumb-link crumb-current', 'aria-current': 'page', 'aria-controls': 'task-summary', title: crumb.label,
          on: { click: showTaskProperties },
        }, el('span', { class: 'crumb-title' }, crumb.label), facts?.element ?? null)
        : crumb.open
          ? el('button', { type: 'button', class: 'crumb-link', on: { click: crumb.open } }, crumb.label)
          : current && facts
            ? el('span', { class: 'crumb-current', title: crumb.label, 'aria-current': 'page' }, el('span', { class: 'crumb-title' }, crumb.label), facts.element)
            : el('span', { title: crumb.label, 'aria-current': current ? 'page' : null }, crumb.label),
      current && session ? pinButton(session, 'task') : null));
  });
  if (onPin) list.querySelector('[data-role=pin]')?.focus({ preventScroll: true });
}

/** The selected Project's name in the overview's trail: its folder's name, as everywhere else. */
function scopeProjectLabel() {
  const project = projectsOnNode(state.overview, state.selected).find((entry) => entry.name === state.project);
  return project ? projectDisplayName(project.name, project.cwd) : state.project ?? '';
}

/** Under a task's title in a phone's bar: its state, and the Project it runs in (ADR-0045). */
function taskCrumbFacts() {
  const session = taskSession();
  if (!session) return null;
  const chip = state.phone?.brief(session) ?? renderSessionState(el('span'), session);
  chip.classList.replace('session-state', 'crumb-state');
  const where = $('task-project').textContent.trim();
  return {
    signature: [chip.className, chip.textContent, where],
    element: el('span', { class: 'crumb-sub' }, chip, where ? el('span', { class: 'crumb-where' }, where) : null),
  };
}

/** Under a terminal's name in a phone's bar: whether it is connected, and the Leader it runs on (ADR-0058). */
function shellCrumbFacts() {
  const chip = $('shell-state').cloneNode(true);
  for (const name of ['id', 'role', 'data-shell']) chip.removeAttribute(name);
  chip.classList.replace('session-state', 'crumb-state');
  const where = $('shell-node').textContent;
  return {
    signature: [chip.className, chip.textContent, where],
    element: el('span', { class: 'crumb-sub' }, chip, el('span', { class: 'crumb-where' }, where)),
  };
}

/** A task's title opens its Properties: back beside the work if they were folded away, else over it. */
function showTaskProperties() {
  if (!panelWide.matches) {
    openPanelSheet();
    return;
  }
  if (panelState.folded && !$('app').classList.contains('side-open')) foldPanel(false);
}

/* ── A file over the page it was opened from (ADR-0043) ──────────────────── */

function fileLayerOpen() {
  return !$('files').hidden;
}

/** The page underneath stays as it was: its place, its unsent words and its side chats. */
function openFiles() {
  if (fileLayerOpen()) return;
  closePanelSheet(false);
  state.filesReturn = document.activeElement;
  const modal = matchMedia('(max-width: 760px)').matches;
  if (modal) { $('files').setAttribute('role', 'dialog'); $('files').setAttribute('aria-modal', 'true'); }
  $('files').hidden = false;
  $('app').classList.add('file-open');
  $('files-back').focus({ preventScroll: true });
}

/** `restore` returns focus to what opened the file, when that page is shown again. */
function closeFiles(restore = true) {
  if (!fileLayerOpen()) return;
  filesPlace.turn('');
  closePopover($('files-menu'));
  $('files').hidden = true;
  $('files').removeAttribute('role'); $('files').removeAttribute('aria-modal');
  $('app').classList.remove('file-open');
  state.fileViewer?.close();
  const back = state.filesReturn;
  state.filesReturn = null;
  if (restore && back?.isConnected && !back.closest('[hidden]')) back.focus({ preventScroll: true });
}

/** Each file opened over a page adds a step to history; ‹ takes all of them back at once. */
function fileEntryState() {
  const under = history.state?.bossFile;
  return { bossFile: under ? { depth: under.depth + 1, origin: under.origin } : { depth: 1, origin: true } };
}

function leaveFiles() {
  const entry = history.state?.bossFile;
  if (fileLayerOpen() && entry?.origin && entry.depth > 0) {
    history.go(-entry.depth);
    return;
  }
  closeFiles();
  showOverview();
  renderAll();
}

function onFilesKey(event) {
  if (!fileLayerOpen() || event.defaultPrevented || state.navigationOpen || !escapePressed(event)) return;
  // The menu over it goes first; the browser closes that itself.
  if (popoverOpen($('files-menu'))) return;
  event.preventDefault();
  leaveFiles();
}

/** Back to everything: out of a task, your Nodes, or your account. */
function showOverview(navigate = true) {
  // Tasks may have ended or been archived while another view was open.
  if ($('overview').hidden) scheduleHistory(0);
  state.task = null;
  clearTimeout(state.taskTimer);
  showView('overview');
  const saved = history.state?.bossScope;
  if (navigate !== false && (location.hash !== overviewHash()
      || saved?.node !== state.selected || saved?.project !== state.project || saved?.repository !== state.repository || searchedElse())) {
    history.pushState(overviewState(), '', overviewAddress());
  }
}

function overviewHash() {
  if (state.project !== null) return projectHash(state.selected, state.project);
  return state.selected !== null && state.repository === null ? `#leader=${enc(state.selected)}` : '';
}

function overviewAddress() {
  return overviewHash() || location.pathname + location.search;
}

function overviewState() {
  const search = state.search?.saved();
  return { bossScope: { user: state.me?.id, node: state.selected, project: state.project, repository: state.repository }, ...(search ? { bossSearch: search } : {}) };
}

/** Whether another search was made at this step of the history than the one that shows, or none. */
const searchedElse = () => JSON.stringify(history.state?.bossSearch ?? null) !== JSON.stringify(state.search?.saved() ?? null);

function restoreOverviewScope() {
  const scope = history.state?.bossScope;
  if (!scope || scope.user !== state.me?.id || scope.node !== null && typeof scope.node !== 'string') return false;
  selectNode(scope.node);
  state.project = typeof scope.project === 'string' ? scope.project : null;
  state.repository = typeof scope.repository === 'string' ? scope.repository : null;
  // A conversation opened from a search is not the search: Back from it is.
  if (isListHash(location.hash)) state.search?.take(history.state.bossSearch);
  return true;
}

const taskHash = (node, sessionId) => `#task=${enc(node)}/${enc(sessionId)}`;
const serverHash = (node) => `#server=${enc(node)}`;

/** Opens, or closes, whatever view the address names: a reload, or Back and Forward. */
function followHash() {
  if (location.hash.startsWith('#files=')) {
    const route = new URLSearchParams(location.hash.slice(1));
    const node = route.get('files');
    const path = route.get('path');
    const line = Number(route.get('line')) || null;
    const anchor = route.get('anchor');
    // An address opened as it is has nothing of its own under it: ‹ leads to the list.
    if (!history.state?.bossFile) history.replaceState({ ...history.state, bossFile: { depth: 0, origin: false } }, '');
    if (node && !state.fileViewer?.matches(node, path, line, anchor)) void state.fileViewer?.open(node, path, line, false, 'auto', { anchor });
    return;
  }
  closeFiles();
  const project = readProjectRoute(location.hash);
  if (project) {
    if ($('overview').hidden || state.selected !== project.node || state.project !== project.project || searchedElse()) openProject(project.node, project.project, false);
    return;
  }
  if (location.hash.startsWith('#leader=')) {
    const node = location.hash.slice('#leader='.length);
    if (NODE_NAME.test(node)) {
      if ($('overview').hidden || state.selected !== node || state.project !== null || state.repository !== null || searchedElse()) openLeader(node, false);
      return;
    }
  }
  if (location.hash in PANELS) {
    const name = PANELS[location.hash];
    if (name === 'search' && $(name).hidden) restoreOverviewScope();
    // The list has the form, Activity and the search on it where there is room for them.
    if (!PHONE_PAGES.includes(name) || state.phone?.on) {
      if ($(name).hidden || name === 'activity' && !$('overview').hidden) openPanel(name);
      return;
    }
    history.replaceState(overviewState(), '', overviewAddress());
  }
  const server = SERVER_HASH.exec(location.hash);
  if (server) {
    const node = decodeURIComponent(server[1]);
    if ($('server').hidden || serverReader.state.node !== node) openServer(node);
    return;
  }
  const agents = AGENTS_HASH.exec(location.hash);
  if (agents) {
    const node = decodeURIComponent(agents[1]);
    if ($('agents').hidden || agentsView.node !== node) openAgents(node, false);
    return;
  }
  const shell = SHELL_HASH.exec(location.hash);
  if (shell) {
    const node = decodeURIComponent(shell[1]);
    const current = state.shellViews?.current;
    if ($('shell').hidden || current?.node !== node || current?.shellId !== shell[2]) void openShell(node, shell[2], false);
    return;
  }
  const match = TASK_HASH.exec(location.hash);
  if (!match) {
    const previousNode = state.selected;
    if (location.hash.startsWith('#card-')) selectNode(null);
    else if (!restoreOverviewScope() && state.project !== null) selectNode(state.selected);
    showOverview(false);
    renderAll();
    history.replaceState(overviewState(), '');
    if (previousNode !== state.selected) void loadHistory();
    return;
  }
  const [node, sessionId] = [decodeURIComponent(match[1]), decodeURIComponent(match[2])];
  if ($('task').hidden || state.task?.node !== node || state.task?.session_id !== sessionId) openTask(node, sessionId);
}

const sessionSettingsEditor = createSettingsEditor({ root: $('task-composer'), api, t,
  context: () => ({ task: state.task, session: taskSession(), online: state.task && nodeOnline(state.task.node) }),
  missing: (key) => t(missingFeatureKey(state.nodes, state.task?.node, key)),
  brief: () => !!state.phone?.on,
  changed: () => { renderTaskPlanning(); renderSendButton(); },
  saved: (settings) => {
    const task = state.task;
    if (!task) return;
    if ((taskSession()?.settings_revision ?? 0) > settings.revision) return;
    const current = taskSession();
    const progressed = current?.settings_revision === settings.revision && ['working', 'parked'].includes(sessionRuntimeState(current));
    const next = progressed ? { ...settings.session, ...current, configured_model: settings.session.configured_model,
      reasoning_effort: settings.session.reasoning_effort, work_mode: settings.session.work_mode, mode: settings.session.mode } : settings.session;
    task.session = { ...mergeSessionSnapshot(current, next), node: task.node };
    for (const session of state.sessions) if (session.node === task.node && session.session_id === task.session_id) Object.assign(session, mergeSessionSnapshot(session, next));
    renderTask();
  },
});

/**
 * Side chats beside a task (ADR-0027). On a phone the panel is the whole screen, a
 * modal: the page under it is inert until it closes, as the navigation drawer is.
 */
function setSideModal(open) {
  if (open) closePanelSheet(false);
  const panel = $('task-side');
  const modal = open && phoneWide.matches;
  $('app').classList.toggle('side-open', open);
  document.body.classList.toggle('side-modal', modal);
  if (modal) { panel.setAttribute('role', 'dialog'); panel.setAttribute('aria-modal', 'true'); }
  else { panel.removeAttribute('role'); panel.removeAttribute('aria-modal'); }
  if (modal) state.layers?.opened('side', () => state.sideChats.close());
  else state.layers?.closed('side');
  // The announcer stays live: what arrives while the panel is open is still read out.
  for (const child of $('app').children) {
    if (child !== panel && child.id !== 'announcer') child.inert = modal ||
      (child === $('navigation') && !phoneWide.matches && $('app').classList.contains('workspace-folded'));
  }
}
// Each side chat's files, and a new one's, go to its task's Leader as they are chosen (ADR-0035).
const sideTray = createAttachmentTray({ list: $('task-side-attachments'), t, icon, upload: uploadAttachment, changed: () => state.sideChats?.schedule() });
state.sideChats = createSideChats({
  root: $('task-side'), toggle: $('task-side-open'), count: $('task-side-count'), api, t, errorText, announce, icon,
  tray: sideTray,
  messageRow: (line, agent, context) => messageRow(line, agent, context),
  messageFacts: (line, agent, context) => messageFacts(line, agent, context.node, context.session?.cwd),
  renderState: renderSessionState,
  agentName: agentLabel,
  context: () => ({
    task: state.task, session: taskSession(), online: !!state.task && nodeOnline(state.task.node),
    sessions: state.sessions, activity: state.activity, mine: state.mine,
  }),
  newId: newSubmissionId,
  docked: () => renderApprovals(),
  modal: { set: setSideModal, covers: () => phoneWide.matches },
  timeOf: (at) => timeOf(at),
  lines: (all) => state.phone?.lines(all) ?? all,
  // An answer goes to the task's box, after what is there, for the Operator to edit and send.
  bringBack: (text) => {
    const box = $('task-text');
    const quoted = text.trim().split('\n').map((line) => (line ? `> ${line}` : '>')).join('\n');
    box.value = box.value.trim() ? `${box.value.replace(/\s+$/, '')}\n\n${quoted}\n\n` : `${quoted}\n\n`;
    composerChanged();
    renderSendButton();
    box.focus({ preventScroll: true });
    box.setSelectionRange?.(box.value.length, box.value.length);
  },
});
phoneWide.addEventListener('change', () => { if (state.sideChats.isOpen()) setSideModal(true); });

/** False when HQ gave no answer. */
async function loadTask() {
  const task = state.task;
  if (!task) return;
  const request = task.historyRequest = (task.historyRequest ?? 0) + 1;
  const revision = task.archiveRevision ?? 0;
  const [heard, read] = [task.heard, state.listsRead];
  const asked = Date.now();
  const { status, body } = await api('GET', `/api/v1/nodes/${enc(task.node)}/sessions/${enc(task.session_id)}/history`);
  const last = request === task.historyRequest;
  if (state.task !== task || request < (task.historyShown ?? 0) || !last && status !== 200 || revision !== (task.archiveRevision ?? 0)) return;
  if (status === 200) {
    task.historyShown = request;
    task.entries = body.entries;
    task.truncated = body.truncated;
    task.error = null;
    // What a lost link left of a reply is in the history by now, or comes whole when it ends.
    if (task.torn) task.draft = task.draft.slice(task.torn);
    task.torn = 0;
    // The history has it now, in the Node's own record.
    if (task.pending && body.entries.some((entry) => entry.kind === 'prompt' && entry.at >= task.pending.at - 60_000 && entry.text === task.pending.text)) {
      task.pending = null;
    }
    // While work goes on, the next question is out before a slow answer is here. Its lines show all the same, or none ever would; what it says of the Intern may be old by now.
    if (!last && task.historyLoaded) return renderTask();
    task.historyLoaded = true;
    task.session = { ...body.session, node: task.node };
    // The Leader's own word on this Intern: the list has it too, unless it has heard or read something since.
    const row = state.sessions.find((session) => session.node === task.node && session.session_id === task.session_id);
    const newer = !!row && heard === task.heard && read === state.listsRead;
    if (newer) {
      const before = row.state;
      Object.assign(row, mergeSessionSnapshot(row, task.session));
      if (row.state !== before) {
        renderNodes();
        renderSessions();
      }
    }
    task.promptOptions = body.prompt_options === true;
    task.promptSettings = body.prompt_settings === true;
    task.settingsSupported = body.session_settings === true;
    task.sideChats = body.side_chats === true;
    // An older Node keeps no files for a message, and the box offers none (ADR-0035).
    task.attachmentsSupported = body.attachments === true;
    task.attachmentLimit = body.attachment_limit;
    // Nor starts a side chat with them (ADR-0038).
    task.sessionAttachments = body.session_attachments === true;
    // An older Node names no pull requests, and the task shows no GitHub row (ADR-0030).
    task.pullRequestsSupported = body.pull_requests === true;
    if (!task.pullRequestsSupported) task.pullRequests = null;
    // An older Node sends counts alone; its Properties say it needs updating (ADR-0031).
    task.backgroundDetails = body.background_details === true;
    // A Node that keeps no activity says nothing, and what the stream showed stands.
    if ('activity' in body) seedActivity(state.activity, task.node, task.session_id, body.activity, asked);
  } else if (status !== 0 || !task.historyLoaded) {
    // A lost link takes nothing from a conversation already here, and the page says that it is lost.
    task.error = status === 404 ? t('web.task.notFound', { node: task.node }) : errorText(status, body);
  }
  renderTask();
  if (status === 200 && last) void markTaskRead();
  if (status === 200 && task.pullRequestsSupported) void loadPullRequests(task);
  return status !== 0;
}

/**
 * The pull requests a task names and their state on GitHub, asked again whenever its
 * history is. Opening the task reads states anew; later asks only add the ones it names since.
 */
async function loadPullRequests(task) {
  const request = task.pullRequestsRequest = (task.pullRequestsRequest ?? 0) + 1;
  const refresh = !task.pullRequestsRefreshed;
  task.pullRequestsRefreshed = true;
  const { status, body } = await api('GET', `/api/v1/nodes/${enc(task.node)}/sessions/${enc(task.session_id)}/pull-requests${refresh ? '?refresh=1' : ''}`);
  if (state.task !== task || request !== task.pullRequestsRequest) return;
  if (status !== 200 || !Array.isArray(body?.pull_requests)) {
    // What was shown stays; the next ask reads the states again.
    if (refresh) task.pullRequestsRefreshed = false;
    return;
  }
  task.pullRequests = { list: body.pull_requests, error: typeof body.error === 'string' ? body.error : null };
  renderTask();
}

/** A receipt belongs to the rendered history, never a newer result in the live list. */
async function markTaskRead() {
  const task = state.task;
  const resultId = task?.session?.unread_result;
  if (!resultId || task.error || document.hidden || $('task').hidden || task.reading
    || (task.readRetryAt ?? 0) > Date.now()) return;
  task.reading = true;
  task.readRetryAt = Date.now() + 5_000;
  try {
    const { status, body } = await api('POST', `/api/v1/nodes/${enc(task.node)}/sessions/${enc(task.session_id)}/read`, { result_id: resultId });
    if (status !== 200) return;
    task.readRetryAt = 0;
    if (body.read) applyReadReceipt(task.node, task.session_id, resultId);
    else if (state.task === task) void loadTask();
    scheduleRefresh();
    scheduleOverview(true);
  } finally {
    task.reading = false;
  }
}

function applyReadReceipt(node, sessionId, resultId) {
  for (const session of [...state.sessions, ...state.history, state.task?.session]) {
    if (!session || session.node !== node || session.session_id !== sessionId || session.unread_result !== resultId) continue;
    session.unread_result = null;
    if (!session.parked_on?.length && !session.waiting_on?.length) session.state = sessionRuntimeState(session);
  }
  renderNodes();
  renderApprovals();
  renderSessions();
  renderTaskHead();
}

/** Something happened in the open task. The draft grows in place; the rest is read again. */
function onTaskEvent(node, event) {
  if (event.type === 'session.background') {
    for (const session of state.sessions) if (session.node === node && session.session_id === event.session_id && (!session.background || session.background.observed_at <= event.background.observed_at)) session.background = event.background;
    if (state.task?.session && state.task.node === node && state.task.session_id === event.session_id && (!state.task.session.background || state.task.session.background.observed_at <= event.background.observed_at)) {
      state.task.session.background = event.background; renderTask();
    }
    return;
  }
  if (event.type === 'session.settings.updated') { sessionSettingsEditor.receive(node, event); return; }
  if (event.type === 'session.recovery') {
    for (const session of state.sessions) if (session.node === node && session.session_id === event.session_id) Object.assign(session, mergeSessionSnapshot(session, event.session));
    if (state.task?.node === node && state.task.session_id === event.session_id) { state.task.session = mergeSessionSnapshot(state.task.session, event.session); renderTask(); }
  }
  const task = state.task;
  if (!task || node !== task.node || event.session_id !== task.session_id) return;
  if (event.type === 'turn.activity') {
    scheduleActivity();
    return;
  }
  if (event.type === 'turn.delta') {
    task.draft += event.text;
    if (!state.taskFrame) {
      state.taskFrame = requestAnimationFrame(() => {
        state.taskFrame = 0;
        renderTask();
      });
    }
    return;
  }
  if (event.type === 'turn.output' || event.type === 'turn.completed' || event.type === 'session.exited') {
    task.draft = '';
    task.torn = 0;
  }
  if (!changesHistory(event)) return;
  clearTimeout(state.taskTimer);
  state.taskTimer = setTimeout(() => void loadTask(), 200);
}

/** The task as the Hub sees it now, else as its history last said, else as HQ remembers a pinned one. */
function taskSession() {
  const task = state.task;
  if (!task) return null;
  return state.sessions.find((session) => session.node === task.node && session.session_id === task.session_id) ?? task.session
    ?? state.pins?.get(keyOf(task)) ?? null;
}

function renderTaskHead() {
  const task = state.task;
  if (!task) return;
  const session = taskSession();
  const online = nodeOnline(task.node);
  state.taskSkills?.setContext(session ? { node: task.node, agent: session.agent, cwd: session.cwd } : null);
  state.sideChats?.render();
  if (session && task.skillDraft) { state.taskSkills?.restore(task.skillDraft); task.skillDraft = null; }
  let inputPanel = $('task-input-control');
  if (!inputPanel) { inputPanel = el('div', { id: 'task-input-control', class: 'note' }); $('task-composer').before(inputPanel); }
  inputPanel.replaceChildren();
  inputPanel.hidden = !session?.input_control;
  if (session?.input_control) {
    const control = session.input_control;
    inputPanel.append(el('p', {}, t(control.owner === 'terminal' ? 'terminal.ownerTerminal' : 'terminal.ownerRemote')));
    if (control.attention) inputPanel.append(el('p', {}, t('terminal.attention')));
    if (control.owner === 'terminal' && !isArchived(session)) inputPanel.append(el('button', {
      type: 'button', disabled: !online || task.switchingInput,
      on: { click: async () => {
        task.switchingInput = true; renderTaskHead();
        try {
          const result = await api('POST', `/api/v1/nodes/${enc(task.node)}/sessions/${enc(task.session_id)}/input`, { owner: 'remote', generation: control.generation });
          if (state.task !== task) return;
          if (result.status >= 400 || result.status === 0) setResult($('task-result'), 'error', errorText(result.status, result.body));
          if (result.body?.input_control) { session.input_control = result.body.input_control; session.controls = { ...session.controls, prompt: true }; }
          await loadTask();
        } finally { task.switchingInput = false; renderTaskHead(); }
      } },
    }, t('terminal.takeRemote')));
  }
  sessionSettingsEditor.render();
  $('task-files').disabled = !online;
  $('task-project').textContent = session ? projectDisplayName(session.project, session.cwd) : '';
  $('task-project').title = t('web.newTask.project');
  $('task-title').textContent = sessionTitle(session ?? { session_id: task.session_id });
  $('task-title').title = `${$('task-title').textContent}\n${session?.cwd ?? ''}\n${task.session_id}`;
  const background = backgroundView(session, task.backgroundDetails !== false);
  renderSessionState($('task-state'), session);
  // A phone's bar says the state under the task's title; it is drawn again only when that changes.
  const pinned = pinState(session);
  const crumbFacts = JSON.stringify([$('task-state').className, $('task-state').textContent, $('task-project').textContent, pinned]);
  if (crumbFacts !== state.crumbFacts) {
    state.crumbFacts = crumbFacts;
    renderCrumbs();
  }
  // The state names the background work; it leads to the list of it, when there is one.
  $('task-state').classList.toggle('session-state-link', !!background);
  if (background) { $('task-state').setAttribute('role', 'button'); $('task-state').tabIndex = 0; }
  else { $('task-state').removeAttribute('role'); $('task-state').removeAttribute('tabindex'); }
  const facts = sessionFacts(task.node, session);
  const work = [...pullRequestFacts(task.node, task.pullRequests), ...backgroundFacts(task.node, background, task.backgroundOpen ??= new Set())];
  clear($('task-meta'));
  $('task-meta').append(...(state.phone?.facts(task, session, facts, work) ?? [...facts, ...work]));
  $('task-stop').hidden = !(session && sessionActions(session, online).stop);
  $('task-pin').hidden = pinned === null;
  $('task-pin').classList.toggle('is-pinned', pinned === true);
  $('task-pin-label').textContent = t(pinned ? 'web.pins.unpin' : 'web.pins.pin');
  const unpinnable = session && pinFailed(session, 'task');
  setResult($('task-pin-result'), 'error', unpinnable?.text);
  const archived = session && isArchived(session);
  const archive = $('task-archive');
  archive.hidden = !session;
  $('task-archive-label').textContent = t(archived ? 'web.archive.restore' : 'web.archive.action');
  archive.disabled = !session || !online || state.archiving.has(keyOf(session)) || (!archived && !canArchive(session, online));
  archive.title = session && !archived && !canArchive(session) ? t('notice.sessionArchiveBusy') : '';

  const note = [];
  if (unpinnable) note.push({ tone: 'warn', text: unpinnable.text });
  if (archived) note.push({ tone: '', text: t(session.archive_reason === 'empty' ? 'web.archive.empty' : 'web.archive.marked') });
  if (task.error) note.push({ tone: 'warn', text: task.error });
  else if (session && !archived) {
    if (!canContinue(session) && !session.plan_confirmation) note.push({ tone: '', text: t(promptUnavailableKey(session)) });
    if (online && session.state !== 'exited') {
      if (!sessionControls(session).interrupt) note.push({ tone: '', text: t('notice.stopUnavailable') });
      if (!sessionControls(session).kill) note.push({ tone: '', text: t('notice.killUnavailable') });
    }
  }
  if (!online) note.push({ tone: 'warn', text: t('web.task.offline', { node: task.node }) });
  if (task.truncated) note.push({ tone: '', text: t('web.task.truncated') });
  $('task-note').hidden = note.length === 0;
  $('task-note').className = `note ${note.some((line) => line.tone === 'warn') ? 'warn' : ''}`;
  $('task-note').textContent = note.map((line) => line.text).join(' ');

  let recoveryPanel = $('task-recovery');
  if (!recoveryPanel) { recoveryPanel = el('div', { id: 'task-recovery', class: 'note warn' }); $('task-composer').before(recoveryPanel); }
  recoveryPanel.replaceChildren(); recoveryPanel.hidden = !session?.recovery;
  if (session?.recovery) {
    const recovery = session.recovery;
    // An agent that never started has left nothing to check or to run twice.
    const interrupted = recovery.reason !== 'start_failed';
    recoveryPanel.append(el('p', {}, t(`recovery.${recovery.status}`)), el('p', {}, t(recovery.reason.startsWith('skills.') ? recovery.reason : `recovery.${recovery.reason}`)));
    if (recovery.status !== 'recovering') {
      if (interrupted) recoveryPanel.append(el('p', {}, t('recovery.explanation')));
      for (const action of recovery.reason === 'native_turn_interrupted' ? ['cancel'] : ['continue', 'cancel']) recoveryPanel.append(el('button', { type: 'button', disabled: !online, on: { click: async () => {
        if (action === 'continue' && interrupted && !confirm(t('recovery.confirm'))) return;
        const result = await api('POST', `/api/v1/nodes/${enc(task.node)}/sessions/${enc(task.session_id)}/recovery`, { recovery_id: recovery.recovery_id, action });
        if (result.status >= 400 || result.status === 0) setResult($('task-result'), 'error', errorText(result.status, result.body));
        else void loadTask();
      } } }, t(`recovery.${action}`)));
    }
  }

  const composer = $('task-composer');
  const planning = session?.plan_confirmation;
  composer.hidden = !session || (!canContinue(session) && !planning && !session.input_control) || archived;
  $('task-text').disabled = !taskSendable(session, online);
  // A finished task is not closed to the Operator: a message picks it up again.
  const finished = session && (session.state === 'exited' || isCold(session));
  $('task-text').placeholder = planning ? t('plan.feedbackPlaceholder') : t(finished ? 'web.task.placeholderResume' : 'web.task.placeholder');
  $('task-attach').hidden = !attachmentsAvailable();
  $('task-attach').title = t('attachments.attach');
  state.taskSkills?.render();
  renderSendButton();
}

/** Whether words written now can go to this task: a message, or feedback on its plan. */
function taskSendable(session, online) {
  const planning = session?.plan_confirmation;
  return session != null && (planning ? online && planning.capabilities.feedback && !state.planRequests.has(planning.plan_id) : canContinue(session, online));
}

/**
 * One round button at the box's corner: Send, or, while the agent works and nothing
 * is written, Stop. Typing turns it back to Send; Enter never stops anything.
 */
function renderSendButton() {
  const task = state.task;
  if (!task) return;
  const session = taskSession();
  const online = nodeOnline(task.node);
  const files = state.attachments?.items.length ?? 0;
  const stop = !!session && !session.plan_confirmation && sessionActions(session, online).stop && $('task-text').value.trim() === '' && files === 0;
  const key = stop ? 'web.sessions.stop' : 'web.task.send';
  const button = $('task-send');
  button.dataset.action = stop ? 'stop' : 'send';
  $('task-send-label').dataset.i18n = key;
  $('task-send-label').textContent = t(key);
  button.title = t(key);
  // A message waits for its files: each must be on the Leader before it goes.
  button.disabled = stop ? state.steering.get(keyOf(session))?.busy === true : !taskSendable(session, online) || task.sending === true || (files > 0 && state.attachments.blocking());
}

function draftKey(task) {
  return `${DRAFT_KEY}:${state.me?.id ?? ''}:${domKey(task)}`;
}

/** After the words in the box change: keep them for this tab, and fit the box to them. */
function composerChanged() {
  const text = $('task-text');
  if (state.task) {
    try {
      if (text.value === '') tabStorage().removeItem(draftKey(state.task));
      else {
        const skill = state.taskSkills?.snapshot() ?? state.task.skillDraft;
        tabStorage().setItem(draftKey(state.task), skill ? JSON.stringify({ bossSkillDraft: 1, text: text.value, skill }) : text.value);
      }
    } catch {
      // A full or refused store keeps the words on screen only.
    }
  }
  fitToText(text);
  state.phone?.rest();
}

function renderTaskPlanning() {
  const task = state.task;
  if (!task) return;
  const session = taskSession();
  const available = session?.origin === 'daemon' && ['codex', 'claude'].includes(session.agent) && canContinue(session);
  const idle = available && ['settled', 'exited'].includes(sessionRuntimeState(session)) && !session.parked_on?.length;
  const enabled = idle && nodeOnline(task.node) && !task.sending && !task.pending && task.promptOptions;
  $('task-mode-field').hidden = !available;
  $('task-mode').disabled = !enabled;
  const selected = task.nextMode ?? conversationMode(session);
  $('task-mode').value = selected;
  const hint = $('task-mode-hint');
  const busy = available && task.promptOptions !== false && !idle;
  // Why the chip is grey is said when it is pressed, not under the box all the while it is (ADR-0045).
  $('task-mode-field').title = busy ? t('notice.sessionModeBusy') : '';
  if (!busy) task.modeBusyShown = false;
  // Until the task's history arrives, nothing says whether the Node can switch modes.
  hint.textContent = !available ? '' : task.promptOptions === false ? t(missingFeatureKey(state.nodes, task.node, 'web.task.modeUnsupported'))
    : busy && task.modeBusyShown ? t('notice.sessionModeBusy') : '';
  hint.hidden = !hint.textContent;
  const confirmation = session?.plan_confirmation;
  if (confirmation) {
    $('task-mode-field').hidden = true;
    $('task-mode-hint').hidden = false;
    $('task-mode-hint').textContent = confirmation.state === 'editing' ? t('plan.editing') : confirmation.state === 'submitting' ? t('plan.sent') : t('plan.ready');
    $('task-plan').hidden = confirmation.state !== 'pending';
    $('task-implement').disabled = !nodeOnline(task.node) || !confirmation.capabilities.execute || state.planRequests.has(confirmation.plan_id);
    $('task-keep-planning').disabled = !nodeOnline(task.node) || !confirmation.capabilities.feedback || state.planRequests.has(confirmation.plan_id);
    return;
  }
  $('task-plan').hidden = true;
  $('task-implement').disabled = true;
  $('task-keep-planning').disabled = true;
}

/** Pressed while it is grey, the Mode chip says why, for a moment. */
function showModeBusy() {
  const task = state.task;
  if (!task || !$('task-mode-field').title) return;
  task.modeBusyShown = true;
  renderTaskPlanning();
  clearTimeout(state.modeBusyTimer);
  state.modeBusyTimer = setTimeout(() => {
    if (state.task !== task) return;
    task.modeBusyShown = false;
    renderTaskPlanning();
  }, 6000);
}

/** The agent's mark and name over its words. */
function speaker(agent, ...after) {
  return el('div', { class: 'who' }, el('span', { class: 'avatar' }, icon('bot')), el('span', { class: 'name' }, agent), ...after);
}

/** Copies a message's own words, as they were written, not as they are shown. */
function copyButton(text, labelKey = 'web.task.copyMessage', onResult = null) {
  const label = t(labelKey);
  const button = el('button', { type: 'button', class: 'ghost icon-button copy-message', title: label, 'aria-label': label }, icon('copy'));
  button.addEventListener('click', async () => {
    let copied = false;
    try {
      await navigator.clipboard.writeText(text);
      copied = true;
    } catch {
      // Plain HTTP has no clipboard: the words stay on screen to select.
    }
    const said = t(copied ? 'web.once.copied' : 'web.once.copyFailed');
    button.replaceChildren(icon(copied ? 'check' : 'copy'));
    button.title = said;
    announce(said);
    onResult?.(copied);
    setTimeout(() => {
      if (!button.isConnected) return;
      button.replaceChildren(icon('copy'));
      button.title = label;
    }, 1500);
  });
  return button;
}

/**
 * One line of the conversation. The Operator's own words sit right in a bubble; the
 * agent's under its name, as prose; anything else that happened is one quiet line.
 */
/**
 * Everything `messageRow` shows of a line: a row drawn from the same facts is kept as it
 * is (`drawRows`), so anything it comes to show must be named here, or it stays stale.
 */
function messageFacts(line, agent, node, cwd) {
  const leader = line.remedy ? state.nodes.find((entry) => entry.name === node) : null;
  return [line.role, line.text, line.at, line.time, line.took, line.tone, !!line.pending, line.attachments?.length ? JSON.stringify(line.attachments) : null, agent, node, cwd, document.documentElement.lang,
    line.remedy ? `${line.remedy.action}:${line.remedy.kind}:${!!(leader?.shell_supported && leader.shell_login)}` : null];
}

/** Each agent's own sign-in on a remote machine, for a Leader that cannot start it in a Terminal. */
const AGENT_LOGIN = { claude: 'claude auth login', codex: 'codex login --device-auth' };

function messageRow(line, agent, task) {
  if (line.role === 'day') return el('li', { class: 'day', 'data-line': line.key }, line.text);
  // On a phone the hour says it, under the day's name; the whole of it stays on the time itself.
  const time = () => el('span', { class: 'at', title: line.time ? timeOf(line.at) : null }, line.time ?? timeOf(line.at));
  if (line.role === 'event') {
    const mark = line.tone === 'error' ? 'octagon-x' : line.tone === 'attention' ? 'bell' : 'info';
    // A Leader whose Terminals cannot start a sign-in is told the command to run instead (ADR-0050).
    const node = line.remedy?.action === 'login' ? state.nodes.find((entry) => entry.name === task.node) : null;
    const typed = line.remedy?.action === 'login' && !(node?.shell_supported && node.shell_login);
    const text = typed ? t('web.agents.signInCommand', { agent: agentLabel(line.remedy.kind), command: AGENT_LOGIN[line.remedy.kind] ?? line.remedy.kind }) : line.text;
    const remedy = line.remedy && !typed ? el('button', { type: 'button', class: 'event-remedy', on: { click: () => agentRemedy(task.node, line.remedy) } },
      t(line.remedy.action === 'login' ? 'web.agents.signIn' : line.remedy.action === 'update' ? 'web.agents.update' : 'web.agents.install')) : null;
    return el('li', { class: `event tone-${line.tone}`, 'data-line': line.key },
      icon(mark), el('span', { class: 'event-text' }, text), ...(remedy ? [remedy] : []), time());
  }
  const meta = el('div', { class: 'message-meta' },
    line.pending || !line.text ? null : copyButton(line.text),
    line.pending ? el('span', { class: 'at' }, t('web.task.sending')) : time(),
    line.took ? el('span', { class: 'took' }, line.took) : null);
  if (line.role === 'you') {
    const files = line.attachments?.length
      ? attachmentCards(line.attachments, { doc: document, t, icon, node: task.node, at: line.at, thumbnails: state.thumbnails, open: (node, path) => state.fileViewer.open(node, path) })
      : null;
    return el('li', { class: `you${line.pending ? ' pending' : ''}`, 'data-line': line.key },
      el('span', { class: 'visually-hidden' }, t('web.task.you')), line.text ? el('div', { class: 'text' }, line.text) : null, files, meta);
  }
  return el('li', { class: 'agent', 'data-line': line.key },
    speaker(agent), agentBody(line.text, 'text', undefined, { node: task.node, cwd: task.session?.cwd }), meta);
}

function renderTask() {
  const task = state.task;
  if (!task) return;
  const list = $('task-lines');
  // Do not consume a bookmark on the placeholder render before history arrives.
  const at = task.historyLoaded && !$('task').hidden ? task.resumeAt : null;
  if (at) task.resumeAt = null;
  const another = list.dataset.task !== domKey(task);
  if (another) taskThread.follow();
  taskThread.keep(() => {
    // A focused button keeps its focus; in a row drawn again, the row's first button takes it.
    const focusedLine = list.contains(document.activeElement) ? document.activeElement.closest('li')?.dataset.line : undefined;
    renderTaskHead();
    renderTaskPlanning();
    renderArchiveOutcome();
    if (another) clear(list);
    list.dataset.task = domKey(task);
    const agent = agentLabel(taskSession()?.agent ?? 'agent');
    let lines = historyLines(task.entries, state.mine);
    if (task.pending) lines.push({ role: 'you', at: task.pending.at, text: task.pending.text, attachments: task.pending.attachments, pending: true, key: 'pending' });
    lines = state.phone?.lines(lines) ?? lines;
    // Only what changed is drawn again: while a reply streams in, that is the reply alone.
    const rows = lines.map((line) => ({ key: line.key, facts: messageFacts(line, agent, task.node, task.session?.cwd), draw: () => messageRow(line, agent, task) }));
    if (task.draft) {
      const draft = tail(task.draft, 20_000);
      rows.push({ key: 'draft', facts: [agent, draft, task.draft.length > 20_000, document.documentElement.lang], draw: () => el('li', { class: 'agent draft', 'data-line': 'draft' },
        speaker(agent, el('span', { class: 'at' }, t('web.feed.writing'))),
        agentBody(draft, 'text', task.draft.length > 20_000 ? task.draft : undefined)) });
    }
    drawRows(list, rows);
    renderActivity();
    sayEmpty('task-empty', 'web.task.empty', task.historyLoaded === true);
    // A conversation that cannot be read says why, above its box.
    $('task-empty').hidden = lines.length > 0 || task.draft !== '' || !!list.querySelector('li.doing') || (!task.historyLoaded && task.error !== null);
    if (focusedLine !== undefined && !list.contains(document.activeElement)) list.querySelector(`li[data-line="${CSS.escape(focusedLine)}"] button`)?.focus({ preventScroll: true });
  }, at);
  state.find?.redrawn(task.historyLoaded === true);
}

/** Looks for `words` in the open conversation; without any, the Boss writes them. */
function openFind(words = '') {
  state.bars?.expand();
  state.find.open(words);
  if (words) return;
  // Opened from the conversation's own page, it lies over the conversation: Back closes it.
  state.layers?.opened('find', () => state.find.close());
  $('find-text').focus({ preventScroll: true });
}

function scheduleActivity() {
  if (state.activityFrame) return;
  state.activityFrame = requestAnimationFrame(() => {
    state.activityFrame = 0;
    if (!state.task || $('task').hidden) return;
    taskThread.keep(() => {
      renderActivity();
      $('task-empty').hidden = true;
    });
  });
}

/**
 * What the agent is doing in the Turn in progress, at the newest end of the conversation:
 * one line with how many tool calls it has made and the newest, which opens to the calls
 * kept. Only while it works with nothing waiting on the Boss; replaced in place, since
 * tool calls arrive far more often than anything that changes the history.
 */
function renderActivity() {
  const task = state.task;
  const list = $('task-lines');
  const previous = list.querySelector('li.doing');
  // A tool call redraws the line; the toggle in it keeps its focus.
  const focused = !!previous?.contains(document.activeElement);
  previous?.remove();
  if (!task) return;
  const session = taskSession();
  const turn = activityOf(state.activity, task.node, task.session_id);
  if (!turn || turn.steps.length === 0 || !sessionAtWork(session)) return;
  const steps = turn.steps;
  const expandable = steps.length > 1;
  const expanded = expandable && task.activityExpanded === turn.turn_id;
  const shown = expanded ? steps : steps.slice(-1);
  const cwd = session.cwd ?? task.session?.cwd ?? null;
  const rows = shown.map((step, index) => {
    const line = activityStep(step.tool_name, step.tool_input, cwd);
    return el('li', { class: `step${index === shown.length - 1 ? ' current' : ''}`, title: line.title },
      icon.tool(step.tool_name, 'step-icon'),
      el('span', { class: 'tool' }, line.tool),
      el('span', { class: 'detail' }, line.detail),
      el('span', { class: 'at' }, new Date(step.at).toLocaleTimeString(document.documentElement.lang || undefined)));
  });
  const unkept = turn.count - steps.length;
  const head = [
    el('span', { class: 'live-dot', 'aria-hidden': 'true' }),
    el('span', { class: 'name' }, agentLabel(session.agent ?? 'agent')),
    el('span', { class: 'doing-count' }, t('web.task.working', { count: turn.count })),
  ];
  const node = el('li', { class: `doing${expanded ? ' expanded' : ''}`, 'data-line': 'doing' },
    expandable
      ? el('button', {
          type: 'button', class: 'ghost doing-head', 'aria-expanded': String(expanded),
          title: expanded ? t('web.task.fewerSteps') : t('web.task.earlierSteps', { count: steps.length - 1 }),
          on: { click: () => {
            task.activityExpanded = expanded ? null : turn.turn_id;
            renderActivity();
          } },
        }, ...head, icon('chevron-right'))
      : el('div', { class: 'doing-head' }, ...head),
    expanded && unkept > 0 ? el('p', { class: 'doing-more' }, t('web.task.unkeptSteps', { count: unkept })) : null,
    el('ol', { class: 'doing-steps', 'aria-label': t('web.task.activityLabel') }, rows));
  const draft = list.querySelector('li.draft');
  if (draft) draft.before(node);
  else list.append(node);
  if (focused) node.querySelector('button')?.focus({ preventScroll: true });
}

const timeOf = (at) => new Date(at).toLocaleString(document.documentElement.lang, { dateStyle: 'short', timeStyle: 'short' });

async function sendPrompt(event, implement = false) {
  event.preventDefault();
  const task = state.task;
  const session = taskSession();
  // `/btw` and `/side` ask in a side chat where its Node can fork one; elsewhere they stay the agent's.
  const side = implement ? null : parseSideChatCommand($('task-text').value);
  if (side && state.sideChats?.available()) {
    const text = $('task-text').value;
    // The box's files go with the question, where a new side chat takes them; else they stay.
    const files = side.question.trim() && attachmentsAvailable() && state.sideChats.startsWithFiles() ? state.attachments.items : [];
    if (files.length && state.attachments.blocking()) return;
    const key = draftKey(task);
    const taken = files.length ? state.attachments.take() : [];
    const started = await state.sideChats.start(side.question, taken);
    if (taken.length) {
      if (started) state.attachments.release(taken);
      else state.attachments.restore(taken, key);
    }
    if (started && $('task-text').value === text) {
      $('task-text').value = '';
      composerChanged();
    }
    return;
  }
  const skill = implement ? undefined : state.taskSkills?.selection();
  const skillDraft = implement ? null : state.taskSkills?.snapshot();
  if (session?.plan_confirmation) {
    const text = implement ? undefined : $('task-text').value;
    if (!implement && !text.trim()) return;
    const result = await respondToPlan(session, implement ? 'execute' : 'revise', text, skill);
    if (result?.status === 200 && !implement && state.task === task && $('task-text').value === text) {
      $('task-text').value = '';
      composerChanged();
    }
    return;
  }
  if (implement) return;
  const text = $('task-text').value;
  const files = attachmentsAvailable() ? state.attachments.items : [];
  if (!task || (text.trim() === '' && files.length === 0) || task.sending) return;
  if (files.length && state.attachments.blocking()) return;
  const settings = sessionSettingsEditor.selection();
  if (!settings) return;
  task.sending = true;
  const selected = task.nextMode;
  const overrides = { ...settings, ...promptModeOptions({ ...session, ...(settings.mode ? { mode: settings.mode } : {}) }, selected) };
  const attachments = files.map((file) => file.info.id);
  const retryIdentity = JSON.stringify([text, task.settingsDraft ?? null, selected ?? null, ...(skill ? [skill] : []), ...(attachments.length ? [attachments] : [])]);
  if (task.retryText !== retryIdentity || !task.submissionKey) {
    task.submissionKey = newSubmissionId();
    task.retryPayload = { text, ...overrides, ...(skill ? { skill } : {}), ...(attachments.length ? { attachments } : {}) };
  }
  task.retryText = retryIdentity;
  task.pending = { text, at: Date.now() + state.skew, attachments: files.map((file) => file.info) };
  $('task-text').value = '';
  const taken = files.length ? state.attachments.take() : [];
  composerChanged();
  setResult($('task-result'), '', '');
  // What was just sent is shown, wherever the conversation was scrolled to.
  if (task.resumeAt) {
    task.resumeAt = null;
    forgetTaskReading(task.node, task.session_id);
  }
  taskThread.follow();
  renderTask();
  const { status, body } = await api('POST', `/api/v1/nodes/${enc(task.node)}/sessions/${enc(task.session_id)}/prompt`, task.retryPayload, task.submissionKey);
  task.sending = false;
  if (state.task !== task) {
    if (status !== 200 && status !== 202) keepUnsent(task, text, skillDraft, taken, errorText(status, body));
    else if (taken.length) state.attachments.release(taken);
    return;
  }
  if (taken.length && (status === 200 || status === 202)) state.attachments.release(taken);
  if (status === 200) {
    task.submissionKey = null; task.retryText = null;
    task.nextMode = null;
    task.settingsDraft = null;
    void loadTask();
  } else if (status === 202) {
    task.submissionKey = null; task.retryText = null;
    task.nextMode = null; task.settingsDraft = null;
    setResult($('task-result'), 'info', t('web.task.sentPending'));
  } else {
    // A definite refusal may be retried after its cause is fixed; an uncertain
    // transport outcome retains its identity so it cannot execute twice.
    if (status >= 400 && status < 500) { task.submissionKey = null; task.retryText = null; }
    task.pending = null;
    const written = $('task-text').value;
    $('task-text').value = putBack(text, written);
    if (!written.trim()) state.taskSkills?.restore(skillDraft);
    composerChanged();
    if (taken.length) state.attachments.restore(taken);
    setResult($('task-result'), 'error', errorText(status, body));
  }
  renderTask();
}

/**
 * A message refused after the Boss left its task: its words and files wait in that task's
 * box, ahead of anything written there since, and the reason shows when it opens again.
 */
function keepUnsent(task, text, skillDraft, taken, error) {
  const key = draftKey(task);
  let written = '';
  let skill = null;
  try {
    written = tabStorage().getItem(key) ?? '';
    const draft = JSON.parse(written);
    if (draft?.bossSkillDraft === 1 && typeof draft.text === 'string') ({ text: written, skill } = draft);
  } catch { /* Plain words, or nothing kept. */ }
  const words = putBack(text, written);
  skill = written.trim() ? skill : skillDraft;
  try {
    tabStorage().setItem(key, skill ? JSON.stringify({ bossSkillDraft: 1, text: words, skill }) : words);
  } catch {
    // A refused store loses the words, as it would have lost the draft.
  }
  if (taken.length) state.attachments.restore(taken, key);
  state.unsent.set(key, error);
  // The same task opened again since is another object: its box takes the words now.
  if (state.task && draftKey(state.task) === key) {
    $('task-text').value = words;
    if (skill) state.taskSkills?.restore(skill);
    composerChanged();
    setResult($('task-result'), 'error', error);
    state.unsent.delete(key);
    renderTask();
  }
}

/* ── Activity ───────────────────────────────────────────────────────────── */

function addToFeed(frame) {
  reduceFeed(state.feed, withCategory(frame));
  scheduleFeed();
}

/**
 * HQ names each frame's category (ADR-0044); a line this page makes itself, or a frame an
 * older HQ kept, is named here by the same rule.
 */
function withCategory(frame) {
  if (frame.t === 'event' && frame.category === undefined) return { ...frame, category: notificationCategory(frame.event) };
  if (frame.t === 'node.status' && frame.category === undefined) return { ...frame, category: NODE_STATUS_CATEGORY };
  return frame;
}

/** Opens the switches of one category, from its label in Activity. */
function openCategory(category) {
  openPanel('notifications');
  notifications.focus(category);
}

function scheduleFeed() {
  if (state.feedFrame) return;
  state.feedFrame = requestAnimationFrame(() => {
    state.feedFrame = 0;
    renderFeed();
  });
}

/** A Session as the last list had it, which knows its Title where an event may not. */
function knownSession(node, sessionId) {
  return state.sessions.find((session) => session.node === node && session.session_id === sessionId);
}

function renderFeed() {
  const list = $('feed');
  const where = (node, sessionId) => {
    if (!sessionId) return node;
    const session = knownSession(node, sessionId);
    return `${node} · ${session ? sessionLabel(session) : t('common.unnamedSession', { id: shortSession(sessionId) })}`;
  };
  // What the User hid stays out, and so does anything with no category to show it by.
  const hidden = notifications.hiddenInActivity();
  const shown = (item) => !!item.category && !hidden.has(item.category) && visibleActivity(item);
  const kind = (category) => el('button', { type: 'button', class: 'chip kind', on: { click: () => openCategory(category) } }, t(`web.notifications.categories.${category}`));
  const language = document.documentElement.lang;
  const items = state.feed.items.filter(shown);
  // Newest first, with the one line of each task that is on its way among them (ADR-0052).
  const lines = [...items, ...[...state.feed.live.values()].filter(shown)].sort((a, b) => b.line - a.line).slice(0, 150);
  // Only a line that changed is drawn again: a reply streaming in, a line just arrived.
  if (!state.phone?.activity(lines)) drawRows(list, lines.map((item) => {
    const long = item.body?.length > 4000;
    // Words being written are read at their end, whole ones from their start.
    const text = !long ? item.body : item.writing ? tail(item.body, 4000) : `${item.body.slice(0, 4000)}…`;
    const heading = item.writing ? t('web.feed.writing') : item.title;
    const cwd = item.spoken ? state.sessions?.find((session) => session.node === item.node && session.session_id === item.session)?.cwd : undefined;
    const place = where(item.node, item.session);
    const key = `line:${item.line}`;
    return { key, facts: [item, place, cwd, language], draw: () => el(
      'li',
      { class: item.writing ? 'draft' : `tone-${item.tone ?? 'text'}`, 'data-line': key },
      el(
        'div',
        { class: 'line' },
        el('span', { class: 'at' }, new Date(item.at).toLocaleTimeString(language)),
        kind(item.category),
        el('span', { class: 'where' }, place),
        heading ? el('span', { class: 'title', title: heading }, ellipsise(heading, 300)) : null,
      ),
      !item.body ? null : item.spoken ? agentBody(text, 'body', long ? item.body : undefined, item.writing ? undefined : { node: item.node, cwd }) : el('p', { class: 'body', title: long ? item.body : undefined }, text),
    ) };
  }));
  sayEmpty('feed-empty', 'web.feed.empty', state.resume !== null);
  $('feed-empty').hidden = list.children.length > 0;
  // Words on the way are no news: only a line that stays lights the panel's button.
  notePanelFeed(items);
  state.phone?.heard();
}

function tail(text, max) {
  return text.length > max ? `…${text.slice(text.length - max)}` : text;
}

/* ── Your Nodes and your account ───────────────────────────────────────── */

/** `name` is one of the views `PANELS` gives an address. */
function openPanel(name) {
  state.task = null;
  clearTimeout(state.taskTimer);
  const hash = Object.keys(PANELS).find((key) => PANELS[key] === name);
  if (location.hash !== hash) history.pushState(overviewState(), '', hash);
  // These two are the whole account's, whichever Leader's or Project's list they were opened from.
  const everyone = name === 'new' || name === 'activity';
  const from = { node: state.selected, project: state.project };
  if (everyone) selectNode(null);
  showView(name);
  if (everyone) renderAll();
  if (name === 'new') return state.phone?.openNew(from);
  if (name === 'search') return openSearchPage();
  if (name === 'manage') renderManage();
  else if (name === 'assistant') {
    // The Secretary opens at its newest end, however often it is opened (ADR-0041).
    assistant.follow();
    assistant.render();
  } else if (name === 'todos') todos.render();
  else if (name === 'projects') renderProjects();
  else if (name === 'channels') renderChannels();
  else if (name === 'notifications') {
    notifications.state.focus = null;
    notifications.render();
  } else if (name === 'system') renderSystem();
  else if (name === 'settings') renderSendKeys();
  else if (name === 'help') renderHelp();
  else if (name === 'account') renderAccount();
  void readPage(name);
  // The view's title is the bar's; its own heading is where focus lands, read out but not shown.
  ($(name === 'activity' ? 'feed-title' : `${name}-title`) ?? $(name)).focus({ preventScroll: true });
}

/** What a page reads for itself: as it opens, and again with the link when HQ could not be asked for it then. */
const PAGE_READS = {
  assistant: () => [assistant.load(), todos.load()],
  todos: () => [todos.load()],
  projects: () => [loadOverview()],
  channels: () => [loadChannels()],
  notifications: () => [notifications.load()],
  settings: () => [loadSettings(), secretarySettings.load()],
  // What each app says of itself comes with the channels, and so does which are connected.
  help: () => [loadChannels()],
};

async function readPage(name) {
  const unheard = state.unheard;
  await Promise.all(PAGE_READS[name]?.() ?? []);
  state.unreadPage = unheard === state.unheard ? null : name;
}

/** The pages that read for themselves, and could not while HQ was out of reach. */
function readUnread() {
  if (state.unreadPage && !$(state.unreadPage).hidden) void readPage(state.unreadPage);
  if (!$('agents').hidden) void agentsView.load();
  if (!$('server').hidden && serverReader.state.error) void serverReader.refresh();
  if (statusReader.state.error) void statusReader.refresh();
  state.fileViewer?.again();
}

/* ── Settings HQ keeps for the User (ADR-0042) ─────────────────────────── */

/** Read each time Settings opens, which is how another device's change arrives. Unknown, the switch stays off-limits. */
async function loadSettings() {
  const request = ++state.settingsRequest;
  $('auto-update').disabled = true;
  const res = await api('GET', '/api/v1/settings');
  if (request !== state.settingsRequest) return;
  if (res.status !== 200) return setResult($('settings-result'), 'error', errorText(res.status, res.body));
  setResult($('settings-result'), null, '');
  $('auto-update').checked = res.body.auto_update_leaders === true;
  $('auto-update').disabled = false;
  takeAgentUpdates(res.body.agent_updates);
}

/** How the User's agents are kept updated (ADR-0050): Off, Reminder or Automatic. */
function takeAgentUpdates(mode) {
  state.agentUpdates = ['off', 'remind', 'auto'].includes(mode) ? mode : 'remind';
  $('agent-updates').value = state.agentUpdates;
  $('agent-updates').disabled = false;
  if (!$('manage').hidden) renderManage();
  if (!$('agents').hidden) agentsView.render();
}

async function saveAgentUpdates(mode) {
  const request = ++state.settingsRequest;
  $('agent-updates').disabled = true;
  const res = await api('PUT', '/api/v1/settings', { agent_updates: mode });
  if (request !== state.settingsRequest) return;
  if (res.status === 200) {
    setResult($('settings-result'), null, '');
    takeAgentUpdates(res.body.agent_updates);
  } else {
    setResult($('settings-result'), 'error', errorText(res.status, res.body));
    takeAgentUpdates(state.agentUpdates);
  }
}

async function saveAutoUpdate(on) {
  // A read already on its way may predate this change; its answer is no longer wanted.
  const request = ++state.settingsRequest;
  $('auto-update').disabled = true;
  const res = await api('PUT', '/api/v1/settings', { auto_update_leaders: on });
  if (request !== state.settingsRequest) return;
  $('auto-update').disabled = false;
  if (res.status === 200) {
    setResult($('settings-result'), null, '');
    $('auto-update').checked = res.body.auto_update_leaders === true;
  } else {
    setResult($('settings-result'), 'error', errorText(res.status, res.body));
    $('auto-update').checked = !on;
  }
}

/* ── A User's message channels ──────────────────────────────────────────── */

const channelScan = createChannelScanReader(
  (method, kind) => api(method, `/api/v1/channels/${enc(kind)}/scan`, method === 'GET' ? undefined : {}),
  () => {
    if ($('channels').hidden) return;
    const result = channelScan.state.channel;
    const previous = selectedChannel();
    if (result && previous?.definition.kind === result.definition.kind) {
      state.channels = state.channels.map((item) => item.definition.kind === result.definition.kind ? result : item);
      if (result.configured !== previous.configured) {
        renderChannels(false);
        return;
      }
    }
    renderChannelScan();
    renderChannelStatus();
  },
);

async function loadChannels(preserve = true) {
  if (state.channelBusy) return;
  const request = ++state.channelsRequest;
  if (!$('channels').hidden) setResult($('channels-result'), 'info', t('web.channels.loading'));
  const { status, body } = await api('GET', '/api/v1/channels');
  if (request !== state.channelsRequest) return;
  if (status !== 200) {
    setResult($('channels-result'), 'error', status === 404 ? t('web.channels.unavailable') : errorText(status, body));
    return;
  }
  state.channels = body.channels;
  state.channelsLoaded = true;
  if (!state.channels.some((channel) => channel.definition.kind === state.channelKind)) state.channelKind = state.channels[0]?.definition.kind ?? null;
  $('setup-tip').hidden = state.channels.some((channel) => channel.configured);
  setResult($('channels-result'), '', '');
  if (!$('channels').hidden) renderChannels(preserve);
  if (!$('help').hidden) renderHelp();
}

function selectedChannel() {
  return state.channels.find((channel) => channel.definition.kind === state.channelKind);
}

function channelDraft() {
  const form = $('channel-form');
  if (!form || form.dataset.kind !== state.channelKind) return null;
  return {
    values: Object.fromEntries([...form.querySelectorAll('[data-channel-field]')].map((input) => [input.dataset.channelField, input.value])),
    enabled: form.querySelector('.channel-enabled').checked,
    advancedOpen: form.querySelector('.channel-optional')?.open ?? false,
  };
}

function renderChannels(preserve = true) {
  const draft = preserve ? channelDraft() : null;
  const options = $('channel-options');
  clear(options);
  for (const channel of state.channels) {
    const { definition } = channel;
    options.append(el('button', {
      type: 'button',
      'data-kind': definition.kind,
      class: definition.kind === state.channelKind ? 'selected' : '',
      'aria-pressed': String(definition.kind === state.channelKind),
      disabled: state.channelBusy,
      on: { click: () => { state.channelKind = definition.kind; setResult($('channels-result'), '', ''); renderChannels(false); } },
    }, el('span', { class: 'channel-indicator', 'aria-hidden': 'true' }), el('span', {}, t(definition.nameKey)), el('span', { class: 'channel-phase' })));
  }
  const root = $('channel-editor');
  clear(root);
  const channel = selectedChannel();
  if (!channel) return;
  const { definition } = channel;
  root.append(
    el('section', { class: 'channel-step' },
      el('h3', {}, t('web.channels.scan.status')),
      el('div', { id: 'channel-status', class: 'channel-status', role: 'status' }),
    ),
  );
  const inputFor = (field) => {
    const value = draft?.values[field.name] ?? channel.values[field.name] ?? '';
    const input = field.options
      ? el('select', {}, field.options.map((option) => el('option', { value: option.value, selected: option.value === value }, t(option.labelKey))))
      : el('input', {
          type: field.secret ? 'password' : 'text',
          value: field.secret ? draft?.values[field.name] ?? '' : value,
          maxLength: field.secret ? 4096 : 512,
          autocomplete: field.secret ? 'new-password' : 'off', autocapitalize: 'none', spellcheck: false,
        });
    input.dataset.channelField = field.name;
    input.required = field.required === true && !(field.secret && channel.secretSet);
    return el('label', {},
      el('span', {}, t(field.labelKey)), input,
      field.secret && channel.secretSet ? el('span', { class: 'aside' }, t('web.channels.secretSaved')) : null,
      field.hintKey ? el('span', { class: 'aside' }, t(field.hintKey)) : null,
    );
  };
  const form = el('form', { id: 'channel-form', class: 'channel-form', noValidate: true, 'data-kind': definition.kind, on: { submit: (event) => { event.preventDefault(); void channelAction('save'); } } },
    el('fieldset', { class: 'channel-fields', disabled: state.channelBusy },
      el('legend', { class: 'visually-hidden' }, t('web.channels.credentials')),
      definition.fields.filter((field) => !field.advanced).map(inputFor),
      el('details', { class: 'channel-optional', open: draft?.advancedOpen },
        el('summary', {}, t('web.channels.advanced')),
        definition.fields.filter((field) => field.advanced).map(inputFor),
      ),
      el('label', { class: 'check' },
        el('input', { type: 'checkbox', class: 'channel-enabled', checked: draft?.enabled ?? (!channel.configured || channel.enabled) }),
        el('span', {}, t('web.channels.enabled')),
      ),
      el('div', { class: 'actions' },
        el('button', { type: 'submit', class: 'primary' }, t('web.channels.save')),
        el('button', { type: 'button', on: { click: () => void channelAction('test') } }, t('web.channels.test')),
      ),
    ),
  );
  const preparation = [
    el('section', { class: 'channel-step' },
      el('h3', {}, t('web.channels.before')),
      el('ol', {}, definition.before.map((key) => el('li', {}, t(key)))),
      /^https:\/\//.test(definition.consoleUrl)
        ? el('a', { href: definition.consoleUrl, target: '_blank', rel: 'noopener noreferrer' }, t('web.channels.console')) : null,
    ),
    el('section', { class: 'channel-step' }, el('h3', {}, t('web.channels.credentials')), form),
    el('section', { class: 'channel-step' },
      el('h3', {}, t('web.channels.after')),
      el('ol', {}, definition.after.map((key) => el('li', {}, t(key)))),
      el('p', { class: 'aside' }, t('web.channels.bindWindow')),
    ),
  ];
  if (definition.scan) {
    root.append(
      el('section', { id: 'channel-scan', class: 'channel-step channel-scan' }),
      el('details', { class: 'channel-manual', open: channel.configured && channelScan.state.scan?.status !== 'saved' },
        el('summary', {}, t('web.channels.scan.manual')),
        el('div', { class: 'channel-steps' }, preparation),
      ),
    );
  } else root.append(...preparation);
  if (channel.configured) root.append(
    el('details', { class: 'channel-remove' },
      el('summary', {}, t('web.channels.remove')),
      el('p', {}, t('web.channels.confirmRemove')),
      el('button', { type: 'button', class: 'danger', on: { click: () => void channelAction('remove') } }, t('web.channels.remove')),
    ),
  );
  renderChannelStatus();
  channelBusy(state.channelBusy);
  renderChannelScan();
  if (!$('channels').hidden) {
    if (definition.scan) void channelScan.open(definition.kind);
    else channelScan.close();
  }
}

function renderChannelScan() {
  const root = $('channel-scan');
  const channel = selectedChannel();
  if (!root || !channel) return;
  clear(root);
  const data = channelScan.state.kind === channel.definition.kind ? channelScan.state : null;
  const scan = data?.scan;
  const manual = $('channel-form')?.closest('.channel-manual');
  if (scan?.status === 'saved' && manual && manual.dataset.scan !== scan.id) {
    manual.open = false;
    manual.dataset.scan = scan.id;
  }
  root.hidden = channel.configured && !scan;
  if (root.hidden) return;
  const busy = state.channelBusy || data?.busy === true;
  root.append(el('h3', {}, t('web.channels.scan.title')));
  if (!channel.configured) root.append(el('p', {}, t('web.channels.scan.create', { channel: t(channel.definition.nameKey) })));
  const keys = {
    starting: 'web.channels.scan.starting', waiting: 'web.channels.scan.waiting',
    saving: 'web.channels.scan.saving', saved: 'web.channels.scan.saved',
    cancelled: 'web.channels.scan.cancelled', expired: 'web.channels.scan.expired',
    denied: 'web.channels.scan.denied', failed: 'web.channels.scan.failed',
  };
  if (scan) root.append(el('p', { class: scan.error ? 'note warn' : 'note', role: 'status' }, t(scan.error ?? keys[scan.status])));
  if (data?.error) root.append(el('p', { class: 'error', role: 'status' }, errorText(data.error.status, data.error.body)));
  if (scan?.status === 'waiting' && scan.qr) {
    const canvas = el('canvas', { class: 'channel-qr', role: 'img', 'aria-label': t('web.channels.scan.qrAlt') });
    if (drawQr(canvas, scan.qr)) root.append(canvas);
    if (/^https:\/\//.test(scan.verification_url ?? '')) {
      root.append(el('a', { href: scan.verification_url, target: '_blank', rel: 'noopener noreferrer' }, t('web.channels.scan.open')));
    }
  }
  if (scan?.status === 'saved') root.append(el('p', {}, t('web.channels.scan.verify')));
  const actions = el('div', { class: 'actions' });
  const active = ['starting', 'waiting', 'saving'].includes(scan?.status);
  if (!channel.configured && !active) actions.append(
    el('button', { type: 'button', class: 'primary', disabled: busy, on: { click: () => void channelScan.start() } },
      t(scan ? 'web.channels.scan.retry' : 'web.channels.scan.start')),
  );
  if (scan && ['starting', 'waiting'].includes(scan.status)) actions.append(
    el('button', { type: 'button', disabled: busy, on: { click: () => void channelScan.cancel() } }, t('web.channels.scan.cancel')),
  );
  if (data?.error) actions.append(
    el('button', { type: 'button', disabled: busy, on: { click: () => void channelScan.refresh() } }, t('web.history.refresh')),
  );
  root.append(actions);
  if (!channel.configured) root.append(el('p', { class: 'aside' }, t('web.channels.scan.approval')));
}

function renderChannelIndicators() {
  for (const button of $('channel-options').children) {
    const channel = state.channels.find((item) => item.definition.kind === button.dataset.kind);
    if (!channel) continue;
    const phase = channelState(channel);
    const label = [
      t(channel.definition.nameKey), t(phase.key),
      channel.configured && !channel.operator ? t('web.channels.unbound') : null,
      channel.error ? t(channel.error) : null,
    ].filter(Boolean).join(' · ');
    button.title = label;
    button.setAttribute('aria-label', label);
    button.querySelector('.channel-indicator').className = `channel-indicator ${phase.tone}`;
    // The light is not the only word for it.
    button.querySelector('.channel-phase').textContent = t(phase.key);
  }
}

function renderChannelStatus() {
  renderChannelIndicators();
  const root = $('channel-status');
  const channel = selectedChannel();
  if (!root || !channel) return;
  clear(root);
  const phase = channelState(channel);
  root.append(el('p', {}, el('span', { class: `pill ${phase.tone}` }, t(phase.key))));
  if (channel.identity) root.append(el('p', {}, t('web.channels.verified', { identity: channel.identity })));
  if (channel.error) root.append(el('p', { class: 'error' }, t(channel.error)));
  if (channel.operator) {
    root.append(el('p', {}, t('web.channels.bound', { id: channel.operator })));
    if (channel.pinned) root.append(el('p', { class: 'aside' }, t('web.channels.pinned')));
    else root.append(el('button', { type: 'button', disabled: state.channelBusy, on: { click: () => void channelAction('pin') } }, t('web.channels.pin')));
  } else if (channel.configured) root.append(el('p', { class: 'aside' }, t('web.channels.unbound')));
  if (channel.configured) root.append(el('div', { class: 'actions' },
    el('button', { type: 'button', disabled: state.channelBusy, on: { click: () => void loadChannels() } }, t('web.history.refresh')),
    el('button', { type: 'button', disabled: state.channelBusy, on: { click: () => void channelAction('reconnect') } }, t('web.channels.reconnect')),
  ));
}

function channelBusy(busy) {
  state.channelBusy = busy;
  $('channels-refresh').disabled = busy;
  for (const button of document.querySelectorAll('#channel-options button, #channel-editor button')) button.disabled = busy;
  const fields = $('channel-editor').querySelector('fieldset');
  if (fields) fields.disabled = busy;
}

async function channelAction(action) {
  if (state.channelBusy) return;
  const channel = selectedChannel();
  if (!channel) return;
  const path = `/api/v1/channels/${enc(channel.definition.kind)}`;
  const captured = channelDraft();
  const edited = captured && Object.entries(captured.values).some(([name, value]) => {
    const field = channel.definition.fields.find((item) => item.name === name);
    return field.secret ? value.trim() !== '' : value.trim() !== (channel.values[name] ?? '');
  });
  const disabling = action === 'save' && channel.configured && captured && !captured.enabled && !edited;
  if (!disabling && (action === 'save' || action === 'test') && !$('channel-form').reportValidity()) return;
  const draft = disabling ? { enabled: false } : captured ? { values: captured.values, enabled: captured.enabled } : {};
  const request = action === 'test' ? ['POST', `${path}/test`, draft]
    : action === 'reconnect' ? ['POST', `${path}/reconnect`, {}]
    : action === 'remove' ? ['DELETE', path]
    : ['PUT', path, action === 'pin' ? { values: { [channel.definition.bindingField]: channel.operator }, enabled: channel.enabled } : draft];
  channelBusy(true);
  if (action !== 'test') channelScan.close();
  // Invalidate a GET already in flight, so it cannot restore settings from before this save.
  state.channelsRequest++;
  setResult($('channels-result'), 'info', t(action === 'test' ? 'web.channels.testing' : 'web.channels.saving'));
  try {
    const { status, body } = await api(...request);
    if (status !== 200 && status !== 204) {
      setResult($('channels-result'), 'error', status === 404 && !body?.error?.key ? t('web.channels.unavailable') : errorText(status, body));
      return;
    }
    if (action === 'test') {
      setResult($('channels-result'), 'ok', t('web.channels.verified', { identity: body.identity }));
      return;
    }
    if (body?.channel) {
      state.channels = state.channels.map((item) => item.definition.kind === channel.definition.kind ? body.channel : item);
      renderChannels(false);
      setResult($('channels-result'), body.channel.error ? 'error' : 'ok',
        body.channel.error ? t(body.channel.error) : t(body.channel.enabled ? 'web.channels.saved' : 'web.channels.savedDisabled'));
    } else {
      const updated = await api('GET', '/api/v1/channels');
      if (updated.status === 200) state.channels = updated.body.channels;
      renderChannels(false);
      setResult($('channels-result'), 'ok', t('web.channels.removed'));
      // Its settings were what was on the screen: the channel starts anew.
      reveal($('channels'), 'start');
    }
    $('setup-tip').hidden = state.channels.some((item) => item.configured);
  } finally {
    channelBusy(false);
    renderChannelScan();
  }
}

/* ── Help: using Boss Agent from chat ────────────────────────────────────────── */

/**
 * The guide, set out from the catalog: each topic's sentences, then the way to the
 * channels, the chat's own command lines, or what each app says of itself. Those last
 * arrive with the channels, so a Hub that does not send them yet shows the rest of
 * the guide without that topic.
 */
function renderHelp() {
  const root = $('help-topics');
  const words = helpWords();
  const list = (keys, className) => el('ul', { class: className }, keys.map((key) => el('li', {}, t(key, words))));
  const apps = state.channels.filter((channel) => channel.definition.usage?.length);
  const noneConnected = !apps.some((channel) => channel.configured);
  // What the Operator opened or closed stays that way through a refresh or another language.
  const opened = new Map([...root.querySelectorAll('details[data-kind]')].map((node) => [node.dataset.kind, node.hasAttribute('open')]));
  clear(root);
  for (const topic of HELP_TOPICS) {
    if (topic.id === 'apps' && !apps.length) continue;
    root.append(el('section', { class: 'channel-step help-step', 'data-topic': topic.id },
      el('h3', {}, t(topic.heading)),
      list(topic.lines),
      topic.id === 'setup' ? el('button', { type: 'button', on: { click: () => openPanel('channels') } }, t('web.channels.open')) : null,
      topic.id === 'commands' ? list(HELP_COMMANDS, 'help-commands') : null,
      topic.id === 'apps' ? apps.map(({ definition, configured }) => el('details', {
        class: 'help-app', 'data-kind': definition.kind, open: opened.get(definition.kind) ?? (configured || noneConnected),
      }, el('summary', {}, t(definition.nameKey)), list(definition.usage))) : null,
      topic.after ? list(topic.after) : null,
    ));
  }
}

/* ── A server's full report ──────────────────────────────────────────────── */

const serverReader = createServerReader(
  (node) => api('GET', `/api/v1/nodes/${enc(node)}/status`),
  () => {
    const { node, info, loading, error } = serverReader.state;
    if (info && !loading && !error) {
      // A fresh status reply also refreshes the list; an older cached Online
      // value must not overwrite an Offline reply on the next general redraw.
      state.nodes = state.nodes.map((item) => item.name === node ? { ...item, ...info, name: node } : item);
    }
    renderServer();
  },
);

function openServer(node) {
  state.task = null;
  clearTimeout(state.taskTimer);
  if (location.hash !== serverHash(node)) history.pushState(overviewState(), '', serverHash(node));
  showView('server');
  serverReader.open(node, state.nodes.find((item) => item.name === node) ?? null);
  $('server-title').focus({ preventScroll: true });
  void serverReader.refresh();
}

function renderServer() {
  const { node, info, loading, error } = serverReader.state;
  if (!node) return;
  $('server-title').textContent = `${node} · ${t('web.server.title')}`;
  $('server-refresh').disabled = loading;
  setResult($('server-result'), error ? 'error' : 'info', loading ? t('web.server.loading') : error ? errorText(error.status, error.body) || t('web.server.refreshFailed') : '');
  $('server-note').textContent = [
    info && !info.online ? t('web.server.stale') : null,
    info?.report_at ? t('web.server.sampled', { ago: formatAgo(Date.now() + state.skew - info.report_at) }) : null,
  ].filter(Boolean).join(' ');
  const root = $('server-detail');
  clear(root);
  if (!info?.report) {
    if (!loading) root.append(el('p', { class: 'aside' }, t('web.server.noReport')));
    return;
  }
  if (error) root.append(el('p', { class: 'note warn' }, t('web.server.refreshFailed')));
  const grid = el('div', { class: 'metric-grid' });
  const fact = (key, ...value) => el('div', {}, el('dt', {}, t(key)), el('dd', {}, value));
  const { execution } = info.report;
  // The interns keeping the Desk on this release, each a way into its conversation.
  const holders = execution?.update_pending ? execution.update_holders ?? [] : [];
  for (const group of serverMetrics(info)) {
    // The Desk is part of what Boss Agent runs here: it leads that card.
    const desk = group.key === 'web.server.daemon' && execution ? fact('recovery.runtime',
      execution.build?.commit?.slice(0, 12) ?? t('web.server.unknown'),
      execution.update_pending ? el('p', { class: 'aside' }, t('recovery.updatePending')) : null,
      holders.length ? el('ul', { class: 'update-holders' }, holders.map((holder) => {
        const session = state.sessions.find((item) => item.node === node && item.session_id === holder.session_id);
        return el('li', {}, session ? taskLink(session, sessionTitle(session)) : el('code', {}, shortSession(holder.session_id)),
          ' ', el('span', { class: 'hold-reason' }, t(`web.server.hold.${holder.reason}`)));
      })) : null) : null;
    grid.append(el('section', { class: 'metric-panel' },
      el('h3', {}, t(group.key)),
      // A bar says how much is left; in words, that is on hover. Without a reading, the note says why.
      el('dl', {}, desk, group.rows.map((row) => fact(row.key, el('span', { title: row.used === null ? null : row.note }, row.text),
        row.used === undefined ? null : meter(row.used), row.used === null && row.note ? el('p', { class: 'aside' }, row.note) : null))),
    ));
  }
  const addresses = info.report.network ?? [];
  grid.append(el('section', { class: 'metric-panel wide' },
    el('h3', {}, t('web.server.network')),
    addresses.length ? el('table', { class: 'network-addresses' },
      el('thead', {}, el('tr', {}, ['interface', 'family', 'address'].map((name) => el('th', {}, t(`web.server.${name}`))))),
      el('tbody', {}, addresses.map((address) => el('tr', {},
        el('td', {}, address.name), el('td', {}, address.family), el('td', { class: 'address' }, address.address)))),
    ) : el('p', { class: 'aside' }, t('web.server.noNetwork')),
  ));
  root.append(grid);
}

/* ── A Leader's agents (ADR-0050) ───────────────────────────────────────── */

/** The agents each Leader last answered with, for the New task form; null for one that cannot say. */
const agentStates = new Map();

const agentsView = createAgentsView({
  root: $('agents-detail'), result: $('agents-result'), api, el, icon, confirmation, showQuestion, copyButton,
  nodes: () => state.nodes,
  mode: () => state.agentUpdates,
  openLogin: (node, kind) => openAgentLogin(node, kind),
  onState: (node, agents) => {
    agentStates.set(node, { state: agents, at: Date.now() });
    if (newProjects.state.node === node) renderAgents();
  },
});

function openAgents(node, navigate = true) {
  state.task = null;
  clearTimeout(state.taskTimer);
  const hash = `#agents=${enc(node)}`;
  if (navigate && location.hash !== hash) history.pushState(overviewState(), '', hash);
  $('agents-title').textContent = `${node} · ${t('web.agents.title')}`;
  showView('agents');
  agentsView.open(node);
  $('agents-title').focus({ preventScroll: true });
}

/** The Shell each agent's sign-in was opened in, so a second press goes back to it. */
const loginShells = new Map();

/** Opens a Terminal on a Leader that starts an agent's own sign-in, or the one already open for it. */
async function openAgentLogin(node, kind) {
  const views = await loadShellViews();
  if (!views) return;
  const key = `${node}\u0000${kind}`;
  const known = loginShells.get(key);
  if (!views.list(node)) await views.refresh(node);
  if (known && views.list(node)?.shells?.some((shell) => shell.shell_id === known)) {
    void openShell(node, known);
    return;
  }
  const opened = await views.open(node, null, kind);
  if (opened.error) {
    setResult($('agents').hidden ? $('task-result') : $('agents-result'), 'error', opened.error);
    return;
  }
  loginShells.set(key, opened.shellId);
  void openShell(node, opened.shellId);
}

/** What a task's agent problem offers: install or update on the Agents page, or its sign-in. */
function agentRemedy(node, remedy) {
  if (remedy.action === 'login') return void openAgentLogin(node, remedy.kind);
  openAgents(node);
  void agentsView.change(node, { action: remedy.action, kind: remedy.kind });
}

/**
 * Reads the agents of the Leader a new task goes to: once a minute, as they are changed in
 * Leader management and on other devices, and every five seconds while none of them can run.
 */
async function loadAgentStates(node) {
  const known = agentStates.get(node);
  const none = !!known?.state && !known.state.agents.some(agentUsable);
  if (!nodeOnline(node) || known && Date.now() - known.at < (none ? 5_000 : 60_000)) return;
  agentStates.set(node, { state: known?.state ?? null, at: Date.now() });
  const { status, body } = await api('GET', `/api/v1/nodes/${enc(node)}/agents`, undefined, undefined, { slow: true });
  // A read that failed leaves what is known.
  const next = status === 200 ? body.state : known?.state ?? null;
  agentStates.set(node, { state: next, at: Date.now() });
  if (newProjects.state.node === node && JSON.stringify(next?.agents) !== JSON.stringify(known?.state?.agents)) renderAgents();
}

/** Every agent with a newer release HQ can update in place, on the Leaders that are online. */
function updatableAgents() {
  return state.nodes.filter((node) => node.online).flatMap((node) => (node.report?.agents ?? [])
    .filter((agent) => 'source' in agent && agent.source && agent.updatable !== false && !agent.job
      && updateTarget({ ...agent, version: /\d+\.\d+\.\d+/.exec(agent.version ?? '')?.[0] ?? null }, state.agentUpdates))
    .map((agent) => ({ node: node.name, kind: agent.kind })));
}

async function updateAllAgents() {
  const all = updatableAgents();
  if (!all.length) return;
  state.updatingAgents = true;
  renderManage();
  for (const { node, kind } of all) {
    const { status, body } = await api('POST', `/api/v1/nodes/${enc(node)}/agents`, { action: 'update', kind });
    if (status !== 200) state.nodeErrors.set(node, errorText(status, body));
  }
  state.updatingAgents = false;
  const result = await api('GET', '/api/v1/nodes');
  if (result.status === 200) state.nodes = result.body.nodes;
  renderManage();
}

/* ── Projects across Nodes ──────────────────────────────────────────────── */

/** Asks every Node for its Projects. Each connected Node answers, so not on every event. */
async function loadOverview(force = false) {
  if (state.overviewLoading && !force) return;
  const request = ++state.overviewRequest;
  state.overviewAt = Date.now();
  state.overviewLoading = true;
  renderNodes();
  const { status, body } = await api('GET', '/api/v1/projects');
  if (request !== state.overviewRequest || !state.me) return;
  state.overviewLoading = false;
  // HQ out of reach takes nothing from what is shown.
  const failed = status !== 200 && (status !== 0 || !state.overview);
  state.overviewError = failed ? { status, body } : null;
  if (status === 200) state.overview = body;
  setResult($('projects-result'), failed ? 'error' : 'info', failed ? errorText(status, body) : '');
  renderProjects();
  renderNodes();
  renderApprovals();
  renderScope();
  renderNewTaskNodes();
  if (status === 200 && state.selected !== null && nodeOnline(state.selected)
      && newProjects.state.node === state.selected && newProjects.state.error && !newProjects.state.loading) {
    void loadNewTaskNode(state.project);
  }
  renderSessions();
  scheduleFeed();
  if (state.overviewDirty) {
    state.overviewDirty = false;
    scheduleOverview(true);
  }
}

/** Coalesce connection changes and refresh the open management view at most every five seconds. */
function scheduleOverview(background = false) {
  if (background) state.overviewDirty = true;
  if (state.overviewTimer) return;
  if (state.overviewLoading) return;
  const wait = Math.max(0, state.overviewAt + 5_000 - Date.now());
  state.overviewTimer = setTimeout(() => {
    state.overviewTimer = null;
    const needed = state.overviewDirty || !$('projects').hidden;
    state.overviewDirty = false;
    if (needed && state.me) void loadOverview();
  }, wait);
}

function renderProjects() {
  // An input method is composing in the knowledge editor: redraw once it ends.
  if (state.knowledgeComposing) {
    state.knowledgePending = true;
    return;
  }
  const table = $('projects-table');
  const body = table.tBodies[0];
  const active = document.activeElement;
  const editorFocus = body.contains(active) && active.dataset.role === 'knowledge-text'
    ? { start: active.selectionStart, end: active.selectionEnd } : null;
  const focused = body.contains(active) ? { key: active.closest('tr[data-key]')?.dataset.key, role: active.dataset.role, node: active.dataset.node } : null;
  clear(body);
  const overview = state.overview;
  const rows = projectTableRows(overview, state.nodes.map((node) => node.name));
  if (state.confirmProject && !rows.some((row) => row.members.some((member) =>
    projectKey(member) === projectKey(state.confirmProject) && canRemoveProject(member)))) state.confirmProject = null;
  $('projects-empty').hidden = overview === null || rows.length > 0;
  table.hidden = rows.length === 0;
  // A column that says the same on every row, or nothing on any, earns no room.
  table.classList.toggle('one-node', state.nodes.length <= 1 && new Set(rows.flatMap((row) => row.nodes)).size <= 1);
  table.classList.toggle('no-profile', !rows.some((row) => row.members.length > 0 && hasProfile(row.group.knowledge)));
  const notes = $('project-notes');
  clear(notes);
  for (const failure of overview?.errors ?? []) {
    notes.append(el('p', { class: 'note warn' }, failure.error === 'offline'
      ? t('web.projects.offline', { node: failure.node })
      : t('web.projects.notCurrent', { node: failure.node })));
  }
  onPhone(table);
  const now = Date.now() + state.skew;
  const columns = columnCount(table);
  for (const row of rows) body.append(...projectTableRow(table, row, now, columns));
  // Over the table, only what took the row away: a failure is said in the row.
  const outcome = [null, 204].includes(state.projectRemoval?.status) ? state.projectRemoval : null;
  setResult($('project-remove-result'), outcome?.status === 204 ? 'ok' : 'info', outcome ? projectRemovalText(outcome) : '');
  if (editorFocus) {
    const field = body.querySelector('[data-role="knowledge-text"]');
    field?.focus({ preventScroll: true });
    field?.setSelectionRange?.(editorFocus.start, editorFocus.end);
  } else if (focused?.key) {
    // A Leader's name is letters, digits, dots, dashes and underscores; it needs no escaping.
    const exact = focused.node ? `[data-role="${focused.role}"][data-node="${focused.node}"]` : `[data-role="${focused.role}"]`;
    (rowControl(table, focused.key, exact) ?? $('projects-refresh')).focus({ preventScroll: true });
  }
  scheduleProjectLayout();
}

/**
 * One row of Project management, then what it has opened under it: a question, its
 * folded actions, or its profile. A Repository on several Leaders lists each Leader's
 * line in the Leader, Branch and Directory cells, and offers a Delete for each.
 */
function projectTableRow(table, row, now, columns) {
  const phone = table.classList.contains('phone-rows');
  const live = row.nodes.some((node) => nodeOnline(node));
  const leaders = el('td', { class: 'node' }, row.nodes.map((node) => el('span', { class: 'line' }, el('span', { class: `dot inline ${nodeOnline(node) ? 'online' : ''}` }), node)));
  if (row.kind === 'elsewhere') {
    if (phone) return [state.phone.row({ key: row.key, name: t('web.projects.elsewhere'), lines: projectLines(row, { now, up: nodeOnline }) })];
    return [el('tr', { class: live ? '' : 'stale', 'data-key': row.key },
      el('td', { class: 'project-name' }, el('span', { class: 'label' }, t('web.projects.elsewhere'))),
      leaders, el('td', { class: 'interns' }, chips(row.entry.sessions)),
      ...['active', 'knowledge', 'repository', 'branch', 'cwd', 'row-actions'].map((name) => el('td', { class: name })))];
  }
  const { group, members } = row;
  const key = knowledgeKey(group);
  const entry = group.knowledge;
  const removal = state.projectRemoval;
  const unremoved = removal && ![null, 204].includes(removal.status) && members.some((member) => projectKey(member) === projectKey(removal.member));
  const lines = members.map((member) => projectRow(member, now));
  const online = members.find((member) => nodeOnline(member.node)) ?? null;
  const busy = state.knowledgeBusy.has(key) || entry?.state === 'running';
  const removing = state.confirmProject ? members.find((member) => projectKey(member) === projectKey(state.confirmProject)) ?? null : null;
  const reinitializing = !removing && state.knowledgeConfirm === key && online !== null;
  const editing = state.knowledgeEdit?.key === key;
  const profiled = !!entry?.text || entry?.state === 'failed';
  // Each place that shows the actions gets its own buttons: the row, and the ⋯ row under it.
  const buttons = () => members.length === 0 ? [] : [
    phone && profiled ? knowledgeToggle(key, t('web.projects.knowledge')) : null,
    el('button', {
      type: 'button', 'data-role': 'knowledge-init', disabled: busy || !online,
      title: online ? undefined : t('web.projects.knowledgeOffline'), on: { click: () => askInitialize(group, online) },
    }, t(entry?.text ? 'web.projects.reinitialize' : 'web.projects.initialize')),
    el('button', {
      type: 'button', 'data-role': 'knowledge-edit', disabled: editing, on: { click: () => editKnowledge(group, members[0]) },
    }, t('web.projects.editKnowledge')),
    ...members.map((member) => removeProjectButton(member, members.length > 1)),
  ];
  const inline = buttons();
  const asking = removing !== null || reinitializing;
  const unfolded = inline.length > 1 && actionsOpen(table, row.key) && !asking && !editing;
  // On a phone the words are one of the actions, and close with them.
  const opened = editing || (state.knowledgeOpen === key && profiled && (!phone || unfolded));
  // Why a registration cannot be deleted, beside the name rather than widening the pinned actions.
  const reasons = members.flatMap((member) => {
    const reason = removeProjectReason(member);
    return reason ? [members.length > 1 ? `${member.node} · ${reason}` : reason] : [];
  });
  const how = asking ? 'confirming' : unfolded ? 'unfolded' : opened ? 'opened' : '';
  const tr = phone ? state.phone.row({
    key: row.key, name: row.name, ...projectWay(row), how, more: inline.length > 0 ? moreButton(table, row.key, renderProjects) : null,
    lines: [
      ...projectLines(row, { now, up: nodeOnline }),
      ...(entry?.state === 'running' ? [[{ text: t('web.projects.knowledge') }, { text: t('web.projects.knowledgeRunning') }]] : []),
      ...(entry?.state === 'failed' ? [[{ text: t('web.projects.knowledge') }, { text: t('web.projects.knowledgeFailed'), tone: 'error' }]] : []),
      ...(state.knowledgeResult?.key === key && !editing ? [[{ text: state.knowledgeResult.text, tone: 'error' }]] : []),
      ...(unremoved ? [[{ text: projectRemovalText(removal), tone: 'error' }]] : []),
    ],
  }) : el(
    'tr',
    { class: [live ? '' : 'stale', how].filter(Boolean).join(' '), 'data-key': row.key },
    el('td', { class: 'project-name' },
      projectOpener(row),
      lines.filter((line) => line.note).map((line) => el('span', { class: 'last', title: line.note }, members.length > 1 ? `${line.node} · ${line.note}` : line.note)),
      members.length === 0 ? el('span', { class: 'last' }, t('web.projects.notProject')) : null,
      reasons.map((reason) => el('span', { class: 'last' }, reason)),
      state.knowledgeResult?.key === key && !editing ? el('span', { class: 'last error', role: 'status' }, state.knowledgeResult.text) : null,
      unremoved ? el('span', { class: 'row-status error', role: 'status' }, projectRemovalText(removal)) : null),
    leaders,
    el('td', { class: 'interns' }, chips(group.sessions)),
    el('td', { class: 'active' }, Number.isFinite(group.last_activity_at) ? el('time', {
      class: 'session-age', 'data-at': String(group.last_activity_at), datetime: new Date(group.last_activity_at).toISOString(), title: timeOf(group.last_activity_at),
    }, formatAgo(now - group.last_activity_at)) : null),
    el('td', { class: 'knowledge' }, members.length > 0 ? knowledgeState(key, entry) : null),
    el('td', { class: 'repository', title: group.repository }, repositoryLabel(group.repository)),
    el('td', { class: 'branch' }, lines.map((line) => el('span', { class: 'line', title: line.branch || null }, line.branch))),
    el('td', { class: 'cwd' }, lines.map((line) => el('span', { class: 'line', title: line.cwd }, line.cwd))),
    el('td', { class: 'row-actions' }, inline, inline.length > 1 ? moreButton(table, row.key, renderProjects) : null),
  );
  const out = [tr];
  if (removing) {
    const question = confirmation(columns,
      t('web.projects.confirmRemove', { node: removing.node, project: projectDisplayName(removing.name, removing.cwd), path: removing.cwd }),
      t('web.projects.remove'), () => settleProject(removing), () => settleProject(null));
    question.dataset.key = row.key;
    out.push(question);
  } else if (reinitializing) {
    const question = confirmation(columns, t('web.projects.confirmReinitialize'), t('web.projects.reinitialize'),
      () => { state.knowledgeConfirm = null; void initializeKnowledge(group, online); },
      () => { state.knowledgeConfirm = null; renderProjects(); rowControl(table, row.key, '[data-role="knowledge-init"]')?.focus({ preventScroll: true }); });
    question.dataset.key = row.key;
    out.push(question);
  } else if (unfolded) {
    // Why a registration cannot be deleted is said by its button on a phone, whose row has other things to say.
    out.push(actionsRow(table, row.key, columns, [...buttons(), ...(phone ? reasons.map((reason) => el('p', { class: 'aside' }, reason)) : [])], renderProjects));
  }
  if (opened) out.push(knowledgeRow(row.key, key, entry, columns));
  return out;
}

/**
 * A row is the way to the interns it counts: a Project's own view, or, for a Repository,
 * which spans Leaders and has no address of its own, the interns filtered by it.
 */
function projectWay(row) {
  const lone = row.members[0];
  return !row.group.repository && lone
    ? { href: projectHash(lone.node, lone.name), open: () => openProject(lone.node, lone.name) }
    : { href: null, open: () => showRepository(row.group.repository) };
}

function projectOpener(row) {
  const { href, open } = projectWay(row);
  if (href) return el('a', { class: 'label', href, title: `${row.name}\n${row.members[0].cwd}`, 'data-role': 'open', on: { click: inPlace(open) } }, row.name);
  return el('button', { type: 'button', class: 'label', title: row.group.repository, 'data-role': 'open', on: { click: open } }, row.name);
}

function showRepository(repository) {
  // One Leader picked in the sidebar would hide the rest of a Repository's interns.
  selectNode(null);
  state.repository = repository;
  showOverview();
  renderAll();
  reveal($('sessions-title'), 'start');
}

function removeProjectReason(member) {
  return !nodeOnline(member.node) ? t('web.projects.removeOffline')
    : member.project_remove !== true ? t(missingFeatureKey(state.nodes, member.node, 'web.projects.removeUnsupported')) : '';
}

/** Delete for one Leader's registration; on a Repository's row, it names that Leader. */
function removeProjectButton(member, several) {
  const busy = state.removingProjects.has(projectKey(member));
  const reason = removeProjectReason(member);
  return el('button', {
    type: 'button', class: 'danger', 'data-role': 'remove-project', 'data-node': member.node, 'data-project': member.name, disabled: busy || !canRemoveProject(member),
    'aria-label': t('web.projects.removeLabel', { node: member.node, project: projectDisplayName(member.name, member.cwd), path: member.cwd }),
    title: reason || undefined, on: { click: () => askRemoveProject(member) },
  }, t(busy ? 'web.projects.removing' : several ? 'web.projects.removeFrom' : 'web.projects.remove', { node: member.node }));
}

function projectKey(member) {
  return JSON.stringify([member.node, member.name]);
}

/* ── Project knowledge (ADR-0033) ──────────────────────────────────────── */

/** A group is one knowledge entry: its Repository, or its one Node and Project. */
function knowledgeKey(group) {
  const member = group.projects[0];
  return group.repository ?? (member ? `${member.node}/${member.name}` : group.name);
}

const knowledgePath = (member) => `/api/v1/nodes/${enc(member.node)}/projects/${enc(member.name)}/knowledge`;

/** Whether a Project's profile has a state to show: words, or an initialization that runs or failed. */
const hasProfile = (entry) => !!entry && (entry.state === 'running' || entry.state === 'failed' || !!entry.text);

/** The profile's state in its cell, blank when there is none; words or a failure open under the row. */
function knowledgeState(key, entry) {
  if (!hasProfile(entry)) return null;
  const label = entry.state === 'running' ? 'web.projects.knowledgeRunning' : entry.state === 'failed' ? 'web.projects.knowledgeFailed'
    : entry.edited_at ? 'web.projects.knowledgeEdited' : 'web.projects.knowledgeReady';
  const tone = entry.state === 'failed' ? 'error' : entry.state === 'running' ? 'busy' : '';
  if (entry.state === 'running' && !entry.text) return el('span', { class: `knowledge-state ${tone}` }, t(label));
  return knowledgeToggle(key, t(label), `ghost knowledge-state ${tone}`);
}

/** Opens a profile's words under its row, and closes them. */
function knowledgeToggle(key, label, className = null) {
  const open = state.knowledgeOpen === key;
  return el('button', {
    type: 'button', class: className, 'data-role': 'knowledge-open', 'aria-expanded': String(open),
    on: { click: () => { state.knowledgeOpen = open ? null : key; renderProjects(); } },
  }, label);
}

/** Under its row: the profile, or the box to edit it, and why an initialization failed. */
function knowledgeRow(rowKey, key, entry, columns) {
  const draft = state.knowledgeEdit?.key === key ? state.knowledgeEdit : null;
  const failure = entry?.state === 'failed' && entry.error
    ? el('p', { class: 'result error' }, t('web.projects.knowledgeFailedError', { error: localise({ text: entry.error, key: entry.error, params: { node: entry.task_node ?? '' } }) })) : null;
  const words = draft ? el('form', { class: 'knowledge-edit', on: { submit: (event) => void saveKnowledge(event) } },
    el('textarea', {
      'data-role': 'knowledge-text', 'data-key': rowKey, 'data-enter': 'newline', rows: 12, maxLength: 20000, value: draft.text, 'aria-label': t('web.projects.knowledge'),
      on: {
        input: (event) => { draft.text = event.target.value; },
        compositionstart: () => { state.knowledgeComposing = true; },
        compositionend: () => {
          state.knowledgeComposing = false;
          if (state.knowledgePending) { state.knowledgePending = false; renderProjects(); }
        },
      },
    }),
    el('div', { class: 'actions' },
      el('button', { type: 'submit', class: 'primary', 'data-role': 'knowledge-save', disabled: state.knowledgeBusy.has(key) }, t('web.projects.saveKnowledge')),
      el('button', { type: 'button', class: 'ghost', 'data-role': 'knowledge-cancel', on: { click: () => { state.knowledgeEdit = null; state.knowledgeResult = null; renderProjects(); } } }, t('web.projects.cancelAdd'))),
    // The row the words are of may be above the screen.
    state.knowledgeResult?.key === key ? el('p', { class: 'result error', role: 'status' }, state.knowledgeResult.text) : null)
    : entry?.text ? el('pre', { class: 'knowledge-text', 'data-key': rowKey }, entry.text) : null;
  return el('tr', { class: 'detail-row', 'data-key': rowKey, 'data-part': 'knowledge' }, el('td', { colSpan: columns }, el('div', { class: 'row-detail knowledge' }, failure, words)));
}

function askInitialize(group, member) {
  if (!member) return;
  // Words the Operator wrote are asked about before an initialization replaces them.
  if (group.knowledge?.edited_at) {
    state.knowledgeConfirm = knowledgeKey(group);
    state.confirmProject = null;
    renderProjects();
    showQuestion($('projects-table'));
    return;
  }
  void initializeKnowledge(group, member);
}

async function initializeKnowledge(group, member) {
  const key = knowledgeKey(group);
  state.knowledgeBusy.add(key);
  state.knowledgeResult = null;
  renderProjects();
  const { status, body } = await api('POST', knowledgePath(member));
  state.knowledgeBusy.delete(key);
  if (status !== 202) state.knowledgeResult = { key, text: errorText(status, body) };
  void loadOverview(true);
}

function editKnowledge(group, member) {
  const key = knowledgeKey(group);
  state.knowledgeEdit = { key, node: member.node, project: member.name, text: group.knowledge?.text ?? '' };
  state.knowledgeResult = null;
  // The editor opens under its row in place of the folded actions; once saved, the words stay open there,
  // on a phone among the actions they belong to.
  state.knowledgeOpen = key;
  if (!$('projects-table').classList.contains('phone-rows')) state.openActions = null;
  renderProjects();
  const field = $('projects-table').querySelector('[data-role="knowledge-text"]');
  field?.focus({ preventScroll: true });
  reveal(field?.closest('tr'));
}

async function saveKnowledge(event) {
  event.preventDefault();
  const draft = state.knowledgeEdit;
  if (!draft || state.knowledgeBusy.has(draft.key)) return;
  state.knowledgeBusy.add(draft.key);
  renderProjects();
  const { status, body } = await api('PUT', knowledgePath({ node: draft.node, name: draft.project }), { text: draft.text });
  state.knowledgeBusy.delete(draft.key);
  if (status === 200) {
    if (state.knowledgeEdit === draft) state.knowledgeEdit = null;
  } else {
    state.knowledgeResult = { key: draft.key, text: errorText(status, body) };
  }
  void loadOverview(true);
}

function canRemoveProject(member) {
  return nodeOnline(member.node) && member.project_remove === true && !state.removingProjects.has(projectKey(member));
}

function askRemoveProject(member) {
  if (!canRemoveProject(member)) return;
  state.confirmProject = member;
  state.knowledgeConfirm = null;
  renderProjects();
  showQuestion($('projects-table'));
  setTimeout(() => {
    if (state.confirmProject === member) settleProject(null);
  }, 15_000);
}

function settleProject(member) {
  const asked = state.confirmProject;
  state.confirmProject = null;
  if (member && asked && projectKey(member) === projectKey(asked)) {
    void removeProject(member);
    return;
  }
  const table = $('projects-table');
  const answered = inQuestion(table);
  renderProjects();
  if (!asked || !answered) return;
  // Kept: back to its Delete, which on a Repository's row is one of several.
  const row = [...table.querySelectorAll('[data-role="remove-project"]')]
    .find((button) => button.dataset.node === asked.node && button.dataset.project === asked.name)?.closest('tr[data-key]');
  if (row) rowControl(table, row.dataset.key, `[data-role="remove-project"][data-node="${asked.node}"]`)?.focus({ preventScroll: true });
}

async function removeProject(member) {
  if (!canRemoveProject(member)) return;
  const key = projectKey(member);
  const user = state.me?.id;
  state.removingProjects.add(key);
  const outcome = { member, status: null, body: null };
  state.projectRemoval = outcome;
  renderProjects();
  const result = await api('DELETE', `/api/v1/nodes/${enc(member.node)}/projects/${enc(member.name)}`);
  if (state.me?.id !== user) {
    state.removingProjects.delete(key);
    return;
  }
  Object.assign(outcome, result);
  if (result.status === 204) {
    if (state.selected === member.node && state.project === member.name) {
      selectNode(member.node);
      if (readProjectRoute(location.hash)) history.replaceState(overviewState(), '', overviewAddress());
      else history.replaceState(overviewState(), '');
    }
    // Opening again invalidates pending reads and clears a removed selection immediately.
    const refresh = newProjects.state.node === member.node ? newProjects.open(member.node) : Promise.resolve();
    await Promise.all([loadOverview(true), refresh]);
  }
  state.removingProjects.delete(key);
  renderProjects();
  announce(projectRemovalText(outcome));
}

function projectRemovalText(outcome) {
  const { member, status, body } = outcome;
  if (status === null) return t('web.projects.removing');
  if (status === 204) return t('web.projects.removed', { node: member.node, project: projectDisplayName(member.name, member.cwd) });
  const error = errorText(status, body);
  return status === 0 || status === 504 ? `${error} ${t('web.projects.removeUnconfirmed')}` : error;
}

/** Counts of Sessions, one chip per state or detail that has any. */
function chips(counts) {
  const list = countChips(counts);
  return list.length === 0 ? null : el('p', { class: 'chips' }, list.map((chip) => el('span', { class: `chip ${chip.tone}` }, chip.text)));
}

function renderManage() {
  const updates = updatableAgents().length;
  $('agents-update-all').hidden = updates === 0 && !state.updatingAgents;
  $('agents-update-all').disabled = !!state.updatingAgents;
  $('agents-update-all').textContent = t(state.updatingAgents ? 'web.agents.updatingAll' : 'web.agents.updateAll', { count: updates });
  const table = $('manage-nodes');
  const body = table.tBodies[0];
  const focused = focusedIn(body);
  const rows = [];
  $('manage-empty').hidden = state.nodes.length > 0;
  table.hidden = state.nodes.length === 0;
  const phone = onPhone(table);
  renderAddNode();
  if (!state.nodes.some((node) => node.name === state.confirmNode?.name)) state.confirmNode = null;
  const now = Date.now();
  for (const node of state.nodes) {
    const asking = state.confirmNode?.name === node.name ? state.confirmNode.action : null;
    const updating = node.update && !['succeeded', 'failed'].includes(node.update.stage);
    const aligned = !state.hubBuild?.dirty && node.build?.commit && !node.build.dirty && node.build.commit === state.hubBuild?.commit;
    // An update's stage while it runs, and a failure until the Leader matches HQ; that one succeeded, its version says.
    const update = updating || (node.update?.stage === 'failed' && !aligned) ? node.update : null;
    const updateDisabled = !node.online || !node.update_supported || !state.hubBuild?.commit || state.hubBuild.dirty || aligned || updating || state.updateRequests.has(node.name);
    const updateLabel = nodeUpdateLabel(node, state.hubBuild);
    const commit = (build) => build?.commit?.slice(0, 12) ?? t('web.updates.unknown');
    const builds = { current: commit(node.build), target: commit(state.hubBuild) };
    const behind = !!state.hubBuild?.commit && builds.current !== builds.target;
    const buttons = () => [
      // A phone's row says itself that there is nothing to update to, or why it cannot be done.
      phone && updateDisabled ? null
        : el('button', { type: 'button', 'data-role': 'update', disabled: !!updateDisabled || asking !== null, on: { click: () => askNode(node.name, 'update') } }, t(updateLabel)),
      el('button', { type: 'button', 'data-role': 'manage-agents', disabled: asking !== null, on: { click: () => openAgents(node.name) } }, t('web.manage.agents')),
      el('button', { type: 'button', 'data-role': 'rotate', disabled: asking !== null, on: { click: () => askNode(node.name, 'rotate') } }, t('web.manage.rotate')),
      el(
        'button',
        { type: 'button', class: 'danger', 'data-role': 'remove', disabled: asking !== null, on: { click: () => askNode(node.name, 'remove') } },
        t('web.manage.remove'),
      ),
    ];
    const unfolded = actionsOpen(table, node.name) && !asking;
    const once = onceUnder(table, node.name);
    const how = asking ? 'confirming' : unfolded ? 'unfolded' : once ? 'opened' : '';
    rows.push(
      phone ? state.phone.row({
        key: node.name, name: node.name, role: 'details', href: serverHash(node.name), open: () => openServer(node.name), how,
        lines: leaderLines(node, { now, hubBuild: state.hubBuild, mode: state.agentUpdates, failure: state.nodeErrors.get(node.name) }),
        more: moreButton(table, node.name, renderManage),
      }) : el(
        'tr',
        { class: how, 'data-key': node.name },
        el('td', { class: 'node-name' }, el('a', {
          class: 'label', href: serverHash(node.name), 'data-role': 'details', on: { click: inPlace(() => openServer(node.name)) },
        }, node.name),
          // Its version once; and HQ's after it where that is another.
          el('span', { class: 'last', title: t('web.updates.build', builds) }, [node.version, behind ? `${builds.current} → ${builds.target}` : builds.current].filter(Boolean).join(' · ')),
          update ? el('span', { class: 'last', 'aria-live': 'polite' }, t(`web.updates.stages.${update.stage}`)) : null,
          update?.error_key ? el('span', { class: 'last error' }, t(update.error_key)) : null,
          state.nodeErrors.get(node.name) ? el('span', { class: 'row-status error', role: 'status' }, state.nodeErrors.get(node.name)) : null,
          node.online && !node.update_supported ? el('span', { class: 'last' }, t('web.updates.unsupported')) : null,
          !state.hubBuild?.commit || state.hubBuild.dirty ? el('span', { class: 'last' }, t('web.updates.noBuild')) : null,
        ),
        el(
          'td',
          { class: 'node-state' },
          el('span', { class: 'line' }, el('span', { class: `dot inline ${node.online ? 'online' : ''}` }), t(node.online ? 'web.nodes.online' : 'web.nodes.offline'),
            node.online ? null : el('span', { class: 'aside' }, ` · ${t('web.nodes.lastSeen', { ago: node.last_seen_at ? formatAgo(now - node.last_seen_at) : t('web.manage.never') })}`)),
          chips(node.sessions),
        ),
        ...reportCells(node, now),
        el('td', { class: 'row-actions' }, buttons(), moreButton(table, node.name, renderManage)),
      ),
    );
    if (asking) {
      const question = asking === 'update' ? 'web.updates.confirm' : asking === 'remove' ? 'web.manage.confirmRemove' : 'web.manage.confirmRotate';
      const yes = asking === 'update' ? 'web.updates.update' : `web.manage.${asking}`;
      const confirm = confirmation(6, t(question, { node: node.name, ...builds }), t(yes), () => settleNode(node.name, asking), () => settleNode(null));
      confirm.dataset.key = node.name;
      rows.push(confirm);
    } else if (unfolded) rows.push(actionsRow(table, node.name, 6, buttons(), renderManage));
    if (once) rows.push(once);
  }
  fillRows(body, rows);
  if (focused?.row) rowControl(table, focused.row, `[data-role="${focused.role}"]`)?.focus({ preventScroll: true });
  scheduleNodeLayout();
}

/** Host, room and agents: three cells, from what the Node last reported. */
function reportCells(node, now) {
  const report = reportSummary(node, now, state.agentUpdates);
  if (!report) return [el('td', { class: 'muted', colspan: '3' }, t('web.manage.noReport'))];
  return [
    el(
      'td',
      { class: 'host' },
      el('span', { class: 'label', title: report.host }, report.host),
      el('span', { class: 'last' }, node.online ? report.uptime : [report.uptime, report.reported].filter(Boolean).join(' · ')),
    ),
    el('td', { class: 'room' }, el('div', { class: 'room-lines' }, report.room.map((line) => [
      el('span', {}, line.name), meter(line.used), el('span', { class: line.used === null ? 'wide' : null }, line.text)]).flat())),
    el('td', { class: 'agents' }, el('a', { class: 'agents-link', href: `#agents=${enc(node.name)}`, 'data-role': 'agents', on: { click: inPlace(() => openAgents(node.name)) } },
      report.agents.map((agent) => el('span', { class: 'agent', title: agent.title ?? undefined }, agent.text)))),
  ];
}

/** How full something is, as a thin bar; nothing when it is not known. */
function meter(used) {
  if (used === null) return null;
  const level = Math.min(1, Math.max(0, used));
  return el('meter', { class: 'room-meter', min: '0', max: '1', low: '0.75', high: '0.9', optimum: '0', value: level.toFixed(3) });
}

/**
 * A question asked where it applies, as Kill does: what happens, and a way back. A
 * table row, or with `columns` null a block of its own; `details` sit between the
 * question and the answers.
 */
function confirmation(columns, question, yes, onYes, onKeep, ...details) {
  const body = [
    el('p', {}, question),
    ...details,
    el(
      'div',
      { class: 'actions' },
      el('button', { type: 'button', class: 'danger', 'data-role': 'confirm', on: { click: onYes } }, yes),
      el('button', { type: 'button', class: 'keep', 'data-role': 'keep', on: { click: onKeep } }, t('web.sessions.keep')),
    ),
  ];
  if (columns === null) return el('div', { class: 'confirm-row' }, body);
  return el('tr', { class: 'confirm-row', 'data-part': 'question' }, el('td', { colSpan: columns }, el('div', { class: 'row-detail' }, body)));
}

/** A question just asked comes into view, with focus on its safe answer. */
function showQuestion(root) {
  const question = root.querySelector('.confirm-row');
  question?.querySelector('.keep')?.focus({ preventScroll: true });
  reveal(question);
}

/** Focus is in the question `root` asks: only then does closing it give focus back, and one that lapses takes it from nothing else. */
function inQuestion(root) {
  const active = document.activeElement;
  return root.contains(active) && !!active.closest('.confirm-row');
}

function askNode(name, action) {
  const asked = { name, action };
  state.confirmNode = asked;
  renderManage();
  showQuestion($('manage-nodes'));
  setTimeout(() => {
    if (state.confirmNode === asked) settleNode(null);
  }, 15_000);
}

function settleNode(name, action) {
  const asked = state.confirmNode;
  const answered = inQuestion($('manage-nodes'));
  state.confirmNode = null;
  renderManage();
  if (name && action === 'update') void updateNode(name);
  else if (name && action === 'remove') void removeNode(name);
  else if (name) void rotateNode(name);
  else if (asked && answered) rowControl($('manage-nodes'), asked.name, `[data-role="${asked.action}"]`)?.focus({ preventScroll: true });
}

async function updateNode(name) {
  if (state.updateRequests.has(name)) return;
  state.updateRequests.add(name);
  state.nodeErrors.delete(name);
  renderManage();
  try {
    const { status, body } = await api('POST', `/api/v1/nodes/${enc(name)}/updates`, {});
    if (status === 202) state.nodes = state.nodes.map((node) => node.name === name ? { ...node, update: body.update } : node);
    else if (status !== 200) state.nodeErrors.set(name, errorText(status, body));
  } finally {
    state.updateRequests.delete(name);
    renderManage();
    scheduleRefresh();
  }
}

async function pollNodeUpdates() {
  if (document.hidden || !$('manage') || $('manage').hidden || !state.me || state.updatePolling || Date.now() - state.updatePollAt < 2_000) return;
  state.updatePolling = true;
  state.updatePollAt = Date.now();
  try {
    // Querying an uncertain job also asks the Node to reconcile its local worker.
    await Promise.all(state.nodes.filter((node) => node.update && !['succeeded', 'failed'].includes(node.update.stage))
      .map((node) => api('GET', `/api/v1/nodes/${enc(node.name)}/updates/${enc(node.update.update_id)}`)));
    const result = await api('GET', '/api/v1/nodes');
    if (result.status === 200) {
      const snapshot = (nodes) => JSON.stringify(nodes.map(({ name, online, build, update_supported, update, report_at, sessions }) => [name, online, build, update_supported, update, report_at, sessions]));
      const changed = snapshot(state.nodes) !== snapshot(result.body.nodes) || JSON.stringify(state.hubBuild) !== JSON.stringify(result.body.hub_build);
      state.nodes = result.body.nodes;
      state.hubBuild = result.body.hub_build;
      if (changed && !$('manage').hidden) renderManage();
    }
  } finally { state.updatePolling = false; }
}

/** Add Leader opens from the bar, and stays open while there is no Leader yet to show instead (ADR-0045). */
function renderAddNode() {
  const first = state.nodes.length === 0;
  const open = first || state.addNodeOpen === true;
  $('add-node').hidden = !open;
  $('add-node-open').hidden = first;
  $('add-node-open').setAttribute('aria-expanded', String(open));
}

async function addNode(event) {
  event.preventDefault();
  const name = $('add-node-name').value.trim();
  const result = $('add-node-result');
  if (!NODE_NAME.test(name)) return setResult(result, 'error', t('web.manage.badName'));
  setResult(result, 'info', t('web.manage.adding'));
  const { status, body } = await api('POST', '/api/v1/nodes', { name });
  if (status !== 201) return setResult(result, 'error', errorText(status, body));
  setResult(result, '', '');
  $('add-node-name').value = '';
  showEnrol(body.node.name, body.token, false);
  scheduleRefresh();
}

/** What failed for one Leader is said in its row. */
function nodeFailed(name, status, body) {
  state.nodeErrors.set(name, errorText(status, body));
  renderManage();
}

async function rotateNode(name) {
  state.nodeErrors.delete(name);
  const { status, body } = await api('POST', `/api/v1/nodes/${enc(name)}/token`, {});
  if (status !== 200) return nodeFailed(name, status, body);
  setResult($('manage-result'), '', '');
  showEnrol(name, body.token, true);
  scheduleRefresh();
}

async function removeNode(name) {
  state.nodeErrors.delete(name);
  const { status, body } = await api('DELETE', `/api/v1/nodes/${enc(name)}`);
  if (status !== 204) return nodeFailed(name, status, body);
  if (onceUnder($('manage-nodes'), name)) state.once = null;
  setResult($('manage-result'), 'ok', t('web.manage.removed', { node: name }));
  announce(t('web.manage.removed', { node: name }));
  scheduleRefresh();
}

/**
 * A Node's token, this once, and what to run on that machine. The Hub keeps only its
 * hash, so once Done is pressed nobody can see it again: a lost token is replaced.
 * A new Node's stands under the form that added it, a replaced one under its Node's row.
 */
function showEnrol(name, token, rotated) {
  const table = $('manage-nodes');
  const under = rotated && state.nodes.some((node) => node.name === name);
  if (!under && onceUnder(table, name)) state.once = null;
  const box = under ? el('div', { class: 'once' }) : $('enrol');
  clear(box);
  box.append(
    el('p', { class: 'once-head' }, t(rotated ? 'web.manage.rotatedOnce' : 'web.manage.addedOnce', { node: name })),
    secret(token),
    ...(rotated
      ? [el('p', {}, t('web.manage.stepSave')), secret(saveNodeToken(token)), el('p', {}, t('web.manage.stepRestartRotated'))]
      : [
          ...(canInstallFromHub(location.origin)
            ? [el('p', {}, t('web.manage.install.paste')), secret(installLeaderCommand(location.origin, document.documentElement.lang))]
            : [el('p', { class: 'result error' }, t('web.manage.install.secure'))]),
          el('p', {}, t('web.manage.install.next')),
        ]),
    el('div', { class: 'actions' }, el('button', { type: 'button', class: 'primary', on: { click: () => under ? closeOnceRow(renderManage, 'rotate') : closeOnce(box, $('add-node-name')) } }, t('web.once.done'))),
  );
  if (under) openOnceRow(table, name, 6, box, renderManage);
  showOnce(box);
}

/** Something to copy: shown as code, with a button that copies it. */
function secret(text) {
  const button = el('button', { type: 'button', class: 'ghost copy' }, t('web.once.copy'));
  button.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(text);
      button.textContent = t('web.once.copied');
    } catch {
      // Only a secure page may write to the clipboard; the text is right there to select.
      button.textContent = t('web.once.copyFailed');
    }
  });
  return el('div', { class: 'copyable' }, el('pre', {}, text), button);
}

/** What is shown once comes into view, with focus on its first button. */
function showOnce(box) {
  box.hidden = false;
  box.querySelector('button')?.focus({ preventScroll: true });
  reveal(box);
}

function closeOnce(box, focus) {
  clear(box);
  box.hidden = true;
  focus.focus({ preventScroll: true });
}

/** What is shown once for a row in a table opens under that row. */
function openOnceRow(table, key, columns, box, render) {
  state.once = { table: table.id, key, row: el('tr', { class: 'detail-row', 'data-key': key, 'data-part': 'once' }, el('td', { colSpan: columns }, el('div', { class: 'row-detail' }, box))) };
  render();
}

function closeOnceRow(render, role) {
  const { table, key } = state.once;
  state.once = null;
  render();
  rowControl($(table), key, `[data-role="${role}"]`)?.focus({ preventScroll: true });
}

function onceUnder(table, key) {
  return state.once?.table === table.id && state.once.key === key ? state.once.row : null;
}

/** The control that has focus in a table about to be redrawn, by its row and role; null in a row that stays as it is. */
function focusedIn(body) {
  const active = document.activeElement;
  if (!body.contains(active) || state.once?.row.contains(active)) return null;
  return { row: active.closest('tr')?.dataset.key, role: active.dataset.role };
}

/** Draws a table's rows again around one that stays: a token in it may be being copied by hand. */
function fillRows(body, rows) {
  const at = rows.findIndex((row) => row.parentNode === body);
  if (at === -1) {
    body.replaceChildren(...rows);
    return;
  }
  const old = [...body.children].filter((row) => row !== rows[at]);
  rows[at].before(...rows.slice(0, at));
  rows[at].after(...rows.slice(at + 1));
  for (const row of old) row.remove();
}

function renderAccount() {
  $('account-who').textContent = t('web.account.who', { username: state.me.username });
  mountPasswordForm($('account-password'));
}

/** Changing one's own password: the current one, then the new one twice. */
function mountPasswordForm(slot) {
  const input = (autocomplete) => el('input', { type: 'password', autocomplete, required: true });
  const current = input('current-password');
  const next = input('new-password');
  const again = input('new-password');
  const result = el('p', { class: 'result', role: 'status' });
  const form = el(
    'form',
    { class: 'new-task password-form' },
    // For a password manager, which files the new password under this name.
    el('input', { type: 'text', autocomplete: 'username', value: state.me.username, hidden: true, readOnly: true, tabIndex: -1 }),
    el('label', { class: 'wide' }, el('span', {}, t('web.account.current')), current),
    el('label', {}, el('span', {}, t('web.account.new')), next),
    el('label', {}, el('span', {}, t('web.account.again')), again),
    el('button', { type: 'submit', class: 'primary' }, t('web.account.change')),
    result,
  );
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (next.value.length < MIN_PASSWORD) return setResult(result, 'error', t('web.account.tooShort', { min: MIN_PASSWORD }));
    if (next.value !== again.value) return setResult(result, 'error', t('web.account.mismatch'));
    const { status, body } = await api('POST', '/api/v1/me/password', { current: current.value, password: next.value });
    if (status === 204) {
      form.reset();
      setResult(result, 'ok', t('web.account.changed'));
    } else if (status === 403) {
      setResult(result, 'error', t('web.account.wrongCurrent'));
      current.focus({ preventScroll: true });
      reveal(current);
    } else {
      setResult(result, 'error', errorText(status, body));
    }
  });
  clear(slot);
  slot.append(form);
}

/* ── The Admin's page ───────────────────────────────────────────────────── */

function startAdmin() {
  void api('GET', '/api/v1/health').then(({ body }) => {
    if (body?.version) $('admin-version').textContent = `v${body.version}`;
    noteHealth(body);
  });
  hubUpdates.open();
  renderHubUpdate();
  mountPasswordForm($('admin-password'));
  void loadUsers();
  followAdminHash();
  // The Admin has no stream: whether a Node is online is worth a glance, not a push.
  setInterval(() => {
    if (!state.confirmUser && state.permissionRequests.size === 0) void loadUsers();
  }, 30_000);
}

let adminAssistantTimer = null;

function showAdminAssistant(open, navigate = true) {
  // The conversation scrolls by itself.
  adminPlace.turn(open ? null : 'accounts');
  $('admin-accounts').hidden = open;
  $('admin-system').hidden = true;
  $('admin-settings').hidden = true;
  $('admin-assistant').hidden = !open;
  statusReader.close();
  renderHubUpdate();
  if (navigate) history.pushState(null, '', open ? '#secretary' : location.pathname + location.search);
  clearInterval(adminAssistantTimer);
  adminAssistantTimer = null;
  if (!open) return;
  adminAssistant.follow();
  adminAssistant.render();
  void adminAssistant.load();
  adminAssistantTimer = setInterval(() => void adminAssistant.load(), 2_000);
  $('admin-assistant-back').focus({ preventScroll: true });
}

function showAdminStatus(open, navigate = true) {
  adminPlace.turn(open ? 'status' : 'accounts');
  clearInterval(adminAssistantTimer);
  adminAssistantTimer = null;
  $('admin-assistant').hidden = true;
  $('admin-settings').hidden = true;
  $('admin-accounts').hidden = open;
  $('admin-system').hidden = !open;
  renderHubUpdate();
  if (navigate) history.pushState(null, '', open ? '#status' : location.pathname + location.search);
  if (open) {
    statusReader.open(true);
    renderSystem();
    $('admin-system-back').focus({ preventScroll: true });
  } else statusReader.close();
}

/** The Admin's Settings: the page's language and the send key. */
function showAdminSettings(open, navigate = true) {
  adminPlace.turn(open ? 'settings' : 'accounts');
  clearInterval(adminAssistantTimer);
  adminAssistantTimer = null;
  statusReader.close();
  $('admin-assistant').hidden = true;
  $('admin-system').hidden = true;
  $('admin-accounts').hidden = open;
  $('admin-settings').hidden = !open;
  renderHubUpdate();
  if (navigate) history.pushState(null, '', open ? '#settings' : location.pathname + location.search);
  if (!open) return;
  renderSendKeys();
  void adminSecretarySettings.load();
  $('admin-settings-back').focus({ preventScroll: true });
}

/** One update card, beside the Admin's accounts or the authorized User's System status. */
function renderHubUpdate() {
  const admin = state.me?.role === 'admin';
  const root = $(admin ? 'admin-hub' : 'user-hub');
  if (!root) return;
  const view = hubUpdates.state;
  const focusedRole = root.contains(document.activeElement) ? document.activeElement.dataset.role ?? null : null;
  const wasAsking = root.dataset.asking === 'true';
  // Nothing to say until the Hub has answered once.
  root.hidden = view.hidden || (!view.status && !view.error)
    || (admin ? !$('admin-system').hidden || $('admin-assistant')?.hidden === false || $('admin-settings')?.hidden === false : $('system').hidden || !canUpdateHub(state.me));
  root.dataset.asking = String(!root.hidden && view.phase === 'confirm' && !!view.check);
  clear(root);
  if (root.hidden) return;
  if (view.error?.status === 403) {
    root.append(el('p', { class: 'result error', role: 'status' }, errorText(view.error.status, view.error.body)));
    return;
  }
  const short = (commit) => commit ? commit.slice(0, 12) : t('web.updates.unknown');
  const build = view.status?.build ?? null;
  const update = view.status?.update ?? null;
  const running = !!update && !['succeeded', 'failed', 'unconfirmed'].includes(update.stage);
  const supported = view.status?.supported === true;
  const busy = ['checking', 'starting', 'reloading'].includes(view.phase) || running || view.phase === 'watching';
  root.append(el(
    'div',
    { class: 'section-head' },
    el('h2', {}, t('web.hubUpdate.title')),
    el('span', { class: 'spacer' }),
    el('button', {
      type: 'button', class: 'primary', 'data-role': 'hub-update', disabled: !supported || busy || view.phase === 'confirm',
      on: { click: () => void hubUpdates.check() },
    }, view.phase === 'checking' ? t('web.hubUpdate.checking') : t('web.hubUpdate.update')),
  ));
  root.append(el('p', { class: 'aside hub-build' }, t('web.hubUpdate.build', { commit: short(build?.commit) })));
  if (view.status && !supported && view.status.reason_key) root.append(el('p', { class: 'aside' }, t(view.status.reason_key)));
  if (view.current) root.append(el('p', { class: 'result ok', role: 'status' }, t('web.hubUpdate.current', { commit: short(view.check?.target.commit ?? build?.commit) })));
  if (view.error) root.append(el('p', { class: 'result error', role: 'status' }, errorText(view.error.status, view.error.body)));
  if (view.phase === 'confirm' && view.check) {
    const check = view.check;
    const question = check.behind > 0
      ? t('web.hubUpdate.confirm', { count: check.behind, current: short(check.build?.commit), target: short(check.target.commit) })
      : t('web.hubUpdate.confirmRebuild', { target: short(check.target.commit) });
    const commits = check.commits.length
      ? el('ul', { class: 'hub-commits' }, check.commits.map((entry) => el('li', {}, el('code', {}, entry.commit.slice(0, 12)), el('span', {}, entry.subject))))
      : null;
    const more = check.behind > check.commits.length ? el('p', { class: 'aside' }, t('web.hubUpdate.more', { count: check.behind - check.commits.length })) : null;
    root.append(confirmation(
      null, question, t('web.hubUpdate.start'), () => void hubUpdates.confirm(), () => hubUpdates.keep(),
      commits, more,
      check.shared_node ? el('p', { class: 'note warn' }, t(check.local_node ? 'web.hubUpdate.sharedNode' : 'web.hubUpdate.sharedNodeLegacy')) : null,
      check.follow?.count ? el('p', { class: 'note warn' }, check.follow.nodes
        ? t('web.hubUpdate.follow', { nodes: check.follow.nodes.join(', ') })
        : t('web.hubUpdate.followCount', { count: check.follow.count })) : null,
      check.local_node ? el('p', { class: 'aside' }, t('web.hubUpdate.localBuilds', { node: short(check.local_node.build?.commit), runtime: short(check.local_node.runtime_build?.commit) })) : null,
      check.branch && check.branch !== 'main' ? el('p', { class: 'aside' }, t('web.hubUpdate.switchBranch', { branch: check.branch })) : null,
    ));
  }
  const progress = el('div', { class: 'hub-progress', role: 'status', 'aria-live': 'polite' });
  const stageText = (stage) => update?.includes_node && ['restarting', 'verifying'].includes(stage)
    ? t(stage === 'restarting' ? 'web.hubUpdate.jointRestarting' : 'web.hubUpdate.jointVerifying') : t(`web.hubUpdate.stages.${stage}`);
  if (view.phase === 'reloading' && update) {
    progress.append(el('p', { class: 'result ok' }, t('web.hubUpdate.reloading', { commit: short(update.target_commit) })));
  } else if (view.unreachableSince !== null && (running || view.phase === 'watching')) {
    progress.append(el('p', {}, el('span', { class: 'pill warn' }, stageText('restarting')), ' ', t('web.hubUpdate.restarting')));
    if (view.notBack) progress.append(el('p', { class: 'note warn' }, t('web.hubUpdate.notBack')));
  } else if (running) {
    progress.append(el('p', {}, el('span', { class: 'pill' }, stageText(update.stage))));
  } else if (update) {
    progress.append(el('p', { class: 'aside' }, t('web.hubUpdate.last', {
      commit: short(update.target_commit), ago: formatAgo(Date.now() - update.updated_at), stage: t(`web.hubUpdate.stages.${update.stage}`),
    })));
    if (['failed', 'unconfirmed'].includes(update.stage) && update.error_key) progress.append(el('p', { class: update.stage === 'failed' ? 'result error' : 'note warn' }, t(update.error_key)));
  }
  root.append(progress);
  // A question takes focus to its safe answer and gives it back when it closes, as Kill's does.
  const asking = root.dataset.asking === 'true';
  if (asking && !wasAsking) showQuestion(root);
  else if (!asking && wasAsking && (focusedRole === 'keep' || focusedRole === 'confirm')) root.querySelector('[data-role="hub-update"]:not(:disabled)')?.focus({ preventScroll: true });
  else if (focusedRole) root.querySelector(`[data-role="${focusedRole}"]:not(:disabled)`)?.focus({ preventScroll: true });
}

/** HQ serves newer files than this page came from. Reloading keeps drafts, which live in storage. */
function renderHubReload() {
  const button = $('hub-reload');
  if (!button) return;
  button.hidden = !pageFreshness.state.stale;
}

/**
 * Whether a reload now would take something from the Boss: words in the box they are
 * typing in, files waiting to go with a message, or a change still on its way.
 */
function pageBusy() {
  if (changesUnderway > 0) return true;
  if ([assistantTray, state.attachments, state.newAttachments, sideTray].some((tray) => tray?.holding())) return true;
  const field = document.activeElement;
  if (field?.isContentEditable) return true;
  return !!field?.matches?.('textarea, input:not([type=checkbox], [type=radio], [type=button], [type=submit], [type=range], [type=color], [type=file])')
    && field.value !== '';
}

function followAdminHash() {
  if (location.hash === '#secretary') return showAdminAssistant(true, false);
  if (location.hash === '#settings') return showAdminSettings(true, false);
  showAdminStatus(location.hash === '#status', false);
}

async function loadUsers() {
  if (state.permissionRequests.size > 0) return;
  const request = ++state.usersRequest;
  const { status, body } = await api('GET', '/api/v1/users');
  if (request !== state.usersRequest || state.permissionRequests.size > 0) return;
  if (status !== 200) return setResult($('admin-result'), 'error', errorText(status, body));
  state.users = body.users;
  renderUsers();
}

function renderUsers() {
  const body = $('users').tBodies[0];
  const focused = focusedIn(body);
  const rows = [];
  if (!state.users.some((user) => user.username === state.confirmUser?.username)) state.confirmUser = null;
  const now = Date.now();
  for (const user of state.users) {
    const admin = user.role === 'admin';
    const savingPermission = state.permissionRequests.has(user.username);
    const asking = state.confirmUser?.username === user.username ? state.confirmUser.action : null;
    // Another Admin is managed from the Hub's command line, not from here.
    const buttons = () => admin ? [] : [
      el('button', { type: 'button', 'data-role': 'reset', disabled: asking !== null, on: { click: () => askUser(user.username, 'reset') } }, t('web.admin.reset')),
      user.disabled
        ? el('button', { type: 'button', 'data-role': 'enable', on: { click: () => void setDisabled(user.username, false) } }, t('web.admin.enable'))
        : el(
            'button',
            { type: 'button', class: 'danger', 'data-role': 'disable', disabled: asking !== null, on: { click: () => askUser(user.username, 'disable') } },
            t('web.admin.disable'),
          ),
    ];
    const cell = el('td', { class: 'row-actions' }, buttons(), admin ? null : moreButton($('users'), user.username, renderUsers));
    const unfolded = !admin && actionsOpen($('users'), user.username) && !asking;
    const role = admin ? 'web.admin.roleAdmin' : user.disabled ? 'web.admin.roleDisabled' : 'web.admin.roleUser';
    const once = onceUnder($('users'), user.username);
    rows.push(
      el(
        'tr',
        { class: [user.disabled ? 'cold' : '', asking ? 'confirming' : '', unfolded ? 'unfolded' : '', once ? 'opened' : ''].filter(Boolean).join(' '), 'data-key': user.username },
        el('td', { class: 'session' },
          el('span', { class: 'label' }, user.username), el('span', { class: 'last' }, t(role)),
          state.userError?.username === user.username ? el('span', { class: 'row-status error', role: 'status' }, state.userError.text) : null,
        ),
        el(
          'td',
          { class: 'user-nodes' },
          user.nodes.length === 0
            ? el('span', { class: 'muted' }, admin ? '—' : t('web.admin.noNodes'))
            : user.nodes.map((node) =>
                el('span', { class: 'user-node', title: nodeTitle(node) }, el('span', { class: `dot inline ${node.online ? 'online' : ''}` }), node.name),
              ),
        ),
        el('td', { class: 'active' },
          user.last_signin_at === null ? t('web.manage.never') : formatAgo(now - user.last_signin_at)),
        el('td', {}, admin ? el('span', { class: 'muted' }, '—') : el('label', { class: 'check' }, el('input', {
          type: 'checkbox', 'data-role': 'update-permission',
          checked: savingPermission ? state.permissionRequests.get(user.username) : canUpdateHub(user),
          disabled: savingPermission || asking !== null,
          'aria-label': t('web.admin.updatePermissionFor', { username: user.username }),
          on: { change: (event) => void setUpdatePermission(user.username, event.target.checked) },
        }))),
        cell,
      ),
    );
    if (asking) {
      const question = asking === 'reset' ? 'web.admin.confirmReset' : 'web.admin.confirmDisable';
      const confirm = confirmation(5, t(question, { username: user.username }), t(`web.admin.${asking}`), () => settleUser(user.username, asking), () => settleUser(null));
      confirm.dataset.key = user.username;
      rows.push(confirm);
    } else if (unfolded) rows.push(actionsRow($('users'), user.username, 5, buttons(), renderUsers));
    if (once) rows.push(once);
  }
  fillRows(body, rows);
  if (focused?.row) rowControl($('users'), focused.row, `[data-role="${focused.role}"]`)?.focus({ preventScroll: true });
  scheduleUserLayout();
}

/** Online or not, and when last seen. What a Node is doing is its User's alone. */
function nodeTitle(node) {
  if (node.online) return t('web.nodes.online');
  return [t('web.nodes.offline'), node.last_seen_at ? t('web.nodes.lastSeen', { ago: formatAgo(Date.now() - node.last_seen_at) }) : null]
    .filter(Boolean)
    .join(' · ');
}

function askUser(username, action) {
  const asked = { username, action };
  state.confirmUser = asked;
  renderUsers();
  showQuestion($('users'));
  setTimeout(() => {
    if (state.confirmUser === asked) settleUser(null);
  }, 15_000);
}

function settleUser(username, action) {
  const asked = state.confirmUser;
  const answered = inQuestion($('users'));
  state.confirmUser = null;
  renderUsers();
  if (username && action === 'reset') void resetPassword(username);
  else if (username) void setDisabled(username, true);
  else if (asked && answered) rowControl($('users'), asked.username, `[data-role="${asked.action}"]`)?.focus({ preventScroll: true });
}

async function addUser(event) {
  event.preventDefault();
  const username = $('add-user-name').value.trim().toLowerCase();
  const result = $('add-user-result');
  if (!USERNAME.test(username)) return setResult(result, 'error', t('web.admin.badName'));
  const { status, body } = await api('POST', '/api/v1/users', { username });
  if (status !== 201) return setResult(result, 'error', errorText(status, body));
  setResult(result, '', '');
  $('add-user-name').value = '';
  showPassword(body.user.username, body.password, 'web.admin.createdOnce');
  void loadUsers();
}

/** What failed for one account is said in its row. */
function userFailed(username, status, body) {
  state.userError = { username, text: errorText(status, body) };
  $('admin-announcer').textContent = state.userError.text;
  renderUsers();
}

async function resetPassword(username) {
  state.userError = null;
  const { status, body } = await api('POST', `/api/v1/users/${enc(username)}/password`, {});
  if (status !== 200) return userFailed(username, status, body);
  setResult($('admin-result'), '', '');
  showPassword(username, body.password, 'web.admin.resetOnce');
  void loadUsers();
}

async function setDisabled(username, disabled) {
  state.userError = null;
  const { status, body } = await api('POST', `/api/v1/users/${enc(username)}/${disabled ? 'disable' : 'enable'}`, {});
  if (status !== 204) return userFailed(username, status, body);
  const text = t(disabled ? 'web.admin.disabledDone' : 'web.admin.enabledDone', { username });
  setResult($('admin-result'), 'ok', text);
  $('admin-announcer').textContent = text;
  void loadUsers();
}

async function setUpdatePermission(username, allowed) {
  if (state.permissionRequests.has(username)) return;
  state.usersRequest++;
  state.userError = null;
  state.permissionRequests.set(username, allowed);
  renderUsers();
  const { status, body } = await api('PUT', `/api/v1/users/${enc(username)}/permissions`, { update: allowed });
  state.permissionRequests.delete(username);
  if (status === 200) {
    state.users = state.users.map((user) => user.username === username ? { ...user, ...body.user } : user);
    const text = t(allowed ? 'web.admin.updateGranted' : 'web.admin.updateRevoked', { username });
    setResult($('admin-result'), 'ok', text);
    $('admin-announcer').textContent = text;
  } else return userFailed(username, status, body);
  renderUsers();
}

/** A generated password, this once: the Hub keeps only its hash. A new account's stands under the form, a reset one under its row. */
function showPassword(username, password, key) {
  const under = key === 'web.admin.resetOnce' && state.users.some((user) => user.username === username);
  const box = under ? el('div', { class: 'once' }) : $('issued');
  clear(box);
  box.append(
    el('p', { class: 'once-head' }, t(key, { username })),
    secret(password),
    el('div', { class: 'actions' }, el('button', { type: 'button', class: 'primary', on: { click: () => under ? closeOnceRow(renderUsers, 'reset') : closeOnce(box, $('add-user-name')) } }, t('web.once.done'))),
  );
  if (under) openOnceRow($('users'), username, 4, box, renderUsers);
  showOnce(box);
}

/* ── language ───────────────────────────────────────────────────────────── */

async function json(path) {
  try {
    const response = await fetch(path);
    return response.ok ? await response.json() : null;
  } catch {
    return null;
  }
}

/** Beside this file, so of the same version, which the browser keeps (ADR-0054). */
const PAGE_URL = import.meta.url;
const catalogOf = (language) => json(new URL(`./locales/${language}.json`, PAGE_URL).href);

/** Which languages HQ has and its own, as it wrote them into the page; one that has not restarted since the page changed is asked. */
async function languagesOffered() {
  const written = document.querySelector('meta[name="boss-languages"]')?.getAttribute('content');
  return written ? JSON.parse(written) : json('/locales/index.json');
}

/**
 * The page's language: the one picked here before, else the browser's best match
 * among the Hub's catalogs, else the Hub's own `language`. Without its words the page
 * is not shown: it is tried again.
 */
async function loadLanguage() {
  const index = await languagesOffered();
  if (!index) return { failure: {} };
  const picked = localStorage.getItem(LANGUAGE_KEY);
  const language = picked && index.languages.includes(picked) ? picked : negotiate([...navigator.languages, index.default], index.languages);
  return await setLanguage(language) ? { language, languages: index.languages } : { failure: {} };
}

function offerLanguages({ language, languages }) {
  for (const select of [$('language'), $('login-language'), $('admin-language')]) {
    setChoices(select, languages.map((tag) => el('option', { value: tag }, nativeName(tag, languages))), language);
    select.addEventListener('change', () => void switchLanguage(select.value));
    // With one language there is nothing to pick: its row goes too, on the sign-in page and in Settings.
    select.parentElement.hidden = languages.length < 2;
  }
}

/** English fills any gap a translation leaves. False, with nothing changed, when the words did not come. */
async function setLanguage(language) {
  const [english, catalog] = await Promise.all([catalogOf('en'), language === 'en' ? null : catalogOf(language)]);
  if (!(catalog ?? (language === 'en' && english))) return false;
  setTranslator(createTranslator(language, catalog ?? english, english));
  document.documentElement.lang = language;
  workspaceTabs?.refresh();
  for (const node of document.querySelectorAll('[data-i18n]')) node.textContent = t(node.dataset.i18n);
  for (const node of document.querySelectorAll('[data-i18n-placeholder]')) node.placeholder = t(node.dataset.i18nPlaceholder);
  for (const node of document.querySelectorAll('[data-i18n-aria-label]')) node.setAttribute('aria-label', t(node.dataset.i18nAriaLabel));
  for (const select of [$('language'), $('login-language'), $('admin-language')]) select.value = language;
  return true;
}

/**
 * Says everything again in the new language, in place: a reload would drop the
 * stream, the Activity so far, and any answer being written.
 */
async function switchLanguage(language) {
  if (!await setLanguage(language)) {
    for (const select of [$('language'), $('login-language'), $('admin-language')]) select.value = document.documentElement.lang;
    return;
  }
  localStorage.setItem(LANGUAGE_KEY, language);
  renderSendKeys();
  if (state.link) renderLink();
  renderAppUpdate();
  if (!$('admin').hidden) {
    renderUsers();
    renderHubUpdate();
    mountPasswordForm($('admin-password'));
    if (!$('admin-system').hidden) renderSystem();
    return;
  }
  if ($('app').hidden) return;
  renderSound();
  renderWorkspace();
  renderPanel();
  todos.render();
  if (!$('account').hidden) renderAccount();
  if (!$('channels').hidden) renderChannels();
  if (!$('help').hidden) renderHelp();
  if (!$('server').hidden) renderServer();
  if (!$('agents').hidden && agentsView.node) {
    $('agents-title').textContent = `${agentsView.node} · ${t('web.agents.title')}`;
    agentsView.render();
  }
  if (!$('system').hidden) renderSystem();
  if (!$('files').hidden) void state.fileViewer?.refresh();
  state.shellViews?.relabel();
  // Open cards are rebuilt unless an answer is on its way; answered ones keep their words.
  for (const [key, card] of state.cards) {
    if (card.done || card.busy) continue;
    card.root.remove();
    state.cards.delete(key);
  }
  retellFeed(state.feed);
  scheduleFeed();
  renderSessionsFilter();
  renderAgents();
  const announcing = state.announcing;
  state.announcing = false;
  renderAll();
  state.announcing = announcing;
  renderTask();
  renderNewProjects();
  renderProjectNodes();
}

/**
 * The send key of every message box, kept in this browser (ADR-0040), in both pages'
 * Settings, named as the keyboard prints it.
 */
function renderSendKeys() {
  const chosen = readSendKey(localStorage);
  const modifier = commandKeyboard() ? 'web.settings.sendKeyCommand' : 'web.settings.sendKeyCtrl';
  for (const select of [$('send-key'), $('admin-send-key')]) {
    setChoices(select, [el('option', { value: 'enter' }, t('web.settings.sendKeyEnter')), el('option', { value: 'mod-enter' }, t(modifier))], chosen);
  }
}

/* ── The panel beside the work: folded away, brought back, dragged wider ── */

/** The panel and side chats as this browser kept them; whatever cannot be read stays at its default. */
function readPanel() {
  try {
    const kept = JSON.parse(localStorage.getItem(WORKSPACE_KEY) ?? 'null');
    workspacePanel.folded = kept?.folded === true;
    if (Number.isFinite(kept?.width)) workspacePanel.width = Math.max(WORKSPACE_MIN, Math.min(WORKSPACE_MAX, Math.round(kept.width)));
  } catch { /* The workspace as it first was. */ }
  try {
    const kept = JSON.parse(localStorage.getItem(PANEL_KEY) ?? 'null');
    panelState.folded = kept?.folded === true;
    if (Number.isFinite(kept?.width)) panelState.width = Math.max(PANEL_MIN, Math.round(kept.width));
  } catch { /* The panel as it first was. */ }
  try {
    const side = Number(localStorage.getItem(SIDE_WIDTH_KEY) ?? '');
    if (Number.isFinite(side) && side > 0) panelState.side = Math.max(SIDE_MIN, Math.round(side));
  } catch { /* Side chats at their default width. */ }
  try {
    const seen = Number(localStorage.getItem(FEED_SEEN_KEY) ?? '');
    if (Number.isFinite(seen) && seen > 0) panelState.seen = seen;
  } catch { /* Nothing seen yet. */ }
}

function keepPanel() {
  try {
    localStorage.setItem(PANEL_KEY, JSON.stringify({ folded: panelState.folded, width: panelState.width }));
  } catch { /* Kept in this tab only. */ }
}

/** Leave room for side chats and the conversation on smaller desktops, as in app.css. */
function workspaceLimit() {
  return Math.min(WORKSPACE_MAX, Math.max(WORKSPACE_MIN, innerWidth - SIDE_MIN - WORKSPACE_MIN));
}

function workspaceWidth() {
  return workspacePanel.folded ? 0 : Math.min(workspacePanel.width, workspaceLimit());
}

/** The work's half of the screen beside the sidebar: the most either panel may take. */
function measurePanelRoom(width = workspaceWidth()) {
  const sidebar = phoneWide.matches ? 0 : width || 6; // The folded edge still takes a column.
  panelState.room = Math.floor((innerWidth - sidebar) / 2);
}

/** The panel's width as drawn: as dragged, between its floor and the work's half (`--rail` in app.css). */
function railWidth() {
  return Math.max(PANEL_MIN, Math.min(panelState.width ?? PANEL_DEFAULT, panelState.room));
}

function applyPanelWidths() {
  const root = document.documentElement.style;
  if (panelState.width === null) root.removeProperty('--rail-w');
  else root.setProperty('--rail-w', `${panelState.width}px`);
  if (panelState.side === null) root.removeProperty('--side-w');
  else root.setProperty('--side-w', `${panelState.side}px`);
}

function setEdgeValue(handle, now, min, max) {
  handle.setAttribute('aria-valuenow', String(Math.round(now)));
  handle.setAttribute('aria-valuemin', String(min));
  handle.setAttribute('aria-valuemax', String(Math.max(min, max)));
}

/** A drag previews the layout without changing what the next visit will restore. */
function renderWorkspace(preview = null) {
  const width = preview ?? workspaceWidth();
  const folded = width === 0;
  const sidebar = $('navigation');
  if (folded && !phoneWide.matches && sidebar.contains(document.activeElement)) $('workspace-toggle').focus({ preventScroll: true });
  $('app').classList.toggle('workspace-folded', folded);
  if (!phoneWide.matches) sidebar.inert = folded;
  document.documentElement.style.setProperty('--sidebar-w', `${preview || workspacePanel.width}px`);
  const toggle = $('workspace-toggle');
  const label = $('workspace-toggle-label');
  label.dataset.i18n = folded ? 'web.panel.showWorkspace' : 'web.panel.hideWorkspace';
  label.textContent = t(label.dataset.i18n);
  toggle.title = label.textContent;
  toggle.setAttribute('aria-expanded', String(!folded));
  setEdgeValue($('workspace-handle'), width, 0, workspaceLimit());
  measurePanelRoom(width);
  if (preview === null) {
    const side = $('task-side');
    setEdgeValue($('side-handle'), side.hidden ? SIDE_MIN : side.getBoundingClientRect().width, SIDE_MIN, panelState.room);
  }
}

function changeWorkspace(next) {
  const folded = next === 0;
  if (workspacePanel.folded !== folded) animatePanels('workspace-moving');
  workspacePanel.folded = folded;
  if (!folded) workspacePanel.width = next;
  try { localStorage.setItem(WORKSPACE_KEY, JSON.stringify(workspacePanel)); } catch { /* Kept in this tab only. */ }
  renderWorkspace();
  renderPanel();
}

/**
 * Shows the panel as kept: folded away or not, its button's words and dot, its edge's name
 * and value. Activity counts as seen while the overview shows it, which a wide screen does
 * not while the panel is folded away.
 */
function renderPanel() {
  const overview = !$('activity').hidden;
  // A drag shows the panel as it would be left; it is what the Boss can see.
  if (!panelState.dragging) $('app').classList.toggle('panel-folded', panelState.folded);
  // Below its width the panel is not beside the work: it is away until it is opened over it (ADR-0045), or is a phone's page.
  const shown = panelWide.matches ? !$('app').classList.contains('panel-folded') : panelSheet.open || overview && $('overview').hidden;
  const away = !shown;
  if (overview && shown && panelState.newest > panelState.seen) {
    panelState.seen = panelState.newest;
    try { localStorage.setItem(FEED_SEEN_KEY, String(panelState.seen)); } catch { /* Kept in this tab only. */ }
  }
  const controls = overview ? 'activity' : 'task-summary';
  const label = $('panel-toggle-label');
  const open = panelWide.matches ? !panelState.folded : panelSheet.open;
  label.dataset.i18n = overview
    ? open ? 'web.panel.hideActivity' : 'web.panel.showActivity'
    : open ? 'web.panel.hideProperties' : 'web.panel.showProperties';
  label.textContent = t(label.dataset.i18n);
  $('panel-toggle').title = label.textContent;
  $('panel-toggle').setAttribute('aria-expanded', String(open));
  $('panel-toggle').setAttribute('aria-controls', controls);
  $('panel-unseen').hidden = !(overview && away && panelState.newest > panelState.seen);
  state.phone?.unseen(panelState.newest > panelState.seen);
  const handle = $('panel-handle');
  handle.dataset.i18nAriaLabel = overview ? 'web.panel.resizeActivity' : 'web.panel.resizeProperties';
  handle.setAttribute('aria-label', t(handle.dataset.i18nAriaLabel));
  handle.setAttribute('aria-controls', controls);
  setEdgeValue(handle, panelState.folded ? 0 : railWidth(), 0, panelState.room);
}

/** Notes when the newest entry the overview's Activity would list arrived, for the dot on the panel's button. */
function notePanelFeed(items) {
  let newest = 0;
  for (const item of items) if (item.at > newest) newest = item.at;
  if (newest === panelState.newest) return;
  panelState.newest = newest;
  renderPanel();
}

/** Folds the panel away or brings it back; the panel slides unless motion is reduced. */
function foldPanel(folded) {
  panelState.folded = folded;
  keepPanel();
  animatePanels('panel-moving');
  renderPanel();
}

/* ── Below the panel's width: Activity and Properties over the work (ADR-0045) ── */

/**
 * The bar's panel button opens the panel over the work where it has no room beside it: a
 * drawer on a tablet or a half-screen window, the whole screen on a phone. The page under
 * it is inert until it closes, as the navigation drawer's is.
 */
const panelSheet = { open: false, inert: [], opener: null };

function panelSheetElement() {
  if (!$('activity').hidden) return $('activity');
  return !$('task').hidden && !$('app').classList.contains('side-open') ? $('task-summary') : null;
}

function openPanelSheet() {
  const sheet = panelSheetElement();
  if (!sheet || panelWide.matches || panelSheet.open) return;
  state.bars?.expand();
  panelSheet.open = true;
  panelSheet.opener = document.activeElement;
  $('app').classList.add('panel-sheet');
  $('panel-backdrop').hidden = false;
  if (sheet === $('task-summary')) $('task-facts').open = true;
  sheet.setAttribute('role', 'dialog');
  sheet.setAttribute('aria-modal', 'true');
  panelSheet.inert = isolate(sheet, $('panel-backdrop'));
  state.layers?.opened('panel', () => closePanelSheet());
  renderPanel();
  sheet.querySelector('.panel-close')?.focus({ preventScroll: true });
}

function closePanelSheet(restore = true) {
  if (!panelSheet.open) return;
  panelSheet.open = false;
  $('app').classList.remove('panel-sheet');
  $('panel-backdrop').hidden = true;
  for (const [node, was] of panelSheet.inert) node.inert = was;
  panelSheet.inert = [];
  state.layers?.closed('panel');
  for (const sheet of [$('activity'), $('task-summary')]) {
    sheet.removeAttribute('role');
    sheet.removeAttribute('aria-modal');
  }
  $('task-facts').open = besideWork.matches;
  renderPanel();
  const back = panelSheet.opener;
  panelSheet.opener = null;
  if (restore) (back?.isConnected && !back.closest('[hidden]') ? back : $('panel-toggle')).focus({ preventScroll: true });
}

/** Everything but `element` (and `also`, and the announcer) goes inert; what each was is returned, to be put back. */
function isolate(element, also = null) {
  const kept = [];
  for (let node = element; node.parentElement && node !== document.body; node = node.parentElement) {
    for (const sibling of node.parentElement.children) {
      if (sibling === node || sibling === also || sibling.id === 'announcer') continue;
      kept.push([sibling, sibling.inert]);
      sibling.inert = true;
    }
  }
  return kept;
}

/**
 * The bar holds the open view's own buttons, after its title; on a phone they are a menu
 * behind ⋯, shown only when the view has one to offer.
 */
function renderBarActions(view) {
  let any = false;
  for (const group of $('view-menu').querySelectorAll('.bar-actions')) {
    // Only a change is written: the menu is watched for buttons that come and go.
    const hidden = group.dataset.view !== view;
    if (group.hidden !== hidden) group.hidden = hidden;
    if (hidden || getComputedStyle(group).display === 'none') continue;
    if ([...group.children].some((child) => !child.hidden && child.tagName === 'BUTTON')) any = true;
  }
  $('view-menu-open').hidden = !any;
  if (!any) closePopover($('view-menu'));
}

function popoverOpen(menu) {
  try {
    return menu.matches(':popover-open');
  } catch {
    // Without popover support the controls stand inline and there is nothing to close.
    return false;
  }
}

function closePopover(menu) {
  if (popoverOpen(menu)) menu.hidePopover();
}

/**
 * A phone's menu, which Back closes. A press on one of its buttons closes it before the button does
 * its work, so that a page it opens takes the menu's step in Back's order; `data-stay` marks one
 * that is pressed again and again.
 */
function watchMenu(menu, name) {
  menu.addEventListener('click', (event) => { if (event.target.closest('button:not([data-stay])')) closePopover(menu); }, { capture: true });
  menu.addEventListener('beforetoggle', (event) => {
    if (event.newState === 'open') layers.opened(name, () => closePopover(menu));
    else layers.closed(name);
  });
}

function animatePanels(motion) {
  if (matchMedia('(prefers-reduced-motion: no-preference)').matches) {
    $('app').classList.add(motion);
    clearTimeout(panelState.moving);
    panelState.moving = setTimeout(() => $('app').classList.remove('panel-moving', 'workspace-moving'), 250);
  }
}

/**
 * Lets an edge set its panel's width: dragged, or moved by the arrow keys, Home and End.
 * A drag under `fold` folds the panel away, and Enter folds it or brings it back; where
 * `fold` is null the panel never folds. A click on the edge without a drag calls `unfold`.
 */
function edgeDrag(handle, { width, min, max = () => panelState.room, growsRight = false, fold, preview, commit, unfold }) {
  let drag = null;
  const end = (cancelled) => {
    const { next } = drag;
    drag = null;
    panelState.dragging = false;
    document.body.classList.remove('panel-dragging');
    if (cancelled) preview(null);
    else if (next === null) unfold?.();
    else commit(next);
  };
  handle.addEventListener('pointerdown', (event) => {
    if (event.button !== 0 || panelState.dragging) return;
    event.preventDefault();
    measurePanelRoom();
    // A drag follows the pointer, even straight after a fold that is still sliding.
    clearTimeout(panelState.moving);
    $('app').classList.remove('panel-moving', 'workspace-moving');
    handle.setPointerCapture(event.pointerId);
    drag = { pointer: event.pointerId, x: event.clientX, start: width(), next: null };
    panelState.dragging = true;
    document.body.classList.add('panel-dragging');
  });
  handle.addEventListener('pointermove', (event) => {
    if (drag?.pointer !== event.pointerId) return;
    const moved = growsRight ? event.clientX - drag.x : drag.x - event.clientX;
    if (drag.next === null && Math.abs(moved) < 4) return;
    const wanted = drag.start + moved;
    drag.next = fold !== null && wanted < fold ? 0 : Math.round(Math.max(min, Math.min(max(), wanted)));
    preview(drag.next);
  });
  // Let go of while still moving, a Mac's Chrome takes the capture away first, and `pointerup` goes elsewhere: either one is the release.
  for (const type of ['pointerup', 'lostpointercapture']) {
    handle.addEventListener(type, (event) => { if (drag?.pointer === event.pointerId) end(false); });
  }
  handle.addEventListener('pointercancel', (event) => { if (drag?.pointer === event.pointerId) end(true); });
  handle.addEventListener('keydown', (event) => {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    // Enter folds the panel away, where it can fold; the arrows, Home and End move its edge.
    const enter = enterPressed(event);
    if (!(enter ? fold !== null : ['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key))) return;
    event.preventDefault();
    measurePanelRoom();
    const now = width();
    const grow = growsRight ? 'ArrowRight' : 'ArrowLeft';
    const shrink = growsRight ? 'ArrowLeft' : 'ArrowRight';
    if (now === 0) {
      if (event.key !== shrink) unfold?.();
      return;
    }
    if (enter) {
      commit(0);
      return;
    }
    const next = event.key === grow ? now + EDGE_STEP : event.key === shrink ? now - EDGE_STEP : event.key === 'Home' ? min : max();
    commit(Math.round(Math.max(min, Math.min(max(), next))));
  });
}

/* ── wiring ─────────────────────────────────────────────────────────────── */

// HQs serving updated web files before their next restart do not yet serve the new module.
const tabsModule = await import('./workspace-tabs.js').catch(() => null);
const workspaceTabs = tabsModule?.createWorkspaceTabs({ root: $('workspace-tabs'), icon, t, navigate: navigateWorkspaceTab,
  onClose: (tab) => forgetTaskReading(tab.node, tab.id),
  markOf: (tab) => state.internMarks.get(`${tab.node}\u0000${tab.id}`) ?? null,
  changed: () => state.phone?.tabs(),
  storage: tabStorage,
});
mountIcons(document, icon);
offerLanguages(await boot.run(loadLanguage));
renderSendKeys();
wireSendBoxes(document, { sendKey: () => readSendKey(localStorage), touch: () => touchKeyboard(window) });
for (const select of [$('send-key'), $('admin-send-key')]) {
  select.addEventListener('change', () => {
    writeSendKey(localStorage, select.value);
    renderSendKeys();
  });
}

const states = localStorage.getItem(STATES_KEY);
if (FILTERS.includes(states)) state.states = states;
renderSessionsFilter();
renderModes();

$('login-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const button = $('login-form').querySelector('button[type="submit"]');
  // A password is checked slowly on purpose; one press is enough.
  button.disabled = true;
  const error = await signIn($('username').value.trim(), $('password').value, $('remember').checked);
  button.disabled = false;
  if (error) $('password').value = '';
  $('login-error').textContent = error ?? '';
});
$('sign-out').addEventListener('click', () => void signOut(null));
$('sound-toggle').addEventListener('change', () => {
  if ($('sound-toggle').checked) state.sound?.enable();
  else state.sound?.disable();
});
$('sound-resume').addEventListener('click', () => state.sound?.enable());
$('hub-reload').addEventListener('click', reloadPage);
// The bar's button opens Settings, where the update says how far it got and what failed.
for (const button of document.querySelectorAll('.app-update-open')) {
  button.addEventListener('click', () => {
    if ($('admin').hidden) openPanel('settings');
    else showAdminSettings(true);
    updateApp();
  });
}
for (const button of document.querySelectorAll('.app-setting-update')) button.addEventListener('click', () => updateApp());
$('admin-sign-out').addEventListener('click', () => void signOut(null));
$('manage-open').addEventListener('click', () => openPanel('manage'));
$('channels-open').addEventListener('click', () => openPanel('channels'));
$('system-open').addEventListener('click', () => openPanel('system'));
$('admin-system-open').addEventListener('click', () => showAdminStatus(true));
$('admin-system-back').addEventListener('click', () => showAdminStatus(false));
$('admin-assistant-open').addEventListener('click', () => showAdminAssistant(true));
$('assistant-attach').addEventListener('click', () => $('assistant-attach-input').click());
$('assistant-attach-input').addEventListener('change', (event) => {
  const refused = assistantTray.add([...event.target.files]);
  if (refused) setResult($('assistant-result'), 'error', refused);
  event.target.value = '';
});
$('assistant-input').addEventListener('paste', (event) => {
  const files = [...(event.clipboardData?.files ?? [])];
  if (!files.length) return;
  event.preventDefault();
  const refused = assistantTray.add(files);
  if (refused) setResult($('assistant-result'), 'error', refused);
});
wireDrop($('assistant-form'), () => true, (files) => {
  const refused = assistantTray.add(files);
  if (refused) setResult($('assistant-result'), 'error', refused);
});
$('admin-assistant-back').addEventListener('click', () => showAdminAssistant(false));
$('setup-channels').addEventListener('click', () => openPanel('channels'));
$('channels-refresh').addEventListener('click', () => void loadChannels());
$('channels-help').addEventListener('click', () => openPanel('help'));
$('notifications-open').addEventListener('click', () => openPanel('notifications'));
$('notifications-help').addEventListener('click', () => openPanel('help'));
$('help-open').addEventListener('click', () => openPanel('help'));
$('settings-open').addEventListener('click', () => openPanel('settings'));
$('auto-update').addEventListener('change', (event) => void saveAutoUpdate(event.target.checked));
$('agent-updates').addEventListener('change', (event) => void saveAgentUpdates(event.target.value));
$('agents-update-all').addEventListener('click', () => void updateAllAgents());
$('new-no-agent-open').addEventListener('click', inPlace(() => openAgents(newProjects.state.node)));
$('admin-settings-open').addEventListener('click', () => showAdminSettings(true));
$('admin-settings-back').addEventListener('click', () => showAdminSettings(false));
$('server-refresh').addEventListener('click', () => void serverReader.refresh());
state.fileViewer = createFileViewer({ root: $('files'), t, icon, getToken: () => state.token, nodes: () => state.nodes,
  show: openFiles, turn: filesPlace.turn, send: hq.send, unauthorized: () => void signOut('web.login.signedOut'), hash: fileHash,
  push: (address) => history.pushState(fileEntryState(), '', address),
  markdown: (source, options) => markdown.document(source, options),
  changed: renderCrumbs,
});
$('files-open').addEventListener('click', () => {
  const project = projectsOnNode(state.overview, state.selected).find((entry) => entry.name === state.project);
  void state.fileViewer.open(state.selected, project?.cwd ?? null);
});
$('task-files').addEventListener('click', () => { if (state.task) void state.fileViewer.open(state.task.node, taskSession()?.cwd ?? null); });
$('task-state').addEventListener('click', showBackgroundFacts);
$('task-state').addEventListener('keydown', (event) => { if (activates(event)) { event.preventDefault(); showBackgroundFacts(); } });
$('files-back').addEventListener('click', leaveFiles);
document.addEventListener('keydown', onFilesKey);
addEventListener('pagehide', () => state.fileViewer?.close());
$('shell-new').addEventListener('click', () => {
  const project = projectsOnNode(state.overview, state.selected).find((entry) => entry.name === state.project);
  if (state.selected) void newShell(state.selected, project?.cwd ?? null);
});
// A Shell keeps running on its Node; only this page's connections to it pause.
addEventListener('pagehide', () => state.shellViews?.suspend());
addEventListener('pageshow', (event) => { if (event.persisted) state.shellViews?.resume(); });
matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => state.shellViews?.retheme());

$('projects-open').addEventListener('click', () => openPanel('projects'));
$('todos-open').addEventListener('click', () => openPanel('todos'));
$('assistant-open').addEventListener('click', () => openPanel('assistant'));
$('projects-refresh').addEventListener('click', () => void loadOverview());
function openLeader(name, navigate = true) {
  selectNode(name);
  if (!navigate) state.search?.take(history.state?.bossSearch);
  showOverview(navigate);
  renderAll();
  void loadHistory();
}
function clearOverviewScope() {
  openLeader(null);
}
$('waiting-open').addEventListener('click', () => {
  clearOverviewScope();
  $('waiting-title').setAttribute('tabindex', '-1');
  $('waiting-title').focus({ preventScroll: true });
  reveal($('waiting'), 'start');
});
$('navigation-open').addEventListener('click', () => setNavigationOpen(true));
$('navigation-close').addEventListener('click', () => setNavigationOpen(false));
$('navigation-backdrop').addEventListener('click', () => setNavigationOpen(false));
$('navigation').addEventListener('keydown', onNavigationKey);
// The trail follows whichever view shows, its heading, and the language.
const crumbsWatch = new MutationObserver(renderCrumbs);
for (const name of [...VIEWS, 'files']) crumbsWatch.observe($(name), { attributes: true, attributeFilter: ['hidden'] });
for (const id of ['overview-title', 'task-title', 'task-project', 'server-title', 'manage-title', 'projects-title', 'account-title', 'channels-title', 'settings-title', 'help-title', 'files-title', 'shell-title', 'shell-node']) {
  crumbsWatch.observe($(id), { childList: true, characterData: true, subtree: true });
}
// A terminal's state is words and a hue, both in the bar of a phone.
crumbsWatch.observe($('shell-state'), { childList: true, characterData: true, subtree: true, attributes: true, attributeFilter: ['class'] });
crumbsWatch.observe(document.documentElement, { attributes: true, attributeFilter: ['lang'] });
renderCrumbs();
// The account controls are a menu; leaving for another view closes it.
for (const id of ['account-open', 'sign-out']) $(id).addEventListener('click', () => closePopover($('account-menu')));
// So are a phone's view buttons, and what can be done with an open file. A button that comes or goes redraws the first,
// and another Leader's files, chosen in the second, are a page as those its buttons open.
watchMenu($('view-menu'), 'actions');
watchMenu($('files-menu'), 'file');
$('files-menu').addEventListener('change', (event) => { if (event.target.matches('select')) closePopover($('files-menu')); }, { capture: true });
new MutationObserver(() => renderBarActions(fileLayerOpen() ? null : VIEWS.find((name) => !$(name).hidden)))
  .observe($('view-menu'), { attributes: true, attributeFilter: ['hidden'], subtree: true });
phoneWide.addEventListener('change', () => renderBarActions(fileLayerOpen() ? null : VIEWS.find((name) => !$(name).hidden)));
phoneWide.addEventListener('change', () => { setNavigationOpen(false); closePopover($('files-menu')); });
// A task's facts lie open in the panel beside the work, and fold away above the conversation.
const besideWork = matchMedia('(min-width: 1280px)');
// On a phone the bar and the box fold away while the Boss reads, and come back at the page's home end (ADR-0045).
state.bars = createBarFolding({
  app: $('app'),
  media: matchMedia('(max-width: 760px), (max-height: 500px) and (any-pointer: coarse)'),
  scroller: () => {
    const view = VIEWS.find((name) => !$(name).hidden);
    if (!view || view === 'shell' || view === 'new') return null;
    return view === 'task' ? $('task-thread') : view === 'assistant' ? $('assistant-thread') : $('main-content');
  },
  // A conversation's home is its newest end, where it follows what arrives; a list's is its top.
  home: (scroller) => (scroller === $('task-thread') ? taskThread.atEnd()
    : scroller === $('assistant-thread') ? assistant.atEnd() : scroller.scrollTop <= 4),
  // What is looked for stands in the bar, to be read and changed.
  foldable: () => !panelSheet.open && !state.navigationOpen && !$('app').classList.contains('side-open') && !fileLayerOpen()
    && $('search').hidden && !state.find?.on,
  // The box folds only while it is empty and nobody is in it; a plan waiting on the Boss keeps it open. A phone's is one line already.
  dockFoldable: () => {
    if (phoneWide.matches) return false;
    const view = !$('task').hidden ? $('task') : !$('assistant').hidden ? $('assistant') : null;
    const dock = view?.querySelector('.dock');
    const box = dock?.querySelector('textarea');
    return !!box && !box.value && !dock.contains(document.activeElement) && !dock.querySelector('.composer-attachments > li')
      && (view !== $('task') || $('task-plan').hidden);
  },
});
$('task-facts').open = besideWork.matches;
besideWork.addEventListener('change', () => { $('task-facts').open = besideWork.matches; });
// The panel beside the work and side chats, as this browser keeps them.
readPanel();
applyPanelWidths();
renderWorkspace();
renderPanel();
// The overview shows Activity in the panel; a task, its Properties. A phone's Activity is a page, seen once the overview has gone.
const panelViews = new MutationObserver(renderPanel);
for (const name of ['overview', 'activity']) panelViews.observe($(name), { attributes: true, attributeFilter: ['hidden'] });
panelWide.addEventListener('change', renderPanel);
addEventListener('resize', () => {
  if (panelState.frame) return;
  panelState.frame = requestAnimationFrame(() => {
    panelState.frame = 0;
    if (!panelState.dragging) renderWorkspace();
    renderPanel();
  });
});
const openWorkspace = () => changeWorkspace(workspacePanel.width);
$('workspace-toggle').addEventListener('click', () => {
  if (workspacePanel.folded) openWorkspace();
  else changeWorkspace(0);
});
edgeDrag($('workspace-handle'), {
  width: workspaceWidth, min: WORKSPACE_MIN, max: workspaceLimit, growsRight: true, fold: 166,
  preview: renderWorkspace,
  commit: changeWorkspace,
  unfold: () => { if (workspacePanel.folded) openWorkspace(); },
});
$('panel-toggle').addEventListener('click', () => {
  if (panelWide.matches) foldPanel(!panelState.folded);
  else if (panelSheet.open) closePanelSheet();
  else openPanelSheet();
});
for (const id of ['activity-close', 'task-summary-close', 'panel-backdrop']) $(id).addEventListener('click', () => closePanelSheet());
document.addEventListener('keydown', (event) => {
  if (panelSheet.open && !event.defaultPrevented && escapePressed(event)) {
    event.preventDefault();
    closePanelSheet();
  }
});
// Wide enough for the panel beside the work again, it is no longer over it.
panelWide.addEventListener('change', () => { if (panelWide.matches) closePanelSheet(false); });
// On a phone, side chats open from the conversation's ⋯ page, which counts them (ADR-0053).
const sideMirror = () => {
  $('task-side-sheet').hidden = $('task-side-open').hidden;
  $('task-side-sheet-count').textContent = $('task-side-count').textContent;
};
const sideWatch = new MutationObserver(sideMirror);
sideWatch.observe($('task-side-open'), { attributes: true, attributeFilter: ['hidden'] });
sideWatch.observe($('task-side-count'), { childList: true, characterData: true, subtree: true });
sideMirror();
$('task-side-sheet').addEventListener('click', () => {
  closePanelSheet(false);
  $('task-side-open').click();
});
edgeDrag($('panel-handle'), {
  width: () => panelState.folded ? 0 : railWidth(),
  min: PANEL_MIN,
  fold: PANEL_FOLD_BELOW,
  preview: (next) => {
    if (next === null) {
      applyPanelWidths();
      renderPanel();
      return;
    }
    $('app').classList.toggle('panel-folded', next === 0);
    if (next > 0) document.documentElement.style.setProperty('--rail-w', `${next}px`);
    setEdgeValue($('panel-handle'), next, 0, panelState.room);
  },
  commit: (next) => {
    // Folded by a drag, the panel comes back at the width it had before.
    if (next > 0) panelState.width = next;
    applyPanelWidths();
    foldPanel(next === 0);
  },
  unfold: () => { if (panelState.folded) foldPanel(false); },
});
edgeDrag($('side-handle'), {
  width: () => $('task-side').getBoundingClientRect().width,
  min: SIDE_MIN,
  fold: null,
  preview: (next) => {
    if (next === null) applyPanelWidths();
    else document.documentElement.style.setProperty('--side-w', `${next}px`);
  },
  commit: (next) => {
    panelState.side = next;
    try { localStorage.setItem(SIDE_WIDTH_KEY, String(next)); } catch { /* Kept in this tab only. */ }
    applyPanelWidths();
    setEdgeValue($('side-handle'), next, SIDE_MIN, panelState.room);
  },
});
$('side-handle').addEventListener('focus', () => {
  measurePanelRoom();
  setEdgeValue($('side-handle'), $('task-side').getBoundingClientRect().width, SIDE_MIN, panelState.room);
});
state.search = createSearch({
  ask: (node, { text, archive, scope }) => {
    const query = new URLSearchParams({ q: text, archive });
    for (const name of ['project', 'repository']) if (scope[name] !== null) query.set(name, scope[name]);
    return api('GET', `/api/v1/nodes/${enc(node)}/search?${query}`);
  },
  nodes: () => state.nodes, known: knownSession, user: () => state.me?.id ?? null, createFinder, changed: searchChanged,
});
state.find = createFind({
  bar: $('find'), field: $('find-text'), count: $('find-count'), older: $('find-older'), newer: $('find-newer'), close: $('find-close'),
  list: $('task-lines'), thread: taskThread, createFinder,
  closed: () => {
    state.layers?.closed('find');
    if (!$('task').hidden && $('find').contains(document.activeElement)) $('task-thread').focus({ preventScroll: true });
  },
});
state.phone = createPhone({
  $, el, icon, state, media: phoneWide, layers, isolate, keyOf, domKey, timeOf, taskHash, serverHash, inPlace,
  openTask, openServer, openShell, openCategory, taskSession, confirmation, killQuestion,
  view: () => VIEWS.find((name) => !$(name).hidden),
  known: knownSession,
  online: nodeOnline,
  waiting: waitingItems,
  inView: visibleWaiting,
  redraw: renderSessions,
  archive: (session, archived) => void changeArchive(session, archived),
  // What a search found, and what its page says around it (ADR-0061).
  search: state.search,
  searchLines: linesOfSearch,
  searchPlace,
  searchFor: (text) => {
    $('search-text').blur();
    searchFor(text);
  },
  openFound,
  watchEnd: watchFoundEnd,
  kill: (session) => void steer(session, 'kill'),
  tabs: () => workspaceTabs,
  openList: clearOverviewScope,
  openPage: openPanel,
  // The Secretary's page is a conversation: its newest end is where it starts.
  toTop: (page) => (page === 'assistant' ? assistant.follow() : mainPlace.turn(placeOf(page), { top: true })),
  pick: ({ node, project }) => {
    $('new-node').value = node;
    if (newProjects.state.node === node && !newProjects.state.loading && newProjects.state.projects.some((entry) => entry.name === project)) newProjects.choose(project);
    else void newProjects.open(node, project);
  },
  // Turned on its side, or a window dragged wide: the page is laid out again, and what only a phone has as a page gives way to the list.
  rearranged: () => {
    if (state.phone.on && state.search.on && !$('overview').hidden) history.replaceState(overviewState(), '', '#search');
    followHash();
    renderAll();
    renderTask();
    renderCrumbs();
    if (!$('system').hidden) renderSystem();
  },
});
state.phone.arrange();
setNavigationOpen(false, false);
$('account-open').addEventListener('click', () => openPanel('account'));
$('add-node').addEventListener('submit', (event) => void addNode(event));
$('add-node-open').addEventListener('click', () => {
  state.addNodeOpen = $('add-node').hidden;
  if (state.addNodeOpen) mainPlace.away($('add-node'));
  else mainPlace.back();
  renderAddNode();
  if (state.addNodeOpen) $('add-node-name').focus({ preventScroll: true });
});
$('add-user').addEventListener('submit', (event) => void addUser(event));
$('admin-refresh').addEventListener('click', () => void loadUsers());
$('new-node').addEventListener('change', loadNewTaskNode);
$('new-project').addEventListener('change', () => newProjects.choose($('new-project').value));
$('projects-add').addEventListener('click', () => openAddProject());
$('project-node').addEventListener('change', loadProjectNode);
$('add-project').addEventListener('submit', (event) => void saveProject(event));
$('project-cancel').addEventListener('click', cancelAddProject);
$('project-directory-go').addEventListener('click', () => void directories.browse($('project-directory-path').value));
$('project-directory-path').addEventListener('keydown', (event) => {
  if (enterPressed(event)) {
    event.preventDefault();
    void directories.browse($('project-directory-path').value);
  }
});
$('project-directory-home').addEventListener('click', () => void directories.browse());
$('project-directory-up').addEventListener('click', () => {
  const parent = directories.state.listing?.parent;
  if (parent) void directories.browse(parent);
});
$('project-directory-refresh').addEventListener('click', () => void directories.browse($('project-directory-path').value || null));
$('project-directory-path').addEventListener('input', renderProjectSave);
$('project-directory-new').addEventListener('click', openDirectoryCreate);
$('project-directory-name').addEventListener('input', renderDirectoryCreate);
$('project-directory-name').addEventListener('keydown', directoryNameKey);
$('project-directory-create-go').addEventListener('click', () => void createProjectDirectory());
$('project-directory-create-cancel').addEventListener('click', cancelDirectoryCreate);
$('new-task').addEventListener('submit', (event) => void startTask(event));
$('new-agent').addEventListener('change', renderModes);
$('new-model').addEventListener('change', () => {
  const chosen = $('new-model').value;
  newModelOther = chosen === OTHER_MODEL;
  if (!newModelOther) chooseNewModel(chosen);
  renderNewOptions();
  saveNewOptions();
  if (!newModelOther) return;
  $('new-model-id').focus({ preventScroll: true });
  reveal($('new-model-id'));
});
$('new-model-id').addEventListener('input', () => {
  chooseNewModel($('new-model-id').value.trim());
  renderNewEfforts();
  renderNewModelHint();
  renderPermissionModes();
});
$('new-model-id').addEventListener('change', saveNewOptions);
// Enter fills in a model ID; it neither sends the task's message nor creates a conversation.
$('new-model-id').addEventListener('keydown', (event) => {
  if (!enterPressed(event)) return;
  event.preventDefault();
  saveNewOptions();
});
$('task-settings-model-id').addEventListener('keydown', (event) => { if (enterPressed(event)) event.preventDefault(); });
$('new-prompt').addEventListener('input', newPromptChanged);
$('new-effort').addEventListener('change', () => {
  newOptionsDraft.reasoning_effort = $('new-effort').value;
  saveNewOptions();
});
$('new-work-mode').addEventListener('change', () => {
  newOptionsDraft.work_mode = $('new-work-mode').value;
  saveNewOptions();
  renderNewOptions();
});
$('new-options-refresh').addEventListener('click', () => void agentOptions.refresh());
$('new-mode').addEventListener('change', () => {
  newOptionsDraft.mode = $('new-mode').value;
  saveNewOptions();
  renderPermissionModes();
});
$('task-composer').addEventListener('submit', (event) => void sendPrompt(event));
$('task-mode').addEventListener('change', () => {
  state.task.nextMode = $('task-mode').value;
  sessionSettingsEditor.render();
  renderTaskPlanning();
});
wireLists(document, layers);
// The grey Mode chip, pressed, says why it is grey.
$('task-mode-field').addEventListener('click', () => { if ($('task-mode').disabled) showModeBusy(); });
$('task-implement').addEventListener('click', (event) => void sendPrompt(event, true));
$('task-keep-planning').addEventListener('click', () => {
  const session = taskSession();
  if (session?.plan_confirmation) void respondToPlan(session, 'continue_planning');
});
$('task-text').addEventListener('input', () => {
  composerChanged();
  renderSendButton();
});
/** Files come from the paperclip, a paste or a drop onto the box, wherever it takes them. */
function wireAttachments(form, button, input, box, can, add) {
  button.addEventListener('click', () => input.click());
  input.addEventListener('change', () => {
    add([...input.files]);
    input.value = '';
  });
  wirePaste(box, can, add);
  wireDrop(form, can, add);
}
wireAttachments($('task-composer'), $('task-attach'), $('task-attach-input'), $('task-text'), attachmentsAvailable, addAttachments);
wireAttachments($('new-task'), $('new-attach'), $('new-attach-input'), $('new-prompt'), newAttachmentsAvailable, addNewAttachments);
$('task-send').addEventListener('click', (event) => {
  if ($('task-send').dataset.action !== 'stop') return;
  // Stop goes to the agent, not into the form.
  event.preventDefault();
  const session = taskSession();
  if (!session) return;
  void steer(session, 'interrupt').then(renderSendButton);
  renderSendButton();
});
$('task-stop').addEventListener('click', () => {
  const session = taskSession();
  if (session) void steer(session, 'interrupt');
});
$('task-pin').addEventListener('click', () => {
  const session = taskSession();
  if (session) void changePin(session, 'task');
});
$('task-archive').addEventListener('click', () => {
  const session = taskSession();
  if (session) void changeArchive(session, !isArchived(session));
});
$('search-open').addEventListener('click', () => {
  state.search.start({ filter: state.states, scope: listScope() });
  openPanel('search');
});
const searchTyped = (event) => {
  if (!written(event)) return;
  const text = $('search-text').value;
  // On a wide screen an empty field is no search: the list is itself again.
  if (!state.phone.on && !text.trim()) return stopSearch();
  if (!state.search.on) state.search.start({ filter: state.states, scope: listScope() });
  $('search-clear').hidden = text === '';
  renderRecentSearches();
  state.search.type(text);
};
for (const type of ['input', 'compositionend']) $('search-text').addEventListener(type, searchTyped);
// Enter, or the search key of a phone's keyboard: what was typed is looked for at once, and is offered again.
$('search-field').addEventListener('submit', (event) => {
  event.preventDefault();
  if (!state.search.on) return;
  state.search.now();
  state.search.remember();
  if (state.phone.on) $('search-text').blur();
});
$('search-field').addEventListener('keydown', (event) => {
  if (!escapePressed(event) || $('search-text').value === '') return;
  event.preventDefault();
  $('search-clear').click();
});
for (const type of ['focusin', 'focusout']) $('search-field').addEventListener(type, () => setTimeout(renderRecentSearches, 0));
// A press in it leaves the cursor in the field.
$('search-field').addEventListener('mousedown', (event) => { if (event.target.closest('button')) event.preventDefault(); });
$('search-clear').addEventListener('click', () => {
  if (!state.phone.on) stopSearch();
  else {
    $('search-text').value = '';
    state.search.type('');
  }
  $('search-text').focus({ preventScroll: true });
});
$('search-everywhere').addEventListener('click', () => state.search.widen());
$('search-in-all').addEventListener('click', () => state.search.show('all'));
// The results are being read: a phone's keyboard gives them its room.
$('search').addEventListener('touchmove', () => $('search-text').blur(), { passive: true });
$('task-find').addEventListener('click', () => {
  closePanelSheet(false);
  openFind();
});
$('sessions-filter').addEventListener('change', (event) => {
  if (state.search.on) return state.search.show(event.target.value);
  state.states = event.target.value;
  if (state.states === 'unarchived') localStorage.removeItem(STATES_KEY);
  else localStorage.setItem(STATES_KEY, state.states);
  renderSessions();
  if (historyArchiveFor(state.states) !== state.historyArchive) void loadHistory();
});
document.addEventListener('keydown', onKey);
document.addEventListener('click', restoreSound);
document.addEventListener('keydown', restoreSound);
addEventListener('hashchange', () => {
  state.followed = null;
  // The view first, so a card is followed where it now stands.
  arrive();
  follow();
});
addEventListener('popstate', arrive);
/** The browser is at another step: Back may only have closed what lay over the page (ADR-0053). */
function arrive() {
  const inside = !$('app').hidden;
  if (inside && layers.arrived()) return;
  closeList();
  if (inside) followHash();
  else if (!$('admin').hidden) {
    layers.report();
    followAdminHash();
  }
}
addEventListener('pagehide', () => {
  rememberTaskReading();
  statusReader.close();
  state.hubPermissionRequest++;
  hubUpdates.close();
  renderHubUpdate();
  state.sound?.dispose();
  state.sound = null;
});
addEventListener('pageshow', (event) => {
  if (event.persisted && (!$('system').hidden || !$('admin-system').hidden)) statusReader.open(state.me?.role === 'admin');
  if (event.persisted && state.me?.role === 'admin') hubUpdates.open();
  if (event.persisted && state.me?.role === 'user' && !$('system').hidden) void refreshHubPermission();
  if (event.persisted && state.me?.role === 'user') startSound();
});

// A page kept open (a phone's app above all, which has no reload of its own) becomes
// HQ's current one as it opens or comes back into view, and says so while in use (ADR-0047).
// Its connections may have died meanwhile, with neither end told (ADR-0054).
addEventListener('pageshow', (event) => {
  if (!event.persisted) return;
  returned();
  void pageFreshness.check(true);
});
document.addEventListener('visibilitychange', () => {
  // The system may take a page away while nobody sees it, without a word to the page.
  if (document.hidden) return rememberTaskReading();
  returned();
  void pageFreshness.check(true);
});
addEventListener('online', returned);
setInterval(() => { if (!document.hidden) void pageFreshness.check(); }, 60_000);
void pageFreshness.check(true);
listenToApp();

/**
 * The Android app opens a tapped notification's conversation with this: at its newest, even when
 * it is the one already open, wherever the Boss was reading in it.
 */
globalThis.bossOpen = (hash) => {
  const task = TASK_HASH.exec(hash);
  if (task) state.toNewest = keyOf({ node: decodeURIComponent(task[1]), session_id: decodeURIComponent(task[2]) });
  // Its own handler opens another conversation, and takes away a file or a page over this one.
  if (location.hash !== hash) location.hash = hash;
  if (!task || $('task').hidden || !state.task || keyOf(state.task) !== state.toNewest) return;
  state.toNewest = null;
  forgetTaskReading(state.task.node, state.task.session_id);
  state.task.resumeAt = null;
  state.sideChats?.close(false);
  layers.close();
  showView('task');
  taskThread.follow();
  renderTask();
  void reread();
};
// One tapped before this page was there (boot.js).
if (boot.opened) globalThis.bossOpen(boot.opened);

const reason = sessionStorage.getItem('boss.hub.reason');
sessionStorage.removeItem('boss.hub.reason');
void begin(storedToken());

/** Goes in with the sign-in kept here, trying until HQ answers; only without one, or when HQ says it has ended, is one asked for. */
async function begin(token) {
  let key = reason;
  if (token) {
    const answer = await boot.run(() => ask(token));
    if (!answer.ended) return enter(token, answer);
    forgetToken();
    key = 'web.login.signedOut';
  }
  boot.done();
  $('login').hidden = false;
  if (key) $('login-error').textContent = localise({ text: key, key });
}
