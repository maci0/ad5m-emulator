// Reader over an ArrayBuffer or SharedArrayBuffer containing an AD5M twin region.
// Used by the WASM, native and replay backends.
// SPDX-License-Identifier: GPL-2.0-or-later

import type {
  DepositionBatch,
  MmioEvent,
  MmioRegion,
  TwinSnapshot,
  UartEvent,
} from './backend.ts';
import { readHardware } from './hardware';
import {
  AD5M_DEP_RECORD_SIZE,
  AD5M_DEP_RING_LEN,
  AD5M_DRAM_PAGES,
  AD5M_FB_HEIGHT,
  AD5M_FB_WIDTH,
  AD5M_MMIO_COUNT_SIZE,
  AD5M_MMIO_DESC_SIZE,
  AD5M_MMIO_RECORD_SIZE,
  AD5M_MMIO_REGIONS,
  AD5M_MMIO_RING_LEN,
  AD5M_TWIN_ABI,
  AD5M_TWIN_MAGIC,
  AD5M_UART_RECORD_SIZE,
  AD5M_UART_RING_LEN,
  Ad5mDepRecordLayout as DepL,
  Ad5mMmioDescLayout as DescL,
  Ad5mMmioRecordLayout as MmioL,
  Ad5mTwinHeaderLayout as HdrL,
  Ad5mTwinStateLayout as StL,
  Ad5mUartRecordLayout as UartL,
} from './layout.gen';

export interface TwinHeader {
  magic: number;
  abi: number;
  regionSize: number;
  offState: number;
  offMmioCount: number;
  offMmioDesc: number;
  offDramHeat: number;
  offDepRing: number;
  offUartRing: number;
  offMmioRing: number;
  offCmdRing: number;
  offFb: number;
}

export interface DrainResult<T> {
  items: T;
  dropped: number;
}

const textDecoder = new TextDecoder('ascii');
const IS_LE = new Uint8Array(new Uint32Array([1]).buffer)[0] === 1;
const EMPTY_F32 = new Float32Array(0);
const EMPTY_U32 = new Uint32Array(0);
const EMPTY_DEP: DepositionBatch = { count: 0, f32: EMPTY_F32, meta: EMPTY_U32 };
const EMPTY_UART: UartEvent[] = [];
const EMPTY_MMIO: MmioEvent[] = [];

export class TwinReader {
  readonly view: DataView;
  readonly bytes: Uint8Array;
  readonly base: number;
  readonly header: TwinHeader;

  private depTail = 0;
  private uartTail = 0;
  private mmioTail = 0;
  private lastFbSeq = -1;
  private lastVtimeNs = 0n;
  private lastWallMs = 0;
  private smoothedRatio = 0;

  private readonly fbRgba = new Uint8ClampedArray(AD5M_FB_WIDTH * AD5M_FB_HEIGHT * 4);
  private readonly fbRgba32 = new Uint32Array(this.fbRgba.buffer);
  private readonly countsBuf = new Uint32Array(AD5M_MMIO_REGIONS * 2);
  private readonly dramBuf = new Uint8Array(AD5M_DRAM_PAGES);
  private regionsCache: MmioRegion[] | null = null;

  constructor(buffer: ArrayBufferLike, baseOffset = 0) {
    this.base = baseOffset;
    this.view = new DataView(buffer, baseOffset);
    this.bytes = new Uint8Array(buffer, baseOffset);

    const magic = this.view.getUint32(HdrL.magic, true);
    const abi = this.view.getUint32(HdrL.abi, true);
    if (magic !== AD5M_TWIN_MAGIC) {
      throw new Error(`Invalid twin region magic: 0x${magic.toString(16)}`);
    }
    if (abi !== AD5M_TWIN_ABI) {
      throw new Error(`Unsupported twin region ABI: ${abi} (expected ${AD5M_TWIN_ABI})`);
    }

    this.header = {
      magic,
      abi,
      regionSize: this.view.getUint32(HdrL.region_size, true),
      offState: this.view.getUint32(HdrL.off_state, true),
      offMmioCount: this.view.getUint32(HdrL.off_mmio_count, true),
      offMmioDesc: this.view.getUint32(HdrL.off_mmio_desc, true),
      offDramHeat: this.view.getUint32(HdrL.off_dram_heat, true),
      offDepRing: this.view.getUint32(HdrL.off_dep_ring, true),
      offUartRing: this.view.getUint32(HdrL.off_uart_ring, true),
      offMmioRing: this.view.getUint32(HdrL.off_mmio_ring, true),
      offCmdRing: this.view.getUint32(HdrL.off_cmd_ring, true),
      offFb: this.view.getUint32(HdrL.off_fb, true),
    };
  }

