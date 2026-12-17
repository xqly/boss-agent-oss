import { readSystemReport, type AgentReport, type NodeReport, type SystemReportSources } from '@boss/protocol';

// Preserve the Daemon's existing reader interface and its injectable machine readings.
export { systemReadings, type SystemReadings } from '@boss/protocol';

export interface NodeReportSources extends SystemReportSources {
  /** Supplied and cached by the composer; reading resources starts no agent. */
  describeAgents?: () => Promise<AgentReport[]>;
}

/** What this Node says about itself when asked (`node.query`). */
export async function readNodeReport(sources: NodeReportSources): Promise<NodeReport> {
  const agents = sources.describeAgents ? await sources.describeAgents().catch(() => []) : [];
  const { service, ...system } = readSystemReport(sources);
  return { ...system, daemon: service, agents };
}
