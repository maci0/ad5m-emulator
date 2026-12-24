#!/usr/bin/env bun
// Writes size and SHA-256 of the native QEMU into tools/native-parts.json, from
// the files themselves, so that nobody copies a hash.
//
// Usage: bun tools/verify/pin-native.ts vX.Y.Z OUT SYSTEM=DIR...
//        bun tools/verify/pin-native.ts --check
//
//   vX.Y.Z      the release that will have the files
//   OUT         a directory that gets them under their names in the release
//   SYSTEM=DIR  windows-x64=DIR, where DIR has qemu-system-arm.exe and
//               qemu-img.exe of scripts/build-port-qemu.sh, and so on
//   --check     fails while the files of a system are open; scripts/build-local.sh asks
// SPDX-License-Identifier: GPL-2.0-or-later

import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join, resolve } from 'node:path';
import { ending, NATIVE_FILES, nativeAsset, openSystems } from '../native.ts';

export const TABLE = resolve(import.meta.dir, '../native-parts.json');

/** The system that a program is for, by its header, or null. */
export function systemOf(data: Uint8Array): string | null {
  if (data.length < 64) return null;
  const v = new DataView(data.buffer, data.byteOffset, data.byteLength);
  if (v.getUint32(0) === 0x7f454c46) return v.getUint16(18, true) === 62 ? 'linux-x64' : null;
  // Mach-O of 64 bits: the type of the processor is the second word.
  if (v.getUint32(0, true) === 0xfeedfacf) return { 0x0100000c: 'macos-arm64', 0x01000007: 'macos-x64' }[v.getUint32(4, true)] ?? null;
  const pe = v.getUint32(60, true);
  if (v.getUint16(0) === 0x4d5a && pe + 6 <= data.length && v.getUint32(pe) === 0x50450000) return v.getUint16(pe + 4, true) === 0x8664 ? 'windows-x64' : null;
  return null;
}

/** `text`, a native-parts.json, with the files of `dirs`, which are copied to `out`. */
export function pinNative(text: string, release: string, out: string, dirs: ReadonlyMap<string, string>): string {
  if (!/^v\d+\.\d+\.\d+$/.test(release)) throw new Error(`${release} is no release: vX.Y.Z`);
  const table = JSON.parse(text) as Record<string, unknown>;
  mkdirSync(out, { recursive: true });
  for (const [system, dir] of dirs) {
    if (!(system in table)) throw new Error(`native-parts.json has no ${system}`);
    const files = NATIVE_FILES.map((name) => {
      const path = join(dir, name + ending(system));
      const data = readFileSync(path);
      if (systemOf(data) !== system) throw new Error(`${path} is no program for ${system}`);
      copyFileSync(path, join(out, nativeAsset(name, system)));
      return [name, { size: data.length, sha256: createHash('sha256').update(data).digest('hex') }];
    });
    table[system] = { release, files: Object.fromEntries(files) };
  }
  // One file per line, as the table is written.
  return `${JSON.stringify(table, null, 2).replace(/\{\n\s+"size": (\d+),\n\s+"sha256": "(\w+)"\n\s+\}/g, '{ "size": $1, "sha256": "$2" }')}\n`;
}

if (import.meta.main) {
  try {
    const args = process.argv.slice(2);
    const text = readFileSync(TABLE, 'utf8');
    if (args.length === 1 && args[0] === '--check') {
      const open = openSystems(text);
      if (open.length > 0) throw new Error(`the native QEMU for ${open.join(', ')} is not made yet. Put the files in with tools/verify/pin-native.ts first`);
    } else {
      const [release, out, ...dirs] = args;
      const pairs = dirs.map((d) => d.split(/=(.*)/s).slice(0, 2) as [string, string]);
      if (!release || !out || pairs.length === 0 || pairs.some(([, dir]) => !dir)) throw new Error('usage: pin-native.ts vX.Y.Z OUT SYSTEM=DIR... | --check');
      writeFileSync(TABLE, pinNative(text, release, out, new Map(pairs)));
    }
  } catch (e) {
    console.error(`pin-native.ts: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  }
}
