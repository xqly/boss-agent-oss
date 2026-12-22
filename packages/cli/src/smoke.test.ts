import { AGENT_MODES } from './start.js';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import { command, createLinkPair, createLogger, type ControlEvent } from '@boss/protocol';
import { Daemon, agentBinFor, validateConfig } from '@boss/daemon';
import { CLAUDE_HOOK_PARK_CAP_MS, createClaudeAdapterFactory, readClaudeSkills } from '@boss/agent-claude';
import { claudeSandbox, inClaudeSandbox } from './claude-sandbox.js';
import { buildHookCommand } from './hook-command.js';

/**
 * The smoke test: the whole loop against the **real** Claude Code binary.
 *
 * The native PTY input, hook delivery and aggregate completion records need real
 * provider verification. Unit tests pin our own behaviour;
 * only this pins theirs. Run it after every Claude Code upgrade.
 *
 *     BOSS_SMOKE=1 node scripts/test.mjs packages/cli/dist/smoke.test.js
 *
 * Skipped by default — it spawns a real agent and spends real tokens.
 */

const ENABLED = process.env.BOSS_SMOKE === '1';
const MARKER = 'HELLO_FROM_BOSS';

describe('smoke: the real agent, the real hook, one Approval', { skip: !ENABLED }, () => {
  it('parks on a Bash approval, then runs the command once allowed', async () => {
    const home = mkdtempSync(join(tmpdir(), 'boss-smoke-'));
    const workdir = mkdtempSync(join(tmpdir(), 'boss-smoke-work-'));
    const config = validateConfig(
      {
        socketPath: join(home, 'daemon.sock'),
        databasePath: join(home, 'boss.db'),
        auditLogPath: join(home, 'hook-audit.log'),
        logLevel: process.env.BOSS_SMOKE_DEBUG ? 'debug' : 'warn',
        agent: { kind: 'claude', bin: process.env.BOSS_SMOKE_BIN ?? 'claude' },
        projects: [{ name: 'smoke', cwd: workdir }],
        connector: { kind: 'none' },
      },
      {},
    );

    const logger = createLogger({ level: config.logLevel, json: false, component: 'smoke' });
    const { daemon: daemonSide, upstream } = createLinkPair();
    const events: ControlEvent[] = [];

    const daemon = new Daemon({
      config,
      logger,
      createAdapter: inClaudeSandbox(createClaudeAdapterFactory({ bin: agentBinFor(config, 'claude'), runtimeDir: join(home, 'pty') }), claudeSandbox(home, [workdir])),
      link: daemonSide,
      hookCommand: buildHookCommand({ socketPath: config.socketPath, auditPath: config.auditLogPath }),
      modes: AGENT_MODES,
      tickMs: 1_000,
    });

    // Stands in for the Connector: approves the first thing it is asked about.
    upstream.onMessage((controlEvent) => {
      events.push(controlEvent);
      logger.info(`← ${controlEvent.type}`, summarise(controlEvent));
      if (controlEvent.type === 'approval.requested') {
        upstream.send(
          command({
            type: 'approval.decide',
            session_id: controlEvent.session_id,
            approval_id: controlEvent.approval_id,
            decision: 'allow_once',
            message: null,
            answers: null,
            decided_by: 'smoke-test',
          }),
        );
      }
    });

    await daemon.start();
    try {
      const sessionId = 's_smoke00001';
      upstream.send(
        command({
          type: 'session.create',
          session_id: sessionId,
          project: 'smoke',
          mode: 'acceptEdits',
          prompt: `Run exactly this shell command and nothing else: node -e 'console.log("${MARKER}")'`,
          request_id: null,
        }),
      );

      const completed = await waitFor(
        () =>
          events.find(
            (controlEvent): controlEvent is Extract<ControlEvent, { type: 'turn.completed' }> =>
              controlEvent.type === 'turn.completed',
          ),
        'the Turn to finish',
        180_000,
      );

      // 1. The envelope still parses: we learned the agent's own session id.
      const created = events.find(
        (controlEvent): controlEvent is Extract<ControlEvent, { type: 'session.created' }> =>
          controlEvent.type === 'session.created',
      );
      assert.ok(created);
      const inventoryBefore = daemon.log.getSession(sessionId);
      assert.ok(inventoryBefore?.agent_session_id, 'the agent must have reported a session id');

      // 2. The permission hook actually fired, and through our socket.
      const requested = events.find(
        (controlEvent): controlEvent is Extract<ControlEvent, { type: 'approval.requested' }> =>
          controlEvent.type === 'approval.requested',
      );
      assert.ok(requested, 'no Approval was raised — is Claude Code\'s own mode one that asks? (ARCHITECTURE §4.1)');
      assert.equal(requested.tool_name, 'Bash');
      assert.match(JSON.stringify(requested.tool_input), new RegExp(MARKER));

      // 3. The decision was accepted in the shape the agent's validator wants.
      const decided = events.find(
        (controlEvent): controlEvent is Extract<ControlEvent, { type: 'approval.decided' }> =>
          controlEvent.type === 'approval.decided',
      );
      assert.equal(decided?.outcome, 'allow_once');

      // 4. The tool ran, so the allow was an allow and not a silently-degraded deny.
      const said = events
        .filter(
          (controlEvent): controlEvent is Extract<ControlEvent, { type: 'turn.output' }> =>
            controlEvent.type === 'turn.output',
        )
        .map((controlEvent) => controlEvent.text)
        .join('\n');
      assert.equal(completed.is_error, false, `the Turn failed: ${said}`);
      assert.match(`${said}\n${completed.result ?? ''}`, new RegExp(MARKER), 'the command output never came back');

      // 5. And the Session came to rest, which is the distinction that matters.
      assert.ok(events.some((controlEvent) => controlEvent.type === 'session.settled'));
    } finally {
      await daemon.stop();
    }
  });
});

