/**
 * The page's logic, with no DOM and no network, so node:test can import it as it is.
 *
 * Everything here that describes an Approval mirrors the Connectors' summaries on
 * purpose: what the Operator is agreeing to must read the same on every surface.
 */

const MAX_CODE_LINES = 14;
const MAX_LINE = 160;

/* ── words ──────────────────────────────────────────────────────────────── */

/**
 * The page's words come from the Hub's catalogs (`/locales/<tag>.json`), through the
 * same translator the Connectors use (`/i18n.js`). Until one is set every message is
 * its own key: wrong enough to notice, and nothing here has English of its own.
 */
let i18n = { language: 'en', t: (key) => key, has: () => false };

export function setTranslator(translator) {
  i18n = translator;
}

export const t = (key, params) => i18n.t(key, params);

/** Older Hubs have no permission field; only their Admin may update. */
export function canUpdateHub(user) {
  return user?.role === 'admin' || user?.role === 'user' && user.permissions?.update === true;
}

/** A terminal origin alone says nothing about whether its prompt has been drawn. */
export function terminalPromptHint(approval) {
  return approval.terminal_prompt === true ? t('web.card.terminalRace') : '';
}

/** `key` when the catalog has it, else `fallback` — for words that arrive from outside. */
function known(key, params, fallback) {
  return i18n.has(key) ? i18n.t(key, params) : fallback;
}

/** A Node's notice or an API error in the page's language, else as it was sent. */
export function localise({ text, key, params }) {
  return typeof key === 'string' && i18n.has(key) ? i18n.t(key, params ?? {}) : text;
}

/**
 * What a Node without a feature needs. One whose Runtime has yet to take an update it
 * already has needs nothing more, so it is not told to update again.
 */
export function missingFeatureKey(nodes, name, key) {
  const node = nodes?.find((entry) => entry.name === name);
  return node?.online && node.report?.execution?.update_pending === true ? 'nodeUpdate.pending' : key;
}

/** What went wrong with an API call, from its error body. */
export function errorText(status, body) {
  const error = body?.error;
  if (error?.key) return localise({ text: error.message, key: error.key, params: error.params });
  if (error?.code && i18n.has(`web.apiError.${error.code}`)) return t(`web.apiError.${error.code}`);
  return error?.message ?? t('web.outcome.failed', { status });
}

/**
 * A folder choice belongs to one Node. A newer browse or reset invalidates every
 * older answer, including when a person switches A → B → A before A replies.
 */
export function createDirectoryBrowser(query, changed = () => {}) {
  const state = { node: null, listing: null, selected: null, requested: null, loading: false, error: null };
  let request = 0;
  return {
    state,
    reset(node) {
      request++;
      Object.assign(state, { node, listing: null, selected: null, requested: null, loading: false, error: null });
      changed();
    },
    async browse(path = null) {
      if (!state.node) return;
      const node = state.node;
      const current = ++request;
      Object.assign(state, { requested: path, loading: true, error: null });
      changed();
      const result = await query(node, path);
      if (current !== request) return;
      state.loading = false;
      state.listing = result.status === 200 ? result.body : null;
      state.error = result.status === 200 ? null : result;
      changed();
    },
    choose() {
      if (state.loading || !state.listing || state.listing.node !== state.node) return false;
      state.selected = state.listing;
      changed();
      return true;
    },
  };
}

/** A project list and selection belong to one Node; a late reply cannot restore an old choice. */
export function createProjectReader(query, changed = () => {}) {
  const state = { node: null, projects: [], selected: null, agents: [], modes: {}, mode_defaults: {}, session_options: false, session_attachments: false, attachment_limit: undefined, project_add: false, loading: false, error: null };
  let generation = 0;
  return {
    state,
    async open(node, preferred = null) {
      const wanted = preferred ?? (state.node === node ? state.selected?.name : null);
      const current = ++generation;
      Object.assign(state, { node, projects: [], selected: null, agents: [], modes: {}, mode_defaults: {}, session_options: false, session_attachments: false, attachment_limit: undefined, project_add: false, loading: !!node, error: null });
      changed();
      if (!node) return;
      let result;
      try { result = await query(node); } catch { result = { status: 0, body: null }; }
      if (current !== generation) return;
      state.loading = false;
      if (result.status === 200 && result.body.node === node) {
        const data = result.body;
        Object.assign(state, {
          projects: data.projects, agents: data.agents ?? [], modes: data.modes ?? {}, mode_defaults: data.mode_defaults ?? {},
          session_options: data.session_options === true, session_attachments: data.session_attachments === true, attachment_limit: data.attachment_limit, project_add: data.project_add === true,
        });
        state.selected = state.projects.find((project) => project.name === wanted)
          ?? (state.projects.length === 1 ? state.projects[0] : null);
      } else state.error = result;
      changed();
    },
    choose(name) {
      state.selected = !state.loading ? state.projects.find((project) => project.name === name) ?? null : null;
      changed();
    },
  };
}

/** Project ids belong to a Node; display names and Repository membership are not ids. */
export function projectsOnNode(overview, node) {
  const projects = new Map();
  for (const group of overview?.groups ?? []) {
    for (const member of group.projects) if (member.node === node) projects.set(member.name, member);
  }
  return [...projects.values()].sort((a, b) => {
    const left = projectDisplayName(a.name, a.cwd);
    const right = projectDisplayName(b.name, b.cwd);
    return left < right ? -1 : left > right ? 1 : a.cwd < b.cwd ? -1 : a.cwd > b.cwd ? 1 : 0;
  });
}

export const projectHash = (node, project) => `#project=${encodeURIComponent(node)}/${encodeURIComponent(project)}`;

export function readProjectRoute(hash) {
  const match = /^#project=([^/]+)\/([^/]+)$/.exec(hash);
  if (!match) return null;
  try { return { node: decodeURIComponent(match[1]), project: decodeURIComponent(match[2]) }; }
  catch { return null; }
}

/** Projects belong to one Node; a Repository can span several. */
export function matchesScope(session, node, project = null, repository = null) {
  return (node === null || session.node === node)
    && (project === null || session.project === project)
    && (repository === null || session.repository === repository);
}

/** Metadata belongs to the exact Node, folder and agent; old replies cannot change a new choice. */
export function createAgentOptionsReader(query, changed = () => {}) {
  const state = { context: null, options: null, loading: false, error: null };
  let generation = 0;
  const close = () => {
    generation++;
    Object.assign(state, { context: null, options: null, loading: false, error: null });
  };
  const refresh = async () => {
    if (!state.context) return;
    const context = state.context;
    const current = ++generation;
    state.loading = true;
    state.error = null;
    changed();
    let result;
    try { result = await query(context.node, context.agent, context.cwd); }
    catch { result = { status: 0, body: null }; }
    if (current !== generation) return;
    state.loading = false;
    if (result.status === 200) {
      const options = result.body.options;
      // Codex can return to its native Default mode even when a Node lists only
      // the Plan preset. Keep that explicit choice distinct from no override.
      state.options = context.agent === 'codex' && options.work_modes.includes('plan') && !options.work_modes.includes('default')
        ? { ...options, work_modes: ['default', ...options.work_modes] }
        : options;
      state.error = result.body.error ? result : null;
    } else {
      state.options = null;
      state.error = result;
    }
    changed();
  };
  return {
    state,
    open(node, agent, cwd) {
      if (state.context?.node === node && state.context.agent === agent && state.context.cwd === cwd) return;
      close();
      state.context = { node, agent, cwd };
      return refresh();
    },
    close,
    refresh,
  };
}

/** An alias and its resolved ID have the same native capabilities. Exact aliases win. */
export function agentModelOption(options, model) {
  const wanted = model || options?.default_model;
  return options?.models.find((entry) => entry.id === wanted)
    ?? options?.models.find((entry) => entry.resolved_model === wanted)
    ?? null;
}

/** An unknown custom model can use the agent-wide choices; a known model uses only its own. */
export function reasoningEfforts(options, model) {
  return agentModelOption(options, model)?.reasoning_efforts ?? options?.reasoning_efforts ?? [];
}

/** An empty, reported list is different from capabilities an older agent never sent. */
export function reasoningEffortsKnown(options, model) {
  const selected = agentModelOption(options, model);
  return selected ? selected.reasoning_efforts_known !== false
    : Boolean(options && !options.incomplete && (options.reasoning_efforts.length > 0 || options.models.length > 0));
}

/** Native defaults are shown as information, never converted into an override. */
export function reasoningDefault(options, model) {
  const effort = options?.default_reasoning_effort ?? agentModelOption(options, model)?.default_reasoning_effort;
  return effort && reasoningEfforts(options, model).includes(effort)
    ? t('web.newTask.effortDefault', { effort: reasoningLabel(effort) })
    : t('common.mode.default');
}

/**
 * The model menu's "Other model ID…" entry. The Hub refuses a model ID that holds a
 * control character, so no agent's or Operator's ID can be mistaken for it.
 */
export const OTHER_MODEL = '\u0000other';

/** The Project's or the Leader's configuration names the default model. An older Leader does not say. */
export const modelConfigured = (options) => ['project', 'leader'].includes(options?.default_model_source);

function modelDefaultLabel(options) {
  if (!options?.default_model) return t('common.mode.default');
  const key = !modelConfigured(options) ? 'web.newTask.modelDefault'
    : options.default_model_source === 'project' ? 'web.newTask.modelProjectDefault' : 'web.newTask.modelLeaderDefault';
  return t(key, { model: options.default_model });
}

/**
 * The model menu: the default, every model in the Node's catalog, a chosen ID
 * the catalog does not list, then "Other model ID…". A menu rather than suggestions
 * under a text field: a browser suggests only entries matching the text already in the
 * field, so a remembered model used to hide every other one.
 */
export function modelChoices(options, model, brief = null) {
  const choices = [{ value: '', label: modelDefaultLabel(options) }];
  for (const entry of options?.models ?? []) {
    if (!entry.id || entry.id === OTHER_MODEL || choices.some((choice) => choice.value === entry.id)) continue;
    choices.push({ value: entry.id, label: entry.resolved_model && entry.id !== brief ? `${entry.label} · ${entry.resolved_model}` : entry.label });
  }
  if (model && !choices.some((choice) => choice.value === model)) choices.push({ value: model, label: model });
  choices.push({ value: OTHER_MODEL, label: t('web.newTask.modelOther') });
  return choices;
}

/** Says so when the chosen model is one this Node's catalog does not list. */
export function modelHint(options, model) {
  if (!options?.models.length || !model) return '';
  return agentModelOption(options, model) ? '' : t('web.newTask.modelCustom');
}

/** The choices without an effort or a work mode that the agent or the chosen model does not offer. */
export function normaliseSessionOptions(options, values) {
  const efforts = reasoningEfforts(options, values.model);
  return {
    ...values,
    model: values.model || '',
    reasoning_effort: !reasoningEffortsKnown(options, values.model) || efforts.includes(values.reasoning_effort) ? values.reasoning_effort || '' : '',
    work_mode: options?.work_modes.includes(values.work_mode) ? values.work_mode : '',
  };
}

/** A later refresh or another server selection owns the view, even if replies arrive out of order. */
export function createServerReader(query, changed = () => {}) {
  const state = { node: null, info: null, loading: false, error: null };
  let request = 0;
  return {
    state,
    open(node, cached = null) {
      request++;
      Object.assign(state, { node, info: cached, loading: false, error: null });
      changed();
    },
    async refresh() {
      if (!state.node) return;
      const current = ++request;
      state.loading = true;
      state.error = null;
      changed();
      const result = await query(state.node);
      if (request !== current) return;
      state.loading = false;
      if (result.status === 200) state.info = result.body;
      else {
        state.error = result;
        if (result.status === 404 || result.status === 403) state.info = null;
      }
      changed();
    },
  };
}

/** Owns status polling and invalidates late replies when leaving or changing a chart. */
export function createStatusReader(
  overview,
  history,
  changed = () => {},
  timers = { set: setInterval.bind(globalThis), clear: clearInterval.bind(globalThis) },
) {
  const state = {
    active: false, admin: false, info: null, loading: false, error: null,
    target: null, range: '24h', history: null, historyLoading: false, historyError: null,
  };
  let generation = 0;
  let chartRequest = 0;
  let timer = null;
  const eligible = () => state.admin || state.target !== null;
  async function loadHistory() {
    if (!state.active || !eligible()) return;
    const request = ++chartRequest;
    state.historyLoading = true;
    state.historyError = null;
    changed();
    const result = await history(state.target, state.range, state.admin);
    if (!state.active || request !== chartRequest) return;
    state.historyLoading = false;
    if (result.status === 200) {
      state.history = result.body;
      state.historyError = null;
    } else {
      state.historyError = result;
      if (result.status === 403 || result.status === 404) state.history = null;
    }
    changed();
  }
  async function refresh() {
    if (!state.active || state.loading) return;
    const request = ++generation;
    state.loading = true;
    state.error = null;
    changed();
    const result = await overview();
    if (!state.active || request !== generation) return;
    state.loading = false;
    if (result.status === 200) {
      state.info = result.body;
      if (!state.admin && !state.info.nodes?.some((node) => node.name === state.target)) {
        state.target = state.info.nodes?.[0]?.name ?? null;
        state.history = null;
        state.historyError = null;
        chartRequest++;
        state.historyLoading = false;
      }
    } else {
      state.error = result;
      if (result.status === 403 || result.status === 401) {
        state.info = null;
        state.history = null;
        chartRequest++;
        state.historyLoading = false;
      }
    }
    changed();
    if (!state.error && eligible() && !state.historyLoading) await loadHistory();
  }
  return {
    state, refresh,
    open(admin = false) {
      if (state.active) return;
      if (admin !== state.admin) {
        state.info = null;
        state.history = null;
        state.target = null;
      }
      state.admin = admin;
      state.active = true;
      timer = timers.set(() => {
        if (!state.historyLoading) void refresh();
      }, 60_000);
      void refresh();
    },
    close() {
      state.active = false;
      generation++;
      chartRequest++;
      if (timer !== null) timers.clear(timer);
      timer = null;
      state.loading = false;
      state.historyLoading = false;
    },
    select(target, range = state.range) {
      if (!['1h', '24h', '7d'].includes(range)) return;
      state.target = target;
      state.range = range;
      state.history = null;
      state.historyError = null;
      void loadHistory();
    },
  };
}

export function formatPercent(value) {
  return typeof value === 'number' && Number.isFinite(value)
    ? new Intl.NumberFormat(i18n.language, { style: 'percent', maximumFractionDigits: 1 }).format(value)
    : t('web.server.unknown');
}

/** Mean and peak paths share the same gaps, including a missing individual metric. */
export function metricSeries(history, key, width = 640, height = 160) {
  const segments = [];
  let segment = null;
  for (const point of history?.points ?? []) {
    const value = point[key];
    if (!value || point.break_before) segment = null;
    if (!value) continue;
    if (!segment) {
      segment = [];
      segments.push(segment);
    }
    segment.push({
      x: Math.max(0, Math.min(width, (point.at - history.from) / Math.max(1, history.to - history.from) * width)),
      y: (1 - value.mean) * height,
      peakY: (1 - value.peak) * height,
      point,
    });
  }
  return segments;
}

export function metricSummary(history, key) {
  const points = (history?.points ?? []).filter((point) => point[key] !== null);
  const count = points.reduce((sum, point) => sum + point.samples, 0);
  if (!count) return t('web.status.noSamples');
  const mean = points.reduce((sum, point) => sum + point[key].mean * point.samples, 0) / count;
  const peak = Math.max(...points.map((point) => point[key].peak));
  return t('web.status.summary', { mean: formatPercent(mean), peak: formatPercent(peak) });
}

/* ── formatting ─────────────────────────────────────────────────────────── */

export function formatDuration(ms) {
  if (ms < 1_000) return t('common.duration.ms', { n: Math.max(0, Math.round(ms)) });
  if (ms < 59_950) return t('common.duration.seconds', { n: (ms / 1_000).toFixed(1) });
  const totalSeconds = Math.round(ms / 1_000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (minutes < 60) return t('common.duration.minutes', { m: minutes, s: String(seconds).padStart(2, '0') });
  return t('common.duration.hours', { h: Math.floor(minutes / 60), m: String(minutes % 60).padStart(2, '0') });
}

/** A size in bytes as a person reads one: `548 MB`, `2.0 GB`. */
export function formatBytes(bytes) {
  const units = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];
  let value = Math.max(0, bytes);
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return `${unit === 0 || value >= 10 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`;
}

/** How long a machine has been up, from seconds: minutes, then hours, then days. */
export function formatUptime(seconds) {
  const ms = Math.max(0, seconds) * 1_000;
  if (ms < 60_000) return formatDuration(Math.round(ms / 1_000) * 1_000);
  if (ms < 86_400_000) return formatDuration(Math.round(ms / 60_000) * 60_000);
  const hours = Math.floor(ms / 3_600_000);
  return t('common.duration.days', { d: Math.floor(hours / 24), h: hours % 24 });
}

export function formatCost(usd) {
  if (usd === null || usd === undefined || usd <= 0) return null;
  return usd < 0.01 ? '<$0.01' : `$${usd.toFixed(2)}`;
}

/** "3m ago", for a list the eye scans rather than reads. */
export function formatAgo(ms) {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) return t('web.ago.seconds', { n: seconds });
  if (seconds < 3600) return t('web.ago.minutes', { n: Math.round(seconds / 60) });
  if (seconds < 86_400) return t('web.ago.hours', { n: Math.round(seconds / 3600) });
  return t('web.ago.days', { n: Math.round(seconds / 86_400) });
}

