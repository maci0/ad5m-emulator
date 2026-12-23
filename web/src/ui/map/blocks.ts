// What each register block is, what it drives in the printer and which chip or
// part of the 3D model stands for it. Blocks are found by core and address,
// because the backends name regions differently.
//
// Sources: block addresses from qemu/overlay/hw/arm/ad5m/t113-soc.c, board pins
// from pin_table and input_table in plant.c, converters from adc_pin in
// n32g455-adc.c, timer 4 from n32g455-tim.c, links from docs/PLAN.md, wireless
// and camera from ad5m-decomp docs/board-notes/device-overview.md.
// SPDX-License-Identifier: GPL-2.0-or-later

import regsN32 from '../../panels/regs-n32g455.json';
import regsT113 from '../../panels/regs-t113.json';
import type { RegisterFile } from '../../panels/regs';
import type { MmioRegion } from '../../twin/backend';
import type { BlockId, Selection } from '../link';

const T113: RegisterFile = regsT113;
const N32: RegisterFile = regsN32;

export interface Chip {
  core: number;
  name: string;
  cpu: string;
  /** The chip in the 3D model. */
  part: string;
  /** Views the scale offers besides the whole space. */
  views: readonly { label: string; lo: number; hi: number }[];
}

const MCU_VIEWS = [
  { label: 'Peripherals', lo: 0x40000000, hi: 0x40024000 },
  { label: 'Memory and peripherals', lo: 0x08000000, hi: 0x40040000 },
] as const;

export const CHIPS: readonly [Chip, Chip, Chip] = [
  {
    core: 0,
    name: 'T113-S3',
    cpu: '2 Cortex-A7, Linux',
    part: 'soc_t113',
    views: [
      { label: 'Peripherals', lo: 0x01700000, hi: 0x07100000 },
      { label: 'Low speed', lo: 0x02000000, hi: 0x02060000 },
      { label: 'UART and TWI', lo: 0x02500000, hi: 0x02503000 },
      { label: 'Display', lo: 0x05000000, hi: 0x05480000 },
      { label: 'DRAM', lo: 0x40000000, hi: 0x48000000 },
    ],
  },
  { core: 1, name: 'Mainboard', cpu: 'N32G455, Cortex-M4F', part: 'mcu_main', views: MCU_VIEWS },
  { core: 2, name: 'Toolhead', cpu: 'N32G455, Cortex-M4F', part: 'mcu_tool', views: MCU_VIEWS },
];

interface Fact {
  what: string;
  parts?: readonly string[];
  /** The same link seen from the other chip. */
  peer?: BlockId;
}

const PANEL = ['screen_glass'] as const;

const T113_FACTS: Readonly<Record<number, Fact>> = {
  0x00020000: { what: 'Boot memory inside the chip' },
  0x00028000: { what: 'Memory inside the chip' },
  0x00400000: { what: 'Memory of the audio processor' },
  0x01c0e000: { what: 'Video engine: makes JPEG pictures; Forge-X streams the screen with it' },
  0x02000000: { what: 'Pins: levels, directions and pin interrupts' },
  0x02000c00: { what: 'Pulse width outputs; one of them sets the backlight of the display', parts: PANEL },
  0x02001000: { what: 'Clock of every other block' },
  0x02009400: { what: 'Temperature sensor inside the chip' },
  0x02009c00: { what: 'Touch panel converter: where a finger presses the display', parts: PANEL },
  0x02010000: { what: 'Address translation for the display engine and other bus masters' },
  0x02030000: { what: 'Audio codec' },
  0x02050000: { what: 'Timers' },
  0x020500a0: { what: 'Watchdog' },
  0x02500000: { what: 'Serial port 0' },
  0x02500400: { what: 'Serial link to the toolhead board', parts: ['mcu_tool'], peer: { core: 2, base: 0x40013800 } },
  0x02500c00: { what: 'Serial console of Linux' },
  0x02501400: { what: 'Serial link to the motion controller on the mainboard', parts: ['mcu_main'], peer: { core: 1, base: 0x40013800 } },
  0x02502c00: { what: 'Two-wire bus 3' },
  0x03000000: { what: 'System control' },
  0x03002000: { what: 'Copies data without the processor' },
  0x03006000: { what: 'Chip identity and fuses' },
  0x03021000: { what: 'Interrupt distributor: routes interrupts to the two cores' },
  0x03022000: { what: 'Interrupt interface of each core' },
  0x03102000: { what: 'DRAM controller' },
  0x04020000: { what: 'Controller of the eMMC, where the system lies', parts: ['emmc'] },
  0x04021000: { what: 'Card controller 1' },
  0x04022000: { what: 'Card controller 2' },
  0x04101000: { what: 'USB host: wireless module, camera or stick', parts: ['wifi', 'camera', 'usb'] },
  0x04200000: { what: 'USB host: wireless module, camera or stick', parts: ['wifi', 'camera', 'usb'] },
  0x04500000: { what: 'Ethernet' },
  0x05000000: { what: 'Display engine: puts the picture together from layers in DRAM', parts: PANEL },
  0x05460000: { what: 'Routes the picture to an output', parts: PANEL },
  0x05461000: { what: 'Timing of the 800x480 display', parts: PANEL },
  0x05470000: { what: 'Timing of a television output' },
  0x07010000: { what: 'Clocks of the always-on part' },
  0x07090000: { what: 'Clock of day' },
  0x40000000: { what: '128 MiB of DRAM in the same package' },
};

