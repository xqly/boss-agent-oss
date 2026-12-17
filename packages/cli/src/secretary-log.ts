import { dirname } from 'node:path';
import {
  assistantTurnLog,
  HubStore,
  loadHubServerConfig,
  recentAssistantTurns,
  waitingAssistantMessages,
  type AssistantTurnLog,
  type AssistantTurnSummary,
  type LoggedEntry,
  type TodoStepRow,
  type WaitingMessage,
} from '@boss/hub';
import { logsQuery, readServiceLog, serviceLogDirectory, type LogEntry } from '@boss/protocol';
import { formatLogEntry } from './service-logs.js';

/**
 * `boss hq secretary-log`: one Secretary turn in full, found by the id the page shows
 * under the Operator's message, or the newest turns without one. It reads HQ's own
 * database and log files, so it runs on HQ's machine, as `boss hq users` does. What it
 * prints is the conversation itself: the Operator's words, the model's thinking and
 * replies, every tool call and result, and the times, usage and outcomes beside them.
 */

export interface SecretaryLogOptions {
  configPath?: string;
  env?: NodeJS.ProcessEnv;
  /** A turn id, `u_…`. Without one, the newest turns are listed. */
  turn?: string;
  /** How many turns the list shows. */
  lines?: number;
}

export type SecretaryLogReport =
  | { kind: 'turn'; log: AssistantTurnLog; hq: LogEntry[] }
  | { kind: 'missing'; turn: string; database: string }
  | { kind: 'recent'; turns: AssistantTurnSummary[]; waiting: WaitingMessage[] };

export function runSecretaryLog(options: SecretaryLogOptions = {}): SecretaryLogReport {
  const config = loadHubServerConfig(options.configPath, options.env);
  const store = new HubStore(config.databasePath);
  try {
    if (options.turn !== undefined) {
      const turn = options.turn.trim();
      const log = assistantTurnLog(store, turn);
      if (!log) return { kind: 'missing', turn, database: config.databasePath };
      return { kind: 'turn', log, hq: hqLines(config.databasePath, turn) };
    }
    return { kind: 'recent', turns: recentAssistantTurns(store, options.lines ?? 20), waiting: waitingAssistantMessages(store) };
  } finally {
    store.close();
  }
}

/** HQ's own log lines that name the turn, both tiers; none when the files are gone. */
function hqLines(databasePath: string, turn: string): LogEntry[] {
  const query = logsQuery({ level: 'debug', sources: 'hub', contains: turn, limit: 1000 });
  if ('invalid' in query) return [];
  const result = readServiceLog(serviceLogDirectory(dirname(databasePath)), query);
  return 'error' in result ? [] : result.entries;
}

export function formatSecretaryLog(report: SecretaryLogReport): string {
  switch (report.kind) {
    case 'missing':
      return `No Secretary turn ${report.turn} in ${report.database}. Run "boss hq secretary-log" to list the newest.`;
    case 'recent':
      return formatRecent(report.turns, report.waiting);
    case 'turn':
      return formatTurn(report.log, report.hq);
  }
}

function formatRecent(turns: AssistantTurnSummary[], waiting: WaitingMessage[]): string {
  const lines: string[] = [];
  if (turns.length === 0) lines.push('No Secretary turns yet.');
  else {
    lines.push('TURN            USER        BEGAN                    OUTCOME     ROUNDS  MESSAGE');
    for (const turn of turns) {
      lines.push(`${turn.turn.padEnd(15)} ${(turn.username ?? turn.owner_id).padEnd(11)} ${when(turn.began)}  ${turn.outcome.padEnd(10)}  ${String(turn.rounds).padStart(6)}  ${oneLine(turn.text, 60)}`);
    }
  }
  if (waiting.length > 0) {
    lines.push('', 'Not answered yet (no turn id):');
    for (const message of waiting) lines.push(`  ${when(message.at)}  ${message.username ?? message.owner_id}  #${message.seq} (${message.surface ?? '-'})  ${oneLine(message.text, 60)}`);
  }
  return lines.join('\n');
}