/** On a phone's rows: what moved within the last minute moved just now. */
export function formatAge(ms) {
  return ms < 60_000 ? t('web.ago.now') : formatAgo(ms);
}

/** "3d", for what has not moved in days: its row has room for no more. */
export function formatDays(ms) {
  return new Intl.NumberFormat(i18n.language, { style: 'unit', unit: 'day', unitDisplay: 'narrow' }).format(Math.floor(ms / 86_400_000));
}

/** Shortens a single-line value, keeping both ends visible. */
export function ellipsise(value, max) {
  const single = String(value).replace(/\s+/g, ' ').trim();
  if (single.length <= max) return single;
  const head = Math.ceil((max - 1) * 0.7);
  const tail = max - 1 - head;
  return `${single.slice(0, head)}…${single.slice(single.length - tail)}`;
}

/** Keep Markdown line structure when making a bounded prose excerpt. */
export function prosePreview(value, max) {
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
}

export function shortSession(sessionId) {
  return sessionId.startsWith('s_') ? sessionId.slice(2, 8) : sessionId.slice(0, 6);
}

/** Mirrors the protocol's lexical folder display name; never changes Project ids. */
export function projectDisplayName(project, cwd) {
  if (!cwd) return project;
  const trimmed = cwd.replace(/[/\\]+$/, '');
  if (/^[a-z]:$/i.test(trimmed) && trimmed !== cwd) return cwd;
  return trimmed.split(/[/\\]/).pop() || cwd;
}

/** The agent's own Title, with a recognisable id until it has given one. */
/** Whether a Leader's Desk has a staged release it has not switched to yet. */
export function deskUpdatePending(node) {
  return node?.report?.execution?.update_pending === true;
}

/**
 * The Leader's update button label: its update running, an update to offer, or none
 * needed. A Leader on HQ's build whose Desk has not switched yet says so instead.
 */
export function nodeUpdateLabel(node, hubBuild) {
  if (node.update && !['succeeded', 'failed'].includes(node.update.stage)) return `web.updates.stages.${node.update.stage}`;
  const aligned = !hubBuild?.dirty && node.build?.commit && !node.build.dirty && node.build.commit === hubBuild?.commit;
  if (!aligned) return 'web.updates.update';
  return deskUpdatePending(node) ? 'web.updates.deskPending' : 'web.updates.current';
}

export function sessionTitle(item) {
  return item.title || t('common.unnamedSession', { id: shortSession(item.session_id) });
}

/** The protocol's `sessionLabel`: by the agent's own Title once it has given one. */
export function sessionLabel(item) {
  return `${projectDisplayName(item.project, item.cwd)} · ${sessionTitle(item)}`;
}

/** Who a request is from: a task, or a side chat of one, named by its task (ADR-0027). */
export function requestLabel(session, taskOf) {
  if (!isSideChat(session)) return sessionLabel(session);
  const task = taskOf(session.side_of);
  return t('web.side.of', { task: task ? sessionLabel(task) : t('common.unnamedSession', { id: shortSession(session.side_of) }) });
}

/**
 * How long the agent will keep waiting, by the Hub's clock rather than this
 * machine's: `skew` is the Hub's `now` minus ours, from the stream's `hello`.
 */
export function countdown(expiresAt, now, skew = 0) {
  if (expiresAt === null || expiresAt === undefined) return null;
  const left = expiresAt - (now + skew);
  if (left <= 0) return { text: t('web.card.expired'), urgent: false, expired: true };
  if (left < 60_000) return { text: t('web.card.underMinute'), urgent: true, expired: false };
  // Whole minutes: the page ticks every second, but the agent's limit is only known to
  // the minute, so seconds would claim a precision nobody has. A window of days, as a
  // task Boss Agent started gives its Approvals, reads in hours and then days instead.
  const minutes = Math.round(left / 60_000);
  const [amount, unit] = minutes < 120 ? [minutes, 'minute'] : minutes < 48 * 60 ? [Math.floor(minutes / 60), 'hour'] : [Math.floor(minutes / (24 * 60)), 'day'];
  const duration = new Intl.NumberFormat(i18n.language, { style: 'unit', unit, unitDisplay: unit === 'day' ? 'long' : 'short' }).format(amount);
  return { text: t('web.card.left', { duration }), urgent: left < 120_000, expired: false };
}

/**
 * The order of Waiting on you: what can still be answered first, soonest to expire at
 * the top, then unread results; then what the agent may have stopped waiting on;
 * then what sits on an offline Node and cannot be answered at all.
 */
export function orderApprovals(approvals, now, skew = 0) {
  const rank = (approval) => (approval.stale ? 2 : expired(approval, now, skew) ? 1 : 0);
  const expiry = (approval) => approval.expires_at ?? Infinity;
  return [...approvals].sort((a, b) => rank(a) - rank(b) || Number(a.kind === 'unread') - Number(b.kind === 'unread')
    || expiry(a) - expiry(b) || a.requested_at - b.requested_at);
}

const expired = (approval, now, skew) => approval.expires_at !== null && approval.expires_at !== undefined && approval.expires_at <= now + skew;

/**
 * What Waiting on you counts. `open` is what the Operator can answer or read:
 * only that lights the badge, the tab title and the icon. `held` is
 * the rest — on an offline Node, or past its time — which is a fact but not a call.
 */
export function waitingCounts(approvals, now, skew = 0) {
  const open = approvals.filter((approval) => !approval.stale && !expired(approval, now, skew)).length;
  return { open, held: approvals.length - open };
}

/**
 * What "Allow for this Session" would grant, chosen exactly as the hook chooses it
 * (`selectSessionPermission`): a Session-scoped rule addition, else a Session-scoped
 * mode change. Null when there is nothing to show, so the page never guesses.
 */
export function sessionScope(suggestions) {
  const scoped = (Array.isArray(suggestions) ? suggestions : []).filter((suggestion) => suggestion?.destination === 'session');
  const chosen = scoped.find((suggestion) => suggestion.type === 'addRules') ?? scoped.find((suggestion) => suggestion.type === 'setMode');
  if (!chosen) return null;
  if (chosen.type === 'setMode') return typeof chosen.mode === 'string' ? { kind: 'mode', text: chosen.mode } : null;
  const rules = Array.isArray(chosen.rules) ? chosen.rules.filter((rule) => typeof rule?.toolName === 'string') : [];
  if (rules.length === 0) return null;
  return { kind: 'rules', text: rules.map((rule) => (rule.ruleContent ? `${rule.toolName}(${rule.ruleContent})` : rule.toolName)).join(', ') };
}

/* ── tool summaries ─────────────────────────────────────────────────────── */

/**
 * `{headline, blocks: [{kind: 'text'|'code', text, full?}], full}` for one tool request.
 * Hand-written per tool and never generated: a summary that can be wrong can lie
 * about what is being approved.
 */
export function summariseTool(toolName, input) {
  input = input && typeof input === 'object' ? input : {};
  const full = JSON.stringify(input, null, 2);
  const card = (headline, blocks) => ({ headline, blocks, full });
  const text = (value, original = value) => ({ kind: 'text', text: value, ...(value !== original ? { full: original } : {}) });
  const markdown = (value, original = value) => ({ ...text(value, original), kind: 'markdown' });
  const code = (value, original = value) => ({ kind: 'code', text: value, ...(value !== original ? { full: original } : {}) });

  if (toolName.startsWith('mcp__')) {
    const [, server = '?', ...rest] = toolName.split('__');
    return card(`${server}::${rest.join('__') || '?'}`, [text(keyArgs(input), full)]);
  }
  switch (toolName) {
    case 'Bash': {
      const blocks = [code(clampLines(str(input.command)), str(input.command))];
    if (str(input.description)) blocks.unshift(markdown(prosePreview(str(input.description), 160), str(input.description)));
      if (input.timeout !== undefined) blocks.push(text(t('common.summary.timeout', { ms: String(input.timeout) })));
      return card('Bash', blocks);
    }
    case 'Write': {
      const content = str(input.content);
      const lines = content === '' ? 0 : content.split('\n').length;
      const stats = t('common.summary.writeStats', { count: lines, chars: content.length });
      return card('Write', [text(`${str(input.file_path)}\n${stats}`), code(clampLines(content), content)]);
    }
    case 'Edit': {
      const before = str(input.old_string);
      const after = str(input.new_string);
      const delta = after.split('\n').length - before.split('\n').length;
      const sign = delta > 0 ? `+${delta}` : String(delta);
      const change = t('common.summary.editDelta', { count: Math.abs(delta), delta: sign });
      const header = `${str(input.file_path)}\n${change}${input.replace_all ? ` · ${t('common.summary.allOccurrences')}` : ''}`;
      return card('Edit', [text(header), code(diffPreview(before, after), diffPreview(before, after, false))]);
    }
    case 'NotebookEdit':
      return card('NotebookEdit', [
        text(`${str(input.notebook_path)}\n${t('common.summary.notebookCell', { mode: str(input.edit_mode) || 'replace', cell: str(input.cell_id) || '?' })}`),
        code(clampLines(str(input.new_source)), str(input.new_source)),
      ]);
    case 'Read': {
      const offset = String(input.offset ?? 1);
      const range =
        input.offset === undefined && input.limit === undefined
          ? ''
          : ` ${input.limit === undefined ? t('common.summary.readRangeAll', { offset }) : t('common.summary.readRange', { offset, limit: String(input.limit) })}`;
      return card('Read', [text(`${str(input.file_path)}${range}`)]);
    }
    case 'WebFetch':
      return card('WebFetch', [text(str(input.url)), text(ellipsise(str(input.prompt), 200), str(input.prompt))]);
    case 'WebSearch':
      return card('WebSearch', [text(ellipsise(str(input.query), 200), str(input.query))]);
    case 'Glob':
    case 'Grep':
      return card(toolName, [text(`${str(input.pattern)}\n${t('common.summary.searchIn', { path: str(input.path) || '.' })}`)]);
    case 'Task': {
      const agent = str(input.subagent_type) || t('common.summary.defaultAgent');
      return card('Task', [markdown(str(input.description)), text(t('common.summary.subagent', { agent }))]);
    }
    default:
      return card(toolName, [text(keyArgs(input), full)]);
  }
}

/** Which MCP server a form comes from, and what it says, from an Elicitation's input. */
export function formInfo(approval) {
  const input = approval.tool_input ?? {};
  return {
    server: typeof input.server === 'string' ? input.server : t('common.summary.anMcpServer'),
    message: typeof input.message === 'string' ? input.message : '',
  };
}

function keyArgs(input, max = 6) {
  const entries = Object.entries(input).slice(0, max);
  if (entries.length === 0) return t('common.summary.noArguments');
  const lines = entries.map(([key, value]) => `${key}: ${ellipsise(scalar(value), 120)}`);
  const hidden = Object.keys(input).length - entries.length;
  if (hidden > 0) lines.push(t('common.summary.moreFields', { count: hidden }));
  return lines.join('\n');
}

