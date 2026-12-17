import { AGENT_MODES } from './start.js';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { command, createLinkPair, createLogger, silentLogger, type ApprovalDecision, type ControlEvent } from '@boss/protocol';
import { Daemon, validateConfig } from '@boss/daemon';
import { buildHookCommand, shellQuote } from './hook-command.js';
import { installHooks } from './hook-settings.js';

/**
 * The interactive-TTY experiment.
 *
 * Every other test in this repo drives the agent headlessly, and headless Claude
 * Code has **no approval surface**: `--permission-prompts none` means a hook that
 * abstains gets a hard deny. That left the security property this product rests on
 * unobserved, because it only exists in a real terminal — where the request has a
 * second possible answerer, the human sitting in front of it.
 *
 * Two claims are under test, both of which were previously *inferred*:
 *
 * 1. **A remote decision beats the on-screen prompt.** In a real TUI the local
 *    prompt is drawn *while* our hook is still parked, so the Operator's phone and
 *    the local human race. First responder wins, and the loser's surface is
 *    dismissed without a keystroke (ARCHITECTURE §3.2).
 * 2. **A dead hook hands the decision back to the human, not to nobody.** The hook
 *    does not fail closed (ADR-0004) and it does not fail open either. In a
 *    terminal, the prompt simply stays up and the human answers it.
 *
 * Neither claim is a documented contract — both are observed behaviour of a surface
 * Anthropic calls internal. That is exactly why this is a test and not a paragraph:
 * run it after every Claude Code upgrade, next to the smoke test.
 *
 *     BOSS_TTY=1 node scripts/test.mjs packages/cli/dist/tty.test.js
 *
 * Skipped by default: it needs `tmux`, a real terminal, and real tokens.
 *
 * A third claim — whether the ~600 s hook cap of docs/research §2.1 reaches into a
 * terminal, and what the prompt does if it does — is gated again, because answering
 * it takes eleven minutes of doing nothing:
 *
 *     BOSS_TTY=1 BOSS_TTY_PARK=1 node scripts/test.mjs packages/cli/dist/tty.test.js
 */

const ENABLED = process.env.BOSS_TTY === '1';
const PARK_ENABLED = ENABLED && process.env.BOSS_TTY_PARK === '1';
const CLAUDE_BIN = process.env.BOSS_TTY_BIN ?? 'claude';
const TMUX_BIN = process.env.BOSS_TTY_TMUX ?? 'tmux';

/**
 * How long to leave an interactive request unanswered before calling it uncapped.
 * Past the ~600 s the headless cap fires at, with room for the prompt to take a
 * while to appear.
 */
const PARK_CEILING_S = Number(process.env.BOSS_TTY_PARK_CEILING_S ?? 700);

/**
 * The TUI's own wording, which is not a contract. If this string changes the test
 * fails loudly rather than quietly passing on a prompt that never appeared — which
 * is the correct failure, since the whole test is about that prompt existing.
 */
const TUI_PROMPT = 'Do you want to proceed?';
const TUI_ALLOWED = /Allowed by PermissionRequest hook/;
const TUI_DENIED = /Denied by PermissionRequest hook/;

