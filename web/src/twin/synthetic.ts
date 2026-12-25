// Synthetic TwinBackend for design work and tests.
// Runs a deterministic trapezoid motion planner for CoreXY with stock AD5M Pro
// limits (600 mm/s, 20000 mm/s^2 clamped to realistic print speeds), heat-up
// curves, fans, LED, homing, bed probing, layer changes, and emits deposition
// batches, step rates, UART-like and MMIO-like events, and a drawn 800x480
// placeholder screen clearly labelled "SYNTHETIC".
//
// SPDX-License-Identifier: GPL-2.0-or-later

import type {
  BackendStatus,
  DepositionBatch,
  MmioEvent,
  MmioRegion,
  TwinBackend,
  TwinCommand,
  TwinSnapshot,
  UartEvent,
} from './backend.ts';
import { buildKlipperFrame } from '../panels/klipper-proto';
import {
  AD5M_DRAM_PAGES,
  AD5M_FB_HEIGHT,
  AD5M_FB_WIDTH,
  Ad5mBootStage,
  Ad5mDepFlag,
  Ad5mFault,
  Ad5mInput,
} from './layout.gen';

/** Stock AD5M Pro motion limits (mm/s, mm/s^2). */
const MAX_SPEED_MM_S = 600;
const MAX_ACCEL_MM_S2 = 20000;
const PRINT_SPEED_MM_S = 180;
const TRAVEL_SPEED_MM_S = 350;
const PRINT_ACCEL_MM_S2 = 8000;
const STEPS_PER_MM_XY = 80; // 40 mm rotation, 200 steps, 16 microsteps
const STEPS_PER_MM_Z = 400; // 8 mm rotation
const STEPS_PER_MM_E = 680; // 4.7 mm rotation

const TICK_HZ = 60;
const TICK_DT_S = 1 / TICK_HZ;

/** Klipper's "not heating at expected rate" shutdown comes after about this long with the stock config, s. */
const LOOSE_SHUTDOWN_S = 200;

