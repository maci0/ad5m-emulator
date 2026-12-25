// Tells an emulator that stands from one that is slow. A thread of QEMU can miss
// the wake-up after a call into the page and then sleeps for ever, without an
// error: the race in system/lib/pthread/proxying.c of Emscripten 5.0.2.
// SPDX-License-Identifier: GPL-2.0-or-later

/** Between two looks. */
export const LOOK_MS = 500;
/** Without any movement. The longest pause in the starts that were measured is 1 s, see docs/running.md. */
export const STANDS_MS = 30_000;
/** One look counts for no more: the computer slept, or the browser held the timers of the page. */
const MOST_MS = 2 * LOOK_MS;

export interface Look {
  /** ms, of a clock that only goes on. */
  now: number;
  /** A browser slows the timers and threads of a hidden page. */
  visible: boolean;
  /** Something has to move: the machine is not paused, and waits for no answer from the page. */
  due: boolean;
  /** What changes when anything has moved. */
  signs: string;
}

export class Standstill {
  /** Time that counted since the last movement, ms. */
  quiet = 0;
  private last: Look | null = null;

  /** Whether the emulator stands. It can still go on by itself. */
  look(l: Look): boolean {
    const { last } = this;
    this.last = l;
    if (!last || l.signs !== last.signs) this.quiet = 0;
    else if (l.due && l.visible && last.visible) this.quiet += Math.min(l.now - last.now, MOST_MS);
    // One that is paused stands on purpose. A question to the page only stops the count.
    return this.quiet >= STANDS_MS;
  }
}