function scalar(value) {
  if (value === null || value === undefined) return String(value);
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function str(value) {
  return typeof value === 'string' ? value : value === undefined || value === null ? '' : scalar(value);
}

function clampLines(value, maxLines = MAX_CODE_LINES) {
  const lines = value.split('\n').map((line) => (line.length > MAX_LINE ? `${line.slice(0, MAX_LINE)}…` : line));
  if (lines.length <= maxLines) return lines.join('\n');
  return [...lines.slice(0, maxLines), t('common.summary.moreLinesFullInput', { count: lines.length - maxLines })].join('\n');
}

function diffPreview(before, after, truncate = true) {
  const half = truncate ? MAX_CODE_LINES / 2 : Infinity;
  const removed = before.split('\n').slice(0, half).map((line) => `- ${line}`);
  const added = after.split('\n').slice(0, half).map((line) => `+ ${line}`);
  const lines = [...removed];
  if (before.split('\n').length > half) lines.push(`- ${t('common.summary.diffMore', { count: before.split('\n').length - half })}`);
  lines.push(...added);
  if (after.split('\n').length > half) lines.push(`+ ${t('common.summary.diffMore', { count: after.split('\n').length - half })}`);
  return lines.map((line) => (truncate && line.length > MAX_LINE ? `${line.slice(0, MAX_LINE)}…` : line)).join('\n');
}

/* ── answering questions ────────────────────────────────────────────────── */

/**
 * The `answers` for `decision: "answer"`, and whether they may be sent.
 *
 * `picks[i]` is `{labels: string[], text: string}`: the options ticked for question
 * `i`, and anything typed. Typed text is an answer in its own right — to the agent's
 * own questions, none of the options may be right; to a form's text field, it is the
 * only answer there is. Labels go back rather than indices, because the agent phrased
 * them and reads them back.
 *
 * A form may leave its optional fields blank. The agent's own questions and a form's
 * required fields may not: Skip and Decline are how the Operator says "none".
 */
export function buildAnswers(questions, picks, { form = false } = {}) {
  const answers = [];
  const missing = [];
  questions.forEach((question, at) => {
    const pick = picks[at] ?? { labels: [], text: '' };
    const known = new Set(question.options.map((option) => option.label));
    const labels = question.freeText ? [] : pick.labels.filter((label) => known.has(label));
    const chosen = question.multiSelect ? labels : labels.slice(0, 1);
    const typed = (pick.text ?? '').trim();
    const answer = typed === '' ? chosen : question.multiSelect || question.freeText ? [...chosen, typed] : [typed];
    const optional = form && question.required === false;
    if (answer.length === 0 && !optional) missing.push(question.header || question.question);
    answers.push(answer);
  });
  return { answers, complete: missing.length === 0, missing };
}

/** Skipping every question at once: an explicit "the Operator declined to answer". */
export function skipAnswers(questions) {
  return questions.map(() => []);
}

/* ── decisions and outcomes ─────────────────────────────────────────────── */

/** "Allowed once, by you" / "Denied on another surface (…)". */
export function describeOutcome({ outcome, decided_by = null, reason = null }, mine = null) {
  const abandoned = outcome === 'abandoned' && reason && i18n.has(`web.abandon.${reason}`);
  const what = abandoned ? t(`web.abandon.${reason}`) : known(`common.outcome.${outcome}`, {}, String(outcome));
  if (outcome === 'abandoned') return what;
  if (decided_by === null) return t('web.outcome.byNode', { outcome: what });
  if (mine !== null && decided_by === mine) return t('web.outcome.fromThisPage', { outcome: what });
  // `hub:<username>@<device>`: the same User, from their app.
  if (mine !== null && decided_by.startsWith(`${mine}@`)) return t('web.outcome.fromYourDevice', { outcome: what });
  if (decided_by.startsWith('hub:')) return t('web.outcome.fromHub', { outcome: what, who: decided_by.slice(4) });
  return t('web.outcome.elsewhere', { outcome: what, who: decided_by });
}

/**
 * What a decide or cancel response means for the card. `200` is ours;
 * `already_resolved` means somebody else got there first, which must be said since
 * the Operator's choice did not happen. Other errors leave the request open.
 */
export function decideResult(status, body) {
  if (status === 200) return { done: true, tone: 'ok', text: describeOutcome(body, body.decided_by) };
  if (status === 409 && body?.error?.code === 'already_resolved') {
    const outcome = body?.outcome ?? null;
    return {
      done: true,
      tone: 'warn',
      text: outcome
        ? t('web.outcome.alreadyResolved', { outcome: describeOutcome({ outcome, decided_by: body.decided_by ?? null }) })
        : t('web.outcome.alreadyResolvedElsewhere'),
    };
  }
  if (status === 202) return { done: false, tone: 'info', text: t('web.outcome.sentWaiting') };
  if (status === 503) return { done: false, tone: 'error', text: t('web.outcome.offlineNotSent') };
  return { done: false, tone: 'error', text: errorText(status, body) };
}

/* ── Sessions ───────────────────────────────────────────────────────────── */

export function stateLabel(session) {
  if (isArchived(session)) return t('common.state.archived');
  switch (session.state) {
    case 'parked':
      return t('web.sessions.parked');
    case 'settled':
      return t('common.state.settled');
    default:
      return known(`common.state.${session.state}`, {}, session.state);
  }
}

/** Mirrors protocol compatibility for Nodes predating advertised controls. */
export function sessionControls(session) {
  const legacy = session.origin === 'daemon';
  const controls = session.controls ?? { interrupt: legacy, kill: legacy };
  return { ...controls, prompt: controls.prompt ?? legacy };
}

/** Controls come from the Node; the origin fallback supports older Nodes only. */
export const sessionRuntimeState = (session) => session.runtime_state ?? session.state;

/**
 * Whether the intern is at work with nothing waiting on the Boss: when a page shows its
 * tool calls as what it is doing. A plan to approve, an Approval or a question parks
 * the Turn, and is shown where it is answered.
 */
export function sessionAtWork(session) {
  const plan = session?.plan_confirmation?.state;
  return !!session && sessionRuntimeState(session) === 'working' && !session.parked_on?.length
    && !session.waiting_on?.length && plan !== 'pending' && plan !== 'editing';
}

/** Raw Node snapshots must not inherit stale lifecycle metadata from a Hub view. */
export function mergeSessionSnapshot(previous, snapshot) {
  const merged = { ...previous, ...snapshot };
  if (snapshot.runtime_state !== undefined) return merged;
  const runtime = snapshot.state ?? sessionRuntimeState(previous);
  const unread = runtime === 'settled' && merged.archived_at == null && !merged.recovery
    && previous?.unread_result === merged.last_turn?.result_id ? previous?.unread_result ?? null : null;
  return { ...merged, runtime_state: runtime, unread_result: unread, state: unread ? 'parked' : runtime };
}

export function sessionActions(session, online = true) {
  const runtime = sessionRuntimeState(session);
  const live = online && runtime !== 'exited' && !isArchived(session);
  const controls = sessionControls(session);
  return {
    stop: live && controls?.interrupt === true && (runtime === 'working' || runtime === 'parked'),
    kill: live && controls?.kill === true,
  };
}

/** A completion marker must never hide a Turn or a request that needs attention. */
export function isArchived(session) {
  return session.archived_at != null && ['settled', 'exited'].includes(sessionRuntimeState(session))
    && !session.parked_on?.length && !session.waiting_on?.length;
}

export function canArchive(session, online = true) {
  return online && !isArchived(session) && ['settled', 'exited'].includes(sessionRuntimeState(session))
    && !session.parked_on?.length && !session.waiting_on?.length;
}

/**
 * The Show filter's choices besides `unarchived`, the default, which lists every task
 * not archived: one state or residency among those, the archived tasks, or every task.
 */
export const SESSION_FILTERS = { state: ['parked', 'working', 'settled', 'exited'], residency: ['warm', 'cold'], archive: ['archived', 'all'] };

/** Which of its tasks each Node is asked for under a Show filter. */
export const historyArchiveFor = (filter) => SESSION_FILTERS.archive.includes(filter) ? filter : 'unarchived';

/** Whether a row shows under a Show filter, and in a Repository when one is chosen. */
export function showsSession(session, filter, repository = null) {
  if (repository !== null && session.repository !== repository) return false;
  if (filter === 'all') return true;
  if (isArchived(session)) return filter === 'archived';
  if (filter === 'unarchived') return true;
  if (filter === 'warm' || filter === 'cold') return session.state !== 'exited' && session.residency === filter;
  return session.state === filter;
}

/**
 * The list's rows: every Session in the Hub's picture, which is current and has no cap, then
 * each one only `others` have: a task a Node listed, such as an ended or archived one, and
 * then a pinned one as the Hub last knew it.
 */
export function sessionRows(sessions, ...others) {
  const rows = new Map();
  for (const session of [sessions, ...others].flat()) {
    const key = internKey(session.node, session.session_id);
    if (!rows.has(key)) rows.set(key, session);
  }
  return [...rows.values()];
}

/**
 * The rows in the list's order: what awaits the Operator, what they pinned (ADR-0059), what has
 * a new report, the rest on duty, then what has ended or been archived. The pinned ones stand in
 * the order they were pinned, each other group most recent first. Archived tasks listed on their
 * own go by when they were archived. `requests` are those of each Intern (`requestsByIntern`),
 * and `pins` the pinned ones, in order; both by key.
 */
export function inListOrder(sessions, filter, { requests = new Map(), pins = new Map() } = {}) {
  if (filter === 'archived') return [...sessions].sort((a, b) => b.archived_at - a.archived_at || b.last_activity_at - a.last_activity_at);
  const places = pinPlaces(pins);
  const rows = sessions.map((session) => {
    const key = internKey(session.node, session.session_id);
    const group = internMark(session, requests.get(key))?.group;
    const pinned = !isArchived(session) && places.has(key);
    const rank = group === AWAITING ? 0 : pinned ? 1 : group === UNREAD ? 2 : isArchived(session) || sessionRuntimeState(session) === 'exited' ? 4 : 3;
    return { session, rank, place: rank === 1 ? places.get(key) : 0 };
  });
  return rows.sort((a, b) => a.rank - b.rank || a.place - b.place || b.session.last_activity_at - a.session.last_activity_at).map(({ session }) => session);
}

/** Whether a Session's detail is one that wants looking at: it failed, or crashed. */
const isTrouble = (detail) => detail === 'failed' || detail === 'crashed';

/** A Session's state in full, with all else that goes on with it. */
export function statusLabel(session, online = !session.stale) {
  const { words, tone, title } = stateWords(session);
  return asLastKnown({ text: words.join(' · '), tone, title }, online && !session.stale);
}

/**
 * The one state a table's row has room for: the one that most wants the Boss's eye. The rest is in its title.
 * `asked` says that something of the Session's, or of a side chat's of it, waits to be answered.
 */
export function pressingState(session, online = !session.stale, asked = false) {
  const { pressing, tone } = stateWords(session);
  const alone = asked && !isArchived(session) ? { text: t('web.sessions.parked'), tone: 'waiting' } : { text: pressing, tone };
  const whole = statusLabel(session, online);
  return { ...asLastKnown(alone, online && !session.stale), title: [whole.text, whole.title].filter(Boolean).join('\n') };
}

/** An offline Node's last status is useful, but never a live call for action. */
function asLastKnown(status, live) {
  if (live) return status;
  return {
    text: t('web.sessions.lastKnown', { status: status.text }),
    tone: 'neutral',
    title: [t('common.stale'), status.title].filter(Boolean).join(' · '),
  };
}

function stateWords(session) {
  if (session.recovery) {
    const { status, reason } = session.recovery;
    const word = t(`recovery.${status}`);
    return {
      words: [word], pressing: word,
      tone: { recovering: 'working', needs_confirmation: 'waiting', blocked: 'error' }[status] ?? 'neutral',
      title: t(reason.startsWith('skills.') ? reason : `recovery.${reason}`),
    };
  }
  if (isArchived(session)) {
    const word = t('common.state.archived');
    return { words: [word], pressing: word, tone: 'neutral', title: null };
  }
  // The Hub groups unread completions under Parked; unlike real requests, these need no answer.
  const runtime = sessionRuntimeState(session);
  const plan = session.plan_confirmation?.state;
  const submitting = plan === 'submitting';
  const waiting = session.waiting_on?.length || (!submitting && (
    plan === 'pending' || plan === 'editing' || session.parked_on?.length || (runtime === 'parked' && !session.unread_result)
  ));
  const unreadOnly = session.unread_result && !waiting && !submitting;
  const detail = runtime === 'working' ? null : session.detail;
  const background = backgroundLabel(session);
  const notes = [
    ...(session.unread_result && !unreadOnly ? [t('web.sessions.unreadResult')] : []),
    ...(background ? [background] : []),
    ...(plan ? [t(submitting ? 'plan.sent' : plan === 'editing' ? 'plan.editing' : 'plan.ready')] : []),
    ...(session.waiting_on ?? []).map((kind) => known(`common.waitingOn.${kind}`, {}, kind)),
    ...(detail ? [known(`common.detail.${detail}`, {}, detail)] : []),
  ];
  let state = stateLabel(session);
  if (unreadOnly) state = t('web.sessions.unreadResult');
  else if (session.waiting_on?.length) state = t('common.state.parked');
  else if (waiting) state = t('web.sessions.parked');
  else if (submitting) state = t('common.state.working');

  let tone = 'neutral';
  if (waiting) tone = 'waiting';
  else if (submitting) tone = 'working';
  else if (isTrouble(detail)) tone = 'error';
  else if (unreadOnly) tone = 'unread';
  else if (detail !== 'interrupted' && ['working', 'settled'].includes(runtime)) tone = runtime;
  // At rest, but with work of its own still running: that is what there is to know.
  const running = tone === 'settled' && session.background?.known ? countOf(session.background.tasks) : 0;
  const pressing = tone === 'error' ? known(`common.detail.${detail}`, {}, detail)
    : running > 0 ? t('web.background.running', { count: running }) : state;
  return { words: [state, ...notes], pressing, tone, title: null };
}

const BACKGROUND_KINDS = ['shell', 'subagent', 'monitor', 'workflow', 'mcp', 'cloud', 'teammate'];
const textOf = (value) => (typeof value === 'string' ? value : '');
const countOf = (value) => (Number.isSafeInteger(value) && value > 0 ? value : 0);

/**
 * What a task's Properties list of its background work (ADR-0031): the agent's last
 * list, or `{unsupported}` from a Node that sends none. Null when there is nothing to
 * list, the process is gone, or an updated Node has not listed it. Entries the page
 * cannot read are skipped; their words stay the agent's, shown as text.
 */
export function backgroundView(session, supported) {
  const background = session?.background;
  if (!background || session.state === 'exited' || session.residency === 'cold') return null;
  const details = background.details && typeof background.details === 'object' ? background.details : {};
  const tasks = (Array.isArray(details.tasks) ? details.tasks : [])
    .filter((task) => task && typeof task.id === 'string' && typeof task.kind === 'string')
    .map((task) => ({
      id: task.id,
      kind: BACKGROUND_KINDS.includes(task.kind) ? task.kind : null,
      label: BACKGROUND_KINDS.includes(task.kind) ? '' : textOf(task.label),
      description: textOf(task.description),
      detail: textOf(task.detail),
      started_at: countOf(task.started_at) || null,
    }));
  const scheduled = (Array.isArray(details.scheduled) ? details.scheduled : [])
    .filter((entry) => entry && typeof entry.id === 'string' && typeof entry.schedule === 'string')
    .map((entry) => ({ id: entry.id, schedule: entry.schedule, recurring: entry.recurring === true, prompt: textOf(entry.prompt) }));
  if (tasks.length > 0 || scheduled.length > 0) {
    return {
      at: countOf(details.at) || background.observed_at,
      tasks,
      scheduled,
      omitted: { tasks: countOf(details.omitted?.tasks), scheduled: countOf(details.omitted?.scheduled) },
    };
  }
  return !supported && (background.tasks > 0 || background.scheduled > 0) ? { unsupported: true } : null;
}

/** Resource residency is a separate note, never a reason to keep a Turn working. */
export function backgroundLabel(session) {
  const background = session?.background;
  if (!background) return null;
  if (!background.known) return t('web.background.unknown');
  if (!background.tasks && !background.scheduled) return null;
  return t('web.background.active', { tasks: background.tasks, scheduled: background.scheduled });
}

/** An Intern's state in the few words a phone has room for: what goes on in the background by its number alone. */
export function shortState(session, online) {
  const status = statusLabel(session, online);
  const { known: sure, tasks, scheduled } = session.background ?? {};
  if (!sure || !tasks || scheduled) return status;
  return { ...status, text: status.text.replace(backgroundLabel(session), () => t('web.background.running', { count: tasks })) };
}

/* ── Interns in the Workspace ───────────────────────────────────────────── */

/** The groups a Project lists its Interns in, in this order. */
const AWAITING = 0;
const UNREAD = 1;
const AT_WORK = 2;
const BACKGROUND = 3;

/**
 * What an Intern shows beside its name in the Workspace, or null when it is not listed
 * there: standing by, off duty, archived, or a side chat, whose requests count as its
 * Intern's. `requests` are the open Approvals, questions and forms of the Intern and its
 * side chats. `group` orders a Project's Interns; `at` orders a group, the longest wait
 * first and work by creation, so a row never moves while its Intern only works.
 */
export function internMark(session, requests = []) {
  if (!session || isSideChat(session) || isArchived(session) || sessionRuntimeState(session) === 'exited') return null;
  const mark = internState(session, requests);
  return mark && session.stale ? { ...mark, tone: 'neutral', stale: true } : mark;
}

function internState(session, requests) {
  const runtime = sessionRuntimeState(session);
  const plan = session.plan_confirmation?.state;
  const recovery = session.recovery?.status;
  const since = session.last_turn?.at ?? session.created_at;
  const first = [...requests].sort((a, b) => a.requested_at - b.requested_at)[0];
  if (first) return { group: AWAITING, at: first.requested_at, tone: 'waiting', word: known(`common.waitingOn.${first.kind}`, {}, t('common.state.parked')) };
  if (plan === 'pending' || plan === 'editing') {
    return { group: AWAITING, at: session.plan_confirmation.requested_at ?? since, tone: 'waiting', word: t('plan.ready') };
  }
  if (recovery === 'needs_confirmation' || recovery === 'blocked') {
    return { group: AWAITING, at: since, tone: recovery === 'blocked' ? 'error' : 'waiting', word: t(`recovery.${recovery}`) };
  }
  if (runtime === 'parked' || session.parked_on?.length) return { group: AWAITING, at: since, tone: 'waiting', word: t('common.state.parked') };
  if (session.unread_result) {
    const trouble = isTrouble(session.detail);
    return {
      group: UNREAD, at: since, tone: trouble ? 'error' : 'unread',
      word: trouble ? known(`common.detail.${session.detail}`, {}, session.detail) : t('web.sessions.unreadResult'),
    };
  }
  if (recovery === 'recovering') return { group: AT_WORK, at: session.created_at, tone: 'working', word: t('recovery.recovering') };
  if (runtime === 'working' || plan === 'submitting') return { group: AT_WORK, at: session.created_at, tone: 'working', word: t('common.state.working') };
  // Scheduled wakeups alone are waiting for their time, not working.
  if (runtime === 'settled' && session.background?.known && session.background.tasks > 0) {
    return { group: BACKGROUND, at: session.created_at, tone: 'settled', word: t('web.navigation.background') };
  }
  return null;
}

/**
 * A Leader's Interns as the Workspace lists them. `byProject` holds each configured
 * Project's, by its id; `folders` the Interns in no Project, under the folder they run
 * in, by its name; `entries` all of them. Each list is in its marks' order. `keep` is
 * the open Intern `{session_id, group, at}`: it stays where it was first listed until it
 * is closed, by its state, with a `resting` mark once it has nothing to show. Those in
 * `pins` stand over the Leaders instead (`pinnedInterns`).
 */
export function workspaceInterns(node, sessions, requests, projects, keep = null, pins = new Map()) {
  const own = sessions.filter((session) => session.node === node);
  const parentOf = new Map(own.filter(isSideChat).map((session) => [session.session_id, session.side_of]));
  const asked = new Map();
  for (const request of requests) {
    if (request.node !== node) continue;
    const id = parentOf.get(request.session_id) ?? request.session_id;
    asked.set(id, [...(asked.get(id) ?? []), request]);
  }
  const configured = new Set(projects.map((project) => project.name));
  const byProject = new Map();
  const folders = new Map();
  for (const session of own) {
    if (pins.has(internKey(node, session.session_id))) continue;
    const mark = internMark(session, asked.get(session.session_id));
    const kept = keep?.session_id === session.session_id && !isSideChat(session) && !isArchived(session);
    if (!mark && !kept) continue;
    const entry = {
      session, group: kept ? keep.group : mark.group, at: kept ? keep.at : mark.at,
      mark: mark ?? {
        word: stateLabel(session),
        tone: session.stale || sessionRuntimeState(session) === 'exited' ? 'neutral' : 'settled',
        stale: !!session.stale,
        resting: true,
      },
    };
    if (configured.has(session.project)) byProject.set(session.project, [...(byProject.get(session.project) ?? []), entry]);
    else {
      const folder = folders.get(session.cwd) ?? { cwd: session.cwd, name: projectDisplayName(session.project, session.cwd), interns: [] };
      folder.interns.push(entry);
      folders.set(session.cwd, folder);
    }
  }
  const order = (a, b) => a.group - b.group || a.at - b.at || (a.session.session_id < b.session.session_id ? -1 : 1);
  for (const list of byProject.values()) list.sort(order);
  const loose = [...folders.values()].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : a.cwd < b.cwd ? -1 : 1));
  for (const folder of loose) folder.interns.sort(order);
  return { byProject, folders: loose, entries: [...byProject.values(), ...loose.map((folder) => folder.interns)].flat() };
}

/** Where each pinned Intern stands among them, by its key: a Map keeps the order they were pinned in. */
const pinPlaces = (pins) => new Map([...pins.keys()].map((key, place) => [key, place]));

/**
 * The pinned Interns as the Workspace lists them over the Leaders (ADR-0059), in the order they
 * were pinned: each until it is unpinned, whatever it is doing, but not while it is archived.
 * With nothing to show, a `resting` mark says what the list does. `requests` are those of each
 * Intern, by its key.
 */
export function pinnedInterns(pins, requests) {
  return [...pins].filter(([, session]) => !isArchived(session)).map(([key, session]) => {
    const { pressing: word, tone } = stateWords(session);
    return { session, mark: internMark(session, requests.get(key)) ?? { word, tone: session.stale ? 'neutral' : tone, stale: !!session.stale, resting: true } };
  });
}

/**
 * What waits on the Boss in each of a Leader's Projects, for a phone's menu, which leaves the Interns to its list.
 * `items` are all that waits at the Leader, so these add up to its own count. `byProject` holds the counts of each
 * configured Project, by its id; `folders` those of the Interns in no Project, under the folder they run in, whose
 * path stands for a Project's id. Both are as `waitingCounts` has them.
 */
export function waitingByProject(items, projects, now, skew = 0) {
  const own = new Map();
  for (const item of items) own.set(item.project, [...(own.get(item.project) ?? []), item]);
  const configured = new Set(projects.map((project) => project.name));
  const byProject = new Map();
  const folders = [];
  for (const [project, waiting] of own) {
    const counts = waitingCounts(waiting, now, skew);
    if (configured.has(project)) byProject.set(project, counts);
    else {
      const cwd = waiting.find((item) => item.cwd)?.cwd ?? project;
      folders.push({ cwd, name: projectDisplayName(project, cwd), counts });
    }
  }
  folders.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : a.cwd < b.cwd ? -1 : 1));
  return { byProject, folders };
}

/* ── a phone's list of Interns (ADR-0053) ───────────────────────────────── */

/** An Intern that has not moved for this long takes one line, under the others. */
export const QUIET_AFTER = 3 * 86_400_000;

const mostRecent = (a, b) => b.at - a.at || (a.key < b.key ? -1 : 1);

/** An Intern's key in the maps of this module: its Node, a NUL, its id. */
const internKey = (node, id) => `${node}\u0000${id}`;

