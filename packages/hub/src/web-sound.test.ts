import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { runInNewContext } from 'node:vm';
import { parseHTML } from 'linkedom';
import ts from 'typescript';
import { english } from '@boss/i18n';

const { createSoundNotifier }: any = await import(new URL('../web/sound.js', import.meta.url).href);
const logic: any = await import(new URL('../web/logic.js', import.meta.url).href);
logic.setTranslator(english);

const completed = { type: 'turn.completed', session_id: 's1', turn_id: 't1', is_error: false, interrupted: false };
const request = { type: 'approval.requested', session_id: 's1', approval_id: 'a1', kind: 'approval' };
const hello = (seq = 10, hub_epoch = 'e1') => ({ t: 'hello', hub_epoch, seq, now: 1 });
const frame = (seq: number | null, event: object, node = 'alpha', hub_epoch = 'e1') =>
  ({ t: 'event', seq, hub_epoch, node, received_at: 1, event: { ts: 1, ...event } });

/** Models an autoplay promise that can stay pending until a later user gesture. */
function audioFixture() {
  const contexts: FakeContext[] = [];
  class FakeContext {
    state = 'running';
    currentTime = 2;
    destination = {};
    holdResume = false;
    failResume = false;
    failPlay = false;
    closed = false;
    resumes = 0;
    listeners = new Set<() => void>();
    pending: Array<() => void> = [];
    notes: any[] = [];
    gains: any[] = [];
    constructor() { contexts.push(this); }
    addEventListener(_name: string, listener: () => void) { this.listeners.add(listener); }
    removeEventListener(_name: string, listener: () => void) { this.listeners.delete(listener); }
    change(state: string) {
      this.state = state;
      for (const listener of this.listeners) listener();
    }
    allow() {
      this.change('running');
      this.holdResume = false;
      for (const resolve of this.pending.splice(0)) resolve();
    }
    resume() {
      this.resumes++;
      if (this.failResume) return Promise.reject(new Error('blocked'));
      if (this.holdResume) return new Promise<void>((resolve) => this.pending.push(resolve));
      this.change('running');
      return Promise.resolve();
    }
    close() { this.closed = true; this.change('closed'); return Promise.resolve(); }
    createOscillator() {
      if (this.failPlay) throw new Error('audio device unavailable');
      const note: any = {
        frequency: { setValueAtTime(value: number) { note.hz = value; } },
        connect() {},
        disconnect() { note.disconnected = true; },
        start(at: number) { note.startAt = at; },
        stop(at?: number) { note.stopAt = at; note.stopped = true; },
        finish() { note.onended?.(); },
      };
      this.notes.push(note);
      return note;
    }
    createGain() {
      const values: number[] = [];
      const gain: any = {
        gain: { setValueAtTime(value: number) { values.push(value); }, linearRampToValueAtTime(value: number) { values.push(value); } },
        values,
        connect() {},
        disconnect() { gain.disconnected = true; },
      };
      this.gains.push(gain);
      return gain;
    }
  }
  return { contexts, FakeContext };
}

function storageFixture() {
  const saved = new Map<string, string>();
  return { saved, getItem: (key: string) => saved.get(key) ?? null, setItem: (key: string, value: string) => saved.set(key, value) };
}

function fixture(options: Record<string, unknown> = {}) {
  const audio = audioFixture();
  const storage = storageFixture();
  const sound = createSoundNotifier({ account: 'user-1', storage, AudioContext: audio.FakeContext, ...options });
  sound.handleFrame(hello());
  const enable = () => { sound.enable(); audio.contexts.at(-1)!.notes.length = 0; };
  return { sound, storage, ...audio, enable };
}

