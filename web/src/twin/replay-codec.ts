// Binary chunk decoder for the AD5M trace format (docs/trace-format.md).
// Used by replay-worker.ts and unit tests.
// SPDX-License-Identifier: GPL-2.0-or-later

import type {
  DepositionBatch,
  MmioEvent,
  TwinSnapshot,
  UartEvent,
} from './backend';
import { readHardware } from './hardware';
import {
  AD5M_DEP_RECORD_SIZE,
  AD5M_MMIO_RECORD_SIZE,
  AD5M_UART_RECORD_SIZE,
  Ad5mDepRecordLayout as DepL,
  Ad5mMmioRecordLayout as MmioL,
  Ad5mTwinStateLayout as StL,
  Ad5mUartRecordLayout as UartL,
} from './layout.gen';
import { decodeRect, type ScreenRect, TRACE_TAG, traceRecords } from './trace-records';

/** How many entries of each list belong to a snapshot or an earlier one. */
export interface SnapshotMark {
  depositions: number;
  uart: number;
  mmio: number;
  fbRects: number;
  mmioCounts: number;
  dramHeat: number;
  consoleBytes: number;
}

export interface DecodedChunk {
  snapshots: TwinSnapshot[];
  /** One per snapshot. */
  marks: SnapshotMark[];
  depositions: DepositionBatch[];
  uart: UartEvent[];
  mmio: MmioEvent[];
  fbRects: ScreenRect[];
  mmioCounts: Uint32Array[];
  dramHeat: Uint8Array[];
  consoleBytes: Uint8Array[];
}

function readSnapshotAt(v: DataView, s: number, size: number): TwinSnapshot {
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
    hardware: readHardware(v, s, size),
  };
}

/** `count` raw Ad5mDepRecord structs at `at`. */
export function readDepositions(v: DataView, at: number, count: number): DepositionBatch {
  const f32 = new Float32Array(count * 6);
  const meta = new Uint32Array(count);
  for (let i = 0; i < count; i++) {
    const r = at + i * AD5M_DEP_RECORD_SIZE;
    f32[i * 6] = v.getFloat32(r + DepL.x, true);
    f32[i * 6 + 1] = v.getFloat32(r + DepL.y, true);
    f32[i * 6 + 2] = v.getFloat32(r + DepL.z, true);
    f32[i * 6 + 3] = v.getFloat32(r + DepL.e_mm, true);
    f32[i * 6 + 4] = v.getFloat32(r + DepL.dt_s, true);
    f32[i * 6 + 5] = v.getFloat32(r + DepL.temp_c, true);
    meta[i] = (v.getUint16(r + DepL.flags, true) | (v.getUint16(r + DepL.fan, true) << 16)) >>> 0;
  }
  return { count, f32, meta };
}

/** Decode a decompressed chunk into structured records. Throws on a damaged one. */
export function decodeTraceChunk(buf: ArrayBuffer): DecodedChunk {
  const v = new DataView(buf);
  const out: DecodedChunk = {
    snapshots: [],
    marks: [],
    depositions: [],
    uart: [],
    mmio: [],
    fbRects: [],
    mmioCounts: [],
    dramHeat: [],
    consoleBytes: [],
  };

  const mark = () => {
    if (out.snapshots.length === 0) return;
    out.marks[out.snapshots.length - 1] = {
      depositions: out.depositions.length,
      uart: out.uart.length,
      mmio: out.mmio.length,
      fbRects: out.fbRects.length,
      mmioCounts: out.mmioCounts.length,
      dramHeat: out.dramHeat.length,
      consoleBytes: out.consoleBytes.length,
    };
  };

  for (const { tag, payload } of traceRecords(new Uint8Array(buf))) {
    const p = payload.byteOffset;
    switch (tag) {
      case TRACE_TAG.SNAPSHOT: {
        mark();
        out.snapshots.push(readSnapshotAt(v, p, payload.byteLength));
        break;
      }
      case TRACE_TAG.DEPOSITION: {
        const count = v.getUint32(p, true);
        out.depositions.push(readDepositions(v, p + 4, count));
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
        out.fbRects.push(decodeRect(payload.slice()));
        break;
      }
      case TRACE_TAG.MMIO_COUNTS: {
        const count = v.getUint32(p, true);
        const arr = new Uint32Array(count * 2);
        for (let i = 0; i < count * 2; i++) {
          arr[i] = v.getUint32(p + 4 + i * 4, true);
        }
        out.mmioCounts.push(arr);
        break;
      }
      case TRACE_TAG.DRAM_HEAT: {
        out.dramHeat.push(payload.slice());
        break;
      }
      case TRACE_TAG.CONSOLE: {
        out.consoleBytes.push(payload.slice());
        break;
      }
    }
  }
  mark();

  return out;
}

/** Decompress a gzip ArrayBuffer using DecompressionStream('gzip'). */
export async function gunzip(gz: ArrayBuffer): Promise<ArrayBuffer> {
  const ds = new DecompressionStream('gzip');
  const stream = new Blob([gz]).stream().pipeThrough(ds);
  return new Response(stream).arrayBuffer();
}