/**
 * The requests of each Intern, by its key: a side chat's are its Intern's. What can still be answered stands
 * for the rest, the latest of it first. `known(node, id)` is a Session the page has heard of, listed or not.
 */
export function requestsByIntern(requests, { now, skew = 0, known = () => undefined }) {
  const asked = new Map();
  for (const request of requests) {
    const task = known(request.node, request.session_id)?.side_of;
    const key = internKey(request.node, task && known(request.node, task) ? task : request.session_id);
    asked.set(key, [...(asked.get(key) ?? []), request]);
  }
  for (const own of asked.values()) {
    const open = (request) => Number(canAnswer(request, now, skew));
    own.sort((a, b) => open(b) - open(a) || b.requested_at - a.requested_at);
  }
  return asked;
}

/** Whether a request can still be answered: its Node is there, and its time is not over. */
export const canAnswer = (request, now, skew = 0) => !request.stale && !expired(request, now, skew);

/** The newest words of each Intern that Activity has, by its key: each is an item of the feed. */
export function newestWords(feed) {
  const newest = new Map();
  for (const item of [...feed.items, ...feed.live.values()]) {
    if (!item.spoken || !item.body || !item.session) continue;
    const key = internKey(item.node, item.session);
    if (!(newest.get(key)?.line > item.line)) newest.set(key, item);
  }
  return newest;
}

/**
 * The Interns a phone lists, in groups: those waiting on the Boss, the pinned ones (ADR-0059),
 * those with a new report, those at work or with work in the background, those standing by,
 * those that have not moved for three days, and those off duty. The pinned ones stand in the
 * order they were pinned; in each other group the most recent comes first.
 *
 * `requests` are the open Approvals, questions, forms and plans in view, and every one of
 * them has a row in the first group, whatever the page knows of its Intern: a side chat's
 * request is its task's, and one whose Intern is not among `sessions` stands by itself.
 * `known(node, id)` is a Session the page has heard of, listed or not. A row is
 * `{key, session, requests, mark, at, kind}`; `mark` is the Workspace's, or null while it
 * stands by, and `kind` the group a pinned one would be in otherwise.
 */
export function phoneGroups(sessions, requests, { now, skew = 0, known = () => undefined, pins = new Map() }) {
  const listed = new Map(sessions.map((session) => [internKey(session.node, session.session_id), session]));
  const asked = requestsByIntern(requests, { now, skew, known });
  const places = pinPlaces(pins);
  const groups = { waiting: [], pinned: [], unread: [], working: [], idle: [], quiet: [], exited: [] };
  for (const [key, own] of asked) {
    const [node, id] = key.split('\u0000');
    const session = listed.get(key) ?? known(node, id) ?? { ...own[0], node, session_id: id };
    groups.waiting.push({ key, session, requests: own, mark: internMark(session, own), at: own[0].requested_at, kind: 'waiting', open: Number(canAnswer(own[0], now, skew)) });
  }
  for (const [key, session] of listed) {
    if (asked.has(key)) continue;
    const mark = internMark(session);
    const moved = session.last_activity_at ?? session.created_at ?? 0;
    const put = (kind, at, more) => groups[places.has(key) && !isArchived(session) && kind !== 'waiting' ? 'pinned' : kind]
      .push({ key, session, requests: [], mark, at, kind, ...more });
    if (mark?.group === AWAITING) put('waiting', mark.at, { open: session.stale ? 0 : 1 });
    else if (mark?.group === UNREAD) put('unread', mark.at);
    // By when it last came to rest, not by its last step: a row does not move while its Intern works.
    else if (mark) put('working', session.last_turn?.at ?? session.created_at ?? 0);
    else if (sessionRuntimeState(session) === 'exited') put('exited', moved);
    else put(now + skew - moved >= QUIET_AFTER ? 'quiet' : 'idle', moved);
  }
  groups.waiting.sort((a, b) => b.open - a.open || mostRecent(a, b));
  groups.pinned.sort((a, b) => places.get(a.key) - places.get(b.key));
  for (const name of ['unread', 'working', 'idle', 'quiet', 'exited']) groups[name].sort(mostRecent);
  return Object.entries(groups).filter(([, rows]) => rows.length > 0).map(([name, rows]) => ({ name, rows }));
}

/**
 * An agent's Markdown as the running words of a line or two: no marks, no code blocks, a
 * link by its name. Names with underscores stay as they are.
 */