function formatTurn(log: AssistantTurnLog, hq: LogEntry[]): string {
  const context = log.entries.find((entry) => entry.kind === 'context');
  const turnTrace = record(context?.body.trace);
  const replies = log.entries.filter((entry) => entry.kind === 'model');
  const traces = replies.map((entry) => record(entry.body.trace)).filter((trace): trace is Record<string, unknown> => trace !== null && !trace.partial);
  const usage = traces.reduce<{ input: number; cached: number; written: number; output: number }>((sum, trace) => {
    const used = record(trace.usage) ?? {};
    return {
      input: sum.input + count(used.input_tokens), cached: sum.cached + count(used.cache_read_input_tokens),
      written: sum.written + count(used.cache_creation_input_tokens), output: sum.output + count(used.output_tokens),
    };
  }, { input: 0, cached: 0, written: 0, output: 0 });
  const build = record(turnTrace?.build);
  const served = [...new Set(traces.map((trace) => trace.model).filter((model): model is string => typeof model === 'string'))];

  const lines = [
    `Secretary turn ${log.turn}`,
    `  User:     ${log.username ?? log.owner_id}`,
    `  Began:    ${when(log.began)}, last entry ${when(log.ended)} (${seconds(log.ended - log.began)})`,
    `  Outcome:  ${log.outcome}${log.outcome === 'unfinished' ? ' (still running, or cut short when HQ stopped: see the HQ log below)' : ''}`,
    `  Rounds:   ${replies.filter((entry) => !record(entry.body.trace)?.partial).length}`,
  ];
  if (turnTrace) {
    const commit = typeof build?.commit === 'string' ? `${build.commit.slice(0, 12)}${build.dirty ? ' (dirty)' : ''}` : 'unknown';
    lines.push(`  Model:    ${String(turnTrace.model)}${served.length ? ` (answered as ${served.join(', ')})` : ''}, HQ build ${commit}`);
  }
  if (traces.length > 0) {
    lines.push(`  Tokens:   input ${usage.input}, cache read ${usage.cached}, cache written ${usage.written}, output ${usage.output}`);
  } else {
    lines.push('  Trace:    none; this turn ran before HQ kept one, so only what was said is here.');
  }

  const names = new Map<string, string>();
  for (const entry of log.entries) {
    if (entry.kind === 'operator') {
      const todo = typeof entry.body.todo_id === 'string' ? `, about Todo ${entry.body.todo_id}` : '';
      lines.push('', `── ${when(entry.at)}  Boss (${entry.surface ?? '-'}), message #${entry.seq}${todo}`, String(entry.body.text ?? ''));
    } else if (entry.kind === 'event') {
      lines.push('', `── ${when(entry.at)}  ${eventLine(entry.body)}`);
      if (entry.body.type === 'failed' && typeof entry.body.error === 'string') lines.push(entry.body.error);
    } else if (entry.kind === 'context') {
      lines.push('', `── ${when(entry.at)}  Context`, String(entry.body.text ?? ''));
    } else if (entry.kind === 'model') {
      lines.push('', `── ${when(entry.at)}  ${modelHead(entry)}`);
      for (const block of blocks(entry.body.content)) {
        if (block.type === 'thinking') lines.push('[thinking]', String(block.thinking ?? '') || '(empty)');
        else if (block.type === 'redacted_thinking') lines.push('[redacted thinking]');
        else if (block.type === 'text') lines.push('[text]', String(block.text ?? ''));
        else if (block.type === 'tool_use') {
          names.set(String(block.id), String(block.name));
          lines.push(`[call ${String(block.name)} ${String(block.id)}]`, JSON.stringify(block.input ?? {}, null, 2));
        }
      }
    } else {
      lines.push('', `── ${when(entry.at)}  Tool results`);
      for (const result of blocks(entry.body.results)) {
        const id = String(result.tool_use_id);
        const outcome = typeof result.outcome === 'string' ? `, ${result.outcome}` : '';
        const ms = typeof result.ms === 'number' ? `, ${result.ms} ms` : '';
        lines.push(`[result ${names.get(id) ?? '?'} ${id}${outcome}${ms}]`, String(result.content ?? ''));
      }
    }
  }

  if (log.cards.length > 0) {
    lines.push('', 'Cards it opened, as they stand now:');
    for (const { card, started } of log.cards) lines.push(...cardLines(card, started));
  }
  if (log.later.length > 0) {
    lines.push('', 'What became of them:');
    for (const later of log.later) lines.push(`  ${when(later.at)}  ${eventLine(later.event as unknown as Record<string, unknown>)}${later.turn ? `, read by turn ${later.turn}` : ', not yet read by a turn'}`);
  }
  lines.push('', `HQ log lines naming ${log.turn}:`);
  if (hq.length === 0) lines.push('  none (HQ keeps about 2 MiB per tier; older lines have rotated away)');
  else for (const entry of hq) lines.push(`  ${formatLogEntry(entry)}`);
  return lines.join('\n');
}

