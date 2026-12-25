// A link to a machine: which one it is, what entered it since power on, and
// the digest of the state it reached. An equal machine that gets the same
// inputs at the same virtual times reaches the same state (docs/wasm.md).
// Everything read here comes from strangers.
// SPDX-License-Identifier: GPL-2.0-or-later

import { isSeed, SEED_BYTES } from '../disk/seed';
import type { PowerOn } from '../vm/power-on';
import { CONSOLE_OP, type Input } from './command-ring';
import { Ad5mCmdOp as Op } from './layout.gen';

export interface SharedMachine extends PowerOn {
  /** 12 hex digits each: of the emulator's directory and of the recipe of the disk. */
  machine: string;
  recipe: string;
  /** Of the firmware on the disk, three numbers. */
  version: string;
  /** The printer's clock at power on, ms, a whole second. */
  startTime: number;
  inputs: readonly Input[];
  /** Virtual time of the state in ns, on a tick, and its SHA-256 in hex. */
  until: bigint;
  digest: string;
  /** Colour of the filament, #rrggbb. */
  filament: string;
}

/** The link is damaged, or from a later version of the page. */
export class BadLink extends Error {}

const PREFIX = '#state=';
/**
 * Names the encoding and all that a run depends on beside the files of its
 * machine and disk: layout.gen.ts, the words shared with QEMU, its arguments
 * and the files made for it. A page meets machines of earlier releases, so
 * whoever changes one of these keeps the earlier way for them, or raises this
 * number, and earlier links are refused. share-link.test.ts watches them.
 */
const FORMAT = 2;
/** The link of v1.0.0, which has no flags: for a machine without any of them. Those pages know this one alone. */
const FORMAT_FIRST = 1;
/** The byte after the format, and what a run needs of it: PowerOn. A page refuses a flag that it does not know, so a later one needs no new number. */
const FLAG_BOOT0 = 1;
/** The seed follows after the head. Only together with FLAG_BOOT0. */
const FLAG_SEED = 2;
const FLAG_HS200 = 4;
/** Bit 3: eMMC transfer times and the sensor's heat, the machine of v1.2.0. One of them alone would need a bit of its own. */
const FLAG_TIMED = 8;
/** Bit 4: one awake Cortex-A7 core runs at its real speed (2 ns/insn at 1008 MHz), the machine of v1.3.0. */
const FLAG_CPU_SPEED = 16;
const FLAGS = FLAG_BOOT0 | FLAG_SEED | FLAG_HS200 | FLAG_TIMED | FLAG_CPU_SPEED;
const TICK_NS = 5_000_000n;
/** A day of virtual time. */
const MAX_TICKS = 24 * 3600 * 200;
const MAX_INPUTS = 100_000;
const MAX_WORDS = 5;
/** More than MAX_INPUTS can take: 4 for the time, 2 for op and count, 5 per word. */
const MAX_BYTES = MAX_INPUTS * (6 + 5 * MAX_WORDS) + 100;
/** Browsers and messengers cut longer addresses. */
export const MAX_LINK = 32_000;
const HEAD = 1 + 6 + 6 + 3 + 5 + 3 + 32;
const OPS: ReadonlySet<number> = new Set([
  Op.AD5M_CMD_TOUCH, Op.AD5M_CMD_FAULT, Op.AD5M_CMD_INPUT, Op.AD5M_CMD_AMBIENT, Op.AD5M_CMD_BED_TILT, Op.AD5M_CMD_MMIO_TRACE, Op.AD5M_CMD_RESET, CONSOLE_OP,
]);

