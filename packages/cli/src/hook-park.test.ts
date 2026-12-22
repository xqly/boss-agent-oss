import { AGENT_MODES } from './start.js';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { command, createLinkPair, createLogger, type ControlEvent } from '@boss/protocol';
import { Daemon, agentBinFor, validateConfig } from '@boss/daemon';
import { createClaudeAdapterFactory } from '@boss/agent-claude';
import { claudeSandbox, inClaudeSandbox } from './claude-sandbox.js';
import { buildHookCommand } from './hook-command.js';

/**
 * How long can an Approval actually park?
 *
 * The product's headline claim is that it parks indefinitely — "for minutes or
 * overnight" — and ADR-0004 rests on it. docs/research verified "no enforced
 * default timeout" by sleeping a hook for **400 s**.
 *
 * Then a real Approval, parked against a real bot on 2026-09-27, died at
 * **599.4 s** with `abstain_socket_closed` — "hook socket closed before a
 * decision". Nothing on our side can explain it: `approvalHardCapMs` was null,
 * `orphan-watch` has no timer, and we set no `timeout` on the hook object. That
 * points at a cap in Claude Code somewhere between 400 s and 600 s, which the
 * 400 s experiment could not have reached.
 *
 * This holds a hook parked and *never answers*, to find out. It fails if the
 * hook dies before the floor, and the failure message carries the measured
 * death time — which is the number that decides whether README and ADR-0004 are
 * telling the truth about daemon-origin Sessions.
 *
 *     BOSS_PARK=1 node scripts/test.mjs packages/cli/dist/hook-park.test.js
 *
 * Skipped by default: it spends real tokens and, by design, takes a long time.
 *     BOSS_PARK_FLOOR_S   how long the hook must survive (default 900 = 15 min)
 *     BOSS_PARK_CEILING_S when to stop waiting and call it uncapped (default floor + 120)
 */

const ENABLED = process.env.BOSS_PARK === '1';
const FLOOR_S = Number(process.env.BOSS_PARK_FLOOR_S ?? 900);
const CEILING_S = Number(process.env.BOSS_PARK_CEILING_S ?? FLOOR_S + 120);

describe('how long an Approval can park before something kills the hook', { skip: !ENABLED }, () => {
  it(
    `keeps a hook parked past ${FLOOR_S}s with nobody answering`,
    { timeout: (CEILING_S + 180) * 1_000 },
    async () => {
      const home = mkdtempSync(join(tmpdir(), 'boss-park-'));
      const workdir = mkdtempSync(join(tmpdir(), 'boss-park-work-'));
      const config = validateConfig(
        {
          socketPath: join(home, 'daemon.sock'),
          databasePath: join(home, 'boss.db'),
          auditLogPath: join(home, 'hook-audit.log'),
          logLevel: process.env.BOSS_PARK_DEBUG ? 'debug' : 'warn',
          // Null is the point: no cap of our own, so anything that kills the hook
          // is not us.
          approvalHardCapMs: null,
          agent: { kind: 'claude', bin: process.env.BOSS_PARK_BIN ?? 'claude' },
          projects: [{ name: 'park', cwd: workdir }],
          connector: { kind: 'none' },
        },
        {},
      );

      const logger = createLogger({ level: config.logLevel, json: false, component: 'park' });
      const { daemon: daemonSide, upstream } = createLinkPair();
      const events: Array<{ at: number; event: ControlEvent }> = [];

      // Deliberately never decides. That is the experiment.
      upstream.onMessage((controlEvent) => {
        events.push({ at: Date.now(), event: controlEvent });
        if (controlEvent.type === 'approval.requested' || controlEvent.type === 'approval.decided') {
          logger.info(`← ${controlEvent.type}`, { approval_id: controlEvent.approval_id });
        }
      });

      const daemon = new Daemon({
        config,
        logger,
        createAdapter: inClaudeSandbox(createClaudeAdapterFactory({ bin: agentBinFor(config, 'claude'), runtimeDir: join(home, 'pty') }), claudeSandbox(home, [workdir])),
        link: daemonSide,
        hookCommand: buildHookCommand({ socketPath: config.socketPath, auditPath: config.auditLogPath }),
        modes: AGENT_MODES,
        tickMs: 1_000,
      });

      await daemon.start();
      try {
        upstream.send(
          command({
            type: 'session.create',
            session_id: 's_park000001',
            project: 'park',
            mode: 'acceptEdits',
            prompt: `Run exactly this shell command and nothing else: node -e 'console.log("PARKED_LONG_ENOUGH")'`,
            request_id: null,
          }),
        );

        const requested = await until(
          () => events.find((entry) => entry.event.type === 'approval.requested'),
          'the Approval to be raised',
          180_000,
        );
        assert.ok(requested, 'no Approval was raised — is Claude Code\'s own mode one that asks? (ARCHITECTURE §4.1)');
        const parkedAt = requested.at;
        logger.info('parked; now waiting without answering', { floor_s: FLOOR_S, ceiling_s: CEILING_S });

        // Wait for something to kill it, or for the ceiling to pass.
        const died = await until(
          () => {
            const gone = events.find(
              (entry) => entry.event.type === 'approval.decided' || entry.event.type === 'session.exited',
            );
            if (gone) return gone;
            return Date.now() - parkedAt >= CEILING_S * 1_000 ? null : undefined;
          },
          'the hook to die or the ceiling to pass',
          (CEILING_S + 60) * 1_000,
        );

        if (died === null) {
          logger.info(`still parked after ${CEILING_S}s — no cap found up to here`);
          return;
        }

        const heldMs = died.at - parkedAt;
        const outcome = died.event.type === 'approval.decided' ? died.event.outcome : 'session exited';
        const approvalId = requested.event.type === 'approval.requested' ? requested.event.approval_id : null;
        const audit = approvalId
          ? daemon.log
              .hookAuditFor(approvalId)
              .map((row) => `${row.phase}: ${row.detail ?? ''}`)
              .join(' | ')
          : '';

        assert.fail(
          `the hook was killed after ${(heldMs / 1_000).toFixed(1)}s (outcome "${outcome}"), ` +
            `short of the ${FLOOR_S}s an Approval is documented to survive. ` +
            `Nothing here sets a cap, so the limit is the agent's. ` +
            `README's "no timeout" and ADR-0004 do not hold for daemon-origin Sessions beyond this.` +
            (audit ? ` Audit: ${audit}` : ''),
        );
      } finally {
        await daemon.stop();
      }
    },
  );
});

/** Resolves on a value, or on `null` to mean "stop waiting, deliberately". */
function until<T>(predicate: () => T | null | undefined, what: string, timeoutMs: number): Promise<T | null> {
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + timeoutMs;
    const poll = (): void => {
      let value: T | null | undefined;
      try {
        value = predicate();
      } catch (error) {
        reject(error);
        return;
      }
      if (value !== undefined) {
        resolve(value);
        return;
      }
      if (Date.now() > deadline) {
        reject(new Error(`timed out after ${timeoutMs}ms waiting for ${what}`));
        return;
      }
      setTimeout(poll, 500);
    };
    poll();
  });
}
