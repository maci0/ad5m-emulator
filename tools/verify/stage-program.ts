#!/usr/bin/env bun
// Collects the files of a version of ad5m-emulator for its release, uploads nothing.
//
// Usage: bun tools/verify/stage-program.ts OUT --programs DIR --public CLONE
//          --commit COMMIT [--native DIR --sources DIR]
//          [--packs DIR]
//
//   OUT             a new directory
//   --programs DIR  the program for each system of native-parts.json, named as in
//                   the release: ad5m-emulator-linux-x64, -windows-x64.exe and so
//                   on, all made from COMMIT
//   --public CLONE  a clone of the public repository that has COMMIT
//   --native DIR    what pin-native.ts wrote, if this version brings a native QEMU
//   --sources DIR   its source archives, from licence_data.py --collect
//   --packs DIR     what packs.ts stage wrote, if this version brings packs: the
//                   programs must have its list inside, and its files go into OUT
//
// OUT gets the programs, the source of COMMIT and SHA256SUMS, and the native QEMU
// that native-parts.json pins for this version, with its licences and sources.
// SPDX-License-Identifier: GPL-2.0-or-later

import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import type { PinnedFile } from '../../web/src/disk/published.ts';
import { ending, NATIVE_FILES, nativeAsset, nativeParts, openSystems, systemName } from '../native.ts';
import { version } from '../package.json' with { type: 'json' };
import { type Archives, QEMU_HAS, readArchives, writeOwnSource } from './packs.ts';
import { systemOf, TABLE } from './pin-native.ts';

const ROOT = resolve(import.meta.dir, '../..');
const RUN_MS = 120_000;
/** The first release whose native QEMU has every option that tools/local.ts gives a new printer. */
const OPTIONS_SINCE = 'v1.2.0';

const sha256 = (data: Uint8Array): string => createHash('sha256').update(data).digest('hex');
function run(cmd: string[]): string {
  const r = Bun.spawnSync(cmd, { timeout: RUN_MS });
  if (!r.success) throw new Error(`${cmd[0]}: ${r.stderr.toString().trim()}`);
  return r.stdout.toString();
}

/** Throws unless `data` is what `want` pins. */
export function pinned(name: string, data: Uint8Array, want: PinnedFile): Uint8Array {
  if (data.length !== want.size || sha256(data) !== want.sha256) throw new Error(`${name} is not the file that is pinned`);
  return data;
}

/** Throws if a QEMU of `table` is from a release before `since`: it would refuse every new printer. */
export function checkRelease(table: string, since = OPTIONS_SINCE): void {
  for (const system of Object.keys(JSON.parse(table) as object)) {
    const { release } = nativeParts(table, system)!;
    if (Bun.semver.order(release, since) < 0) throw new Error(`the native QEMU for ${system} is that of ${release} and lacks the options of new printers: they need ${since}`);
  }
}

/** Throws unless `data`, a qemu-system-arm, has the options that tools/local.ts gives a new printer. */
export function checkOptions(name: string, data: Uint8Array): Uint8Array {
  const text = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  for (const [option, has] of Object.entries(QEMU_HAS)) if (!text.includes(has)) throw new Error(`${name} lacks the option ${option} of new printers`);
  return data;
}

/** Throws unless `data` is the program for `system`, of this version and with this table and this list of packs inside. */
export function checkProgram(name: string, data: Uint8Array, system: string, table: string, own = version, list = ''): Uint8Array {
  if (systemOf(data) !== system) throw new Error(`${name} is no program for ${system}`);
  const text = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  if (!text.includes(`ad5m-emulator ${own}\n`)) throw new Error(`${name} is not version ${own}`);
  if (!text.includes(table)) throw new Error(`${name} was made with another tools/native-parts.json`);
  if (!text.includes(list)) throw new Error(`${name} was made with another published-packs.json`);
  return data;
}

/** Copies the files of `dir` to `out`. One that is in both must be the same. */
export function addFiles(dir: string, out: string): void {
  for (const name of readdirSync(dir)) {
    const [data, path] = [readFileSync(join(dir, name)), join(out, name)];
    if (existsSync(path) && !data.equals(readFileSync(path))) throw new Error(`${name} of ${dir} is another one than that of the program`);
    writeFileSync(path, data);
  }
}

