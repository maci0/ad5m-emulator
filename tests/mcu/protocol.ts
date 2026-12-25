// Klipper's serial protocol as the host speaks it (klippy/msgproto.py, src/command.c).
// SPDX-License-Identifier: GPL-2.0-or-later

export type Value = number | Uint8Array;
export type Params = Record<string, Value>;

export function crc16(data: Uint8Array): number {
  let crc = 0xffff;
  for (let byte of data) {
    byte ^= crc & 0xff;
    byte ^= (byte & 0x0f) << 4;
    crc = (((byte << 8) | (crc >> 8)) ^ (byte >> 4) ^ (byte << 3)) & 0xffff;
  }
  return crc;
}

/** The checksum and the end of a frame. */
export function closed(frame: Uint8Array): Buffer {
  const crc = crc16(frame);
  return Buffer.from([...frame, crc >> 8, crc & 0xff, 0x7e]);
}

/** `v`: from -2^31 to 2^32 - 1. */
export function vlq(v: number): number[] {
  const out: number[] = [];
  for (const [bits, high, low] of [[28, 0xc000000, -0x4000000], [21, 0x180000, -0x80000], [14, 0x3000, -0x1000], [7, 0x60, -0x20]] as const) {
    if (v >= high || v < low) out.push((Math.floor(v / 2 ** bits) & 0x7f) | 0x80);
  }
  out.push(v & 0x7f);
  return out;
}

/** The value as int32_t, and where the next one begins. */
export function unvlq(data: Uint8Array, pos: number): [number, number] {
  let byte = data[pos++]!;
  let v = byte & 0x7f;
  if ((byte & 0x60) === 0x60) v |= -0x20;
  while (byte & 0x80) {
    byte = data[pos++]!;
    v = (v << 7) | (byte & 0x7f);
  }
  return [v, pos];
}

/** One line of the dictionary, for example "get_clock" or "clock clock=%u". */
export class Message {
  readonly name: string;
  readonly id: number;
  private readonly fields: [name: string, kind: string][];

  constructor(format: string, id: number) {
    const [name, ...fields] = format.split(' ');
    this.name = name!;
    this.id = id & 0x7f;
    this.fields = fields.map((field) => field.split('=') as [string, string]);
  }

  encode(args: Params): Buffer {
    const names = this.fields.map(([name]) => name);
    if (names.length !== Object.keys(args).length || !names.every((name) => name in args)) throw new Error(`${this.name}: arguments`);
    const values = names.map((name) => args[name]!);
    return Buffer.from([this.id, ...values.flatMap((v) => (typeof v === 'number' ? vlq(v) : [v.length, ...v]))]);
  }

  decode(data: Uint8Array, pos: number): [Params, number] {
    const out: Params = {};
    for (const [name, kind] of this.fields) {
      if (kind.endsWith('s')) {
        const end = pos + 1 + data[pos]!;
        out[name] = data.slice(pos + 1, end);
        pos = end;
      } else {
        const [v, next] = unvlq(data, pos);
        out[name] = kind === '%i' || kind === '%hi' ? v : v >>> 0;
        pos = next;
      }
    }
    return [out, pos];
  }
}

/** What a controller says about itself in answer to "identify". */
export interface Dictionary { commands: Record<string, number>; responses: Record<string, number>; [key: string]: unknown }