export const isShared = (hash: string): boolean => hash.startsWith(PREFIX);
/** Why no link can hold a run with these inputs up to `until`, as the end of a sentence, or null. */
export function tooMuch(inputs: readonly Input[], until: bigint): string | null {
  if (until > BigInt(MAX_TICKS) * TICK_NS) return 'it has run for more than a day by its own clock, and a link repeats at most that';
  if (inputs.length > MAX_INPUTS) return `it had more than ${MAX_INPUTS.toLocaleString('en')} inputs, for example by long dragging on the display, and a link holds at most that many`;
  return inputs.every((i) => OPS.has(i.op)) ? null : 'something entered it that a link cannot carry';
}

const hex = (b: Uint8Array) => [...b].map((v) => v.toString(16).padStart(2, '0')).join('');

function bytesOf(text: string, length: number): Uint8Array {
  if (text.length !== 2 * length || !/^[0-9a-f]*$/.test(text)) throw new Error(`Not ${length} bytes in hex: ${text}`);
  return Uint8Array.from({ length }, (_, i) => parseInt(text.slice(2 * i, 2 * i + 2), 16));
}

function versionBytes(version: string): number[] {
  const n = /^\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(version) ? version.split('.').map(Number) : [];
  if (n.length !== 3 || n.some((v) => v > 255)) throw new Error(`No version for a link: ${version}`);
  return n;
}

/** Whole ticks; QEMU takes inputs on no other time. */
function ticks(ns: bigint): number {
  if (ns % TICK_NS !== 0n) throw new Error(`Not on a tick: ${ns}`);
  return Number(ns / TICK_NS);
}

export function pack(m: SharedMachine): Uint8Array {
  if (m.seed !== undefined && (!isSeed(m.seed) || m.direct)) throw new Error('No seed for a link');
  const flags = (m.direct ? 0 : FLAG_BOOT0) | (m.seed === undefined ? 0 : FLAG_SEED) | (m.emmc === undefined ? 0 : FLAG_HS200) | (m.timed ? FLAG_TIMED : 0) | (m.cpuSpeed ? FLAG_CPU_SPEED : 0);
  const out: number[] = [...(flags === 0 ? [FORMAT_FIRST] : [FORMAT, flags]), ...bytesOf(m.machine, 6), ...bytesOf(m.recipe, 6), ...versionBytes(m.version)];
  const seconds = m.startTime / 1000;
  for (let i = 4; i >= 0; i--) out.push(Math.floor(seconds / 256 ** i) % 256);
  out.push(...bytesOf(m.filament.slice(1), 3), ...bytesOf(m.digest, 32));
  if (m.seed !== undefined) out.push(...bytesOf(m.seed, SEED_BYTES));
  const number = (v: number) => {
    for (; v > 127; v = Math.floor(v / 128)) out.push((v % 128) | 128);
    out.push(v);
  };
  number(ticks(m.until));
  number(m.inputs.length);
  let last = 0;
  for (const { at, op, words } of m.inputs) {
    const t = ticks(at);
    number(t - last);
    last = t;
    let n = words.length;
    while (n > 0 && words[n - 1] === 0) n--;
    number(op * (MAX_WORDS + 1) + n);
    for (const w of words.slice(0, n)) number(w);
  }
  return Uint8Array.from(out);
}

