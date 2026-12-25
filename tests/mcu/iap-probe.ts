// Black-box probe of an eboard boot loader: bytes in, bytes and times out.
//
// Usage: bun tests/mcu/iap-probe.ts BOOTLOADER.bin [PROBE ...]
//
// Only the serial link and the application flash are observed. Each probe
// starts a fresh board. Times are seconds since the last byte sent, a little
// below 0 if the board ran ahead; align=on ties virtual time to host time, so
// they are good to some milliseconds on a host that keeps up. ">" is sent, "<"
// is received; "x7" is a repeat count.
// SPDX-License-Identifier: GPL-2.0-or-later

import { run, UsageError } from '../../tools/image/args.ts';
import { discard, temporary } from '../lib/temporary.ts';
import { now } from '../lib/wait.ts';
import { BLOCK, blockFrame } from './iap.ts';
import { bytes, eboard, EBOARD_BIN, emptyEboard, gdbAt, IDLE_SKIP, type Machine, peek, pool } from './machine.ts';

const APP = 0x08010000;
const BANNER = 'Ready.\r\n';
const hex2 = (byte: number): string => byte.toString(16).padStart(2, '0');

class Probe {
  readonly out: string[] = [];
  private sent = now();

  constructor(readonly m: Machine) {}

  send(data: Uint8Array | string, what = `'${data}'`): void {
    this.m.write(data);
    // The bytes need this long on the wire.
    this.sent = now() + (data.length * 11) / 115200;
    this.out.push(`> ${what}`);
  }

  /** Logs everything that arrives until `seconds` after the last send. */
  async listen(seconds: number): Promise<void> {
    let got = '';
    const times: number[] = [];
    for (let left; (left = this.sent + seconds - now()) > 0;) {
      const data = await this.m.listen(left);
      if (!data) break;
      times.push(...new Array<number>(data.length).fill(now() - this.sent));
      got += data.toString('latin1');
    }
    const runs: { text: string; at: number[] }[] = [];
    for (let pos = 0; pos < got.length;) {
      const banner = got.startsWith(BANNER, pos);
      const text = banner ? "'Ready.\\r\\n'" : hex2(got.charCodeAt(pos));
      if (runs.at(-1)?.text !== text) runs.push({ text, at: [] });
      runs.at(-1)!.at.push(times[pos]!);
      pos += banner ? BANNER.length : 1;
    }
    for (const { text, at } of runs) {
      this.out.push(`< ${text} at ${at[0]!.toFixed(3)}${at.length > 1 ? `..${at.at(-1)!.toFixed(3)} x${at.length}` : ''}`);
    }
    this.out.push(`  (listened ${seconds.toFixed(1)} s)`);
    this.sent = now();
  }

  async exchange(data: Uint8Array | string, seconds: number, what?: string): Promise<void> {
    this.send(data, what);
    await this.listen(seconds);
  }

  async ready(): Promise<void> {
    await this.m.recvUntil(BANNER);
    this.sent = now();
  }

  async sync(): Promise<void> {
    await this.ready();
    await this.exchange('C', 2);
  }

  flash(size: number): Promise<Buffer> {
    return this.m.stopped((g) => peek(g, APP, size));
  }

  note(text: string): void {
    this.out.push(`= ${text}`);
  }
}

const [A, B, C] = [3, 5, 7].map((k) => Buffer.from(Array.from({ length: BLOCK }, (_, i) => (i * k + k) & 0xff))) as [Buffer, Buffer, Buffer];
const values = (data: Buffer): string => `{${[...new Set(data)].join(', ')}}`;
const blank = (data: Buffer): boolean => data.every((byte) => byte === 0xff);