  /**
   * Read Ad5mTwinState under the seqlock. Retries up to maxRetries if the
   * producer is mid-write (odd seq or seq changed during read).
   */
  readSnapshot(maxRetries = 16): TwinSnapshot | null {
    const s = this.header.offState;
    const v = this.view;

    for (let attempt = 0; attempt < maxRetries; attempt++) {
      const seq1 = v.getUint32(s + StL.seq, true);
      if ((seq1 & 1) !== 0) continue;

      const bootStage = v.getUint32(s + StL.boot_stage, true);
      const vtimeNs = v.getBigUint64(s + StL.vtime_ns, true);

      const motorSteps: [number, number, number, number] = [
        Number(v.getBigInt64(s + StL.motor_steps, true)),
        Number(v.getBigInt64(s + StL.motor_steps + 8, true)),
        Number(v.getBigInt64(s + StL.motor_steps + 16, true)),
        Number(v.getBigInt64(s + StL.motor_steps + 24, true)),
      ];
      const motorStepHz: [number, number, number, number] = [
        v.getFloat32(s + StL.motor_step_hz, true),
        v.getFloat32(s + StL.motor_step_hz + 4, true),
        v.getFloat32(s + StL.motor_step_hz + 8, true),
        v.getFloat32(s + StL.motor_step_hz + 12, true),
      ];
      const motorCurrentA: [number, number, number, number] = [
        v.getFloat32(s + StL.motor_current_a, true),
        v.getFloat32(s + StL.motor_current_a + 4, true),
        v.getFloat32(s + StL.motor_current_a + 8, true),
        v.getFloat32(s + StL.motor_current_a + 12, true),
      ];
      const motorEnabled = v.getUint32(s + StL.motor_enabled, true);
      const motorStalled = v.getUint32(s + StL.motor_stalled, true);

      const pos: [number, number, number] = [
        v.getFloat64(s + StL.pos_x, true),
        v.getFloat64(s + StL.pos_y, true),
        v.getFloat64(s + StL.pos_z, true),
      ];
      const filamentMm = v.getFloat64(s + StL.filament_mm, true);

      const temp = {
        hotend: v.getFloat32(s + StL.temp_hotend, true),
        bed: v.getFloat32(s + StL.temp_bed, true),
        chamber: v.getFloat32(s + StL.temp_chamber, true),
        ambient: v.getFloat32(s + StL.temp_ambient, true),
      };
      const duty = {
        hotend: v.getFloat32(s + StL.duty_hotend, true),
        bed: v.getFloat32(s + StL.duty_bed, true),
      };
      const powerW = v.getFloat32(s + StL.power_w, true);
      const fan = {
        part: v.getFloat32(s + StL.fan_part, true),
        heatbreak: v.getFloat32(s + StL.fan_heatbreak, true),
        chamber: v.getFloat32(s + StL.fan_chamber, true),
        internal: v.getFloat32(s + StL.fan_internal, true),
        external: v.getFloat32(s + StL.fan_external, true),
        pcb: v.getFloat32(s + StL.fan_pcb, true),
      };
      const ledChamber = v.getFloat32(s + StL.led_chamber, true);
      const lcdBacklight = v.getFloat32(s + StL.lcd_backlight, true);
      const servoDeg = v.getFloat32(s + StL.servo_deg, true);
      const weightG = v.getFloat32(s + StL.weight_g, true);
      const tvocPpm = v.getFloat32(s + StL.tvoc_ppm, true);
      const accelG: [number, number, number] = [
        v.getFloat32(s + StL.accel_g, true),
        v.getFloat32(s + StL.accel_g + 4, true),
        v.getFloat32(s + StL.accel_g + 8, true),
      ];
      const buzzerHz = v.getFloat32(s + StL.buzzer_hz, true);
      const inputs = v.getUint32(s + StL.inputs, true);
      const faults = v.getUint32(s + StL.faults, true);
      const fbSeq = v.getUint32(s + StL.fb_seq, true);
      const depDropped = v.getUint32(s + StL.dep_dropped, true);
      const hardware = readHardware(v, s, this.header.offMmioCount - s);

      const seq2 = v.getUint32(s + StL.seq, true);
      if (seq1 !== seq2) continue;

      const nowMs = performance.now();
      if (this.lastWallMs > 0 && nowMs > this.lastWallMs) {
        const dWallS = (nowMs - this.lastWallMs) / 1000;
        const dVirtS = Number(vtimeNs - this.lastVtimeNs) / 1e9;
        const inst = dVirtS / dWallS;
        const alpha = Math.min(1, dWallS);
        this.smoothedRatio = this.smoothedRatio * (1 - alpha) + inst * alpha;
      }
      this.lastWallMs = nowMs;
      this.lastVtimeNs = vtimeNs;

      return {
        bootStage,
        vtimeNs,
        timeRatio: this.smoothedRatio,
        motorSteps,
        motorStepHz,
        motorCurrentA,
        motorEnabled,
        motorStalled,
        pos,
        filamentMm,
        temp,
        duty,
        powerW,
        fan,
        ledChamber,
        lcdBacklight,
        servoDeg,
        weightG,
        tvocPpm,
        accelG,
        buzzerHz,
        inputs,
        faults,
        fbSeq,
        depDropped,
        hardware,
      };
    }

    return null;
  }

