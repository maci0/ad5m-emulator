// The end of a request to the USB stick must not depend on the host.
// stick-guest.c works through a list of requests and notes the virtual time at
// which each one ended. The same list runs with an image that answers at once
// and with one that takes 100 ms of the host's time a request: the notes must be
// equal. Every case runs with the default times of the stick and with others.
//
// Usage: QEMU=build/native/qemu-system-arm bun test --timeout 90000 tests/usb/stick-timing.test.ts
//   OLD_QEMU  a QEMU of v1.2.0: its saved machine is loaded too
// SPDX-License-Identifier: GPL-2.0-or-later
import { afterAll, describe, expect, test } from 'bun:test';
import { type Subprocess } from 'bun';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { connect, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const ROOT = new URL('../..', import.meta.url).pathname;
const QEMU = process.env.QEMU ?? join(ROOT, 'build/native/qemu-system-arm');
const { OLD_QEMU } = process.env;
const LIMIT_MS = 60_000;
/** Clocks of the guest's counter in a millisecond. */
const MS = 24_000;
const KIB = 1024;
const NOTES = 0x43000000;

const dir = mkdtempSync(join(tmpdir(), 'stick-'));
afterAll(() => rmSync(dir, { recursive: true }));
const GUEST = join(dir, 'guest.bin');
writeFileSync(GUEST, Buffer.from(readFileSync(join(import.meta.dir, 'stick-guest.b64'), 'latin1'), 'base64'));

/** The numbers are free: only a measured stick can give right ones. */
interface Times { ns: number; rate: number }
const NONE: Times = { ns: 0, rate: 0 };
const SOME: Times = { ns: 300_000, rate: 20_000_000 };
/** Holds a request back long enough for the host to act meanwhile. */
const LONG: Times = { ns: 300_000_000, rate: 0 };

enum Kind { Scsi, Wait, Fill, ClassReset, PortReset, Replug, Poke }
interface Op {
  kind: Kind; len?: number; in?: boolean; buf?: number; part?: number; cdb?: number[];
  cancel?: number; letter?: string; letterAt?: number;
}
interface Note { clock: number; looks: number; left: number; status: number; residue: number; sum: number; late: number }

const be32 = (n: number) => [n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
const be16 = (n: number) => [n >> 8, n & 255];
/** Each request gets its own buffer, so that late data is seen. */
let next = 0x44000000;
function buffer(len: number): number {
  const at = next;
  next += Math.ceil(len / 0x1000) * 0x1000 + 0x1000;
  return at;
}
/** A command with 10 bytes and data of whole blocks. */
function blocks(op: number, lba: number, count: number, more: Partial<Op> = {}, flags = 0): Op {
  const len = count * 512;
  return { kind: Kind.Scsi, len, buf: buffer(len), cdb: [op, flags, ...be32(lba), 0, ...be16(count), 0], ...more };
}
const FUA = 8;
const read = (lba: number, count: number, more: Partial<Op> = {}, flags = 0) =>
  blocks(0x28, lba, count, { in: true, ...more }, flags);
const write = (lba: number, count: number, more: Partial<Op> = {}, flags = 0) => {
  const op = blocks(0x2a, lba, count, more, flags);
  return [{ kind: Kind.Fill, len: op.len, buf: op.buf } as Op, op];
};
const plain = (cdb: number[], more: Partial<Op> = {}): Op => ({ kind: Kind.Scsi, cdb, ...more });
const answer = (cdb: number[], len: number): Op => plain(cdb, { in: true, len, buf: buffer(len) });
const askSense = () => answer([3, 0, 0, 0, 18, 0], 18);
const FLUSH = plain([0x35, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
/** The number of requests in start(). */
const FIRST = 3;
/** The first command gets "power on" as its sense, the second is for real. */
const start = (): Op[] => [plain([0, 0, 0, 0, 0, 0]), answer([3, 0, 0, 0, 18, 0], 18), answer([0x25, 0, 0, 0, 0, 0, 0, 0, 0, 0], 8)];

function encode(ops: Op[]): Uint8Array {
  const out = new DataView(new ArrayBuffer(64 + 64 * ops.length));
  out.setUint32(0, ops.length, true);
  ops.forEach((o, i) => {
    const cdb = o.cdb ?? [];
    const words = [o.kind, o.len ?? 0, Number(o.in ?? false), o.buf ?? 0, o.part ?? 20480, cdb.length,
      o.cancel ?? 0, o.letter?.charCodeAt(0) ?? 0];
    words.forEach((w, n) => out.setUint32(64 + 64 * i + 4 * n, w, true));
    out.setUint32(64 + 64 * i + 48, o.letterAt ?? 10 * MS, true);
    cdb.forEach((b, n) => out.setUint8(64 + 64 * i + 32 + n, b));
  });
  return new Uint8Array(out.buffer);
}

const IMAGE = new Uint8Array(4 * 1024 * KIB);
new Uint32Array(IMAGE.buffer).forEach((_, i, a) => { a[i] = Math.imul(i, 2654435761) ^ 0x5a5a5a5a; });
/** As the guest does it. */
function sum(data: Uint8Array, len = data.length): number {
  let s = len;
  for (const w of new Uint32Array(data.slice().buffer)) s = (Math.imul(s, 31) + w) >>> 0;
  return s;
}

interface Json { [key: string]: Json | string | number | boolean | null | Json[] }
/** `slow`: milliseconds of the host that each request takes, after a burst. */
interface Start { ops?: Op[]; slow?: number; times?: Times; incoming?: string; image?: string; refuse?: boolean; qemu?: string; icount?: boolean; paused?: boolean }

const running = new Set<Machine>();
let count = 0;

class Machine {
  readonly image: string;
  readonly ops: Op[];
  private readonly name = join(dir, `m${count++}`);
  private readonly run: Subprocess;
  private link: Socket | undefined;
  private rest = '';
  private readonly slow: number;
  private readonly answers: ((a: Json) => void)[] = [];

  constructor(start: Start) {
    const { ops = [], slow = 0, times = NONE, incoming, refuse = false, qemu = QEMU, icount = true, paused = false } = start;
    this.ops = ops;
    this.slow = slow;
    this.image = start.image ?? `${this.name}.img`;
    if (!start.image) writeFileSync(this.image, IMAGE);
    writeFileSync(`${this.name}.ops`, encode(ops));
    let node: Json = { driver: 'raw', file: { driver: 'file', filename: this.image } };
    if (refuse) node = { driver: 'blkdebug', image: node, 'inject-error': [
      { event: 'none', iotype: 'read', errno: 5, sector: 2048 }, { event: 'none', iotype: 'write', errno: 5, sector: 3000 }] };
    if (slow) node = { driver: 'throttle', 'throttle-group': 'slow', file: node };
    this.run = Bun.spawn([qemu, '-M', 'ad5m', '-display', 'none', '-monitor', 'none', '-nic', 'none',
      '-serial', `file:${this.name}.out`, ...(icount ? ['-icount', 'shift=0,sleep=on,catchup=on'] : []), ...(paused ? ['-S'] : []),
      '-qmp', `unix:${this.name}.qmp,server=on,wait=off`,
      ...(slow ? ['-object', `throttle-group,id=slow,x-iops-total=${1000 / slow}`] : []),
      '-global', `ad5m-usb-stick.image=json:${JSON.stringify(node)}`,
      ...(times.ns ? ['-global', `usb-storage.x-request-ns=${times.ns}`] : []),
      ...(times.rate ? ['-global', `usb-storage.x-bytes-per-second=${times.rate}`] : []),
      ...(incoming ? ['-incoming', `file:${incoming}`] : [
        '-global', 'ad5m-usb-stick.plugged=on',
        '-device', `loader,file=${this.name}.ops,addr=0x42000000,force-raw=on`,
        '-device', `loader,file=${GUEST},addr=0x41000000,cpu-num=0,force-raw=on`]),
    ], { stdout: 'ignore', stderr: Bun.file(`${this.name}.err`) });
    running.add(this);
  }

  async wait(what: string, ok: () => boolean | Promise<boolean>): Promise<void> {
    const end = performance.now() + LIMIT_MS;
    while (!(await ok())) {
      if (this.run.exitCode !== null || this.run.signalCode !== null) throw new Error(`QEMU ended: ${readFileSync(`${this.name}.err`, 'utf8')}`);
      if (performance.now() > end) throw new Error(`${what}: not within ${LIMIT_MS} ms, serial line "${this.text()}"`);
      await Bun.sleep(5);
    }
  }

  private async open(): Promise<void> {
    await this.wait('QMP', () => new Promise((resolve) => {
      const s = connect(`${this.name}.qmp`);
      s.once('connect', () => { this.link = s; resolve(true); });
      s.once('error', () => resolve(false));
    }));
    this.link!.on('data', (data) => {
      const lines = (this.rest + data.toString()).split('\n');
      this.rest = lines.pop()!;
      for (const line of lines) {
        const a = JSON.parse(line) as Json;
        if ('return' in a || 'error' in a) this.answers.shift()!(a);
      }
    });
    this.link!.on('error', () => {});
    await this.send('qmp_capabilities');
  }

  private send(execute: string, args: Json = {}): Promise<Json> {
    return new Promise((resolve) => {
      this.answers.push(resolve);
      this.link!.write(`${JSON.stringify({ execute, arguments: args })}\n`);
    });
  }

  async ask(command: string, args: Json = {}): Promise<Json> {
    if (!this.link) await this.open();
    const a = await this.send(command, args);
    if (a.error) throw new Error(JSON.stringify(a.error));
    return a.return as Json;
  }

  text(): string {
    try { return readFileSync(`${this.name}.out`, 'latin1'); } catch { return ''; }
  }

  async set(property: string, value: string | boolean): Promise<void> {
    await this.ask('qom-set', { path: '/machine/usb-stick', property, value });
  }

  async save(): Promise<string> {
    const path = `${this.name}.state`;
    await this.ask('stop');
    await this.ask('migrate', { uri: `file:${path}` });
    await this.wait('the save', async () => (await this.ask('query-migrate')).status === 'completed');
    return path;
  }

  /** The words at `at` in the guest's memory. */
  async words(at: number, count: number): Promise<number[]> {
    const file = `${this.name}.words`;
    await this.ask('pmemsave', { val: at, size: 4 * count, filename: file });
    const b = readFileSync(file);
    return Array.from({ length: count }, (_, i) => b.readUInt32LE(4 * i));
  }

  /** Milliseconds of the host that a read of the stick took on average. */
  async late(): Promise<number> {
    interface Stats { qdev?: string; stats: { rd_total_time_ns: number; rd_operations: number } }
    const all = await this.ask('query-blockstats') as unknown as Stats[];
    const own = all.find((b) => b.qdev?.includes('usb-stick'));
    if (!own) throw new Error(`no stick: ${JSON.stringify(all)}`);
    return own.stats.rd_total_time_ns / own.stats.rd_operations / 1e6;
  }

  /** The notes once the guest is through its list of `ops`. */
  async notes(ops = this.ops): Promise<Note[]> {
    await this.wait('the end of the list', () => this.text().endsWith('D'));
    // The limit counts from the request before, so on a busy host less is left
    // of it. Without one a read takes well under a millisecond.
    if (this.slow) expect(await this.late(), 'the late image was late').toBeGreaterThan(10);
    const all = await this.words(NOTES, 8 * ops.length);
    return ops.map((_, i) => {
      const [clock, looks, left, status, residue, sum, late] =
        all.slice(8 * i, 8 * i + 7) as [number, number, number, number, number, number, number];
      return { clock, looks, left, status, residue, sum, late };
    });
  }

  async end(): Promise<void> {
    running.delete(this);
    this.link?.destroy();
    this.run.kill(9);
    await this.run.exited;
  }
}

/** Runs `body` and ends the machines it started. */
function machines(name: string, body: () => Promise<void>): void {
  test(name, async () => {
    try { await body(); } finally { await Promise.all([...running].map((m) => m.end())); }
  }, 90_000);
}
/** What a state has of an end that is held back: kind, bytes, bytes that the open packet had. */
function held(state: string): [number, number, number] | undefined {
  const file = readFileSync(state);
  const at = file.indexOf('usb-storage/end');
  if (at < 0) return undefined;
  const word = (n: number) => file.readUInt32BE(at + 'usb-storage/end'.length + 4 * n);
  return [word(1), word(2), word(3)];
}
/**
 * A machine that goes on from where `first` was when it waited at the dot. It
 * is saved and loaded twice, the second time without running in between.
 */
async function reload(first: Machine, times: Times, part = 0): Promise<Machine> {
  await first.wait('the dot', () => first.text().includes('.'));
  let m = first;
  for (const paused of [true, false]) {
    const state = await m.save();
    if (times.ns) expect(held(state)?.[2], 'an end was held back, and the open packet had its part').toBe(part);
    await m.end();
    const next: Machine = new Machine({ ops: first.ops, incoming: state, image: first.image, times, paused });
    await next.wait('the load', async () => (await next.ask('query-status')).status !== 'inmigrate');
    m = next;
  }
  await m.ask('cont');
  return m;
}

const everything = (): Op[] => {
  const zeros = buffer(512);
  const both = blocks(0x2e, 600, 300);
  const mode = buffer(24);
  const unmap = buffer(24);
  return [
    ...start(),
    read(2048, 1), read(2049, 1), read(100, 240),
    // 7 packets of 20 KiB span the two buffers of 128 KiB
    read(1000, 512), read(3000, 300, { part: 16384 }), read(4001, 257, { part: 512 * 33 }),
    read(2048, 8, {}, FUA),
    ...write(5000, 512), ...write(5600, 257, { part: 512 * 33 }), ...write(5900, 8, {}, FUA), FLUSH,
    read(5000, 512), read(5600, 257), read(5900, 8, {}, FUA),
    plain([0x2f, 0, ...be32(5000), 0, ...be16(64), 0]),
    // WRITE AND VERIFY(10), and VERIFY(10) with data, which QEMU refuses
    { kind: Kind.Fill, len: both.len, buf: both.buf }, both, read(600, 300), blocks(0x2f, 600, 8, {}, 2),
    // MODE SELECT(6) of the caching page, with a write cache
    { kind: Kind.Wait, len: 100 }, plain([0x1a, 8, 8, 0, 24, 0], { in: true, len: 24, buf: mode }),
    plain([0x15, 0x10, 0, 0, 24, 0], { len: 24, buf: mode }),
    // WRITE SAME(16) of zeros, with and without UNMAP, and UNMAP itself
    plain([0x93, 0, 0, 0, 0, 0, ...be32(6200), ...be32(300), 0, 0], { len: 512, buf: zeros }), read(6200, 300),
    { kind: Kind.Poke, buf: unmap, cdb: [0, 22, 0, 16, 0, 0, 0, 0, 0, 0, 0, 0, ...be32(6800)] },
    { kind: Kind.Poke, buf: unmap + 16, cdb: be32(64) },
    plain([0x42, 0, 0, 0, 0, 0, 0, ...be16(24), 0], { len: 24, buf: unmap }),
    plain([0x93, 8, 0, 0, 0, 0, ...be32(6600), ...be32(64), 0, 0], { len: 512, buf: zeros }), read(6600, 64),
    // More announced than the command gives, and less
    { ...read(700, 1), len: 1024, buf: buffer(1024) }, { ...read(700, 4), len: 512, buf: buffer(512) },
    { kind: Kind.ClassReset }, read(10, 16), read(8191, 2), answer([3, 0, 0, 0, 18, 0], 18),
    plain([0x1b, 0, 0, 0, 1, 0]), FLUSH, read(0, 1),
  ];
};

/** In a list, the notes of its reads that ended well have the data of `disk`. */
function rightData(ops: Op[], notes: Note[], disk: Uint8Array): number {
  let seen = 0;
  ops.forEach((o, i) => {
    if (o.cdb?.[0] !== 0x28 || notes[i]!.status || o.len !== 512 * (o.cdb[7]! * 256 + o.cdb[8]!)) return;
    const lba = new DataView(Uint8Array.from(o.cdb).buffer).getUint32(2);
    expect(notes[i]!.sum, `data of request ${i}`).toBe(sum(disk.subarray(lba * 512, lba * 512 + o.len)));
    seen++;
  });
  return seen;
}

for (const [name, times] of [['no time', NONE], ['some time', SOME]] as const) {
  describe(`a stick that takes ${name}`, () => {
    machines('ends every kind of request when the guest can expect it', async () => {
      const ops = everything();
      const runs = [new Machine({ ops, times }), new Machine({ ops, times, slow: 100 })];
      const [fast, slow] = await Promise.all(runs.map((m) => m.notes())) as [Note[], Note[]];
      expect(slow).toEqual(fast);
      // "Power on", the VERIFY with data, and a read over the end of the stick
      expect(ops.filter((_, i) => fast[i]!.status).map((o) => o.cdb?.slice(0, 6))).toEqual([[0, 0, 0, 0, 0, 0], [0x2f, 2, ...be32(600)], [0x28, 0, ...be32(8191)]]);
      expect(rightData(ops, fast, new Uint8Array(readFileSync(runs[0]!.image)))).toBe(15);
      expect(fast.map((n) => n.late)).toEqual(fast.map((n) => n.sum));
    });

    machines('ends a request at the same time while the display is drawn', async () => {
      const ops = [...start(), ...Array.from({ length: 24 }, (_, i) => read(i * 200, 200))];
      const quiet = new Machine({ ops, times });
      const busy = new Machine({ ops, times, slow: 500 });
      let done = false;
      const load = (async () => {
        while (!done) {
          await busy.ask('screendump', { filename: join(dir, 'busy.ppm') });
          await busy.ask('qom-get', { path: '/machine/usb-stick', property: 'plugged' });
        }
      })();
      const notes = await Promise.all([quiet.notes(), busy.notes().finally(() => { done = true; })]);
      await load;
      expect(notes[1]).toEqual(notes[0]);
    });

    machines('refuses a read with an error, not with a standstill', async () => {
      // More than the burst that the late image allows
      const before = Array.from({ length: 12 }, (_, i) => read(i * 8, 8));
      // The second read fails in its first buffer of 128 KiB, the third in its second.
      const ops = [...start(), ...before, read(2040, 8), read(2040, 64), askSense(), read(1700, 512), askSense(),
        write(2996, 8)[1]!, askSense(), read(2049, 8)];
      const runs = [new Machine({ ops, times, refuse: true }), new Machine({ ops, times, refuse: true, slow: 100 })];
      const [fast, slow] = await Promise.all(runs.map((m) => m.notes())) as [Note[], Note[]];
      expect(slow).toEqual(fast);
      expect(fast.slice(FIRST + before.length).map((n) => n.status)).toEqual([0, 1, 0, 1, 0, 1, 0, 0]);
      // ABORTED COMMAND, I/O process terminated
      const sense = Uint8Array.of(0x70, 0, 0xb, 0, 0, 0, 0, 10, 0, 0, 0, 0, 0, 6, 0, 0, 0, 0, 0, 0);
      const senses = ops.flatMap((o, i) => i >= FIRST && o.cdb?.[0] === 3 ? [fast[i]!.sum] : []);
      expect(senses).toEqual([1, 2, 3].map(() => sum(sense, 18)));
    });
  });
}

describe('a request that is held back', () => {
  /** Name, request, when it is given up, and what the open packet has got at the dot. */
  const kinds: [string, () => Op, number, number][] = [
    ['a read', () => read(100, 8, { letter: '.' }), 100, 0],
    // The seventh packet of 20 KiB waits in the second hold for its last 12 KiB.
    ['a packet over two buffers', () => read(1000, 512, { letter: '.', letterAt: 400 * MS }), 500, 8 * KIB],
    ['a packet of a write over two buffers', () => write(5300, 512, { letter: '.', letterAt: 150 * MS })[1]!, 250, 8 * KIB],
    ['a write', () => write(5000, 8, { letter: '.' })[1]!, 100, 0],
    ['a flush', () => ({ ...FLUSH, letter: '.' }), 100, 0],
  ];
  const after = (lba = 5100) => [read(2048, 64), ...write(lba, 16), read(lba, 16)];

  machines('ends after the fixed part and the time of its bytes', async () => {
    const ops = [...start(), { kind: Kind.Wait, len: MS }, read(100, 8), read(100, 240), FLUSH];
    const at = async (times: Times) => {
      const n = (await new Machine({ ops, times }).notes()).map((x) => x.clock / MS);
      return [n[4]! - n[3]!, n[5]! - n[4]!, n[6]! - n[5]!] as const;
    };
    const [none, fixed, rate] = await Promise.all([at(NONE), at({ ns: 20_000_000, rate: 0 }), at({ ns: 0, rate: 2_000_000 })]);
    // The controller looks at its list every few ms at the most.
    const near = (ms: number, want: number) => { expect(ms).toBeGreaterThan(want - 8); expect(ms).toBeLessThan(want + 8); };
    for (const i of [0, 1, 2] as const) near(fixed[i] - none[i], 20);
    near(rate[0] - none[0], 2.048);
    near(rate[1] - none[1], 61.44);
    near(rate[2] - none[2], 0);
  });

  for (const [name, op, giveUp, part] of kinds) {
    machines(`${name}: a pause and a save change nothing`, async () => {
      const request = op();
      // A write is read back after the end, and has to be what was filled in.
      const { len = 0, buf = 0, cdb = [] } = request;
      const back: Op = { ...read(0, len / 512), cdb: [0x28, ...cdb.slice(1)] };
      const isWrite = cdb[0] === 0x2a;
      const ops = [...start(), ...(isWrite ? [{ kind: Kind.Fill, len, buf }] : []), request, ...(isWrite ? [back] : []), ...after()];
      const at = ops.indexOf(request);
      const whole = new Machine({ ops, times: LONG });
      const paused = new Machine({ ops, times: LONG });
      const saved = new Machine({ ops, times: LONG });
      const pauses = (async () => {
        await paused.wait('the dot', () => paused.text().includes('.'));
        for (let i = 0; i < 10; i++) {
          await paused.ask('stop');
          if (i === 0) expect(await paused.words(NOTES + 32 * at, 1), 'the request is open').toEqual([0]);
          await paused.ask('cont');
        }
        return paused.notes();
      })();
      const loaded = reload(saved, LONG, part).then((m) => m.notes());
      const [a, b, c] = await Promise.all([whole.notes(), pauses, loaded]);
      expect(b).toEqual(a);
      expect(c).toEqual(a);
      expect(a.slice(3).map((n) => n.status)).toEqual(a.slice(3).map(() => 0));
      if (isWrite) {
        const filled = new Uint32Array(len / 4).map((_, i) => Math.imul(buf + 4 * i, 2654435761));
        expect(c[at + 1]!.sum, 'what the write left on the stick').toBe(sum(new Uint8Array(filled.buffer)));
      }
    });

    for (const [end, kind] of [['a class reset', Kind.ClassReset], ['a port reset', Kind.PortReset]] as const) {
      machines(`${name}: given up, then ${end}: nothing comes late, live and after a load`, async () => {
        const ops = [...start(), { ...op(), cancel: giveUp * MS }, { kind }, ...start(), ...after(), { kind: Kind.Wait, len: 400 * MS }, ...after(5200)];
        const live = new Machine({ ops, times: LONG });
        const loaded = reload(new Machine({ ops, times: LONG }), LONG, part).then((m) => m.notes());
        const [a, b] = await Promise.all([live.notes(), loaded]);
        expect(b).toEqual(a);
        expect(a[3]!.status & 0x100, 'was given up').toBe(0x100);
        expect(a.map((n) => n.late)).toEqual(a.map((n) => n.sum));
        const rest = a.slice(5 + FIRST);
        expect(rest.map((n) => n.status)).toEqual(rest.map(() => 0));
        rightData(ops.slice(5 + FIRST), rest, new Uint8Array(readFileSync(live.image)));
      });
    }

    machines(`${name}: the stick is pulled out and comes back, live and after a load`, async () => {
      const ops = [...start(), op(), { kind: Kind.Replug }, ...start(), ...after(), { kind: Kind.Wait, len: 400 * MS }, ...after(5200)];
      const replug = async (m: Machine) => {
        await m.wait('the dot', () => m.text().includes('.'));
        await m.set('plugged', false);
        await Bun.sleep(50);
        await m.set('plugged', true);
        return m.notes();
      };
      const live = new Machine({ ops, times: LONG });
      const loaded = reload(new Machine({ ops, times: LONG }), LONG, part).then(async (m) => {
        await m.set('plugged', false);
        await Bun.sleep(50);
        await m.set('plugged', true);
        return m.notes();
      });
      for (const n of await Promise.all([replug(live), loaded])) {
        expect(n[3]!.status & 0x200, 'the pull ended it').toBe(0x200);
        expect(n.map((x) => x.late)).toEqual(n.map((x) => x.sum));
        const rest = n.slice(5 + FIRST);
        expect(rest.map((x) => x.status)).toEqual(rest.map(() => 0));
        rightData(ops.slice(5 + FIRST), rest, new Uint8Array(readFileSync(live.image)));
      }
    });
  }
});

machines('without a virtual clock every kind of request ends as well', async () => {
  const ops = everything();
  const m = new Machine({ ops, icount: false, times: LONG });
  const notes = await m.notes();
  expect(ops.filter((_, i) => notes[i]!.status).length).toBe(3);
  expect(rightData(ops, notes, new Uint8Array(readFileSync(m.image)))).toBe(15);
});

test.skipIf(!OLD_QEMU)('a machine saved by v1.2.0 with the stick in goes on', async () => {
  try {
    const ops = [...start(), read(0, 64), { kind: Kind.Wait, len: 1000 * MS, letter: '.' },
      read(2048, 512), ...write(5100, 16), read(5100, 16)];
    // The stick is idle at the save.
    const m = await reload(new Machine({ ops, qemu: OLD_QEMU }), NONE);
    const n = await m.notes();
    expect(n.slice(3).map((x) => x.status)).toEqual(n.slice(3).map(() => 0));
    expect(rightData(ops, n, new Uint8Array(readFileSync(m.image)))).toBe(3);
  } finally {
    await Promise.all([...running].map((m) => m.end()));
  }
}, 90_000);