function modelHead(entry: LoggedEntry): string {
  const trace = record(entry.body.trace);
  if (!trace) return 'Model reply';
  if (trace.partial) return `Model reply, round ${String(trace.round)}: the words streamed before it stopped`;
  const used = record(trace.usage) ?? {};
  const sent = record(trace.sent);
  const parts = [
    `Model reply, round ${String(trace.round)}`,
    seconds(count(trace.ms)),
    `stop ${String(trace.stop_reason ?? '-')}`,
    `input ${count(used.input_tokens)} + cache read ${count(used.cache_read_input_tokens)}, output ${count(used.output_tokens)}`,
  ];
  if (sent) parts.push(`sent ${String(sent.turns)} turn(s) from ${String(sent.from ?? '-')}, ${String(sent.messages)} messages, ${String(sent.chars)} chars`);
  if (typeof trace.id === 'string') parts.push(`id ${trace.id}`);
  return parts.join(' · ');
}

function eventLine(event: Record<string, unknown>): string {
  switch (event.type) {
    case 'card.started':
      return `Boss started card #${String(event.card)}: Todo ${String(event.todo_id)}, ${String(event.sent)} step(s) sent, ${String(event.failed)} failed`;
    case 'card.dismissed':
      return `Boss dismissed card #${String(event.card)}`;
    case 'card.confirmed':
      if (Array.isArray(event.results)) return `Boss confirmed card #${String(event.card)}: ${resultLine(event.results)}${event.running ? '; the last change runs on' : ''}`;
      return `Boss confirmed card #${String(event.card)} (${String(event.kind)}): ${event.ok ? 'sent' : 'the Leader refused it'}`;
    case 'card.settled':
      return `Card #${String(event.card)} finished: ${resultLine(Array.isArray(event.results) ? event.results : [])}`;
    case 'stopped':
      return `Stopped by the Boss${event.round ? `, in round ${String(event.round)}` : ''}`;
    case 'failed': {
      const how = [event.kind, event.status, event.round ? `round ${String(event.round)}` : null, typeof event.ms === 'number' ? seconds(event.ms) : null].filter((part) => part !== undefined && part !== null);
      return `Failed${how.length ? ` (${how.join(', ')})` : ''}, shown as ${String(event.key)}:`;
    }
    default:
      return `Event ${JSON.stringify(event)}`;
  }
}