  /** Drain deposition ring since last call with overflow detection. */
  drainDeposition(): DrainResult<DepositionBatch> {
    const head = this.view.getUint32(this.header.offState + StL.dep_head, true);
    let avail = (head - this.depTail) >>> 0;
    let dropped = 0;
    if (avail > AD5M_DEP_RING_LEN) {
      dropped = avail - AD5M_DEP_RING_LEN;
      this.depTail = (head - AD5M_DEP_RING_LEN) >>> 0;
      avail = AD5M_DEP_RING_LEN;
    }
    if (avail === 0) return { items: EMPTY_DEP, dropped };
    const f32 = new Float32Array(avail * 6);
    const meta = new Uint32Array(avail);
    const mask = AD5M_DEP_RING_LEN - 1;
    const ringOff = this.header.offDepRing;
    const v = this.view;

    for (let i = 0; i < avail; i++) {
      const idx = (this.depTail + i) & mask;
      const rec = ringOff + idx * AD5M_DEP_RECORD_SIZE;
      const fBase = i * 6;
      f32[fBase] = v.getFloat32(rec + DepL.x, true);
      f32[fBase + 1] = v.getFloat32(rec + DepL.y, true);
      f32[fBase + 2] = v.getFloat32(rec + DepL.z, true);
      f32[fBase + 3] = v.getFloat32(rec + DepL.e_mm, true);
      f32[fBase + 4] = v.getFloat32(rec + DepL.dt_s, true);
      f32[fBase + 5] = v.getFloat32(rec + DepL.temp_c, true);
      const flags = v.getUint16(rec + DepL.flags, true);
      const fan = v.getUint16(rec + DepL.fan, true);
      meta[i] = (flags | (fan << 16)) >>> 0;
    }

    this.depTail = head;
    return { items: { count: avail, f32, meta }, dropped };
  }

  /** Drain UART ring since last call with overflow detection. */
  drainUart(): DrainResult<UartEvent[]> {
    const head = this.view.getUint32(this.header.offState + StL.uart_head, true);
    let avail = (head - this.uartTail) >>> 0;
    let dropped = 0;
    if (avail > AD5M_UART_RING_LEN) {
      dropped = avail - AD5M_UART_RING_LEN;
      this.uartTail = (head - AD5M_UART_RING_LEN) >>> 0;
      avail = AD5M_UART_RING_LEN;
    }
    if (avail === 0) return { items: EMPTY_UART, dropped };
    const items: UartEvent[] = new Array(avail);
    const mask = AD5M_UART_RING_LEN - 1;
    const ringOff = this.header.offUartRing;
    const v = this.view;

    for (let i = 0; i < avail; i++) {
      const idx = (this.uartTail + i) & mask;
      const rec = ringOff + idx * AD5M_UART_RECORD_SIZE;
      const dir = v.getUint8(rec + UartL.dir) === 0 ? 0 : 1;
      items[i] = {
        vtimeUs: v.getUint32(rec + UartL.vtime_us, true),
        port: v.getUint8(rec + UartL.port),
        dir,
        byte: v.getUint8(rec + UartL.byte),
      };
    }

    this.uartTail = head;
    return { items, dropped };
  }

