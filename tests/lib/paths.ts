// Where the tests find the project and its emulator.
// SPDX-License-Identifier: GPL-2.0-or-later

import { homedir } from 'node:os';
import { join } from 'node:path';

export const ROOT = join(import.meta.dir, '../..');

export const QEMU = process.env.AD5M_QEMU ?? join(ROOT, 'build/native/qemu-system-arm');

/** Directory with the images of both controllers and the eboard's boot loader. */
export const MCU_IMAGES = process.env.MCU_IMAGES ?? join(homedir(), 'Projects/ad5m-decomp-deps/mcu-rebrew');

/** An input that has no default. */
export function given(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
}

/** An eMMC image of tools/image, for the tests that start the stock kernel. They never write it. */
export const DISK = process.env.AD5M_DISK;
