import { readFileSync, statfsSync } from 'node:fs';
import * as os from 'node:os';
import type { NodeAddress, NodeDaemon, NodeHost, NodeResources } from './node-report.js';

/** A machine and the Boss Agent service sampling it, shared by a Node and the Hub. */
export interface SystemReport {
  sampled_at: number;
  host: NodeHost;
  service: NodeDaemon;
  resources: NodeResources;
  network?: NodeAddress[];
}

export interface SystemReportSources {
  version: string;
  startedAt: number;
  system?: SystemReadings;
  now?: () => number;
}

export interface SystemReadings {
  hostname(): string;
  platform(): string;
  release(): string;
  arch(): string;
  uptime(): number;
  loadavg(): number[];
  cpus(): unknown[];
  totalmem(): number;
  /** Memory available to start new work, which on Linux is more than what is free. */
  availablemem(): number;
  homedir(): string;
  statfs(path: string): { bsize: number; blocks: number; bavail: number } | null;
  osName?(): string | null;
  network?(): NodeAddress[];
  swap?(): { total: number; free: number } | null;
  processInfo?(): Pick<NodeDaemon, 'pid' | 'memory'>;
}

export const systemReadings: SystemReadings = {
  hostname: () => os.hostname(),
  platform: () => os.platform(),
  release: () => os.release(),
  arch: () => os.arch(),
  uptime: () => os.uptime(),
  loadavg: () => os.loadavg(),
  cpus: () => os.cpus(),
  totalmem: () => os.totalmem(),
  availablemem: () => memAvailable() ?? os.freemem(),
  homedir: () => os.homedir(),
  statfs: (path) => {
    try {
      const stats = statfsSync(path);
      return { bsize: stats.bsize, blocks: stats.blocks, bavail: stats.bavail };
    } catch {
      return null;
    }
  },
  osName: () => {
    try {
      const match = /^PRETTY_NAME=(?:"([^"]*)"|'([^']*)'|(.+))$/m.exec(readFileSync('/etc/os-release', 'utf8'));
      if (match) return match[1] ?? match[2] ?? match[3] ?? null;
    } catch { /* Other operating systems have no os-release file. */ }
    return os.version();
  },
  network: () => Object.entries(os.networkInterfaces()).flatMap(([name, addresses]) =>
    (addresses ?? []).filter((address) => !address.internal).map(({ address, family }) => ({ name, address, family })),
  ).slice(0, 32),
  swap: () => {
    try {
      const text = readFileSync('/proc/meminfo', 'utf8');
      const total = /^SwapTotal:\s+(\d+)\s+kB$/m.exec(text);
      const free = /^SwapFree:\s+(\d+)\s+kB$/m.exec(text);
      return total && free ? { total: Number(total[1]) * 1024, free: Number(free[1]) * 1024 } : null;
    } catch { return null; }
  },
  processInfo: () => {
    const memory = process.memoryUsage();
    return { pid: process.pid, memory: { rss: memory.rss, heap_used: memory.heapUsed, heap_total: memory.heapTotal } };
  },
};

/** `MemAvailable` from `/proc/meminfo`: free memory plus what the kernel would give back. */
function memAvailable(): number | null {
  try {
    const match = /^MemAvailable:\s+(\d+)\s+kB$/m.exec(readFileSync('/proc/meminfo', 'utf8'));
    return match ? Number(match[1]) * 1024 : null;
  } catch {
    return null;
  }
}

export function readSystemReport(sources: SystemReportSources): SystemReport {
  const system = sources.system ?? systemReadings;
  const sampledAt = (sources.now ?? Date.now)();
  return {
    sampled_at: sampledAt,
    host: {
      hostname: system.hostname(),
      platform: system.platform(),
      release: system.release(),
      arch: system.arch(),
      uptime_s: Math.round(system.uptime()),
      ...(system.osName ? { os_name: system.osName() } : {}),
    },
    service: { version: sources.version, started_at: sources.startedAt, runtime: process.versions.node, ...system.processInfo?.() },
    resources: readResources(system, sampledAt),
    ...(system.network ? { network: system.network() } : {}),
  };
}

const cpuSamples = new WeakMap<SystemReadings, { total: number; idle: number; at: number }>();

function readResources(system: SystemReadings, at: number): NodeResources {
  const load = system.loadavg();
  const home = system.homedir();
  const disk = system.statfs(home);
  const total = system.totalmem();
  const cpus = system.cpus();
  const cpu = cpuReading(system, cpus, at);
  return {
    // Windows reports zeros rather than saying it has no load average.
    load: system.platform() === 'win32' || load.length < 3 ? null : [round(load[0]!), round(load[1]!), round(load[2]!)],
    cpus: cpus.length,
    memory: total > 0 ? { total, available: system.availablemem() } : null,
    disk: disk ? { path: home, total: disk.blocks * disk.bsize, free: disk.bavail * disk.bsize } : null,
    ...(cpu ? { cpu } : {}),
    ...(system.swap ? { swap: system.swap() } : {}),
  };
}

function cpuReading(system: SystemReadings, values: unknown[], at: number): NodeResources['cpu'] | null {
  const cpus = values.filter((cpu): cpu is os.CpuInfo => !!cpu && typeof cpu === 'object' && 'model' in cpu && 'times' in cpu);
  if (cpus.length === 0) return null;
  const total = cpus.reduce((sum, cpu) => sum + Object.values(cpu.times).reduce((a, b) => a + b, 0), 0);
  const idle = cpus.reduce((sum, cpu) => sum + cpu.times.idle, 0);
  const previous = cpuSamples.get(system);
  let usage: number | null = null;
  let sampleMs: number | null = null;
  if (previous && at - previous.at >= 250 && total > previous.total && idle >= previous.idle && idle - previous.idle <= total - previous.total) {
    usage = Math.round((1 - (idle - previous.idle) / (total - previous.total)) * 1000) / 1000;
    sampleMs = at - previous.at;
  }
  cpuSamples.set(system, { total, idle, at });
  return {
    model: cpus[0]?.model || null,
    speed_mhz: cpus[0]?.speed && Number.isFinite(cpus[0].speed) ? cpus[0].speed : null,
    usage, sample_ms: sampleMs,
  };
}

function round(value: number): number {
  return Math.round(value * 100) / 100;
}