/** Default MMIO table derived from docs/PLAN.md memory map. */
export const SYNTHETIC_MMIO_REGIONS: readonly MmioRegion[] = [
  // T113-S3 (core 0)
  { name: 'BROM', base: 0x00000000, size: 0x00010000, core: 0, stub: false },
  { name: 'SRAM_A1', base: 0x00020000, size: 0x00008000, core: 0, stub: false },
  { name: 'SRAM_C', base: 0x00028000, size: 0x00020000, core: 0, stub: false },
  { name: 'DSP_RAM', base: 0x00400000, size: 0x00040000, core: 0, stub: false },
  { name: 'DSP_CFG', base: 0x01700000, size: 0x00001000, core: 0, stub: false },
  { name: 'VE', base: 0x01c0e000, size: 0x00002000, core: 0, stub: false },
  { name: 'PIO', base: 0x02000000, size: 0x00000c00, core: 0, stub: false },
  { name: 'PWM', base: 0x02000c00, size: 0x00000400, core: 0, stub: false },
  { name: 'CCU', base: 0x02001000, size: 0x00001000, core: 0, stub: false },
  { name: 'GPADC', base: 0x02009000, size: 0x00000400, core: 0, stub: false },
  { name: 'THS', base: 0x02009400, size: 0x00000400, core: 0, stub: false },
  { name: 'IOMMU', base: 0x02010000, size: 0x00001000, core: 0, stub: false },
  { name: 'AUDIO_CODEC', base: 0x02030000, size: 0x00001000, core: 0, stub: false },
  { name: 'TIMER_WDT', base: 0x02050000, size: 0x00001000, core: 0, stub: false },
  { name: 'UART1_EBOARD', base: 0x02500400, size: 0x00000400, core: 0, stub: false },
  { name: 'UART3_CONSOLE', base: 0x02500c00, size: 0x00000400, core: 0, stub: false },
  { name: 'UART5_MBOARD', base: 0x02501400, size: 0x00000400, core: 0, stub: false },
  { name: 'TWI3_GT911', base: 0x02502c00, size: 0x00000400, core: 0, stub: false },
  { name: 'SYS_CTRL', base: 0x03000000, size: 0x00001000, core: 0, stub: false },
  { name: 'DMAC', base: 0x03002000, size: 0x00001000, core: 0, stub: false },
  { name: 'MSGBOX', base: 0x03003000, size: 0x00001000, core: 0, stub: false },
  { name: 'SID', base: 0x03006000, size: 0x00001000, core: 0, stub: false },
  { name: 'GIC', base: 0x03020000, size: 0x00010000, core: 0, stub: false },
  { name: 'CE', base: 0x03040000, size: 0x00001000, core: 0, stub: false },
  { name: 'DRAM_CTRL', base: 0x03102000, size: 0x00001000, core: 0, stub: false },
  { name: 'SMHC0_EMMC', base: 0x04020000, size: 0x00001000, core: 0, stub: false },
  { name: 'SPI0', base: 0x04025000, size: 0x00001000, core: 0, stub: false },
  { name: 'USB_OTG', base: 0x04100000, size: 0x00001000, core: 0, stub: false },
  { name: 'USB_EHCI0', base: 0x04101000, size: 0x00001000, core: 0, stub: false },
  { name: 'EMAC', base: 0x04500000, size: 0x00010000, core: 0, stub: false },
  { name: 'DE2', base: 0x05000000, size: 0x00400000, core: 0, stub: false },
  { name: 'G2D', base: 0x05400000, size: 0x00010000, core: 0, stub: true },
  { name: 'TCON_LCD', base: 0x05461000, size: 0x00001000, core: 0, stub: false },
  { name: 'TCON_TV', base: 0x05470000, size: 0x00001000, core: 0, stub: false },
  { name: 'PPU', base: 0x07001000, size: 0x00001000, core: 0, stub: false },
  { name: 'R_CCU', base: 0x07010000, size: 0x00001000, core: 0, stub: false },
  { name: 'RTC', base: 0x07090000, size: 0x00001000, core: 0, stub: false },
  { name: 'DRAM', base: 0x40000000, size: 0x08000000, core: 0, stub: false },
  // N32G455 Mainboard (core 1)
  { name: 'MB_FLASH', base: 0x08000000, size: 0x00080000, core: 1, stub: false },
  { name: 'MB_SRAM', base: 0x20000000, size: 0x00024000, core: 1, stub: false },
  { name: 'MB_TIM2_7', base: 0x40000000, size: 0x00001800, core: 1, stub: false },
  { name: 'MB_GPIOA_G', base: 0x40010800, size: 0x00001c00, core: 1, stub: false },
  { name: 'MB_TIM1', base: 0x40012c00, size: 0x00000400, core: 1, stub: false },
  { name: 'MB_TIM8', base: 0x40013400, size: 0x00000400, core: 1, stub: false },
  { name: 'MB_DMA1_2', base: 0x40020000, size: 0x00000800, core: 1, stub: false },
  { name: 'MB_ADC1_2', base: 0x40020800, size: 0x00000800, core: 1, stub: false },
  { name: 'MB_RCC', base: 0x40021000, size: 0x00000400, core: 1, stub: false },
  { name: 'MB_USART1', base: 0x40013800, size: 0x00000400, core: 1, stub: false },
  { name: 'MB_SYS', base: 0xe000e000, size: 0x00001000, core: 1, stub: false },
  // N32G455 Eboard (core 2)
  { name: 'EB_FLASH', base: 0x08000000, size: 0x00080000, core: 2, stub: false },
  { name: 'EB_SRAM', base: 0x20000000, size: 0x00024000, core: 2, stub: false },
  { name: 'EB_TIM2_7', base: 0x40000000, size: 0x00001800, core: 2, stub: false },
  { name: 'EB_GPIOA_G', base: 0x40010800, size: 0x00001c00, core: 2, stub: false },
  { name: 'EB_DMA1_2', base: 0x40020000, size: 0x00000800, core: 2, stub: false },
  { name: 'EB_ADC1_2', base: 0x40020800, size: 0x00000800, core: 2, stub: false },
  { name: 'EB_RCC', base: 0x40021000, size: 0x00000400, core: 2, stub: false },
  { name: 'EB_SPI1', base: 0x40013000, size: 0x00000400, core: 2, stub: false },
  { name: 'EB_USART1', base: 0x40013800, size: 0x00000400, core: 2, stub: false },
  { name: 'EB_SYS', base: 0xe000e000, size: 0x00001000, core: 2, stub: false },
];

class Rng {
  private s: number;
  constructor(seed: number) {
    this.s = seed >>> 0 || 1;
  }
  next(): number {
    let x = this.s;
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    this.s = x >>> 0;
    return this.s / 0x100000000;
  }
}

interface MoveSegment {
  x0: number;
  y0: number;
  z0: number;
  x1: number;
  y1: number;
  z1: number;
  eMm: number;
  dist: number;
  vMax: number;
  accel: number;
  tAccel: number;
  tCruise: number;
  tTotal: number;
  extrude: boolean;
}

