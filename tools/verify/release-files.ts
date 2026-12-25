#!/usr/bin/env bun
// Puts the files that this version of ad5m-emulator loads from its own release
// into OUT: those that published-packs.json and native-parts.json of this commit
// pin for the version in tools/package.json, on this system. Files of earlier
// releases are not among them. Each is compared with its pin.
//
// Usage: bun tools/verify/release-files.ts OUT [DRAFT]
//
//   OUT    a directory. A file that it has already is only compared
//   DRAFT  the id of a release that is not published. gh reads it with GH_TOKEN,
//          which must be allowed to write. Without it the files come from the
//          public release
// SPDX-License-Identifier: GPL-2.0-or-later

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { PinnedFile } from '../../web/src/disk/published.ts';
import { NATIVE_FILES, nativeAsset, nativeParts, systemName } from '../native.ts';
import { version } from '../package.json' with { type: 'json' };
import { download, packAsset, parsePacks, QEMU_FILES, recipeAsset, RELEASES } from './packs.ts';
import { TABLE } from './pin-native.ts';
import { pinned } from './stage-program.ts';

const LIST = resolve(import.meta.dir, '../../web/src/disk/published-packs.json');
const API = 'repos/maci0/ad5m-emulator/releases';
const LOAD_MS = 5 * 60_000;

/** Name and pin of each file that program `own` for `system` loads from release `v${own}`. */
export function filesOf(own: string, system: string, list: string, table: string): Map<string, PinnedFile> {
  const files = new Map<string, PinnedFile>();
  const { release, packs, qemu } = parsePacks(list);
  if (release === `v${own}`) {
    for (const p of packs) files.set(recipeAsset(p.version), p.recipe).set(packAsset(p.version), p.pack);
    if (qemu) for (const part of ['js', 'wasm', 'bootloader'] as const) files.set(QEMU_FILES[part], qemu[part]);
  }
  const native = nativeParts(table, system);
  if (native?.release === `v${own}`) for (const name of NATIVE_FILES) files.set(nativeAsset(name, system), native.files[name]);
  return files;
}

/** What gh prints. */
export type Gh = (args: string[]) => Uint8Array;
const gh: Gh = (args) => {
  const r = Bun.spawnSync(['gh', ...args], { timeout: LOAD_MS, maxBuffer: 2 ** 30 });
  if (!r.success) throw new Error(`gh: ${r.stderr.toString().trim() || r.signalCode || r.exitCode}`);
  return r.stdout;
};

/** Reads files of draft `id` by name. */
export function draftReader(id: string, run: Gh = gh): (name: string) => Uint8Array {
  if (!/^[1-9]\d*$/.test(id)) throw new Error('DRAFT is the id of a release, a number');
  const text = new TextDecoder().decode(run(['api', '--paginate', `${API}/${id}/assets?per_page=100`, '--jq', '.[] | "\\(.id) \\(.name)"']));
  const ids = new Map(text.split('\n').filter(Boolean).map((line) => line.split(' ') as [string, string]).map(([asset, name]) => [name, asset]));
  return (name) => {
    const asset = ids.get(name);
    if (asset === undefined) throw new Error(`${name} is not in draft ${id}`);
    return run(['api', '-H', 'Accept: application/octet-stream', `${API}/assets/${asset}`]);
  };
}

/** Throws at the first file that is not as pinned. */
export async function fill(out: string, files: ReadonlyMap<string, PinnedFile>, read: (name: string, want: PinnedFile) => Uint8Array | Promise<Uint8Array>): Promise<void> {
  mkdirSync(out, { recursive: true });
  for (const [name, want] of files) {
    const path = join(out, name);
    const there = existsSync(path);
    const data = pinned(name, there ? readFileSync(path) : await read(name, want), want);
    if (!there) writeFileSync(path, data);
    console.log(`${name}: ${there ? 'was there' : 'loaded'}, as pinned`);
  }
}

if (import.meta.main) {
  try {
    const [out, draft, ...more] = process.argv.slice(2);
    if (!out || more.length > 0) throw new Error('usage: release-files.ts OUT [DRAFT]');
    const files = filesOf(version, systemName(), readFileSync(LIST, 'utf8'), readFileSync(TABLE, 'utf8'));
    if (files.size === 0) console.log(`v${version} brings no packs and no native QEMU, all parts are in earlier releases`);
    await fill(out, files, draft ? draftReader(draft) : (name, want) => download(`${RELEASES}v${version}/${name}`, want));
  } catch (e) {
    console.error(`[release-files] FAIL ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  }
}
