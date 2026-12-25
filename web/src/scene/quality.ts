// Picks render cost from measured frame time. Levels only move down on a
// slow run and up again after a long fast one, so the picture does not flicker.
// Level 0 is the simplified picture of plain.ts, for software renderers and
// for anything as slow; it is never left again.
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

/** Above this a frame is slow enough to give up the full picture, ms. */
const TOO_SLOW = 90;
/** Above this a frame is long enough to be felt by input, ms. */
const LONG = 50;

export const LEVELS: readonly Quality[] = [
  { dpr: 0.75, samples: 0, ao: false, bloom: false, dof: false, shadowEvery: 1, lod: [99, 30] },
  { dpr: 0.6, samples: 4, ao: false, bloom: false, dof: false, shadowEvery: 8, lod: [99, 30] },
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

  /** While false the page draws on without a rest: only pictures in a row tell what one costs. */
  settled: boolean;

  constructor(start: number) {
    this.level = start;
    this.settled = start === 0;
  }

  /** The pictures have another size now, and another cost. */
  again(): void {
    this.settled = this.level === 0;
  }

  /** Feed the time one frame took in ms; returns true when the level changed. */
  frame(ms: number): boolean {
    if (this.level === 0) return false;
    // Tab switches and loading stalls say nothing about the GPU.
    if (ms > 1500) return false;
    this.times.push(ms);
    if (this.times.length < (ms > 60 ? 8 : 45)) return false;
    const s = this.times.sort((a, b) => a - b);
    const mid = s[s.length >> 1]!;
    this.times = [];
    const floor = mid > TOO_SLOW ? 0 : 1;
    if (mid > 21 && this.level > floor) {
      this.ceiling = this.level - 1;
      this.level = Math.max(floor, this.level - (mid > 60 ? 2 : 1));
      this.calm = 0;
      this.settled = this.level === 0;
      return true;
    }
    this.calm = mid < 17.5 ? this.calm + 1 : 0;
    if (this.calm >= 2 && this.level < this.ceiling) {
      this.level++;
      this.calm = 0;
      this.settled = false;
      return true;
    }
    this.settled = this.calm === 0 || this.level >= this.ceiling;
    return false;
  }
}

/**
 * Decides when the next frame may start. A picture that takes long, by
 * graphics card or by software, is followed by an equally long pause, so that
 * clicks and keys are handled in between. Fast frames are never held back.
 */
export class Pacer {
  private sync: WebGLSync | null = null;
  private since = 0;
  private rest = 0;
  /** Duration of the last long frame, from its start until it was drawn; null once read. */
  private cost: number | null = null;

  constructor(private readonly gl: WebGL2RenderingContext) {}

  /** Whether a frame may start at `now`, the time of an animation frame. */
  free(now: number): boolean {
    const gl = this.gl;
    if (this.sync) {
      const ms = now - this.since;
      // A lost context never signals; the bound ends that wait.
      if (gl.getSyncParameter(this.sync, gl.SYNC_STATUS) === gl.SIGNALED || ms > 5000) {
        gl.deleteSync(this.sync);
        this.sync = null;
        if (ms > LONG) {
          this.cost = ms;
          this.rest = now + Math.min(ms, 1000);
        }
      } else if (ms > LONG) return false;
    }
    return now >= this.rest;
  }

  /** Call after drawing the frame that began at `now`. */
  drew(now: number): void {
    if (this.sync) return;
    this.since = now;
    this.sync = this.gl.fenceSync(this.gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
    this.gl.flush();
  }

  /** The duration of a long frame that has ended since the last call. */
  took(): number | null {
    const c = this.cost;
    this.cost = null;
    return c;
  }
}

/** A first guess from the renderer name; measurement corrects it. */
export function startLevel(gl: WebGL2RenderingContext | WebGLRenderingContext): number {
  const ext = gl.getExtension('WEBGL_debug_renderer_info');
  const name = ext ? String(gl.getParameter(ext.UNMASKED_RENDERER_WEBGL)) : '';
  if (/swiftshader|llvmpipe|softpipe|software|basic render/i.test(name)) return 0;
  return 3;
}
