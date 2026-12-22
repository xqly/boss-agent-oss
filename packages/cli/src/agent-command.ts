import { loadConfig } from '@boss/daemon';
import { translator, type MessageKey } from '@boss/i18n';
import { createLogger, type AgentsState } from '@boss/protocol';
import { isAgentKind } from './agent-catalog.js';
import { integrateAgent } from './agent-integrate.js';
import { AGENT_NAMES, AgentManager } from './agent-manager.js';

const ACTIONS = ['list', 'install', 'update', 'remove'] as const;

/**
 * `boss agent`: the Leader's agents from its own command line, for a Leader without HQ,
 * or one being set up (ADR-0050). The same installs, updates and removals HQ's page
 * starts, run here in the foreground.
 */
export async function runAgentCommand(argv: string[], flags: Map<string, string>): Promise<number> {
  const action = argv[0] as (typeof ACTIONS)[number] | undefined;
  const kind = argv[1];
  if (!action || !ACTIONS.includes(action) || (action !== 'list' && !isAgentKind(kind))) {
    process.stderr.write('usage: boss agent list [--refresh] [--json] | boss agent install|update|remove claude|codex [--config <path>]\n');
    return 2;
  }
  const config = loadConfig(flags.get('config') || undefined);
  const text = translator(config.language);
  const logger = createLogger({ level: 'warn', component: 'agents' });
  const manager = new AgentManager({ config, logger, integrate: async (which, path) => {
    for (const step of await integrateAgent(which, path, { config, logger })) process.stdout.write(`  ⚠ ${text.t(step as MessageKey)}\n`);
  } });
  if (action === 'list') {
    const state = await manager.state(flags.has('refresh'));
    process.stdout.write(flags.has('json') ? `${JSON.stringify(state, null, 2)}\n` : formatAgents(state));
    return 0;
  }
  const before = await manager.state(false);
  const change = action === 'install' && before.agents.find((agent) => agent.kind === kind)?.boss_copy ? 'reinstall' : action;
  const started = await manager.change({ action: change, kind: kind! });
  if (started.error) {
    process.stderr.write(`${text.t(started.error.key as MessageKey, started.error.params)}\n`);
    return 1;
  }
  let last = '';
  for (;;) {
    const state = await manager.state(false);
    const agent = state.agents.find((entry) => entry.kind === kind)!;
    const job = agent.job;
    if (!job) break;
    const line = job.stage === 'downloading' && job.done_bytes !== null
      ? `${job.stage} ${Math.floor(job.done_bytes / 1048576)}${job.total_bytes ? ` / ${Math.ceil(job.total_bytes / 1048576)}` : ''} MB`
      : job.stage;
    if (line !== last && !['succeeded', 'failed', 'cancelled'].includes(job.stage)) { process.stdout.write(`${AGENT_NAMES[kind as 'claude']}: ${line}\n`); last = line; }
    if (job.stage === 'failed') {
      process.stderr.write(`${text.t((job.error?.key ?? 'agentJob.failed') as MessageKey, job.error?.params ?? { agent: AGENT_NAMES[kind as 'claude'], error: '' })}\n`);
      return 1;
    }
    if (job.stage === 'succeeded' || job.stage === 'cancelled') break;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  const after = (await manager.state(true)).agents.find((entry) => entry.kind === kind)!;
  process.stdout.write(action === 'remove' ? `${AGENT_NAMES[kind as 'claude']}: removed\n` : `${AGENT_NAMES[kind as 'claude']}: ${after.version ?? after.error} (${after.path})\n`);
  return 0;
}

function formatAgents(state: AgentsState): string {
  const lines = state.agents.map((agent) => {
    const where = agent.path ? `${agent.source}: ${agent.path}` : 'not installed';
    const version = agent.version ?? agent.error ?? '?';
    const notes = [
      ...(agent.below_minimum ? [`needs ${agent.minimum} or newer`] : []),
      ...(agent.latest && agent.version && agent.latest !== agent.version ? [`latest ${agent.latest}`] : []),
      ...(!agent.enabled ? ['off'] : []),
    ];
    return `${agent.kind.padEnd(7)} ${String(version).padEnd(10)} ${where}${notes.length ? `  (${notes.join(', ')})` : ''}`;
  });
  return `${lines.join('\n')}\ndefault: ${state.default}${state.default === 'auto' ? ` (${state.default_kind ?? 'none'})` : ''}\n`;
}
