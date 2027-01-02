import { afterLists } from './choices.js';
import { channelState, errorText, formatAgo, formatPercent, machineLines, metricSeries, metricSummary, serverMetrics, statusIssues, t } from './logic.js';

const LABELS = { cpu: 'web.server.usage', memory: 'web.server.memory', disk: 'web.server.disk' };
const enc = encodeURIComponent;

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
    if (child !== null && child !== undefined && child !== false) node.append(typeof child === 'string' ? document.createTextNode(child) : child);
  }
  return node;
}

function svg(tag, props) {
  const node = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [key, value] of Object.entries(props)) node.setAttribute(key, String(value));
  return node;
}

const fact = (key, value, extra = null) => el('div', {}, el('dt', {}, t(key)), el('dd', {}, value ?? t('web.server.unknown'), extra));
const yesNo = (value) => t(value ? 'web.status.yes' : 'web.status.no');
const date = (at) => new Intl.DateTimeFormat(document.documentElement.lang, { dateStyle: 'short', timeStyle: 'short' }).format(at);

/** A role-neutral view: the API is the authority on which sections may be present. */
export function createStatusView(root, actions) {
  const inspections = new Map();
  const expanded = new Set();

  function disclosure(id, label, ...children) {
    return el('details', { class: 'status-disclosure', 'data-status-detail': id, open: expanded.has(id) },
      el('summary', { 'data-status-control': `detail:${id}` }, label), ...children);
  }

  const metricsOf = (report) => new Map((report ? serverMetrics({ report }).flatMap((group) => group.rows) : []).map((row) => [row.key, row]));
  const meter = (row, key) => typeof row?.used === 'number'
    ? el('meter', { class: 'room-meter', min: 0, max: 1, value: row.used, 'aria-label': t(key) }) : null;

  /** The User's Nodes, one row each, as every list on the page: a Node's name opens its details. */
  function machines(nodes, now) {
    const table = el('table', { class: 'sessions machines' });
    const phone = actions.onPhone?.(table);
    const row = (info) => {
      if (phone) {
        const line = actions.phoneRow({
          key: info.name, name: info.name, href: `#server=${enc(info.name)}`, open: () => actions.details(info.name), lines: machineLines(info, now),
        });
        line.querySelector('a').dataset.statusControl = `node:${info.name}`;
        return line;
      }
      const report = info.report;
      const byKey = metricsOf(report);
      const open = (event) => {
        if (event.button > 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
        event.preventDefault();
        actions.details(info.name);
      };
      return el('tr', { class: info.online ? '' : 'cold' },
        el('td', { class: 'node-name' }, el('a', { class: 'label', href: `#server=${enc(info.name)}`, 'data-status-control': `node:${info.name}`, on: { click: open } }, info.name)),
        el('td', { class: 'node-state' }, el('span', { class: `dot inline ${info.online ? 'online' : ''}` }), t(info.online ? 'web.nodes.online' : 'web.nodes.offline')),
        el('td', { class: 'host' },
          report ? el('span', { class: 'label' }, t('web.status.hostSummary', { hostname: report.host.hostname, os: report.host.os_name ?? report.host.platform }))
            : el('span', { class: 'muted' }, t('web.server.noReport')),
          info.report_at ? el('span', { class: 'last' }, t('web.server.sampled', { ago: formatAgo(now - info.report_at) })) : null),
        Object.values(LABELS).map((key) => {
          const metric = byKey.get(key);
          return el('td', { class: 'metric', title: metric?.note ?? undefined }, report ? metric?.text : '—', meter(metric, key));
        }),
      );
    };
    table.append(
      el('thead', {}, el('tr', {},
        el('th', {}, t('web.sessions.node')), el('th', {}, t('web.manage.state')), el('th', {}, t('web.manage.host')),
        Object.values(LABELS).map((key) => el('th', {}, t(key))),
      )),
      el('tbody', {}, [...nodes].sort((a, b) =>
        Number(b.online) - Number(a.online) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)).map(row)),
    );
    return el('div', { class: 'table-wrap' }, table);
  }

  /** The Admin's Hub: its readings, and its process behind a disclosure. */
  function hubMachine(info, now) {
    const report = info.report;
    const byKey = metricsOf(report ? { ...report, daemon: report.service } : null);
    const panel = el('article', { class: 'metric-panel machine-status' },
      el('div', { class: 'section-head' }, el('h3', {}, t('web.status.hub'))),
      report ? el('p', { class: 'aside' }, t('web.status.hostSummary', { hostname: report.host.hostname, os: report.host.os_name ?? report.host.platform })) : null,
    );
    if (!report) {
      panel.append(el('p', { class: 'aside' }, t('web.status.collecting')));
      return panel;
    }
    panel.append(el('dl', { class: 'status-resource-values' }, Object.values(LABELS).map((key) => fact(key, byKey.get(key)?.text, meter(byKey.get(key), key)))));
    if (report.resources.cpu?.usage === null || report.resources.cpu?.usage === undefined) {
      panel.append(el('p', { class: 'aside' }, t('web.server.cpuWait')));
    }
    if (info.report_at) panel.append(el('p', { class: 'aside' }, t('web.server.sampled', { ago: formatAgo(now - info.report_at) })));
    panel.append(disclosure('hub-process', t('web.status.processDetails'),
      el('dl', { class: 'status-facts' }, [
        'web.server.load', 'web.server.uptime', 'web.server.serviceUptime', 'web.server.diskPath',
        'web.server.kernel', 'web.server.arch', 'web.server.cpuModel', 'web.server.cores',
        'web.server.version', 'web.server.runtime', 'web.server.pid', 'web.server.started', 'web.server.rss', 'web.server.heap',
      ].map((key) => fact(key, byKey.get(key)?.text))),
    ));
    return panel;
  }

  function channel(info) {
    const status = channelState(info);
    return el('article', { class: 'metric-panel status-channel' },
      el('div', { class: 'section-head' }, el('h3', {}, t(info.name_key)), el('span', { class: `pill ${status.tone}` }, t(status.key))),
      el('p', { class: 'aside' }, info.operator ? t('web.channels.bound', { id: info.operator }) : t('web.channels.unbound')),
      disclosure(`channel:${info.kind}`, t('web.status.diagnostics'),
        el('dl', { class: 'status-facts' },
          fact('web.status.configured', yesNo(info.configured)),
          fact('web.status.enabled', yesNo(info.enabled)),
          fact('web.status.credential', yesNo(info.secret_set)),
          fact('web.status.identity', info.identity),
          fact('web.status.pinned', yesNo(info.pinned)),
          fact('web.status.checked', info.checked_at ? date(info.checked_at) : t('web.status.neverChecked')),
        ),
      ),
    );
  }

  function chart(history, key, target) {
    const points = history?.points ?? [];
    const figure = el('figure', { class: 'trend-chart' },
      el('figcaption', {}, el('h4', {}, t(LABELS[key])), el('p', { class: 'aside' }, metricSummary(history, key))),
    );
    if (!points.length) {
      figure.append(el('p', { class: 'empty' }, t('web.status.noSamples')));
      return figure;
    }
    const graph = svg('svg', { viewBox: '-4 -4 648 168', preserveAspectRatio: 'none', class: 'trend-plot', 'aria-hidden': 'true' });
    for (const y of [0, 80, 160]) graph.append(svg('line', { x1: 0, x2: 640, y1: y, y2: y, class: 'trend-grid' }));
    for (const segment of metricSeries(history, key)) {
      for (const [name, coordinate] of [['peak', 'peakY'], ['mean', 'y']]) {
        graph.append(svg('path', {
          d: segment.map((point, index) => `${index === 0 ? 'M' : 'L'}${point.x.toFixed(2)},${point[coordinate].toFixed(2)}`).join(' '),
          class: `trend-${name}`,
        }));
        if (segment.length === 1) graph.append(svg('path', { d: `M${segment[0].x},${segment[0][coordinate]}h.01`, class: `trend-${name} trend-dot` }));
      }
    }
    // The plot is stretched to its place, and a circle with it: a dot is the round end of a line, which is not.
    const marker = svg('g', { class: 'trend-marker', visibility: 'hidden' });
    for (const part of ['edge', 'fill']) marker.append(svg('path', { d: 'M0,0h.01', class: `trend-dot ${part}` }));
    graph.append(marker);
    const readout = el('p', { class: 'trend-reading' });
    const inspectionKey = `${target}/${history.range}/${key}`;
    const savedAt = inspections.get(inspectionKey);
    let selected = savedAt === undefined ? points.length - 1 : points.findIndex((point) => point.at >= savedAt);
    if (selected < 0) selected = points.length - 1;
    const slider = el('input', {
      type: 'range', min: '0', max: String(points.length - 1), step: '1', value: String(selected),
      'aria-label': t('web.status.inspect', { metric: t(LABELS[key]) }), 'data-status-control': `chart-${key}`,
      on: { input: (event) => inspect(Number(event.target.value)) },
    });
    function inspect(index) {
      const point = points[index];
      if (!point) return;
      inspections.set(inspectionKey, point.at);
      slider.value = String(index);
      const time = point.at === point.until ? date(point.at) : t('web.status.period', { from: date(point.at), to: date(point.until) });
      const value = point[key];
      const text = value
        ? t('web.status.reading', { time, mean: formatPercent(value.mean), peak: formatPercent(value.peak) })
        : t('web.status.missingReading', { time });
      readout.textContent = text;
      slider.setAttribute('aria-valuetext', text);
      marker.setAttribute('visibility', value ? 'visible' : 'hidden');
      if (value) {
        marker.setAttribute('transform', `translate(${(point.at - history.from) / (history.to - history.from) * 640},${(1 - value.mean) * 160})`);
      }
    }
    function pointAt(event) {
      const rect = graph.getBoundingClientRect();
      if (!rect.width) return;
      const at = history.from + Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width)) * (history.to - history.from);
      let closest = 0;
      for (let index = 1; index < points.length; index++) {
        if (Math.abs(points[index].at - at) < Math.abs(points[closest].at - at)) closest = index;
      }
      inspect(closest);
    }
    graph.addEventListener('pointermove', pointAt);
    graph.addEventListener('pointerdown', pointAt);
    inspect(selected);
    figure.append(
      el('p', { class: 'aside trend-scale' }, `${formatPercent(0)} – ${formatPercent(1)}`),
      graph,
      el('div', { class: 'trend-axis' }, el('span', {}, date(history.from)), el('span', {}, date(history.to))),
      slider, readout,
    );
    return figure;
  }

  return {
    render: afterLists(root, (state) => {
      const focus = root.contains(document.activeElement) ? document.activeElement.dataset.statusControl : null;
      for (const details of root.querySelectorAll('details[data-status-detail]')) {
        if (details.open) expanded.add(details.dataset.statusDetail);
        else expanded.delete(details.dataset.statusDetail);
      }
      root.replaceChildren();
      if (!state.active) return;
      const info = state.info;
      root.append(
        el('div', { class: 'section-head status-page-head' },
          el('h2', {}, t('web.status.title')),
          el('button', {
            type: 'button', class: 'ghost', 'aria-disabled': String(state.loading || state.historyLoading),
            'data-status-control': 'refresh', on: { click: () => { if (!state.loading && !state.historyLoading) actions.refresh(); } },
          }, t('web.history.refresh')),
        ),
        el('p', { class: `result ${state.error ? 'error' : 'info'}`, role: 'status' },
          state.error ? t('web.status.refreshFailed') : state.loading ? t('web.status.loading') : ''),
        // How old the page is matters once it cannot be read again.
        ...(info && state.error ? [el('p', { class: 'aside' }, t('web.status.lastUpdated', { time: date(info.now) }))] : []),
      );
      if (!info) return;
      const nodes = info.nodes ?? [];
      const channels = info.channels ?? [];
      const active = channels.filter((channel) => channel.configured && channel.enabled);
      const inactive = channels.filter((channel) => !channel.configured || !channel.enabled);
      const online = state.admin ? info.hub.counts.online_nodes : nodes.filter((node) => node.online).length;
      const total = state.admin ? info.hub.counts.nodes : nodes.length;
      const summary = (label, value) => el('article', { class: 'metric-panel' }, el('h3', {}, t(label)), el('p', { class: 'status-value' }, value));
      root.append(el('section', { class: 'status-overview', 'aria-label': t('web.status.overview') },
        summary('web.status.hub', t(state.error ? 'web.status.unreachable' : 'web.status.reachable')),
        summary('web.status.onlineNodes', t('web.status.ofTotal', { count: online, total })),
        state.admin ? summary('web.status.accounts', String(info.hub.counts.accounts))
          : summary('web.channels.title', info.channels_available
            ? t('web.status.ofTotal', { count: active.filter((channel) => channel.running && !channel.starting && !channel.error && channel.operator).length, total: active.length })
            : t('web.channels.unavailable')),
      ));
      const issues = statusIssues(info, state.admin);
      if (issues.length || !state.error) root.append(el('section', { class: 'status-section status-attention' },
        el('h3', {}, t('web.status.attention')),
        issues.length ? el('ul', { class: 'status-issues' }, issues.map((issue) => el('li', {},
          el('div', {}, el('strong', {}, issue.kind === 'hub' ? t('web.status.hub') : issue.kind === 'channel' ? t(issue.label) : issue.target),
            el('p', {}, t(issue.key))),
          issue.kind === 'hub' ? null : el('button', {
            type: 'button', class: 'ghost', 'data-status-control': `issue:${issue.kind}:${issue.target}`,
            on: { click: () => issue.kind === 'channel' ? actions.channels(issue.target) : actions.details(issue.target) },
          }, t(issue.kind === 'channel' ? 'web.status.configureChannels' : 'web.server.details')),
        ))) : el('p', { class: 'aside' }, t('web.status.noIssues')),
      ));
      if (state.admin) {
        root.append(el('section', { class: 'status-section' }, hubMachine(info.hub, info.now)));
      } else {
        root.append(
          el('section', { class: 'status-section' }, el('h3', {}, t('web.nodes.title')),
            nodes.length ? machines(nodes, info.now) : el('p', { class: 'empty' }, t('web.nodes.noneYours'))),
          el('section', { class: 'status-section' },
            el('div', { class: 'section-head' },
              el('h3', {}, t('web.channels.title')),
              el('button', { type: 'button', class: 'ghost', 'data-status-control': 'channels', on: { click: () => actions.channels() } }, t('web.status.configureChannels')),
            ),
            info.channels_available ? el('div', {},
              active.length ? el('div', { class: 'metric-grid' }, active.map(channel)) : el('p', { class: 'aside' }, t('web.status.noActiveChannels')),
              inactive.length ? el('div', { class: 'status-inactive' }, disclosure('inactive-channels', t('web.status.inactiveChannels', { count: inactive.length }),
                el('div', { class: 'metric-grid' }, inactive.map(channel)))) : null,
            ) : el('p', { class: 'aside' }, t('web.channels.unavailable')),
          ),
        );
      }
      if (state.admin || state.target !== null) {
        const select = el('select', {
          'aria-label': t('web.status.machine'), 'data-status-control': 'machine',
          on: { change: (event) => { inspections.clear(); actions.select(event.target.value, state.range); } },
        }, nodes.map((node) => el('option', { value: node.name }, node.name)));
        select.value = state.target;
        const range = el('select', {
          'aria-label': t('web.status.range'), 'data-status-control': 'range',
          on: { change: (event) => { inspections.clear(); actions.select(state.target, event.target.value); } },
        }, [
          el('option', { value: '1h' }, t('web.status.hour')),
          el('option', { value: '24h' }, t('web.status.day')),
          el('option', { value: '7d' }, t('web.status.week')),
        ]);
        range.value = state.range;
        root.append(el('section', { class: 'status-section' },
          el('div', { class: 'section-head status-chart-controls' },
            el('h3', {}, t('web.status.trends')),
            state.admin ? null : el('label', {}, el('span', {}, t('web.status.machine')), select),
            el('label', {}, el('span', {}, t('web.status.range')), range),
          ),
          el('p', { class: `result ${state.historyError ? 'error' : 'info'}`, role: 'status' },
            state.historyError ? t('web.status.historyFailed') : state.historyLoading ? t('web.status.loadingHistory') : ''),
          state.historyError ? el('p', { class: 'aside' }, errorText(state.historyError.status, state.historyError.body)) : null,
          el('div', { class: 'trend-grid-layout' }, Object.keys(LABELS).map((key) => chart(state.history, key, state.admin ? '$hub' : enc(state.target)))),
        ));
      }
      if (focus) root.querySelector(`[data-status-control="${CSS.escape(focus)}"]`)?.focus({ preventScroll: true });
    }),
  };
}
