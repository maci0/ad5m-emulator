// Finds the chapters of a recording in its own records. The recorder writes
// them into the manifest, so the page need not read the whole recording.
// boot_stage does not tell: the stock kernel boots with a quiet console, so the
// lines it is derived from never appear.
// SPDX-License-Identifier: GPL-2.0-or-later

import { AD5M_FB_HEIGHT, AD5M_FB_WIDTH, Ad5mDepFlag } from './layout.gen';
import type { DecodedChunk } from './replay-codec';
import { drawRect } from './screen-codec';
import type { ChapterId, TraceChapter } from './trace-records';

/** A printk line (seconds with 6 decimals; U-Boot prints fewer), or the banner. */
const KERNEL_LINE = /^\[ *\d+\.\d{6}\] |Linux version |Booting Linux/m;

/** The stock home page: a blue house (50, 141, 251) and a grey gear in the left bar. */
export function isHome(rgba: Uint8ClampedArray): boolean {
  const count = (cx: number, cy: number, ok: (r: number, g: number, b: number) => boolean) => {
    let n = 0;
    for (let y = cy - 20; y < cy + 20; y++) {
      for (let x = cx - 20; x < cx + 20; x++) {
        const i = (y * AD5M_FB_WIDTH + x) * 4;
        if (ok(rgba[i]!, rgba[i + 1]!, rgba[i + 2]!)) n++;
      }
    }
    return n;
  };
  return count(40, 92, (r, _g, b) => b > 200 && r < 100) > 200 && count(40, 344, (r, g, b) => Math.min(r, g, b) > 180) > 200;
}

/** More than four colours: a picture, not a fill that is still being painted. */
function isPicture(rgba: Uint8ClampedArray): boolean {
  const colours = new Set<number>();
  for (const p of new Uint32Array(rgba.buffer, rgba.byteOffset, rgba.length / 4)) {
    if (colours.add(p).size > 4) return true;
  }
  return false;
}

/** Feed it every chunk in order. */
export class ChapterFinder {
  private readonly found = new Map<ChapterId, bigint>();
  private readonly fb = new Uint8ClampedArray(AD5M_FB_WIDTH * AD5M_FB_HEIGHT * 4);
  private line = '';

  add(d: DecodedChunk): void {
    let [text, rects, batch] = [0, 0, 0];
    d.snapshots.forEach((s, i) => {
      const upTo = d.marks[i]!;
      const mark = (id: ChapterId, when: () => boolean) => {
        if (!this.found.has(id) && when()) this.found.set(id, s.vtimeNs);
      };
      for (; text < upTo.consoleBytes; text++) {
        this.line += String.fromCharCode(...d.consoleBytes[text]!);
        mark('kernel', () => KERNEL_LINE.test(this.line));
        this.line = this.line.slice(this.line.lastIndexOf('\n') + 1);
      }
      if (rects < upTo.fbRects) {
        for (; rects < upTo.fbRects; rects++) drawRect(this.fb, AD5M_FB_WIDTH, d.fbRects[rects]!);
        mark('start-screen', () => isPicture(this.fb));
        mark('home', () => isHome(this.fb));
      }
      for (; batch < upTo.depositions; batch++) {
        const { count, f32, meta } = d.depositions[batch]!;
        mark('print', () => meta.subarray(0, count).some((m, r) => (m & Ad5mDepFlag.AD5M_DEP_EXTRUDE) !== 0 && f32[r * 6 + 3]! > 0));
      }
    });
  }

  chapters(): TraceChapter[] {
    return [...this.found].map(([id, ns]) => ({ id, ns: ns.toString() })).sort((a, b) => (BigInt(a.ns) < BigInt(b.ns) ? -1 : 1));
  }
}
