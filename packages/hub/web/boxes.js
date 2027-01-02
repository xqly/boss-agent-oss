/**
 * Every box the Boss writes in, and every key that sends, acts or composes (ADR-0040).
 *
 * A box that sends a message is marked `data-enter="send"`; the send key chosen in
 * Settings sends it. With Enter, Shift+Enter starts a line; with Ctrl+Enter (⌘+Enter on a
 * Mac), Enter and Shift+Enter start one. Ctrl/⌘+Enter sends with either. On a phone's
 * keyboard Enter always starts a line and the Send button sends. A box where words are
 * edited and then saved is marked `data-enter="newline"`, and Enter starts a line there.
 *
 * `pnpm lint` keeps Enter, key codes and composition out of every other page script, and
 * keeps out a box marked neither way (scripts/eslint-page.mjs).
 */

/** Where this browser keeps the send key. */
export const SEND_KEY_STORAGE = 'boss.hub.sendKey';
/** `enter`: Enter sends. `mod-enter`: Ctrl+Enter, or ⌘+Enter, sends. */
export const SEND_KEYS = ['enter', 'mod-enter'];
/** A keyboard drawn on a touch screen: nothing hovers, and the pointer is a finger. */
export const TOUCH_KEYBOARD = '(hover: none) and (pointer: coarse)';
/** A box grows with its words up to this share of the window, then scrolls. */
const GROW_LIMIT = 0.28;

export function readSendKey(storage) {
  try {
    const value = storage?.getItem(SEND_KEY_STORAGE);
    return SEND_KEYS.includes(value) ? value : 'enter';
  } catch {
    return 'enter';
  }
}

export function writeSendKey(storage, value) {
  try {
    if (value === 'mod-enter') storage?.setItem(SEND_KEY_STORAGE, value);
    else storage?.removeItem(SEND_KEY_STORAGE);
  } catch {
    // A refused store keeps Enter.
  }
}

export function touchKeyboard(view = globalThis) {
  return view.matchMedia?.(TOUCH_KEYBOARD).matches === true;
}

/** A keyboard with ⌘ where others have Ctrl, to name the send key as it is printed. */
export function commandKeyboard(nav = globalThis.navigator) {
  return /mac|iphone|ipad|ipod/i.test(nav?.userAgentData?.platform ?? nav?.platform ?? '');
}

/**
 * An input method is composing, or this is the key that confirms its words: Safari sends
 * that one after `compositionend`, with `isComposing` false and key code 229.
 */
export function composing(event) {
  return event.isComposing === true || event.keyCode === 229;
}

/**
 * Whether what stands in a field is what the Boss means, at its `input` and `compositionend`: not
 * while an input method spells words out in it. Android's keyboards compose every word they write
 * in a field, and spell elsewhere: there each letter counts.
 */
export function written(event, nav = globalThis.navigator) {
  return !composing(event) || /android/i.test(nav?.userAgent ?? '');
}

/** What a key does in a box marked `data-enter="send"`: `send`, `newline`, or null for any other key. */
export function sendKeyAction(event, { sendKey = 'enter', touch = false } = {}) {
  if (event.key !== 'Enter' || composing(event)) return null;
  if (event.ctrlKey || event.metaKey) return 'send';
  return touch || event.shiftKey || sendKey === 'mod-enter' ? 'newline' : 'send';
}

/** Enter that acts at once: in a one-line field, or on a control such as a panel's edge. */
export function enterPressed(event) {
  return event.key === 'Enter' && !composing(event);
}

/** Enter or Space on something drawn as a button. */
export function activates(event) {
  return (event.key === 'Enter' || event.key === ' ') && !composing(event);
}

/** Escape, unless an input method is using it, or an open list of choices, which it closes. */
export function escapePressed(event) {
  return event.key === 'Escape' && !composing(event) && event.target?.localName !== 'option';
}

const LIST_KEYS = { ArrowDown: 'down', ArrowUp: 'up', Enter: 'choose', Tab: 'tab', Escape: 'close' };

/** A key that a list of choices under a box takes, pressed alone: `down`, `up`, `choose`, `tab` or `close`. */
export function listKey(event) {
  if (composing(event) || event.shiftKey || event.ctrlKey || event.metaKey || event.altKey) return null;
  return LIST_KEYS[event.key] ?? null;
}

/**
 * Fits a box to its words where the browser cannot (no `field-sizing`), up to `limit`, a
 * share of the window: `Infinity` for a box whose words are all shown, such as a card's.
 */
export function fitToText(box, limit = GROW_LIMIT) {
  const view = box.ownerDocument?.defaultView ?? globalThis;
  if (view.CSS?.supports?.('field-sizing', 'content')) return;
  box.style.height = 'auto';
  box.style.height = `${Math.min(box.scrollHeight + 2, Math.round((view.innerHeight ?? 800) * limit))}px`;
}

/** The words of a message that did not go, put back ahead of any written since. */
export function putBack(unsent, current) {
  return current.trim() ? `${unsent}\n${current}` : unsent;
}

/** A box's unsent words, kept under `key` in this tab; empty words are not kept. */
export function keepDraft(storage, key, text) {
  try {
    if (text) storage.setItem(key, text);
    else storage.removeItem(key);
  } catch {
    // A full or refused store keeps the words on screen only.
  }
}

export function readDraft(storage, key) {
  try {
    return storage.getItem(key) ?? '';
  } catch {
    return '';
  }
}

/**
 * Wires every box marked `data-enter="send"`. The send key does what pressing the form's
 * Send button does, and nothing while that button is disabled. A click on Send leaves the
 * cursor in the box; a tap lets a phone's keyboard close over the reply.
 */
export function wireSendBoxes(doc, { sendKey = () => 'enter', touch = () => false } = {}) {
  doc.addEventListener('keydown', (event) => {
    const box = event.target;
    if (event.defaultPrevented || !box?.matches?.('textarea[data-enter="send"]')) return;
    if (sendKeyAction(event, { sendKey: sendKey(), touch: touch() }) !== 'send') return;
    event.preventDefault();
    const form = box.closest('form');
    if (!form || box.disabled || form.querySelector('button[type="submit"]')?.disabled) return;
    form.requestSubmit();
  });
  doc.addEventListener('pointerdown', (event) => {
    if (event.pointerType !== 'mouse') return;
    const form = event.target?.closest?.('button[type="submit"]')?.closest('form');
    if (form?.querySelector('textarea[data-enter="send"]')) event.preventDefault();
  });
  doc.addEventListener('input', (event) => {
    if (event.target?.matches?.('textarea[data-enter="send"]')) fitToText(event.target);
  });
}
