/** Short, local sounds for live events; replay and inventory are never audible. */
import { turnCompletion } from './logic.js';

const APPROVAL_LIMIT = 1000;

/** Browser storage already separates Hubs by origin; accounts keep separate choices. */
export function createSoundNotifier({
  account,
  storage,
  AudioContext = globalThis.AudioContext ?? globalThis.webkitAudioContext,
  sessionOrigin = () => null,
  /** Whether the User hid this category from Activity, which keeps it quiet too (ADR-0044). */
  hidden = () => false,
  onChange = () => {},
}) {
  const preferenceKey = `boss.hub.sound.${account}`;
  let enabled = false;
  try {
    storage ??= globalThis.localStorage;
    enabled = storage?.getItem(preferenceKey) === 'on';
  } catch { /* A private browser can refuse persistence; the page still works. */ }
  let context = null;
  let disposed = false;
  let revision = 0;
  let epoch = null;
  let through = 0;
  const approvals = new Set();
  const playing = new Map();

  const notify = () => { if (!disposed) onChange(); };
  const status = () => typeof AudioContext !== 'function' ? 'unavailable'
    : !enabled || disposed ? 'off' : context?.state === 'running' ? 'on' : 'blocked';

  function save() {
    try { storage?.setItem(preferenceKey, enabled ? 'on' : 'off'); } catch { /* Keep the in-page choice. */ }
  }

  function release() {
    const audio = context;
    context = null;
    if (!audio) return;
    audio.removeEventListener('statechange', notify);
    for (const [oscillator, gain] of playing) {
      oscillator.onended = null;
      try { oscillator.stop(); } catch { /* Already ended. */ }
      oscillator.disconnect();
      gain?.disconnect();
    }
    playing.clear();
    try { void audio.close().catch(() => {}); } catch { /* Already closed. */ }
  }

  function audioContext() {
    if (context?.state === 'closed') release();
    if (!context) {
      context = new AudioContext();
      context.addEventListener('statechange', notify);
    }
    return context;
  }

  function play(kind) {
    if (status() !== 'on') return;
    try {
      const start = context.currentTime;
      const notes = kind === 'complete' ? [[660, 0]] : [[880, 0], [880, 0.22]];
      for (const [frequency, offset] of notes) {
        const oscillator = context.createOscillator();
        playing.set(oscillator, null);
        const gain = context.createGain();
        playing.set(oscillator, gain);
        oscillator.type = 'sine';
        oscillator.frequency.setValueAtTime(frequency, start + offset);
        // A short envelope keeps the tone quiet and avoids a click at either edge.
        gain.gain.setValueAtTime(0, start + offset);
        gain.gain.linearRampToValueAtTime(0.12, start + offset + 0.015);
        gain.gain.linearRampToValueAtTime(0, start + offset + 0.18);
        oscillator.connect(gain);
        gain.connect(context.destination);
        oscillator.onended = () => {
          oscillator.disconnect();
          gain.disconnect();
          playing.delete(oscillator);
        };
        oscillator.start(start + offset);
        oscillator.stop(start + offset + 0.19);
      }
    } catch {
      release();
      notify();
    }
  }

  /** Resume without queuing an event sound behind a possibly blocked promise. */
  function restore(preview = false) {
    if (!enabled || disposed || typeof AudioContext !== 'function') return;
    try {
      const audio = audioContext();
      const current = revision;
      const ready = () => {
        if (disposed || !enabled || revision !== current || context !== audio) return;
        if (preview) play('complete');
        notify();
      };
      if (audio.state === 'running') ready();
      else void audio.resume().then(ready, notify);
    } catch {
      release();
    }
    notify();
  }

  function enable() {
    if (disposed || typeof AudioContext !== 'function') return;
    revision++;
    enabled = true;
    save();
    restore(true);
  }

  function disable() {
    if (disposed) return;
    revision++;
    enabled = false;
    save();
    release();
    notify();
  }

  function handleFrame(frame) {
    if (disposed) return;
    if (frame.t === 'hello' || frame.t === 'resync') {
      epoch = frame.hub_epoch;
      through = frame.seq;
      return;
    }
    if (frame.t !== 'event' || frame.hub_epoch !== epoch || !Number.isSafeInteger(frame.seq)) return;
    const live = frame.seq > through;
    through = Math.max(through, frame.seq);
    const event = frame.event;
    let kind;
    if (event.type === 'approval.requested' || event.type === 'plan.ready') {
      const key = JSON.stringify([frame.node, event.approval_id ?? event.plan.plan_id]);
      if (approvals.has(key)) return;
      approvals.add(key);
      if (approvals.size > APPROVAL_LIMIT) approvals.delete(approvals.values().next().value);
      kind = 'attention';
    } else {
      if (event.plan_ready) return;
      const completed = turnCompletion(event, sessionOrigin(frame.node, event.session_id));
      if (!completed || completed.interrupted) return;
      if (!completed.is_error && (event.pending_turns ?? 0) > 0) return;
      kind = completed.is_error ? 'attention' : 'complete';
    }
    // An intern that only reports in, while its own work goes on, has finished nothing (ADR-0052).
    if (frame.category === 'progress' || (frame.category && hidden(frame.category))) return;
    if (live && enabled) {
      if (status() === 'on') play(kind);
      else restore();
    }
  }

  return {
    get enabled() { return enabled && !disposed; },
    get status() { return status(); },
    enable,
    disable,
    restore: () => restore(),
    handleFrame,
    dispose() {
      disposed = true;
      revision++;
      release();
      approvals.clear();
    },
  };
}
