// The printer as a machine for Vm.start(), from nothing but its eMMC image.
// SPDX-License-Identifier: GPL-2.0-or-later

import { type BootFiles, readBootFiles } from './boot-files';
import { type DiskSource, openDisk } from './disk-source';
import type { NotedPowerOn } from './power-on';
import type { VmOptions } from './machine';

export interface Ad5mOptions extends Pick<NotedPowerOn, 'emmc' | 'timed' | 'cpuSpeed'> {
  disk: DiskSource;
  /** Read from the disk if absent. Needed when the disk has stored changes: see readStoredBoot(). */
  boot?: BootFiles;
  /**
   * See PowerOn. Not given: as the disk can. The arguments of a direct start have to stay as they are, for the saved
   * machines and links of every page before 2026-12-25.
   */
  direct?: boolean;
  /** Output of scripts/build-iap.sh. Without it the controller boards are absent. */
  eboardBoot?: Uint8Array;
  /** JPEG, 640x480: what the chamber camera sends unless the page supplies pictures. */
  still?: Uint8Array;
  /** The printer's battery clock at power on. The run depends on it. */
  startTime: Date;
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
export const CARD_BYTES = 8 * 2 ** 30;

export async function ad5mMachine(
  { disk, boot: known, direct: wanted, eboardBoot, still, startTime, emmc, timed, cpuSpeed, icount = DEFAULT_ICOUNT, extraArgs = [] }: Ad5mOptions,
): Promise<Pick<VmOptions, 'args' | 'files' | 'disk'>> {
  const boot = known ?? await readBootFiles(await openDisk(disk));
  const direct = wanted ?? !boot.boot0;
  const files = direct ? [{ path: '/uImage', data: boot.kernel }, { path: '/sunxi.dtb', data: boot.dtb }] : [];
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
  if (emmc === 'hs200') machine += ',emmc=hs200';
  if (cpuSpeed) machine += ',cpu-speed=on';
  if (timed) options.push('-global', 't113-smhc.timing=on', '-global', 't113-ths.heat=on');
  // Else U-Boot draws it.
  if (direct && boot.logo) {
    files.push({ path: '/bootlogo.bmp', data: boot.logo });
    options.push('-global', 't113-de.boot-logo=/bootlogo.bmp');
  }
  if (still) files.push({ path: '/camera.jpg', data: still });
  return {
    disk,
    files,
    args: [
      '-M', machine, ...(direct ? ['-kernel', '/uImage', '-dtb', '/sunxi.dtb'] : []), ...options,
      // Without these two a run could not be repeated.
      '-seed', '1', '-rtc', `base=${startTime.toISOString().slice(0, 19)},clock=vm`,
      '-display', 'none', '-monitor', 'none', '-nic', 'none',
      '-chardev', 'wasm,id=con', '-serial', 'chardev:con', '-icount', icount,
      '-global', 'ad5m-usb-stick.image=json:{"driver":"ad5m-chunk","slot":"usb"}',
      '-drive', `if=sd,index=0,driver=ad5m-chunk,size=${CARD_BYTES}`, ...extraArgs,
    ],
  };
}
