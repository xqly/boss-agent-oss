import { isUnattendedMode } from '@boss/protocol';
import type { PermissionSuggestion } from '@boss/protocol';
import { answerError } from './api-internal.js';
import { CardError } from './assistant-cards.js';
import type { CardDeps } from './assistant-cards.js';
import { settle } from './assistant-actions.js';
import type { ActionResult, ActionsOutcome } from './assistant-actions.js';
import { taskScope } from './assistant-proposals.js';
import type { AssistantCardRow } from './store.js';

/**
 * What the Operator's Send does with an answer the Secretary drafted (ADR-0037). Only
 * here does the Secretary's choice word become a decision, and only as the Operator's
 * own act through the page's own route: the Approval's decide or cancel, or the plan's
 * answer. A request already answered elsewhere is left alone, and the card says so.
 */

interface AnswerBody {
  node: string;
  session_id: string;
  waiting: { kind: 'approval' | 'question' | 'form' | 'plan'; id: string };
  answer: { choice: string; reason?: string; answers?: string[][] };
}

/** The Secretary's choice words, as the routes take them. */
const DECISIONS: Record<string, string> = { allow: 'allow_once', allow_for_task: 'allow_session', deny: 'deny', answer: 'answer', decline: 'deny' };
const PLAN_ACTIONS: Record<string, string> = { implement: 'execute', keep_planning: 'continue_planning', revise: 'revise' };

export async function confirmAnswerCard(deps: CardDeps, userId: string, card: AssistantCardRow, input: { submission: string | null; surface: 'page' | 'channel' }): Promise<ActionsOutcome> {
  const body = JSON.parse(card.body) as AnswerBody;
  if (deps.store.node(body.node)?.owner_id !== userId) throw new CardError(404, 'unknown_node', `no Node named "${body.node}"`);
  const pending: ActionsOutcome = { status: 'running', surface: input.surface, actions: [{ type: 'answer', status: 'pending' }] };
  // Taken first, so two taps send one answer.
  if (!deps.store.takeAssistantCard(userId, card.id, ['answer'], pending, input.submission)) {
    throw new CardError(409, 'card_closed', 'this card was already sent, replaced or dismissed');
  }
  const result = await send(deps, userId, body);
  const outcome: ActionsOutcome = { status: result.status === 'done' ? 'done' : 'failed', surface: input.surface, actions: [result] };
  settle(deps, userId, card, outcome, 'confirmed');
  return outcome;
}

async function send(deps: CardDeps, userId: string, body: AnswerBody): Promise<ActionResult> {
  const { node, session_id: sessionId, waiting, answer } = body;
  const gone: ActionResult = { type: 'answer', status: 'failed', code: 'answered_elsewhere', key: 'web.assistant.answeredElsewhere', text: 'it was answered elsewhere, or no longer waits' };
  const path = `/api/v1/nodes/${encodeURIComponent(node)}`;
  if (waiting.kind === 'plan') {
    const plan = deps.state.session(node, sessionId)?.plan_confirmation;
    if (!plan || plan.plan_id !== waiting.id || plan.state !== 'pending') return gone;
    const answered = await deps.call(userId, {
      method: 'POST', path: `${path}/sessions/${encodeURIComponent(sessionId)}/plan`,
      body: { plan_id: waiting.id, action: PLAN_ACTIONS[answer.choice], ...(answer.choice === 'revise' ? { text: answer.reason ?? '' } : {}) },
    });
    return outcomeOf(answered);
  }
  const approval = deps.state.approval(node, waiting.id);
  if (!approval) return gone;
  // Checked again at Send: what the agent offers is the agent's, and may say more by now.
  if (answer.choice === 'allow_for_task') {
    const scope = taskScope(approval.suggestions as PermissionSuggestion[]);
    if (scope && 'mode' in scope && isUnattendedMode(scope.mode)) {
      return { type: 'answer', status: 'failed', code: 'unattended_mode', text: `allowing this for the task would switch it to ${scope.mode}` };
    }
  }
  // Withdrawn unanswered, as the page's Cancel does (ADR-0039).
  if (answer.choice === 'withdraw') {
    const cancelled = await deps.call(userId, { method: 'POST', path: `${path}/approvals/${encodeURIComponent(waiting.id)}/cancel`, body: { session_id: sessionId } });
    if (cancelled.status === 409 && (cancelled.body?.error as { code?: string } | undefined)?.code === 'already_resolved') return gone;
    return outcomeOf(cancelled);
  }
  const answered = await deps.call(userId, {
    method: 'POST', path: `${path}/approvals/${encodeURIComponent(waiting.id)}/decide`,
    body: {
      decision: DECISIONS[answer.choice], session_id: sessionId,
      ...(answer.choice === 'deny' && answer.reason ? { message: answer.reason } : {}),
      ...(answer.choice === 'answer' ? { answers: answer.answers ?? [] } : {}),
    },
  });
  if (answered.status === 409 && (answered.body?.error as { code?: string } | undefined)?.code === 'already_resolved') return gone;
  return outcomeOf(answered);
}

function outcomeOf(answer: { status: number; body: Record<string, unknown> | null }): ActionResult {
  const error = answerError(answer);
  if (error) return { type: 'answer', status: 'failed', ...error };
  return { type: 'answer', status: 'done', ...(answer.status === 202 ? { result: { pending: true } } : {}) };
}