describe('web sound: events', () => {
  it('uses a single note for completion, two for failures and new requests, and stays quiet for other events', () => {
    const f = fixture();
    f.enable();
    const audio = f.contexts[0]!;
    let seq = 10;
    for (const [event, count] of [
      [completed, 1],
      [{ ...completed, is_error: true }, 2],
      [{ ...completed, is_error: true, pending_turns: 2 }, 2],
      [{ ...completed, is_error: true, interrupted: true }, 0],
      [{ ...completed, pending_turns: 1 }, 0],
      [request, 2],
      [{ type: 'plan.ready', plan: { plan_id: 'plan-one' } }, 2],
      [{ ...completed, plan_ready: true }, 0],
      [{ type: 'plan.updated', plan: { state: 'editing' } }, 0],
      [{ ...request, kind: 'clarification', approval_id: 'question' }, 2],
      [{ ...request, kind: 'elicitation', approval_id: 'form' }, 2],
      [{ type: 'approval.reminder', approval_id: 'a1' }, 0],
      [{ type: 'approval.decided', approval_id: 'a1' }, 0],
      [{ type: 'turn.output', session_id: 's1', text: 'Working' }, 0],
      [{ type: 'session.exited', session_id: 's1', reason: 'ended' }, 0],
      [{ type: 'notice', level: 'error', text: 'An unrelated notice' }, 0],
    ] as const) {
      const before = audio.notes.length;
      f.sound.handleFrame(frame(++seq, event));
      assert.equal(audio.notes.length - before, count, JSON.stringify(event));
    }
    const before = audio.notes.length;
    f.sound.handleFrame({ ...frame(seq + 1, completed), category: 'progress' });
    assert.equal(audio.notes.length, before, 'an intern that only reports in finished nothing');
    assert.equal(f.contexts.length, 1, 'events reuse one context');
    for (const note of audio.notes) assert.ok(note.stopAt - note.startAt < 1);
    for (const gain of audio.gains) assert.ok(Math.max(...gain.values) < 0.2, 'short sounds use a low gain');
    f.sound.dispose();
  });

  it('normalizes terminal and older Node results without sounding state-only settlements', () => {
    const f = fixture({ sessionOrigin: (_node: string, id: string) => id === 'managed' ? 'daemon' : 'terminal' });
    f.enable();
    const audio = f.contexts[0]!;
    let seq = 10;
    for (const [event, count] of [
      [{ type: 'session.settled', session_id: 'terminal', completion: true }, 1],
      [{ type: 'session.settled', session_id: 'terminal', completion: true, outcome: 'failed' }, 2],
      [{ type: 'session.settled', session_id: 'terminal', completion: true, outcome: 'interrupted' }, 0],
      [{ type: 'session.settled', session_id: 'terminal', completion: false }, 0],
      [{ type: 'session.settled', session_id: 'terminal' }, 1],
      [{ type: 'session.settled', session_id: 'managed' }, 0],
      [{ type: 'session.settled', session_id: 'managed', completion: true }, 1],
    ] as const) {
      const before = audio.notes.length;
      f.sound.handleFrame(frame(++seq, event));
      assert.equal(audio.notes.length - before, count, JSON.stringify(event));
    }
    f.sound.dispose();
  });

  it('suppresses replay and duplicates across reconnects, resync and Hub epochs', () => {
    const f = fixture();
    f.enable();
    const audio = f.contexts[0]!;
    f.sound.handleFrame(frame(2, completed));
    f.sound.handleFrame(frame(3, request));
    f.sound.handleFrame(frame(null, completed));
    f.sound.handleFrame({ t: 'node.status', seq: 11, hub_epoch: 'e1', online: true });
    f.sound.handleFrame(frame(11, { ...request, approval_id: 'fresh' }));
    f.sound.handleFrame(frame(11, { ...request, approval_id: 'fresh' }));
    f.sound.handleFrame(frame(12, { ...request, approval_id: 'fresh' }));
    f.sound.handleFrame(frame(13, request));
    assert.equal(audio.notes.length, 2, 'one live new request; replayed requests stay known');
    f.sound.handleFrame(frame(14, { ...request, approval_id: 'fresh' }, 'beta'));
    assert.equal(audio.notes.length, 4, 'approval IDs are scoped to their Node');
    f.sound.handleFrame(hello(20));
    f.sound.handleFrame(frame(19, completed));
    f.sound.handleFrame(frame(21, completed));
    f.sound.handleFrame({ t: 'resync', seq: 30, hub_epoch: 'e2' });
    f.sound.handleFrame(frame(29, completed, 'alpha', 'e2'));
    f.sound.handleFrame(frame(31, { ...request, approval_id: 'fresh' }, 'alpha', 'e2'));
    f.sound.handleFrame(frame(32, completed, 'alpha', 'e2'));
    f.sound.handleFrame(frame(33, completed, 'alpha', 'e1'));
    assert.equal(audio.notes.length, 6, 'only new completions after each connection boundary sound');
    f.sound.dispose();
  });
});

