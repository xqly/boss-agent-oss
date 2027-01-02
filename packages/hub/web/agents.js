import { afterLists } from './choices.js';
import { agentLabel, errorText, t } from './logic.js';

/**
 * A Leader's agents, as Orca's Agents settings show a host's (ADR-0050): the default for
 * new tasks, the agents installed and those that can be, each with its version and where it
 * came from, its install or update with its progress, a switch for new tasks, and its
 * command and variables. Every change goes to the Leader; nothing of it is kept here.
 */

const enc = encodeURIComponent;
const MB = 1024 * 1024;
const DOCS = { claude: 'https://code.claude.com/docs', codex: 'https://github.com/openai/codex' };
const RUNNING = ['preparing', 'downloading', 'unpacking', 'checking', 'finishing'];
const POLL_MS = 1500;
const CONFIRM_MS = 15_000;

/** Whether `a` is a later `x.y.z` than `b`. */
export function newerVersion(a, b) {
  if (!a || !b) return false;
  const left = a.split('.').map(Number);
  const right = b.split('.').map(Number);
  for (let i = 0; i < 3; i++) {
    const difference = (left[i] ?? 0) - (right[i] ?? 0);
    if (difference) return difference > 0;
  }
  return false;
}

/** The release an agent can be updated to, or null: newer than it runs, or it is too old to run. */
export function updateTarget(agent, mode) {
  if (!agent.source || agent.job && RUNNING.includes(agent.job.stage)) return null;
  if (agent.below_minimum) return agent.latest ?? agent.minimum;
  return mode !== 'off' && newerVersion(agent.latest, agent.version) ? agent.latest : null;
}

/** Whether an agent can start a task now: found, answering, new enough and offered. */
export function agentUsable(agent) {
  return !!agent.source && agent.available && !agent.below_minimum && agent.enabled;
}

/** Why an agent cannot start a task, as the word the New task form puts after its name; null when it can. */
export function agentUnusable(agent) {
  if (!agent.source || agent.error === 'not_installed' || agent.error === 'damaged') return 'web.agents.option.missing';
  if (agent.below_minimum) return 'web.agents.option.outdated';
  return null;
}

/** Whether the Boss offers it for new tasks: one switched off is not listed where tasks start. */
export function agentOffered(agent) {
  return agent.enabled !== false;
}

/** The progress of a job as words, with how far it is from 0 to 1 when that is known. */
export function jobProgress(job) {
  if (!job) return null;
  if (job.stage === 'downloading' && job.done_bytes !== null) {
    const done = Math.floor(job.done_bytes / MB);
    if (job.total_bytes) {
      const fraction = Math.min(1, job.done_bytes / job.total_bytes);
      return { text: t('web.agents.downloading', { done, total: Math.ceil(job.total_bytes / MB), percent: Math.floor(fraction * 100) }), fraction };
    }
    return { text: t('web.agents.downloadingSize', { done }), fraction: null };
  }
  if (job.action === 'remove') return { text: t('web.agents.removing'), fraction: null };
  if (job.action === 'update' && job.stage === 'downloading') return { text: t('web.agents.updating'), fraction: null };
  return { text: t(`web.agents.stage.${job.stage}`), fraction: null };
}

