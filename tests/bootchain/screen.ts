// The stock UI as the twin region shows it: which page is open, and touch.
// SPDX-License-Identifier: GPL-2.0-or-later

import { AD5M_FB_WIDTH as W } from '../../web/src/twin/layout.gen.ts';
import type { Twin } from '../lib/twin.ts';
import { until } from '../lib/wait.ts';

/** Centre of each page icon. That of the open page is blue, the others are grey. */
const ICONS = { home: [39, 92], settings: [39, 343] } as const;
export type Page = keyof typeof ICONS;

export function pageOf(twin: Twin): Page | null {
  for (const [name, [cx, cy]] of Object.entries(ICONS) as [Page, readonly [number, number]][]) {
    let blue = 0;
    for (let y = cy - 16; y < cy + 16; y += 2) {
      for (let x = cx - 16; x < cx + 16; x++) {
        const at = twin.head.off_fb + (y * W + x) * 4;
        if (twin.bytes[at]! > 200 && twin.bytes[at + 2]! < 90) blue++;
      }
    }
    if (blue > 60) return name;
  }
  return null;
}

/** Presses for 0.3 s of the printer. */
export async function tapAt(twin: Twin, x: number, y: number): Promise<void> {
  await twin.command('TOUCH', [x, y, 1]);
  const end = twin.vtime() + 300_000_000;
  await until('0.3 s of the printer', () => twin.vtime() >= end, 30, 0.02);
  await twin.command('TOUCH', [x, y, 0]);
}

export const tap = (twin: Twin, page: Page): Promise<void> => tapAt(twin, ICONS[page][0], ICONS[page][1]);

/** Virtual seconds, and instructions in millions (0 without icount). */
export async function times(twin: Twin): Promise<string> {
  const { vtime_ns, insns_total } = await twin.state();
  return `${(vtime_ns / 1e9).toFixed(1).padStart(7)} v ${(insns_total / 1e6).toFixed(0).padStart(8)} M`;
}
