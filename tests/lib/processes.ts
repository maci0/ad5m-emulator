// The processes that a test has started, from /proc.
// SPDX-License-Identifier: GPL-2.0-or-later

import { readdirSync, readFileSync } from 'node:fs';

export interface Process {
  pid: number;
  /** In ticks since the computer started: another process with the same number has another one. */
  born: number;
}

/** Null if there is no such file any more. */
function read(pid: number, file: string): string | null {
  try {
    return readFileSync(`/proc/${pid}/${file}`, 'utf8');
  } catch {
    return null;
  }
}

/** State and start time, fields 3 and 22 of proc(5). */
function stat(pid: number): [state: string, born: number] | null {
  const fields = read(pid, 'stat')?.replace(/^[^]*\) /, '').split(' ');
  return fields ? [fields[0]!, Number(fields[19])] : null;
}

/** Every process below `pid`. */
export function below(pid: number): Process[] {
  let threads: string[] = [];
  try {
    threads = readdirSync(`/proc/${pid}/task`);
  } catch {
    // It has ended.
  }
  const children = threads.flatMap((thread) => (read(pid, `task/${thread}/children`) ?? '').split(' ').filter(Boolean).map(Number));
  return children.flatMap((child) => {
    const found = stat(child);
    return found ? [{ pid: child, born: found[1] }, ...below(child)] : [];
  });
}

export function alive({ pid, born }: Process): boolean {
  const found = stat(pid);
  return found !== null && found[0] !== 'Z' && found[1] === born;
}

export const commandLine = ({ pid }: Process): string[] => (read(pid, 'cmdline') ?? '').split('\0');

/** It has a handler for SIGTERM. */
export function handlesSigterm({ pid }: Process): boolean {
  const mask = /^SigCgt:\s*([0-9a-f]+)/m.exec(read(pid, 'status') ?? '');
  return mask !== null && (BigInt(`0x${mask[1]}`) >> 14n & 1n) === 1n;
}

export function killAll(processes: readonly Process[]): void {
  for (const p of processes.filter(alive)) process.kill(p.pid, 'SIGKILL');
}
