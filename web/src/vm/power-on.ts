// How a machine is started: all that its run depends on beside the files of its
// emulator, its disk, the clock and the inputs. A link, a saved machine, a
// repeated run and QEMU's arguments take the facts from here. Missing ones mean
// a start as in v1.0.0. docs/wasm.md, "How a printer was started".
// SPDX-License-Identifier: GPL-2.0-or-later

import { isSeed, newSeed, type Seed } from '../disk/seed';

/** The eMMC offers HS200. Without a mode it is one in high speed. */
export type EmmcMode = 'hs200';
export const isEmmcMode = (v: unknown): v is EmmcMode => v === 'hs200';

export interface PowerOn {
  /** The kernel is started without boot0 and U-Boot, also at every restart. Every page before 2026-12-25 did so. */
  direct: boolean;
  /** Lies on the disk at power on. As secret as the keys that the printer makes. Never with a direct start. */
  seed?: Seed | undefined;
  emmc?: EmmcMode | undefined;
}
/** In the note of a saved machine: as noted by v1.0.0, nothing. */
export type NotedPowerOn = Partial<PowerOn>;

/** Only these facts of something that has more. */
export const powerOnOf = ({ direct = true, seed, emmc }: NotedPowerOn): PowerOn => ({ direct, ...(seed !== undefined && { seed }), ...(emmc !== undefined && { emmc }) });

export function noteOf(p: PowerOn): NotedPowerOn {
  const { direct, ...more } = powerOnOf(p);
  return { ...(!direct && { direct }), ...more };
}

/** Of a parsed note; null if a fact is not one. */
export function readPowerOn({ direct, seed, emmc }: { direct?: unknown; seed?: unknown; emmc?: unknown }): NotedPowerOn | null {
  if ((direct !== undefined && typeof direct !== 'boolean') || (seed !== undefined && !isSeed(seed)) || (emmc !== undefined && !isEmmcMode(emmc))) return null;
  if (seed !== undefined && direct !== false) return null;
  return { ...(direct !== undefined && { direct }), ...(seed !== undefined && { seed }), ...(emmc !== undefined && { emmc }) };
}

/** The mode in the entry of a release. Missing: its QEMU does not know the property and would refuse to start. Any other value is refused. */
export function emmcOf(qemu: { emmc?: unknown } | null | undefined): EmmcMode | undefined {
  if (qemu?.emmc === undefined) return undefined;
  if (!isEmmcMode(qemu.emmc)) throw new Error('The entry of the emulator names an unknown mode of the eMMC');
  return qemu.emmc;
}

export interface Start {
  /** The run of a link. */
  repeat?: PowerOn | undefined;
  /** The note of the saved machine that goes on. */
  saved?: NotedPowerOn | null;
  /** The emulator is that of an earlier release, whose saved machine could not go on: a new start is one of v1.0.0, which every release can do. */
  earlier?: boolean;
  /** The boot ROM finds a boot0 on the disk. */
  boot0: boolean;
  /** The base system of the disk reads a seed: takesSeed(). */
  takes: boolean;
  /** The note of a disk that was started before, or null. It has the seed that the printer wrote there, and its printer keeps its eMMC. */
  kept: { emmc?: EmmcMode | undefined } | null;
  /** What the emulator has, for a new printer: emmcOf(). */
  emmc?: EmmcMode | undefined;
}

/** A link and a saved machine start as they did, or not at all. */
export function startFor({ repeat, saved, earlier = false, boot0, takes, kept, emmc }: Start, make = newSeed): PowerOn {
  const known = repeat ?? saved;
  if (!known && earlier) return powerOnOf({});
  if (!known) return powerOnOf({ direct: !boot0, seed: boot0 && takes && !kept ? make() : undefined, emmc: kept && !kept.emmc ? undefined : emmc });
  const p = powerOnOf(known);
  // Without the seed: the message can reach a log.
  if (p.seed !== undefined && !takes) throw new Error('The random seed does not belong to this disk. The link or the saved printer is damaged.');
  if (p.emmc !== undefined && p.emmc !== emmc) throw new Error('This emulator does not have the eMMC mode that the link or the saved printer names.');
  if (repeat && !p.direct && !boot0) throw new Error('This disk has no boot loader to start from. The link is damaged.');
  return p;
}
