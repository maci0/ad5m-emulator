// Start options of the printers in these tests: those that the page gives a
// new printer of a visitor. The only place that chooses them, for every build,
// the base of a comparison included.
//   START not set: from the entry of the release with exactly this .wasm in
//     published-packs.json; a build that is in no release starts as the newest one
//   START=emmc=hs200,timed,cpu-speed or a part of it, START=none: these, for all builds
// A saved machine goes on only with the options it was started with. They lie
// beside it in FILE.start. A state without that file was saved before
// 25 December 2026, without any.
// SPDX-License-Identifier: GPL-2.0-or-later
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import list from '../../web/src/disk/published-packs.json' with { type: 'json' };
import type { PublishedPacks } from '../../web/src/disk/published';
import { cpuSpeedOf, type EmmcMode, emmcOf, isEmmcMode, timedOf } from '../../web/src/vm/power-on';

export interface StartOptions { emmc?: EmmcMode; timed?: true; cpuSpeed?: true }

const root = new URL('../..', import.meta.url).pathname;

export const textOf = ({ emmc, timed, cpuSpeed }: StartOptions): string =>
  [...(emmc ? [`emmc=${emmc}`] : []), ...(timed ? ['timed'] : []), ...(cpuSpeed ? ['cpu-speed'] : [])].join(',') || 'none';

/** Inverse of textOf(). */
export function parseStart(text: string): StartOptions {
  const out: StartOptions = {};
  if (text === 'none') return out;
  for (const part of text.split(',')) {
    const mode = part.startsWith('emmc=') ? part.slice(5) : undefined;
    if (part === 'timed') out.timed = true;
    else if (part === 'cpu-speed') out.cpuSpeed = true;
    else if (isEmmcMode(mode)) out.emmc = mode;
    else throw new Error(`start option "${part}": emmc=hs200, timed, cpu-speed or none`);
  }
  return out;
}

/** Of the build whose .wasm has this SHA-256. */
export function startOfSum(sum: string, from: PublishedPacks = list): StartOptions {
  const { qemu } = [from, ...(from.earlier ?? [])].find((r) => r.qemu?.wasm.sha256 === sum) ?? from;
  const emmc = emmcOf(qemu);
  const timed = timedOf(qemu);
  const cpuSpeed = cpuSpeedOf(qemu);
  return { ...(emmc && { emmc }), ...(timed && { timed }), ...(cpuSpeed && { cpuSpeed }) };
}

/** Of a build, named by its directory from the root of the repository. */
export function startOf(build: string): StartOptions {
  if (process.env.START) return parseStart(process.env.START);
  return startOfSum(new Bun.CryptoHasher('sha256').update(readFileSync(`${root}${build}/qemu-system-arm.wasm`)).digest('hex'));
}

export function writeState(file: string, gz: Uint8Array, start: StartOptions): void {
  writeFileSync(file, gz);
  writeFileSync(`${file}.start`, `${textOf(start)}\n`);
}

/** Throws if the recording `file`, which notes the options `has`, was made with others. */
export function checkRecording(file: string, has: string | undefined, start: StartOptions): void {
  if (has === undefined) throw new Error(`${file} does not note its start options: record it again`);
  if (has !== textOf(start)) throw new Error(`${file} was recorded with ${has}, this run has ${textOf(start)}: set START=${has}`);
}

/** Throws if the machine in `file` was started in another way. */
export function checkState(file: string, start: StartOptions): void {
  const note = `${file}.start`;
  const has = textOf(existsSync(note) ? parseStart(readFileSync(note, 'utf8').trim()) : {});
  if (has !== textOf(start)) throw new Error(`${file} was started with ${has}, this run has ${textOf(start)}: save it again, or set START=${has} for all builds`);
}
