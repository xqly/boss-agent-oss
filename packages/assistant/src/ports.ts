/**
 * What the Assistant may reach, and nothing else (ADR-0032). The Hub implements these
 * for one User at a time. Reads read; a proposal only becomes a card the Operator
 * starts, changes or dismisses; and `doActions` makes, at once, only the changes the
 * page makes in one tap, when the Operator's own words ask for them (ADR-0039).
 */

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

/** How a step's agent works: write a plan for the Operator first, or go ahead. */
export type Approach = 'plan' | 'direct';

export interface ProposedStep {
  node: string;
  project: string;
  agent: string;
  approach: Approach;
  prompt: string;
  /** A permission Mode the agent offers, never an unattended one (ADR-0037); absent for the Project's usual one. */
  mode?: string;
  /** Files the Operator sent the Secretary, by id, that go with this step's first message (ADR-0038). */
  files?: string[];
  /** A model id, a reasoning effort or a skill's id the agent offers there, as the page's New task picks them; absent for its own. */
  model?: string;
  reasoning_effort?: string;
  skill?: string;
}

/**
 * How a drafted answer answers what waits on the Operator (ADR-0037). The Secretary's own
 * words, never the Approval's: only the Operator's Send turns them into a decision.
 * An Approval: allow, allow_for_task or deny, or withdraw it unanswered, as the page's
 * Cancel does. A question or form: answer or decline. A plan: implement, keep_planning or revise.
 */
export type AnswerChoice = 'allow' | 'allow_for_task' | 'deny' | 'withdraw' | 'answer' | 'decline' | 'implement' | 'keep_planning' | 'revise';

export interface AnswerProposal {
  node: string;
  session_id: string;
  /** The request's id, as list_waiting gives it. */
  waiting_id: string;
  choice: AnswerChoice;
  /** Why it is denied, or what to change in a plan. */
  reason?: string;
  /** For a question or form: per question, the chosen labels or the words typed. */
  answers?: string[][];
  /** One line for the Operator on why this answer. */
  why: string;
  replaces?: number;
}

export interface StepsProposal {
  summary: string;
  request: string;
  steps: ProposedStep[];
  /** Adds the steps to this Todo instead of a new one. */
  todo_id?: string;
  /** The number of an open card these steps replace. */
  replaces?: number;
}

export interface TaskProposal {
  node: string;
  session_id: string;
  /** For a follow-up only: what the task's agent is sent. */
  text?: string;
  /** For a follow-up only: files the Operator sent the Secretary, by id, that go with it. */
  files?: string[];
}

/** One command, run once on a Leader, on a card the Operator confirms (ADR-0038). */
export interface CommandProposal {
  node: string;
  /** The folder it runs in: absolute, or ~/…. */
  folder: string;
  command: string;
  /** One line for the Operator on why. */
  why: string;
  /** How long it may run, 5 to 120 seconds; 60 without one. */
  timeout_s?: number;
  replaces?: number;
}

/**
 * A refusal the model can read and act on, such as a Node name that does not exist.
 * It is returned to the model as text; anything else thrown is a fault of the Hub's.
 */
export class ToolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ToolError';
  }
}

/** What `read_leader` reads of one Node. */
export type LeaderAspect = 'status' | 'logs' | 'metrics' | 'terminals' | 'folders' | 'agents' | 'installed' | 'skills' | 'updates';
/** What `read_account` reads of the Operator's own account. */
export type AccountAspect = 'channels' | 'notifications' | 'hq' | 'activity' | 'secretary';
/** What `read_task` adds to a task's history. */
export type TaskAspect = 'settings' | 'pull_requests' | 'background' | 'side_chats';

export interface LeaderQuery {
  node: string;
  aspect: LeaderAspect;
  /** logs: the least level, words to look for, and how many entries. */
  level?: string;
  contains?: string;
  limit?: number;
  /** metrics: how far back. */
  range?: string;
  /** folders: the folder to list. agents and skills: the folder an agent would work in. */
  path?: string;
  /** agents and skills: which agent. */
  agent?: string;
}

/** Where a task was started: in a terminal on its Leader, or by Boss Agent. The page's Origin column. */
export type TaskOrigin = 'terminal' | 'boss_agent';

/** What `list_tasks` lists: the page's Interns list, with its filters. */
export interface TaskQuery {
  node?: string;
  state?: string;
  limit?: number;
  /** The archived tasks instead of the others. */
  archived?: boolean;
  origin?: TaskOrigin;
  project?: string;
  repository?: string;
  /** Only resting tasks whose agent process has been let go (true), or only those that kept it (false). */
  cold?: boolean;
  /** Only tasks with a result the Operator has not read. */
  new_report?: boolean;
}

