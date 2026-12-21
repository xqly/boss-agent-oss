import assert from 'node:assert/strict';
import { it } from 'node:test';

const logic: any = await import(new URL('../web/logic.js', import.meta.url).href);

/** The release HQ offers, and a release app as it says of itself (ADR-0048). */
const offer = { code: 45, name: '0.45' };
const release = (code: number) => ({ code, name: `0.${code}`, updates: true });

it('offers the Android app\'s update only inside a release app older than what HQ offers', () => {
  // A browser, or an app too old to say: HQ's package to install, and no Update button.
  const browser = logic.appUpdateView(null, offer, null);
  assert.deepEqual([browser.row, browser.update], ['download', false]);
  assert.equal(logic.appUpdateView(release(41), offer, null).update, true);
  assert.equal(logic.appUpdateView(release(45), offer, null).update, false);
  // A debug build is another app beside the release one: HQ's package is not its own.
  assert.equal(logic.appUpdateView({ ...release(41), updates: false }, offer, null).update, false);
});

it('keeps the Update button while an update runs, and says why one failed', () => {
  const running = logic.appUpdateView(release(41), offer, { step: 'installing' });
  assert.deepEqual([running.update, running.underway, running.label], [true, true, 'installing']);
  const failed = logic.appUpdateView(release(41), offer, { step: 'failed', reason: 'signature' });
  assert.deepEqual([failed.label, failed.error], ['retry', 'signature']);
  assert.equal(logic.appUpdateView(release(41), offer, { step: 'failed', reason: 'unheard-of' }).error, 'install');
});
