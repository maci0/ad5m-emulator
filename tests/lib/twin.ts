// Reader and command writer for a file-backed twin region. Offsets come from
// layout.gen.ts, which scripts/gen-twin-layout.ts makes from twin_state.h.
// SPDX-License-Identifier: GPL-2.0-or-later

import { readFileSync } from 'node:fs';
import {
  AD5M_CMD_RECORD_SIZE,
  AD5M_CMD_RING_LEN,
  AD5M_DEP_RECORD_SIZE,
  AD5M_DEP_RING_LEN,
  AD5M_DRAM_PAGES,
  AD5M_TWIN_MAGIC,
  AD5M_TWIN_REGION_SIZE,
  Ad5mCmdOp,
  Ad5mCmdRecordLayout as CMD,
  Ad5mDepRecordLayout as DEP,
  Ad5mTwinHeaderLayout as HEADER,
  Ad5mTwinStateLayout as STATE,
} from '../../web/src/twin/layout.gen.ts';
import { now, TimeoutError, until } from './wait.ts';

type Field = keyof typeof STATE;
type Op = keyof typeof Ad5mCmdOp extends `AD5M_CMD_${infer Name}` ? Name : never;

// Those that are not a single uint32_t. A 64-bit number stays exact up to 2^53.
const WIDE = { vtime_ns: 'u64', insns_total: 'u64', pos_x: 'f64', pos_y: 'f64', pos_z: 'f64', filament_mm: 'f64' } as const;
const FOURS = { motor_steps: 'i64', motor_step_hz: 'f32', motor_current_a: 'f32', accel_g: 'f32' } as const;
const FLOATS: ReadonlySet<string> = new Set<Field>([
  'temp_hotend', 'temp_bed', 'temp_chamber', 'temp_ambient', 'duty_hotend', 'duty_bed', 'power_w', 'fan_part', 'fan_heatbreak', 'fan_chamber',
  'fan_internal', 'fan_external', 'fan_pcb', 'led_chamber', 'lcd_backlight', 'servo_deg', 'weight_g', 'tvoc_ppm', 'buzzer_hz', 'temp_soc',
]);
const SIZE = { u32: 4, f32: 4, u64: 8, i64: 8, f64: 8 } as const;

export type State = { [K in Field]: K extends keyof typeof FOURS ? number[] : number };

export interface Deposit { x: number; y: number; z: number; e_mm: number; dt_s: number; temp_c: number; vtime_ms: number; flags: number; fan: number }

export class Twin {
  readonly view: DataView;
  readonly head: { readonly [K in keyof typeof HEADER]: number };
  private readonly words: Uint32Array;

