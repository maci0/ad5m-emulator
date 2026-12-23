// The twin region's command ring: everything that enters the printer passes
// here with a virtual time. QEMU takes commands on a 5 ms tick and writes the
// time of the tick into the record (hw/arm/ad5m/twin.c). An equal machine that
// gets the same records with these times does the same.
// SPDX-License-Identifier: GPL-2.0-or-later
import type { TwinCommand } from './backend';
import {
  AD5M_CMD_RECORD_SIZE, AD5M_CMD_RING_LEN, Ad5mCmdOp, Ad5mCmdRecordLayout as Cmd, Ad5mTwinStateLayout as State,
} from './layout.gen';

/** WASM_CMD_CONSOLE of system/wasm-bridge.h: args[0] bytes follow in the record. */
export const CONSOLE_OP = 32;
const CONSOLE_BYTES = 16;

/** A record: the words arg0 to farg1, floats as their bits. */
export interface Input {
  /** Virtual time in ns, 0 for "at once". */
  at: bigint;
  op: number;
  words: readonly number[];
}

const WORDS = 5;
const bits = new DataView(new ArrayBuffer(4));
const float = (v: number): number => { bits.setFloat32(0, v); return bits.getUint32(0); };

export function commandInput(cmd: TwinCommand): Input {
  const of = (op: number, args: readonly number[], floats: readonly number[] = []): Input => ({
    at: 0n, op,
    words: [args[0] ?? 0, args[1] ?? 0, args[2] ?? 0, float(floats[0] ?? 0), float(floats[1] ?? 0)].map((v) => v >>> 0),
  });
  switch (cmd.op) {
    case 'touch': return of(Ad5mCmdOp.AD5M_CMD_TOUCH, [cmd.x, cmd.y, cmd.down ? 1 : 0]);
    case 'fault': return of(Ad5mCmdOp.AD5M_CMD_FAULT, [cmd.bit, cmd.on ? 1 : 0]);
    case 'input': return of(Ad5mCmdOp.AD5M_CMD_INPUT, [cmd.bit, cmd.active ? 1 : 0]);
    case 'ambient': return of(Ad5mCmdOp.AD5M_CMD_AMBIENT, [], [cmd.celsius]);
    case 'bedTilt': return of(Ad5mCmdOp.AD5M_CMD_BED_TILT, [], [cmd.xMm, cmd.yMm]);
    case 'mmioTrace': return of(Ad5mCmdOp.AD5M_CMD_MMIO_TRACE, [cmd.coreMask]);
    case 'reset': return of(Ad5mCmdOp.AD5M_CMD_RESET, []);
  }
}

/** A place on the display, in its pixels. */
export interface Place { x: number; y: number }

/** Where a finger is down after these inputs, null if none is. undefined: they have no touch. */
export function fingerAfter(inputs: readonly Input[]): Place | null | undefined {
  const last = inputs.findLast((i) => i.op === Ad5mCmdOp.AD5M_CMD_TOUCH);
  if (!last) return undefined;
  const [x = 0, y = 0, down] = last.words;
  return down ? { x, y } : null;
}

/**
 * Lifts a finger that was down when the machine was saved. The touch is repeated first, which the panel ignores:
 * builds up to `machine-3` pass on a release only after a touch in the same process.
 */
export const liftInputs = (p: Place): Input[] => [true, false].map((down) => commandInput({ op: 'touch', ...p, down }));

export function consoleInputs(bytes: Uint8Array): Input[] {
  const out: Input[] = [];
  for (let i = 0; i < bytes.length; i += CONSOLE_BYTES) {
    const part = new Uint8Array(CONSOLE_BYTES);
    part.set(bytes.subarray(i, i + CONSOLE_BYTES));
    const v = new DataView(part.buffer);
    out.push({
      at: 0n, op: CONSOLE_OP,
      words: [Math.min(CONSOLE_BYTES, bytes.length - i), ...[0, 4, 8, 12].map((o) => v.getUint32(o, true))],
    });
  }
  return out;
}

export class CommandRing {
  private readonly view: DataView;
  private readonly head: Int32Array;
  private readonly tail: Int32Array;
  private readonly offset: number;
  private seen: number;
  private readonly queue: Input[] = [];
  /** What the machine has taken, in order, with the time at which it did. */
  readonly taken: Input[] = [];

  constructor(memory: ArrayBufferLike, base: number, offState: number, offCmdRing: number) {
    this.view = new DataView(memory, base);
    this.head = new Int32Array(memory, base + offState + State.cmd_head, 1);
    this.tail = new Int32Array(memory, base + offState + State.cmd_tail, 1);
    this.offset = offCmdRing;
    this.seen = Atomics.load(this.tail, 0) >>> 0;
  }

  /** Everything after an input waits for it, so times must not go back. */
  push(...inputs: readonly Input[]): void {
    for (const i of inputs) this.queue.push(i);
    this.pump();
  }

  private slot(index: number): number {
    return this.offset + (index % AD5M_CMD_RING_LEN) * AD5M_CMD_RECORD_SIZE;
  }

  /** Collect what was taken and fill up the ring. Call it often. */
  pump(): void {
    const tail = Atomics.load(this.tail, 0) >>> 0;
    const v = this.view;
    for (; this.seen !== tail; this.seen = (this.seen + 1) >>> 0) {
      const at = this.slot(this.seen);
      this.taken.push({
        at: v.getBigUint64(at + Cmd.at_ns, true), op: v.getUint32(at + Cmd.op, true),
        words: Array.from({ length: WORDS }, (_, i) => v.getUint32(at + Cmd.arg0 + 4 * i, true)),
      });
    }
    let head = Atomics.load(this.head, 0) >>> 0;
    let n = 0;
    for (const input of this.queue) {
      if (((head - tail) >>> 0) >= AD5M_CMD_RING_LEN) break;
      const at = this.slot(head);
      v.setUint32(at + Cmd.op, input.op, true);
      input.words.forEach((w, i) => { v.setUint32(at + Cmd.arg0 + 4 * i, w, true); });
      v.setBigUint64(at + Cmd.at_ns, input.at, true);
      head = (head + 1) >>> 0;
      n++;
    }
    if (n) {
      this.queue.splice(0, n);
      Atomics.store(this.head, 0, head | 0);
    }
  }

  /** Time of the first input that found no room; the machine must not pass it. */
  get waitingFrom(): bigint | null { return this.queue[0]?.at ?? null; }
  /** Nothing is on its way into the machine. */
  get idle(): boolean {
    return this.queue.length === 0 && Atomics.load(this.head, 0) === Atomics.load(this.tail, 0);
  }
}