export function plainWords(markdown, max = 240) {
  const words = String(markdown ?? '').slice(0, 4000)
    .replace(/(^|\n)\s*(```|~~~)[\s\S]*?(\n\s*\2[^\n]*|$)/g, '$1 ')
    .replace(/!?\[([^\]\n]*)\]\([^)\n]*\)/g, '$1')
    .replace(/^[ \t]*\|?[ \t:|-]*-{3,}[ \t:|-]*$/gm, ' ')
    .replace(/^[ \t]*(?:#{1,6}[ \t]+|>[ \t]?|[-*+][ \t]+|\d+[.)][ \t]+)+/gm, '')
    .replace(/^[ \t]*\||\|[ \t]*$/gm, '')
    .replace(/[ \t]+\|[ \t]+/g, ' · ')
    .replace(/\*\*|~~|`/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return words.length > max ? `${[...words].slice(0, max).join('')}…` : words;
}

/**
 * What a request asks, in the running words of a phone's row: an Approval's reason and what
 * it would run, a question's own words, a form's. Its conversation has it in full.
 */
export function requestWords(request) {
  if (request.kind === 'plan') return plainWords(request.plan?.preview) || t('plan.ready');
  if (request.kind === 'approval') {
    const { headline, blocks } = summariseTool(request.tool_name, request.tool_input);
    const said = blocks.map((block) => (block.kind === 'markdown' ? plainWords(block.text) : ellipsise(block.text, 200))).filter(Boolean);
    return [headline, ...said].join(' · ');
  }
  const first = plainWords(request.questions?.[0]?.question);
  if (request.kind !== 'elicitation') return first || t('web.card.asking');
  const { server, message } = formInfo(request);
  return [t('web.card.formFrom', { server }), plainWords(message) || first].filter(Boolean).join(' · ');
}

const CHIP_STATES = SESSION_FILTERS.state;
const CHIP_DETAILS = ['failed', 'crashed', 'interrupted', 'vanished', 'ended', 'killed'];

/**
 * Counts of Sessions as chips: each state with any, then each detail with any, in the
 * order the Operator cares about them. `counts` is the Hub's `{states, details}`.
 */
export function countChips(counts) {
  if (!counts) return [];
  const states = CHIP_STATES.filter((state) => counts.states?.[state]).map((state) => ({
    key: state,
    tone: state === 'parked' ? 'attention' : state === 'working' ? 'busy' : 'quiet',
    text: t('web.status.count', {
      label: state === 'exited' ? t('web.sessions.exitedToday') : known(`common.state.${state}`, {}, state),
      count: counts.states[state],
    }),
  }));
  const details = CHIP_DETAILS.filter((detail) => counts.details?.[detail]).map((detail) => ({
    key: detail,
    tone: isTrouble(detail) ? 'error' : 'quiet',
    text: t('web.status.count', { label: known(`common.detail.${detail}`, {}, detail), count: counts.details[detail] }),
  }));
  return [...states, ...details];
}

/**
 * A continuable task at rest without a resident adapter. Native processes are
 * outside this pool; input availability comes from the advertised capability.
 */
export const isCold = (session) => sessionRuntimeState(session) === 'settled' && session.residency === 'cold' && canContinue(session)
  // A native process that runs or reaches its own conversation is not resting cold (ADR-0025).
  && session.execution !== 'observed' && session.execution !== 'persistent';

/**
 * What the Origin column says about a Session: where it started, and, when its Node
 * says that a message cannot reach it for a lasting reason, why (ADR-0025). The
 * reason comes only from the Node: `prompt: false` alone also covers a hosted terminal
 * holding the keyboard, or a connection briefly lost, neither of which is unsupported.
 */
/** Why the composer is closed, in the Node's words when it gave a lasting reason (ADR-0025). */
export function promptUnavailableKey(session) {
  if (session.controls?.prompt_reason === 'terminal_live') return 'web.task.terminalLive';
  if (session.controls?.prompt_reason === 'native_server') return 'web.task.codexServer';
  return 'web.task.promptUnavailable';
}

export function originParts(session) {
  const text = t(session.origin === 'terminal' ? 'web.sessions.originTerminal' : 'web.sessions.originBoss');
  const reason = session.controls?.prompt === false && !isArchived(session) ? session.controls.prompt_reason : undefined;
  if (reason === 'terminal_live') return { text, note: t('web.sessions.originLive'), title: t('web.task.terminalLive') };
  if (reason === 'native_server') return { text, note: t('web.sessions.originCodexServer'), title: t('web.task.codexServer') };
  return { text, note: null, title: null };
}

/**
 * One line on what a Settled Session last did, so it says more than "settled": the
 * agent's closing words, led by how the Turn ended when it did not simply end. Null
 * while a Turn is in flight — the last one is not what it is doing — or before any.
 */
export function lastTurnLine(session, now) {
  const turn = session.last_turn;
  if (!turn || sessionRuntimeState(session) !== 'settled') return null;
  const how = turn.outcome === 'interrupted' ? t('web.feed.stopped') : turn.outcome === 'failed' ? t('web.feed.turnFailed') : null;
  const words = plainWords(turn.text);
  const tail = words
    ? words
    : turn.duration_ms !== null
      ? `${how ? '' : `${t('web.feed.turnComplete')} · `}${formatDuration(turn.duration_ms)}`
      : null;
  const text = [how, tail].filter(Boolean).join(' · ');
  if (!text) return null;
  const cost = formatCost(turn.cost_usd);
  const when = [t('web.sessions.lastTurnAt', { ago: formatAgo(now - turn.at) }), cost].filter(Boolean).join(' · ');
  return {
    tone: turn.outcome === 'failed' ? 'error' : 'quiet',
    text,
    title: [turn.text, when].filter(Boolean).join('\n\n'),
  };
}

/**
 * The line under an Intern's title in the table: what it asks while something waits on the Boss, its newest words
 * while it works, and else what it last did. `request` is the one that stands for the rest (`requestsByIntern`),
 * and `said` its newest words, which Activity has before the list does. Null when it has not said a thing.
 */
export function internLine(session, now, { request = null, said = '' } = {}) {
  const quiet = (text, title = text) => (text ? { tone: 'quiet', text, title } : null);
  if (request && !isArchived(session)) return quiet(requestWords(request));
  // A finished task's last words are worth a line too: that is how it is recognised.
  if (isArchived(session) || session.state === 'exited') return lastTurnLine({ ...session, state: 'settled', runtime_state: 'settled' }, now);
  if (sessionRuntimeState(session) === 'settled') return lastTurnLine(session, now);
  const words = said || session.last_turn?.text;
  return quiet(plainWords(words), words);
}

/* ── agent and mode ─────────────────────────────────────────────────────── */

/*
 * A Mode is the agent's own (ADR-0011): the page keeps no list of them. Which ones an
 * agent has comes from its Node, in `modes` beside the Projects; this only names them.
 */

/**
 * The names a terminal agent's own hooks report its mode by, where they differ from the
 * agent's Modes: Codex says only `default`, or `bypassPermissions` for Full Access.
 */
const NATIVE_MODES = { codex: { bypassPermissions: 'full-access' } };

/** A Mode's name: the agent's own label, or its own id where the page has no word for it. Null is the agent's default. */
export function modeLabel(agent, mode, defaultMode = null) {
  if (!mode) return defaultMode
    ? t('web.newTask.permissionDefault', { mode: modeLabel(agent, defaultMode) })
    : t('common.mode.default');
  const own = NATIVE_MODES[agent]?.[mode] ?? mode;
  return agent ? known(`common.mode.${agent}.${own}`, {}, mode === 'default' ? t('common.mode.default') : mode) : mode;
}

/** A managed default, adjusted only when native metadata explicitly rejects it. */
export function effectiveModeDefault(agent, defaults, options = null, model = '') {
  const mode = agent ? defaults?.[agent] ?? null : null;
  return agent === 'claude' && mode === 'auto' && agentModelOption(options, model)?.supports_auto_mode === false
    ? 'acceptEdits'
    : mode;
}

export function workModeLabel(agent, mode) {
  return mode ? known(`common.workMode.${agent}.${mode}`, {}, mode) : t('common.mode.default');
}

export function reasoningLabel(effort) {
  return known(`common.reasoningEffort.${effort}`, {}, effort);
}

/** An agent's name as the Operator knows it; one this page has no word for, as sent. */
export function agentLabel(agent) {
  return known(`common.agent.${agent}`, {}, agent);
}

/**
 * "Codex · Read Only": what a task runs on, and "Claude · Auto" for a managed task
 * without a Mode. Null for a terminal's, which Boss Agent did not start.
 */
export function runsOn(session) {
  if (!session.agent) return session.mode ?? null;
  return [agentLabel(session.agent), session.work_mode ? workModeLabel(session.agent, session.work_mode) : null, modeLabel(session.agent, session.mode)].filter(Boolean).join(' · ');
}

/** Mirrors the protocol's result normalization; state-only settlement is not another result. */
export function turnCompletion(event, legacyOrigin = null) {
  if (event.type === 'turn.completed') return {
    result: event.result, is_error: event.is_error, interrupted: event.interrupted,
    duration_ms: event.duration_ms, cost_usd: event.cost_usd,
  };
  if (event.type !== 'session.settled' || !(event.completion ?? legacyOrigin !== 'daemon')) return null;
  return {
    result: event.summary,
    is_error: event.outcome === 'failed' || event.outcome === 'interrupted',
    interrupted: event.outcome === 'interrupted', duration_ms: null, cost_usd: null,
  };
}

/* ── a task's history ───────────────────────────────────────────────────── */

/**
 * Whether an online task accepts follow-up input. An advertised prompt connection
 * includes reopening finished work (ADR-0010); archived work must first be restored.
 */
export function canContinue(session, online = true) {
  if (session?.recovery) return false;
  return online && sessionControls(session).prompt && !isArchived(session);
}

/**
 * A task's history as the page shows it: each entry one line of the conversation.
 * The agent's words and the Operator's are the body; the rest is a quiet line between.
 */
export function historyLines(entries, mine = null) {
  const lines = [];
  const occurrences = new Map();
  for (const entry of entries) {
    let line;
    switch (entry.kind) {
      case 'recovery':
        line = { role: 'event', at: entry.at, tone: 'quiet', text: t(`recovery.${entry.status}`) };
        break;
      case 'plan':
        line = { role: 'event', at: entry.at, tone: 'quiet', text: t(entry.outcome === 'editing' ? 'plan.editing' : `plan.outcome.${entry.outcome}`) };
        break;
      case 'prompt':
        line = { role: 'you', at: entry.at, text: entry.text, ...(entry.attachments?.length ? { attachments: entry.attachments } : {}) };
        break;
      case 'output':
        line = { role: 'agent', at: entry.at, text: entry.text };
        break;
      case 'turn_end': {
        const how = entry.outcome === 'interrupted' ? 'web.feed.stopped' : entry.outcome === 'failed' ? 'web.feed.turnFailed' : 'web.feed.turnComplete';
        const cost = formatCost(entry.cost_usd);
        const text = [t(how), entry.duration_ms === null ? null : formatDuration(entry.duration_ms), cost].filter(Boolean).join(' · ');
        line = { role: 'event', at: entry.at, tone: entry.outcome === 'failed' ? 'error' : 'quiet', text };
        if (how === 'web.feed.turnComplete') {
          line.done = [entry.duration_ms === null ? null : t('web.task.took', { duration: formatDuration(entry.duration_ms) }), cost].filter(Boolean).join(' · ');
        }
        break;
      }
      case 'approval': {
        const what =
          entry.park_kind === 'approval'
            ? summariseTool(entry.tool_name, entry.tool_input).headline
            : entry.park_kind === 'elicitation'
              ? t('web.feed.aForm', { server: formInfo(entry).server })
              : t('web.feed.aQuestion');
        const text = entry.outcome ? `${what} — ${describeOutcome(entry, mine)}` : t('web.feed.waiting', { what });
        line = { role: 'event', at: entry.at, tone: entry.outcome ? 'quiet' : 'attention', text };
        break;
      }
      case 'exited':
        line = {
          role: 'event',
          at: entry.at,
          tone: entry.reason === 'crashed' ? 'error' : 'quiet',
          text: t('web.feed.exited', { reason: known(`common.exitReason.${entry.reason}`, {}, entry.reason) }),
        };
        break;
      case 'problem':
        // Its agent could not start: what is wrong, with the one thing that puts it right (ADR-0050).
        line = {
          role: 'event', at: entry.at, tone: 'error',
          text: localise({ text: entry.key, key: entry.key, params: entry.params }),
          remedy: AGENT_REMEDIES[entry.key] && typeof entry.params?.kind === 'string' ? { action: AGENT_REMEDIES[entry.key], kind: entry.params.kind } : null,
        };
        break;
    }
    if (!line) continue;
    // Identity survives a history reload, a translated label or a decided Approval.
    const identity = JSON.stringify([entry.kind, entry.at, entry.turn_id ?? entry.approval_id ?? null]);
    const occurrence = occurrences.get(identity) ?? 0;
    occurrences.set(identity, occurrence + 1);
    lines.push({ ...line, key: `${identity}:${occurrence}` });
  }
  return lines;
}

/** An `Intl` formatter for the page's language; making one costs more than all it formats. */
let clocks = {};
function clock(name, options) {
  if (clocks.language !== i18n.language) clocks = { language: i18n.language };
  return (clocks[name] ??= new Intl.DateTimeFormat(i18n.language, options));
}

function dayName(at, now) {
  const days = Math.round((new Date(at).setHours(0, 0, 0, 0) - new Date(now).setHours(0, 0, 0, 0)) / 86_400_000);
  if (days === 0 || days === -1) return new Intl.RelativeTimeFormat(i18n.language, { numeric: 'auto' }).format(days, 'day');
  return new Date(at).getFullYear() === new Date(now).getFullYear()
    ? clock('day', { month: 'long', day: 'numeric' }).format(at) : clock('date', { dateStyle: 'long' }).format(at);
}

/**
 * A conversation's lines as a phone shows them (ADR-0053). Each time is the hour and minute,
 * under the day's name where the day changes; a Turn that simply ended says how long it took
 * beside its last words, not on a line of its own. One that was halted, that failed or that
 * said nothing keeps its line.
 */
export function phoneLines(lines, now = Date.now()) {
  const shown = [];
  let day = null;
  let said = null;
  for (const line of lines) {
    if (line.done !== undefined && said) {
      if (line.done) said.took = line.done;
      said = null;
      continue;
    }
    const own = new Date(line.at).setHours(0, 0, 0, 0);
    // Today needs no name until another day has come before it.
    if (day === null ? own !== new Date(now).setHours(0, 0, 0, 0) : own > day) shown.push({ role: 'day', at: line.at, text: dayName(line.at, now), key: `day:${own}` });
    if (day === null || own > day) day = own;
    const next = { ...line, time: clock('time', { hour: '2-digit', minute: '2-digit' }).format(line.at) };
    if (line.role === 'you') said = null;
    else if (line.role === 'agent') said = next;
    shown.push(next);
  }
  return shown;
}

/** What puts each agent problem right, as a button beside it says (ADR-0050). */
export const AGENT_REMEDIES = { 'notice.agentMissing': 'install', 'notice.agentOutdated': 'update', 'notice.agentSignedOut': 'login' };

/* ── what a Turn in progress is doing ───────────────────────────────────── */

/** How many of a Turn's tool calls the page keeps to show. */
export const ACTIVITY_KEEP = 40;

const activityKey = (node, sessionId) => `${node}\u0000${sessionId}`;

/**
 * Folds a stream event into what each Session's Turn in progress has been doing:
 * `Map<key, {turn_id, steps: [{at, tool_name, tool_input}], count}>`. A tool call adds
 * a step; the Turn's end, or the Session's, forgets it. True when anything changed.
 */
export function reduceActivity(activity, node, event, at = Date.now()) {
  if (!event?.session_id) return false;
  const key = activityKey(node, event.session_id);
  switch (event.type) {
    case 'turn.activity': {
      let turn = activity.get(key);
      if (!turn || turn.turn_id !== event.turn_id) {
        turn = { turn_id: event.turn_id, steps: [], count: 0 };
        activity.set(key, turn);
      }
      turn.steps.push({ at, tool_name: event.tool_name, ...(event.tool_input ? { tool_input: event.tool_input } : {}) });
      if (turn.steps.length > ACTIVITY_KEEP) turn.steps.splice(0, turn.steps.length - ACTIVITY_KEEP);
      turn.count++;
      // This page's own clock, so a history answer asked for earlier cannot undo it.
      turn.updated = Date.now();
      return true;
    }
    case 'turn.completed':
      if (activity.get(key)?.turn_id !== event.turn_id) return false;
      return activity.delete(key);
    case 'session.settled':
    case 'session.exited':
      return activity.delete(key);
    default:
      return false;
  }
}

/**
 * Adopts what a history answer says the Turn in progress has done, unless the stream
 * has shown something since the answer was asked for (`asked`, this page's clock), or
 * more of that same Turn. A null answer means none is in progress.
 */
export function seedActivity(activity, node, sessionId, recorded, asked = 0) {
  const key = activityKey(node, sessionId);
  const known = activity.get(key);
  if (known && known.updated > asked) return false;
  if (!recorded) return activity.delete(key);
  if (known && known.turn_id === recorded.turn_id && known.count >= recorded.count) return false;
  activity.set(key, { turn_id: recorded.turn_id, steps: recorded.steps.slice(-ACTIVITY_KEEP), count: recorded.count });
  return true;
}

export function activityOf(activity, node, sessionId) {
  return activity.get(activityKey(node, sessionId)) ?? null;
}

/**
 * One line for a tool call: the tool's own name, as on an Approval card, and what it
 * acts on — a command, a path relative to the task's folder, a pattern, a URL. The
 * title carries the longer form when there is one.
 */
export function activityStep(toolName, input, cwd = null) {
  input = input && typeof input === 'object' ? input : {};
  const text = (value) => (typeof value === 'string' ? value : typeof value === 'number' ? String(value) : '');
  const firstLine = (value) => text(value).split('\n').find((line) => line.trim()) ?? '';
  const relative = (path) => {
    const value = text(path);
    const base = cwd ? cwd.replace(/\/+$/, '') : '';
    return base && value.startsWith(`${base}/`) ? value.slice(base.length + 1) : value;
  };
  const step = (tool, detail, title = '') => ({ tool, detail: ellipsise(detail, 200), title: title || detail });
  if (toolName.startsWith('mcp__')) {
    const [, server = '?', ...rest] = toolName.split('__');
    const first = Object.values(input).map(text).find(Boolean) ?? '';
    return step(`${server}::${rest.join('__') || '?'}`, firstLine(first), first);
  }
  switch (toolName) {
    case 'Bash':
      return step(toolName, firstLine(input.command), [text(input.description), text(input.command)].filter(Boolean).join('\n'));
    case 'Read':
    case 'Write':
    case 'Edit':
    case 'MultiEdit':
      return step(toolName, relative(input.file_path), text(input.file_path));
    case 'NotebookEdit':
      return step(toolName, relative(input.notebook_path), text(input.notebook_path));
    case 'Grep':
    case 'Glob': {
      const where = text(input.path) ? relative(input.path) : '';
      return step(toolName, [text(input.pattern), where].filter(Boolean).join(' · '));
    }
    case 'WebFetch':
      return step(toolName, text(input.url), [text(input.url), text(input.prompt)].filter(Boolean).join('\n'));
    case 'WebSearch':
    case 'ToolSearch':
      return step(toolName, text(input.query));
    case 'Task':
    case 'Agent':
      return step(toolName, [text(input.description), text(input.subagent_type)].filter(Boolean).join(' · '), text(input.prompt) || text(input.description));
    case 'apply_patch': {
      const files = Array.isArray(input.files) ? input.files.map(relative) : [];
      return step(toolName, files.join(', '));
    }
    default: {
      const first = Object.values(input).map(text).find(Boolean) ?? '';
      return step(toolName, firstLine(first), first);
    }
  }
}

/** A side chat is listed with its task and opened beside it, never as a task of its own (ADR-0027). */
export function isSideChat(session) {
  return typeof session?.side_of === 'string' && session.side_of !== '';
}

/**
 * `/btw` or `/side` as the whole message, with or without a question: a side chat of
 * the task (ADR-0027), as in Claude Code, Codex, T3 Code and Orca. Null for anything else.
 */
export function parseSideChatCommand(text) {
  const match = /^\/(?:btw|side)(?:\s+([\s\S]*))?$/i.exec(text.trim());
  return match ? { question: (match[1] ?? '').trim() } : null;
}

/** Stream events that change what a task's history says. Deltas are only a preview. */
export function changesHistory(event) {
  return event.type !== 'turn.delta' && event.type !== 'turn.activity' && event.type !== 'notice' && event.type !== 'approval.reminder';
}

/** The planning controls use each agent's own mode setting. */
export function conversationMode(session) {
  return (session?.agent === 'codex' && session.work_mode === 'plan') || (session?.agent === 'claude' && session.mode === 'plan') ? 'plan' : 'default';
}

export function promptModeOptions(session, selected) {
  if (!selected || selected === conversationMode(session)) return {};
  if (session.agent === 'codex') return { work_mode: selected };
  if (session.agent === 'claude') return { mode: selected === 'plan' ? 'plan' : 'auto' };
  return {};
}

/* ── the feed ───────────────────────────────────────────────────────────── */

export const FEED_LIMIT = 300;

export function emptyFeed() {
  return { items: [], live: new Map(), lines: 0 };
}

/**
 * Folds one stream frame into the feed. Returns the same object, changed.
 *
 * `items` are the lines that stay. `live` is what each task said last on its way, one line
 * a task (ADR-0052): `turn.delta` writes it, `turn.output` makes it whole, the task's next
 * words take its place, and the Turn's end removes it. Words with something to read in
 * them stay, and so does a Turn's result, which is told once: where an output said the
 * same, the Turn's end takes its place.
 *
 * A line keeps its frame, which holds the `category` that Activity shows and filters by
 * (ADR-0044). Its number is its place among the others, and names it on the page: a live
 * line has one as long as the same words are being written.
 */
export function reduceFeed(feed, frame) {
  if (frame.t === 'resync') {
    feed.items.length = 0;
    feed.live.clear();
    return feed;
  }
  if (frame.t === 'node.status') {
    push(feed, frame);
    return feed;
  }
  if (frame.t !== 'event') return feed;
  const { node, event } = frame;
  const key = `${node}\u0000${event.session_id}`;
  const live = feed.live.get(key);
  switch (event.type) {
    case 'turn.delta': {
      const more = live?.writing && live.turn_id === event.turn_id ? live : null;
      say(feed, key, frame, (more?.body ?? '') + event.text, more, true);
      return feed;
    }
    case 'turn.output':
      feed.live.delete(key);
      if (frame.category !== 'progress') break;
      say(feed, key, frame, event.text, live?.writing && live.turn_id === event.turn_id ? live : null);
      return feed;
    case 'turn.completed':
    case 'session.settled': {
      const completed = turnCompletion(event);
      if (!completed) return feed;
      feed.live.delete(key);
      const last = live && !live.writing ? live : null;
      // Some agents give no result when they are stopped; what they said last is one.
      const result = completed.result?.trim() ? completed.result : last?.body ?? null;
      if (frame.category === 'progress') {
        // The agent only reported in: its own background work goes on.
        if (result) say(feed, key, frame, result, last?.body.trim() === result.trim() ? last : null);
        return feed;
      }
      const told = feed.items.findLastIndex(({ frame: { node: from, event: said } }) => said?.type === 'turn.output' && from === node
        && said.session_id === event.session_id && (event.type !== 'turn.completed' || said.turn_id === event.turn_id));
      if (told >= 0 && feed.items[told].body.trim() === result?.trim()) feed.items.splice(told, 1);
      push(feed, result === completed.result ? frame : { ...frame, event: { ...event, [event.type === 'turn.completed' ? 'result' : 'summary']: result } });
      return feed;
    }
    case 'session.exited':
      feed.live.delete(key);
      break;
  }
  push(feed, frame);
  return feed;
}

/** What the task says now, on the line of `same` while these are the same words, else on a new one. */
function say(feed, key, { node, received_at, category = null, event }, body, same = null, writing = false) {
  feed.lines += same ? 0 : 1;
  feed.live.set(key, {
    node, session: event.session_id, turn_id: event.turn_id ?? null, category, body, writing, spoken: true,
    at: same?.at ?? received_at, line: same?.line ?? feed.lines,
  });
}

function push(feed, frame) {
  const line = describeFrame(frame);
  if (!line) return;
  feed.lines += 1;
  feed.items.push({ node: frame.node, at: frame.received_at, session: frame.event?.session_id ?? null, category: frame.category ?? null, frame, line: feed.lines, ...line });
  if (feed.items.length > FEED_LIMIT) feed.items.splice(0, feed.items.length - FEED_LIMIT);
}

/** Tells every line again, in the language the page has changed to. */
export function retellFeed(feed) {
  feed.items = feed.items.map((item) => ({ ...item, ...describeFrame(item.frame) }));
}

function describeFrame(frame) {
  if (frame.t === 'event') return describeEvent(frame.event, frame.running);
  return { tone: frame.online ? 'ok' : 'warn', title: t(frame.online ? 'web.feed.nodeConnected' : 'web.feed.nodeDisconnected'), body: null };
}

/**
 * Why an agent's process went, beyond its exit reason: a Leader sends a code (`idle`,
 * `input_unconfirmed`, an agent's own `prompt_input_exit`), `exit <status>`, a signal's
 * name or a start error's words. Codes and exit statuses are said in the page's language;
 * the rest is as sent. `other` says nothing more than the reason does.
 */
export function exitDetail(detail) {
  if (!detail || detail === 'other') return null;
  const status = /^exit (\d+)$/.exec(detail);
  if (status) return t('common.exitDetail.status', { status: status[1] });
  return /^[a-z_]+$/.test(detail) ? known(`common.exitDetail.${detail}`, {}, detail) : detail;
}

/**
 * One feed line for an event, or null for the ones that are not worth one. `running` is
 * how much of the task's background work goes on after a completion; `spoken` marks a body
 * that is the agent's own Markdown.
 */
export function describeEvent(event, running = 0) {
  switch (event.type) {
    case 'session.created': {
      const session = sessionLabel(event);
      return {
        tone: 'info',
        title: t(event.observed ? 'web.feed.observing' : event.resumed ? 'web.feed.resumed' : 'web.feed.started', { session }),
        body: t(event.origin === 'terminal' ? 'web.feed.inTerminal' : 'web.feed.byBoss', { cwd: event.cwd }),
      };
    }
    case 'turn.started':
      return null;
    case 'turn.activity':
      return null;
    case 'turn.output':
      return { tone: 'text', title: t('web.feed.output'), body: event.text, spoken: true };
    case 'turn.completed':
    case 'session.settled': {
      const completed = turnCompletion(event);
      // A Turn that ends with a plan is told by the plan, which follows.
      if (!completed || event.plan_ready) return null;
      const cost = formatCost(completed.cost_usd);
      const how = t(completed.interrupted ? 'web.feed.stopped' : completed.is_error ? 'web.feed.turnFailed' : 'web.feed.turnComplete');
      return {
        tone: completed.interrupted ? 'info' : completed.is_error ? 'error' : 'ok',
        title: [how, completed.duration_ms === null ? null : formatDuration(completed.duration_ms), cost,
          running > 0 ? t('common.stillRunning', { count: running }) : null].filter(Boolean).join(' · '),
        body: completed.result,
        spoken: true,
      };
    }
    case 'session.exited': {
      const reason = known(`common.exitReason.${event.reason}`, {}, event.reason);
      return { tone: event.reason === 'crashed' ? 'error' : 'info', title: t('web.feed.exited', { reason }), body: exitDetail(event.detail) };
    }
    case 'session.archived':
    case 'session.unarchived':
      return {
        tone: 'info',
        title: t(event.type === 'session.archived' ? 'web.archive.archived' : 'web.archive.restored', { session: sessionLabel(event.session) }),
        body: null,
      };
    case 'approval.requested': {
      const what =
        event.kind === 'approval'
          ? summariseTool(event.tool_name, event.tool_input).headline
          : event.kind === 'elicitation'
            ? t('web.feed.aForm', { server: formInfo(event).server })
            : t('web.feed.aQuestion');
      return { tone: 'attention', title: t('web.feed.waiting', { what }), body: null };
    }
    case 'plan.ready':
      return { tone: 'attention', title: t('plan.ready'), body: event.plan_text ?? event.plan.preview, spoken: true };
    case 'plan.updated':
      return event.plan.state === 'editing' ? { tone: 'info', title: t('plan.editing'), body: null } : null;
    case 'plan.resolved':
      return { tone: 'info', title: t(`plan.outcome.${event.outcome}`), body: null };
    case 'approval.decided':
      return { tone: event.outcome === 'abandoned' ? 'warn' : 'info', title: describeOutcome(event), body: null };
    case 'approval.reminder':
      return { tone: 'attention', title: t('web.feed.reminder', { count: event.sequence }), body: null };
    case 'notice':
      return { tone: event.level === 'info' ? 'info' : event.level, title: localise(event), body: null };
    default:
      return null;
  }
}

/**
 * Where a page keeps what belongs to its own tab: unsent words, the open conversations, where the
 * Boss was reading. The Android app has one page, which the system may take away while nobody sees
 * it, and with it all a tab keeps: there it stays until the sign-out (ADR-0054).
 */
export const tabStorage = () => (globalThis.bossApp ? globalThis.localStorage : globalThis.sessionStorage);

/* ── the stream ─────────────────────────────────────────────────────────── */

/** Where to reopen the stream, resuming after the last frame seen when there was one. */
export function streamUrl(location, resume) {
  const scheme = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const query = `?recent=${FEED_LIMIT}` +
    (resume && resume.epoch ? `&since=${encodeURIComponent(String(resume.seq))}&epoch=${encodeURIComponent(resume.epoch)}` : '');
  return `${scheme}//${location.host}/api/v1/stream${query}`;
}

/** Reconnect delays: quick at first, then no more than every `most`. */
export function backoff(attempt, most = 30_000) {
  return Math.min(most, 1_000 * 2 ** Math.min(attempt, 5));
}

/**
 * Whether HQ closed a connection because the sign-in is over, or is the Admin's, who has no stream.
 * It uses the same code when no sign-in reached it in time, as when the phone slept just then
 * (`AUTH_LATE` in wire.ts): that one is as good as it was.
 */
const signInEnded = (code, reason) => code === 4403 || code === 4401 && reason !== 'auth required';
/** While the page shows: how often HQ is asked whether the stream still works, and how long it may take to say so. */
const PING_EVERY = 25_000;
const PING_WAIT = 10_000;
/** With no answer for this long another connection is opened beside the one in question. */
const PING_DOUBT = 3_000;
/** How long a new connection may take before another is tried. */
const HELLO_WAIT = 10_000;
/** The longest wait between tries while the page shows, and while it does not. */
const RETRY_SHOWN = 5_000;
const RETRY_HIDDEN = 30_000;

/**
 * The page's connection to HQ's stream, which finds out for itself that it has died (ADR-0054).
 *
 * A phone's sleep or a change of network can take the connection away with neither end told: no
 * `close` ever comes, and the page would say it is live, and show old work, for as long as it is
 * open. HQ's own pings do not help, as a browser answers them without telling the page. So the
 * page asks, `{t:'ping'}`, and HQ answers `{t:'pong'}`; an HQ from before that says in its `hello`
 * that it cannot, by saying nothing, and is not asked.
 *
 * `check()` is for when the connection may well be gone: the page is back in view, the phone has
 * a network again. It asks, and opens the next connection without waiting for the answer. The one
 * that speaks first is kept, so a connection that was fine loses nothing, not even a reply half
 * written, and one that was not is replaced as fast as a new one can be made. What a phone kept for
 * the page while it slept arrives late and proves nothing: only the answer to this ping does.
 *
 * `frame` gets every frame HQ sends, once, from one connection at a time; `changed`, that `state`
 * did: `lostAt` is when the connection went, or came into doubt, and null while it is live;
 * `heardAt`, the last time HQ said anything. `changed(true)` says that a connection in doubt was
 * fine after all, and nothing was missed. `ended` is called once, when HQ says the sign-in is over.
 */
export function createLink({
  open, auth, frame, changed = () => {}, ended = () => {}, hidden = () => false, now = Date.now,
  setTimeout: set = setTimeout.bind(globalThis), clearTimeout: clear = clearTimeout.bind(globalThis),
}) {
  const state = { live: false, lostAt: null, heardAt: now() };
  let current = null;
  let next = null;
  let retry = null;
  let attempt = 0;
  let over = false;
  /** Whether this HQ answers pings, the ping it has not answered yet, and when the next one goes. */
  let answers = false;
  let ping = null;
  let pings = 0;
  let turn = null;
  /** The newest frame `frame` was given, of those HQ numbers. */
  let given = null;

  const settle = (live, unbroken = false) => {
    const lostAt = live ? null : state.lostAt ?? now();
    if (state.live === live && state.lostAt === lostAt) return;
    Object.assign(state, { live, lostAt });
    changed(unbroken);
  };
  const quiet = () => {
    clear(turn);
    clear(ping?.doubt);
    clear(ping?.limit);
    ping = null;
  };
  /** Lets a connection go without waiting for it to close: a dead one takes its time. */
  const abandon = (link) => {
    clear(link.limit);
    link.socket.close();
  };

  function dial() {
    clear(retry);
    retry = null;
    if (over || next) return;
    const socket = open();
    const link = next = { socket, at: now(), limit: null, given: null };
    link.limit = set(() => gone(link), HELLO_WAIT);
    socket.addEventListener('open', () => socket.send(JSON.stringify(auth())));
    socket.addEventListener('message', (message) => {
      if (link !== current && link !== next) return;
      let said;
      try {
        said = JSON.parse(message.data);
      } catch {
        return;
      }
      if (link === next) {
        if (said.t !== 'hello') return;
        take(link, said);
      }
      hear(said);
    });
    socket.addEventListener('close', (event) => gone(link, signInEnded(event.code, event.reason)));
  }

  /** The new connection is up: whatever was there before is not needed. */
  function take(link, hello) {
    const before = current;
    clear(link.limit);
    quiet();
    current = link;
    next = null;
    attempt = 0;
    answers = hello.pings === true;
    // What came over the old one while this one was being opened comes over this one again.
    link.given = given;
    if (before) abandon(before);
    state.heardAt = now();
    settle(true);
    askLater();
  }

  function hear(said) {
    state.heardAt = now();
    if (said.t !== 'pong') {
      // HQ starts over, from frames it may have sent before.
      if (said.t === 'resync') given = current.given = null;
      else if (said.t !== 'hello' && Number.isSafeInteger(said.seq)) {
        if (current.given !== null && said.seq <= current.given) return;
        given = Math.max(given ?? 0, said.seq);
      }
      return frame(said);
    }
    if (!ping || said.id !== ping.id) return;
    // The connection in question works, and the one being opened beside it is not needed.
    quiet();
    clear(retry);
    retry = null;
    attempt = 0;
    if (next) {
      const spare = next;
      next = null;
      abandon(spare);
    }
    settle(true, true);
    askLater();
  }

  /** `link` has closed, or has not answered in time. */
  function gone(link, signedOut = false) {
    if (link === next) next = null;
    else if (link === current) {
      current = null;
      quiet();
      // HQ never said how lately the page was up to date: it was until now.
      if (!answers) state.heardAt = now();
      settle(false);
    } else return;
    abandon(link);
    if (signedOut) {
      stop();
      ended();
      return;
    }
    // A connection that is not in question needs no other.
    if (next || current && !ping) return;
    clear(retry);
    retry = set(dial, backoff(attempt++, hidden() ? RETRY_HIDDEN : RETRY_SHOWN));
  }

  function askLater() {
    clear(turn);
    if (answers) turn = set(() => (hidden() ? askLater() : ask(PING_DOUBT)), PING_EVERY);
  }

  /** Asks HQ over the current connection; `doubt` is how long until another is opened beside it. */
  function ask(doubt) {
    const link = current;
    quiet();
    ping = {
      id: ++pings,
      doubt: set(() => {
        settle(false);
        dial();
      }, doubt),
      limit: set(() => gone(link), PING_WAIT),
    };
    link.socket.send(JSON.stringify({ t: 'ping', id: ping.id }));
  }

  function stop() {
    over = true;
    quiet();
    clear(retry);
    for (const link of [next, current]) if (link) abandon(link);
    next = current = null;
  }

  return {
    state,
    start() {
      state.heardAt = now();
      settle(false);
      dial();
    },
    stop,
    check() {
      if (over) return;
      attempt = 0;
      // A try from before is as likely to hang as what it was to replace.
      if (next && now() - next.at > 1_000) {
        const stuck = next;
        next = null;
        abandon(stuck);
      }
      if (current && answers) return ask(0);
      // An HQ that cannot be asked: only a new connection is known to work.
      if (current) gone(current);
      dial();
    },
  };
}

/**
 * The two ways to ask HQ for the same thing. A browser keeps what it asks without credentials
 * off the connections it uses for the rest, so each way has a connection of its own; the
 * sign-in is in a header, which goes with either. The first is the usual one.
 */
const WAYS = ['same-origin', 'omit'];
/**
 * HQ marks every answer of its own (`HQ_HEADER` in wire.ts). A proxy that knows the Boss by a
 * cookie turns away what comes without one, perhaps with a page of its own: that is not HQ's word.
 */
const HQ_HEADER = 'x-boss-hq';
/** The longest a read may take, and how long HQ may take over one: it gives a Leader 8 seconds, and 90 for the few that are `slow`. */
const READ_LIMIT = 100_000;
const HQ_LIMIT = 12_000;
const LOOK_LIMIT = 10_000;
/** How much later than the other the usual way may answer and still be the one to keep: less once it is in doubt. */
const GRACE = 1_000;
const DOUBTFUL_GRACE = 300;
const NO_ANSWER = { status: 0, body: null };

/**
 * Reads from HQ over a connection that works (ADR-0054). When the stream dies unannounced, so
 * does the connection the browser keeps for everything else, and over HTTP/2 all of it waits
 * there, new questions too, until the browser finds out.
 *
 * How long a read takes says nothing: a Leader may be slow, and must not be asked twice for it.
 * So a read kept waiting has `health` asked both ways at once. The usual way is kept if it answers
 * nearly as soon as the other; else everything takes the other from then on, and what waits on the
 * usual one is asked again there. A read waits `patience` before that, and only `doubtful` after
 * `doubt()`, until something answers. One that is still out when HQ answers what it was asked long
 * after it has lost its answer, as when each request has a connection of its own: it goes again.
 *
 * `silent` is called when HQ answers neither way, while something waits for it.
 */
export function createReader(request, {
  health = '/api/v1/health', patience = 9_000, doubtful = 3_000, silent = () => {}, now = Date.now,
  setTimeout: set = setTimeout.bind(globalThis), clearTimeout: clear = clearTimeout.bind(globalThis),
} = {}) {
  // The page itself has just come this way.
  let way = 0;
  let trusted = true;
  let looking = null;
  /** Whether a proxy turned away what came without its cookie: then there is only the usual way. */
  let shut = false;
  /** When each way last had an answer. */
  const answeredAt = [-Infinity, -Infinity];
  /** Every read without an answer yet, as the function that asks it one way or the other. */
  const unanswered = new Set();

  const turnedAway = (response) => {
    if (response.headers.has(HQ_HEADER) || !response.redirected && ![401, 403].includes(response.status)) return false;
    shut = true;
    way = 0;
    return true;
  };

  const ask = async (path, options, which, stop) => {
    if (which !== 0 && shut) return null;
    try {
      const response = await request(path, { ...options, credentials: WAYS[which], signal: stop.signal });
      if (which === 0 || response.headers.has(HQ_HEADER)) return response;
      turnedAway(response);
      return null;
    } catch {
      return null;
    }
  };

  /** All of an answer: one that was cut short, or is not HQ's at all, is none. */
  const whole = async (response) => {
    const { status } = response;
    if (status === 204) return { status, body: null };
    const body = await response.json().catch(() => null);
    return body === null && response.ok ? NO_ANSWER : { status, body };
  };

  /** `since` is when HQ was asked what it has now answered this way. */
  function answeredBy(which, since = -Infinity) {
    way = which;
    trusted = true;
    answeredAt[which] = now();
    for (const again of [...unanswered]) void again(which, since);
  }

  /** `{ status, body }` as HQ answered; status 0 for no answer, and `late` when that was for want of time. */
  function read(path, options = {}, { within = READ_LIMIT, slow = false } = {}) {
    const first = way;
    return new Promise((resolve) => {
      /** The requests out, each `{ by, at, stop }`, and the ways it has gone. */
      const out = new Set();
      const tried = new Set();
      let answered = false;
      let done = false;
      let wait = null;
      const finish = (result) => {
        if (done) return;
        done = true;
        clear(limit);
        clear(wait);
        unanswered.delete(over);
        for (const { stop } of out) stop.abort();
        resolve(result);
      };
      const over = async (which, since = -Infinity) => {
        if (done || answered) return;
        // What is out that way may still be answered, unless HQ has answered what it was asked long after.
        if ([...out].some((other) => other.by === which && (slow || since - other.at < HQ_LIMIT))) return;
        const mine = { by: which, at: now(), stop: new AbortController() };
        out.add(mine);
        tried.add(which);
        const response = await ask(path, options, which, mine.stop);
        if (done || answered) return;
        if (!response) {
          out.delete(mine);
          if (out.size > 0) return;
          if (tried.size === WAYS.length) finish(NO_ANSWER);
          else void over(1 - which);
          return;
        }
        answered = true;
        clear(wait);
        unanswered.delete(over);
        for (const other of out) if (other !== mine) other.stop.abort();
        answeredBy(which, mine.at);
        finish(await whole(response));
      };
      const doubt = () => {
        wait = set(() => {
          void look();
          doubt();
        }, trusted ? patience : doubtful);
      };
      const limit = set(() => finish({ ...NO_ANSWER, late: true }), within);
      unanswered.add(over);
      doubt();
      void over(first);
    });
  }

  /** Asks both ways, once at a time however many want to know; resolves with HQ's health. */
  function look() {
    if (looking) return looking.answer;
    const stops = WAYS.map(() => new AbortController());
    const usual = way;
    let end;
    let grace = null;
    const mine = looking = {
      at: now(),
      answer: new Promise((resolve) => {
        const limit = set(() => {
          end({ ...NO_ANSWER, late: true });
          silent();
        }, LOOK_LIMIT);
        end = (result) => {
          clear(limit);
          clear(grace);
          if (looking === mine) looking = null;
          for (const stop of stops) stop.abort();
          resolve(result);
        };
      }),
      stop: () => end(NO_ANSWER),
    };
    let failed = 0;
    let taken = false;
    let other = null;
    const take = async (which, response, since) => {
      if (taken || looking !== mine) return;
      taken = true;
      answeredBy(which, since);
      end(await whole(response));
    };
    WAYS.forEach(async (_, which) => {
      const response = await ask(health, { cache: 'no-store' }, which, stops[which]);
      if (taken || looking !== mine) return;
      if (!response) {
        if (++failed === WAYS.length) {
          end(NO_ANSWER);
          silent();
        } else if (other) other();
      } else if (which === usual || failed) void take(which, response, mine.at);
      else {
        // Another read may have had its answer the usual way meanwhile.
        other = () => (answeredAt[usual] > mine.at ? take(usual, response) : take(which, response, mine.at));
        grace = set(other, trusted ? GRACE : DOUBTFUL_GRACE);
      }
    });
    return mine.answer;
  }

  return {
    read,
    /**
     * Sends what changes something: once, in doubt over the connection found to work. Turned away
     * by a proxy for want of its cookie, it has not been to HQ, and goes the usual way.
     */
    async send(path, options) {
      if (!trusted) await Promise.race([look(), new Promise((resolve) => { set(resolve, doubtful); })]);
      const which = way;
      const response = await request(path, { ...options, credentials: WAYS[which] });
      return which !== 0 && turnedAway(response) ? request(path, { ...options, credentials: WAYS[0] }) : response;
    },
    health: () => (trusted ? read(health, { cache: 'no-store' }) : look()),
    doubt() {
      trusted = false;
      // A look from before is as likely to wait for nothing as what it was to find out about; one just begun is not.
      if (looking && now() - looking.at > 1_000) looking.stop();
    },
  };
}

/** Events after which the Hub's lists of Approvals and Sessions have changed. */
export function changesLists(event) {
  if (event.type === 'session.recovery') return true;
  return event.type !== 'turn.delta' && event.type !== 'turn.activity' && event.type !== 'turn.output';
}

/**
 * A Turn's progress asks for no list, so the listed Session's last activity moves on with
 * it here, as the Hub's own picture does. Returns whether it moved.
 */
export function noteActivity(sessions, node, event) {
  if (event.type !== 'turn.delta' && event.type !== 'turn.activity' && event.type !== 'turn.output') return false;
  if (!Number.isFinite(event.ts)) return false;
  const session = sessions.find((entry) => entry.node === node && entry.session_id === event.session_id);
  if (!session || session.last_activity_at >= event.ts) return false;
  session.last_activity_at = event.ts;
  return true;
}

/* ── Nodes and Projects ─────────────────────────────────────────────────── */

export function channelState(channel) {
  if (!channel.configured) return { key: 'web.channels.notConfigured', tone: '' };
  if (!channel.enabled) return { key: 'web.channels.disabled', tone: '' };
  if (channel.starting) return { key: 'web.channels.starting', tone: '' };
  if (channel.error || !channel.running) return { key: 'web.channels.attention', tone: 'warn' };
  return { key: 'web.channels.running', tone: channel.operator ? 'ok' : 'warn' };
}

/** One actionable reason per object. Setup choices and first samples are informational. */
export function statusIssues(info, admin = false) {
  const issues = [];
  const machines = admin ? [{ ...info.hub, online: true }] : info.nodes ?? [];
  for (const machine of machines) {
    const key = !machine.online ? 'web.server.stale'
      : machine.collection_failed ? 'web.status.collectionFailed'
        : machine.report_at && info.now - machine.report_at > 120_000 ? 'web.status.staleData' : null;
    if (key) issues.push({ kind: admin ? 'hub' : 'node', target: machine.name, key });
  }
  if (!admin) for (const channel of info.channels ?? []) {
    if (!channel.configured || !channel.enabled || channel.starting) continue;
    const key = channel.error ?? (!channel.running ? 'web.status.stopped' : !channel.operator ? 'web.channels.unbound' : null);
    if (key) issues.push({ kind: 'channel', target: channel.kind, label: channel.name_key, key });
  }
  return issues;
}

/** The steps of the Android app's own update while it runs, and why one can fail (ADR-0048). */
const APP_UPDATE_UNDERWAY = new Set(['downloading', 'permission', 'installing']);
const APP_UPDATE_ERRORS = new Set(['unavailable', 'network', 'checksum', 'signature', 'permission', 'install']);

/**
 * What the page shows of the Android app (ADR-0048). `app` is what the app said of itself,
 * `{code, name, updates}`, or null in a browser and in an app too old to say; `offer` is
 * the release HQ offers, from its health; `update` is where the app's own update is.
 * Settings shows the app's version inside it, and elsewhere HQ's package to install; the
 * Update button shows inside an app that updates itself while HQ offers a newer release.
 */
export function appUpdateView(app, offer, update) {
  const underway = APP_UPDATE_UNDERWAY.has(update?.step);
  const failed = !underway && update?.step === 'failed';
  return {
    row: app ? 'app' : offer ? 'download' : null,
    version: (app ? app.name : offer?.name) ?? '',
    update: underway || !!(app?.updates && offer && offer.code > app.code),
    underway,
    /** The Update button's word: `web.appUpdate.<label>`. */
    label: underway ? update.step : failed ? 'retry' : 'update',
    /** Why the last update failed: `web.appUpdate.errors.<error>`. */
    error: failed ? (APP_UPDATE_ERRORS.has(update.reason) ? update.reason : 'install') : null,
  };
}

/** In this tab, the version a reload was last made for: one that brought this page back is not tried again. */
const PAGE_RELOAD_KEY = 'boss.hub.pageReload';

/**
 * Keeps an open page the one HQ serves (ADR-0047). `own` is the version HQ wrote into
 * this page as it served it, and `/api/v1/health` says the one it serves now, which
 * changes with the checkout as well as with a restart. A page out of date reloads
 * itself when `check(true)` says it is opening or coming back into view, unless `busy()`
 * says the Boss is in the middle of something, or a reload for that version already
 * brought this one back. Otherwise it only says so, in `state.stale`.
 */
export function createPageFreshness(own, request, onChange = () => {}, {
  reload = () => globalThis.location.reload(),
  storage = globalThis.sessionStorage,
  busy = () => false,
} = {}) {
  const state = { stale: false };
  let asking = null;
  let arriving = false;
  const tried = () => {
    try {
      return storage?.getItem(PAGE_RELOAD_KEY) ?? null;
    } catch {
      return null;
    }
  };
  const remember = (version) => {
    try {
      if (version === null) storage?.removeItem(PAGE_RELOAD_KEY);
      else storage?.setItem(PAGE_RELOAD_KEY, version);
    } catch {
      // Nothing kept: a reload that brings this page back may be tried once more.
    }
  };
  async function ask() {
    const result = await Promise.resolve().then(() => request('GET', '/api/v1/health')).catch(() => null);
    // Whatever asks from here on is answered afresh.
    asking = null;
    const page = result?.status === 200 ? result.body?.page : null;
    // No answer, as while HQ restarts, or an HQ that does not say: nothing to go by yet.
    if (typeof page !== 'string' || page === '') return;
    const arrived = arriving;
    arriving = false;
    const stale = page !== own;
    if (stale !== state.stale) {
      state.stale = stale;
      onChange();
    }
    if (!stale) return remember(null);
    if (!arrived || busy() || tried() === page) return;
    remember(page);
    reload();
  }
  return {
    state,
    /** `arrived`: the page is opening or coming back into view, when a reload takes nothing from under the Boss. */
    check(arrived = false) {
      if (!own) return Promise.resolve();
      arriving ||= arrived;
      asking ??= ask();
      return asking;
    },
  };
}

/** Statuses a page reads as its Hub restarting: no answer, or a proxy with nothing behind it. */
const HUB_RESTARTING = new Set([0, 502, 503, 504]);
const HUB_UPDATE_DONE = new Set(['succeeded', 'failed', 'unconfirmed']);

/**
 * An authorized account's Hub update: check origin/main, confirm, then watch the
 * job through the Hub's own restart. An unreachable Hub is that restart, not a failure: the
 * reader keeps asking, backing off to every 5 s, and says when two minutes pass.
 * Once the Hub reports the target build it reloads the page, once, and only for a
 * job it watched run: the page's files changed with the checkout.
 */
export function createHubUpdateReader(
  request,
  onChange = () => {},
  {
    setTimeout: set = setTimeout.bind(globalThis),
    clearTimeout: clearTimer = clearTimeout.bind(globalThis),
    now = Date.now,
    reload = () => globalThis.location.reload(),
  } = {},
) {
  const initial = () => ({
    open: false, hidden: false, status: null, check: null, phase: 'idle', error: null,
    current: false, unreachableSince: null, notBack: false, watched: null,
  });
  const state = initial();
  let timer = null;
  let withdraw = null;
  let attempt = 0;
  let generation = 0;
  let lifecycle = 0;
  let reloaded = false;
  const pending = new Set();
  const running = (update) => !!update && !HUB_UPDATE_DONE.has(update.stage);
  // A request that hangs is as good as no answer.
  const ask = (method, path, body) => new Promise((resolve) => {
    const current = lifecycle;
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimer(limit);
      pending.delete(cancel);
      resolve(result);
    };
    const cancel = () => finish({ status: 0, body: null });
    const limit = set(cancel, 10_000);
    pending.add(cancel);
    Promise.resolve().then(() => current === lifecycle ? request(method, path, body) : { status: 0, body: null })
      .catch(() => ({ status: 0, body: null })).then(finish);
  });
  const stop = () => {
    lifecycle++;
    generation++;
    if (timer !== null) clearTimer(timer);
    if (withdraw !== null) clearTimer(withdraw);
    timer = null;
    withdraw = null;
    for (const cancel of pending) cancel();
  };
  const denied = (result) => {
    if (result.status !== 401 && result.status !== 403) return false;
    stop();
    Object.assign(state, initial(), { error: result });
    onChange();
    return true;
  };
  const schedule = (ms) => {
    if (timer !== null) clearTimer(timer);
    timer = state.open ? set(() => { timer = null; void poll(); }, ms) : null;
  };
  const unreachable = () => {
    state.unreachableSince ??= now();
    state.notBack = now() - state.unreachableSince >= 120_000;
    schedule(Math.min(5_000, 1_000 * 2 ** Math.min(attempt++, 3)));
  };
  const watch = (update) => {
    state.status = { ...(state.status ?? {}), update };
    if (running(update)) state.watched = update.update_id;
    state.phase = 'watching';
    schedule(1_500);
  };
  async function poll() {
    if (!state.open) return;
    const current = ++generation;
    const result = await ask('GET', '/api/v1/hub/update');
    if (!state.open || current !== generation) return;
    if (denied(result)) return;
    if (HUB_RESTARTING.has(result.status)) {
      unreachable();
      return onChange();
    }
    attempt = 0;
    state.unreachableSince = null;
    state.notBack = false;
    if (result.status === 404) {
      // An older Hub serving this checkout's newer page: it has no update to offer.
      state.hidden = true;
      return onChange();
    }
    if (result.status !== 200) {
      state.error = result;
      onChange();
      return schedule(5_000);
    }
    state.error = null;
    state.status = result.body;
    const update = result.body?.update ?? null;
    if (running(update)) state.watched = update.update_id;
    if (update?.stage === 'succeeded' && update.update_id === state.watched) return reloadWhenServed(update.target_commit);
    if (state.phase === 'watching' && !running(update)) state.phase = 'idle';
    onChange();
    if (running(update)) schedule(1_500);
  }
  // Reloading while the old Hub, or no Hub, answers would show the wrong page or none.
  async function reloadWhenServed(target) {
    const current = lifecycle;
    state.phase = 'reloading';
    onChange();
    const health = await ask('GET', '/api/v1/health');
    if (!state.open || current !== lifecycle) return;
    if (health.status === 200 && health.body?.build?.commit === target) {
      if (!reloaded) {
        reloaded = true;
        reload();
      }
      return;
    }
    if (HUB_RESTARTING.has(health.status)) unreachable();
    else schedule(1_500);
  }
  return {
    state,
    open() {
      if (state.open) return;
      state.open = true;
      void poll();
    },
    close() {
      stop();
      Object.assign(state, initial());
      attempt = 0;
      reloaded = false;
    },
    refresh: () => poll(),
    async check() {
      if (!state.open || ['checking', 'starting', 'reloading'].includes(state.phase) || running(state.status?.update)) return;
      const current = lifecycle;
      generation++;
      state.phase = 'checking';
      state.error = null;
      state.current = false;
      state.check = null;
      onChange();
      const result = await ask('POST', '/api/v1/hub/update/check', {});
      if (!state.open || current !== lifecycle || denied(result)) return;
      if (result.status === 200 && result.body?.check) {
        state.check = result.body.check;
        state.current = result.body.check.current === true;
        state.phase = state.current ? 'idle' : 'confirm';
        if (!state.current) {
          // There is a list to read, so a minute rather than the usual quarter.
          if (withdraw !== null) clearTimer(withdraw);
          withdraw = set(() => {
            withdraw = null;
            if (state.phase !== 'confirm') return;
            state.phase = 'idle';
            state.check = null;
            onChange();
          }, 60_000);
        }
      } else if (result.status === 409 && result.body?.update) {
        watch(result.body.update);
      } else {
        state.phase = 'idle';
        state.error = result;
      }
      onChange();
    },
    keep() {
      if (state.phase !== 'confirm') return;
      if (withdraw !== null) clearTimer(withdraw);
      withdraw = null;
      state.phase = 'idle';
      state.check = null;
      onChange();
    },
    async confirm() {
      if (!state.open || state.phase !== 'confirm' || !state.check) return;
      const current = lifecycle;
      generation++;
      if (withdraw !== null) clearTimer(withdraw);
      withdraw = null;
      const commit = state.check.target.commit;
      state.phase = 'starting';
      state.error = null;
      onChange();
      const result = await ask('POST', '/api/v1/hub/update', { commit });
      if (!state.open || current !== lifecycle || denied(result)) return;
      if ((result.status === 202 || result.status === 409) && result.body?.update) {
        watch(result.body.update);
        if (result.status === 409) state.error = result;
      } else if (result.status === 200 && result.body?.already_current) {
        state.phase = 'idle';
        state.current = true;
      } else if (HUB_RESTARTING.has(result.status)) {
        // The answer was lost, not necessarily the update: ask what is running.
        state.phase = 'watching';
        schedule(1_500);
      } else {
        state.phase = 'idle';
        state.error = result;
      }
      state.check = null;
      onChange();
    },
  };
}

/** One account's scan flow. Old responses cannot restore a closed page or another channel's QR. */
export function createChannelScanReader(
  request,
  onChange = () => {},
  timers = { setTimeout: setTimeout.bind(globalThis), clearTimeout: clearTimeout.bind(globalThis) },
) {
  const state = { kind: null, scan: null, channel: null, busy: false, error: null };
  let generation = 0;
  let timer = null;
  const clearTimer = () => { timers.clearTimeout(timer); timer = null; };
  const read = async (method) => {
    if (!state.kind) return;
    clearTimer();
    const current = ++generation;
    const kind = state.kind;
    state.busy = true;
    state.error = null;
    onChange();
    let result;
    try { result = await request(method, kind); }
    catch { result = { status: 0, body: null }; }
    if (current !== generation) return;
    state.busy = false;
    if (result.status === 200) {
      state.scan = result.body.scan;
      state.channel = result.body.channel;
    } else state.error = result;
    onChange();
    if (current === generation && !state.error && ['starting', 'waiting', 'saving'].includes(state.scan?.status)) {
      timer = timers.setTimeout(() => void read('GET'), 2000);
    }
  };
  const close = () => {
    generation++;
    clearTimer();
    Object.assign(state, { kind: null, scan: null, channel: null, busy: false, error: null });
  };
  return {
    state,
    open(kind) {
      if (state.kind === kind) return;
      close();
      state.kind = kind;
      return read('GET');
    },
    refresh: () => read('GET'),
    start: () => read('POST'),
    cancel: () => read('DELETE'),
    close,
  };
}

/** Draw only validated modules; the authorization URL never goes to an image service. */
export function drawQr(canvas, rows) {
  if (!Array.isArray(rows) || rows.length < 21 || rows.length > 177 ||
    rows.some((row) => typeof row !== 'string' || row.length !== rows.length || /[^01]/.test(row))) return false;
  const context = canvas.getContext('2d');
  if (!context) return false;
  const scale = 4;
  const quiet = 4;
  canvas.width = canvas.height = (rows.length + quiet * 2) * scale;
  context.fillStyle = '#fff';
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.fillStyle = '#000';
  for (let row = 0; row < rows.length; row++) {
    for (let col = 0; col < rows.length; col++) {
      if (rows[row][col] === '1') context.fillRect((col + quiet) * scale, (row + quiet) * scale, scale, scale);
    }
  }
  return true;
}

/** Details are read at the Node's sample time; an offline machine never gains fictitious uptime. */
export function serverMetrics(info) {
  const report = info?.report;
  if (!report) return [];
  const { host, resources, daemon } = report;
  const unknown = t('web.server.unknown');
  const percent = (value) => new Intl.NumberFormat(i18n.language, { style: 'percent', maximumFractionDigits: 1 }).format(value);
  const row = (key, text, extra = {}) => ({ key, text: text === null || text === undefined || text === '' ? unknown : String(text), ...extra });
  const storage = (key, value, freeKey = 'available') => {
    if (!value || value.total <= 0) return row(key, key === 'web.server.swap' && value?.total === 0 ? t('web.server.noSwap') : unknown);
    const available = value[freeKey] ?? 0;
    const used = Math.max(0, value.total - available);
    return row(key, t('web.server.used', { used: formatBytes(used), total: formatBytes(value.total) }), {
      used: Math.min(1, used / value.total),
      note: t('web.server.available', { available: formatBytes(available), total: formatBytes(value.total) }),
    });
  };
  const usage = resources.cpu?.usage;
  const hasUsage = typeof usage === 'number' && Number.isFinite(usage) && usage >= 0 && usage <= 1;
  return [
    {
      key: 'web.server.system', rows: [
        row('web.server.hostname', host.hostname),
        row('web.server.os', host.os_name ?? host.platform),
        row('web.server.kernel', host.release),
        row('web.server.arch', host.arch),
        row('web.server.uptime', formatUptime(host.uptime_s)),
      ],
    },
    {
      key: 'web.server.cpu', rows: [
        row('web.server.cpuModel', resources.cpu?.model),
        row('web.server.cores', resources.cpus || null),
        row('web.server.speed', resources.cpu?.speed_mhz ? `${resources.cpu.speed_mhz} MHz` : null),
        row('web.server.usage', hasUsage ? percent(usage) : null, {
          used: hasUsage ? usage : null,
          note: hasUsage ? null : t('web.server.cpuWait'),
        }),
        row('web.server.load', resources.load?.map((number) => number.toFixed(2)).join(' / ')),
      ],
    },
    {
      key: 'web.server.storage', rows: [
        storage('web.server.memory', resources.memory), storage('web.server.swap', resources.swap, 'free'),
        storage('web.server.disk', resources.disk, 'free'), row('web.server.diskPath', resources.disk?.path),
      ],
    },
    {
      key: 'web.server.daemon', rows: [
        row('web.server.version', daemon.version),
        row('web.server.runtime', daemon.runtime),
        row('web.server.pid', daemon.pid),
        row('web.server.started', daemon.started_at > 0 ? new Intl.DateTimeFormat(i18n.language, { dateStyle: 'medium', timeStyle: 'medium' }).format(daemon.started_at) : null),
        row('web.server.serviceUptime', daemon.started_at > 0 ? formatUptime(Math.max(0, report.sampled_at - daemon.started_at) / 1000) : null),
        row('web.server.rss', daemon.memory ? formatBytes(daemon.memory.rss) : null),
        row('web.server.heap', daemon.memory ? t('web.server.used', { used: formatBytes(daemon.memory.heap_used), total: formatBytes(daemon.memory.heap_total) }) : null),
      ],
    },
  ];
}

/**
 * One agent in a Leader's row: its version, or what is under way or wrong, and `how` it stands. A Leader
 * from before agents were kept from HQ (ADR-0050) says only its version or why it has none.
 */
export function agentSummary(agent, mode = 'remind') {
  const version = /\d+(?:\.\d+)+/.exec(agent.version ?? '')?.[0] ?? agent.version ?? '';
  if (!('source' in agent)) {
    return {
      how: agent.available ? 'version' : 'unavailable',
      text: agent.available ? `${agent.kind} ${version}`.trim()
        : t('common.node.agentMissing', { kind: agent.kind, reason: agent.error ? known(`common.agentError.${agent.error}`, {}, agent.error) : '?' }),
      title: agent.version,
    };
  }
  const name = agentLabel(agent.kind);
  if (agent.job) return { how: 'working', text: t('web.agents.summary.working', { agent: name, stage: t(`web.agents.stage.${agent.job}`) }), title: agent.version };
  if (!agent.source || !agent.available) return { how: 'missing', text: t('web.agents.summary.missing', { agent: name }), title: agent.version };
  const latest = /^\d+\.\d+\.\d+$/.test(agent.latest ?? '') ? agent.latest : null;
  const newer = latest && /^\d+\.\d+\.\d+$/.test(version) && latest.split('.').map(Number).some((part, i, all) => {
    const mine = version.split('.').map(Number);
    return all.slice(0, i).every((before, j) => before === mine[j]) && part > mine[i];
  });
  const how = agent.below_minimum ? 'outdated' : newer && mode !== 'off' ? 'update' : agent.enabled === false ? 'off' : 'version';
  return { how, text: t(`web.agents.summary.${how}`, { agent: name, version }), title: agent.version };
}

/**
 * What a Node last said about itself, as the cells of its row: null for a Node that
 * never has, including one too old to say. `reported` is how old it is, shown when the
 * Node is offline and it may no longer be true.
 */
export function reportSummary(node, now, mode = 'remind') {
  const report = node.report;
  if (!report) return null;
  const { host, resources } = report;
  // A line each: its name, how full it is for a bar where that means something (0 empty, 1 full), and what is left.
  const store = (name, free, total) => ({
    name: t(name), text: t('web.manage.free', { free: formatBytes(free), total: formatBytes(total) }), used: total > 0 ? 1 - free / total : null,
  });
  const room = [
    resources.load ? { name: t('web.manage.load'), text: t('web.manage.cores', { load: resources.load[0].toFixed(2), cpus: resources.cpus }), used: null } : null,
    resources.memory ? store('web.manage.memory', resources.memory.available, resources.memory.total) : null,
    resources.disk ? store('web.manage.disk', resources.disk.free, resources.disk.total) : null,
  ].filter(Boolean);
  return {
    host: `${host.hostname} · ${host.platform} ${host.arch}`,
    uptime: t('common.node.uptime', { uptime: formatUptime(host.uptime_s) }),
    room,
    // The version number alone fits a cell; the agent's whole answer is its title.
    agents: report.agents.map((agent) => agentSummary(agent, mode)),
    reported: node.report_at ? t('web.manage.reported', { ago: formatAgo(now - node.report_at) }) : null,
  };
}

/** A Repository by its name on GitHub, where nearly every one is; one kept anywhere else says where. */
export const repositoryLabel = (repository) => String(repository ?? '').replace(/^github\.com\//, '');

/**
 * Project management's rows: one per Repository or lone Project, then one per Leader for
 * its interns in neither, in the sidebar's Leader order and then by name. A Repository on
 * several Leaders is one row, placed with the first of them; one nobody configured as a
 * Project sits with the first Leader its interns are on.
 */
export function projectTableRows(overview, leaders) {
  const order = new Map(leaders.map((name, index) => [name, index]));
  const byLeader = (a, b) => (order.get(a) ?? leaders.length) - (order.get(b) ?? leaders.length) || (a < b ? -1 : a > b ? 1 : 0);
  const rows = (overview?.groups ?? []).map((group) => {
    const members = [...group.projects].sort((a, b) => byLeader(a.node, b.node));
    const nodes = members.length > 0 ? [...new Set(members.map((member) => member.node))] : [...(group.nodes ?? [])].sort(byLeader);
    const lone = members[0];
    // The Hub's grouping keys: a Repository, or one Leader's Project id.
    const key = group.repository ? `repo:${group.repository}` : `project:${lone?.node}/${lone?.name}`;
    return { kind: 'group', key, group, members, nodes, name: group.name };
  });
  for (const entry of overview?.unfiled ?? []) {
    rows.push({ kind: 'elsewhere', key: `elsewhere:${entry.node}`, entry, members: [], nodes: [entry.node], name: '' });
  }
  return rows.sort((a, b) => byLeader(a.nodes[0] ?? '', b.nodes[0] ?? '')
    || Number(a.kind === 'elsewhere') - Number(b.kind === 'elsewhere')
    || a.name.localeCompare(b.name)
    || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
}

/** One Leader's Project in its row: its name, branch, folder and how old its list is. */
export function projectRow(member, now) {
  return {
    node: member.node,
    online: member.online,
    name: projectDisplayName(member.name, member.cwd),
    // No branch in a checkout is a detached HEAD; elsewhere there is simply none to name.
    branch: member.branch ?? (member.repository && member.branch === null ? t('web.projects.detached') : ''),
    cwd: member.cwd,
    note: member.stale && member.reported_at ? t('web.projects.lastSaid', { ago: formatAgo(now - member.reported_at) }) : null,
  };
}

/* ── a management page's rows on a phone (ADR-0057) ─────────────────────── */

/** Names in the reader's language's own way of listing them: "A, B", "A、B". */
const listing = () => new Intl.ListFormat(i18n.language, { type: 'conjunction', style: 'narrow' });
const listed = (names) => listing().format(names);
/** A name and its number, which stay on one line. */
const counted = (key, count) => ({ text: t('web.status.count', { label: t(key), count }), whole: true });

/** The Interns on duty, and any in trouble: a phone's row has no room for who has left. */
const onDuty = (counts) => countChips(counts).filter(({ key, tone }) => tone === 'error' || (key !== 'exited' && CHIP_STATES.includes(key)))
  .map((chip) => ({ ...chip, whole: true }));

/** Whether a Leader runs what HQ does: its update while one is under way or has failed, else how it stands to HQ's build. */
function leaderVersion(node, hubBuild) {
  const label = nodeUpdateLabel(node, hubBuild);
  if (label === 'web.updates.current') return { text: t('web.updates.upToDate') };
  if (label !== 'web.updates.update') return { text: t(label) };
  if (node.update?.stage === 'failed') return { text: t('web.updates.stages.failed'), tone: 'error' };
  return hubBuild?.commit && !hubBuild.dirty ? { text: t('web.updates.available') } : null;
}

/** What a Leader's agents need, those that need the same named together; nothing of one that is as it should be. */
function agentNews(agents, mode) {
  const all = agents.map((agent) => ({ ...agentSummary(agent, mode), name: agentLabel(agent.kind) }));
  return [
    ...all.filter(({ how }) => how === 'working' || how === 'unavailable').map(({ text }) => ({ text })),
    ...['outdated', 'update', 'missing'].flatMap((how) => {
      const names = all.filter((agent) => agent.how === how).map(({ name }) => name);
      return names.length > 0 ? [{ text: t(`web.agents.news.${how}`, { agents: listed(names) }) }] : [];
    }),
  ];
}

/** How full a Leader's machine is, by its last report. */
function room({ resources: { cpu, memory, disk } }) {
  const share = (key, used) => (Number.isFinite(used)
    ? [counted(key, new Intl.NumberFormat(i18n.language, { style: 'percent', maximumFractionDigits: 0 }).format(Math.min(1, Math.max(0, used))))] : []);
  const filled = (value, left) => (value?.total > 0 ? 1 - value[left] / value.total : null);
  return [
    ...share('web.server.cpu', cpu?.usage),
    ...share('web.manage.memory', filled(memory, 'available')),
    ...share('web.manage.disk', filled(disk, 'free')),
  ];
}

const presence = (online) => ({ text: t(online ? 'web.nodes.online' : 'web.nodes.offline'), tone: online ? 'online' : 'offline' });

/**
 * What a Leader's row says, a line each: who is on duty there, how full the machine is, whether it and
 * its agents are up to date, and then what is wrong. A line is its parts: each is words, at times with a
 * tone or not to be broken (`whole`), a moment to tell the age of (`at`), or parts of its own that read as one.
 */
export function leaderLines(node, { now, hubBuild = null, mode = 'remind', failure = null }) {
  const { report } = node;
  const duty = onDuty(node.sessions);
  const trouble = [
    node.update?.stage === 'failed' && node.update.error_key && nodeUpdateLabel(node, hubBuild) === 'web.updates.update' ? { text: t(node.update.error_key), tone: 'error' } : null,
    failure ? { text: failure, tone: 'error' } : null,
    node.online && !node.update_supported ? { text: t('web.updates.unsupported') } : null,
    !hubBuild?.commit || hubBuild.dirty ? { text: t('web.updates.noBuild') } : null,
  ].filter(Boolean);
  return [
    [
      presence(node.online),
      ...(node.online ? [] : [{ text: t('web.nodes.lastSeen', { ago: node.last_seen_at ? formatAgo(now - node.last_seen_at) : t('web.manage.never') }) }]),
      ...(duty.length > 0 ? duty : [{ text: t('web.sessions.nobody') }]),
    ],
    report ? room(report) : [{ text: t('web.manage.noReport') }],
    [leaderVersion(node, hubBuild), ...agentNews(report?.agents ?? [], mode)].filter(Boolean),
    ...trouble.map((part) => [part]),
  ];
}

/** What System status says of a Leader on a phone, a line each: how full it is, and then which machine that is. */
export function machineLines({ online, report, report_at: at }, now) {
  return [
    [presence(online), ...(report ? room(report) : [])],
    report ? [
      { text: t('web.status.hostSummary', { hostname: report.host.hostname, os: report.host.os_name ?? report.host.platform }) },
      // Of one that is there, it is seconds old.
      ...(online || !at ? [] : [{ text: t('web.server.sampled', { ago: formatAgo(now - at) }) }]),
    ] : [{ text: t('web.server.noReport') }],
  ];
}

/**
 * What a Project's row says, a line each: its Leaders, its Interns and when they last did anything, then
 * its Repository and branch, or its folder where it has none, and how old what a Leader said of it is.
 * `up` says whether a Leader is online.
 */
export function projectLines({ group = null, entry = null, members, nodes }, { now, up }) {
  const { sessions } = group ?? entry;
  const count = CHIP_STATES.reduce((sum, state) => sum + (state === 'exited' ? 0 : sessions?.states?.[state] ?? 0), 0);
  const interns = counted('web.sessions.title', count);
  const busy = onDuty(sessions).filter(({ key }) => key !== 'settled');
  // The words of each state keep their tone inside the brackets.
  const [open, close] = t('web.sessions.ofThem', { interns: interns.text, detail: '\u0000' }).split('\u0000');
  const states = listing().formatToParts(busy.map(({ text }) => text)).map(({ type, value }) => (type === 'element' ? busy.find(({ text }) => text === value) : { text: value }));
  const own = members.map((member) => projectRow(member, now));
  const branches = [...new Set(own.map(({ branch }) => branch).filter(Boolean))];
  return [
    [
      { text: listed(nodes.map((node) => (up(node) ? node : t('web.newTask.offlineNode', { node })))) },
      busy.length > 0 ? { parts: [{ text: open, whole: true }, ...states, { text: close }] } : count > 0 ? interns : { text: t('web.sessions.nobody') },
      ...(Number.isFinite(group?.last_activity_at) ? [{ at: group.last_activity_at }] : []),
    ],
    [group?.repository ? repositoryLabel(group.repository) : members[0]?.cwd, branches.length > 0 ? listed(branches) : null]
      .filter(Boolean).map((text) => ({ text })),
    ...own.filter(({ note }) => note).map(({ node, note }) => [{ text: members.length > 1 ? `${node} · ${note}` : note }]),
    ...(group && members.length === 0 ? [[{ text: t('web.projects.notProject') }]] : []),
  ];
}

/* ── Help ───────────────────────────────────────────────────────────────── */

/**
 * The words the guide borrows. A sentence names a button by a placeholder rather than
 * by its words, and the placeholder is filled from the key that button's own label
 * comes from, so the guide cannot say one thing while the card says another.
 */
export const HELP_WORDS = {
  channels: 'web.channels.open',
  optional: 'web.channels.advanced',
  defaultProject: 'web.channels.defaultProject',
  waiting: 'web.waiting.title',
  allowOnce: 'bot.button.allowOnce',
  deny: 'bot.button.deny',
  allowSession: 'bot.button.allowSession',
  expand: 'bot.button.expand',
  thatsAll: 'bot.button.thatsAll',
  skip: 'bot.button.skip',
  decline: 'bot.button.decline',
  implement: 'web.task.implement',
  keepPlanning: 'web.task.keepPlanning',
  ranOut: 'bot.ranOutOfTime',
  done: 'bot.done',
  failed: 'bot.failed',
  stopped: 'bot.stopped',
  terminal: 'bot.terminal',
  notifications: 'web.notifications.open',
  settings: 'web.settings.title',
  progress: 'web.notifications.categories.progress',
  output: 'web.notifications.categories.output',
  agentTurns: 'web.notifications.categories.agent_turn',
  warnings: 'web.notifications.categories.warning',
  autoUpdate: 'web.settings.autoUpdate',
  autoUpdateFailed: 'web.notifications.categories.auto_update',
  show: 'web.sessions.show',
  find: 'web.find.open',
};

/** The lines the chat prints as its own help, in its order, so the page and the chat agree. */
export const HELP_COMMANDS = [
  'bot.help.new', 'bot.help.flags', 'bot.help.projects', 'files.usage', 'bot.help.status', 'bot.help.pending',
  'bot.help.decide', 'bot.help.answer', 'bot.help.cancel', 'bot.help.stop', 'settings.usage', 'bot.help.kill',
];

/**
 * The guide to using Boss Agent from chat, topic by topic: a heading and its sentences. `roles`
 * comes first and says who is who. After
 * the sentences `setup` leads to the channels, `commands` lists the chat's own command
 * lines, and `apps` shows what each upstream says of itself; `after` is what follows that.
 */
export const HELP_TOPICS = [
  {
    id: 'roles', heading: 'web.help.roles.title',
    lines: ['web.help.roles.boss', 'web.help.roles.secretary', 'web.help.roles.hq', 'web.help.roles.leader', 'web.help.roles.desk', 'web.help.roles.follow', 'web.help.roles.intern'],
  },
  { id: 'setup', heading: 'web.help.setup.title', lines: ['web.help.setup.connect', 'web.help.setup.bot'] },
  {
    id: 'assistant', heading: 'web.help.assistant.title',
    lines: ['web.help.assistant.ask', 'web.help.assistant.cards', 'web.help.assistant.start', 'web.help.assistant.waiting', 'web.help.assistant.continue', 'web.help.assistant.manage', 'web.help.assistant.confirm', 'web.help.assistant.modes', 'web.help.assistant.commands', 'web.help.assistant.files', 'web.help.assistant.knowledge', 'web.help.assistant.model', 'web.help.assistant.debug', 'web.help.assistant.admin'],
  },
  {
    id: 'start', heading: 'web.help.start.title',
    lines: [
      'web.help.start.type', 'web.help.start.pick', 'web.help.start.default', 'web.help.start.new',
      'web.help.start.flags', 'web.help.start.refused', 'web.help.start.quiet', 'web.help.start.textOnly', 'web.help.start.assistant',
    ],
  },
  {
    id: 'answer', heading: 'web.help.answer.title',
    lines: [
      'web.help.answer.approval', 'web.help.answer.typed', 'web.help.answer.question', 'web.help.answer.ownWords',
      'web.help.answer.form', 'web.help.answer.plan', 'web.help.answer.deadline', 'web.help.answer.reminders',
      'web.help.answer.firstWins', 'web.help.answer.restart',
    ],
  },
  {
    id: 'follow', heading: 'web.help.follow.title',
    lines: ['web.help.follow.output', 'web.help.follow.status', 'web.help.follow.stop', 'web.help.follow.terminal'],
  },
  {
    id: 'notifications', heading: 'web.help.notifications.title',
    lines: [
      'web.help.notifications.choose', 'web.help.notifications.always', 'web.help.notifications.progress', 'web.help.notifications.output',
      'web.help.notifications.agent', 'web.help.notifications.notices', 'web.help.notifications.labels',
    ],
  },
  {
    id: 'search', heading: 'web.help.search.title',
    lines: ['web.help.search.where', 'web.help.search.scope', 'web.help.search.words', 'web.help.search.find'],
  },
  {
    id: 'continue', heading: 'web.help.continue.title',
    lines: ['web.help.continue.page', 'web.help.continue.keys', 'web.help.continue.command', 'web.help.continue.terminal', 'web.help.continue.id', 'web.help.continue.settings'],
  },
  {
    id: 'side', heading: 'web.help.side.title',
    lines: ['web.help.side.start', 'web.help.side.context', 'web.help.side.boundary', 'web.help.side.back', 'web.help.side.lifecycle', 'web.help.side.cost'],
  },
  { id: 'commands', heading: 'web.help.commands.title', lines: ['web.help.commands.intro'], after: ['web.help.commands.files'] },
  { id: 'apps', heading: 'web.help.apps.title', lines: ['web.help.apps.intro'] },
  {
    id: 'trouble', heading: 'web.help.trouble.title',
    lines: [
      'web.help.trouble.silent', 'web.help.trouble.stale', 'web.help.trouble.gone', 'web.help.trouble.offline',
      'web.help.trouble.project', 'web.help.trouble.language',
    ],
  },
];

/** The borrowed words in the page's language, as the parameters of any sentence in the guide. */
export function helpWords() {
  return Object.fromEntries(Object.entries(HELP_WORDS).map(([name, key]) => [name, t(key)]));
}

/* ── Shells (ADR-0024) ─────────────────────────────────────────────────── */

export const SHELL_HASH = /^#shell=([^/]+)\/([a-f0-9]{32})$/;
export const shellHash = (node, shellId) => `#shell=${encodeURIComponent(node)}/${shellId}`;

export function shellUrl(location) {
  return `${location.protocol === 'https:' ? 'wss:' : 'ws:'}//${location.host}/api/v1/shell`;
}

const STATUS_KEYS = {
  disabled: 'web.shell.status.disabled',
  unsupported: 'web.shell.status.unsupported',
  tmux_missing: 'web.shell.status.tmuxMissing',
  host_stopped: 'web.shell.status.hostStopped',
};

/** Why a Node cannot open Shells now, as a catalog key, or null when it can. */
export function statusKey(status) {
  return STATUS_KEYS[status] ?? null;
}

/** What a closed connection means for its view, by its code and reason. */
export function closeOutcome(code, reason) {
  switch (code) {
    case 4401: return signInEnded(code, reason) ? { state: 'signedOut' } : { state: 'reconnecting', reconnect: true };
    case 4410: return {
      state: 'ended',
      note: reason === 'closed' ? 'web.shell.closed' : reason === 'missing' ? 'web.shell.missing'
        : reason === 'host_stopped' ? 'web.shell.hostEnded' : 'web.shell.ended',
    };
    case 4404: return { state: 'ended', note: 'web.shell.missing' };
    case 4409: return { state: 'unavailable', note: reason === 'update' ? 'web.shell.unsupported' : statusKey(reason) ?? 'web.shell.failed', retry: true };
    case 4429: return { state: 'unavailable', note: 'web.shell.busy', retry: true };
    case 4400: return { state: 'unavailable', note: 'web.shell.failed', retry: true };
    case 4503: return { state: 'offline', reconnect: true };
    // 1000 let go by the Node, 1001 a Hub restarting, 1006 a dropped link, 1011, 4504.
    default: return { state: 'reconnecting', reconnect: true };
  }
}

/** A Shell's name: the folder it is in and what runs there, else its short id. */
export function shellLabel(shell, t) {
  const cwd = shell?.cwd ?? null;
  const place = cwd === null ? null : cwd === '/' ? '/' : cwd.replace(/\/+$/, '').split('/').pop() || null;
  const parts = [place, shell?.command ?? null].filter(Boolean);
  return parts.length ? parts.join(' · ') : t('web.shell.untitled', { id: String(shell?.shell_id ?? '').slice(0, 4) });
}
