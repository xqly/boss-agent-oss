import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { runInNewContext } from 'node:vm';

/**
 * Window's timer methods reject a plain object as their receiver. Node's timers
 * and our injected test clocks accept one, so exercise the defaults with Window's
 * receiver checks in an isolated realm.
 */
function browserLogic(): any {
  const source = readFileSync(new URL('../web/logic.js', import.meta.url), 'utf8');
  return runInNewContext(`
    'use strict';
    const scheduled = new Map();
    let nextTimer = 0;
    function checkReceiver(receiver) {
      if (receiver !== undefined && receiver !== null && receiver !== globalThis) {
        throw new TypeError('Illegal invocation');
      }
    }
    function setTimeout(callback, delay) {
      checkReceiver(this);
      const id = ++nextTimer;
      scheduled.set(id, { callback, delay });
      return id;
    }
    function clearTimeout(id) {
      checkReceiver(this);
      scheduled.delete(id);
    }
    function setInterval(callback, delay) {
      checkReceiver(this);
      const id = ++nextTimer;
      scheduled.set(id, { callback, delay });
      return id;
    }
    function clearInterval(id) {
      checkReceiver(this);
      scheduled.delete(id);
    }
    ${source.replace(/^export /gm, '')}
    ({ createChannelScanReader, createStatusReader, scheduled });
  `, {}, { filename: 'browser-logic.js' });
}

describe('web timers with browser receivers', () => {
  it('can leave the overview before a channel scan has ever been opened', () => {
    const browser = browserLogic();
    const reader = browser.createChannelScanReader(() => assert.fail('navigation must not start a scan'));
    assert.doesNotThrow(() => reader.close());
    assert.equal(browser.scheduled.size, 0);
  });

  it('starts and cancels scan polling with the default browser timers', async () => {
    const browser = browserLogic();
    const reader = browser.createChannelScanReader(async (method: string) => ({
      status: 200,
      body: { scan: { status: method === 'DELETE' ? 'cancelled' : 'waiting' } },
    }));
    await reader.open('one');
    assert.equal(browser.scheduled.size, 1);
    assert.equal([...browser.scheduled.values()][0].delay, 2_000);
    await reader.refresh();
    assert.equal(browser.scheduled.size, 1, 'refresh replaces the pending poll');
    await reader.cancel();
    assert.equal(browser.scheduled.size, 0);
    await reader.start();
    assert.equal(browser.scheduled.size, 1);
    reader.close();
    reader.close();
    assert.equal(browser.scheduled.size, 0, 'navigation and sign-out stop polling');
  });

  it('opens and leaves system status with the default browser timers', async () => {
    const browser = browserLogic();
    const reader = browser.createStatusReader(
      async () => ({ status: 200, body: { nodes: [] } }),
      () => assert.fail('an empty fleet has no machine history'),
    );
    reader.open();
    reader.open();
    await Promise.resolve();
    assert.equal(browser.scheduled.size, 1);
    assert.equal([...browser.scheduled.values()][0].delay, 60_000);
    reader.close();
    reader.close();
    assert.equal(browser.scheduled.size, 0);
    reader.open();
    await Promise.resolve();
    assert.equal(browser.scheduled.size, 1, 'status polling can restart on returning');
    reader.close();
    assert.equal(browser.scheduled.size, 0);
  });
});
