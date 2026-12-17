/**
 * What an upstream reaches of a User's Assistant (ADR-0032): the same window the Hub
 * page shows, told in words and cards. The composition layer supplies it, as it does
 * file access; an upstream knows nothing of the Hub behind it, and the Hub nothing of
 * the platform in front.
 */

/** One step of a card, as an upstream shows it. */
export interface AssistantCardStep {
  node: string;
  project: string;
  agent: string;
  approach: 'plan' | 'direct';
  prompt: string;
  /** A permission Mode the Secretary proposed (ADR-0037); absent for the Project's usual one. */
  mode?: string;
  /** A model, reasoning effort or skill id the Boss named (ADR-0039); absent for the agent's own. */
  model?: string;
  reasoning_effort?: string;
  skill?: string;
}

/** One change of a card of changes (ADR-0036), as an upstream shows it. */
export interface AssistantCardAction {
  type: string;
  /** A catalog key, `web.assistant.action.*`, and the values it names. */
  label_key: string;
  params: Record<string, string>;
  /** It cannot be undone. */
  danger: boolean;
  /** What confirming did with it, once confirmed. */
  status: 'pending' | 'done' | 'running' | 'failed' | 'skipped' | 'unknown' | null;
  error_key: string | null;
}

export interface AssistantCardSummary {
  id: string;
  /** Counts up per User, so `/confirm 3` can name it. */
  number: number;
  kind: 'steps' | 'follow_up' | 'interrupt' | 'end' | 'actions' | 'answer' | 'command';
  /** `running`: confirmed, and a change it made is still finishing. */
  state: 'open' | 'superseded' | 'dismissed' | 'starting' | 'running' | 'done';
  /** A steps card's, or a card of changes', one line; null for the others. */
  summary: string | null;
  steps: AssistantCardStep[];
  /** A follow-up, interrupt or end card's task, and a follow-up's words. */
  task: { node: string; session_id: string; title: string | null; text: string | null } | null;
  /** A card of changes' changes, in the order they run. */
  actions: AssistantCardAction[];
  /**
   * A drafted answer (ADR-0037): what it answers — an Approval, a question, a form or a
   * plan, and an Approval's tool — and the answer: the Secretary's own choice word
   * (`allow`, `allow_for_task`, `deny`, `answer`, `decline`, `implement`, `keep_planning`,
   * `revise`), a reason, the answers chosen, why, and what Send did.
   */
  /**
   * A command to run once on a Leader (ADR-0038): where, the exact command, and once it
   * has run, its exit code, whether it hit its time limit, and the end of what it printed.
   */
  command: {
    node: string;
    folder: string;
    command: string;
    exit_code: number | null;
    timed_out: boolean;
    output: string | null;
    status: string | null;
  } | null;
  answer: {
    waiting: 'approval' | 'question' | 'form' | 'plan';
    choice: string;
    tool: string | null;
    reason: string | null;
    answers: string[][] | null;
    why: string | null;
    status: string | null;
  } | null;
  /** It shows or takes a secret, or would restart this chat: only the page confirms it. */
  page_only: boolean;
  /** Something on it cannot be undone. */
  danger: boolean;
  /** The card that replaced this one. */
  replaced_by: number | null;
  /** What Start did: steps sent, and steps that did not start. */
  started: { sent: number; failed: number } | null;
  /** What Confirm did. */
  confirmed: { ok: boolean } | null;
  /** The Todo a continuation adds to. */
  todo_title: string | null;
  /**
   * A record of changes the Secretary made at once because the Boss asked (ADR-0039):
   * never open, nothing to confirm; `asked` is the Boss's words it quoted.
   */
  direct: boolean;
  asked: string | null;
}

export type AssistantUpdate =
  /** The Assistant's answer to what was said here. */
  | { type: 'reply'; text: string }
  /** A card opened, or a record of changes made, in answer to what was said here, or a change to one. */
  | { type: 'card'; card: AssistantCardSummary; created: boolean }
  /** The Assistant could not answer what was said here; `key` names why, in the catalogs. */
  | { type: 'failed'; key: string };

export type AssistantActionResult = { ok: true } | { ok: false; code: string };

export interface AssistantAccess {
  /** Whether the Hub can run the Assistant now. When it cannot, an upstream behaves as it does without one. */
  available(): boolean;
  /** The Operator says something; the answer comes as updates. */
  say(text: string): void;
  /** Start a steps card as the Assistant proposed it. */
  start(cardId: string): Promise<AssistantActionResult>;
  /** Send a follow-up, interrupt or end card's one command, a drafted answer, or run a card of changes. A page-only card answers `page_only`. */
  confirm(cardId: string): Promise<AssistantActionResult>;
  dismiss(cardId: string): Promise<AssistantActionResult>;
  /** A card by its number, for a typed fallback. */
  card(number: number): AssistantCardSummary | null;
  subscribe(listener: (update: AssistantUpdate) => void): () => void;
}