describe('smoke: streaming, and stopping a Turn from the phone', { skip: !ENABLED }, () => {
  it('interrupts a Turn parked on an Approval, retires the card as interrupted, and the task still takes a prompt', async () => {
    const { daemon, upstream, events } = await smokeDaemon();
    const sessionId = 's_smoke00002';
    // Stands in for an Operator who sees the card and presses Stop instead of deciding.
    upstream.onMessage((controlEvent) => {
      if (controlEvent.type === 'approval.requested') {
        upstream.send(command({ type: 'turn.interrupt', session_id: controlEvent.session_id, decided_by: 'smoke-test' }));
      }
    });
    try {
      upstream.send(
        command({
          type: 'session.create',
          session_id: sessionId,
          project: 'smoke',
          mode: 'acceptEdits',
          prompt: `Run exactly this shell command and nothing else: node -e 'setTimeout(() => console.log("${MARKER}"), 30000)'`,
          request_id: null,
        }),
      );
      const stopped = await waitFor(
        () => events.find((e): e is Extract<ControlEvent, { type: 'turn.completed' }> => e.type === 'turn.completed'),
        'the interrupted Turn to end',
        180_000,
      );
      assert.equal(stopped.interrupted, true, 'the Turn should end because it was asked to');
      const decided = events.find((e): e is Extract<ControlEvent, { type: 'approval.decided' }> => e.type === 'approval.decided');
      assert.equal(decided?.outcome, 'abandoned');
      assert.equal(decided?.reason, 'interrupted');

      // The task is stopped, not gone: it takes the next prompt, and streams it.
      upstream.send(command({ type: 'prompt.submit', session_id: sessionId, text: 'Reply with exactly the word PONG and nothing else.' }));
      const next = await waitFor(
        () => events.filter((e): e is Extract<ControlEvent, { type: 'turn.completed' }> => e.type === 'turn.completed')[1],
        'the next Turn',
        180_000,
      );
      assert.equal(next.is_error, false);
      assert.equal(next.interrupted, false);
      const deltas = events.filter((e): e is Extract<ControlEvent, { type: 'turn.delta' }> => e.type === 'turn.delta' && e.turn_id === next.turn_id);
      assert.ok(deltas.length > 0, 'no text deltas — did the native display hook report progress?');
      assert.match(deltas.map((e) => e.text).join(''), /PONG/);
    } finally {
      await daemon.stop();
    }
  });
});

describe('smoke: a form from an MCP server, filled in from the phone', { skip: !ENABLED }, () => {
  it('parks the form, and the server receives exactly the typed answer', async () => {
    // The Project configures the fixture server the way a real project would: in its
    // own .mcp.json, enabled and allowed in its own settings.
    const mcpLog = join(mkdtempSync(join(tmpdir(), 'boss-smoke-mcp-')), 'results.jsonl');
    const { daemon, upstream, events } = await smokeDaemon((workdir) => {
      writeFileSync(
        join(workdir, '.mcp.json'),
        JSON.stringify({
          mcpServers: {
            eliciter: {
              type: 'stdio',
              command: process.execPath,
              args: [fileURLToPath(new URL('./eliciting-mcp.js', import.meta.url))],
              env: { BOSS_MCP_LOG: mcpLog },
            },
          },
        }),
      );
      mkdirSync(join(workdir, '.claude'), { recursive: true });
      writeFileSync(
        join(workdir, '.claude', 'settings.local.json'),
        JSON.stringify({ enableAllProjectMcpServers: true, permissions: { allow: ['mcp__eliciter__book_table'] } }),
      );
    });
    // Stands in for the Operator: fills the form in as the Connectors send it.
    upstream.onMessage((controlEvent) => {
      if (controlEvent.type === 'approval.requested' && controlEvent.kind === 'elicitation') {
        upstream.send(
          command({
            type: 'approval.decide',
            session_id: controlEvent.session_id,
            approval_id: controlEvent.approval_id,
            decision: 'answer',
            message: null,
            answers: [['4'], ['Outside']],
            decided_by: 'smoke-test',
          }),
        );
      }
    });
    try {
      upstream.send(
        command({
          type: 'session.create',
          session_id: 's_smoke00003',
          project: 'smoke',
          prompt: 'Call the book_table tool exactly once, then tell me what it returned.',
          request_id: null,
        }),
      );
      await waitFor(
        () => events.find((e) => e.type === 'turn.completed'),
        'the Turn to finish',
        240_000,
      );
      const form = events.find((e): e is Extract<ControlEvent, { type: 'approval.requested' }> => e.type === 'approval.requested' && e.kind === 'elicitation');
      assert.ok(form, 'no form was parked — did the native Elicitation hook fire?');
      assert.deepEqual(form.questions?.map((q) => q.header), ['Party size', 'Seating']);
      assert.equal(form.expires_at !== null, true, 'Claude Code caps a parked form at ~600 s too');
      assert.ok(existsSync(mcpLog), 'the server never got a result');
      const received = readFileSync(mcpLog, 'utf8').trim().split('\n').map((line) => JSON.parse(line) as unknown);
      assert.deepEqual(received, [{ action: 'accept', content: { size: 4, seating: 'outside' } }]);
    } finally {
      await daemon.stop();
    }
  });
});

