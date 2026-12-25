// Invented inputs for the tests of tools/image.
// SPDX-License-Identifier: GPL-2.0-or-later

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { type Kind, makeTar } from '../../tools/image/tar.ts';

export const sha256 = (data: Uint8Array | string): string => new Bun.CryptoHasher('sha256').update(data).digest('hex');

export const FSTAB = '/dev/root / ext2 rw 0 1\nproc /proc proc defaults 0 0\ntmpfs /dev/shm tmpfs mode=0777 0 0\ntmpfs /tmp tmpfs mode=1777 0 0\n';

/** Bytes that do not repeat, standing in for a vendor file. */
export const pattern = (size: number, seed: number): Buffer =>
  Buffer.from(Array.from({ length: Math.floor(size / 32) + 1 }, (_, i) => sha256(`${seed}:${i}`)).join(''), 'hex').subarray(0, size);

type Files = Record<string, Uint8Array | string>;

/** With the owner of the vendor's packages. */
export const packageTar = (files: Files): Buffer =>
  makeTar(Object.entries(files).map(([name, data]) => ({ name: `./${name}`, kind: 'file', mode: 0o775, uid: 1000, gid: 1000, data: Buffer.from(data) })));

export interface Entry { name: string; kind: Kind; /** Content or link target. */ value?: Uint8Array | string }

export const typedTar = (entries: readonly Entry[]): Buffer =>
  makeTar(entries.map(({ name, kind, value = '' }) => ({
    name, kind, mode: kind === 'directory' ? 0o777 : 0o644, uid: 0, gid: 0,
    ...(kind === 'file' ? { data: Buffer.from(value) } : { target: String(value) }),
  })));

/** A minimal rootfs tar without /proc, /sys, /dev and /tmp, as in the dump. */
export function rootfsTar({ skip = [], extra = {}, links = {} }: { skip?: string[]; extra?: Files; links?: Record<string, string> } = {}): Buffer {
  const files: Files = { 'bin/su': pattern(9000, 1), 'bin/owned': 'owned', 'etc/fstab': FSTAB, ...extra };
  const root = { uid: 0, gid: 0 };
  return makeTar([
    ...['bin', 'etc', 'etc/sub', 'data', 'mnt', 'run', 'root'].filter((d) => !skip.includes(d)).map((d) => ({ name: `./${d}`, kind: 'directory' as const, mode: 0o755, ...root })),
    ...Object.entries(files).map(([name, data]) => ({
      name: `./${name}`, kind: 'file' as const, mode: name === 'bin/su' ? 0o4755 : 0o644, ...(name === 'bin/owned' ? { uid: 123, gid: 45 } : root), data: Buffer.from(data),
    })),
    { name: './bin/su-link', kind: 'link', mode: 0o644, ...root, target: './bin/su' },
    ...Object.entries(links).map(([name, target]) => ({ name: `./${name}`, kind: 'symlink' as const, mode: 0o644, ...root, target })),
  ]);
}

export type AreaEntry = readonly [name: string, sector: number, data: Buffer];

/** A boot area as tools/bootchain writes it; `change` overrides fields of the first entry. */
export function writeArea(path: string, entries: readonly AreaEntry[], change: Record<string, unknown> = {}): string {
  mkdirSync(path);
  let offset = 0;
  const layout = entries.map(([name, sector, data], i) => {
    const entry = { name, file: 'boot-area.bin', file_offset: offset, sector, size: data.length, sha256: sha256(data), ...(i ? {} : change) };
    offset += data.length;
    return entry;
  });
  writeFileSync(join(path, 'boot-area.bin'), Buffer.concat(entries.map(([, , data]) => data)));
  writeFileSync(join(path, 'layout.json'), JSON.stringify(layout));
  return path;
}
