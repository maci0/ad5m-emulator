// A QEMU under -icount catchup=on with a small guest that writes to the serial line.
// SPDX-License-Identifier: GPL-2.0-or-later

import { test } from 'bun:test';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { type Child, mustRun, start, stop } from '../lib/child.ts';
import { QEMU } from '../lib/paths.ts';
import { Qmp } from '../lib/qmp.ts';
import { discard, temporary } from '../lib/temporary.ts';
import { until } from '../lib/wait.ts';

export const available = existsSync(QEMU);

/** The release builds of QEMU have no `loader` device (scripts/build-bundle-qemu.sh). A case that needs it skips there, and its name says so. */
const hasLoader = available && Bun.spawnSync([QEMU, '-device', 'help'], { timeout: 30_000 }).stdout.toString().includes('name "loader"');

/** A test that loads its guest with Bench.loader(). */
export const withLoader = (name: string, run: () => Promise<void>, ms: number): void =>
  test.skipIf(!hasLoader)(available && !hasLoader ? `${name}, needs a QEMU with the loader device` : name, run, ms);
const LIMIT_S = 60;

export const wait = (what: string, ready: () => boolean | Promise<boolean>): Promise<boolean> => until(what, ready, LIMIT_S, 0.02);

export class Machine {
  private constructor(private readonly path: string, readonly qmp: Qmp) {}

  /** What the guest has written. */
  text(): string {
    return existsSync(`${this.path}.out`) ? readFileSync(`${this.path}.out`, 'latin1') : '';
  }

  async words(board: string, address: number, count: number): Promise<number[]> {
    const cores = (await this.qmp.call('query-cpus-fast')) as { 'cpu-index': number; 'qom-path': string }[];
    const core = cores.find((c) => c['qom-path'].includes(board));
    if (!core) throw new Error(`no core of the ${board}`);
    await this.qmp.call('memsave', { val: address, size: count * 4, filename: `${this.path}.mem`, 'cpu-index': core['cpu-index'] });
    const memory = readFileSync(`${this.path}.mem`);
    return Array.from({ length: count }, (_, i) => memory.readUInt32LE(4 * i));
  }

  /** Stops the machine and returns the argument of -incoming. */
  async save(file: string): Promise<string> {
    await this.qmp.call('stop');
    await this.qmp.call('migrate', { uri: `file:${file}` });
    await wait('the save', async () => ((await this.qmp.call('query-migrate')) as { status?: string }).status === 'completed');
    return `file:${file}`;
  }

  /** After a start with -incoming. */
  async loaded(): Promise<void> {
    await wait('the load', async () => ((await this.qmp.call('query-status')) as { status: string }).status !== 'inmigrate');
  }

  /** `owner` stops the process. */
  static async start(owner: Bench, name: string, args: readonly string[], board = 'ad5m', env: Record<string, string> = {}): Promise<Machine> {
    const path = join(owner.dir, name);
    const child = start([
      QEMU, '-M', board, '-display', 'none', '-monitor', 'none', '-nic', 'none', '-serial', `file:${path}.out`, '-name', 'test,debug-threads=on',
      '-icount', 'shift=0,sleep=on,catchup=on', '-qmp', `unix:${path}.qmp,server=on,wait=off`, ...args,
    ], { env: { ...process.env, ...env } });
    owner.running.push(child);
    return new Machine(path, await Qmp.open(`${path}.qmp`, LIMIT_S, mustRun(child)));
  }
}

/** The files and the machines of one test. */
export class Bench {
  readonly dir = temporary('icount');
  readonly running: Child[] = [];

  file(name: string, data: Uint8Array): string {
    writeFileSync(join(this.dir, name), data);
    return join(this.dir, name);
  }

  start(name: string, args: readonly string[], env?: Record<string, string>): Promise<Machine> {
    return Machine.start(this, name, args, 'ad5m', env);
  }

  /** The arguments for a program of the first Cortex-A7 core that is not a kernel. */
  loader(name: string, data: Uint8Array): string[] {
    return ['-device', `loader,file=${this.file(name, data)},addr=0x41000000,cpu-num=0`];
  }

  async end(): Promise<void> {
    await Promise.all(this.running.map((child) => stop(child)));
    discard(this.dir);
  }
}

/** A library for LD_PRELOAD. */
export function library(bench: Bench, source: string): string {
  const out = join(bench.dir, `${source}.so`);
  const { exitCode, stderr } = Bun.spawnSync([process.env.CC ?? 'cc', '-shared', '-fPIC', '-O2', '-o', out, join(import.meta.dir, source)], { timeout: 60_000 });
  if (exitCode !== 0) throw new Error(stderr.toString());
  return out;
}