function buildTrapezoid(
  x0: number,
  y0: number,
  z0: number,
  x1: number,
  y1: number,
  z1: number,
  eMm: number,
  reqSpeed: number,
  accel: number,
  extrude: boolean,
): MoveSegment {
  const dx = x1 - x0;
  const dy = y1 - y0;
  const dz = z1 - z0;
  const dist = Math.hypot(dx, dy, dz);
  const vMax = Math.min(MAX_SPEED_MM_S, Math.max(5, reqSpeed));
  const a = Math.min(MAX_ACCEL_MM_S2, Math.max(100, accel));

  if (dist < 1e-6) {
    return {
      x0, y0, z0, x1, y1, z1, eMm, dist: 0, vMax, accel: a,
      tAccel: 0, tCruise: 0, tTotal: 0.005, extrude,
    };
  }

  const dAccelFull = (vMax * vMax) / a;
  let tAccel: number;
  let tCruise: number;
  let vPeak: number;
  if (dAccelFull >= dist) {
    // Triangle profile
    vPeak = Math.sqrt(dist * a);
    tAccel = vPeak / a;
    tCruise = 0;
  } else {
    vPeak = vMax;
    tAccel = vMax / a;
    tCruise = (dist - dAccelFull) / vMax;
  }
  return {
    x0, y0, z0, x1, y1, z1, eMm, dist, vMax: vPeak, accel: a,
    tAccel, tCruise, tTotal: 2 * tAccel + tCruise, extrude,
  };
}

/** Travelled fraction of a segment at time t. */
function evalTrapezoid(seg: MoveSegment, t: number): number {
  if (seg.dist < 1e-6 || t >= seg.tTotal) return 1;
  if (t <= 0) return 0;
  const a = seg.accel;
  if (t < seg.tAccel) return (0.5 * a * t * t) / seg.dist;
  if (t < seg.tAccel + seg.tCruise) {
    return (0.5 * a * seg.tAccel * seg.tAccel + seg.vMax * (t - seg.tAccel)) / seg.dist;
  }
  const rem = seg.tTotal - t;
  return Math.min(1, (seg.dist - 0.5 * a * rem * rem) / seg.dist);
}

/** Generate a small calibration cube G-code string. */
export function generateSyntheticGcode(layers = 6, sizeMm = 28): string {
  const lines: string[] = [
    '; SYNTHETIC calibration cube',
    'G28',
    'G29',
    'M140 S60',
    'M104 S210',
    'M106 S180',
  ];
  const half = sizeMm / 2;
  let e = 0;
  for (let l = 0; l < layers; l++) {
    const z = Number(((l + 1) * 0.2).toFixed(2));
    lines.push(`G1 Z${z} F1200`);
    lines.push(`G1 X${-half} Y${-half} F${TRAVEL_SPEED_MM_S * 60}`);
    const pts: [number, number][] = [
      [half, -half],
      [half, half],
      [-half, half],
      [-half, -half],
    ];
    for (const [x, y] of pts) {
      e += sizeMm * 0.035;
      lines.push(`G1 X${x} Y${y} E${e.toFixed(4)} F${PRINT_SPEED_MM_S * 60}`);
    }
    // Simple diagonal infill
    lines.push(`G1 X${-half + 3} Y${-half + 3} F${TRAVEL_SPEED_MM_S * 60}`);
    e += sizeMm * 0.04;
    lines.push(`G1 X${half - 3} Y${half - 3} E${e.toFixed(4)} F${PRINT_SPEED_MM_S * 60}`);
  }
  return lines.join('\n');
}