describe('the interactive TTY: a remote decision, and what happens when the hook dies', { skip: !ENABLED }, () => {
  it('dismisses the on-screen prompt when the Operator denies, with no keystroke', async () => {
    const tty = await harness('deny');
    const marker = join(tty.work, 'deny-me.txt');

    tty.launch(`Run exactly this shell command and nothing else: touch ${marker}`);

    const requested = await tty.waitForApprovalRequested();
    // The local prompt is up *at the same time* as our hook is parked. Both can
    // answer; nobody has yet.
    await tty.waitForPrompt();
    assert.equal(tty.hookPhases().includes('parked'), true);
    assert.equal(existsSync(marker), false);

    // Dwell, so that the dismissal below cannot be confused with the prompt never
    // having settled on screen in the first place.
    await sleep(3_000);
    assert.match(tty.screen(), new RegExp(escapeForRegExp(TUI_PROMPT)));

    tty.decide(requested, 'deny', 'not on this machine');

    // No keystroke is sent anywhere in this test — that is the claim, and it is
    // enforced structurally by never calling tty.keys().
    const dismissedInMs = await tty.waitForPromptGone();
    assert.ok(dismissedInMs < 20_000, `the prompt outlived the decision by ${dismissedInMs}ms`);

    await tty.waitForScreen(TUI_DENIED, 'the TUI to record the deny');
    assert.equal(existsSync(marker), false, 'a denied command must not run');
    assert.equal(tty.decisionFor(requested)?.outcome, 'deny');
    assert.equal(tty.hookPhases().includes('decision_emitted'), true);
  });

  it('runs the tool when the Operator allows, so the allow is not a degraded deny', async () => {
    const tty = await harness('allow');
    const marker = join(tty.work, 'allow-me.txt');

    tty.launch(`Run exactly this shell command and nothing else: touch ${marker}`);

    const requested = await tty.waitForApprovalRequested();
    await tty.waitForPrompt();
    await sleep(3_000);

    tty.decide(requested, 'allow_once', null);

    await tty.waitForPromptGone();
    await tty.waitForScreen(TUI_ALLOWED, 'the TUI to record the allow');
    await tty.waitForFile(marker, 'the allowed command to run');
    assert.equal(tty.decisionFor(requested)?.outcome, 'allow_once');
  });

  /* ── the security property ─────────────────────────────────────────────── */

  it('leaves the decision with the local human when the Daemon dies underneath', async () => {
    const tty = await harness('daemon-death');
    const marker = join(tty.work, 'fallback.txt');

    tty.launch(`Run exactly this shell command and nothing else: touch ${marker}`);

    await tty.waitForApprovalRequested();
    await tty.waitForPrompt();

    // Socket EOF: the hook abstains, having written nothing at all. Headlessly
    // this is a hard deny. Here it must not be.
    await tty.daemon.stop();
    await tty.waitForHookPhase('abstain_socket_closed');

    // Long enough that an auto-dismissal or a silent execution would have shown up.
    await sleep(10_000);
    assert.match(
      tty.screen(),
      new RegExp(escapeForRegExp(TUI_PROMPT)),
      'the prompt must survive the hook: the fallback is to ask the human, not to answer for them',
    );
    assert.equal(existsSync(marker), false, 'nothing may run unattended while the prompt is still up');

    // And the prompt is live, not a stale render: the human answers it.
    tty.keys('1');
    await tty.waitForFile(marker, 'the human’s own approval to take effect');
  });

  it('leaves the decision with the local human when the hook itself is killed', async () => {
    const tty = await harness('hook-death');
    const marker = join(tty.work, 'killed.txt');

    tty.launch(`Run exactly this shell command and nothing else: touch ${marker}`);

    const requested = await tty.waitForApprovalRequested();
    await tty.waitForPrompt();

    // SIGKILL, so no cleanup path of ours gets to run: the closest thing to a
    // crashed hook. The pid comes from the hook's own audit record, which exists
    // precisely because none of this reaches the agent's transcript (ARCHITECTURE §4.6).
    process.kill(tty.hookPid(), 'SIGKILL');

    // The Daemon notices the socket close and retires the Approval rather than
    // leaving a button that can no longer do anything.
    const decided = await tty.waitForDecision(requested);
    assert.equal(decided.outcome, 'abandoned');

    await sleep(10_000);
    assert.match(tty.screen(), new RegExp(escapeForRegExp(TUI_PROMPT)), 'a killed hook must not take the prompt with it');
    assert.equal(existsSync(marker), false);

    tty.keys('1');
    await tty.waitForFile(marker, 'the human’s own approval to take effect');
  });
});

/* ── does the ~600 s cap reach into a terminal? ───────────────────────────── */

/**
 * The cap of docs/research §2.1 was measured on **daemon-origin** Sessions twice, at
 * 599.4 s and 599.8 s. Whether it also cancels an *interactive* hook was left
 * explicitly untested, because the only interactive observation — 102 s — stopped
 * well below it. Assuming either way is how the 400 s experiment produced a wrong
 * number in the first place, so this waits the cap out.
 *
 * Two questions, and only the first has a safe answer in advance:
 *
 * 1. Is the hook cancelled here too? Unknown. Either answer is a finding.
 * 2. If it is, what happens to the prompt the human is looking at? Also unknown.
 *    A surviving prompt means the fallback set of ADR-0004 holds under a *platform*
 *    cancellation, not merely under a killed Daemon. A dismissed one means a
 *    daemon-origin-shaped silent loss reaches terminal Sessions too.
 *
 * So exactly one thing is asserted — **nothing runs while nobody has answered** —
 * and everything else is measured and printed. A test that failed on the discovery
 * itself would be red for as long as the platform behaves that way, which teaches
 * the next reader to skip it.
 */
