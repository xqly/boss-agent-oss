import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createMemoryStore, silentLogger } from '@boss/protocol';
import { BotApi } from './api.js';
import { UpdatePoller } from './poller.js';

/**
 * That `stop()` comes back promptly.
 *
 * The loop spends nearly all of its life inside a 45-second `getUpdates` long poll.
 * `stop()` used to flip a flag, wake the backoff sleep — which the loop was not in —
 * and then `await` the loop, so it waited out the whole poll. systemd's
 * `TimeoutStopSec=20` fired first and SIGKILLed the Daemon on **every** restart,
 * which orphans any blocked hook: precisely what `KillSignal=SIGTERM` exists to
 * avoid (ARCHITECTURE §4.5). Observed as `State 'stop-sigterm' timed out. Killing.`
 *
 * These use a fetch that never resolves, so a regression hangs the suite rather
 * than passing quietly.
 */

/** A fetch that never answers unless the caller's signal aborts it. */
function hangingFetch(): { impl: typeof fetch; calls: () => number } {
  let calls = 0;
  const impl = ((_url: string, init?: RequestInit) =>
    new Promise<Response>((_resolve, reject) => {
      calls++;
      const signal = init?.signal;
      if (signal?.aborted) {
        reject(new DOMException('Aborted', 'AbortError'));
        return;
      }
      signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
    })) as unknown as typeof fetch;
  return { impl, calls: () => calls };
}

function poller(fetchImpl: typeof fetch): UpdatePoller {
  return new UpdatePoller({
    api: new BotApi({ token: 'not-a-real-token', fetchImpl, logger: silentLogger }),
    store: createMemoryStore(),
    logger: silentLogger,
    onUpdate: () => {},
    timeoutSeconds: 45,
  });
}

describe('UpdatePoller shutdown', () => {
  it('stops without waiting out the long poll', async () => {
    const { impl, calls } = hangingFetch();
    const subject = poller(impl);
    subject.start();

    // Let the loop get as far as the in-flight request.
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(calls(), 1, 'the poller should be inside a getUpdates call');

    const startedAt = Date.now();
    await subject.stop();
    const took = Date.now() - startedAt;

    // The poll it was inside had 45 s to run and a 60 s client timeout, so anything
    // near either means stop() waited rather than cancelled.
    assert.ok(took < 2_000, `stop() took ${took}ms; it waited for the long poll instead of aborting it`);
  });

  it('does not retry the cancelled call on the way out', async () => {
    // The abort surfaces as a non-TelegramError, which the retry predicate treats as
    // retryable. Retrying would sleep out the backoff and delay shutdown again.
    const { impl, calls } = hangingFetch();
    const subject = poller(impl);
    subject.start();
    await new Promise((resolve) => setTimeout(resolve, 50));

    await subject.stop();
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(calls(), 1, 'a cancelled getUpdates must not be retried');
  });

  it('can be restarted after a stop, so the abort is not one-shot', async () => {
    const { impl, calls } = hangingFetch();
    const subject = poller(impl);
    subject.start();
    await new Promise((resolve) => setTimeout(resolve, 50));
    await subject.stop();
    assert.equal(calls(), 1);

    subject.start();
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(calls(), 2, 'a restarted poller must poll again, not sit on an aborted signal');
    const startedAt = Date.now();
    await subject.stop();
    assert.ok(Date.now() - startedAt < 2_000, 'the second stop must cancel too');
  });
});