function parseGcodeToSegments(gcode: string): MoveSegment[] {
  const segs: MoveSegment[] = [];
  let x = 0;
  let y = 0;
  let z = 0;
  let e = 0;
  let feedMmS = PRINT_SPEED_MM_S;

  for (const raw of gcode.split(/\r?\n/)) {
    const line = raw.replace(/;.*$/, '').trim();
    if (!line) continue;
    const parts = line.split(/\s+/);
    const cmd = parts[0]!;

    if (cmd === 'G28') {
      segs.push(buildTrapezoid(x, y, z, -120, -120, 0.2, 0, TRAVEL_SPEED_MM_S, PRINT_ACCEL_MM_S2, false));
      x = -120; y = -120; z = 0.2;
      continue;
    }
    if (cmd === 'G29') {
      const probePts: [number, number][] = [[-60, -60], [60, -60], [60, 60], [-60, 60], [0, 0]];
      for (const [px, py] of probePts) {
        segs.push(buildTrapezoid(x, y, z, px, py, 2, 0, TRAVEL_SPEED_MM_S, PRINT_ACCEL_MM_S2, false));
        x = px; y = py; z = 2;
      }
      continue;
    }
    if (cmd === 'G0' || cmd === 'G1') {
      let nx = x;
      let ny = y;
      let nz = z;
      let ne = e;
      for (let i = 1; i < parts.length; i++) {
        const tok = parts[i]!;
        const code = tok[0];
        const val = Number(tok.slice(1));
        if (!Number.isFinite(val)) continue;
        if (code === 'X') nx = val;
        else if (code === 'Y') ny = val;
        else if (code === 'Z') nz = val;
        else if (code === 'E') ne = val;
        else if (code === 'F') feedMmS = val / 60;
      }
      const de = ne - e;
      const extrude = de > 0.0001;
      segs.push(buildTrapezoid(x, y, z, nx, ny, nz, de, feedMmS, PRINT_ACCEL_MM_S2, extrude));
      x = nx; y = ny; z = nz; e = ne;
    }
  }

  return segs;
}

export interface SyntheticOptions {
  seed?: number;
  speed?: number;
  gcode?: string;
}

export class SyntheticBackend implements TwinBackend {
  readonly kind = 'synthetic' as const;

  private rng: Rng;
  private speed: number;
  private segments: MoveSegment[];
  private segIdx = 0;
  private segT = 0;
  private segFrac = 0;
  /** The next record starts away from the end of the last one. */
  private jumped = true;

  private st: BackendStatus = { phase: 'idle' };
  private statusListeners = new Set<(s: BackendStatus) => void>();
  private depListeners = new Set<(batch: DepositionBatch) => void>();
  private uartListeners = new Set<(events: readonly UartEvent[]) => void>();
  private mmioListeners = new Set<(events: readonly MmioEvent[]) => void>();
  private consoleListeners = new Set<(bytes: Uint8Array) => void>();

  private timer: ReturnType<typeof setInterval> | null = null;
  private vtimeNs = 0n;
  private tickCount = 0;
  private latest: TwinSnapshot | null = null;

  private pos: [number, number, number] = [0, 0, 0];
  private motorSteps: [number, number, number, number] = [0, 0, 0, 0];
  private motorStepHz: [number, number, number, number] = [0, 0, 0, 0];
  private motorCurrentA: [number, number, number, number] = [0.85, 0.85, 0.65, 0.6];
  private filamentMm = 0;
  private tempHotend = 25;
  private tempBed = 25;
  private tempChamber = 25;
  private tempAmbient = 24;
  private targetHotend = 210;
  private targetBed = 60;
  private dutyHotend = 0;
  private dutyBed = 0;
  private inputs = Ad5mInput.AD5M_IN_FILAMENT | Ad5mInput.AD5M_IN_DOOR_CLOSED | Ad5mInput.AD5M_IN_LID_CLOSED;
  private faults = 0;
  /** Seconds each heater has run at full power on a loose thermistor. */
  private looseHotendS = 0;
  private looseBedS = 0;
  private fbSeq = 0;
  private fb = new Uint8ClampedArray(AD5M_FB_WIDTH * AD5M_FB_HEIGHT * 4);
  private counts = new Uint32Array(SYNTHETIC_MMIO_REGIONS.length * 2);
  private dram = new Uint8Array(AD5M_DRAM_PAGES);
  private consoleBooted = false;

  constructor(opts: SyntheticOptions = {}) {
    this.rng = new Rng(opts.seed ?? 42);
    this.speed = opts.speed ?? 1;
    this.segments = parseGcodeToSegments(opts.gcode ?? generateSyntheticGcode());
    this.drawPlaceholderScreen();
  }

  setSpeed(speed: number): void {
    this.speed = Math.max(0.1, Math.min(20, speed));
  }

  getSpeed(): number {
    return this.speed;
  }

  status(): BackendStatus {
    return this.st;
  }

  onStatus(fn: (s: BackendStatus) => void): () => void {
    this.statusListeners.add(fn);
    return () => this.statusListeners.delete(fn);
  }

  private setStatus(s: BackendStatus): void {
    this.st = s;
    for (const fn of this.statusListeners) fn(s);
  }

