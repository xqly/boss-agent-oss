import assert from 'node:assert/strict';
import { it } from 'node:test';
import { parseHTML } from 'linkedom';

const { sendKeyAction, wireSendBoxes } = await import(new URL('../web/boxes.js', import.meta.url).href);

/**
 * The one send rule every message box follows (ADR-0040). What is guarded: a half-written
 * message reaching an intern because an input method's Enter, the other send key or a
 * phone's Enter sent it, or because Enter sent while the box's Send button was disabled.
 */

const key = (extra: Record<string, unknown>) => ({ key: 'Enter', ...extra });

it('sends with the chosen key only, never on an input method\'s Enter, and starts a line on a touch keyboard', () => {
  assert.equal(sendKeyAction(key({})), 'send');
  assert.equal(sendKeyAction(key({ shiftKey: true })), 'newline');
  assert.equal(sendKeyAction(key({ isComposing: true })), null);
  // Safari's confirming keydown comes after compositionend, with only its key code to tell.
  assert.equal(sendKeyAction(key({ keyCode: 229 })), null);
  assert.equal(sendKeyAction(key({}), { sendKey: 'mod-enter' }), 'newline');
  assert.equal(sendKeyAction(key({ metaKey: true }), { sendKey: 'mod-enter' }), 'send');
  assert.equal(sendKeyAction(key({}), { touch: true }), 'newline');
  assert.equal(sendKeyAction({ key: 'a' }), null);
});

it('submits a send box\'s form as its Send button would, and nothing while that button is disabled', () => {
  const { document, Event } = parseHTML(`<html><body>
    <form id="send"><textarea id="box" data-enter="send"></textarea><button type="submit">Send</button></form>
    <form id="edit"><textarea id="notes" data-enter="newline"></textarea><button type="submit">Save</button></form>
  </body></html>`);
  const submitted: string[] = [];
  for (const form of document.querySelectorAll('form') as any) form.requestSubmit = () => submitted.push(form.id);
  let sendKey = 'enter';
  wireSendBoxes(document, { sendKey: () => sendKey, touch: () => false });
  const press = (id: string, extra: Record<string, unknown> = {}) => {
    const event = Object.assign(new Event('keydown', { bubbles: true, cancelable: true }), { key: 'Enter', ...extra });
    document.getElementById(id)!.dispatchEvent(event);
    return event;
  };
  assert.equal(press('box').defaultPrevented, true);
  assert.deepEqual(submitted, ['send']);
  assert.equal(press('notes').defaultPrevented, false, 'Enter starts a line where words are edited');
  (document.querySelector('#send button') as any).disabled = true;
  press('box');
  assert.deepEqual(submitted, ['send'], 'a disabled Send button sends nothing');
  (document.querySelector('#send button') as any).disabled = false;
  sendKey = 'mod-enter';
  assert.equal(press('box').defaultPrevented, false);
  press('box', { ctrlKey: true });
  assert.deepEqual(submitted, ['send', 'send']);
});
