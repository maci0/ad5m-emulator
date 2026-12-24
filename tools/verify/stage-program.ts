#!/usr/bin/env bun
// Collects the files of a version of ad5m-emulator for its release, uploads nothing.
//
// Usage: bun tools/verify/stage-program.ts OUT --program FILE --public CLONE
//          --commit COMMIT
//
//   OUT       a new directory
//   --program FILE  build/ad5m-emulator, made in a clean clone of COMMIT
//   --public CLONE  a clone of the public repository that has COMMIT
//
// OUT gets the program under its name for each system, the source of COMMIT and
// SHA256SUMS. If native-parts.json says that this version holds the native
// QEMU, it also gets that, out of the archive that release machine-4 has,
// with its licences and its source archives, all compared with their SHA-256.
// SPDX-License-Identifier: GPL-2.0-or-later

import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import type { PinnedFile } from '../../web/src/disk/published.ts';
import { NATIVE_FILES, nativeAsset, nativeParts, systemName } from '../native.ts';
import { version } from '../package.json' with { type: 'json' };
import { download, ownSource, parsePacks, readArchives, RELEASES, writeOwnSource } from './packs.ts';

const ROOT = resolve(import.meta.dir, '../..');
/** The only release with the native QEMU for Linux before v1.0.0. */
const FROM = 'machine-4';
const ARCHIVE = 'ad5m-emulator-native-linux-x64';
const DOWNLOAD_MS = 10 * 60_000;
const RUN_MS = 120_000;
const SYSTEM = 'linux-x64';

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

async function stageNative(out: string): Promise<void> {
  const parts = nativeParts(readFileSync(join(ROOT, 'tools/native-parts.json'), 'utf8'), SYSTEM)!;
  if (parts.release !== `v${version}`) return console.log(`[program] the native QEMU stays in ${parts.release}`);
  const work = mkdtempSync(join(out, '.work-'));
  try {
    const answer = await fetch(`${RELEASES}${FROM}/${ARCHIVE}.tar.gz`, { signal: AbortSignal.timeout(DOWNLOAD_MS) });
    if (!answer.ok) throw new Error(`${ARCHIVE}.tar.gz of ${FROM}: HTTP ${answer.status}`);
    await Bun.write(join(work, 'archive'), await answer.bytes());
    run(['tar', '-xzf', join(work, 'archive'), '-C', work]);
    for (const name of NATIVE_FILES) writeFileSync(join(out, nativeAsset(name, SYSTEM)), pinned(name, readFileSync(join(work, ARCHIVE, name)), parts.files[name]), { mode: 0o755 });
  } finally {
    rmSync(work, { recursive: true });
  }
  run([process.execPath, join(ROOT, 'tools/parts-licences.ts'), join(out, 'LICENCES.txt')]);
  const list = parsePacks(readFileSync(join(ROOT, 'web/src/disk/published-packs.json'), 'utf8'));
  const release = [list, ...(list.earlier ?? [])].find((r) => r.release === FROM);
  if (!release) throw new Error(`published-packs.json does not have ${FROM}`);
  const wanted = readArchives(readFileSync(join(ROOT, 'web/src/licences/data.json'), 'utf8')).native;
  // Our patches, devices and build scripts, as they were for these two files.
  for (const name of [...wanted.keys(), ownSource(release.commit!)]) {
    const want = release.sources.find((s) => s.name === name);
    if (!want || (wanted.get(name) ?? want.sha256) !== want.sha256) throw new Error(`${FROM} does not have ${name} as the licence page names it`);
    writeFileSync(join(out, name), await download(`${RELEASES}${FROM}/${name}`, want, DOWNLOAD_MS));
    console.log(`[program] ${name}`);
  }
}

async function main(): Promise<void> {
  const text = { type: 'string' } as const;
  const { values: v, positionals: [out, ...more] } = parseArgs({ allowPositionals: true, options: { program: text, public: text, commit: text } });
  if (!out || more.length > 0 || !v.program || !v.public || !/^[0-9a-f]{40}$/.test(v.commit ?? '')) throw new Error('usage: stage-program.ts OUT --program FILE --public CLONE --commit COMMIT (40 digits)');
  if (existsSync(out)) throw new Error(`${out} is there already`);
  const said = run([resolve(v.program), '--version']).trim();
  if (said !== `ad5m-emulator ${version}`) throw new Error(`${v.program} is ${said}, not ${version}`);
  const theirs = (JSON.parse(run(['git', '-C', v.public, 'show', `${v.commit}:tools/package.json`])) as { version: string }).version;
  if (theirs !== version) throw new Error(`${v.commit} is version ${theirs}, not ${version}`);
  mkdirSync(out, { recursive: true });
  const program = join(out, `ad5m-emulator-${systemName()}`);
  copyFileSync(v.program, program);
  chmodSync(program, 0o755);
  writeOwnSource(v.public, v.commit!, out);
  await stageNative(out);
  const sums = readdirSync(out).sort().map((name) => `${sha256(readFileSync(join(out, name)))}  ${name}\n`).join('');
  writeFileSync(join(out, 'SHA256SUMS'), sums);
  process.stdout.write(sums);
}

if (import.meta.main) {
  try {
    await main();
  } catch (e) {
    console.error(`[program] FAIL ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  }
}