  private constructor(readonly bytes: Uint8Array) {
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    this.words = new Uint32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 4);
    this.head = Object.fromEntries(Object.entries(HEADER).map(([name, at]) => [name, this.view.getUint32(at, true)])) as Twin['head'];
  }

  /** Waits until QEMU has made the region in the file `path`. */
  static open(path: string, seconds = 10, alive: () => void = () => {}): Promise<Twin> {
    return until(`twin region in ${path}`, () => {
      alive();
      try {
        const file = Bun.file(path);
        if (file.size < AD5M_TWIN_REGION_SIZE || readFileSync(path).readUInt32LE(0) !== AD5M_TWIN_MAGIC) return null;
        return new Twin(Bun.mmap(path, { shared: true }));
      } catch {
        return null;
      }
    }, seconds, 0.02);
  }

  /** Atomic: the compiler must not keep an old value of what QEMU writes. */
  private word(field: 'seq' | 'cmd_head' | 'cmd_tail'): number {
    return Atomics.load(this.words, (this.head.off_state + STATE[field]) / 4);
  }

  private number(at: number, kind: keyof typeof SIZE): number {
    switch (kind) {
      case 'u32': return this.view.getUint32(at, true);
      case 'f32': return this.view.getFloat32(at, true);
      case 'f64': return this.view.getFloat64(at, true);
      case 'u64': return Number(this.view.getBigUint64(at, true));
      case 'i64': return Number(this.view.getBigInt64(at, true));
    }
  }

  private field(name: Field): number | number[] {
    const at = this.head.off_state + STATE[name];
    if (name in FOURS) {
      const kind = FOURS[name as keyof typeof FOURS];
      return Array.from({ length: name === 'accel_g' ? 3 : 4 }, (_, i) => this.number(at + i * SIZE[kind], kind));
    }
    return this.number(at, name in WIDE ? WIDE[name as keyof typeof WIDE] : FLOATS.has(name) ? 'f32' : 'u32');
  }

  /** Nanoseconds of the printer. */
  vtime(): number {
    return this.number(this.head.off_state + STATE.vtime_ns, 'u64');
  }

  /** All fields of one moment. */
  async state(): Promise<State> {
    const end = now() + 5;
    while (now() < end) {
      const seq = this.word('seq');
      // The writer may be off the CPU on a busy host.
      if (seq & 1) {
        await Bun.sleep(1);
        continue;
      }
      const out = Object.fromEntries((Object.keys(STATE) as Field[]).map((name) => [name, this.field(name)])) as State;
      if (this.word('seq') === seq) return out;
    }
    throw new TimeoutError('the twin state never settled');
  }

  /** Returns when QEMU has taken the command. */
  async command(op: Op, args: readonly number[] = [], floats: readonly number[] = [], seconds = 2): Promise<void> {
    const head = this.word('cmd_head');
    const at = this.head.off_cmd_ring + (head % AD5M_CMD_RING_LEN) * AD5M_CMD_RECORD_SIZE;
    this.bytes.fill(0, at, at + AD5M_CMD_RECORD_SIZE);
    this.view.setUint32(at + CMD.op, Ad5mCmdOp[`AD5M_CMD_${op}`], true);
    args.forEach((v, i) => this.view.setUint32(at + CMD.arg0 + 4 * i, v, true));
    floats.forEach((v, i) => this.view.setFloat32(at + CMD.farg0 + 4 * i, v, true));
    const next = (head + 1) >>> 0;
    Atomics.store(this.words, (this.head.off_state + STATE.cmd_head) / 4, next);
    await until(`command ${op} taken`, () => this.word('cmd_tail') === next, seconds, 0.002);
  }

  /** Recent transfers per block of 32 KiB, for blocks that have any. */
  dram(): Map<number, number> {
    const heat = this.bytes.subarray(this.head.off_dram_heat, this.head.off_dram_heat + AD5M_DRAM_PAGES);
    return new Map([...heat.entries()].filter(([, n]) => n));
  }

  /** The bytes of record `index`, counted since the start of the machine. */
  deposit(index: number): Uint8Array {
    const at = this.head.off_dep_ring + (index % AD5M_DEP_RING_LEN) * AD5M_DEP_RECORD_SIZE;
    return this.bytes.slice(at, at + AD5M_DEP_RECORD_SIZE);
  }

  /** From record `start` on, as far as the ring still has them. */
  deposits(start = 0): Deposit[] {
    const head = this.number(this.head.off_state + STATE.dep_head, 'u32');
    const out: Deposit[] = [];
    for (let i = Math.max(start, head - AD5M_DEP_RING_LEN); i < head; i++) {
      const v = new DataView(this.deposit(i).buffer);
      out.push({
        x: v.getFloat32(DEP.x, true), y: v.getFloat32(DEP.y, true), z: v.getFloat32(DEP.z, true), e_mm: v.getFloat32(DEP.e_mm, true),
        dt_s: v.getFloat32(DEP.dt_s, true), temp_c: v.getFloat32(DEP.temp_c, true), vtime_ms: v.getUint32(DEP.vtime_ms, true),
        flags: v.getUint16(DEP.flags, true), fan: v.getUint16(DEP.fan, true),
      });
    }
    return out;
  }
}