describe('the interactive TTY: whether the ~600 s hook cap applies here too', { skip: !PARK_ENABLED }, () => {
  it(
    `leaves an interactive request unanswered for up to ${PARK_CEILING_S}s and records what happens`,
    { timeout: (PARK_CEILING_S + 300) * 1_000 },
    async () => {
      const tty = await harness('park');
      const marker = join(tty.work, 'nobody-answered.txt');

      tty.launch(`Run exactly this shell command and nothing else: touch ${marker}`);

      const requested = await tty.waitForApprovalRequested();
      await tty.waitForPrompt();
      const parkedAt = Date.now();
      assert.equal(tty.hookPhases().includes('parked'), true);
      assert.equal(existsSync(marker), false);

      // Nobody answers in either direction: no decision is sent, and `tty.keys` is
      // not called until the observation is over.
      const outcome = await until(
        () => {
          // Checked first, because it is the only result that matters more than the
          // measurement: it would mean the tool ran with no answer from anyone.
          if (existsSync(marker)) return { kind: 'ran' as const, at: Date.now() };
          if (tty.decisionFor(requested)) return { kind: 'cancelled' as const, at: Date.now() };
          return Date.now() - parkedAt >= PARK_CEILING_S * 1_000 ? { kind: 'survived' as const, at: Date.now() } : undefined;
        },
        () => `the hook to be cancelled or ${PARK_CEILING_S}s to pass`,
        (PARK_CEILING_S + 120) * 1_000,
      );

      const heldS = ((outcome.at - parkedAt) / 1_000).toFixed(1);
      const promptStillUp = tty.screen().includes(TUI_PROMPT);
      const decided = tty.decisionFor(requested);

      // The measurement is the point of the test, so it goes to stdout rather than
      // into an assertion message nobody sees on a pass.
      console.log(
        `[tty-park] ${outcome.kind} after ${heldS}s · prompt ${promptStillUp ? 'still on screen' : 'gone'} · ` +
          `outcome ${decided?.outcome ?? 'none'} · hook phases: ${tty.hookPhases().join(' → ')}`,
      );

      assert.notEqual(
        outcome.kind,
        'ran',
        `the tool ran after ${heldS}s with nobody having answered — neither the phone nor the keyboard decided it`,
      );

      if (outcome.kind === 'cancelled') {
        assert.equal(decided?.outcome, 'abandoned');
        // The Daemon's own record, not the hook's. A cancelled hook is *killed*: its
        // file log stops at `parked` because it never gets to write an abstention,
        // which is precisely why the Daemon keeps a record of its own (ARCHITECTURE §4.6).
        const recorded = tty.daemon.log.hookAuditFor(requested.approval_id).map((row) => row.phase);
        assert.deepEqual(recorded, ['parked', 'abstain_socket_closed'], `the Daemon recorded ${recorded.join(' → ')}`);
        assert.equal(tty.hookPhases().includes('abstain_socket_closed'), false, 'a killed hook cannot audit itself');
      } else {
        assert.equal(decided, undefined, 'nothing retired the Approval, so it must still be parked');
        console.log(`[tty-park] no cancellation up to ${heldS}s — the cap is not visible in a terminal at this depth.`);
      }

      // Whatever the platform did, this must still hold.
      assert.equal(existsSync(marker), false, 'nothing may run while the request is unanswered');

      // And the surface must be live rather than a stale render, because it is now the
      // only answerer left. This is the fallback ADR-0004 rests on, under a
      // cancellation that came from the platform rather than from a killed Daemon.
      assert.equal(promptStillUp, true, `the prompt did not survive the ${heldS}s wait, so nobody can answer any more`);
      tty.keys('1');
      await tty.waitForFile(marker, 'the human’s own approval to take effect after the wait');
    },
  );
});

/* ── harness ─────────────────────────────────────────────────────────────── */

interface Tty {
  daemon: Daemon;
  work: string;
  launch(prompt: string): void;
  keys(...keys: string[]): void;
  screen(): string;
  decide(
    requested: Extract<ControlEvent, { type: 'approval.requested' }>,
    decision: ApprovalDecision,
    message: string | null,
  ): void;
  decisionFor(requested: { approval_id: string }): Extract<ControlEvent, { type: 'approval.decided' }> | undefined;
  waitForApprovalRequested(): Promise<Extract<ControlEvent, { type: 'approval.requested' }>>;
  waitForDecision(requested: { approval_id: string }): Promise<Extract<ControlEvent, { type: 'approval.decided' }>>;
  waitForPrompt(): Promise<void>;
  waitForPromptGone(): Promise<number>;
  waitForScreen(pattern: RegExp, what: string): Promise<void>;
  waitForFile(path: string, what: string): Promise<void>;
  waitForHookPhase(phase: string): Promise<void>;
  hookPhases(): string[];
  hookPid(): number;
  teardown(): Promise<void>;
}

