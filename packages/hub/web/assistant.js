/**
 * The Assistant's window (ADR-0032): one conversation with the User's Assistant, shared
 * with their IM chat, and the cards it proposes. Everything is read from
 * `/api/v1/assistant`; the stream's `assistant.changed` says when to read it again, and
 * `assistant.delta` and `assistant.activity` carry the turn running now.
 *
 * A card's fields are kept here as the Operator edits them, so a redraw never loses
 * what is being written; Start sends exactly what the card shows.
 */

import { fitToText, putBack } from './boxes.js';
import { afterLists } from './choices.js';
import { createThread } from './threads.js';
import { agentOffered, agentUnusable } from './agents.js';

/** The longest message HQ takes (`MAX_ASSISTANT_MESSAGE`): a longer one is refused here, its words kept. */
const MAX_MESSAGE = 16_000;

const PAGE_TOOLS = new Set(['propose_steps', 'propose_follow_up', 'propose_interrupt', 'propose_end', 'propose_actions', 'propose_answer', 'propose_command']);

/** What a drafted answer answers, as its first line says (ADR-0037). */
const ANSWER_HEAD = {
  approval: 'web.assistant.answerApproval', question: 'web.assistant.answerQuestion', form: 'web.assistant.answerForm', plan: 'web.assistant.answerPlan',
};

/** The Secretary's choice word, as the button it stands for reads elsewhere on the page. */
const ANSWER_CHOICE = {
  allow: 'web.card.allowOnce', allow_for_task: 'web.card.allowSession', deny: 'web.card.deny', withdraw: 'web.card.cancel', answer: 'web.card.submit',
  decline: 'web.card.decline', implement: 'web.task.implement', keep_planning: 'web.task.keepPlanning', revise: 'web.assistant.answerRevise',
};

/** The step fields a card sends back, in order: the files and the model, effort and skill the Secretary gave a step go with it. */
export function cardSteps(edit) {
  return edit.steps.map((step) => ({
    node: step.node, project: step.project, agent: step.agent, approach: step.approach,
    mode: step.mode ? step.mode : null, prompt: step.prompt, ...(step.files?.length ? { files: step.files } : {}),
    ...(step.model ? { model: step.model } : {}), ...(step.reasoning_effort ? { reasoning_effort: step.reasoning_effort } : {}),
    ...(step.skill ? { skill: step.skill } : {}),
  }));
}

/** Whether a step offers a permission Mode: plan-first Claude works in Claude's own plan mode. */
export function offersPermissions(step) {
  return step.agent === 'codex' || (step.agent === 'claude' && step.approach === 'direct');
}

/**
 * A change's values as its label names them: a channel and a notification category by
 * their names in the page's language.
 */
export function actionParams(params, t) {
  const out = { ...params };
  if (params.kind) out.channel = t(`web.channels.${params.kind}.name`);
  if (params.category) out.category = t(`web.notifications.categories.${params.category}`);
  return out;
}

/** Secret fields typed on a card, by the index of the change they belong to; blank ones are left out. */
export function typedSecrets(secrets) {
  const out = {};
  for (const [index, fields] of Object.entries(secrets ?? {})) {
    const kept = Object.fromEntries(Object.entries(fields).filter(([, value]) => typeof value === 'string' && value.trim()));
    if (Object.keys(kept).length) out[index] = kept;
  }
  return out;
}

/** Entries and cards in the order they happened; a card stands where it was proposed. */
export function timeline(entries, cards) {
  const items = [
    ...entries.map((entry) => ({ kind: 'entry', at: entry.at, order: entry.seq, entry })),
    ...cards.map((card) => ({ kind: 'card', at: card.created_at, order: Number.MAX_SAFE_INTEGER, card })),
  ];
  return items.sort((a, b) => a.at - b.at || a.order - b.order);
}

/**
 * `elements` are the view's own: `timeline`, `more` (Earlier), `form`, `input`, `send`,
 * `stop`, `status`, `result` and `unavailable`, and `thread`, which scrolls the timeline,
 * with `jump`, its round button back to the newest (ADR-0041). `nodes()` is the User's Nodes as the page
 * knows them; `markdown(text)` renders the Assistant's words; `openTodos()` opens the
 * Todos view; `modeLabel` and `agentLabel` name a Mode and an agent; `copyButton(text)`
 * is a button that copies a turn's id, which finds the turn's log on HQ. `drafts` keeps the
 * box's unsent words in this tab: `load()` and `save(text)`. `openSettings()` opens the
 * Settings that hold the account's own key (ADR-0049), for the window without one and for
 * a turn that failed on it. `icon(name)` draws one of the page's icons.
 */
/** The failures a key or its balance causes, which Settings can put right. */
const KEY_FAILURES = new Set(['web.assistant.failedKey', 'web.assistant.failedNoKey', 'web.assistant.failedBalance']);