export function createAgentsView({ root, result, api, el, icon, confirmation, showQuestion, copyButton, nodes, mode, openLogin, onState }) {
  const view = { node: null, state: null, login: false, loading: false, refreshing: false, error: null, unsupported: false, timer: 0, menu: null, details: new Set(), asking: null, busy: new Set() };
  let request = 0;

  async function load(refresh = false) {
    const node = view.node;
    if (!node) return;
    const mine = ++request;
    view.loading = !view.state;
    view.refreshing = refresh;
    render();
    const { status, body } = await api('GET', `/api/v1/nodes/${enc(node)}/agents${refresh ? '?refresh=1' : ''}`, undefined, undefined, { slow: true });
    if (mine !== request || view.node !== node) return;
    view.loading = false;
    view.refreshing = false;
    if (status === 200) {
      take(body);
      view.error = null;
    } else {
      view.unsupported = status === 409 && body?.error?.code === 'agents_unsupported';
      view.error = view.unsupported ? null : errorText(status, body);
    }
    render();
    schedule();
  }

  function take(body) {
    view.state = body.state ?? null;
    view.login = body.login === true;
    view.unsupported = false;
    onState?.(view.node, view.state);
  }

  /** While a job runs its progress is read again, and stops once none does or the view closes. */
  function schedule() {
    clearTimeout(view.timer);
    if (!view.node || root.closest('[hidden]')) return;
    if (!view.state?.agents.some((agent) => agent.job && RUNNING.includes(agent.job.stage))) return;
    view.timer = setTimeout(() => void load(false), POLL_MS);
  }

  async function change(body, kind = body.kind) {
    const node = view.node;
    if (kind) view.busy.add(kind);
    render();
    const { status, body: answer } = await api('POST', `/api/v1/nodes/${enc(node)}/agents`, body);
    if (kind) view.busy.delete(kind);
    if (view.node !== node) return false;
    if (answer?.state) take(answer);
    view.error = status === 200 ? null : errorText(status, answer);
    render();
    schedule();
    return status === 200;
  }

  function open(node) {
    if (view.node !== node) {
      view.node = node;
      view.state = null;
      view.error = null;
      view.unsupported = false;
      view.menu = null;
      view.asking = null;
      view.details.clear();
    }
    void load(false);
  }

  function close() {
    clearTimeout(view.timer);
    request++;
  }

  /* ── drawing ───────────────────────────────────────────────────────────── */

  function draw() {
    if (!view.node) return;
    result.className = `result ${view.error ? 'error' : ''}`;
    result.textContent = view.error ?? (view.loading ? t('web.agents.loading') : '');
    // What is being typed, and where, survives the redraw a poll makes.
    const focused = root.contains(document.activeElement) ? document.activeElement.dataset.focus : undefined;
    const drafts = new Map([...root.querySelectorAll('input[data-draft]')].filter((input) => input.value).map((input) => [input.dataset.draft, input.value]));
    root.replaceChildren(head());
    if (view.unsupported) {
      root.append(el('p', { class: 'note warn' }, t('web.agents.unsupported')));
      return;
    }
    const state = view.state;
    if (!state) return;
    const installed = state.agents.filter((agent) => agent.source);
    const available = state.agents.filter((agent) => !agent.source);
    root.append(
      el('section', { class: 'agents-group' },
        el('h3', {}, t('web.agents.newTasks')),
        el('label', { class: 'agents-default' }, el('span', {}, t('web.agents.default')), defaultSelect(state))),
      el('section', { class: 'agents-group' },
        el('div', { class: 'agents-group-head' },
          el('h3', {}, t('web.agents.installed', { count: installed.length })),
          el('button', { type: 'button', class: 'ghost', disabled: view.refreshing, 'data-focus': 'refresh', on: { click: () => void load(true) } },
            t(view.refreshing ? 'web.agents.refreshing' : 'web.agents.refresh'))),
        installed.length ? el('ul', { class: 'agent-rows' }, installed.map(row)) : el('p', { class: 'muted' }, t('web.agents.noneInstalled'))),
      ...(available.length ? [el('section', { class: 'agents-group' },
        el('h3', {}, t('web.agents.available', { count: available.length })),
        el('ul', { class: 'agent-rows' }, available.map(row)))] : []),
    );
    for (const input of root.querySelectorAll('input[data-draft]')) {
      if (drafts.has(input.dataset.draft)) input.value = drafts.get(input.dataset.draft);
    }
    if (focused) root.querySelector(`[data-focus="${CSS.escape(focused)}"]`)?.focus({ preventScroll: true });
  }
  const render = afterLists(root, draw);

  function head() {
    const select = el('select', { 'aria-label': t('web.sessions.node'), 'data-focus': 'leader', on: { change: () => { location.hash = `#agents=${enc(select.value)}`; } } },
      nodes().map((node) => el('option', { value: node.name, selected: node.name === view.node }, node.name)));
    return el('div', { class: 'agents-head' }, el('label', {}, el('span', {}, t('web.sessions.node')), select));
  }

  function defaultSelect(state) {
    const auto = state.default_kind ? t('web.agents.autoIs', { agent: agentLabel(state.default_kind) }) : t('web.agents.auto');
    const select = el('select', { 'data-focus': 'default', disabled: view.busy.has('default'), on: { change: () => void change({ action: 'default', value: select.value }, 'default') } },
      el('option', { value: 'auto' }, auto),
      state.agents.map((agent) => el('option', { value: agent.kind }, agentLabel(agent.kind))));
    select.value = state.default;
    return select;
  }

  function row(agent) {
    const kind = agent.kind;
    const label = agentLabel(kind);
    const busy = view.busy.has(kind);
    const job = agent.job;
    const running = job && RUNNING.includes(job.stage);
    const target = updateTarget(agent, mode());
    const lines = [];
    let primary = null;
    if (running) {
      const progress = jobProgress(job);
      lines.push(el('span', { class: 'agent-line' }, progress.text));
      if (progress.fraction !== null) lines.push(el('progress', { class: 'agent-progress', max: 1, value: progress.fraction, 'aria-label': progress.text }));
      if (job.action !== 'remove') lines.push(steps(job.stage));
      primary = el('button', { type: 'button', class: 'ghost', disabled: busy, 'data-focus': `${kind}:cancel`, on: { click: () => void change({ action: 'cancel', kind }) } }, t('web.agents.cancel'));
    } else if (job?.stage === 'failed') {
      lines.push(el('span', { class: 'agent-line error' }, job.error ? t(job.error.key, { agent: label, error: '', host: '', directory: '', command: '', size: '', ...job.error.params }) : t('web.agents.failed')));
      const again = job.action === 'install' ? (agent.boss_copy && agent.source === 'boss' ? 'reinstall' : 'install') : job.action;
      primary = el('button', { type: 'button', disabled: busy, 'data-focus': `${kind}:retry`, on: { click: () => void change({ action: again, kind }) } }, t('web.agents.retry'));
    } else if (!agent.source) {
      lines.push(el('span', { class: 'agent-line muted' }, agent.download_bytes ? t('web.agents.notInstalledSize', { size: Math.ceil(agent.download_bytes / MB) }) : t('web.agents.notInstalled')));
      primary = el('button', { type: 'button', disabled: busy, 'data-focus': `${kind}:install`, on: { click: () => void change({ action: 'install', kind }) } }, t('web.agents.install'));
    } else {
      lines.push(el('span', { class: `agent-line${agent.available ? '' : ' error'}` }, versionLine(agent)));
      if (agent.source === 'boss' && agent.error === 'damaged') {
        primary = el('button', { type: 'button', disabled: busy, 'data-focus': `${kind}:reinstall`, on: { click: () => void change({ action: 'reinstall', kind }) } }, t('web.agents.reinstall'));
      } else if (target && agent.updatable) {
        primary = el('button', { type: 'button', disabled: busy, 'data-focus': `${kind}:update`, on: { click: () => void change({ action: 'update', kind }) } }, t('web.agents.updateTo', { version: target }));
      } else if (target && agent.update_blocked) {
        lines.push(el('span', { class: 'agent-line warn' }, t('web.agents.notWritable', { directory: agent.update_blocked.directory })),
          el('span', { class: 'agent-command-line' }, el('code', {}, agent.update_blocked.command), copyButton(agent.update_blocked.command, 'web.once.copy')));
      }
      if (job?.stage === 'cancelled') lines.push(el('span', { class: 'agent-line muted' }, t('web.agents.cancelled')));
    }
    const installed = !!agent.source;
    const menuOpen = view.menu === kind;
    const detailsOpen = view.details.has(kind);
    const actions = el('div', { class: 'agent-actions' },
      primary,
      installed ? el('label', { class: 'agent-switch' },
        el('input', { type: 'checkbox', role: 'switch', checked: agent.enabled, disabled: busy, 'data-focus': `${kind}:enabled`,
          'aria-label': t('web.agents.enabledFor', { agent: label }), on: { change: (event) => void change({ action: 'enabled', kind, value: event.target.checked }) } }),
        el('span', {}, t('web.agents.enabled'))) : null,
      el('button', { type: 'button', class: 'ghost icon-button', 'aria-expanded': String(menuOpen), 'aria-label': t('web.agents.actions', { agent: label }), 'data-focus': `${kind}:menu`,
        on: { click: () => { view.menu = menuOpen ? null : kind; view.asking = null; render(); } } }, icon('ellipsis')),
      installed ? el('button', { type: 'button', class: 'ghost icon-button agent-details-toggle', 'aria-expanded': String(detailsOpen), 'aria-label': t('web.agents.details', { agent: label }), 'data-focus': `${kind}:details`,
        on: { click: () => { if (detailsOpen) view.details.delete(kind); else view.details.add(kind); render(); } } }, icon('chevron-right')) : null,
    );
    return el('li', { class: `agent-row${installed && !agent.enabled ? ' off' : ''}${installed ? '' : ' absent'}`, 'data-kind': kind },
      el('div', { class: 'agent-summary' },
        el('span', { class: 'agent-tile', 'aria-hidden': 'true' }, label.slice(0, 1)),
        el('div', { class: 'agent-main' }, el('span', { class: 'agent-name' }, label), lines),
        actions),
      menuOpen ? menu(agent) : null,
      view.asking === kind ? confirmation(null, t('web.agents.confirmRemove', { agent: label, node: view.node }), t('web.agents.remove'),
        () => { view.asking = null; view.menu = null; void change({ action: 'remove', kind }); }, () => keep(kind)) : null,
      installed && detailsOpen ? details(agent) : null);
  }

  function versionLine(agent) {
    const source = t(`web.agents.source.${agent.source}`);
    if (!agent.available) return [t(agent.error === 'damaged' ? 'web.agents.damaged' : agent.error === 'timed_out' ? 'common.agentError.timed_out' : 'web.agents.notAnswering'), source].join(' · ');
    const parts = [agent.version ?? '?', source];
    if (agent.below_minimum) parts.unshift(t('web.agents.needsUpdate'));
    return parts.join(' · ');
  }

  function steps(stage) {
    const order = ['downloading', 'unpacking', 'checking'];
    const at = order.indexOf(stage);
    return el('ol', { class: 'agent-steps' }, ['download', 'unpack', 'check'].map((step, index) =>
      el('li', { class: index < at || stage === 'finishing' ? 'done' : index === at ? 'current' : '' }, t(`web.agents.steps.${step}`))));
  }

  /** Not removed: the question closes, and gives focus back to Remove if it was in it. */
  function keep(kind) {
    const answered = root.querySelector('.confirm-row')?.contains(document.activeElement);
    view.asking = null;
    render();
    if (answered) root.querySelector(`[data-focus="${kind}:remove"]`)?.focus({ preventScroll: true });
  }

  function menu(agent) {
    const kind = agent.kind;
    const buttons = [
      el('a', { class: 'button ghost', href: DOCS[kind], target: '_blank', rel: 'noopener noreferrer' }, t('web.agents.docs')),
      agent.source && view.login ? el('button', { type: 'button', class: 'ghost', 'data-focus': `${kind}:login`, on: { click: () => { view.menu = null; render(); void openLogin(view.node, kind); } } }, t('web.agents.signIn')) : null,
      agent.boss_copy ? el('button', { type: 'button', class: 'ghost', 'data-focus': `${kind}:again`, on: { click: () => { view.menu = null; void change({ action: 'reinstall', kind }); } } }, t('web.agents.reinstall')) : null,
      agent.boss_copy ? el('button', { type: 'button', class: 'ghost danger', 'data-focus': `${kind}:remove`, on: { click: () => {
        view.asking = kind;
        render();
        showQuestion(root);
        setTimeout(() => { if (view.asking === kind) keep(kind); }, CONFIRM_MS);
      } } }, t('web.agents.remove')) : null,
    ];
    return el('div', { class: 'agent-menu actions' }, buttons);
  }

  function details(agent) {
    const kind = agent.kind;
    const command = el('input', { type: 'text', value: agent.command ?? '', placeholder: t('web.agents.commandPlaceholder'), spellcheck: false, autocomplete: 'off', 'data-draft': `${kind}:command`, 'data-focus': `${kind}:command` });
    const save = (value) => void change({ action: 'command', kind, value });
    const name = el('input', { type: 'text', placeholder: t('web.agents.envName'), spellcheck: false, autocomplete: 'off', 'data-draft': `${kind}:env-name`, 'data-focus': `${kind}:env-name` });
    const value = el('input', { type: 'password', placeholder: t('web.agents.envValue'), autocomplete: 'new-password', 'data-draft': `${kind}:env-value`, 'data-focus': `${kind}:env-value` });
    return el('div', { class: 'agent-details' },
      el('form', { class: 'agent-command', on: { submit: (event) => { event.preventDefault(); save(command.value.trim() || null); } } },
        el('label', {}, el('span', {}, t('web.agents.command')), command),
        el('button', { type: 'submit', 'data-focus': `${kind}:command-save` }, t('web.agents.save')),
        agent.command ? el('button', { type: 'button', class: 'ghost', 'data-focus': `${kind}:command-reset`, on: { click: () => save(null) } }, t('web.agents.reset')) : null),
      el('div', { class: 'agent-env' },
        el('h4', {}, t('web.agents.env')),
        agent.env.length ? el('ul', {}, agent.env.map((variable) => {
          const replacement = el('input', { type: 'password', placeholder: t('web.agents.envReplace'), autocomplete: 'new-password', 'aria-label': variable, 'data-draft': `${kind}:env:${variable}`, 'data-focus': `${kind}:env:${variable}` });
          return el('li', {},
            el('code', {}, variable), el('span', { class: 'muted' }, t('web.agents.envSaved')),
            el('form', { class: 'inline', on: { submit: (event) => {
              event.preventDefault();
              if (replacement.value) void change({ action: 'env', kind, set: { [variable]: replacement.value }, unset: [] });
            } } }, replacement, el('button', { type: 'submit', class: 'ghost' }, t('web.agents.replace'))),
            el('button', { type: 'button', class: 'ghost', 'aria-label': t('web.agents.envRemove', { name: variable }), on: { click: () => void change({ action: 'env', kind, set: {}, unset: [variable] }) } }, icon('x')));
        })) : null,
        el('form', { class: 'agent-env-add', on: { submit: (event) => {
          event.preventDefault();
          const key = name.value.trim();
          if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) { name.focus({ preventScroll: true }); return; }
          void change({ action: 'env', kind, set: { [key]: value.value }, unset: [] }).then((ok) => {
            if (!ok) return;
            for (const input of root.querySelectorAll(`input[data-draft="${CSS.escape(`${kind}:env-name`)}"], input[data-draft="${CSS.escape(`${kind}:env-value`)}"]`)) input.value = '';
          });
        } } }, name, value, el('button', { type: 'submit', 'data-focus': `${kind}:env-add` }, t('web.agents.envAdd')))));
  }

  return {
    open, close, render, load: () => load(false),
    get node() { return view.node; },
    get state() { return view.state; },
    /** Starts one change from elsewhere on the page, on the Leader this view shows next. */
    change: (node, body) => { open(node); return change(body); },
  };
}