  async start(): Promise<void> {
    if (this.st.phase === 'running') return;
    this.setStatus({ phase: 'running' });
    this.stepTick();
    if (this.timer === null) {
      this.timer = setInterval(() => {
        if (this.st.phase === 'running') this.stepTick();
      }, 1000 / TICK_HZ);
    }
  }

  pause(): void {
    if (this.st.phase === 'running') this.setStatus({ phase: 'paused' });
  }

  resume(): void {
    if (this.st.phase === 'paused') this.setStatus({ phase: 'running' });
  }

  dispose(): void {
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.setStatus({ phase: 'idle' });
  }

  snapshot(): TwinSnapshot | null {
    return this.latest;
  }

  framebuffer(): Uint8ClampedArray | null {
    return this.fb;
  }

  onDeposition(fn: (batch: DepositionBatch) => void): () => void {
    this.depListeners.add(fn);
    return () => this.depListeners.delete(fn);
  }

  onUart(fn: (events: readonly UartEvent[]) => void): () => void {
    this.uartListeners.add(fn);
    return () => this.uartListeners.delete(fn);
  }

  onMmio(fn: (events: readonly MmioEvent[]) => void): () => void {
    this.mmioListeners.add(fn);
    return () => this.mmioListeners.delete(fn);
  }

  onConsole(fn: (bytes: Uint8Array) => void): () => void {
    this.consoleListeners.add(fn);
    return () => this.consoleListeners.delete(fn);
  }

  mmioRegions(): readonly MmioRegion[] {
    return SYNTHETIC_MMIO_REGIONS;
  }

  mmioCounts(): Uint32Array | null {
    return this.counts;
  }

  dramHeat(): Uint8Array | null {
    return this.dram;
  }

  send(cmd: TwinCommand): void {
    switch (cmd.op) {
      case 'fault':
        this.faults = cmd.on ? this.faults | cmd.bit : this.faults & ~cmd.bit;
        break;
      case 'input':
        this.inputs = cmd.active ? this.inputs | cmd.bit : this.inputs & ~cmd.bit;
        break;
      case 'ambient':
        this.tempAmbient = cmd.celsius;
        break;
      default:
        break;
    }
  }

  consoleInput(bytes: Uint8Array): void {
    // Echo input back on the synthetic console
    const out = new Uint8Array(bytes);
    for (const fn of this.consoleListeners) fn(out);
  }