const MCU_COMMON: Readonly<Record<number, Fact>> = {
  0x08000000: { what: 'Program memory' },
  0x1ffff000: { what: 'Boot program and option bytes' },
  0x20000000: { what: 'Memory' },
  0x40000000: { what: 'Timer 2' },
  0x40000800: { what: 'Timer 4: a tick of 100 kHz for the load cell and the air sensor' },
  0x40003000: { what: 'Watchdog' },
  0x40006c00: { what: 'Backup registers' },
  0x40007000: { what: 'Power control' },
  0x40010000: { what: 'Which pin a function uses' },
  0x40010400: { what: 'Pin interrupts' },
  0x40013800: { what: 'Serial link to the T113', parts: ['soc_t113'] },
  0x40020000: { what: 'Copies data without the processor' },
  0x40020400: { what: 'Copies data without the processor' },
  0x40021000: { what: 'Clocks and resets' },
  0x40022000: { what: 'Program memory controller' },
};

const MAIN_FACTS: Readonly<Record<number, Fact>> = {
  0x40004c00: { what: 'Serial link to the air sensor' },
  0x40005000: { what: 'Serial link to the load cell' },
  0x40010800: { what: 'Pins: steps, direction and enable of motor B, chamber light', parts: ['tmc_y', 'motor_b', 'led_bar'] },
  0x40010c00: { what: 'Pins: bed heater, internal and external fan, Z endstop, probe, filament sensor', parts: ['heat_plate', 'internal_fan', 'external_fan', 'filament_sensor'] },
  0x40011000: { what: 'Pins: steps of motor A and Z, driver settings, chamber fan, probe servo, power', parts: ['tmc_x', 'motor_a', 'tmc_z', 'motor_z', 'chamber_fan', 'servo'] },
  0x40013800: { what: 'Serial link to the T113', parts: ['soc_t113'], peer: { core: 0, base: 0x02501400 } },
  0x40020800: { what: 'Analog inputs: thermistor of the bed', parts: ['heat_plate'] },
  0x40020c00: { what: 'Analog inputs: thermistor of the bed', parts: ['heat_plate'] },
};

const TOOL_FACTS: Readonly<Record<number, Fact>> = {
  0x40010800: { what: 'Pins: nozzle heater, X endstop, vibration sensor', parts: ['hotend', 'adxl345'] },
  0x40010c00: { what: 'Pins: steps of the extruder, part fan, heat sink fan, Y endstop', parts: ['tmc_e', 'e_motor', 'part_fan', 'hb_fan'] },
  0x40013800: { what: 'Serial link to the T113', parts: ['soc_t113'], peer: { core: 0, base: 0x02500400 } },
  0x40020800: { what: 'Analog inputs: thermistor of the nozzle', parts: ['hotend'] },
};

const FACTS: readonly Readonly<Record<number, Fact>>[] = [T113_FACTS, { ...MCU_COMMON, ...MAIN_FACTS }, { ...MCU_COMMON, ...TOOL_FACTS }];

const fact = (core: number, base: number): Fact | undefined => FACTS[core]?.[base];

export function describe(core: number, base: number): string {
  return fact(core, base)?.what ?? '';
}

export function peerOf(b: BlockId): BlockId | null {
  return fact(b.core, b.base)?.peer ?? null;
}

/** Named parts of the 3D model behind a block: what it drives, then its own chip. */
export function partsOf(b: BlockId): readonly string[] {
  const own = CHIPS[b.core]?.part;
  return [...(fact(b.core, b.base)?.parts ?? []), ...(own ? [own] : [])];
}