/** The native files that come with this version, for the systems of the table, then the archives that their licences ask for. */
export function nativeOf(table: string, archives: Pick<Archives, 'native' | 'windows' | 'macos'>, own = version): { files: Map<string, PinnedFile>; sources: Map<string, string> } {
  const files = new Map<string, PinnedFile>();
  const sources = new Map<string, string>();
  for (const system of Object.keys(JSON.parse(table) as object)) {
    const parts = nativeParts(table, system)!;
    if (parts.release !== `v${own}`) continue;
    for (const name of NATIVE_FILES) files.set(nativeAsset(name, system), parts.files[name]);
    const needed = archives[({ linux: 'native', windows: 'windows', macos: 'macos' } as const)[system.split('-')[0] as 'linux' | 'windows' | 'macos']];
    if (needed.size === 0) throw new Error(`licence-sources.json does not say what is linked into the native QEMU for ${system}`);
    for (const [name, sum] of needed) sources.set(name, sum);
  }
  return { files, sources };
}

function main(): void {
  const text = { type: 'string' } as const;
  const { values: v, positionals: [out, ...more] } = parseArgs({ allowPositionals: true, options: { programs: text, public: text, commit: text, native: text, sources: text, packs: text } });
  if (!out || more.length > 0 || !v.programs || !v.public || !/^[0-9a-f]{40}$/.test(v.commit ?? '')) throw new Error('usage: stage-program.ts OUT --programs DIR --public CLONE --commit COMMIT (40 digits) [--native DIR --sources DIR] [--packs DIR]');
  if (existsSync(out)) throw new Error(`${out} is there already`);
  const table = readFileSync(TABLE, 'utf8');
  const open = openSystems(table);
  if (open.length > 0) throw new Error(`the native QEMU for ${open.join(', ')} is not pinned`);
  checkRelease(table);
  for (const [path, mine] of [['tools/package.json', readFileSync(join(ROOT, 'tools/package.json'), 'utf8')], ['tools/native-parts.json', table]] as const) {
    if (run(['git', '-C', v.public, 'show', `${v.commit}:${path}`]) !== mine) throw new Error(`${path} of ${v.commit} is another one than here`);
  }
  const { files, sources } = nativeOf(table, readArchives(readFileSync(join(ROOT, 'web/src/licences/data.json'), 'utf8')));
  if (files.size > 0 && (!v.native || !v.sources)) throw new Error(`v${version} brings a native QEMU: --native and --sources are needed`);
  const programs = Object.keys(JSON.parse(table) as object).map((system) => [`ad5m-emulator-${system}${ending(system)}`, system] as const);
  const extra = readdirSync(v.programs).filter((name) => !programs.some(([known]) => known === name));
  if (extra.length > 0) throw new Error(`${v.programs} has other files: ${extra.join(', ')}`);

  const list = v.packs ? readFileSync(join(v.packs, 'published-packs.json'), 'utf8') : '';
  mkdirSync(out, { recursive: true });
  for (const [name, system] of programs) {
    const path = join(out, name);
    writeFileSync(path, checkProgram(name, readFileSync(join(v.programs, name)), system, table, version, list), { mode: 0o755 });
    if (system !== systemName()) continue;
    const said = run([resolve(path), '--version']).trim();
    if (said !== `ad5m-emulator ${version}`) throw new Error(`${name} is ${said}, not ${version}`);
  }
  writeOwnSource(v.public, v.commit!, out);
  for (const [name, want] of files) {
    const data = pinned(name, readFileSync(join(v.native!, name)), want);
    if (name.startsWith('qemu-system-arm')) checkOptions(name, data);
    writeFileSync(join(out, name), data, { mode: 0o755 });
  }
  for (const [name, sum] of sources) {
    const data = readFileSync(join(v.sources!, name));
    if (sha256(data) !== sum) throw new Error(`${name} is not the archive that the licence page names`);
    writeFileSync(join(out, name), data, { flag: 'wx' });
  }
  if (files.size > 0) run([process.execPath, join(ROOT, 'tools/parts-licences.ts'), join(out, 'LICENCES.txt')]);
  if (v.packs) addFiles(v.packs, out);
  const sums = readdirSync(out).sort().map((name) => `${sha256(readFileSync(join(out, name)))}  ${name}\n`).join('');
  writeFileSync(join(out, 'SHA256SUMS'), sums);
  process.stdout.write(sums);
}

if (import.meta.main) {
  try {
    main();
  } catch (e) {
    console.error(`[program] FAIL ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  }
}