describe('web sound: playback and preference', () => {
  it('defaults off, previews enabling, stops on mute and keeps separate choices for accounts and Hubs', () => {
    const f = fixture();
    f.sound.restore();
    f.sound.handleFrame(frame(11, completed));
    assert.equal(f.sound.status, 'off');
    assert.equal(f.contexts.length, 0);
    f.sound.enable();
    const audio = f.contexts[0]!;
    assert.equal(audio.notes.length, 1, 'enable immediately previews');
    assert.equal(f.sound.status, 'on');
    f.sound.disable();
    assert.equal(f.sound.status, 'off');
    assert.equal(audio.closed, true);
    assert.equal(audio.notes[0].disconnected, true);
    f.sound.handleFrame(frame(12, completed));
    assert.equal(audio.notes.length, 1);
    f.sound.enable();
    const reloaded = createSoundNotifier({ account: 'user-1', storage: f.storage, AudioContext: f.FakeContext });
    const other = createSoundNotifier({ account: 'user-2', storage: f.storage, AudioContext: f.FakeContext });
    const otherHub = createSoundNotifier({ account: 'user-1', storage: storageFixture(), AudioContext: f.FakeContext });
    assert.equal(reloaded.status, 'blocked', 'saved on preference still needs an audio context');
    reloaded.restore();
    assert.equal(reloaded.status, 'on');
    assert.equal(f.contexts.at(-1)!.notes.length, 0, 'restoring a preference does not preview or replay');
    assert.equal(other.status, 'off');
    assert.equal(otherHub.status, 'off');
    for (const sound of [f.sound, reloaded, other, otherHub]) sound.dispose();
  });

  it('does not queue event sounds behind blocked resume promises or replay them after recovery', async () => {
    const audio = audioFixture();
    const storage = storageFixture();
    storage.setItem('boss.hub.sound.user-1', 'on');
    class BlockedContext extends audio.FakeContext {
      constructor() { super(); this.state = 'suspended'; this.holdResume = true; }
    }
    const sound = createSoundNotifier({ account: 'user-1', storage, AudioContext: BlockedContext });
    sound.handleFrame(hello());
    sound.restore();
    const context = audio.contexts[0]!;
    sound.handleFrame(frame(11, completed));
    sound.handleFrame(frame(12, request));
    assert.equal(sound.status, 'blocked');
    context.allow();
    await Promise.resolve();
    assert.equal(context.notes.length, 0, 'events missed while blocked are discarded');
    sound.handleFrame(frame(13, request));
    assert.equal(context.notes.length, 0, 'the same request is not announced later');
    sound.handleFrame(frame(14, completed));
    assert.equal(context.notes.length, 1);
    context.holdResume = true;
    context.change('interrupted');
    sound.handleFrame(frame(15, { ...request, approval_id: 'during-interruption' }));
    context.allow();
    await Promise.resolve();
    assert.equal(context.notes.length, 1, 'recovery from interruption also stays quiet');
    sound.handleFrame(frame(16, { ...request, approval_id: 'after-interruption' }));
    assert.equal(context.notes.length, 3);
    sound.dispose();
  });

  it('isolates missing audio support, inaccessible storage and audio device failures', async () => {
    const unsupported = fixture({ AudioContext: undefined });
    assert.equal(unsupported.sound.status, 'unavailable');
    assert.doesNotThrow(() => unsupported.sound.enable());
    const f = fixture({ storage: { getItem() { throw new Error('private'); }, setItem() { throw new Error('private'); } } });
    f.sound.enable();
    const audio = f.contexts[0]!;
    audio.failResume = true;
    audio.change('suspended');
    f.sound.restore();
    await Promise.resolve();
    assert.equal(f.sound.status, 'blocked');
    audio.failResume = false;
    f.sound.restore();
    await Promise.resolve();
    assert.equal(f.sound.status, 'on');
    audio.failPlay = true;
    assert.doesNotThrow(() => f.sound.handleFrame(frame(11, completed)));
    assert.equal(f.sound.status, 'blocked');
    assert.equal(audio.closed, true);
    f.sound.enable();
    assert.equal(f.contexts[1]!.notes.length, 1, 'the control can recover with a fresh context');
    f.sound.dispose();
    unsupported.sound.dispose();
    class FailingContext { constructor() { throw new Error('context limit'); } }
    const broken = fixture({ AudioContext: FailingContext });
    assert.doesNotThrow(() => broken.sound.enable());
    assert.equal(broken.sound.status, 'blocked');
    broken.sound.dispose();
  });
});