/** Blocks that drive a part of the 3D model or talk to it. */
export function blocksOf(part: string): BlockId[] {
  return FACTS.flatMap((facts, core) => Object.entries(facts).flatMap(([base, f]) => (f.parts?.includes(part) ? [{ core, base: Number(base) }] : [])));
}

/** Every part a block can point to. */
export function linkedParts(): string[] {
  return [...new Set([...CHIPS.map((c) => c.part), ...FACTS.flatMap((facts) => Object.values(facts).flatMap((f) => f.parts ?? []))])];
}

/** What a visitor calls the parts of the model that blocks lead to. */
const PART_NAMES: Readonly<Record<string, string>> = {
  soc_t113: 'T113-S3 processor', mcu_main: 'Motion controller', mcu_tool: 'Toolhead controller', emmc: 'eMMC storage',
  wifi: 'Wireless module', camera: 'Camera', usb: 'USB port', screen_glass: 'Display', tmc_x: 'Driver of motor A', tmc_y: 'Driver of motor B',
  tmc_z: 'Driver of motor Z', tmc_e: 'Driver of the extruder', motor_a: 'Motor A', motor_b: 'Motor B', motor_z: 'Motor Z', e_motor: 'Extruder motor',
  led_bar: 'Chamber light', heat_plate: 'Bed heater', internal_fan: 'Internal fan', external_fan: 'External fan', chamber_fan: 'Chamber fan',
  filament_sensor: 'Filament sensor', servo: 'Probe servo', hotend: 'Hot end', adxl345: 'Vibration sensor', part_fan: 'Part fan', hb_fan: 'Heat sink fan',
};

export function partName(part: string): string {
  return PART_NAMES[part] ?? part;
}

/** Larger parts that stand for a chip or part inside them when clicked. */
const STANDS_FOR: Readonly<Record<string, string>> = { mainboard: 'mcu_main', eboard: 'mcu_tool', build_plate: 'heat_plate', header: 'screen_glass' };

/** Names to look for under a click in the 3D view. */
export const PICKABLE: ReadonlySet<string> = new Set([...linkedParts(), ...Object.keys(STANDS_FOR)]);

/**
 * The part a fingertip means: the nearest one within 18 px, before the board
 * or cover behind it. `pick` looks at an offset in pixels from the finger.
 */
export function underFinger(pick: (dx: number, dy: number) => string | null): string | null {
  let behind = pick(0, 0);
  if (behind !== null && !(behind in STANDS_FOR)) return behind;
  for (const radius of [9, 18]) {
    for (let i = 0; i < 8; i++) {
      const hit = pick(Math.cos((i * Math.PI) / 4) * radius, Math.sin((i * Math.PI) / 4) * radius);
      if (hit !== null && !(hit in STANDS_FOR)) return hit;
      behind ??= hit;
    }
  }
  return behind;
}

/** The selection that a click on a part makes. */
export function selectionOf(picked: string): Selection {
  const part = STANDS_FOR[picked] ?? picked;
  const blocks = blocksOf(part);
  const chip = CHIPS.find((c) => c.part === part);
  return { blocks: chip ? [] : blocks, parts: [part], label: partName(part), from: 'scene' };
}

/** Name to show: the data sheet's name where the register tables know the block. */
export function blockName(r: MmioRegion): string {
  const base = r.base >>> 0;
  const file = r.core === 0 ? T113 : N32;
  const label = file.windows.find((w) => w.base === base)?.label;
  if (label && r.size <= 0x400) return label;
  // One region for several blocks: TIM2_7 is TIM2 to TIM7.
  return r.name.replace(/^n32g455[-.]/, '').replace(/^(MB|EB)_/, '').replace(/_([A-Z]|\d)$/, '-$1').replace(/_/g, ' ').toUpperCase();
}

export interface Register {
  addr: number;
  name: string;
}

/** Known registers inside a range, in address order. */
export function registersIn(core: number, lo: number, hi: number): Register[] {
  const file = core === 0 ? T113 : N32;
  const out: Register[] = [];
  for (const w of file.windows) {
    if (w.base >= hi || w.base + w.size <= lo) continue;
    for (const [offset, name] of Object.entries(file.regions[w.block] ?? {})) {
      const addr = w.base + Number(offset);
      if (addr >= lo && addr < hi && addr < w.base + w.size) out.push({ addr, name });
    }
  }
  return out.sort((a, b) => a.addr - b.addr);
}
