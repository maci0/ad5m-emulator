// The simulated demo: a SyntheticBackend fed with the page's own G-code, run
// ahead in small slices so the page never stalls, and the picture shown on
// the printer's display while no firmware draws one.
// SPDX-License-Identifier: GPL-2.0-or-later

import { DEMO, demoGcode } from '../scene/demo-gcode';
import { SyntheticBackend } from '../twin/synthetic';
import type { TwinSnapshot } from '../twin/backend';

export const PART_HEIGHT = DEMO.layers * DEMO.layerHeight;

export class Demo {
  readonly twin: SyntheticBackend;
  /** 0 to 1 while the run is being brought to its first visible state. */
  progress = 0;
  private ready = false;

  constructor(private readonly startAt = 0.56) {
    this.twin = new SyntheticBackend({ seed: 7, gcode: demoGcode() });
    this.twin.stepTick(0.02);
  }

  /** Spend about `ms` running ahead. Returns true once live. */
  advance(ms: number): boolean {
    if (this.ready) return true;
    const until = performance.now() + ms;
    const goal = this.startAt * PART_HEIGHT;
    while (performance.now() < until) {
      for (let i = 0; i < 16; i++) this.twin.stepTick(0.15);
      const s = this.twin.snapshot();
      const t = s ? Number(s.vtimeNs) / 1e9 : 0;
      const z = s ? s.pos[2] : 0;
      // The start sequence also lifts the nozzle; only count after it.
      if (t > 60) this.progress = Math.min(1, z / goal);
      if (t > 60 && z >= goal) {
        this.ready = true;
        void this.twin.start();
        return true;
      }
    }
    return false;
  }
}

export function layerOf(z: number): number {
  return Math.min(DEMO.layers, Math.max(0, Math.round(z / DEMO.layerHeight)));
}

/** Draws the display picture; says plainly that it is not the stock UI. */
export class DemoScreen {
  private readonly ctx: CanvasRenderingContext2D;
  /** The last touch; no firmware answers it, so the picture only shows where it was. */
  touch: { x: number; y: number; down: boolean } | null = null;

  constructor() {
    const c = document.createElement('canvas');
    c.width = 800;
    c.height = 480;
    const ctx = c.getContext('2d', { willReadFrequently: true });
    if (!ctx) throw new Error('2D canvas is unavailable');
    this.ctx = ctx;
  }

  draw(s: TwinSnapshot, fill: string): Uint8ClampedArray {
    const c = this.ctx;
    const l = layerOf(s.pos[2]);
    const f = l / DEMO.layers;
    const text = (t: string, x: number, y: number, size: number, color: string, weight = 400, face = 'B612') => {
      c.font = `${weight} ${size}px "${face}", sans-serif`;
      c.fillStyle = color;
      c.fillText(t, x, y);
    };
    c.fillStyle = '#10171a';
    c.fillRect(0, 0, 800, 480);
    c.fillStyle = fill;
    c.fillRect(0, 0, 800, 74);
    text('Simulated demo', 28, 49, 34, '#10171a', 700);
    text('Printing', 28, 134, 30, '#9fb0ae');
    text(`${Math.round(f * 100)} %`, 28, 236, 96, '#f2f6f5', 700);
    c.fillStyle = '#2b383c';
    c.fillRect(28, 268, 744, 14);
    c.fillStyle = fill;
    c.fillRect(28, 268, 744 * f, 14);
    const cell = (k: string, v: string, x: number) => {
      text(k, x, 336, 24, '#9fb0ae');
      text(v, x, 376, 32, '#f2f6f5', 400, 'B612 Mono');
    };
    cell('Nozzle', `${s.temp.hotend.toFixed(0)} °C`, 28);
    cell('Bed', `${s.temp.bed.toFixed(0)} °C`, 220);
    cell('Layer', `${l} / ${DEMO.layers}`, 400);
    cell('Height', `${Math.min(PART_HEIGHT, s.pos[2]).toFixed(1)} mm`, 610);
    text('The official firmware is not running.', 28, 446, 25, '#cfd9d7');
    if (this.touch?.down) {
      c.strokeStyle = '#f2f6f5';
      c.lineWidth = 4;
      c.beginPath();
      c.arc(this.touch.x, this.touch.y, 26, 0, Math.PI * 2);
      c.stroke();
    }
    return c.getImageData(0, 0, 800, 480).data;
  }
}
