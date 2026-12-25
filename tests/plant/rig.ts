// A Klipper host that drives the plant, and the API to talk to it.
//
// Boards: the machine ad5m-boards with Klipper as a process of this computer
// beside it. KLIPPER is a Klipper tree whose chelper builds for this computer,
// KLIPPY_PYTHON its interpreter, AD5M_CONFIG the stock config directory,
// MCU_IMAGES the directory with the MCU images. Nothing of them is copied into
// the repository. QEMU runs under -icount (off for wall-clock time) and Klipper
// on the same virtual clock through vclock.c, built as VCLOCK. A copy of the
// config gets the pty paths, nothing else changes.
// SPDX-License-Identifier: GPL-2.0-or-later

import assert from 'node:assert/strict';
import { closeSync, constants, mkdtempSync, openSync, readFileSync, readSync, rmSync, writeFileSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { type Child, mustRun, start, stop } from '../lib/child.ts';
import { Connection } from '../lib/connection.ts';
import { given, ROOT } from '../lib/paths.ts';
import { type Json, Qmp } from '../lib/qmp.ts';
import { Twin } from '../lib/twin.ts';
import { now, TimeoutError, until, within } from '../lib/wait.ts';
import { command } from './boards.ts';

export type Fields = { [key: string]: Json };

export function fields(value: Json | undefined): Fields {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new TypeError(`not an object: ${JSON.stringify(value)}`);
  return value;
}

export function number(value: Json | undefined): number {
  if (typeof value !== 'number') throw new TypeError(`not a number: ${JSON.stringify(value)}`);
  return value;
}

/** The mark that ends a message of Klipper's API. */
const END = 0x03;

export abstract class Rig {
  /** Lines that Klipper printed. */
  readonly output: string[] = [];
  /** What a subscription with the response template { dump: 1 } sent. */
  readonly dumps: Fields[] = [];
  private lastId = 0;

  protected constructor(readonly dir: string, readonly twin: Twin, protected readonly alive: () => void) {}

  protected abstract send(request: string): Promise<void>;
  /** The next message of Klipper; a TimeoutError if none comes in time. */
  protected abstract receive(seconds: number): Promise<string>;
  /** Ends all processes. `keep` leaves the directory with the logs. */
  abstract close(keep: boolean): Promise<void>;

  async call(method: string, params: Fields = {}, seconds = 60): Promise<Fields> {
    const id = ++this.lastId;
    const expired = this.limit(seconds);
    await this.send(JSON.stringify({ id, method, params }));
    for (;;) {
      let text = '{}';
      try {
        text = await this.receive(0.2);
      } catch (e) {
        if (!(e instanceof TimeoutError)) throw e;
      }
      const message = fields(JSON.parse(text) as Json);
      if ('output' in message) this.output.push(String(fields(message.params).response));
      else if ('dump' in message) this.dumps.push(fields(message.params));
      else if (message.id === id) {
        if (message.error !== undefined) throw new Error(String(fields(message.error).message));
        return fields(message.result);
      }
      if (expired()) throw new TimeoutError(`${method} ${JSON.stringify(params)} took over ${seconds} s`);
      this.alive();
    }
  }

  /** Klipper forgets this with the connection. */
  protected async subscribe(): Promise<void> {
    await this.call('gcode/subscribe_output', { response_template: { output: 1 } });
  }

  async gcode(script: string, seconds = 60): Promise<void> {
    await this.call('gcode/script', { script }, seconds);
  }

  async query(name: string): Promise<Fields> {
    const answer = await this.call('objects/query', { objects: { [name]: null } });
    return fields(fields(answer.status)[name]);
  }

  async ready(): Promise<void> {
    await until('Klipper ready', async () => {
      const { state, state_message: why } = await this.call('info');
      if (state !== 'ready' && state !== 'startup') throw new Error(`${String(state)}: ${String(why)}`);
      return state === 'ready';
    }, 120, 0.2);
  }

  /** Seconds of the printer. */
  now(): number {
    return this.twin.vtime() / 1e9;
  }

  /** Seconds of the printer until `ready` says yes. */
  async wait(what: string, ready: () => boolean | Promise<boolean>, seconds: number): Promise<number> {
    const start = this.now();
    const expired = this.limit(seconds);
    while (!(await ready())) {
      if (expired()) throw new TimeoutError(`${what}: not within ${seconds} s`);
      await Bun.sleep(50);
    }
    return this.now() - start;
  }

  /** Lets the time of the printer pass. */
  async sleep(seconds: number): Promise<void> {
    const over = this.limit(seconds);
    while (!over()) await Bun.sleep(5);
  }

  /** True once so much time of the printer is over. Throws if it stands still. */
  private limit(seconds: number): () => boolean {
    const end = this.now() + seconds;
    const last = now() + 30 * seconds + 10;
    return () => {
      if (this.now() >= end) return true;
      if (now() > last) throw new TimeoutError('virtual time stands still');
      return false;
    };
  }

  async pos(): Promise<[number, number, number]> {
    const s = await this.twin.state();
    return [s.pos_x, s.pos_y, s.pos_z];
  }

  /** The distance from `want`. M400 returns when the moves are queued up, so let them finish. */
  async at(want: readonly [number, number, number], tolerance: number): Promise<number> {
    await this.gcode('M400');
    await this.sleep(0.3);
    const pos = await this.pos();
    const error = Math.max(...pos.map((v, i) => Math.abs(v - want[i]!)));
    assert(error <= tolerance, `plant at ${pos}, commanded ${want}`);
    return error;
  }
}

/** ns between two publications of the clock: Klipper's clock error times the homing speed is the homing error. */
const PERIOD_NS = Number(process.env.PERIOD_NS ?? 100_000);
// How far the emulator may run ahead of Klipper. This does not protect homing
// with two MCUs, which needs an answer within 25 ms (TRSYNC_TIMEOUT in
// klippy/mcu.py); see guest-motion.ts. A limit of 15 ms did not prevent that
// and cost most of the speed.
const LAG_NS = Number(process.env.LAG_NS ?? 150_000_000);

export class Boards extends Rig {
  private link: Connection | undefined;
  private closing = false;
  private readonly governor: Promise<void>;

  private constructor(dir: string, twin: Twin, private readonly processes: Child[], private readonly beat: BigInt64Array) {
    super(dir, twin, mustRun(processes[0]!));
    this.governor = this.govern();
    // Seen by close().
    this.governor.catch(() => {});
  }

  /** `edit` changes the two config files, `icount` is QEMU's option without "sleep". */
  static async open(name: string, icount: string, edit: (config: string) => string = (c) => c): Promise<Boards> {
    const dir = mkdtempSync(join(ROOT, `.scratch/e2e-${name}.`));
    for (const file of ['printer.cfg', 'printer.base.cfg']) {
      const text = readFileSync(join(given('AD5M_CONFIG'), file), 'utf8');
      writeFileSync(join(dir, file), edit(text.replaceAll('/dev/ttyS1', `${dir}/eboard`).replaceAll('/dev/ttyS5', `${dir}/main`).replaceAll('path: /data/', `path: ${dir}`)));
    }
    const processes: Child[] = [];
    const spawn = (what: string, line: string[], env: Record<string, string> = {}): void => {
      const out = openSync(join(dir, `${what}.out`), 'w');
      processes.push(start(line, { stdout: Bun.file(out), stderr: Bun.file(out), env: { ...process.env, ...env } }));
      closeSync(out);
    };
    try {
      spawn('qemu', [
        ...command(join(dir, 'twin')),
        '-global', `ad5m-twin.period-ns=${PERIOD_NS}`, '-global', `n32g455-soc.idle-skip=${process.env.IDLE_SKIP ?? 'on'}`,
        '-qmp', `unix:${dir}/qmp,server,nowait`, '-qmp', `unix:${dir}/governor,server,nowait`,
        '-d', 'guest_errors,unimp', '-chardev', `pty,id=m,path=${dir}/main`, '-chardev', `pty,id=e,path=${dir}/eboard`,
        '-serial', 'chardev:m', '-serial', 'chardev:e', ...(icount === 'off' ? [] : ['-icount', `${icount},sleep=on`]),
      ]);
      const alive = mustRun(processes[0]!);
      const twin = await Twin.open(join(dir, 'twin'), 10, alive);
      await startEboard(join(dir, 'eboard'), alive);
      writeFileSync(join(dir, 'beat'), new Uint8Array(8));
      const beat = Bun.mmap(join(dir, 'beat'), { shared: true });
      spawn('klippy', [
        // Without -I it takes /tmp/printer, which every instance shares.
        given('KLIPPY_PYTHON'), `${given('KLIPPER')}/klippy/klippy.py`, `${dir}/printer.cfg`, '-l', `${dir}/klippy.log`, '-a', `${dir}/uds`, '-I', `${dir}/tty`,
      ], { LD_PRELOAD: given('VCLOCK'), AD5M_TWIN: `${dir}/twin`, AD5M_BEAT: `${dir}/beat`, AD5M_TWIN_PERIOD: String(PERIOD_NS) });
      return new Boards(dir, twin, processes, new BigInt64Array(beat.buffer, beat.byteOffset, 1));
    } catch (e) {
      for (const p of processes.reverse()) await stop(p, 5);
      throw e;
    }
  }

  /**
   * Pauses the emulator while Klipper lags behind its clock.
   *
   * Klipper sends heater updates 0.3 s ahead. When a busy host does not run it
   * for that long, the MCU would shut down with "Timer too close".
   */
  private async govern(): Promise<void> {
    const qmp = await Qmp.open(join(this.dir, 'governor'), 60, this.alive);
    let paused = false;
    try {
      while (!this.closing) {
        const beat = Number(Atomics.load(this.beat, 0));
        if (beat && paused !== this.twin.vtime() - beat > LAG_NS) {
          paused = !paused;
          await qmp.call(paused ? 'stop' : 'cont');
        }
        await Bun.sleep(2);
      }
    } finally {
      qmp.close();
    }
  }

  protected async send(request: string): Promise<void> {
    if (!this.link) {
      this.link = await Connection.open(join(this.dir, 'uds'), 1, 15, this.alive);
      await this.subscribe();
    }
    this.link.write(`${request}\x03`);
  }

  protected async receive(seconds: number): Promise<string> {
    if (!this.link) throw new Error('not connected');
    return (await this.link.readTo(END, seconds)).toString('utf8').slice(0, -1);
  }

  /** The next call makes a new connection: a restart of Klipper ends the old one. */
  disconnect(): void {
    this.link?.close();
    this.link = undefined;
  }

  /** Sets a property of the plant. */
  async set(property: string, value: number): Promise<void> {
    await Qmp.once(join(this.dir, 'qmp'), 'qom-set', { path: '/machine/plant', property, value }, 60);
  }

  async close(keep: boolean): Promise<void> {
    this.closing = true;
    this.disconnect();
    let fault: unknown;
    try {
      await within('end of the governor', this.governor, 10);
    } catch (e) {
      fault = e;
    }
    // QEMU has ended before the test did, and the test says so.
    try {
      this.alive();
    } catch {
      fault = undefined;
    }
    for (const p of [...this.processes].reverse()) await stop(p, 5);
    if (keep || fault) console.log(`logs kept in ${this.dir}`);
    else rmSync(this.dir, { recursive: true });
    if (fault) throw fault;
  }
}

/**
 * Leaves the loader of the eboard as the stock boot does: 'A', then ACK
 * (ad5m-decomp docs/board-notes/eboard-iap-bootloader.md, 3.3).
 * QEMU has set the pty to raw (util/qemu-openpty.c).
 */
async function startEboard(path: string, alive: () => void): Promise<void> {
  const fd = openSync(path, constants.O_RDWR | constants.O_NOCTTY | constants.O_NONBLOCK);
  const part = Buffer.alloc(4096);
  const read = (): string => {
    try {
      return part.toString('latin1', 0, readSync(fd, part));
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'EAGAIN') return '';
      throw e;
    }
  };
  let got = '';
  try {
    await until("answer of the eboard's boot loader", () => {
      alive();
      got += read();
      if (got.includes('\x06')) return true;
      // It takes 'A' only as a frame of one byte, so send one per banner.
      if (got.endsWith('Ready.\r\n')) {
        got = '';
        writeSync(fd, 'A');
      }
      return false;
    }, 30, 0.01);
  } finally {
    closeSync(fd);
  }
}
