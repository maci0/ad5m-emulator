// The two controllers with the stock images: starters, serial lines, pin log.
// SPDX-License-Identifier: GPL-2.0-or-later
//
// Read-only inputs, each replaced by the environment variable of its name:
//   AD5M_QEMU, MCU_IMAGES  see tests/lib/paths.ts
//   AD5M_DECOMP            ad5m-decomp checkout, for identify_dict.json
//   AD5M_IAP               eboard boot loader (default: built from firmware/eboard_iap)
//   AD5M_FACTORY_IAP       dump of the factory boot loader

import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { inflateSync } from 'node:zlib';
import { type Child, mustRun, start, stop } from '../lib/child.ts';
import { Connection } from '../lib/connection.ts';
import { GdbRemote } from '../lib/gdb.ts';
import { MCU_IMAGES, QEMU, ROOT } from '../lib/paths.ts';
import { type Json, Qmp } from '../lib/qmp.ts';
import { QtestLink } from '../lib/qtest.ts';
import { now, TimeoutError, within } from '../lib/wait.ts';
import { closed, crc16, type Dictionary, Message, type Params } from './protocol.ts';

export const IAP = process.env.AD5M_IAP ?? join(ROOT, 'build/iap/eboard_iap_64k.bin');
export const FACTORY_IAP = process.env.AD5M_FACTORY_IAP ?? join(MCU_IMAGES, 'ad5mpro_eboard_bootloader.bin');
export const MAINBOARD = join(MCU_IMAGES, 'Mainboard-20230831.bin');
export const EBOARD = join(MCU_IMAGES, 'Eboard-20231012.hex');
export const EBOARD_BIN = join(MCU_IMAGES, 'Eboard-20231012.bin');
export const DICTIONARY = join(process.env.AD5M_DECOMP ?? join(homedir(), 'Projects/ad5m-decomp'), 'lab/mcu-rebrew/src/mcu_boot/identify_dict.json');

// A case may use this much host CPU time in QEMU. A busy host only makes it
// slower; the second limit ends a machine that waits forever.
const CPU_LIMIT = 50;
const WALL_LIMIT = 80;
/** USER_HZ, the unit of the times in /proc, is 100 on every Linux of ours. */
const USER_HZ = 100;

export const IDLE_SKIP = ['-global', 'n32g455-soc.idle-skip=on'];
/** Arguments for every machine that is started. */
export const settings = { icount: ['-icount', 'shift=3,sleep=on'], extra: [] as string[] };

export const CLOCK_HZ = 144_000_000;
export const FLASH = 0x08000000;
export const FLASH_SIZE = 512 * 1024;
export const SRAM = 0x20000000;
export const DWT_CYCCNT = 0xe0001004;

/** The number of a pin named like "C14". */
export const pin = (name: string): number => (name.charCodeAt(0) - 65) * 16 + Number(name.slice(1));

export function check(condition: unknown, what: string): asserts condition {
  if (!condition) throw new Error(what);
}

export const hex = (v: number): string => `0x${v.toString(16)}`;

export const bytes = (path: string): Buffer => readFileSync(path);

/** `data` filled up to `size` bytes. */
export function filled(data: Uint8Array, size: number, fill = 0xff): Buffer {
  const out = Buffer.alloc(Math.max(size, data.length), fill);
  out.set(data);
  return out;
}

export const roundUp = (n: number, unit: number): number => Math.ceil(n / unit) * unit;

/** Little-endian words. */
export function words(...values: number[]): Buffer {
  const out = Buffer.alloc(4 * values.length);
  values.forEach((v, i) => out.writeUInt32LE(v >>> 0, 4 * i));
  return out;
}

/** b.w, less than 1 MB forward. */
export function branch(at: number, to: number): Buffer {
  const off = to - at - 4;
  return Buffer.from(new Uint16Array([0xf000 | (off >> 12), 0xb800 | ((off >> 1) & 0x7ff)]).buffer);
}

/** Host CPU seconds that a process has used. */
export function cpuSeconds(pid: number): number {
  try {
    const fields = readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ').at(-1)!.split(' ');
    return (Number(fields[11]) + Number(fields[12])) / USER_HZ;
  } catch {
    return 0;
  }
}

export interface Event { ns: number; values: number[] }

/** The state of a link to one controller. */
export interface Link { port: number; unread: Buffer; seq: number }

export interface Setup {
  ports?: number;
  /** Write the pin log. */
  log?: boolean;
  /** QOM name of the controller for set_irq_in and for the counters. */
  soc?: string;
}

