import { createHash } from 'node:crypto';
import { command, newRequestId, type ControlCommand, type ControlEvent, type KeyValueStore, type SessionSettingsPatch, type SessionSettingsSnapshot, type UpstreamSideLink } from '@boss/protocol';
import type { BossTranslator, MessageKey } from '@boss/i18n';

/** Explicit conversation addressing, shared by every channel. No implicit current task. */
export class SettingsInbox {
  private waiters = new Map<string, (event: ControlEvent | null) => void>();
  private running = new Map<string, Promise<void>>();
  constructor(private readonly deps: {
    link: UpstreamSideLink;
    store: KeyValueStore;
    i18n: BossTranslator;
    say(text: string): Promise<unknown>;
    timeoutMs?: number;
  }) {}

  stop(): void { for (const resolve of [...this.waiters.values()]) resolve(null); this.waiters.clear(); }

  handle(e: ControlEvent): boolean {
    const resolve = e.type === 'command.ack' ? this.waiters.get(e.command_id)
      : 'request_id' in e && e.request_id ? this.waiters.get(e.request_id) : undefined;
    if (!resolve) return false;
    resolve(e); return true;
  }

  private wait(c: ControlCommand & { request_id: string }): Promise<ControlEvent | null> {
    return new Promise((resolve) => {
      const finish = (e: ControlEvent | null) => {
        clearTimeout(timer); this.waiters.delete(c.request_id);
        if (c.command_id) this.waiters.delete(c.command_id);
        resolve(e);
      };
      const timer = setTimeout(() => finish(null), this.deps.timeoutMs ?? 12_000);
      this.waiters.set(c.request_id, finish);
      if (c.command_id) this.waiters.set(c.command_id, finish);
      try { this.deps.link.send(c); } catch { finish(null); }
    });
  }

  private async query(id: string): Promise<SessionSettingsSnapshot | null> {
    const e = await this.wait(command({ type: 'session.settings.query', session_id: id, request_id: newRequestId() }) as ControlCommand & { request_id: string });
    if (e?.type === 'session.settings.result') return e.settings;
    await this.outcome(e); return null;
  }

  private async outcome(e: ControlEvent | null, success: MessageKey = 'settings.saved', session = ''): Promise<void> {
    const error = e?.type === 'notice' ? e : e?.type === 'command.ack' ? e.error : undefined;
    const key = error?.key && this.deps.i18n.has(error.key) ? error.key as MessageKey : error ? 'settings.failed' : e ? success : 'settings.pending';
    await this.deps.say(this.deps.i18n.t(key, { ...(error?.params ?? {}), session }));
  }

  async text(verb: string | null, argument: string, receipt = newRequestId()): Promise<boolean> {
    if (verb !== '/settings' && verb !== '/continue') return false;
    const commandId = 'settings_' + createHash('sha256').update(receipt + '\n' + verb + '\n' + argument).digest('hex');
    const previous = this.running.get(commandId);
    if (previous) { await previous; return true; }
    const task = this.run(verb, argument, commandId);
    this.running.set(commandId, task);
    try { await task; } finally { this.running.delete(commandId); }
    return true;
  }

  private async run(verb: '/settings' | '/continue', argument: string, commandId: string): Promise<void> {
    const t = this.deps.i18n.t;
    const id = /^(\S+)/.exec(argument)?.[1];
    if (!id || id.startsWith('-')) { await this.deps.say(t('settings.usage')); return; }
    const saved = this.deps.store.get('settings-request:' + commandId);
    let request: ControlCommand & { request_id: string };
    if (saved) request = JSON.parse(saved);
    else if (verb === '/continue') {
      const text = argument.slice(id.length).trim();
      if (!text) { await this.deps.say(t('settings.usage')); return; }
      request = command({ type: 'prompt.submit', command_id: commandId, session_id: id, request_id: newRequestId(), text }) as typeof request;
    } else {
      const words = argument.slice(id.length).match(/\S+/g) ?? [];
      const changes: SessionSettingsPatch = {};
      let interrupt = false;
      const flags: Record<string, keyof SessionSettingsPatch> = { '--model': 'model', '--effort': 'reasoning_effort', '--work-mode': 'work_mode', '--mode': 'mode' };
      for (let at = 0; at < words.length; at++) {
        const flag = words[at]!;
        if (flag === '--interrupt' && !interrupt) { interrupt = true; continue; }
        const field = flags[flag];
        const value = words[++at];
        if (!field || !value || value.startsWith('--') || changes[field]) { await this.deps.say(t('settings.usage')); return; }
        changes[field] = value;
      }
      const snapshot = await this.query(id);
      if (!snapshot) return;
      if (!Object.keys(changes).length) {
        const s = snapshot.session;
        const label = (key: string, value: string | null | undefined) => value && this.deps.i18n.has(key + value) ? t((key + value) as MessageKey) : value || t('common.mode.default');
        await this.deps.say(t('settings.current', { session: id, model: s.configured_model ? t('web.newTask.configuredModel', { model: s.configured_model }) : s.model || t('common.mode.default'),
          effort: label('common.reasoningEffort.', s.reasoning_effort), workMode: label(`common.workMode.${s.agent}.`, s.work_mode),
          mode: label(`common.mode.${s.agent}.`, s.mode), queued: snapshot.queued }));
        const options = snapshot.options;
        await this.deps.say(t('settings.choices', {
          models: options?.models.map((m) => `${m.id}: ${m.reasoning_efforts.join(', ') || t('web.newTask.effortUnsupported')}`).join('\n') || t('web.newTask.optionsUnavailable'),
          workModes: options?.work_modes.join(', ') || t('common.mode.default'), modes: snapshot.modes.join(', '),
        }));
        if (snapshot.operation?.phase === 'failed') await this.deps.say(t((snapshot.operation.error ?? 'settings.failed') as MessageKey));
        await this.deps.say(t('settings.usage')); return;
      }
      request = command({ type: 'session.settings.update', session_id: id, command_id: commandId, request_id: newRequestId(),
        expected_revision: snapshot.revision, changes, ...(interrupt && snapshot.active_turn_id ? { interrupt_turn_id: snapshot.active_turn_id } : {}) }) as typeof request;
    }
    // Preserve the original revision and target Turn across redelivery, not just its id.
    this.deps.store.set('settings-request:' + commandId, JSON.stringify(request));
    const e = await this.wait(request);
    await this.outcome(e, verb === '/continue' ? 'settings.continued' : 'settings.saved', id);
  }
}