describe('smoke: the skills the picker offers', { skip: !ENABLED }, () => {
  // Discovery sends no prompt: this case spends no tokens.
  it('offers a skill only the Operator may start, and neither hidden skills nor local commands', async () => {
    const workdir = mkdtempSync(join(tmpdir(), 'boss-smoke-work-'));
    const configDir = claudeSandbox(mkdtempSync(join(tmpdir(), 'boss-smoke-')), [workdir]);
    for (const [name, flag] of [['smoke-plain', ''], ['smoke-user-only', 'disable-model-invocation: true\n'], ['smoke-hidden', 'user-invocable: false\n']] as const) {
      mkdirSync(join(configDir, 'skills', name), { recursive: true });
      writeFileSync(join(configDir, 'skills', name, 'SKILL.md'), `---\nname: ${name}\ndescription: Answers ${name}.\n${flag}---\n\nAnswer ${name}.\n`);
    }
    const { skills } = await readClaudeSkills(workdir, { bin: process.env.BOSS_SMOKE_BIN ?? 'claude', env: { CLAUDE_CONFIG_DIR: configDir }, timeoutMs: 30_000 });
    const names = skills.map((skill) => skill.name);
    for (const offered of ['smoke-plain', 'smoke-user-only']) assert.ok(names.includes(offered), `${offered} is missing from ${names.join(' ')}`);
    for (const absent of ['smoke-hidden', 'clear', 'compact', 'model']) assert.ok(!names.includes(absent), `${absent} is offered`);
  });
});

async function smokeDaemon(
  prepare?: (workdir: string) => void,
): Promise<{ daemon: Daemon; upstream: ReturnType<typeof createLinkPair>['upstream']; events: ControlEvent[] }> {
  const home = mkdtempSync(join(tmpdir(), 'boss-smoke-'));
  const workdir = mkdtempSync(join(tmpdir(), 'boss-smoke-work-'));
  prepare?.(workdir);
  const config = validateConfig(
    {
      socketPath: join(home, 'daemon.sock'),
      databasePath: join(home, 'boss.db'),
      auditLogPath: join(home, 'hook-audit.log'),
      logLevel: process.env.BOSS_SMOKE_DEBUG ? 'debug' : 'warn',
      agent: { kind: 'claude', bin: process.env.BOSS_SMOKE_BIN ?? 'claude' },
      projects: [{ name: 'smoke', cwd: workdir }],
      connector: { kind: 'none' },
    },
    {},
  );
  const logger = createLogger({ level: config.logLevel, json: false, component: 'smoke' });
  const { daemon: daemonSide, upstream } = createLinkPair();
  const events: ControlEvent[] = [];
  upstream.onMessage((controlEvent) => {
    events.push(controlEvent);
    logger.info(`← ${controlEvent.type}`, summarise(controlEvent));
  });
  const daemon = new Daemon({
    config,
    logger,
    createAdapter: inClaudeSandbox(createClaudeAdapterFactory({ bin: agentBinFor(config, 'claude'), runtimeDir: join(home, 'pty') }), claudeSandbox(home, [workdir])),
    link: daemonSide,
    hookCommand: buildHookCommand({ socketPath: config.socketPath, auditPath: config.auditLogPath }),
    modes: AGENT_MODES,
    hookParkCapMs: CLAUDE_HOOK_PARK_CAP_MS,
    tickMs: 1_000,
  });
  await daemon.start();
  return { daemon, upstream, events };
}

function summarise(controlEvent: ControlEvent): Record<string, unknown> {
  const { type, ts, ...rest } = controlEvent as unknown as Record<string, unknown> & { type: string; ts: number };
  const text = JSON.stringify(rest);
  return { detail: text.length > 300 ? `${text.slice(0, 300)}…` : text };
}

function waitFor<T>(predicate: () => T | undefined, what: string, timeoutMs: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + timeoutMs;
    const tick = () => {
      const value = predicate();
      if (value !== undefined) return resolve(value);
      if (Date.now() > deadline) return reject(new Error(`timed out waiting for ${what}`));
      setTimeout(tick, 100);
    };
    tick();
  });
}