/** One QEMU with its serial links and pin log. */
export class Machine {
  deadline = now() + WALL_LIMIT;
  readonly logPath: string;
  readonly proc: Child;
  readonly ports: Connection[] = [];
  soc: string;
  link: Link = { port: 0, unread: Buffer.alloc(0), seq: 0 };
  resent = 0;
  /** What the case asked for last, and when. */
  private asked = 'nothing';
  private askedAt = now();
  inbox: [name: string, args: Params][] = [];
  responses = new Map([[0, new Message('identify_response offset=%u data=%.*s', 0)]]);
  commands = new Map([['identify', new Message('identify offset=%u count=%c', 1)]]);
  private qmpLink?: Qmp;
  private qtestLink?: QtestLink;

  private constructor(readonly dir: string, command: string[], setup: Setup) {
    this.logPath = join(dir, 'pins');
    this.soc = setup.soc ?? 'soc';
    this.proc = start(command, { stderr: Bun.file(join(dir, 'stderr')) });
  }

  static async open(dir: string, machine: string, args: readonly string[], setup: Setup = {}): Promise<Machine> {
    const log = setup.log === false ? '' : `,pin-log=${join(dir, 'pins')}`;
    const serial = Array.from({ length: setup.ports ?? 1 }, (_, i) => join(dir, `serial${i}`));
    const m = new Machine(dir, [
      QEMU, '-M', `${machine},analog=0.25${log}`, ...settings.icount,
      '-display', 'none', '-monitor', 'none', '-nodefaults',
      '-qtest', `unix:${join(dir, 'qtest')},server=on,wait=off`, '-qtest-log', 'none',
      ...serial.flatMap((path) => ['-serial', `unix:${path},server=on,wait=on`]),
      ...settings.extra, ...args,
    ], setup);
    try {
      for (const path of serial) {
        // Another line than the first fills up until a case reads it, as on the board.
        m.ports.push(await m.connect(path, m.ports.length > 0));
      }
    } catch (e) {
      await m.close();
      throw e;
    }
    return m;
  }

  async close(): Promise<void> {
    for (const link of [...this.ports, this.qmpLink, this.qtestLink]) link?.close();
    await stop(this.proc, 5);
  }

  private ask(what: string): void {
    this.asked = what;
    this.askedAt = now();
  }

  /**
   * For a case that has reached its limit: what it waited for, and what QEMU
   * and the controller were doing. A line that says "no answer" is a finding
   * too: QEMU's main loop does not run. The program counter needs gdbAt().
   */
  async story(): Promise<string> {
    const lines = [
      `waited ${(now() - this.askedAt).toFixed(1)} s for: ${this.asked}; ${this.resent} frames sent again, next number ${this.link.seq}, `
        + `unread ${this.link.unread.toString('hex') || 'nothing'}, messages ${this.inbox.map(([name]) => name).join(' ') || 'none'}`,
    ];
    const tell = async (what: string, look: () => string | Promise<string>): Promise<void> => {
      try {
        lines.push(`${what}: ${await within(what, Promise.resolve(look()), 5)}`);
      } catch (e) {
        lines.push(`${what}: no answer, ${e instanceof Error ? e.message : String(e)}`);
      }
    };
    const used = cpuSeconds(this.proc.pid);
    await Bun.sleep(500);
    lines.push(`QEMU used ${(cpuSeconds(this.proc.pid) - used).toFixed(2)} s of host CPU in 0.5 s`);
    await tell('threads of QEMU', () => readdirSync(`/proc/${this.proc.pid}/task`).map((id) => {
      const stat = readFileSync(`/proc/${this.proc.pid}/task/${id}/stat`, 'utf8');
      return `${stat.slice(stat.indexOf('(') + 1, stat.lastIndexOf(')'))} ${stat.slice(stat.lastIndexOf(')') + 2)[0]}`;
    }).join(', '));
    if (existsSync(join(this.dir, 'gdb'))) {
      for (let i = 0; i < 4; i++) {
        await tell('controller', async () => {
          const g = await GdbRemote.open(join(this.dir, 'gdb'), 5);
          try {
            const regs: string[] = [];
            for (const name of ['pc', 'lr', 'sp', 'xpsr', 'r0', 'r1', 'r2', 'r3']) regs.push(`${name} ${hex(await g.reg(name))}`);
            // Configurable Fault Status.
            regs.push(`CFSR ${hex(await g.word(0xe000ed28))}`);
            await g.call('D');
            return regs.join(' ');
          } finally {
            g.close();
          }
        });
        await Bun.sleep(20);
      }
    }
    return lines.join('\n');
  }