const open: Tty[] = [];

after(async () => {
  for (const tty of open) await tty.teardown().catch(() => {});
});

async function harness(tag: string): Promise<Tty> {
  requireTmux();

  const root = mkdtempSync(join(tmpdir(), `boss-tty-${tag}-`));
  const home = join(root, 'home');
  const work = join(root, 'work');
  const claudeConfigDir = join(root, 'claude-config');
  for (const dir of [home, work, claudeConfigDir, join(work, '.claude')]) mkdirSync(dir, { recursive: true });

  // A config directory of our own, pre-seeded past onboarding and the trust
  // dialog. Without this the pane opens on a modal instead of a prompt, and the
  // Operator's real ~/.claude is left untouched.
  writeFileSync(
    join(claudeConfigDir, '.claude.json'),
    `${JSON.stringify(
      {
        hasCompletedOnboarding: true,
        installMethod: 'test',
        autoUpdates: false,
        projects: {
          [work]: {
            hasTrustDialogAccepted: true,
            hasClaudeMdExternalIncludesApproved: true,
            hasClaudeMdExternalIncludesWarningShown: true,
            allowedTools: [],
            history: [],
          },
        },
      },
      null,
      2,
    )}\n`,
  );
  writeFileSync(join(claudeConfigDir, 'settings.json'), `${JSON.stringify({ theme: 'dark' }, null, 2)}\n`);

  // What asks in a terminal is the Operator's own config, never Boss Agent's (ADR-0011).
  // Pinned here so the test does not ride on this machine's settings: Bash has to ask,
  // because the local prompt it puts on screen is the surface under test.
  const settingsPath = join(work, '.claude', 'settings.local.json');
  writeFileSync(settingsPath, `${JSON.stringify({ permissions: { ask: ['Bash'] } }, null, 2)}\n`);

  const config = validateConfig(
    {
      socketPath: join(home, 'daemon.sock'),
      databasePath: join(home, 'boss.db'),
      auditLogPath: join(home, 'hook-audit.log'),
      logLevel: process.env.BOSS_TTY_DEBUG ? 'debug' : 'warn',
      reminderScheduleMs: [3_600_000],
      projects: [{ name: tag, cwd: work }],
      connector: { kind: 'none' },
    },
    {},
  );

  const hookCommand = buildHookCommand({ socketPath: config.socketPath, auditPath: config.auditLogPath });
  // Exactly what `boss observe --install-hooks` writes, into exactly the file it
  // writes to. The Session under test is Terminal-origin, so this is the only
  // channel we have to it.
  installHooks({
    path: settingsPath,
    plan: { commands: { PermissionRequest: hookCommand, Stop: hookCommand }, sentinel: '--owner=boss' },
  });

  const { daemon: daemonSide, upstream } = createLinkPair();
  const events: ControlEvent[] = [];
  upstream.onMessage((controlEvent) => events.push(controlEvent));

  const daemon = new Daemon({
    config,
    logger: process.env.BOSS_TTY_DEBUG ? createLogger({ level: 'debug', json: false, component: tag }) : silentLogger,
    // Terminal-origin only: we must never be the one who spawned this agent.
    createAdapter: () => {
      throw new Error('the TTY test must not spawn an agent — the terminal does that');
    },
    link: daemonSide,
    hookCommand,
    modes: AGENT_MODES,
    tickMs: 1_000,
  });
  await daemon.start();

  // A tmux server of our own, so the pane inherits this process's environment
  // (including the agent's credentials) and nothing touches the Operator's own
  // sessions.
  const server = `boss-tty-${process.pid}-${tag}`;
  const stderrPath = join(root, 'claude.stderr');
  const tmux = (...args: string[]): string =>
    execFileSync(TMUX_BIN, ['-L', server, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

  const auditPath = config.auditLogPath;
  const auditEntries = (): Array<{ phase: string; pid: number }> => {
    if (!existsSync(auditPath)) return [];
    return readFileSync(auditPath, 'utf8')
      .split('\n')
      .filter((line) => line.trim() !== '')
      .map((line) => JSON.parse(line) as { phase: string; pid: number });
  };

  const screen = (): string => {
    try {
      return tmux('capture-pane', '-p', '-t', 'main');
    } catch {
      return '';
    }
  };

  const diagnose = (): string => {
    const stderr = existsSync(stderrPath) ? readFileSync(stderrPath, 'utf8').trim().split('\n').slice(-5).join('\n') : '';
    return `\n--- pane ---\n${screen()}\n--- claude stderr ---\n${stderr}\n`;
  };

  const tty: Tty = {
    daemon,
    work,

    launch(prompt: string) {
      // The Turn is passed as a launch argument rather than typed. `send-keys` of a
      // whole sentence followed by Enter is read by the TUI as a paste and the Enter
      // is swallowed, so the prompt sits in the input box unsent — observed, and a
      // silent one to debug. Keystrokes are for single keys only, below.
      //
      // `sleep` keeps the pane capturable after the agent exits, so a failure can
      // still be diagnosed from the screen it left behind.
      const line =
        `CLAUDE_CONFIG_DIR=${shellQuote(claudeConfigDir)} ${shellQuote(CLAUDE_BIN)} ${shellQuote(prompt)} ` +
        `2>${shellQuote(stderrPath)}; echo BOSS_TTY_CLAUDE_EXITED=$?; sleep 600`;
      tmux('new-session', '-d', '-s', 'main', '-x', '160', '-y', '45', '-c', work, line);
    },

    keys(...keys: string[]) {
      tmux('send-keys', '-t', 'main', ...keys);
    },

    screen,

    decide(requested, decision, message) {
      upstream.send(
        command({
          type: 'approval.decide',
          session_id: requested.session_id,
          approval_id: requested.approval_id,
          decision,
          message,
          answers: null,
          decided_by: 'tty-test',
        }),
      );
    },

    decisionFor(requested) {
      return events.find(
        (controlEvent): controlEvent is Extract<ControlEvent, { type: 'approval.decided' }> =>
          controlEvent.type === 'approval.decided' && controlEvent.approval_id === requested.approval_id,
      );
    },

    waitForApprovalRequested() {
      return until(
        () =>
          events.find(
            (controlEvent): controlEvent is Extract<ControlEvent, { type: 'approval.requested' }> =>
              controlEvent.type === 'approval.requested',
          ),
        () => `an Approval to reach the Daemon${diagnose()}`,
        180_000,
      );
    },

    waitForDecision(requested) {
      return until(() => tty.decisionFor(requested), () => 'the Approval to be retired', 30_000);
    },

    async waitForPrompt() {
      await until(
        () => (screen().includes(TUI_PROMPT) ? true : undefined),
        () => `the TUI to draw "${TUI_PROMPT}" — its wording may have changed${diagnose()}`,
        120_000,
      );
    },

    async waitForPromptGone() {
      const started = Date.now();
      await until(
        () => (screen().includes(TUI_PROMPT) ? undefined : true),
        () => `the TUI prompt to be dismissed${diagnose()}`,
        30_000,
      );
      return Date.now() - started;
    },

    async waitForScreen(pattern, what) {
      await until(() => (pattern.test(screen()) ? true : undefined), () => `${what}${diagnose()}`, 60_000);
    },

    async waitForFile(path, what) {
      await until(() => (existsSync(path) ? true : undefined), () => `${what}${diagnose()}`, 90_000);
    },

    async waitForHookPhase(phase) {
      await until(() => (auditEntries().some((entry) => entry.phase === phase) ? true : undefined), () => `the hook to record ${phase}`, 30_000);
    },

    hookPhases() {
      return auditEntries().map((entry) => entry.phase);
    },

    hookPid() {
      const parked = auditEntries().find((entry) => entry.phase === 'parked');
      assert.ok(parked, 'no parked audit record, so there is no hook pid to kill');
      return parked.pid;
    },

    async teardown() {
      try {
        tmux('kill-server');
      } catch {
        // Already gone.
      }
      await daemon.stop().catch(() => {});
    },
  };

  open.push(tty);
  return tty;
}

function requireTmux(): void {
  try {
    execFileSync(TMUX_BIN, ['-V'], { stdio: 'ignore' });
  } catch {
    throw new Error(`this test needs ${TMUX_BIN} to allocate a real terminal; install it or set BOSS_TTY_TMUX`);
  }
}

function until<T>(probe: () => T | undefined, what: () => string, timeoutMs: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + timeoutMs;
    const tick = () => {
      let value: T | undefined;
      try {
        value = probe();
      } catch (error) {
        return reject(error);
      }
      if (value !== undefined) return resolve(value);
      if (Date.now() > deadline) return reject(new Error(`timed out after ${timeoutMs}ms waiting for ${what()}`));
      setTimeout(tick, 250);
    };
    tick();
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function escapeForRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
