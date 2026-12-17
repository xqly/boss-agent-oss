import { describeError, EXEC_DEFAULT_TIMEOUT_MS } from '@boss/protocol';
import { redact } from '@boss/assistant';
import { answerError } from './api-internal.js';
import { CardError } from './assistant-cards.js';
import type { CardDeps } from './assistant-cards.js';
import { settle } from './assistant-actions.js';
import type { ActionResult, ActionsOutcome } from './assistant-actions.js';
import type { AssistantCardRow } from './store.js';

/**
 * What the Operator's Run does with a command the Secretary proposed (ADR-0038). It runs
 * through the Client API's own route, as the Operator, once per card: the card is taken
 * first, its run id is the card's, and a Leader asked twice answers the first run. The
 * answer comes after Run has: the card runs on until the command ends, then settles with
 * what it printed, masked and cut, and the Secretary hears it.
 */

/** How much of what a command printed the card keeps, and the Secretary reads. */
const KEPT_OUTPUT = 16 * 1024;

interface CommandBody {
  node: string;
  folder: string;
  command: string;
  timeout_s?: number;
}

export function confirmCommandCard(deps: CardDeps, userId: string, card: AssistantCardRow, input: { submission: string | null; surface: 'page' | 'channel' }): ActionsOutcome {
  const body = JSON.parse(card.body) as CommandBody;
  if (deps.store.node(body.node)?.owner_id !== userId) throw new CardError(404, 'unknown_node', `no Node named "${body.node}"`);
  const running: ActionsOutcome = { status: 'running', surface: input.surface, actions: [{ type: 'command', status: 'running' }] };
  // Taken first, so two taps run it once.
  if (!deps.store.takeAssistantCard(userId, card.id, ['command'], running, input.submission)) {
    throw new CardError(409, 'card_closed', 'this card was already run, replaced or dismissed');
  }
  void run(deps, userId, card, body, input.surface);
  return running;
}

async function run(deps: CardDeps, userId: string, card: AssistantCardRow, body: CommandBody, surface: string): Promise<void> {
  let result: ActionResult;
  try {
    const answer = await deps.call(userId, {
      method: 'POST', path: `/api/v1/nodes/${encodeURIComponent(body.node)}/commands`,
      body: { cwd: body.folder, command: body.command, timeout_ms: (body.timeout_s ?? EXEC_DEFAULT_TIMEOUT_MS / 1000) * 1000 },
      idempotencyKey: `card/${card.id}`,
    });
    const error = answerError(answer);
    if (error) {
      result = { type: 'command', status: 'failed', ...error };
    } else {
      const ran = (answer.body?.result ?? {}) as { exit_code?: number | null; signal?: string | null; timed_out?: boolean; output?: string; truncated?: boolean; duration_ms?: number };
      const output = redact(ran.output ?? '');
      const cut = output.length > KEPT_OUTPUT;
      result = {
        type: 'command',
        status: ran.exit_code === 0 && !ran.timed_out ? 'done' : 'failed',
        ...(ran.exit_code !== 0 || ran.timed_out ? { code: ran.timed_out ? 'timed_out' : 'exit_code' } : {}),
        result: {
          exit_code: ran.exit_code ?? null, signal: ran.signal ?? null, timed_out: ran.timed_out ?? false, duration_ms: ran.duration_ms ?? 0,
          output: cut ? `${output.slice(0, 4_096)}\n…\n${output.slice(-(KEPT_OUTPUT - 4_096))}` : output,
          truncated: (ran.truncated ?? false) || cut,
        },
      };
    }
  } catch (error) {
    deps.logger.warn('a confirmed command could not run', { card: card.number, error: describeError(error) });
    result = { type: 'command', status: 'failed', code: 'internal', text: describeError(error).slice(0, 500) };
  }
  settle(deps, userId, card, { status: result.status === 'done' ? 'done' : 'failed', surface, actions: [result] }, 'settled');
}
