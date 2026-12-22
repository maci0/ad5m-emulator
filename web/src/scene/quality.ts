// Picks render cost from measured frame time. Levels only move down on a
// slow run and up again after a long fast one, so the picture does not flicker.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { PostSettings } from './post';

export interface Quality extends PostSettings {
  /** Upper limit for device pixels per CSS pixel. */
  dpr: number;
  /** LED shadow map refresh interval in frames. */
  shadowEvery: number;
  /** Pixels per mm above which beads are drawn as full and light prisms. */
  lod: [number, number];
}

export const LEVELS: readonly Quality[] = [
  { dpr: 0.6, samples: 0, ao: false, bloom: false, dof: false, shadowEvery: 8, lod: [99, 30] },
  { dpr: 1, samples: 2, ao: false, bloom: true, dof: false, shadowEvery: 4, lod: [60, 14] },
  { dpr: 1.25, samples: 4, ao: true, bloom: true, dof: false, shadowEvery: 2, lod: [26, 8] },
  { dpr: 1.5, samples: 4, ao: true, bloom: true, dof: false, shadowEvery: 1, lod: [12, 5] },
  { dpr: 2, samples: 4, ao: true, bloom: true, dof: false, shadowEvery: 1, lod: [12, 5] },
];

export class QualityControl {
  level: number;
  private times: number[] = [];
  private calm = 0;
  private ceiling = LEVELS.length - 1;

  constructor(start: number) {
    this.level = start;
  }

  /** Feed one frame interval in ms; returns true when the level changed. */
  frame(ms: number): boolean {
    // Tab switches and loading stalls say nothing about the GPU.
    if (ms > 1500) return false;
    this.times.push(ms);
    if (this.times.length < (ms > 60 ? 8 : 45)) return false;
    const s = this.times.sort((a, b) => a - b);
    const mid = s[s.length >> 1]!;
    this.times = [];
    if (mid > 21 && this.level > 0) {
      this.ceiling = this.level - 1;
      this.level = mid > 60 ? Math.max(0, this.level - 2) : this.level - 1;
      this.calm = 0;
      return true;
    }
    this.calm = mid < 17.5 ? this.calm + 1 : 0;
    if (this.calm >= 2 && this.level < this.ceiling) {
      this.level++;
      this.calm = 0;
      return true;
    }
    return false;
  }
}

/** A first guess from the renderer name; measurement corrects it. */
export function startLevel(gl: WebGL2RenderingContext | WebGLRenderingContext): number {
  const ext = gl.getExtension('WEBGL_debug_renderer_info');
  const name = ext ? String(gl.getParameter(ext.UNMASKED_RENDERER_WEBGL)) : '';
  if (/swiftshader|llvmpipe|software/i.test(name)) return 0;
  return 2;
}
