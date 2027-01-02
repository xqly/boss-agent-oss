import { afterLists } from './choices.js';
import { reveal } from './threads.js';

/**
 * An account's own Secretary in Settings (ADR-0049), the Admin's as well as a User's: the
 * model it runs on, its DeepSeek key, the key's balance, and what the Secretary used and
 * cost today, this month and in all. The key is shown by its first and last characters
 * only; it is replaced or removed here and nowhere else, and HQ checks a new one with
 * DeepSeek before it keeps it. Everything is read again each time Settings opens.
 *
 * `root` is the group's own element, holding `.secretary-rows`, `.secretary-result` and
 * `.secretary-usage`; it stays hidden while HQ runs no Secretary. `confirm(question, yes,
 * onYes, onKeep)` is the page's own confirmation row.
 */
export function createSecretarySettings({ root, api, t, errorText, confirm, zone = () => Intl.DateTimeFormat().resolvedOptions().timeZone }) {
  const rows = root.querySelector('.secretary-rows');
  const result = root.querySelector('.secretary-result');
  const usageBox = root.querySelector('.secretary-usage');
  const doc = root.ownerDocument;
  const state = {
    /** `GET /api/v1/settings/assistant` as HQ last answered it. */
    view: null,
    /** The key's first and last characters and when it was saved, or null for none. */
    key: null,
    /** Every read moves it on, so an older read cannot undo a newer one. */
    request: 0,
    /** The key box is open: no key yet, or Replace pressed. */
    editing: false,
    /** A save, a removal or a model change is on its way. */
    busy: false,
    confirming: false,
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

  function say(tone, text) {
    result.className = `result secretary-result ${tone ?? ''}`;
    result.textContent = text ?? '';
  }

  const language = () => doc.documentElement.lang || undefined;
  const timeOf = (at) => new Date(at).toLocaleString(language(), { dateStyle: 'short', timeStyle: 'short' });
  const dayOf = (at) => new Date(at).toLocaleDateString(language(), { month: '2-digit', day: '2-digit' });
  const tokens = (count) => new Intl.NumberFormat(language(), { notation: 'compact', maximumFractionDigits: 1 }).format(count);
  function money(amount, currency) {
    try {
      return new Intl.NumberFormat(language(), { style: 'currency', currency, minimumFractionDigits: 2, maximumFractionDigits: Math.abs(amount) < 1 ? 3 : 2 }).format(amount);
    } catch {
      return `${amount.toFixed(2)} ${currency}`;
    }
  }

  /** Reads the Secretary's settings and the key's tail. `quiet` keeps a failure off the status line. */
  async function load({ quiet = false } = {}) {
    const request = ++state.request;
    const query = new URLSearchParams({ tz: zone() });
    const [settings, key] = await Promise.all([
      api('GET', `/api/v1/settings/assistant?${query}`),
      api('GET', '/api/v1/assistant/key'),
    ]);
    if (request !== state.request) return;
    if (settings.status !== 200) {
      if (!quiet) say('error', errorText(settings.status, settings.body));
      return;
    }
    state.view = settings.body;
    if (state.view.enabled !== true) {
      root.hidden = true;
      return;
    }
    state.key = key.status === 200 ? key.body.key ?? null : state.key;
    state.editing = state.editing || !state.key;
    root.hidden = false;
    if (!quiet) say(null, '');
    if (state.view.balance?.status === 'refused') say('error', t('web.secretary.keyRefusedNow'));
    render();
  }

  const render = afterLists(root, () => {
    const view = state.view;
    if (!view) return;
    const nodes = [];
    if (state.key && view.model?.options?.length) nodes.push(modelRow(view.model));
    nodes.push(keyRow());
    if (state.key) nodes.push(balanceRow(view.balance));
    const used = state.key || view.usage?.all?.turns;
    if (used) nodes.push(pricesRow(view.usage));
    rows.replaceChildren(...nodes);
    usageBox.replaceChildren(...(used ? [usageTable(view.usage)] : []));
  });

  function modelRow(model) {
    const select = el('select', {
      'aria-label': t('web.secretary.model'), disabled: state.busy,
      on: { change: () => pickModel(select.value === model.default ? null : select.value) },
    }, model.options.map((option) => el('option', { value: option.id, selected: option.id === model.current },
      option.id === model.default ? t('web.secretary.modelDefault', { model: option.id }) : option.id)));
    return el('label', { class: 'setting' }, el('span', {}, t('web.secretary.model')), select);
  }

  function keyRow() {
    if (!state.editing && state.key) {
      return el('div', { class: 'setting' }, el('span', {}, t('web.secretary.key')),
        el('span', { class: 'secretary-key' },
          el('span', { class: 'secretary-key-value' }, state.key.tail,
            el('span', { class: 'saved' }, t('web.secretary.keySaved', { time: timeOf(state.key.saved_at) }))),
          el('button', { type: 'button', disabled: state.busy, on: { click: () => { state.editing = true; say(null, ''); render(); rows.querySelector('.secret-input')?.focus({ preventScroll: true }); } } }, t('web.secretary.replace')),
          el('button', { type: 'button', class: 'danger', disabled: state.busy, on: { click: askRemove } }, t('web.secretary.remove'))),
        state.confirming ? confirm(t('web.secretary.removeConfirm'), t('web.secretary.remove'), () => void removeKey(), () => { state.confirming = false; render(); }) : null);
    }
    const input = el('input', {
      type: 'text', class: 'secret-input', autocomplete: 'off', spellcheck: false, autocapitalize: 'off', 'data-1p-ignore': 'true', 'data-lpignore': 'true',
      placeholder: t('web.secretary.keyPlaceholder'), 'aria-label': t('web.secretary.key'), disabled: state.busy,
    });
    const form = el('form', { class: 'secretary-key-form', on: { submit: (event) => { event.preventDefault(); void saveKey(input.value); } } },
      input,
      el('button', { type: 'submit', class: 'primary', disabled: state.busy }, t('web.secretary.save')),
      state.key ? el('button', { type: 'button', class: 'ghost', disabled: state.busy, on: { click: () => { state.editing = false; say(null, ''); render(); } } }, t('web.secretary.cancel')) : null);
    return el('div', { class: 'setting' }, el('span', {}, t('web.secretary.key')), form);
  }

  function balanceRow(balance) {
    const value = balance?.status === 'ok' && balance.balances.length
      ? balance.balances.map((entry) => money(Number(entry.total), entry.currency)).join(' · ')
      : t('web.secretary.balanceUnknown');
    return el('div', { class: 'setting' }, el('span', {}, t('web.secretary.balance')), el('span', { class: 'secretary-balance' }, value));
  }

  function costText(total, currency, priced) {
    const costs = total?.costs ?? [];
    if (!costs.length) return priced ? money(0, currency) : null;
    const parts = costs.map((cost) => {
      if (cost.amount === 0 && cost.unpriced > 0) return null;
      return `${money(cost.amount, cost.currency)}${cost.unpriced > 0 ? '+' : ''}`;
    }).filter(Boolean);
    return parts.length ? parts.join(' · ') : null;
  }

  /** When the prices the costs are worked out from were read. */
  function pricesRow(usage) {
    return el('div', { class: 'setting' }, el('span', {}, t('web.secretary.prices')),
      el('span', {}, typeof usage?.prices_at === 'number' ? t('web.secretary.pricesAt', { date: dayOf(usage.prices_at) }) : el('span', { class: 'absent', 'aria-label': t('web.secretary.noCost') }, '—')));
  }

  function usageTable(usage) {
    const priced = typeof usage?.prices_at === 'number';
    // On a phone each number has its column's name beside it.
    const count = (value, label) => el('td', { class: 'number', 'data-label': t(label) }, tokens(value));
    const line = (period, label) => {
      const total = usage?.[period] ?? { turns: 0, hit: 0, miss: 0, output: 0, costs: [] };
      const cost = costText(total, usage?.currency ?? 'CNY', priced);
      return el('tr', {},
        el('th', { scope: 'row' }, t(label)),
        count(total.turns, 'web.secretary.turns'),
        count(total.hit + total.miss, 'web.secretary.input'),
        count(total.hit, 'web.secretary.cacheHit'),
        count(total.output, 'web.secretary.output'),
        el('td', { class: 'number cost' }, cost ?? el('span', { class: 'absent', 'aria-label': t('web.secretary.noCost') }, '—')));
    };
    return el('div', { class: 'table-wrap' }, el('table', { class: 'sessions secretary-usage-table' },
      el('thead', {}, el('tr', {},
        el('th', {}, t('web.secretary.usage')),
        el('th', { class: 'number' }, t('web.secretary.turns')),
        el('th', { class: 'number' }, t('web.secretary.input')),
        el('th', { class: 'number' }, t('web.secretary.cacheHit')),
        el('th', { class: 'number' }, t('web.secretary.output')),
        el('th', { class: 'number' }, t('web.secretary.cost')))),
      el('tbody', {}, line('today', 'web.secretary.today'), line('month', 'web.secretary.month'), line('all', 'web.secretary.all'))));
  }

  function askRemove() {
    state.confirming = true;
    render();
    const question = rows.querySelector('.confirm-row');
    question?.querySelector('[data-role="keep"]').focus({ preventScroll: true });
    reveal(question);
  }

  async function saveKey(text) {
    const key = text.trim();
    if (!key || state.busy) return;
    state.busy = true;
    say(null, '');
    render();
    const res = await api('PUT', '/api/v1/assistant/key', { key });
    state.busy = false;
    if (res.status === 200) {
      state.key = res.body.key;
      state.editing = false;
      await load();
      return;
    }
    render();
    say('error', errorText(res.status, res.body));
  }

  async function removeKey() {
    state.confirming = false;
    state.busy = true;
    render();
    const res = await api('DELETE', '/api/v1/assistant/key');
    state.busy = false;
    if (res.status === 204) {
      state.key = null;
      state.editing = true;
      await load();
      return;
    }
    render();
    say('error', errorText(res.status, res.body));
  }

  async function pickModel(model) {
    state.busy = true;
    render();
    const res = await api('PUT', '/api/v1/settings/assistant', { model });
    state.busy = false;
    if (res.status === 200) {
      state.view = { ...state.view, model: res.body.model };
      say(null, '');
    } else {
      say('error', errorText(res.status, res.body));
    }
    render();
  }

  return { load, state };
}