  /** Advance simulation by one tick; also exposed for deterministic tests. */
  stepTick(dtOverrideS?: number): void {
    const dt = (dtOverrideS ?? TICK_DT_S) * this.speed;
    this.vtimeNs += BigInt(Math.round(dt * 1e9));
    this.tickCount++;

    // Boot stage progression
    const tSec = Number(this.vtimeNs) / 1e9;
    let bootStage: number = Ad5mBootStage.AD5M_STAGE_KLIPPER;
    if (tSec < 0.2) bootStage = Ad5mBootStage.AD5M_STAGE_KERNEL;
    else if (tSec < 0.4) bootStage = Ad5mBootStage.AD5M_STAGE_USERSPACE;
    else if (tSec < 0.6) bootStage = Ad5mBootStage.AD5M_STAGE_UI;

    if (!this.consoleBooted && this.consoleListeners.size > 0) {
      this.consoleBooted = true;
      const banner = new TextEncoder().encode(
        '[SYNTHETIC] AD5M Pro Linux 5.4.61 ttyS3\r\nad5m login: root\r\n# ',
      );
      for (const fn of this.consoleListeners) fn(banner);
    }

    // Thermal model with fault responses
    // Out of range either way, the board switches the heater off.
    const hotendBroken = (this.faults & (Ad5mFault.AD5M_FAULT_THERM_HOTEND_OPEN | Ad5mFault.AD5M_FAULT_THERM_HOTEND_SHORT)) !== 0;
    const bedBroken = (this.faults & Ad5mFault.AD5M_FAULT_THERM_BED_OPEN) !== 0;
    const hotendDead = (this.faults & Ad5mFault.AD5M_FAULT_HEATER_HOTEND_DEAD) !== 0;
    const hotendStuck = (this.faults & Ad5mFault.AD5M_FAULT_HEATER_HOTEND_STUCK_ON) !== 0;
    const bedDead = (this.faults & Ad5mFault.AD5M_FAULT_HEATER_BED_DEAD) !== 0;
    const hotendLoose = (this.faults & Ad5mFault.AD5M_FAULT_THERM_HOTEND_LOOSE) !== 0;
    const bedLoose = (this.faults & Ad5mFault.AD5M_FAULT_THERM_BED_LOOSE) !== 0;
    this.looseHotendS = hotendLoose ? this.looseHotendS + dt : 0;
    this.looseBedS = bedLoose ? this.looseBedS + dt : 0;

    if (hotendStuck) {
      this.dutyHotend = 1;
      this.tempHotend += (320 - this.tempHotend) * dt * 0.08;
    } else if (hotendDead || hotendBroken) {
      this.dutyHotend = 0;
      this.tempHotend += (this.tempAmbient - this.tempHotend) * dt * 0.05;
    } else {
      const errH = this.targetHotend - this.tempHotend;
      this.dutyHotend = hotendLoose ? Number(this.looseHotendS < LOOSE_SHUTDOWN_S) : Math.max(0, Math.min(1, errH * 0.04));
      this.tempHotend += (this.dutyHotend * 280 + (1 - this.dutyHotend) * this.tempAmbient - this.tempHotend) * dt * 0.06;
    }

    if (bedDead || bedBroken) {
      this.dutyBed = 0;
      this.tempBed += (this.tempAmbient - this.tempBed) * dt * 0.02;
    } else {
      const errB = this.targetBed - this.tempBed;
      this.dutyBed = bedLoose ? Number(this.looseBedS < LOOSE_SHUTDOWN_S) : Math.max(0, Math.min(1, errB * 0.08));
      this.tempBed += (this.dutyBed * 110 + (1 - this.dutyBed) * this.tempAmbient - this.tempBed) * dt * 0.03;
    }
    this.tempChamber += ((this.tempBed * 0.35 + this.tempAmbient * 0.65) - this.tempChamber) * dt * 0.02;

    // Advance motion planner
    const depF32: number[] = [];
    const depMeta: number[] = [];
    let vx = 0;
    let vy = 0;
    let vz = 0;
    let ve = 0;

    if (this.segments.length > 0) {
      let remDt = dt;
      while (remDt > 0) {
        const seg = this.segments[this.segIdx]!;
        const segRem = seg.tTotal - this.segT;
        const step = Math.min(remDt, Math.max(0.0001, segRem));
        this.segT += step;
        remDt -= step;

        const frac = evalTrapezoid(seg, this.segT);
        const nx = seg.x0 + (seg.x1 - seg.x0) * frac;
        const ny = seg.y0 + (seg.y1 - seg.y0) * frac;
        const nz = seg.z0 + (seg.z1 - seg.z0) * frac;
        const dx = nx - this.pos[0];
        const dy = ny - this.pos[1];
        const dz = nz - this.pos[2];
        const de = seg.extrude ? seg.eMm * (frac - this.segFrac) : 0;
        this.segFrac = frac;

        this.pos[0] = nx;
        this.pos[1] = ny;
        this.pos[2] = nz;
        this.filamentMm += Math.max(0, de);

        vx = dx / step;
        vy = dy / step;
        vz = dz / step;
        ve = de / step;

        // CoreXY kinematics: A = X + Y, B = X - Y
        const dA = (dx + dy) * STEPS_PER_MM_XY;
        const dB = (dx - dy) * STEPS_PER_MM_XY;
        this.motorSteps[0] += Math.round(dA);
        this.motorSteps[1] += Math.round(dB);
        this.motorSteps[2] += Math.round(dz * STEPS_PER_MM_Z);
        this.motorSteps[3] += Math.round(de * STEPS_PER_MM_E);

        depF32.push(nx, ny, nz, de, step, this.tempHotend);
        const flags =
          (seg.extrude ? Ad5mDepFlag.AD5M_DEP_EXTRUDE : 0) |
          (this.jumped ? Ad5mDepFlag.AD5M_DEP_DISCONTINUITY : 0);
        depMeta.push((flags | (Math.round(0.7 * 65535) << 16)) >>> 0);
        this.jumped = false;

        if (this.segT >= seg.tTotal) {
          this.segIdx = (this.segIdx + 1) % this.segments.length;
          this.segT = 0;
          this.segFrac = 0;
          this.jumped = this.segIdx === 0;
        }
      }
    }

    const vA = (vx + vy) * STEPS_PER_MM_XY;
    const vB = (vx - vy) * STEPS_PER_MM_XY;
    this.motorStepHz = [
      Math.abs(vA),
      Math.abs(vB),
      Math.abs(vz * STEPS_PER_MM_Z),
      Math.abs(ve * STEPS_PER_MM_E),
    ];

    const axisBlocked = (this.faults & Ad5mFault.AD5M_FAULT_AXIS_BLOCKED) !== 0;
    const motorStalled = axisBlocked ? 0b0011 : 0;

    // Emit deposition batch
    if (depF32.length > 0 && this.depListeners.size > 0) {
      const batch: DepositionBatch = {
        count: depMeta.length,
        f32: new Float32Array(depF32),
        meta: new Uint32Array(depMeta),
      };
      for (const fn of this.depListeners) fn(batch);
    }

    // Synthetic MMIO counts & events
    const mmioEvents: MmioEvent[] = [];
    const vtimeUs = Number(this.vtimeNs / 1000n) >>> 0;
    for (let i = 0; i < 6; i++) {
      const regIdx = Math.floor(this.rng.next() * SYNTHETIC_MMIO_REGIONS.length);
      const reg = SYNTHETIC_MMIO_REGIONS[regIdx]!;
      const isWrite = this.rng.next() > 0.55;
      if (isWrite) {
        this.counts[regIdx * 2 + 1] = (this.counts[regIdx * 2 + 1] ?? 0) + 1;
      } else {
        this.counts[regIdx * 2] = (this.counts[regIdx * 2] ?? 0) + 1;
      }
      const off = (Math.floor(this.rng.next() * Math.min(reg.size, 0x200)) & ~3) >>> 0;
      mmioEvents.push({
        vtimeUs,
        addr: (reg.base + off) >>> 0,
        value: (Math.floor(this.rng.next() * 0xffffffff)) >>> 0,
        core: reg.core,
        isWrite,
        size: 4,
        region: regIdx,
      });
    }
    if (this.mmioListeners.size > 0) {
      for (const fn of this.mmioListeners) fn(mmioEvents);
    }

    // DRAM heat grid update
    for (let i = 0; i < 16; i++) {
      const page = Math.floor(this.rng.next() * AD5M_DRAM_PAGES);
      this.dram[page] = Math.min(255, (this.dram[page] ?? 0) + 12);
    }
    if (this.tickCount % 30 === 0) {
      for (let i = 0; i < this.dram.length; i++) {
        this.dram[i] = Math.max(0, (this.dram[i] ?? 0) - 1);
      }
    }

    // Synthetic UART traffic on UART1/UART5 using valid Klipper frames.
    // Bad frames appear only when EBOARD_UART_CUT fault is active.
    if (this.uartListeners.size > 0 && this.tickCount % 4 === 0) {
      const events: UartEvent[] = [];
      const port = (this.tickCount & 4) === 0 ? 5 : 1;
      const seq = (this.tickCount >> 2) & 0x0f;
      const uartCut = (this.faults & Ad5mFault.AD5M_FAULT_EBOARD_UART_CUT) !== 0 && port === 1;
      let frame: Uint8Array;
      let dir: 0 | 1 = 0;
      const phase = (this.tickCount >> 2) % 5;
      if (phase === 0) {
        frame = buildKlipperFrame(seq, new Uint8Array([5])); // get_clock
      } else if (phase === 1) {
        frame = buildKlipperFrame(seq, new Uint8Array([22, 0, 12, 4, 0])); // queue_step
      } else if (phase === 2) {
        frame = buildKlipperFrame(seq, new Uint8Array([21, 0, 1])); // set_next_step_dir
      } else if (phase === 3) {
        frame = buildKlipperFrame(seq, new Uint8Array([])); // ack
        dir = 1;
      } else {
        frame = buildKlipperFrame(seq, new Uint8Array([4])); // get_uptime
      }
      if (uartCut) {
        frame = frame.slice();
        frame[Math.min(2, frame.length - 1)] = (frame[Math.min(2, frame.length - 1)] ?? 0) ^ 0xff;
      }
      for (const byte of frame) {
        events.push({ vtimeUs, port, dir, byte });
      }
      for (const fn of this.uartListeners) fn(events);
    }

    // Update placeholder screen periodically
    if (this.tickCount % 15 === 0) {
      this.fbSeq++;
    }

    const fanHbDead = (this.faults & Ad5mFault.AD5M_FAULT_FAN_HEATBREAK_DEAD) !== 0;
    const endX = this.pos[0] <= -119 ? Ad5mInput.AD5M_IN_ENDSTOP_X : 0;
    const endY = this.pos[1] <= -119 ? Ad5mInput.AD5M_IN_ENDSTOP_Y : 0;
    const endZ = this.pos[2] <= 0.25 ? Ad5mInput.AD5M_IN_ENDSTOP_Z : 0;

    this.latest = {
      bootStage,
      vtimeNs: this.vtimeNs,
      timeRatio: this.speed,
      motorSteps: [...this.motorSteps],
      motorStepHz: [...this.motorStepHz],
      motorCurrentA: [...this.motorCurrentA],
      motorEnabled: 0b1111,
      motorStalled,
      pos: [...this.pos],
      filamentMm: this.filamentMm,
      temp: {
        hotend: this.tempHotend,
        bed: this.tempBed,
        chamber: this.tempChamber,
        ambient: this.tempAmbient,
      },
      duty: {
        hotend: this.dutyHotend,
        bed: this.dutyBed,
      },
      powerW: 18 + this.dutyHotend * 48 + this.dutyBed * 180,
      fan: {
        part: 0.7,
        heatbreak: fanHbDead ? 0 : 1,
        chamber: 0.4,
        internal: 0.5,
        external: 0.3,
        pcb: 0.4,
      },
      ledChamber: 0.85,
      lcdBacklight: 1.0,
      servoDeg: 10,
      weightG: 142.5 + this.filamentMm * 0.003,
      tvocPpm: 12 + this.rng.next() * 2,
      accelG: [
        (this.rng.next() - 0.5) * 0.08 + vx * 0.002,
        (this.rng.next() - 0.5) * 0.08 + vy * 0.002,
        1.0 + (this.rng.next() - 0.5) * 0.02,
      ],
      buzzerHz: 0,
      inputs: (this.inputs & ~0x7) | endX | endY | endZ,
      faults: this.faults,
      fbSeq: this.fbSeq,
      depDropped: 0,
      hardware: null,
    };
  }