describe('web sound: page integration', () => {
  it('wires the real stream and button across Node filters, views, translations and page lifecycle', () => {
    const { document, window } = parseHTML(readFileSync(new URL('../web/index.html', import.meta.url), 'utf8'));
    const audio = audioFixture();
    const storage = storageFixture();
    const source = ts.createSourceFile('app.js', readFileSync(new URL('../web/app.js', import.meta.url), 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
    const names = ['onFrame', 'startSound', 'renderSound', 'restoreSound'];
    const functions = source.statements.filter((s) => ts.isFunctionDeclaration(s) && names.includes(s.name!.text));
    const bindings = source.statements.filter((s) => ts.isExpressionStatement(s)
      && /^(?:\$\('sound-(?:toggle|resume)'\)\.addEventListener|addEventListener\('page(?:hide|show)')/.test(s.getText(source)));
    const $ = (id: string): any => document.getElementById(id);
    const state = { me: { id: 'user-1', role: 'user' }, hubPermissionRequest: 0, sound: null, resume: null, cards: new Map(),
      selected: 'beta', task: { node: 'beta', session_id: 'another' }, sessions: [], activity: new Map() };
    const page = runInNewContext(`
      ${functions.map((s) => s.getText(source)).join('\n')}
      ${bindings.map((s) => s.getText(source)).join('\n')}
      ({ startSound, onFrame, renderSound, restoreSound });
    `, {
      ...logic, state, $, addEventListener: window.addEventListener.bind(window),
      createSoundNotifier: (options: object) => createSoundNotifier({ ...options, AudioContext: audio.FakeContext, storage }),
      renderLink() {}, scheduleCatchUp() {}, scheduleFeed() {}, returned() {}, addToFeed() {}, scheduleRefresh() {}, refreshAll() {}, onTaskEvent() {},
      statusReader: { close() {}, open() {} },
      rememberTaskReading() {},
      hubUpdates: { close() {}, open() {} }, renderHubUpdate() {}, refreshHubPermission() {},
      pageFreshness: { check: async () => {} }, LOSS_SEEN: 2_000,
    });
    page.startSound();
    page.onFrame(hello());
    $('sound-toggle').click();
    assert.equal($('sound-label').textContent, english.t('web.sound.disable'));
    assert.equal($('sound-toggle').getAttribute('aria-pressed'), 'true');
    const context = audio.contexts[0]!;
    page.onFrame(frame(11, request, 'alpha'));
    assert.equal(context.notes.length, 3, 'preview plus request from a filtered-out Node');
    $('sound-toggle').click();
    assert.equal($('sound-label').textContent, english.t('web.sound.enable'));
    $('sound-toggle').click();
    const next = audio.contexts[1]!;
    next.change('interrupted');
    next.holdResume = true;
    assert.equal($('sound-resume').hidden, false);
    assert.equal($('sound-toggle').getAttribute('aria-pressed'), 'true');
    const restores = next.resumes;
    page.restoreSound({ isTrusted: true, target: $('sound-toggle') });
    page.restoreSound({ isTrusted: true, target: $('sound-resume') });
    assert.equal(next.resumes, restores, 'the toggle never restores before handling its own click');
    page.restoreSound({ isTrusted: false, target: $('task-text') });
    assert.equal(next.resumes, restores);
    page.restoreSound({ isTrusted: true, target: $('task-text') });
    assert.equal(next.resumes, restores + 1);
    $('sound-resume').click();
    assert.equal(next.resumes, restores + 2, 'the recovery control resumes inside its own gesture');
    $('sound-toggle').click();
    assert.equal($('sound-resume').hidden, true, 'even blocked sound can be muted in one click');
    assert.equal($('sound-toggle').getAttribute('aria-pressed'), 'false');
    $('sound-toggle').click();
    window.dispatchEvent(new window.Event('pagehide'));
    assert.equal(next.closed, true);
    const show = new window.Event('pageshow');
    Object.assign(show, { persisted: true });
    window.dispatchEvent(show);
    assert.equal(audio.contexts.length, 4, 'returning from page cache restores the saved choice');
    page.onFrame(frame(12, completed));
    assert.equal(audio.contexts[3]!.notes.length, 1, 'the resumed page still handles live frames');
    window.dispatchEvent(new window.Event('pagehide'));
  });
});
