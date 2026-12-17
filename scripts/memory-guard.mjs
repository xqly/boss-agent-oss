// Stops a test process that runs away with the machine's memory.
//
// Nothing else does. A failing strictEqual or deepStrictEqual renders both values at
// depth 1000, even when the test passes its own message, and Node 22 and 24 then diff the
// lines with an algorithm that keeps about 8·n² bytes outside the V8 heap, where no heap
// limit applies. One linkedom element renders as about 250 000 lines, so a failing
// `assert.equal(element, null)` asks for some 450 GiB. On 2026-12-03 such a test grew to
// 22 GB and the kernel's OOM killer took every intern on its Leader with it.
//
// So the runner reads the resident size of every process under it once a second, and kills
// one that passes the limit, saying which test file it was running.
import { readdirSync, readFileSync } from 'node:fs';

// The heaviest test process measured on 2026-12-04 stayed under 0.5 GiB.
export const MEMORY_LIMIT = 4 * 1024 ** 3;

/** Watches `root` and every process under it until the returned function is called. Linux only. */
export function guardMemory(root, { limit = MEMORY_LIMIT, intervalMs = 1000, onKill = () => {} } = {}) {
  if (process.platform !== 'linux') return () => {};
  const timer = setInterval(() => {
    for (const pid of [root, ...descendants(root)]) {
      const rss = residentBytes(pid);
      if (rss <= limit) continue;
      const command = commandLine(pid);
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        continue; // Gone already.
      }
      onKill({ pid, rss, command });
    }
  }, intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}

function descendants(root) {
  const children = new Map();
  for (const name of readdirSync('/proc')) {
    if (!/^\d+$/.test(name)) continue;
    const stat = read(`/proc/${name}/stat`);
    if (!stat) continue;
    // `pid (name) state ppid …`, where the name may itself hold spaces and parentheses.
    const parent = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]);
    children.set(parent, [...(children.get(parent) ?? []), Number(name)]);
  }
  const found = [];
  for (let queue = [root]; queue.length;) {
    for (const pid of children.get(queue.shift()) ?? []) {
      found.push(pid);
      queue.push(pid);
    }
  }
  return found;
}

function residentBytes(pid) {
  const kib = /^VmRSS:\s+(\d+) kB$/m.exec(read(`/proc/${pid}/status`) ?? '')?.[1];
  return kib ? Number(kib) * 1024 : 0;
}

function commandLine(pid) {
  return (read(`/proc/${pid}/cmdline`) ?? '').split('\0').filter(Boolean);
}

function read(path) {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return null;
  }
}