  private drawPlaceholderScreen(): void {
    // Pure pixel buffer drawing so this works in Bun tests and browser without OffscreenCanvas.
    const w = AD5M_FB_WIDTH;
    const h = AD5M_FB_HEIGHT;
    const fb = this.fb;
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = (y * w + x) * 4;
        const border = x < 8 || x >= w - 8 || y < 8 || y >= h - 8;
        const stripe = ((x + y) >> 5) & 1;
        if (border) {
          fb[i] = 255;
          fb[i + 1] = 122;
          fb[i + 2] = 26;
          fb[i + 3] = 255;
        } else {
          const base = stripe ? 26 : 20;
          fb[i] = base;
          fb[i + 1] = base + 4;
          fb[i + 2] = base + 10;
          fb[i + 3] = 255;
        }
      }
    }
    // Simple 5x7 bitmap font for "SYNTHETIC" centred on screen
    const glyphs: Record<string, string[]> = {
      S: ['01111', '10000', '10000', '01110', '00001', '00001', '11110'],
      Y: ['10001', '10001', '01010', '00100', '00100', '00100', '00100'],
      N: ['10001', '11001', '10101', '10011', '10001', '10001', '10001'],
      T: ['11111', '00100', '00100', '00100', '00100', '00100', '00100'],
      H: ['10001', '10001', '10001', '11111', '10001', '10001', '10001'],
      E: ['11111', '10000', '10000', '11110', '10000', '10000', '11111'],
      I: ['01110', '00100', '00100', '00100', '00100', '00100', '01110'],
      C: ['01111', '10000', '10000', '10000', '10000', '10000', '01111'],
    };
    const label = 'SYNTHETIC';
    const scale = 8;
    const charW = 6 * scale;
    const startX = Math.floor((w - label.length * charW) / 2);
    const startY = Math.floor((h - 7 * scale) / 2);
    for (let ci = 0; ci < label.length; ci++) {
      const g = glyphs[label[ci]!];
      if (!g) continue;
      for (let gy = 0; gy < 7; gy++) {
        const row = g[gy]!;
        for (let gx = 0; gx < 5; gx++) {
          if (row[gx] !== '1') continue;
          for (let sy = 0; sy < scale; sy++) {
            for (let sx = 0; sx < scale; sx++) {
              const px = startX + ci * charW + gx * scale + sx;
              const py = startY + gy * scale + sy;
              if (px >= 0 && px < w && py >= 0 && py < h) {
                const idx = (py * w + px) * 4;
                fb[idx] = 255;
                fb[idx + 1] = 122;
                fb[idx + 2] = 26;
                fb[idx + 3] = 255;
              }
            }
          }
        }
      }
    }
    this.fbSeq = 1;
  }
}