/** What it does, and whether the board starts with the stock application in flash. */
const PROBES: Record<string, { body: (p: Probe) => Promise<void>; app?: true }> = {
  banner: { body: (p) => p.listen(3) },
  sync_idle: { body: async (p) => {
    await p.sync();
    await p.exchange('C', 12);
  } },
  boot_app: { app: true, body: async (p) => {
    await p.ready();
    await p.exchange('A', 1.5);
  } },
  boot_empty: { body: async (p) => {
    await p.ready();
    await p.exchange('A', 3);
    await p.exchange('C', 2);
    await p.exchange('A', 2);
  } },
  good_blocks: { body: async (p) => {
    await p.sync();
    for (const [i, data] of [A, B, C.subarray(0, 100)].entries()) {
      await p.exchange(blockFrame(i, data, { fill: 0 }), 0.6, `block ${i}, ${data.length} B, padded 00`);
    }
    const data = await p.flash(4096);
    p.note(`block 0 stored: ${data.subarray(0, 1024).equals(A)}, block 1: ${data.subarray(1024, 2048).equals(B)}`);
    p.note(`block 2 data stored: ${data.subarray(2048, 2148).equals(C.subarray(0, 100))}`);
    p.note(`padding of block 2 in flash: ${values(data.subarray(2148, 3072))}`);
    p.note(`after it: ${values(data.subarray(3072))}`);
    await p.exchange('\x04', 4, '04');
  } },
  // The stock application is in flash; what does 'C' alone erase?
  erase_range: { app: true, body: async (p) => {
    const before = await p.flash(40 * 1024);
    await p.sync();
    p.note(`application before 'C' blank: ${blank(before)}, after: ${blank(await p.flash(40 * 1024))}`);
  } },
  bad_crc: { body: async (p) => {
    await p.sync();
    await p.exchange(blockFrame(0, A), 0.6, 'block 0');
    await p.exchange(blockFrame(1, B, { bad: true }), 0.6, 'block 1 with a wrong CRC');
    await p.exchange(blockFrame(1, B), 0.6, 'block 1');
    await p.exchange(blockFrame(2, C), 0.6, 'block 2');
    p.note(`flash is block 0, 1, 2: ${(await p.flash(3072)).equals(Buffer.concat([A, B, C]))}`);
  } },
  bad_then_eot: { body: async (p) => {
    await p.sync();
    await p.exchange(blockFrame(0, A, { bad: true }), 0.3, 'block 0 with a wrong CRC');
    await p.exchange('\x04', 3, '04');
  } },
  sequence: { body: async (p) => {
    await p.sync();
    await p.exchange(blockFrame(0, A), 0.6, 'block 0');
    await p.exchange(blockFrame(0, A), 0.6, 'block 0 again');
    await p.exchange(blockFrame(9, B), 0.6, 'block numbered 9');
    const data = await p.flash(3 * BLOCK);
    const names = [0, 1, 2].map((i) => data.subarray(i * BLOCK, (i + 1) * BLOCK)).map((d) => (d.equals(A) ? '0' : d.equals(B) ? '9' : blank(d) ? 'blank' : '?'));
    p.note(`flash: ${names.join(', ')}`);
  } },
  short_block: { body: async (p) => {
    await p.sync();
    await p.exchange(blockFrame(0, A).subarray(0, 500), 3, 'first 500 bytes of block 0');
    await p.exchange(blockFrame(0, A), 1, 'block 0');
    p.note(`flash is block 0: ${(await p.flash(BLOCK)).equals(A)}`);
  } },
  stray: { body: async (p) => {
    await p.ready();
    await p.exchange('Z', 1.2);
    await p.exchange('\x04', 3, '04');
  } },
  // 'A' directly after the acknowledge of the end.
  eot_boot: { body: async (p) => {
    const image = bytes(EBOARD_BIN);
    await p.ready();
    p.send('C');
    await p.m.recvUntil('\x06');
    for (let at = 0; at < image.length; at += BLOCK) {
      p.m.write(blockFrame(at / BLOCK, image.subarray(at, at + BLOCK)));
      await p.m.recvUntil('\x06');
    }
    p.note('stock application downloaded');
    p.send('\x04', '04');
    await p.m.recvUntil('\x06');
    p.note('first acknowledge of EOT');
    await p.exchange('A', 3);
    await p.exchange('A', 1);
  } },
  mid_download: { body: async (p) => {
    await p.sync();
    await p.exchange(blockFrame(0, A), 0.6, 'block 0');
    await p.exchange('C', 1);
    await p.exchange('A', 3);
  } },
  eot_first: { body: async (p) => {
    await p.sync();
    await p.exchange('\x04', 4, '04');
  } },
};

async function probe(iap: string, name: string): Promise<string> {
  const { body, app } = PROBES[name]!;
  const dir = temporary('probe');
  try {
    const m = await (app ? eboard : emptyEboard)(dir, ['-icount', 'align=on', ...IDLE_SKIP, ...gdbAt(dir)], iap);
    const p = new Probe(m);
    try {
      await body(p);
    } catch (e) {
      p.out.push(`! ${e instanceof Error ? `${e.constructor.name}: ${e.message}` : String(e)}`);
    } finally {
      await m.close();
    }
    return [`## ${name}`, ...p.out, ''].join('\n');
  } finally {
    discard(dir);
  }
}

const usage = `usage: bun tests/mcu/iap-probe.ts BOOTLOADER.bin [PROBE ...]\nprobes: ${Object.keys(PROBES).join(', ')}`;
await run(usage, async ([iap, ...names]) => {
  if (!iap) throw new UsageError('BOOTLOADER.bin is missing');
  const unknown = names.filter((name) => !Object.hasOwn(PROBES, name));
  if (unknown.length) throw new UsageError(`unknown probe: ${unknown.join(', ')}`);
  for (const text of await pool(2, names.length ? names : Object.keys(PROBES), (name) => probe(iap, name))) console.log(text);
  return 0;
});
