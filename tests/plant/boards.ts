// The machine with both controllers and the plant, without Linux.
// SPDX-License-Identifier: GPL-2.0-or-later

import { existsSync } from 'node:fs';
import { type Child, mustRun, start } from '../lib/child.ts';
import { MCU_IMAGES, QEMU } from '../lib/paths.ts';
import { Qmp } from '../lib/qmp.ts';
import { Twin } from '../lib/twin.ts';

const [MAINBOARD, EBOARD, LOADER] = ['Mainboard-20230831.bin', 'Eboard-20231012.hex', 'ad5mpro_eboard_bootloader.bin'].map((f) => `${MCU_IMAGES}/${f}`);

/** False without the emulator or without the images. */
export const available = [QEMU, MAINBOARD, EBOARD, LOADER].every((f) => existsSync(f!));

/** `twin` is the file of the twin region. */
export const command = (twin: string): string[] => [
  QEMU, '-M', `ad5m-boards,twin=${twin},eboard-app=${EBOARD},eboard-boot=${LOADER}`, '-kernel', MAINBOARD!, '-display', 'none', '-monitor', 'none',
];

export interface Boards { qemu: Child; twin: Twin; qmp: Qmp }

/** A machine whose serial lines go nowhere. `started` gets the process at once, to stop it. */
export async function boards(dir: string, name: string, started: (qemu: Child) => void, ...extra: string[]): Promise<Boards> {
  const at = `${dir}/${name}`;
  const qemu = start([...command(at), '-serial', 'null', '-serial', 'null', '-qmp', `unix:${at}.qmp,server=on,wait=off`, ...extra]);
  started(qemu);
  return { qemu, twin: await Twin.open(at, 10, mustRun(qemu)), qmp: await Qmp.open(`${at}.qmp`, 20, mustRun(qemu)) };
}