function cardLines(card: Record<string, unknown>, started: TodoStepRow[]): string[] {
  const body = record(card.body) ?? {};
  const outcome = record(card.outcome);
  const superseded = card.superseded_by ? `, replaced by card ${String(card.superseded_by)}` : '';
  const head = `  #${String(card.number)} ${String(card.kind)}, ${String(card.state)}${superseded}${card.todo_id ? `, Todo ${String(card.todo_id)}${card.todo_title ? ` "${String(card.todo_title)}"` : ''}` : ''}`;
  const lines = [head];
  if (card.kind === 'steps') {
    lines.push(`     ${String(body.summary ?? '')}`, '     Proposed:');
    blocks(body.steps).forEach((step, index) => {
      lines.push(`     ${index + 1}. ${String(step.node)} / ${String(step.project)}, ${String(step.agent)}, ${String(step.approach)}`);
      lines.push(...indent(String(step.prompt ?? '')));
    });
    if (started.length > 0) {
      lines.push('     Started by the Boss:');
      for (const step of started) {
        const error = step.start_error ? record(JSON.parse(step.start_error) as unknown) : null;
        const fate = step.session_id ? `task ${step.session_id}` : error ? `did not start: ${String(error.text ?? error.code)}` : 'no task yet';
        lines.push(`     step ${step.position}. ${step.node} / ${step.project}, ${step.agent}, ${step.approach}${step.mode ? `, mode ${step.mode}` : ''}: ${fate}`);
        lines.push(...indent(step.prompt));
      }
    }
  } else if (card.kind === 'answer') {
    const waiting = record(body.waiting) ?? {};
    const answer = record(body.answer) ?? {};
    const result = blocks(outcome?.actions)[0];
    lines.push(`     ${String(body.node ?? '')} / ${String(body.session_id ?? '')}: ${String(waiting.kind ?? '')} ${String(waiting.id ?? '')} → ${String(answer.choice ?? '')}${result ? `: ${String(result.status)}${result.code ? ` (${String(result.code)})` : ''}` : ''}`);
    if (answer.reason) lines.push(...indent(String(answer.reason)));
    if (Array.isArray(answer.answers)) lines.push(...indent(JSON.stringify(answer.answers)));
  } else if (card.kind === 'actions') {
    // The changes as proposed, then what each did: never a secret, which no row holds.
    lines.push(`     ${String(body.summary ?? '')}${outcome?.status ? `: ${String(outcome.status)}` : ''}`);
    const results = blocks(outcome?.actions);
    blocks(body.actions).forEach((action, index) => {
      const { type, about: _about, ...fields } = action;
      const result = results[index];
      const fate = result ? `: ${String(result.status)}${result.key ? ` (${String(result.key)})` : ''}${result.text ? ` — ${String(result.text)}` : ''}` : '';
      lines.push(`     ${index + 1}. ${String(type)} ${JSON.stringify(fields)}${fate}`);
    });
  } else {
    lines.push(`     ${String(body.node ?? '')} / ${String(body.session_id ?? '')}${body.title ? ` "${String(body.title)}"` : ''}${outcome?.status ? `: ${String(outcome.status)}` : ''}`);
    if (body.text) lines.push(...indent(String(body.text)));
  }
  return lines;
}

/** Each change's result in a card's event, as `1) project.add done; 2) …`. */
function resultLine(results: unknown[]): string {
  return blocks(results).map((result, index) => `${index + 1}) ${String(result.type)} ${String(result.status)}`).join('; ') || 'no changes';
}

function indent(text: string): string[] {
  return text.split('\n').map((line) => `        ${line}`);
}

function blocks(value: unknown): Array<Record<string, unknown>> {
  return Array.isArray(value) ? value.filter((item): item is Record<string, unknown> => !!item && typeof item === 'object') : [];
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function count(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

function seconds(ms: number): string {
  return ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(1)} s`;
}

function oneLine(text: string, width: number): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > width ? `${flat.slice(0, width - 1)}…` : flat;
}

/** Local time to the millisecond, as `boss service-logs` prints it. */
function when(at: number): string {
  const d = new Date(at);
  const pad = (n: number, width = 2) => String(n).padStart(width, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}`;
}