  /** Seconds that are left to the case, at most `limit`. */
  left(limit = Infinity): number {
    const used = cpuSeconds(this.proc.pid);
    const left = Math.min(this.deadline - now(), CPU_LIMIT - used);
    if (left <= 0) throw new TimeoutError(`case limit, ${used.toFixed(0)} s of host CPU`);
    return Math.min(left, limit);
  }

  /** Until `ready`, or the limit of the case. */
  async until(ready: () => boolean | Promise<boolean>, every = 0.01): Promise<void> {
    while (!(await ready())) {
      this.left();
      await Bun.sleep(every * 1000);
    }
  }

  private connect(path: string, held = false): Promise<Connection> {
    return Connection.open(path, 10, this.left(), () => {
      try {
        mustRun(this.proc)();
      } catch {
        throw new Error(`QEMU exited: ${readFileSync(join(this.dir, 'stderr'), 'utf8')}`);
      }
    }, held);
  }

  // Bytes of a serial line. Without a port: the one of the current link.

  write(data: Uint8Array | string, port = this.link.port): void {
    this.ports[port]!.write(data);
  }

  async recv(port = this.link.port, seconds?: number): Promise<Buffer> {
    const from = this.ports[port]!;
    from.socket.resume();
    const data = await from.read(this.left(seconds));
    check(data.length, 'QEMU closed the serial link');
    return data;
  }

  /** Like recv(), but null if nothing comes. */
  async listen(seconds: number, port = this.link.port): Promise<Buffer | null> {
    try {
      return await this.recv(port, seconds);
    } catch (e) {
      if (!(e instanceof TimeoutError)) throw e;
      this.left();
      return null;
    }
  }

  async recvUntil(want: Uint8Array | string, port = this.link.port): Promise<Buffer> {
    this.ask(`${JSON.stringify(Buffer.from(want).toString('latin1'))} on line ${port}`);
    let data: Buffer = Buffer.alloc(0);
    while (!data.includes(want)) data = Buffer.concat([data, await this.recv(port)]);
    return data;
  }

  /** Reads on and forgets it, for a line that must not fill up. */
  discard(port: number): void {
    const { socket } = this.ports[port]!;
    socket.removeAllListeners('data');
    socket.resume();
    socket.on('data', () => {});
  }

  // Klipper's protocol

  /** Reads once and queues messages. True after a frame with our number. */
  async pump(limit: number): Promise<boolean> {
    const data = await this.listen(limit);
    if (!data) return false;
    let unread = Buffer.concat([this.link.unread, data]);
    let acked = false;
    while (unread.length >= 5) {
      const size = unread[0]!;
      if (size < 5 || size > 64 || (unread[1]! & 0xf0) !== 0x10) {
        unread = unread.subarray(1);
        continue;
      }
      if (unread.length < size) break;
      const frame = unread.subarray(0, size - 3);
      if (unread[size - 1] !== 0x7e || unread.readUInt16BE(size - 3) !== crc16(frame)) {
        unread = unread.subarray(1);
        continue;
      }
      unread = unread.subarray(size);
      if ((frame[1]! & 0x0f) === this.link.seq) acked = true;
      for (let pos = 2; pos < frame.length;) {
        const message = this.responses.get(frame[pos]!);
        if (!message) break;
        const [args, next] = message.decode(frame, pos + 1);
        pos = next;
        if (message.name === 'shutdown' || message.name === 'is_shutdown') throw new Error(`MCU shut down: ${JSON.stringify(args)}`);
        this.inbox.push([message.name, args]);
      }
    }
    this.link.unread = unread;
    return acked;
  }

  /** The next frame of the link; it counts as sent. */
  frame(name: string, args: Params = {}): Buffer {
    const command = this.commands.get(name);
    check(command, `no command ${name}`);
    const body = command.encode(args);
    const frame = closed(Buffer.from([body.length + 5, 0x10 | this.link.seq, ...body]));
    this.link.seq = (this.link.seq + 1) & 0x0f;
    return frame;
  }

  /** Returns when the controller has it. */
  async send(name: string, args: Params = {}): Promise<void> {
    const frame = this.frame(name, args);
    this.ask(`the acknowledge of ${name}`);
    for (;; this.resent++) {
      this.write(frame);
      const again = now() + 3;
      while (now() < again) if (await this.pump(0.5)) return;
    }
  }

