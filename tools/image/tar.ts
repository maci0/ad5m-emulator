// Tar archives in memory, with owners, devices and the place of every file,
// which Bun.Archive does not tell. Reads ustar, GNU and pax; writes GNU.
// SPDX-License-Identifier: GPL-2.0-or-later

import { readFileSync, writeSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';

const BLOCK = 512;

export type Kind = 'file' | 'directory' | 'symlink' | 'link' | 'char' | 'block' | 'fifo';
const KINDS: Readonly<Record<string, Kind>> = { '0': 'file', '\0': 'file', '7': 'file', '1': 'link', '2': 'symlink', '3': 'char', '4': 'block', '5': 'directory', '6': 'fifo' };
const LETTERS: Readonly<Record<Kind, string>> = { file: '0', link: '1', symlink: '2', char: '3', block: '4', directory: '5', fifo: '6' };

export interface Member {
  name: string;
  /** 'other' is a type that this module does not know. */
  kind: Kind | 'other';
  mode: number;
  uid: number;
  gid: number;
  size: number;
  /** Of the content, in the archive. */
  offset: number;
  target: string;
  major: number;
  minor: number;
}

function text(raw: Uint8Array): string {
  const end = raw.indexOf(0);
  // Two names must not become the same one.
  return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(end < 0 ? raw : raw.subarray(0, end));
}

function number(raw: Buffer): number {
  // GNU's form for large numbers: the highest bit is set.
  if (raw[0]! & 0x80) {
    const value = BigInt(`0x${raw.toString('hex')}`) & ((1n << BigInt(raw.length * 8 - 1)) - 1n);
    if (raw[0] !== 0x80 || value > Number.MAX_SAFE_INTEGER) throw new Error('tar: number out of range');
    return Number(value);
  }
  const digits = raw.toString('latin1').split('\0')[0]!.trim();
  if (!/^[0-7]*$/.test(digits)) throw new Error('tar: bad number');
  return parseInt(digits || '0', 8);
}

function paxRecords(data: Buffer): Map<string, string> {
  const out = new Map<string, string>();
  for (let pos = 0; pos < data.length && data[pos] !== 0; ) {
    const space = data.indexOf(0x20, pos);
    const length = Number(data.toString('latin1', pos, space));
    if (space < 0 || !Number.isInteger(length) || length < 5 || pos + length > data.length) throw new Error('tar: bad pax header');
    const record = data.subarray(space + 1, pos + length - 1);
    const at = record.indexOf(0x3d);
    out.set(record.toString('latin1', 0, at), record.toString('utf8', at + 1));
    pos += length;
  }
  return out;
}

/** The members of a tar that is not compressed, in their order. */
export function readTar(tar: Buffer): Member[] {
  const members: Member[] = [];
  const global = new Map<string, string>();
  let pax = new Map<string, string>();
  let longName: string | undefined;
  let longTarget: string | undefined;
  for (let pos = 0; pos < tar.length; ) {
    const h = tar.subarray(pos, pos + BLOCK);
    if (h.length < BLOCK) throw new Error('tar: the archive ends in a header');
    if (!h.some(Boolean)) break;
    let sum = 8 * 0x20;
    for (let i = 0; i < BLOCK; i++) if (i < 148 || i >= 156) sum += h[i]!;
    if (number(h.subarray(148, 156)) !== sum) throw new Error(`tar: bad checksum at ${pos}`);
    const type = String.fromCharCode(h[156]!);
    const offset = pos + BLOCK;
    const of = (key: string): string | undefined => pax.get(key) ?? global.get(key);
    const special = 'xgLK'.includes(type);
    const kind = KINDS[type] ?? 'other';
    const size = special ? number(h.subarray(124, 136)) : Number(of('size') ?? number(h.subarray(124, 136)));
    const stored = special || kind === 'file' || kind === 'other' ? size : 0;
    if (offset + stored > tar.length) throw new Error('tar: the archive ends in a file');
    pos = offset + Math.ceil(stored / BLOCK) * BLOCK;
    const data = tar.subarray(offset, offset + stored);
    if (type === 'x') pax = paxRecords(data);
    else if (type === 'g') for (const [key, value] of paxRecords(data)) global.set(key, value);
    else if (type === 'L') longName = text(data);
    else if (type === 'K') longTarget = text(data);
    if (special) continue;
    if ([...pax.keys(), ...global.keys()].some((key) => key.startsWith('GNU.sparse'))) throw new Error('tar: sparse files are not supported');
    let name = of('path') ?? longName;
    if (name === undefined) {
      name = text(h.subarray(0, 100));
      const prefix = h.toString('latin1', 257, 263) === 'ustar\0' ? text(h.subarray(345, 500)) : '';
      if (prefix) name = `${prefix}/${name}`;
    }
    members.push({
      name: name.replace(/\/+$/, ''),
      // Before POSIX a directory was a file whose name ends in a slash.
      kind: type === '\0' && name.endsWith('/') ? 'directory' : kind,
      mode: number(h.subarray(100, 108)) & 0o7777,
      uid: Number(of('uid') ?? number(h.subarray(108, 116))),
      gid: Number(of('gid') ?? number(h.subarray(116, 124))),
      size: stored,
      offset,
      target: of('linkpath') ?? longTarget ?? text(h.subarray(157, 257)),
      major: number(h.subarray(329, 337)),
      minor: number(h.subarray(337, 345)),
    });
    pax = new Map();
    longName = longTarget = undefined;
  }
  return members;
}

/** Data that may be packed with gzip, bzip2 or xz; the last two need their programs. */
export function decompress(data: Buffer, what = 'data'): Buffer {
  if (data[0] === 0x1f && data[1] === 0x8b) return gunzipSync(data);
  const program = data.toString('latin1', 0, 3) === 'BZh' ? 'bzip2' : data.toString('latin1', 1, 5) === '7zXZ' ? 'xz' : null;
  if (!program) return data;
  const run = Bun.spawnSync([program, '-dc'], { stdin: data, maxBuffer: 4e9 });
  if (run.exitCode !== 0) throw new Error(`${program}: ${what}: ${run.stderr.toString()}`);
  return run.stdout;
}

export const readPacked = (path: string): Buffer => decompress(readFileSync(path), path);

export type NewMember = Pick<Member, 'name' | 'mode' | 'uid' | 'gid'> & { kind: Kind; size?: number; target?: string; major?: number; minor?: number };

const padded = (data: Uint8Array): Buffer => {
  const out = Buffer.alloc(Math.ceil(data.length / BLOCK) * BLOCK);
  out.set(data);
  return out;
};

function header(m: NewMember, letter: string, name: Buffer, target: Buffer, mtime: number): Buffer {
  const h = Buffer.alloc(BLOCK);
  const put = (value: number, at: number, length: number): void => {
    const digits = value.toString(8).padStart(length - 1, '0');
    if (value < 0 || digits.length >= length) throw new Error(`tar: ${m.name}: number ${value} does not fit`);
    h.write(digits, at, 'latin1');
  };
  name.copy(h, 0, 0, 100);
  put(m.mode, 100, 8);
  put(m.uid, 108, 8);
  put(m.gid, 116, 8);
  put(m.size ?? 0, 124, 12);
  put(mtime, 136, 12);
  h.write(letter, 156, 'latin1');
  target.copy(h, 157, 0, 100);
  h.write('ustar  ', 257, 'latin1');
  if (m.kind === 'char' || m.kind === 'block') {
    put(m.major ?? 0, 329, 8);
    put(m.minor ?? 0, 337, 8);
  }
  h.fill(0x20, 148, 156);
  h.write(`${h.reduce((a, b) => a + b, 0).toString(8).padStart(6, '0')}\0`, 148, 'latin1');
  return h;
}

/** The header blocks of a member. Its content follows, filled up to 512 bytes. */
export function tarHeader(m: NewMember, mtime = 0): Buffer {
  const name = Buffer.from(m.kind === 'directory' ? `${m.name}/` : m.name);
  const target = Buffer.from(m.target ?? '');
  const long = (letter: string, value: Buffer): Buffer[] => {
    if (value.length <= 100) return [];
    const data = Buffer.concat([value, Buffer.alloc(1)]);
    return [header({ name: '', kind: 'file', mode: 0, uid: 0, gid: 0, size: data.length }, letter, Buffer.from('././@LongLink'), Buffer.alloc(0), 0), padded(data)];
  };
  return Buffer.concat([...long('K', target), ...long('L', name), header(m, LETTERS[m.kind], name, target, mtime)]);
}

/** Two empty blocks: the end of a tar. */
export const TAR_END = Buffer.alloc(2 * BLOCK);

export function makeTar(members: readonly (NewMember & { data?: Uint8Array })[], mtime = 0): Buffer {
  return Buffer.concat([...members.flatMap((m) => [tarHeader({ ...m, size: m.data?.length ?? 0 }, mtime), padded(m.data ?? Buffer.alloc(0))]), TAR_END]);
}

/** Writes all of `data`, at `offset` or where the file stands. */
export function writeAll(fd: number, data: Uint8Array, offset: number | null = null): void {
  for (let done = 0; done < data.length; ) {
    const n = writeSync(fd, data, done, data.length - done, offset === null ? null : offset + done);
    if (n <= 0) throw new Error('Short write');
    done += n;
  }
}
