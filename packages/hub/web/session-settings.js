import { modelChoices, OTHER_MODEL, agentModelOption, reasoningEfforts, reasoningLabel, modeLabel, sessionRuntimeState, conversationMode, canContinue } from './logic.js';
import { setChoices } from './choices.js';
import { reveal } from './threads.js';

/**
 * Model, effort and permissions beside the next message mode, in the composer. These
 * choices are a message draft. Only the composer's submit sends them.
 */
export function createSettingsEditor({ root, api, t, context, saved, changed, missing = t, brief = () => false }) {
  const document = root.ownerDocument;
  let owner = null;
  let generation = 0;
  let snapshot = null;
  let loading = false;
  let error = '';
  const find = (id) => root.querySelector(`#task-settings-${id}`);
  function fill(select, choices, value) {
    const options = choices.map(([id, label]) => Object.assign(document.createElement('option'), { value: id, textContent: label }));
    setChoices(select, options, choices.some(([id]) => id === value) ? value : '');
  }
  /** The row that keeps what the conversation has, '', in the place of that very choice, which would say it twice, or else first. */
  const among = (has, label, choices) => (choices.some(([id]) => id === has)
    ? choices.map(([id, name]) => (id === has ? ['', label] : [id, name]))
    : [['', label], ...choices]);
  /** Another task starts over: nothing loaded, nothing failed, no answer for the last one. */
  function follow(task) {
    if (owner !== task) { owner = task; ++generation; snapshot = null; loading = false; error = ''; }
  }
  function render() {
    const { task, session, online } = context();
    follow(task);
    const shown = !!session && session.origin === 'daemon' && canContinue(session) && !session.plan_confirmation;
    const supported = !!(task?.settingsSupported && task?.promptSettings);
    // Before the task's history arrives, nothing says whether the Node can take them.
    const answered = typeof task?.promptSettings === 'boolean';
    find('panel').hidden = !shown || !supported;
    // The mode's own note already says when a Turn keeps both from changing.
    find('result').textContent = !shown || !answered ? '' : !supported ? missing('settings.unsupported') : error ? t(error) : '';
    find('result').hidden = !find('result').textContent;
    if (!shown || !supported) return;
    // In sight from the start, so the choices load at once. A failure waits for Refresh:
    // every request has the Node start the agent to list its models.
    if (online && !snapshot && !loading && !error) { void load(); return; }
    const idle = ['settled', 'exited'].includes(sessionRuntimeState(session)) && !session.parked_on?.length;
    const busy = !snapshot || !idle || loading || !online || task.sending || !!task.pending;
    for (const field of ['model', 'model-id', 'effort', 'mode']) find(field).disabled = busy;
    find('refresh').disabled = loading || !online;
    find('refresh').title = t('settings.refresh');
    // Until the choices arrive, each field shows only what the conversation has now.
    const draft = snapshot ? task.settingsDraft ?? {} : {};
    const current = session.configured_model ?? snapshot?.session.configured_model;
    const known = snapshot ? modelChoices(snapshot.options, null, brief() ? draft.model : null).filter((entry) => entry.value).map((entry) => [entry.value, entry.label]) : [];
    const model = draft.model ? known.some(([id]) => id === draft.model) ? draft.model : OTHER_MODEL : '';
    // A chip shows what it has now; Keep stands in only where the Node has not said.
    const keep = (value) => value || t('settings.keep');
    fill(find('model'), among(current, keep(current), known), model);
    find('model-id').hidden = model !== OTHER_MODEL;
    if (model === OTHER_MODEL && document.activeElement !== find('model-id')) find('model-id').value = draft.model === OTHER_MODEL ? '' : draft.model;
    const selectedModel = model === OTHER_MODEL ? draft.model : model || current;
    const native = agentModelOption(snapshot?.options, selectedModel);
    const efforts = snapshot ? reasoningEfforts(snapshot.options, selectedModel) : [];
    const inherited = session.reasoning_effort;
    const fallback = native && native.reasoning_efforts_known !== false && inherited && !efforts.includes(inherited);
    const effortDefault = fallback ? native.default_reasoning_effort ? t('web.newTask.effortDefault', { effort: reasoningLabel(native.default_reasoning_effort) }) : t('common.mode.default') : keep(inherited && reasoningLabel(inherited));
    const choices = draft.reasoning_effort && !efforts.includes(draft.reasoning_effort) ? [...efforts, draft.reasoning_effort] : efforts;
    // With another model chosen, '' may come to mean that model's own default: the present effort is then offered by name too.
    fill(find('effort'), among(draft.model ? null : inherited, effortDefault, choices.map((effort) => [effort, reasoningLabel(effort)])), draft.reasoning_effort);
    const modes = (snapshot?.modes ?? []).filter((mode) => session.agent !== 'claude' || mode !== 'plan');
    fill(find('mode'), among(session.mode, keep(session.mode && modeLabel(session.agent, session.mode)), modes.map((mode) => [mode, modeLabel(session.agent, mode)])), draft.mode);
    if (session.agent === 'claude' && (task.nextMode ?? conversationMode(session)) === 'plan') find('mode').disabled = true;
  }
  async function load() {
    const { task } = context();
    follow(task);
    if (!task?.settingsSupported || !task.promptSettings || loading) return;
    const request = ++generation;
    loading = true; error = ''; render();
    const result = await api('GET', `/api/v1/nodes/${encodeURIComponent(task.node)}/sessions/${encodeURIComponent(task.session_id)}/settings`);
    if (request !== generation || context().task !== task) return;
    loading = false;
    if (result.status !== 200) error = result.body?.error?.key || 'web.task.settingsFailed';
    else snapshot = result.body;
    render();
  }
  find('refresh').addEventListener('click', () => void load());
  function edit() {
    const { task } = context();
    if (!task || task !== owner || !snapshot) return;
    const model = find('model').value;
    error = '';
    task.settingsDraft = {
      ...(model ? { model: model === OTHER_MODEL ? find('model-id').value.trim() || OTHER_MODEL : model } : {}),
      ...(find('effort').value ? { reasoning_effort: find('effort').value } : {}),
      ...(find('mode').value ? { mode: find('mode').value } : {}),
    };
    render(); changed();
  }
  find('model').addEventListener('change', () => { find('effort').value = ''; edit(); });
  find('model-id').addEventListener('input', edit);
  for (const field of ['effort', 'mode']) find(field).addEventListener('change', edit);
  return {
    render,
    selection() {
      const { task, session } = context();
      const draft = { ...task?.settingsDraft };
      if (draft.model === OTHER_MODEL) { error = 'settings.invalid'; render(); find('model-id').focus({ preventScroll: true }); reveal(find('model-id')); return null; }
      if (session?.agent === 'claude' && (task.nextMode ?? conversationMode(session)) === 'plan') delete draft.mode;
      return draft;
    },
    receive(node, event) {
      const { task } = context();
      if (event.type !== 'session.settings.updated' || !task || task.node !== node || task.session_id !== event.session_id) return;
      if (event.settings.revision < (context().session?.settings_revision ?? 0)) return;
      if (owner === task && snapshot) snapshot = { ...event.settings, options: snapshot.options };
      saved(event.settings);
    },
  };
}