/** What `search_tasks` looks for, and among which tasks (ADR-0061). */
export interface TaskSearch {
  text: string;
  node?: string;
  project?: string;
  repository?: string;
  /** Only the archived tasks (true), or only the others (false). Without it, both. */
  archived?: boolean;
  limit?: number;
}

export interface FleetReader {
  nodes(signal: AbortSignal): Promise<Json>;
  projects(input: { node?: string }, signal: AbortSignal): Promise<Json>;
  tasks(input: TaskQuery, signal: AbortSignal): Promise<Json>;
  search(input: TaskSearch, signal: AbortSignal): Promise<Json>;
  waiting(input: { node?: string; project?: string; repository?: string }, signal: AbortSignal): Promise<Json>;
  readTask(input: { node: string; session_id: string; limit?: number; include?: TaskAspect[] }, signal: AbortSignal): Promise<Json>;
  todos(input: { done?: boolean; offset?: number }, signal: AbortSignal): Promise<Json>;
  readTodo(input: { todo_id: string }, signal: AbortSignal): Promise<Json>;
  /** The open and running cards, or one card in full, closed or not, with what it did. */
  cards(input: { card?: number }, signal: AbortSignal): Promise<Json>;
  projectKnowledge(input: { node: string; project: string }, signal: AbortSignal): Promise<Json>;
  leader(input: LeaderQuery, signal: AbortSignal): Promise<Json>;
  /** A file the Operator sent in this window: its text, from offset, or only its name and size. */
  attachment(input: { file_id: string; offset?: number }, signal: AbortSignal): Promise<Json>;
  /** A folder's entries, or a window of a text file; secret files are withheld. */
  files(input: { node: string; path?: string; offset?: number }, signal: AbortSignal): Promise<Json>;
  account(input: { aspect: AccountAspect; limit?: number; node?: string; project?: string }, signal: AbortSignal): Promise<Json>;
  help(input: { topic?: string; language?: string }, signal: AbortSignal): Promise<Json>;
}

/**
 * One change a card makes (ADR-0036): a `type` from the action catalog and that type's
 * fields, flat. The Hub checks each against the Operator's own account before any card
 * is opened, and again when they confirm it.
 */
export interface ProposedAction {
  type: string;
  [field: string]: Json | undefined;
}

export interface ActionsProposal {
  summary: string;
  request: string;
  actions: ProposedAction[];
  /** The number of an open card these actions replace. */
  replaces?: number;
}

/**
 * Changes made at once because the Operator asked for them (ADR-0039): only types the
 * page makes in one tap. HQ keeps them as a record in the window, each with its result.
 */
export interface DirectProposal {
  summary: string;
  /** The Operator's own words that ask for these changes, copied from one of their messages. */
  asked: string;
  actions: ProposedAction[];
}

/**
 * A proposal's `signal` aborts when the turn stops or the call runs out of time: a
 * card made after that would be one the model was told was not made.
 */
export interface CardSink {
  proposeSteps(input: StepsProposal, signal: AbortSignal): Promise<Json>;
  proposeActions(input: ActionsProposal, signal: AbortSignal): Promise<Json>;
  /** Makes the changes now, as the Operator's account, and answers with each one's result (ADR-0039). */
  doActions(input: DirectProposal, signal: AbortSignal): Promise<Json>;
  proposeAnswer(input: AnswerProposal, signal: AbortSignal): Promise<Json>;
  proposeCommand(input: CommandProposal, signal: AbortSignal): Promise<Json>;
  proposeFollowUp(input: TaskProposal, signal: AbortSignal): Promise<Json>;
  proposeInterrupt(input: TaskProposal, signal: AbortSignal): Promise<Json>;
  proposeEnd(input: TaskProposal, signal: AbortSignal): Promise<Json>;
}

/** What `read_hq` reads of HQ itself: the Admin's view. */
export type HqAspect = 'status' | 'metrics' | 'logs' | 'update' | 'secretary';

/** The Admin's Secretary reads accounts and HQ, and nothing inside any account (ADR-0037). */
export interface AdminReader {
  accounts(signal: AbortSignal): Promise<Json>;
  hq(input: { aspect: HqAspect; range?: string; level?: string; contains?: string; limit?: number }, signal: AbortSignal): Promise<Json>;
  cards(input: { card?: number }, signal: AbortSignal): Promise<Json>;
  help(input: { topic?: string }, signal: AbortSignal): Promise<Json>;
}

/** A Secretary's ports, as its account's role gives them: a User's fleet, or the Admin's HQ. */
export type AssistantPorts =
  | { role?: 'user'; fleet: FleetReader; cards: CardSink }
  | { role: 'admin'; admin: AdminReader; cards: CardSink };

export type SecretaryRole = 'user' | 'admin';
