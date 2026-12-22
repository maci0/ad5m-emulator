// Binary chunk decoder for the AD5M trace format (docs/trace-format.md).
// Used by replay-worker.ts and unit tests.
// SPDX-License-Identifier: GPL-2.0-or-later

import type {
  DepositionBatch,
  MmioEvent,
  MmioRegion,
  TwinSnapshot,
  UartEvent,
} from './backend';
import {
  AD5M_DEP_RECORD_SIZE,
  AD5M_DRAM_PAGES,
  AD5M_MMIO_RECORD_SIZE,
  AD5M_UART_RECORD_SIZE,
  Ad5mDepRecordLayout as DepL,
  Ad5mMmioRecordLayout as MmioL,
  Ad5mTwinStateLayout as StL,
  Ad5mUartRecordLayout as UartL,
} from './layout.gen';

export interface TraceChunkIndex {
  file: string;
  startNs: string;
  endNs: string;
  byteLength: number;
  keyframe: boolean;
}

export interface TraceManifest {
  format: 'ad5m-trace';
  version: 1;
  snapshotHz: number;
  durationNs: string;
  fbWidth: number;
  fbHeight: number;
  mmioRegions: MmioRegion[];
  chunks: TraceChunkIndex[];
}

export const TRACE_TAG = {
  SNAPSHOT: 1,
  DEPOSITION: 2,
  UART: 3,
  MMIO: 4,
  FB_RECT: 5,
  MMIO_COUNTS: 6,
  DRAM_HEAT: 7,
  CONSOLE: 8,
} as const;

export interface FbRect {
  fbSeq: number;
  x: number;
  y: number;
  w: number;
  h: number;
  rgba: Uint8ClampedArray;
}

export interface DecodedChunk {
  snapshots: TwinSnapshot[];
  depositions: DepositionBatch[];
  uart: UartEvent[];
  mmio: MmioEvent[];
  fbRects: FbRect[];
  mmioCounts: Uint32Array | null;
  dramHeat: Uint8Array | null;
  consoleBytes: Uint8Array[];
}

function readSnapshotAt(v: DataView, s: number): TwinSnapshot {
  return {
    bootStage: v.getUint32(s + StL.boot_stage, true),
    vtimeNs: v.getBigUint64(s + StL.vtime_ns, true),
    timeRatio: 1,
    motorSteps: [
      Number(v.getBigInt64(s + StL.motor_steps, true)),
      Number(v.getBigInt64(s + StL.motor_steps + 8, true)),
      Number(v.getBigInt64(s + StL.motor_steps + 16, true)),
      Number(v.getBigInt64(s + StL.motor_steps + 24, true)),
    ],
    motorStepHz: [
      v.getFloat32(s + StL.motor_step_hz, true),
      v.getFloat32(s + StL.motor_step_hz + 4, true),
      v.getFloat32(s + StL.motor_step_hz + 8, true),
      v.getFloat32(s + StL.motor_step_hz + 12, true),
    ],
    motorCurrentA: [
      v.getFloat32(s + StL.motor_current_a, true),
      v.getFloat32(s + StL.motor_current_a + 4, true),
      v.getFloat32(s + StL.motor_current_a + 8, true),
      v.getFloat32(s + StL.motor_current_a + 12, true),
    ],
    motorEnabled: v.getUint32(s + StL.motor_enabled, true),
    motorStalled: v.getUint32(s + StL.motor_stalled, true),
    pos: [
      v.getFloat64(s + StL.pos_x, true),
      v.getFloat64(s + StL.pos_y, true),
      v.getFloat64(s + StL.pos_z, true),
    ],
    filamentMm: v.getFloat64(s + StL.filament_mm, true),
    temp: {
      hotend: v.getFloat32(s + StL.temp_hotend, true),
      bed: v.getFloat32(s + StL.temp_bed, true),
      chamber: v.getFloat32(s + StL.temp_chamber, true),
      ambient: v.getFloat32(s + StL.temp_ambient, true),
    },
    duty: {
      hotend: v.getFloat32(s + StL.duty_hotend, true),
      bed: v.getFloat32(s + StL.duty_bed, true),
    },
    powerW: v.getFloat32(s + StL.power_w, true),
    fan: {
      part: v.getFloat32(s + StL.fan_part, true),
      heatbreak: v.getFloat32(s + StL.fan_heatbreak, true),
      chamber: v.getFloat32(s + StL.fan_chamber, true),
      internal: v.getFloat32(s + StL.fan_internal, true),
      external: v.getFloat32(s + StL.fan_external, true),
      pcb: v.getFloat32(s + StL.fan_pcb, true),
    },
    ledChamber: v.getFloat32(s + StL.led_chamber, true),
    lcdBacklight: v.getFloat32(s + StL.lcd_backlight, true),
    servoDeg: v.getFloat32(s + StL.servo_deg, true),
    weightG: v.getFloat32(s + StL.weight_g, true),
    tvocPpm: v.getFloat32(s + StL.tvoc_ppm, true),
    accelG: [
      v.getFloat32(s + StL.accel_g, true),
      v.getFloat32(s + StL.accel_g + 4, true),
      v.getFloat32(s + StL.accel_g + 8, true),
    ],
    buzzerHz: v.getFloat32(s + StL.buzzer_hz, true),
    inputs: v.getUint32(s + StL.inputs, true),
    faults: v.getUint32(s + StL.faults, true),
    fbSeq: v.getUint32(s + StL.fb_seq, true),
    depDropped: v.getUint32(s + StL.dep_dropped, true),
  };
}