  /** Drain MMIO ring since last call with overflow detection. */
  drainMmio(): DrainResult<MmioEvent[]> {
    const head = this.view.getUint32(this.header.offState + StL.mmio_head, true);
    let avail = (head - this.mmioTail) >>> 0;
    let dropped = 0;
    if (avail > AD5M_MMIO_RING_LEN) {
      dropped = avail - AD5M_MMIO_RING_LEN;
      this.mmioTail = (head - AD5M_MMIO_RING_LEN) >>> 0;
      avail = AD5M_MMIO_RING_LEN;
    }
    if (avail === 0) return { items: EMPTY_MMIO, dropped };
    const items: MmioEvent[] = new Array(avail);
    const mask = AD5M_MMIO_RING_LEN - 1;
    const ringOff = this.header.offMmioRing;
    const v = this.view;

    for (let i = 0; i < avail; i++) {
      const idx = (this.mmioTail + i) & mask;
      const rec = ringOff + idx * AD5M_MMIO_RECORD_SIZE;
      items[i] = {
        vtimeUs: v.getUint32(rec + MmioL.vtime_us, true),
        addr: v.getUint32(rec + MmioL.addr, true),
        value: v.getUint32(rec + MmioL.value, true),
        core: v.getUint8(rec + MmioL.core),
        isWrite: v.getUint8(rec + MmioL.is_write) !== 0,
        size: v.getUint8(rec + MmioL.size),
        region: v.getUint8(rec + MmioL.region),
      };
    }

    this.mmioTail = head;
    return { items, dropped };
  }

  /** Read and cache the MMIO region descriptor table. */
  mmioRegions(): readonly MmioRegion[] {
    if (this.regionsCache) return this.regionsCache;
    const regions: MmioRegion[] = [];
    const base = this.header.offMmioDesc;
    const v = this.view;

    for (let i = 0; i < AD5M_MMIO_REGIONS; i++) {
      const off = base + i * AD5M_MMIO_DESC_SIZE;
      const nameStart = off + DescL.name;
      let end = nameStart;
      while (end < nameStart + 24 && this.bytes[end] !== 0) end++;
      if (end === nameStart) break;
      // slice() copies: browsers may refuse to decode shared memory.
      const name = textDecoder.decode(this.bytes.slice(nameStart, end));
      regions.push({
        name,
        base: v.getUint32(off + DescL.base, true),
        size: v.getUint32(off + DescL.size, true),
        core: v.getUint32(off + DescL.core, true),
        stub: (v.getUint32(off + DescL.flags, true) & 1) !== 0,
      });
    }

    this.regionsCache = regions;
    return regions;
  }

  /** Copy interleaved [reads, writes] counts per region index. */
  mmioCounts(): Uint32Array {
    const base = this.header.offMmioCount;
    const v = this.view;
    for (let i = 0; i < AD5M_MMIO_REGIONS; i++) {
      const off = base + i * AD5M_MMIO_COUNT_SIZE;
      this.countsBuf[i * 2] = v.getUint32(off, true);
      this.countsBuf[i * 2 + 1] = v.getUint32(off + 4, true);
    }
    return this.countsBuf;
  }

  /** Copy the 4096-byte DRAM page heat grid. */
  dramHeat(): Uint8Array {
    const off = this.header.offDramHeat;
    this.dramBuf.set(this.bytes.subarray(off, off + AD5M_DRAM_PAGES));
    return this.dramBuf;
  }

  /** Convert the xRGB scanout framebuffer to RGBA8, cached by fbSeq. */
  framebuffer(): Uint8ClampedArray {
    const fbSeq = this.view.getUint32(this.header.offState + StL.fb_seq, true);
    if (fbSeq === this.lastFbSeq) return this.fbRgba;
    this.lastFbSeq = fbSeq;

    const fbOff = this.header.offFb;
    const pixels = AD5M_FB_WIDTH * AD5M_FB_HEIGHT;
    const absOff = this.base + fbOff;

    if (IS_LE && (absOff & 3) === 0) {
      const src32 = new Uint32Array(this.bytes.buffer, absOff, pixels);
      const dst32 = this.fbRgba32;
      for (let i = 0; i < pixels; i++) {
        // Little-endian xRGB (0xXXRRGGBB) -> RGBA (0xFFBBGGRR)
        const p = src32[i] ?? 0;
        dst32[i] = ((p & 0x0000ff00) | 0xff000000
          | ((p & 0x000000ff) << 16) | ((p >>> 16) & 0x000000ff)) >>> 0;
      }
      return this.fbRgba;
    }

    const src = this.bytes;
    const dst = this.fbRgba;

    for (let i = 0; i < pixels; i++) {
      const s = fbOff + i * 4;
      const d = i * 4;
      // Little-endian xRGB (0x00RRGGBB): bytes are B, G, R, x
      dst[d] = src[s + 2] ?? 0;
      dst[d + 1] = src[s + 1] ?? 0;
      dst[d + 2] = src[s] ?? 0;
      dst[d + 3] = 255;
    }

    return this.fbRgba;
  }
}
