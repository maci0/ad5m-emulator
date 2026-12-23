// The printer as a machine for Vm.start(), from nothing but its eMMC image.
// SPDX-License-Identifier: GPL-2.0-or-later

import { readBootFiles } from './boot-files';
import { type DiskSource, openDisk } from './disk-source';
import type { VmOptions } from './machine';

export interface Ad5mOptions {
  disk: DiskSource;
  /** Output of scripts/build-iap.sh. Without it the controller boards are absent. */
  eboardBoot?: Uint8Array;
  /** Value of -icount. */
  icount?: string;
  extraArgs?: readonly string[];
}

/**
 * 1 ns per instruction: with 2 ns Klipper is ready too late for the UI, which switches the chamber light on once
 * (docs/running.md). The clock stays at or behind real time; while it is behind, idle time is skipped.
 */
export const DEFAULT_ICOUNT = 'shift=0,sleep=on,catchup=on';

/** A card holds a power of two; the image is shorter and ends in zeros. */
const CARD_SIZE = '8G';

export async function ad5mMachine(
  { disk, eboardBoot, icount = DEFAULT_ICOUNT, extraArgs = [] }: Ad5mOptions,
): Promise<Pick<VmOptions, 'args' | 'files' | 'disk'>> {
  const boot = await readBootFiles(await openDisk(disk));
  const files = [{ path: '/uImage', data: boot.kernel }, { path: '/sunxi.dtb', data: boot.dtb }];
  const options: string[] = [];
  let machine = 'ad5m';
  if (boot.controllers && eboardBoot) {
    files.push(
      { path: '/mainboard.bin', data: boot.controllers.mainboard },
      { path: '/eboard.hex', data: boot.controllers.eboard },
      { path: '/eboard-boot.bin', data: eboardBoot });
    // The boards count a 100 kHz tick; one turn per tick would halve the speed.
    options.push('-global', 'n32g455-tim.burst-us=200');
    machine += ',mainboard-fw=/mainboard.bin,eboard-fw=/eboard.hex,eboard-boot=/eboard-boot.bin';
  }
  if (boot.logo) {
    files.push({ path: '/bootlogo.bmp', data: boot.logo });
    options.push('-global', 't113-de.boot-logo=/bootlogo.bmp');
  }
  return {
    disk,
    files,
    args: [
      '-M', machine, '-kernel', '/uImage', '-dtb', '/sunxi.dtb', ...options,
      '-display', 'none', '-monitor', 'none', '-nic', 'none',
      '-chardev', 'wasm,id=con', '-serial', 'chardev:con', '-icount', icount,
      '-global', 'ad5m-usb-stick.image=json:{"driver":"ad5m-chunk","slot":"usb"}',
      '-drive', `if=sd,index=0,driver=ad5m-chunk,size=${CARD_SIZE}`, ...extraArgs,
    ],
  };
}