  async wait(name: string, limit?: number): Promise<Params> {
    const end = now() + this.left(limit);
    this.ask(`the message ${name}`);
    for (;;) {
      const at = this.inbox.findIndex(([n]) => n === name);
      if (at >= 0) return this.inbox.splice(at, 1)[0]![1];
      if (now() > end) throw new TimeoutError(`no ${name}`);
      await this.pump(0.5);
    }
  }

  async query(reply: string, command: string, args: Params = {}): Promise<Params> {
    this.inbox = this.inbox.filter(([name]) => name !== reply);
    await this.send(command, args);
    return this.wait(reply);
  }

  /** Reads the dictionary and speaks by it from then on. */
  async identify(): Promise<Dictionary> {
    let packed: Buffer = Buffer.alloc(0);
    for (;;) {
      const r = await this.query('identify_response', 'identify', { offset: packed.length, count: 40 });
      check(r.offset === packed.length && r.data instanceof Uint8Array, 'identify offset');
      packed = Buffer.concat([packed, r.data]);
      if (r.data.length < 40) break;
    }
    const info = JSON.parse(inflateSync(packed).toString()) as Dictionary;
    this.commands = new Map(Object.entries(info.commands).map(([format, id]) => [format.split(' ')[0]!, new Message(format, id)]));
    this.responses = new Map(Object.entries(info.responses).map(([format, id]) => [id & 0x7f, new Message(format, id)]));
    return info;
  }

  /** The low 32 bits of the clock. */
  async clock(): Promise<number> {
    return Number((await this.query('clock', 'get_clock')).clock);
  }

  /** Clocks since the start; get_uptime counts the wraps of the counter. */
  async uptime(): Promise<number> {
    const up = await this.query('uptime', 'get_uptime');
    return Number(up.high) * 2 ** 32 + Number(up.clock);
  }

  async configure(oids: number, ...config: [name: string, args: Params][]): Promise<void> {
    await this.send('allocate_oids', { count: oids });
    for (const [name, args] of config) await this.send(name, args);
    await this.send('finalize_config', { crc: 0x1234 });
    const r = await this.query('config', 'get_config');
    check(r.is_config === 1 && r.crc === 0x1234, `config: ${JSON.stringify(r)}`);
  }

  // Pins

  /** The whole lines of the pin log. */
  log(): { ns: number; kind: string; pin: number; values: number[] }[] {
    const text = readFileSync(this.logPath, 'latin1');
    return text.slice(0, text.lastIndexOf('\n') + 1).split('\n').slice(0, -1).map((line) => {
      const [ns, kind, number, ...values] = line.trim().split(/\s+/);
      return { ns: Number(ns), kind: kind!, pin: Number(number), values: values.map(Number) };
    });
  }

  /** Logged events of a pin, with virtual times. */
  pins(kind: string, name: string): Event[] {
    return this.log().filter((e) => e.kind === kind && e.pin === pin(name));
  }

  async waitPins(kind: string, name: string, count: number): Promise<Event[]> {
    this.ask(`${count} events ${kind} of ${name}`);
    for (;;) {
      const events = this.pins(kind, name);
      if (events.length >= count) return events;
      this.left();
      await this.pump(0.05);
    }
  }

  drive(name: string, level: number): Promise<void> {
    return this.setInput('pin-in', pin(name), level);
  }

  /** An input of the controller `soc`. */
  async setInput(name: string, n: number, level: number): Promise<void> {
    await (await this.qtest()).cmd(`set_irq_in /machine/${this.soc} ${name} ${n} ${level}`);
  }

  // Ways in past the serial line

  async qtest(): Promise<QtestLink> {
    return (this.qtestLink ??= new QtestLink(await this.connect(join(this.dir, 'qtest'))));
  }

  /** For a machine started with qmpAt(). */
  async qmp(command: string, args: Record<string, Json> = {}): Promise<Json> {
    this.ask(`QMP ${command}`);
    this.qmpLink ??= await Qmp.open(join(this.dir, 'qmp'), 10, mustRun(this.proc));
    return within(command, this.qmpLink.call(command, args), this.left(10));
  }

  /** A counter of the controller `soc`. */
  async counter(property: string, soc = this.soc): Promise<number> {
    return Number(await this.qmp('qom-get', { path: `/machine/${soc}`, property }));
  }

  async migrated(): Promise<void> {
    await this.until(async () => {
      const got = await this.qmp('query-migrate') as Record<string, Json>;
      check(got.status !== 'failed', JSON.stringify(got));
      return got.status === 'completed';
    }, 0.02);
  }

