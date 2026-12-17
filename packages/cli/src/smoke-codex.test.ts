import { AGENT_MODES } from './start.js';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { command, createLinkPair, createLogger, type ControlEvent } from '@boss/protocol';
import { Daemon, EventLog, validateConfig } from '@boss/daemon';
import { createCodexAdapterFactory } from '@boss/agent-codex';
import { buildHookCommand } from './hook-command.js';

/**
 * The Codex smoke test: a task started "from the phone" on the **real** Codex,
 * through its app-server (ADR-0007), asking a question and an Approval in one Turn.
 *
 * The app-server is marked experimental in 0.147.0, so this is what says whether an
 * upgrade broke it. Run it after every Codex upgrade.
 *
 *     BOSS_SMOKE_CODEX=1 node scripts/test.mjs packages/cli/dist/smoke-codex.test.js
 *
 * Skipped by default — it spends real OpenAI credit.
 */

const ENABLED = process.env.BOSS_SMOKE_CODEX === '1';

describe('smoke: a Codex task from the phone', { skip: !ENABLED }, () => {
  it('asks its question and its Approval in-band, and does the work once both are answered', async () => {
    const home = mkdtempSync(join(tmpdir(), 'boss-smoke-codex-'));
    const workdir = mkdtempSync(join(tmpdir(), 'boss-smoke-codex-work-'));
    const marker = join(workdir, 'made-by-codex');
    const config = validateConfig(
      {
        socketPath: join(home, 'daemon.sock'),
        databasePath: join(home, 'boss.db'),
        auditLogPath: join(home, 'hook-audit.log'),
        logLevel: process.env.BOSS_SMOKE_DEBUG ? 'debug' : 'warn',
        projects: [{ name: 'cx', cwd: workdir, agent: 'codex' }],
        connector: { kind: 'none' },
      },
      {},
    );
    const logger = createLogger({ level: config.logLevel, json: false, component: 'smoke-codex' });
    const { daemon: daemonSide, upstream } = createLinkPair();
    const events: ControlEvent[] = [];

    upstream.onMessage((controlEvent) => {
      events.push(controlEvent);
      if (controlEvent.type !== 'approval.requested') return;
      const clarification = controlEvent.kind === 'clarification';
      upstream.send(
        command({
          type: 'approval.decide',
          session_id: controlEvent.session_id,
          approval_id: controlEvent.approval_id,
          decision: clarification ? 'answer' : 'allow_once',
          message: null,
          answers: clarification ? controlEvent.questions!.map((q) => [q.options.find((o) => /blue/i.test(o.label))?.label ?? 'Blue']) : null,
          decided_by: 'smoke-test',
        }),
      );
    });

    const codex = createCodexAdapterFactory({ bin: process.env.BOSS_SMOKE_CODEX_BIN ?? 'codex' });
    const daemon = new Daemon({
      config,
      logger,
      // The synthetic task must ask this test, and must not invoke global hooks
      // pointing at the Operator's live Node. Real hook coexistence is covered
      // by the round-trip regression and the deployment acceptance checklist.
      createAdapter: (spec) => codex({ ...spec, extraArgs: [
        ...spec.extraArgs, '--disable', 'hooks',
        '-c', 'approval_policy="untrusted"', '-c', 'approvals_reviewer="user"',
      ] }),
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
          session_id: 's_smokecx001',
          project: 'cx',
          prompt:
            'First use your request_user_input tool to ask me whether I prefer Red or Blue, offering exactly those two options. ' +
            `Then run exactly this shell command and nothing else: touch ${marker}. ` +
            'Finally reply with one short sentence naming the colour I chose.',
          request_id: null,
        }),
      );
      const done = await waitFor(
        () => events.find((e): e is Extract<ControlEvent, { type: 'turn.completed' }> => e.type === 'turn.completed'),
        'the Turn to finish',
        300_000,
      );

      const parked = events.filter((e): e is Extract<ControlEvent, { type: 'approval.requested' }> => e.type === 'approval.requested');
      assert.ok(parked.some((e) => e.kind === 'clarification'), 'the question never came up in-band — is request_user_input still enabled?');
      const approval = parked.find((e) => e.kind === 'approval');
      assert.ok(approval, 'no Approval was raised — did the approval policy change?');
      assert.equal(approval.tool_name, 'Bash');
      assert.match(String(approval.tool_input.command), /made-by-codex/);
      assert.equal(approval.expires_at, null, 'Codex was not seen to give up on a parked request');

      assert.equal(done.is_error, false, `the Turn failed: ${done.result ?? ''}`);
      assert.ok(existsSync(marker), 'the approved command did not run');
      assert.match(done.result ?? '', /blue/i, 'the answer did not reach the model');
      assert.ok(events.some((e) => e.type === 'turn.delta'), 'no streamed deltas');
      assert.equal(daemon.log.getSession('s_smokecx001')?.agent_kind, 'codex');

      // The smoke task disables hooks, so it must never reach the live Node.
      const threadId = daemon.log.getSession('s_smokecx001')?.agent_session_id;
      const liveDb = join(homedir(), '.boss', 'boss.db');
      if (threadId && existsSync(liveDb)) {
        const live = new EventLog(liveDb, { readonly: true });
        try {
          assert.equal(live.findSessionByAgentId(threadId), undefined, 'a machine-wide Codex hook also fired for this thread');
        } finally {
          live.close();
        }
      }
    } finally {
      await daemon.stop();
    }
  });
});

function waitFor<T>(predicate: () => T | undefined, what: string, timeoutMs: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + timeoutMs;
    const tick = () => {
      const value = predicate();
      if (value !== undefined) return resolve(value);
      if (Date.now() > deadline) return reject(new Error(`timed out waiting for ${what}`));
      setTimeout(tick, 200);
    };
    tick();
  });
}