/** Decode a decompressed chunk ArrayBuffer into structured records. */
export function decodeTraceChunk(buf: ArrayBuffer): DecodedChunk {
  const v = new DataView(buf);
  const bytes = new Uint8Array(buf);
  const out: DecodedChunk = {
    snapshots: [],
    depositions: [],
    uart: [],
    mmio: [],
    fbRects: [],
    mmioCounts: null,
    dramHeat: null,
    consoleBytes: [],
  };

  let off = 0;
  while (off + 6 <= buf.byteLength) {
    const tag = v.getUint8(off);
    const len = v.getUint32(off + 2, true);
    const p = off + 6;
    if (p + len > buf.byteLength) break;

    switch (tag) {
      case TRACE_TAG.SNAPSHOT: {
        out.snapshots.push(readSnapshotAt(v, p));
        break;
      }
      case TRACE_TAG.DEPOSITION: {
        const count = v.getUint32(p, true);
        const f32 = new Float32Array(count * 6);
        const meta = new Uint32Array(count);
        for (let i = 0; i < count; i++) {
          const r = p + 4 + i * AD5M_DEP_RECORD_SIZE;
          f32[i * 6] = v.getFloat32(r + DepL.x, true);
          f32[i * 6 + 1] = v.getFloat32(r + DepL.y, true);
          f32[i * 6 + 2] = v.getFloat32(r + DepL.z, true);
          f32[i * 6 + 3] = v.getFloat32(r + DepL.e_mm, true);
          f32[i * 6 + 4] = v.getFloat32(r + DepL.dt_s, true);
          f32[i * 6 + 5] = v.getFloat32(r + DepL.temp_c, true);
          const flags = v.getUint16(r + DepL.flags, true);
          const fan = v.getUint16(r + DepL.fan, true);
          meta[i] = (flags | (fan << 16)) >>> 0;
        }
        out.depositions.push({ count, f32, meta });
        break;
      }
      case TRACE_TAG.UART: {
        const count = v.getUint32(p, true);
        for (let i = 0; i < count; i++) {
          const r = p + 4 + i * AD5M_UART_RECORD_SIZE;
          out.uart.push({
            vtimeUs: v.getUint32(r + UartL.vtime_us, true),
            port: v.getUint8(r + UartL.port),
            dir: v.getUint8(r + UartL.dir) === 0 ? 0 : 1,
            byte: v.getUint8(r + UartL.byte),
          });
        }
        break;
      }
      case TRACE_TAG.MMIO: {
        const count = v.getUint32(p, true);
        for (let i = 0; i < count; i++) {
          const r = p + 4 + i * AD5M_MMIO_RECORD_SIZE;
          out.mmio.push({
            vtimeUs: v.getUint32(r + MmioL.vtime_us, true),
            addr: v.getUint32(r + MmioL.addr, true),
            value: v.getUint32(r + MmioL.value, true),
            core: v.getUint8(r + MmioL.core),
            isWrite: v.getUint8(r + MmioL.is_write) !== 0,
            size: v.getUint8(r + MmioL.size),
            region: v.getUint8(r + MmioL.region),
          });
        }
        break;
      }
      case TRACE_TAG.FB_RECT: {
        const fbSeq = v.getUint32(p, true);
        const x = v.getUint16(p + 4, true);
        const y = v.getUint16(p + 6, true);
        const w = v.getUint16(p + 8, true);
        const h = v.getUint16(p + 10, true);
        const rgba = new Uint8ClampedArray(bytes.slice(p + 12, p + 12 + w * h * 4));
        out.fbRects.push({ fbSeq, x, y, w, h, rgba });
        break;
      }
      case TRACE_TAG.MMIO_COUNTS: {
        const count = v.getUint32(p, true);
        const arr = new Uint32Array(count * 2);
        for (let i = 0; i < count * 2; i++) {
          arr[i] = v.getUint32(p + 4 + i * 4, true);
        }
        out.mmioCounts = arr;
        break;
      }
      case TRACE_TAG.DRAM_HEAT: {
        out.dramHeat = bytes.slice(p, p + Math.min(len, AD5M_DRAM_PAGES));
        break;
      }
      case TRACE_TAG.CONSOLE: {
        out.consoleBytes.push(bytes.slice(p, p + len));
        break;
      }
      default:
        break;
    }

    off = p + len;
  }

  return out;
}

/** Decompress a gzip ArrayBuffer using DecompressionStream('gzip'). */
export async function gunzip(gz: ArrayBuffer): Promise<ArrayBuffer> {
  const ds = new DecompressionStream('gzip');
  const stream = new Blob([gz]).stream().pipeThrough(ds);
  return new Response(stream).arrayBuffer();
}