  /** For a machine started with gdbAt(): it stands still while `look` runs. */
  async stopped<T>(look: (g: GdbRemote) => Promise<T>): Promise<T> {
    this.ask('the debugger');
    const g = await GdbRemote.open(join(this.dir, 'gdb'), this.left(10));
    try {
      const got = await look(g);
      await g.call('D');
      return got;
    } finally {
      g.close();
    }
  }
}

export const gdbAt = (dir: string): string[] => ['-gdb', `unix:${join(dir, 'gdb')},server=on,wait=off`];
export const qmpAt = (dir: string): string[] => ['-qmp', `unix:${join(dir, 'qmp')},server=on,wait=off`];

/** Writes memory through a debugger. */
export async function poke(g: GdbRemote, addr: number, data: Uint8Array): Promise<void> {
  check((await g.call(`M${addr.toString(16)},${data.length.toString(16)}:${Buffer.from(data).toString('hex')}`)) === 'OK', `write ${hex(addr)}`);
}

/** Reads memory through a debugger. */
export async function peek(g: GdbRemote, addr: number, size: number): Promise<Buffer> {
  const parts: Buffer[] = [];
  for (let at = 0; at < size; at += 1024) {
    parts.push(Buffer.from(await g.call(`m${(addr + at).toString(16)},${Math.min(1024, size - at).toString(16)}`), 'hex'));
  }
  return Buffer.concat(parts);
}

export const mainboard = (dir: string, extra: readonly string[] = [], setup: Setup = {}): Promise<Machine> =>
  Machine.open(dir, 'ad5m-mainboard', ['-kernel', MAINBOARD, ...extra], setup);

export const eboard = (dir: string, extra: readonly string[] = [], iap = IAP, app = EBOARD): Promise<Machine> =>
  Machine.open(dir, 'ad5m-eboard', ['-bios', iap, '-kernel', app, ...extra]);

/** An eboard without an application. */
export function emptyEboard(dir: string, extra: readonly string[] = [], iap = IAP): Promise<Machine> {
  const app = join(dir, 'empty');
  writeFileSync(app, '');
  return eboard(dir, extra, iap, app);
}

/** The mainboard is at port 0, the eboard at port 7. `busy`: Cortex-A7 cores that compute next to them. */
export const both = (dir: string, extra: readonly string[] = [], { busy = 0, ...setup }: Setup & { busy?: number } = {}): Promise<Machine> =>
  Machine.open(dir, `ad5m-mcus,eboard-app=${EBOARD},busy-cores=${busy}`, ['-bios', IAP, '-kernel', MAINBOARD, ...extra], { ports: 8, ...setup });

/** Builds our boot loader into `out`; the first run fetches the compiler. */
export async function buildIap(out: string, ...flags: string[]): Promise<string> {
  const build = Bun.spawn([join(ROOT, 'scripts/build-iap.sh'), out, ...flags], { stdin: 'ignore', stdout: 'ignore', stderr: 'pipe', timeout: 600_000 });
  const told = await new Response(build.stderr).text();
  check((await build.exited) === 0, `build-iap.sh: ${told}`);
  return join(out, 'eboard_iap_64k.bin');
}

/** Builds the default boot loader, unless AD5M_IAP names one. */
export async function ownIap(): Promise<string> {
  return process.env.AD5M_IAP ?? buildIap(dirname(IAP));
}

/** The first of `paths` that is not there. */
export const missing = (...paths: string[]): string | undefined => paths.find((path) => !existsSync(path));

/** Runs `work` for all `items`, `jobs` at a time; the results come in the order of `items`. */
export async function pool<T, R>(jobs: number, items: readonly T[], work: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.max(1, jobs) }, async () => {
    while (next < items.length) {
      const at = next++;
      out[at] = await work(items[at]!);
    }
  }));
  return out;
}

// The stock firmware

export async function eboardBoot(m: Machine): Promise<void> {
  await m.recvUntil('Ready.\r\n');
  m.write('A');
  await m.recvUntil('\x06');
}

export function checkDictionary(info: Dictionary): void {
  check(Bun.deepEquals(info, JSON.parse(readFileSync(DICTIONARY, 'utf8'))), 'identify dictionary differs from identify_dict.json');
}

/** Resets through the firmware. Returns all bytes up to its new start. */
export async function warmReset(m: Machine): Promise<Buffer> {
  m.write(m.frame('reset'));
  m.link = { ...m.link, unread: Buffer.alloc(0), seq: 0 };
  // The acknowledge comes first. A command sent before "starting" is lost.
  const starting = [...m.responses.values()].find((message) => message.name === 'starting')!;
  return m.recvUntil(closed(Buffer.from([6, 0x10, starting.id])));
}
