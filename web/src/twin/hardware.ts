// The clocks and the temperature of the processor board at the end of
// Ad5mTwinState. Emulators before AD5M_FEATURE_HARDWARE end the state earlier.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { TwinHardware } from './backend';
import { AD5M_TWIN_STATE_SIZE, Ad5mEmmcMode, Ad5mFeature, Ad5mTwinStateLayout as L } from './layout.gen';

/** The size of the state without the fields of TwinHardware. */
export const OLD_STATE_SIZE = L.cpu_khz;

/** From the Ad5mTwinState of `size` bytes at `at`. Null where the emulator does not report it. */
export function readHardware(v: DataView, at: number, size: number): TwinHardware | null {
  if (size < AD5M_TWIN_STATE_SIZE || (v.getUint32(at + L.features, true) & Ad5mFeature.AD5M_FEATURE_HARDWARE) === 0) return null;
  return {
    cpuKhz: v.getUint32(at + L.cpu_khz, true),
    emmcKhz: v.getUint32(at + L.emmc_khz, true),
    emmcMode: v.getUint32(at + L.emmc_mode, true),
    socC: v.getFloat32(at + L.temp_soc, true),
  };
}

/** The highest eMMC clock with speeds measured on a printer. Those of faster ones follow from the clock. */
const MEASURED_KHZ = 25_000;

const MODES: Readonly<Record<number, string>> = {
  [Ad5mEmmcMode.AD5M_EMMC_LEGACY]: 'basic timing',
  [Ad5mEmmcMode.AD5M_EMMC_HS52]: 'high speed',
  [Ad5mEmmcMode.AD5M_EMMC_DDR52]: 'DDR52',
  [Ad5mEmmcMode.AD5M_EMMC_HS200]: 'HS200',
};

const NOT_KNOWN = 'not known';
const mhz = (khz: number) => `${Number((khz / 1000).toFixed(1))} MHz`;

/** The words of the page for TwinHardware. */
export const cpuText = (hw: TwinHardware | null): string => (hw ? mhz(hw.cpuKhz) : NOT_KNOWN);
export const socText = (hw: TwinHardware | null): string => (hw ? `${hw.socC.toFixed(1)} °C` : NOT_KNOWN);
export function emmcText(hw: TwinHardware | null): string {
  if (!hw) return NOT_KNOWN;
  return hw.emmcKhz === 0 ? 'clock off' : `${mhz(hw.emmcKhz)}, ${MODES[hw.emmcMode] ?? NOT_KNOWN}`;
}
/** What the page says beside the blocks of the T113 that these values come from, by base address. */
export const HARDWARE_TEXT: Readonly<Record<number, (hw: TwinHardware | null) => string>> = {
  0x02001000: (hw) => `Processor clock: ${cpuText(hw)}`,
  0x02009400: (hw) => `Processor temperature: ${socText(hw)}`,
  0x04020000: (hw) => `eMMC: ${emmcText(hw)}`,
};
export const emmcCalculated = (hw: TwinHardware | null): boolean => hw !== null && hw.emmcKhz > MEASURED_KHZ;
