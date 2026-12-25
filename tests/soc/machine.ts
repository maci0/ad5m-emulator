// The machine ad5m under qtest: registers and memory, without a guest.
// SPDX-License-Identifier: GPL-2.0-or-later

import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { type Child, mustRun, start, stop } from '../lib/child.ts';
import { Connection } from '../lib/connection.ts';
import { QEMU } from '../lib/paths.ts';
import { type Json, Qmp } from '../lib/qmp.ts';
import { QtestLink } from '../lib/qtest.ts';
import { discard, MEMORY, temporary } from '../lib/temporary.ts';
import { Twin } from '../lib/twin.ts';
import { until } from '../lib/wait.ts';

export const available = existsSync(QEMU);

export const DRAM = 0x40000000;

/** 32-bit words as they are in memory. A negative number stands for its low 32 bits. */
export function words(...values: number[]): Buffer {
  const out = Buffer.alloc(4 * values.length);
  values.forEach((v, i) => out.writeUInt32LE(v >>> 0, 4 * i));
  return out;
}

const machines = new Set<Machine>();
const directories: string[] = [];

/** Gone after closeAll(). */
export function newDirectory(): string {
  directories.push(temporary('soc', MEMORY));
  return directories.at(-1)!;
}

/** For afterEach(). */
export async function closeAll(): Promise<void> {
  await Promise.all([...machines].map((m) => m.close()));
  directories.splice(0).forEach(discard);
}

export interface Options {
  /** The network options of QEMU; by default there is none. */
  nic?: readonly string[];
  /** Seconds for one access or step. */
  limit?: number;
}

/** Virtual time moves only with step(). */
export class Machine extends QtestLink {
  private monitor: Promise<Qmp> | undefined;

  private constructor(link: Connection, readonly qemu: Child, readonly dir: string) {
    super(link);
  }

  static async start(args: readonly string[] = [], { nic = ['-nic', 'none'], limit = 30 }: Options = {}): Promise<Machine> {
    const dir = newDirectory();
    let qemu: Child | undefined;
    try {
      const link = await Connection.accept(`${dir}/qtest`, limit, () => {
        qemu = start([
          QEMU, '-M', 'ad5m', '-accel', 'qtest', '-qtest', `unix:${dir}/qtest`, '-qtest-log', 'none', '-qmp', `unix:${dir}/qmp,server=on,wait=off`,
          '-display', 'none', '-monitor', 'none', ...nic, ...args,
        ]);
      });
      const machine = new Machine(link, qemu!, dir);
      machines.add(machine);
      return machine;
    } catch (e) {
      if (qemu) await stop(qemu);
      throw e;
    }
  }

  /** With a twin region, which twin() reads. */
  static async withTwin(args: readonly string[] = [], options: Options = {}): Promise<[Machine, Twin]> {
    const path = `${newDirectory()}/twin`;
    const machine = await Machine.start(['-M', `twin=${path}`, ...args], options);
    return [machine, await Twin.open(path, 10, mustRun(machine.qemu))];
  }

  async qmp(command: string, args: Record<string, Json> = {}): Promise<Json> {
    this.monitor ??= Qmp.open(`${this.dir}/qmp`, 20, mustRun(this.qemu));
    return (await this.monitor).call(command, args);
  }

  /** Waits for an event of QMP that comes after the first call of qmp(). */
  async event(name: string): Promise<void> {
    await until(`event ${name}`, async () => {
      await this.qmp('query-status');
      return (await this.monitor!).events.some((e) => e.event === name);
    }, 10, 0.005);
  }

  /** Until the machine is saved, or loaded. */
  private async migrated(): Promise<void> {
    await until('the migration', async () => {
      const { status } = (await this.qmp('query-migrate')) as { status?: string };
      if (status === 'failed') throw new Error('the machine is not saved or does not load');
      return status === 'completed';
    }, 10);
  }

  /** The machine stands still afterwards. */
  async save(file: string): Promise<void> {
    await this.qmp('migrate', { uri: `file:${file}` });
    await this.migrated();
  }

  /** For a machine that was started with -incoming defer. */
  async load(file: string): Promise<void> {
    await this.qmp('migrate-incoming', { uri: `file:${file}` });
    await this.migrated();
  }

  async byte(addr: number): Promise<number> {
    return Number((await this.cmd(`readb 0x${addr.toString(16)}`))[0]);
  }

  async half(addr: number): Promise<number> {
    return Number((await this.cmd(`readw 0x${addr.toString(16)}`))[0]);
  }

  async close(): Promise<void> {
    machines.delete(this);
    super.close();
    await this.monitor?.then((qmp) => qmp.close(), () => {});
    await stop(this.qemu, 30);
  }
}