export function createAssistant({ elements, api, t, errorText, markdown, nodes, openTodos, modeLabel, agentLabel, when, copyButton, showSecret, openChannel, tray = null, drafts = null, openSettings = null, icon = null }) {
  const { timeline: list, more, form, input, send, stop, status, result, unavailable } = elements;
  const doc = list.ownerDocument;
  /** A change's or a step's failure in the page's language: its key's words, else its code's, else its own. */
  const failureText = (failure) => errorText(0, { error: { code: failure.code, message: failure.text, key: failure.key, params: failure.params } });
  /** Read as every conversation on the page is: from its newest end (threads.js, ADR-0041). */
  const thread = createThread({ scroller: elements.thread, list, jump: elements.jump });
  const state = {
    view: null,
    /** Every entry this window has read, by seq: the newest page merges into it, Earlier adds to it. */
    entries: new Map(),
    moreOlder: false,
    loaded: false,
    /** Each card's drawn node and what it was drawn from, so a redraw keeps fields being written. */
    drawn: new Map(),
    /** Each entry's drawn node, by seq, so a redraw moves no card that is being written in. */
    lines: new Map(),
    composing: false,
    pending: false,
    request: 0,
    sending: false,
    /** The message on its way, shown at the foot until the conversation read back holds it. */
    outgoing: null,
    draft: '',
    tool: null,
    /** What the Operator has written on each open card, by card id. */
    edits: new Map(),
    busy: new Set(),
    failures: new Map(),
    /** Each Node's Projects, agents and Modes, as `/nodes/:node/projects` gives them. */
    info: new Map(),
    /** Secret channel fields typed on a card, by card id and change: in memory, until Confirm sends them once. */
    secrets: new Map(),
    /** The channels' definitions, for the secret fields a card asks for. */
    channels: null,
    timer: null,
  };

  function el(tag, props = {}, ...children) {
    const node = doc.createElement(tag);
    for (const [key, value] of Object.entries(props)) {
      if (value === undefined || value === null || value === false) continue;
      if (key === 'class') node.className = value;
      else if (key === 'on') for (const [event, handler] of Object.entries(value)) node.addEventListener(event, handler);
      else if (key in node) node[key] = value;
      else node.setAttribute(key, String(value));
    }
    for (const child of children.flat()) {
      if (child === null || child === undefined || child === false) continue;
      node.append(typeof child === 'string' ? doc.createTextNode(child) : child);
    }
    return node;
  }

  const setResult = (node, tone, text) => {
    node.className = `result ${tone ?? ''}`;
    node.textContent = text ?? '';
  };
  const cardPath = (card, action) => `/api/v1/assistant/cards/${encodeURIComponent(card.id)}/${action}`;

  async function load() {
    const request = ++state.request;
    const res = await api('GET', '/api/v1/assistant');
    if (request !== state.request) return;
    if (res.status !== 200) {
      // HQ out of reach takes nothing from a conversation already here, and the page says that it is.
      if (res.status === 0 && state.loaded) return;
      state.unread = true;
      setResult(result, 'error', errorText(res.status, res.body));
      return;
    }
    if (state.unread) setResult(result, '', '');
    state.unread = false;
    // A gap between what was read before and the newest page would hide entries: start again from the newest.
    const known = [...state.entries.keys()];
    const first = res.body.entries[0]?.seq;
    if (known.length && first !== undefined && first > Math.max(...known) + 1) {
      state.entries.clear();
      state.moreOlder = false;
    }
    for (const entry of res.body.entries) state.entries.set(entry.seq, entry);
    state.view = res.body;
    state.loaded = true;
    if (!res.body.running) {
      state.draft = '';
      state.tool = null;
    } else {
      state.draft = res.body.running.draft ?? '';
      state.tool = res.body.running.tool ?? null;
    }
    for (const id of [...state.edits.keys()]) {
      if (!res.body.cards.some((card) => card.id === id && card.state === 'open')) state.edits.delete(id);
    }
    render();
  }

  async function earlier() {
    const oldest = Math.min(...state.entries.keys());
    if (!Number.isFinite(oldest)) return;
    const res = await api('GET', `/api/v1/assistant?before=${oldest}`);
    if (res.status !== 200) return setResult(result, 'error', errorText(res.status, res.body));
    for (const entry of res.body.entries) state.entries.set(entry.seq, entry);
    state.moreOlder = res.body.more;
    state.olderRead = true;
    render();
  }

  /** Changes come in bursts while a turn runs: read once for each burst. */
  function schedule() {
    if (state.timer) return;
    state.timer = setTimeout(() => {
      state.timer = null;
      void load();
    }, 120);
  }

  function delta(frame) {
    if (state.view?.running?.turn !== frame.turn) return schedule();
    state.draft += frame.text;
    thread.keep(renderDraft);
  }

  function activity(frame) {
    if (state.view?.running?.turn !== frame.turn) return schedule();
    state.tool = frame.tool;
    thread.keep(renderDraft);
  }

  /** Send waits for every file to be on HQ, and for the message before it to go. */
  function renderSend() {
    send.disabled = state.sending || !!tray?.blocking();
  }

  /** The words left unsent in this tab, unless the box already holds some. */
  function restoreDraft() {
    if (input.value || !drafts) return;
    input.value = drafts.load();
    fitToText(input);
  }

  /**
   * As in a task's box (ADR-0040): the words leave the box at once and show as being
   * sent; a message HQ refuses goes back into the box, ahead of anything written since.
   */
  async function say(event) {
    event.preventDefault();
    const typed = input.value;
    const text = typed.trim();
    // Files ride with the message once each is on HQ (ADR-0038).
    if (state.sending || tray?.blocking() || (!text && !tray?.items.length)) return;
    if (text.length > MAX_MESSAGE) return setResult(result, 'error', t('web.assistant.tooLong', { max: MAX_MESSAGE }));
    const taken = tray ? tray.take() : [];
    const outgoing = { text, files: taken.map((item) => item.info) };
    state.sending = true;
    state.outgoing = outgoing;
    // What was just sent is shown, wherever the conversation was scrolled to.
    thread.follow();
    input.value = '';
    fitToText(input);
    drafts?.save('');
    setResult(result, '', '');
    renderSend();
    render();
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    const files = taken.map((item) => item.info.id);
    const res = await api('POST', '/api/v1/assistant/messages', { text, time_zone: zone, ...(files.length ? { files } : {}) });
    state.sending = false;
    if (res.status !== 202) {
      state.outgoing = null;
      if (taken.length) tray.restore(taken);
      input.value = putBack(typed, input.value);
      fitToText(input);
      drafts?.save(input.value);
      renderSend();
      render();
      return setResult(result, 'error', errorText(res.status, res.body));
    }
    if (taken.length) tray.release(taken);
    renderSend();
    await load();
    if (state.outgoing === outgoing) state.outgoing = null;
    render();
  }

  function outgoingItem(outgoing) {
    return el('li', { class: 'assistant-message mine pending' },
      el('div', { class: 'assistant-bubble' }, outgoing.text),
      outgoing.files.length ? el('ul', { class: 'composer-attachments', 'aria-label': t('attachments.list') }, outgoing.files.map((file) => el('li', { class: 'attachment ready' }, el('span', { class: 'attachment-name' }, file.name)))) : null,
      el('span', { class: 'assistant-tag' }, t('web.task.sending')));
  }

  /** A Todo's Plan: the Todo goes to the Assistant as a message about it. */
  async function plan(todo) {
    const text = todo.notes ? `${t('web.todos.planMessage', { title: todo.title })}\n${todo.notes}` : t('web.todos.planMessage', { title: todo.title });
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    const res = await api('POST', '/api/v1/assistant/messages', { text, time_zone: zone, todo_id: todo.id });
    if (res.status !== 202) return { ok: false, text: errorText(res.status, res.body) };
    void load();
    return { ok: true };
  }

  async function halt() {
    stop.disabled = true;
    await api('POST', '/api/v1/assistant/stop');
    stop.disabled = false;
    void load();
  }

  /* ── cards ──────────────────────────────────────────────────────────── */

  function editOf(card) {
    let edit = state.edits.get(card.id);
    if (!edit) {
      edit = {
        title: card.body.summary ?? '',
        notes: card.body.request ?? '',
        // A Mode the Secretary proposed is preselected; the Boss may change it, to any Mode.
        steps: (card.body.steps ?? []).map((step) => ({ ...step, mode: step.mode ?? '' })),
      };
      state.edits.set(card.id, edit);
    }
    return edit;
  }

  async function infoOf(node) {
    const known = state.info.get(node);
    if (known && (known.loading || Date.now() - known.at < 60_000)) return known;
    const entry = { loading: true, at: Date.now(), projects: [], agents: [], modes: {} };
    state.info.set(node, entry);
    const res = await api('GET', `/api/v1/nodes/${encodeURIComponent(node)}/projects`);
    Object.assign(entry, { loading: false, at: Date.now() },
      res.status === 200 ? { projects: res.body.projects ?? [], agents: res.body.agents ?? [], modes: res.body.modes ?? {} } : { failed: true });
    render();
    return entry;
  }

  async function start(card) {
    const edit = editOf(card);
    if (!edit.title.trim() || edit.steps.length === 0 || edit.steps.some((step) => !step.prompt.trim())) return;
    state.busy.add(card.id);
    state.failures.delete(card.id);
    render();
    const res = await api('POST', cardPath(card, 'start'), { title: edit.title, notes: edit.notes, steps: cardSteps(edit) });
    state.busy.delete(card.id);
    // 202: the same Start, asked again after a lost answer, is still under way.
    if (res.status !== 200 && res.status !== 202) state.failures.set(card.id, errorText(res.status, res.body));
    else state.edits.delete(card.id);
    void load();
  }

  async function act(card, action) {
    state.busy.add(card.id);
    state.failures.delete(card.id);
    render();
    const res = await api('POST', cardPath(card, action));
    state.busy.delete(card.id);
    // 202: confirmed, and still running, as a command does until it ends.
    if (res.status !== 200 && res.status !== 202 && res.status !== 204) state.failures.set(card.id, errorText(res.status, res.body));
    void load();
  }

  async function channelsOf() {
    if (state.channels) return state.channels;
    state.channels = { loading: true, list: [] };
    const res = await api('GET', '/api/v1/channels');
    state.channels = { loading: false, list: res.status === 200 ? res.body.channels ?? [] : [] };
    render();
    return state.channels;
  }

  async function confirmActions(card) {
    state.busy.add(card.id);
    state.failures.delete(card.id);
    render();
    const secrets = typedSecrets(state.secrets.get(card.id));
    const res = await api('POST', cardPath(card, 'confirm'), Object.keys(secrets).length ? { secrets } : {});
    state.busy.delete(card.id);
    // Typed secrets go once, whatever the answer.
    state.secrets.delete(card.id);
    if (res.status !== 200 && res.status !== 202) state.failures.set(card.id, errorText(res.status, res.body));
    if (res.body?.secret && showSecret) showSecret(res.body.secret);
    const scan = card.body.actions?.find((action) => action.type === 'channel.scan');
    if (scan && (res.status === 200 || res.status === 202) && openChannel) openChannel(scan.kind);
    void load();
  }

  function select(options, value, onChange, label) {
    const node = el('select', { 'aria-label': label, on: { change: (event) => onChange(event.target.value) } });
    for (const [optionValue, text, disabled, hidden] of options) node.append(el('option', { value: optionValue, selected: optionValue === value, disabled: !!disabled, hidden: !!hidden }, text));
    if (!options.some(([optionValue]) => optionValue === value)) node.append(el('option', { value, selected: true }, value));
    return node;
  }

  function stepEditor(card, edit, step, index) {
    const busy = state.busy.has(card.id);
    const info = state.info.get(step.node);
    if (!info) void infoOf(step.node);
    const nodeOptions = nodes().map((node) => [node.name, node.online ? node.name : t('web.newTask.offlineNode', { node: node.name })]);
    const projects = (info?.projects ?? []).map((project) => [project.name, project.name]);
    // As the New task form offers them (ADR-0050): one the Leader cannot run now is there, not chosen.
    const reported = nodes().find((node) => node.name === step.node)?.report?.agents ?? [];
    const found = (agent) => reported.find((entry) => entry.kind === agent && 'source' in entry);
    const why = (agent) => (found(agent) ? agentUnusable(found(agent)) : null);
    const agents = (info?.agents?.length ? info.agents : ['claude', 'codex'])
      .filter((agent) => !found(agent) || agentOffered(found(agent)))
      .map((agent) => [agent, why(agent) ? t(why(agent), { agent: agentLabel(agent) }) : agentLabel(agent), !!why(agent)]);
    const modes = info?.modes?.[step.agent] ?? [];
    const redraw = () => render();
    const field = (labelKey, control) => el('label', { class: 'assistant-field' }, el('span', {}, t(labelKey)), control);
    const fields = el('div', { class: 'assistant-step-fields' },
      field('web.assistant.stepNode', select(nodeOptions, step.node, (value) => {
        step.node = value;
        step.project = '';
        step.mode = '';
        // What one Leader's agent offers, another's may not.
        delete step.model;
        delete step.reasoning_effort;
        delete step.skill;
        void infoOf(value);
        redraw();
      }, t('web.assistant.stepNode'))),
      field('web.assistant.stepProject', select([['', '—', false, true], ...projects], step.project, (value) => { step.project = value; }, t('web.assistant.stepProject'))),
      field('web.assistant.stepAgent', select(agents, step.agent, (value) => {
        step.agent = value;
        step.mode = '';
        delete step.model;
        delete step.reasoning_effort;
        delete step.skill;
        redraw();
      }, t('web.assistant.stepAgent'))),
      field('web.assistant.stepApproach', select([['plan', t('web.assistant.approachPlan')], ['direct', t('web.assistant.approachDirect')]], step.approach, (value) => {
        step.approach = value;
        step.mode = '';
        redraw();
      }, t('web.assistant.stepApproach'))),
      offersPermissions(step)
        ? field('web.newTask.permissions', select([['', modeLabel(step.agent, null)], ...modes.map((mode) => [mode, modeLabel(step.agent, mode)])], step.mode, (value) => { step.mode = value; }, t('web.newTask.permissions')))
        : null,
      step.model ? field('web.newTask.model', el('span', { class: 'assistant-step-value' }, step.model)) : null,
      step.reasoning_effort ? field('web.newTask.reasoningEffort', el('span', { class: 'assistant-step-value' }, step.reasoning_effort)) : null,
      step.skill ? field('skills.title', el('span', { class: 'assistant-step-value' }, step.skill)) : null);
    for (const control of fields.querySelectorAll('select')) control.disabled = busy;
    return el('li', { class: 'assistant-step', 'data-step': String(index) },
      fields,
      step.files?.length ? el('ul', { class: 'composer-attachments', 'aria-label': t('attachments.list') }, step.files.map((id) => el('li', { class: 'attachment ready' }, el('span', { class: 'attachment-name' }, fileName(id))))) : null,
      el('textarea', { class: 'assistant-step-prompt', 'data-enter': 'newline', rows: 3, maxLength: 8000, value: step.prompt, readOnly: busy, 'aria-label': t('web.assistant.stepPrompt'),
        on: { input: (event) => { step.prompt = event.target.value; fitToText(event.target, Infinity); } } }),
      el('button', { type: 'button', class: 'ghost', disabled: busy || edit.steps.length === 1, on: { click: () => { edit.steps.splice(index, 1); render(); } } }, t('web.assistant.stepRemove')));
  }

  function cardHead(card, label, direct = false) {
    return el('div', { class: 'card-head' },
      el('span', { class: 'headline' }, t(direct ? 'web.assistant.directNumber' : 'web.assistant.cardNumber', { number: card.number })),
      label ? el('span', { class: 'meta' }, label) : null,
      el('span', { class: 'when', title: when(card.created_at) }, when(card.created_at)));
  }

  function stepsCard(card) {
    const root = el('article', { class: `card assistant-card ${card.state}`, 'data-card': card.id });
    if (card.state !== 'open') {
      const replacedBy = card.state === 'superseded' ? state.view.cards.find((other) => other.id === card.superseded_by) : null;
      const label = card.state === 'superseded' ? (replacedBy ? t('web.assistant.cardReplaced', { number: replacedBy.number }) : t('web.assistant.cardReplacedAny'))
        : card.state === 'dismissed' ? t('web.assistant.cardDismissedState')
          : card.state === 'starting' ? t('web.assistant.starting') : t('web.assistant.cardStartedState');
      root.append(cardHead(card, label), el('p', { class: 'assistant-card-summary' }, card.body.summary ?? ''));
      const outcome = card.outcome;
      if (card.state === 'done' && outcome?.steps) {
        const failed = outcome.steps.filter((step) => step.status === 'failed');
        root.append(el('p', { class: failed.length ? 'result warn' : 'result' }, t('web.assistant.outcome', { sent: outcome.steps.length - failed.length, failed: failed.length })));
        for (const step of failed) root.append(el('p', { class: 'aside' }, step.key ? t(step.key, step.params ?? {}) : step.text));
        root.append(el('div', { class: 'actions' }, el('button', { type: 'button', class: 'ghost', on: { click: () => openTodos() } }, t('web.assistant.openTodo'))));
      }
      return root;
    }
    const edit = editOf(card);
    const busy = state.busy.has(card.id);
    // A card that continues a Todo adds steps to it; that Todo keeps its own title and notes.
    const continues = card.todo_id !== null && card.todo_id !== undefined;
    root.append(
      cardHead(card, null),
      continues
        ? el('p', { class: 'assistant-card-summary' }, t('web.assistant.addsTo', { title: card.todo_title ?? card.body.summary ?? '' }))
        : el('label', { class: 'assistant-field wide' }, el('span', {}, t('web.todos.titleField')),
          el('input', { type: 'text', maxLength: 200, value: edit.title, readOnly: busy, on: { input: (event) => { edit.title = event.target.value; } } })),
      el('ol', { class: 'assistant-steps' }, edit.steps.map((step, index) => stepEditor(card, edit, step, index))));
    if (!continues) {
      root.append(el('label', { class: 'assistant-field wide' }, el('span', {}, t('web.todos.notes')),
        el('textarea', { 'data-enter': 'newline', rows: 2, maxLength: 4000, value: edit.notes, readOnly: busy, on: { input: (event) => { edit.notes = event.target.value; fitToText(event.target, Infinity); } } })));
    }
    root.append(el('div', { class: 'actions' },
      el('button', { type: 'button', class: 'primary', disabled: busy, on: { click: () => void start(card) } }, t(busy ? 'web.assistant.starting' : 'web.assistant.start')),
      el('button', { type: 'button', class: 'ghost', disabled: busy, on: { click: () => void act(card, 'dismiss') } }, t('web.assistant.dismiss'))));
    return root;
  }

  function taskCard(card) {
    const root = el('article', { class: `card assistant-card ${card.state}`, 'data-card': card.id });
    const task = card.body.title || card.body.session_id;
    const what = t(`web.assistant.${card.kind === 'follow_up' ? 'followUp' : card.kind}`, { task, node: card.body.node });
    const label = card.state === 'open' ? null : card.state === 'dismissed' ? t('web.assistant.cardDismissedState')
      : card.state === 'superseded' ? t('web.assistant.cardReplacedAny')
        : card.outcome?.status === 'failed' ? (card.outcome.key ? t(card.outcome.key, card.outcome.params ?? {}) : card.outcome.text) : t('web.assistant.cardConfirmedState');
    root.append(cardHead(card, label), el('p', { class: 'assistant-card-summary' }, what));
    if (card.body.text) root.append(el('blockquote', { class: 'assistant-quote' }, card.body.text));
    if (card.body.files?.length) root.append(el('ul', { class: 'composer-attachments', 'aria-label': t('attachments.list') }, card.body.files.map((id) => el('li', { class: 'attachment ready' }, el('span', { class: 'attachment-name' }, fileName(id))))));
    if (card.state === 'open') {
      const busy = state.busy.has(card.id);
      root.append(el('div', { class: 'actions' },
        el('button', { type: 'button', class: card.kind === 'end' ? 'danger' : 'primary', disabled: busy, on: { click: () => void act(card, 'confirm') } },
          t(card.kind === 'follow_up' ? 'web.assistant.confirmSend' : card.kind === 'interrupt' ? 'web.assistant.confirmInterrupt' : 'web.assistant.confirmEnd')),
        el('button', { type: 'button', class: 'ghost', disabled: busy, on: { click: () => void act(card, 'dismiss') } }, t('web.assistant.dismiss'))));
    }
    return root;
  }

  function cardStateLabel(card) {
    if (card.state === 'open') return null;
    if (card.state === 'dismissed') return t('web.assistant.cardDismissedState');
    if (card.state === 'superseded') return t('web.assistant.cardReplacedAny');
    if (card.state === 'running') return t('web.assistant.cardRunning');
    const status = card.outcome?.status;
    return t(status === 'done' ? 'web.assistant.cardDone' : status === 'partial' ? 'web.assistant.cardPartly' : 'web.assistant.cardFailedState');
  }

  const ACTION_STATUS = {
    done: 'web.assistant.actionDone', failed: 'web.assistant.actionFailed', running: 'web.assistant.actionRunning',
    skipped: 'web.assistant.actionSkipped', unknown: 'web.assistant.actionUnknown',
  };

  /** One secret field a change needs typed, with what has been typed so far. */
  function secretInput(card, index, field) {
    const typed = state.secrets.get(card.id) ?? {};
    const fields = typed[index] ?? {};
    return el('label', { class: 'assistant-field' }, el('span', {}, t(field.labelKey)),
      el('input', {
        type: 'password', autocomplete: 'off', maxLength: 4096, value: fields[field.name] ?? '', readOnly: state.busy.has(card.id),
        on: { input: (event) => {
          const now = state.secrets.get(card.id) ?? {};
          now[index] = { ...(now[index] ?? {}), [field.name]: event.target.value };
          state.secrets.set(card.id, now);
        } },
      }));
  }

  function actionsCard(card) {
    // A record of changes the Secretary made at once, because the Boss asked in these words (ADR-0039).
    const direct = card.body.direct === true;
    const root = el('article', { class: `card assistant-card ${card.state}${card.danger ? ' danger' : ''}${direct ? ' direct' : ''}`, 'data-card': card.id });
    root.append(cardHead(card, cardStateLabel(card), direct), el('p', { class: 'assistant-card-summary' }, card.body.summary ?? ''));
    if (direct && card.body.request) root.append(el('blockquote', { class: 'assistant-quote' }, card.body.request));
    const open = card.state === 'open';
    const busy = state.busy.has(card.id);
    const list = el('ol', { class: 'assistant-actions' });
    (card.actions ?? []).forEach((action, index) => {
      const result = card.outcome?.actions?.[index];
      const item = el('li', { class: `assistant-action${action.danger ? ' danger' : ''}` }, el('span', {}, t(action.label_key, actionParams(action.params, t))));
      for (const detail of action.details ?? []) item.append(el('blockquote', { class: 'assistant-quote' }, detail));
      if (open && action.type === 'channel.save') {
        const known = state.channels?.list ?? (void channelsOf(), []);
        const definition = known.find((channel) => channel.definition?.kind === action.params.kind)?.definition;
        for (const field of (definition?.fields ?? []).filter((candidate) => candidate.secret)) item.append(secretInput(card, index, field));
      }
      if (result && result.status !== 'pending') {
        const error = result.status === 'failed' || result.status === 'unknown' ? failureText(result) : null;
        item.append(el('p', { class: `result${result.status === 'failed' ? ' error' : result.status === 'unknown' ? ' warn' : ''}` },
          error ? `${t(ACTION_STATUS[result.status] ?? 'web.assistant.actionFailed')}: ${error}` : t(ACTION_STATUS[result.status] ?? 'web.assistant.actionDone')));
      }
      list.append(item);
    });
    root.append(list);
    if (open) {
      root.append(el('div', { class: 'actions' },
        el('button', { type: 'button', class: card.danger ? 'danger' : 'primary', disabled: busy, on: { click: () => void confirmActions(card) } }, t('web.assistant.confirm')),
        el('button', { type: 'button', class: 'ghost', disabled: busy, on: { click: () => void act(card, 'dismiss') } }, t('web.assistant.dismiss'))));
    }
    return root;
  }

  /** A file's name, as the message it was sent with says; its id when that message is no longer read. */
  function fileName(id) {
    for (const entry of state.entries.values()) {
      const found = entry.files?.find((file) => file.id === id);
      if (found) return found.name;
    }
    return id;
  }

  function commandCard(card) {
    const root = el('article', { class: `card assistant-card ${card.state} danger`, 'data-card': card.id });
    const ran = card.outcome?.actions?.[0];
    const label = card.state === 'open' ? null : card.state === 'dismissed' ? t('web.assistant.cardDismissedState')
      : card.state === 'superseded' ? t('web.assistant.cardReplacedAny') : card.state === 'running' ? t('web.assistant.cardRunning')
        : ran?.status === 'done' ? t('web.assistant.cardDone') : t('web.assistant.cardFailedState');
    root.append(cardHead(card, label),
      el('p', { class: 'assistant-card-summary' }, t('web.assistant.commandHead', { node: card.body.node, folder: card.body.folder })),
      el('pre', { class: 'assistant-command' }, card.body.command));
    if (card.body.why) root.append(el('p', { class: 'aside' }, card.body.why));
    const output = ran?.result;
    if (output) {
      if (output.exit_code !== null && output.exit_code !== undefined) root.append(el('p', { class: output.exit_code === 0 ? 'result' : 'result error' }, t('web.assistant.commandExit', { code: output.exit_code })));
      if (output.timed_out) root.append(el('p', { class: 'result warn' }, t('web.assistant.commandTimedOut')));
      if (output.output) root.append(el('details', { open: true }, el('summary', {}, t('web.assistant.commandOutput')), el('pre', { class: 'assistant-command-output' }, output.output)));
      if (output.truncated) root.append(el('p', { class: 'aside' }, t('web.assistant.commandOutputCut')));
    } else if (ran?.status === 'failed' || ran?.status === 'unknown') {
      root.append(el('p', { class: 'result error' }, failureText(ran)));
    }
    if (card.state === 'open') {
      const busy = state.busy.has(card.id);
      root.append(el('div', { class: 'actions' },
        el('button', { type: 'button', class: 'danger', disabled: busy, on: { click: () => void act(card, 'confirm') } }, t('web.assistant.confirmRun')),
        el('button', { type: 'button', class: 'ghost', disabled: busy, on: { click: () => void act(card, 'dismiss') } }, t('web.assistant.dismiss'))));
    }
    return root;
  }

  function answerCard(card) {
    const root = el('article', { class: `card assistant-card ${card.state}`, 'data-card': card.id });
    const { waiting, answer, why } = card.body;
    const task = card.body.title || card.body.session_id;
    const result = card.outcome?.actions?.[0];
    const label = card.state === 'open' ? null : card.state === 'dismissed' ? t('web.assistant.cardDismissedState')
      : card.state === 'superseded' ? t('web.assistant.cardReplacedAny')
        : result?.code === 'answered_elsewhere' ? t('web.assistant.answeredElsewhere')
          : result?.status === 'done' ? t('web.assistant.cardConfirmedState')
            : card.state === 'running' ? t('web.assistant.cardRunning') : t('web.assistant.cardFailedState');
    root.append(cardHead(card, label),
      el('p', { class: 'assistant-card-summary' }, t(ANSWER_HEAD[waiting?.kind] ?? 'web.assistant.answerQuestion', { task, node: card.body.node, tool: waiting?.tool ?? '' })),
      el('p', { class: 'assistant-answer-choice' }, el('strong', {}, t(ANSWER_CHOICE[answer?.choice] ?? 'web.card.submit'))));
    if (waiting?.plan) root.append(el('details', {}, el('summary', {}, t('web.assistant.answerPlanText')), el('blockquote', { class: 'assistant-quote' }, waiting.plan)));
    if (answer?.reason) root.append(el('blockquote', { class: 'assistant-quote' }, answer.reason));
    if (answer?.answers?.length) {
      const questions = waiting?.questions ?? [];
      root.append(el('ol', { class: 'assistant-actions' }, answer.answers.map((row, index) => el('li', {}, questions[index]?.question ? `${questions[index].question} — ${row.join(', ')}` : row.join(', ')))));
    }
    if (why) root.append(el('p', { class: 'aside' }, why));
    if (result?.status === 'failed' && result.code !== 'answered_elsewhere') root.append(el('p', { class: 'result error' }, failureText(result)));
    if (card.state === 'open') {
      const busy = state.busy.has(card.id);
      root.append(el('div', { class: 'actions' },
        el('button', { type: 'button', class: 'primary', disabled: busy, on: { click: () => void act(card, 'confirm') } }, t('web.assistant.confirmSend')),
        el('button', { type: 'button', class: 'ghost', disabled: busy, on: { click: () => void act(card, 'dismiss') } }, t('web.assistant.dismiss'))));
    }
    return root;
  }

  /* ── the timeline ───────────────────────────────────────────────────── */

  function eventText(event) {
    switch (event.type) {
      case 'card.started': return event.failed
        ? t('web.assistant.cardStartedSome', { card: event.card, sent: event.sent, failed: event.failed })
        : t('web.assistant.cardStarted', { card: event.card, sent: event.sent });
      case 'card.dismissed': return t('web.assistant.cardDismissed', { card: event.card });
      case 'card.confirmed':
        if (event.results) return t(event.ok ? 'web.assistant.cardConfirmed' : 'web.assistant.cardFailed', { card: event.card });
        return t(event.ok ? 'web.assistant.cardConfirmed' : 'web.assistant.cardRefused', { card: event.card });
      case 'card.settled':
        if (event.direct) return t(event.ok ? 'web.assistant.directSettled' : 'web.assistant.directFailed', { card: event.card });
        return t(event.ok ? 'web.assistant.cardSettled' : 'web.assistant.cardFailed', { card: event.card });
      case 'stopped': return t('web.assistant.stopped');
      case 'failed': return t(event.key || 'web.assistant.failed');
      default: return null;
    }
  }

  function entryItem(entry, running) {
    if (entry.kind === 'operator') {
      return el('li', { class: 'assistant-message mine', 'data-seq': String(entry.seq) },
        el('div', { class: 'assistant-bubble' }, entry.text),
        entry.files?.length ? el('ul', { class: 'composer-attachments', 'aria-label': t('attachments.list') }, entry.files.map((file) => el('li', { class: 'attachment ready' }, el('span', { class: 'attachment-name' }, file.name)))) : null,
        !entry.answered && !running ? el('span', { class: 'assistant-tag' }, t('web.assistant.notAnswered')) : null,
        entry.turn ? el('div', { class: 'assistant-turn' }, el('code', {}, entry.turn), copyButton(entry.turn)) : null);
    }
    if (entry.kind === 'reply') {
      return el('li', { class: 'assistant-message', 'data-seq': String(entry.seq) }, el('div', { class: 'assistant-bubble' }, markdown(entry.text)));
    }
    const text = eventText(entry.event);
    if (!text) return null;
    if (entry.event.type !== 'failed') return el('li', { class: 'assistant-event', 'data-seq': String(entry.seq) }, text);
    // A turn that failed on the key or its balance points to where both are seen to.
    const settings = KEY_FAILURES.has(entry.event.key) && openSettings
      ? el('button', { type: 'button', class: 'assistant-open-settings', on: { click: () => openSettings() } }, t('web.settings.title'))
      : null;
    return el('li', { class: 'assistant-event error', 'data-seq': String(entry.seq) }, icon?.('octagon-x'), el('span', {}, text), settings);
  }

  function renderDraft() {
    let item = list.querySelector('.assistant-draft');
    const running = state.view?.running;
    if (!running) {
      item?.remove();
      status.textContent = '';
      return;
    }
    if (!item) {
      item = el('li', { class: 'assistant-message assistant-draft' }, el('div', { class: 'assistant-bubble' }));
      list.append(item);
    }
    item.querySelector('.assistant-bubble').textContent = state.draft;
    status.textContent = state.tool
      ? t(PAGE_TOOLS.has(state.tool) ? 'web.assistant.toolCard' : 'web.assistant.toolRead')
      : t('web.assistant.working');
  }

  /** Which card field has focus, and its caret, so a redraw can put it back. */
  function remember() {
    const active = doc.activeElement;
    const card = active?.closest?.('[data-card]');
    if (!card || !list.contains(card)) return null;
    const fields = [...card.querySelectorAll('input, textarea, select, button')];
    return { card: card.dataset.card, index: fields.indexOf(active), start: active.selectionStart, end: active.selectionEnd };
  }

  function restore(focus) {
    if (!focus) return;
    const card = list.querySelector(`[data-card="${CSS.escape(focus.card)}"]`);
    const field = card ? [...card.querySelectorAll('input, textarea, select, button')][focus.index] : null;
    if (!field) return;
    field.focus({ preventScroll: true });
    if (typeof focus.start === 'number' && field.setSelectionRange) field.setSelectionRange(focus.start, focus.end);
  }

  /**
   * What a card is drawn from, besides the words being written in it: its state and
   * answer, and the choices that change its other fields. While this is unchanged the
   * card's node is kept, so a field being written in, or an input method composing in
   * it, is never replaced.
   */
  function basis(card) {
    const edit = state.edits.get(card.id);
    const steps = edit?.steps.map((step) => [step.node, step.project, step.agent, step.approach, step.mode, state.info.get(step.node)?.loading ?? null]) ?? null;
    // A card asking for a secret is redrawn once the channels' fields are read, never while one is typed.
    const channels = card.kind === 'actions' ? state.channels?.loading ?? null : null;
    return JSON.stringify([card.state, card.outcome, card.todo_title ?? null, state.busy.has(card.id), state.failures.get(card.id) ?? null, steps, channels, t('web.assistant.start')]);
  }

  function cardNode(card) {
    const kept = state.drawn.get(card.id);
    const now = basis(card);
    if (kept && kept.basis === now) return kept.node;
    const node = card.kind === 'steps' ? stepsCard(card) : card.kind === 'actions' ? actionsCard(card) : card.kind === 'answer' ? answerCard(card)
      : card.kind === 'command' ? commandCard(card) : taskCard(card);
    if (state.failures.has(card.id)) node.append(el('p', { class: 'result error', role: 'status' }, state.failures.get(card.id)));
    node.dataset.line = `card:${card.id}`;
    state.drawn.set(card.id, { node, basis: basis(card) });
    return node;
  }

  function lineNode(entry, running) {
    const now = JSON.stringify([entry, running, t('web.assistant.notAnswered')]);
    const kept = state.lines.get(entry.seq);
    if (kept && kept.basis === now) return kept.node;
    const node = entryItem(entry, running);
    // A redrawn line is found again by this, so the one being read stays still (threads.js).
    if (node) node.dataset.line = `entry:${entry.seq}`;
    state.lines.set(entry.seq, { node, basis: now });
    return node;
  }

  const render = afterLists(list, () => {
    // An input method is composing: redraw once it ends, never under the Operator's fingers.
    if (state.composing) {
      state.pending = true;
      return;
    }
    const view = state.view;
    unavailable.hidden = !state.loaded || view?.available !== false;
    form.hidden = view?.available === false;
    if (!unavailable.hidden) {
      // HQ runs no Secretary, or this account has yet to add its key (ADR-0049).
      const noKey = view?.setup === 'key';
      unavailable.querySelector('.assistant-unavailable-text').textContent = t(noKey ? 'web.assistant.noKey' : 'web.assistant.unavailable');
      unavailable.querySelector('.assistant-open-settings').hidden = !noKey || !openSettings;
    }
    if (!view) return;
    const running = !!view.running;
    stop.hidden = !running;
    thread.keep(() => {
      // Earlier sits above the timeline in the conversation: shown or gone, the line read stays still.
      more.hidden = !(state.olderRead ? state.moreOlder : view.more);
      const focus = remember();
      const nodes = [];
      for (const item of timeline([...state.entries.values()], view.cards)) {
        const node = item.kind === 'entry' ? lineNode(item.entry, running) : cardNode(item.card);
        if (node) nodes.push(node);
      }
      if (state.outgoing) nodes.push(outgoingItem(state.outgoing));
      for (const id of [...state.drawn.keys()]) if (!view.cards.some((card) => card.id === id)) state.drawn.delete(id);
      for (const seq of [...state.lines.keys()]) if (!state.entries.has(seq)) state.lines.delete(seq);
      // Put each node in its place, moving only what is out of place, so a kept card is never taken out.
      const draft = list.querySelector('.assistant-draft');
      nodes.forEach((node, index) => {
        if (list.children[index] !== node) list.insertBefore(node, list.children[index] ?? null);
      });
      for (const child of [...list.children].slice(nodes.length)) if (child !== draft) child.remove();
      if (draft) list.append(draft);
      // A card's boxes show all their words, read before Start.
      for (const box of list.querySelectorAll('.assistant-card textarea')) fitToText(box, Infinity);
      renderDraft();
      restore(focus);
    });
  });

  list.addEventListener('compositionstart', () => { state.composing = true; });
  list.addEventListener('compositionend', () => {
    state.composing = false;
    if (state.pending) {
      state.pending = false;
      render();
    }
  });
  form.addEventListener('submit', (event) => void say(event));
  // The send key is the page's own (boxes.js); the words are kept as they are written.
  input.addEventListener('input', () => drafts?.save(input.value));
  stop.addEventListener('click', () => void halt());
  more.addEventListener('click', () => void earlier());
  unavailable.querySelector('.assistant-open-settings')?.addEventListener('click', () => openSettings?.());
  return { state, load, schedule, delta, activity, render, renderSend, restoreDraft, plan, follow: thread.follow, atEnd: thread.atEnd, keep: thread.keep };
}