export function unpack(whole: Uint8Array): SharedMachine {
  const foreign = () => new BadLink('This link is from another version of this page.');
  if (whole[0] !== FORMAT && whole[0] !== FORMAT_FIRST) throw foreign();
  const broken = () => new BadLink('This link is incomplete or damaged.');
  const flags = whole[0] === FORMAT ? whole[1] : 0;
  if (flags === undefined) throw broken();
  if ((flags & ~FLAGS) !== 0) throw foreign();
  const seeded = (flags & FLAG_SEED) !== 0;
  if (seeded && (flags & FLAG_BOOT0) === 0) throw broken();
  // The places are those of the first format.
  const b = whole[0] === FORMAT ? whole.subarray(1) : whole;
  let at = seeded ? HEAD + SEED_BYTES : HEAD;
  if (b.length < at) throw broken();
  const number = (limit: number): number => {
    let v = 0;
    for (let scale = 1; ; scale *= 128) {
      const c = b[at++];
      if (c === undefined || scale > 2 ** 28) throw broken();
      v += (c & 127) * scale;
      if (v > limit) throw broken();
      if (c < 128) return v;
    }
  };
  const seconds = b.subarray(16, 21).reduce((v, c) => v * 256 + c, 0);
  // 2100. The argument of -rtc has four digits for the year.
  if (seconds > 4_102_444_800) throw broken();
  const until = number(MAX_TICKS);
  if (until === 0) throw broken();
  const count = number(MAX_INPUTS);
  const inputs: Input[] = [];
  let time = 0;
  for (let i = 0; i < count; i++) {
    time += number(until - time);
    const code = number(1000);
    const op = Math.floor(code / (MAX_WORDS + 1));
    if (time === 0 || !OPS.has(op)) throw broken();
    const words = [0, 0, 0, 0, 0];
    for (let w = 0; w < code % (MAX_WORDS + 1); w++) words[w] = number(0xffffffff);
    inputs.push({ at: BigInt(time) * TICK_NS, op, words });
  }
  if (at !== b.length) throw broken();
  return {
    machine: hex(b.subarray(1, 7)), recipe: hex(b.subarray(7, 13)), version: b.subarray(13, 16).join('.'), startTime: seconds * 1000,
    direct: (flags & FLAG_BOOT0) === 0, ...(seeded && { seed: hex(b.subarray(HEAD, HEAD + SEED_BYTES)) }), ...((flags & FLAG_HS200) !== 0 && { emmc: 'hs200' as const }),
    ...((flags & FLAG_TIMED) !== 0 && { timed: true as const }),
    ...((flags & FLAG_CPU_SPEED) !== 0 && { cpuSpeed: true as const }),
    filament: `#${hex(b.subarray(21, 24))}`, digest: hex(b.subarray(24, 56)), until: BigInt(until) * TICK_NS, inputs,
  };
}

/** At most `limit` bytes of the stream. */
async function collect(from: ReadableStream<Uint8Array>, limit: number): Promise<Uint8Array> {
  const parts: Uint8Array[] = [];
  let size = 0;
  const reader = from.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > limit) {
      await reader.cancel();
      throw new BadLink('This link is damaged.');
    }
    parts.push(value);
  }
  return new Uint8Array(await new Blob(parts as Uint8Array<ArrayBuffer>[]).arrayBuffer());
}

const through = (b: Uint8Array, how: CompressionStream | DecompressionStream) =>
  new Blob([b as Uint8Array<ArrayBuffer>]).stream().pipeThrough(how) as ReadableStream<Uint8Array>;

/** The fragment of the address. A fragment is not sent to the server of the page. Rejects for a machine that decodeLink() would refuse. */
export async function encodeLink(m: SharedMachine): Promise<string> {
  const why = tooMuch(m.inputs, m.until);
  if (why !== null) throw new Error(`There is no link to this printer: ${why}.`);
  const packed = await collect(through(pack(m), new CompressionStream('deflate-raw')), MAX_BYTES);
  let text = '';
  for (const c of packed) text += String.fromCharCode(c);
  return PREFIX + btoa(text).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

/** Rejects with BadLink, whose message is for the visitor. */
export async function decodeLink(hash: string): Promise<SharedMachine> {
  const text = hash.slice(PREFIX.length);
  if (!isShared(hash) || !/^[\w-]+$/.test(text)) throw new BadLink('This link is incomplete or damaged.');
  let b: Uint8Array;
  try {
    const raw = atob(text.replaceAll('-', '+').replaceAll('_', '/'));
    b = await collect(through(Uint8Array.from(raw, (c) => c.charCodeAt(0)), new DecompressionStream('deflate-raw')), MAX_BYTES);
  } catch (e) {
    throw e instanceof BadLink ? e : new BadLink('This link is incomplete or damaged.');
  }
  return unpack(b);
}
