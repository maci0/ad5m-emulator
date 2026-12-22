// Finds the chapters of a recording in its own records. The recorder writes
// them into the manifest, so the page need not read the whole recording.
// boot_stage does not tell: the stock kernel boots with a quiet console, so the
// lines it is derived from never appear.
// SPDX-License-Identifier: GPL-2.0-or-later

import { AD5M_FB_HEIGHT, AD5M_FB_WIDTH, Ad5mDepFlag } from './layout.gen';
import type { DecodedChunk } from './replay-codec';
import { drawRect } from './screen-codec';
import type { ChapterId, TraceChapter } from './trace-records';

/** U-Boot's last line, a printk line (seconds with 6 decimals; U-Boot prints fewer), or the banner. */
const KERNEL_LINE = /^\[ *\d+\.\d{6}\] |^(?:\[\d+\.\d{3}\])?Starting kernel |Linux version |Booting Linux/m;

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

/** The dialog "Printing completed": a green disc (0, 210, 110) above the middle of a white box. */
export function isPrintDone(rgba: Uint8ClampedArray): boolean {
  let [green, white] = [0, 0];
  for (let y = 100; y < 180; y++) {
    for (let x = 360; x < 440; x++) {
      const i = (y * AD5M_FB_WIDTH + x) * 4;
      const [r, g, b] = [rgba[i]!, rgba[i + 1]!, rgba[i + 2]!];
      if (g > 170 && r < 80 && b < 160) green++;
      else if (Math.min(r, g, b) > 240) white++;
    }
  }
  return green > 500 && white > 3000;
}

/** Duty of the bed heater that counts as heating. */
const HEATING = 0.05;
/** An extrusion this much above all earlier ones starts a layer, mm. */
const LAYER_MM = 0.05;

/** Feed it every chunk in order. */
export class ChapterFinder {
  private readonly found = new Map<ChapterId, bigint>();
  private readonly fb = new Uint8ClampedArray(AD5M_FB_WIDTH * AD5M_FB_HEIGHT * 4);
  private line = '';
  private top = -Infinity;

  add(d: DecodedChunk): void {
    let [text, rects, batch] = [0, 0, 0];
    d.snapshots.forEach((s, i) => {
      const upTo = d.marks[i]!;
      const mark = (id: ChapterId, when: () => boolean) => {
        if (!this.found.has(id) && when()) this.found.set(id, s.vtimeNs);
      };
      mark('power', () => true);
      if (this.found.has('home')) mark('homing', () => s.motorStepHz.slice(0, 3).some((hz) => hz !== 0));
      if (this.found.has('homing')) mark('heating', () => s.duty.bed > HEATING);
      for (; text < upTo.consoleBytes; text++) {
        this.line += String.fromCharCode(...d.consoleBytes[text]!);
        mark('kernel', () => KERNEL_LINE.test(this.line));
        this.line = this.line.slice(this.line.lastIndexOf('\n') + 1);
      }
      if (rects < upTo.fbRects) {
        for (; rects < upTo.fbRects; rects++) drawRect(this.fb, AD5M_FB_WIDTH, d.fbRects[rects]!);
        mark('home', () => isHome(this.fb));
        if (this.found.has('first-layer')) mark('done', () => isPrintDone(this.fb));
      }
      for (; batch < upTo.depositions; batch++) {
        const { count, f32, meta } = d.depositions[batch]!;
        for (let r = 0; r < count; r++) {
          const z = f32[r * 6 + 2]!;
          if ((meta[r]! & Ad5mDepFlag.AD5M_DEP_EXTRUDE) === 0 || !(f32[r * 6 + 3]! > 0) || z < this.top + LAYER_MM) continue;
          this.top = z;
          if (this.found.has('first-layer')) this.found.set('last-layer', s.vtimeNs);
          mark('first-layer', () => true);
        }
      }
    });
  }

  chapters(): TraceChapter[] {
    return [...this.found].map(([id, ns]) => ({ id, ns: ns.toString() })).sort((a, b) => (BigInt(a.ns) < BigInt(b.ns) ? -1 : 1));
  }
}
