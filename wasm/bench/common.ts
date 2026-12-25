// Shared by the native and browser benchmark runners.
import { readFileSync, readdirSync } from 'node:fs';

export const MARKERS = [
  'Booting Linux', 'Run /init', 'BENCH shell start', 'BENCH sha start',
  'BENCH fork start', 'BENCH end',
] as const;

/** orangepi-pc with one CPU; `dir` ends in a slash. */
export function benchArgs(dir: string): string[] {
  return [
    '-M', 'orangepi-pc', '-display', 'none', '-monitor', 'none', '-serial', 'stdio',
    '-kernel', `${dir}zImage`, '-dtb', `${dir}board.dtb`, '-initrd', `${dir}initrd.gz`,
    '-append', 'console=ttyS0,115200 earlycon=uart,mmio32,0x1c28000 panic=-1 noreboot maxcpus=1',
    '-no-reboot',
  ];
}

export function report(name: string, seen: Map<string, number>): void {
  const at = (m: string) => (seen.has(m) ? (seen.get(m)! / 1000).toFixed(2) : '-');
  console.log(`${name}: ${MARKERS.map((m) => `${m} ${at(m)}`).join(' | ')}`);
}

/** Process IDs of `root` and its descendants. */
function family(root: number): number[] {
  const parent = new Map<number, number>();
  for (const d of readdirSync('/proc')) {
    if (!/^\d+$/.test(d)) continue;
    try {
      const stat = readFileSync(`/proc/${d}/stat`, 'utf8');
      parent.set(Number(d), Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]));
    } catch { /* gone */ }
  }
  return [...parent.keys()].filter((pid) => {
    let p: number | undefined = pid;
    while (p && p !== root) p = parent.get(p);
    return p === root;
  });
}

/** CPU seconds of a process and its descendants, and the resident memory of the largest of them in bytes. */
export function wholeCost(root: number): { cpu: number; rss: number } {
  let cpu = 0;
  let rss = 0;
  for (const pid of family(root)) {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
      const f = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
      cpu += (Number(f[11]) + Number(f[12])) / 100;
      rss = Math.max(rss, Number(f[21]) * 4096);
    } catch { /* gone */ }
  }
  return { cpu, rss };
}

/** Web workers in the browser with this process ID. */
export function workers(root: number): number {
  let n = 0;
  for (const pid of family(root)) {
    try {
      // Firefox has workers of its own in its main process.
      const page = readFileSync(`/proc/${pid}/cmdline`, 'utf8').includes('-contentproc');
      for (const t of readdirSync(`/proc/${pid}/task`)) {
        const name = readFileSync(`/proc/${pid}/task/${t}/comm`, 'utf8');
        if (/^(DedicatedWorker|WebCore: Worker)/.test(name) || (page && name.startsWith('DOM Worker'))) n++;
      }
    } catch { /* gone */ }
  }
  return n;
}

/** CPU seconds of each thread among the descendants of a process, by thread ID. */
export function threadTimes(root: number): Map<string, number> {
  const times = new Map<string, number>();
  for (const pid of family(root)) {
    try {
      for (const t of readdirSync(`/proc/${pid}/task`)) {
        const stat = readFileSync(`/proc/${pid}/task/${t}/stat`, 'utf8');
        const f = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
        times.set(t, (Number(f[11]) + Number(f[12])) / 100);
      }
    } catch { /* gone */ }
  }
  return times;
}

/** The thread that ran most between two results of threadTimes, and for how long. */
export function busiest(from: ReadonlyMap<string, number>, to: ReadonlyMap<string, number>): { tid: string; cpu: number } {
  const best = { tid: '', cpu: 0 };
  for (const [tid, at] of to) {
    const cpu = at - (from.get(tid) ?? 0);
    if (cpu > best.cpu) Object.assign(best, { tid, cpu });
  }
  return best;
}

/** CPU seconds of the busiest thread among the descendants of a process, since they began. */
export const busiestThread = (root: number): { tid: string; cpu: number } => busiest(new Map(), threadTimes(root));
