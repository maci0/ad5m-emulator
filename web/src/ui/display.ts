// The printer's display as a tab beside the picture: it shows what the panel
// shows and takes touches, wherever the 3D view looks.
// SPDX-License-Identifier: GPL-2.0-or-later

import { make, section } from '../panels/dom';
import type { Panel } from '../panels/panel';
import { AD5M_FB_HEIGHT as H, AD5M_FB_WIDTH as W } from '../twin/layout.gen';
import { Pen, type TouchPoint } from './touch';
import './display.css';

export class DisplayView implements Panel {
  readonly id = 'display';
  readonly title = 'Display';
  private readonly root = section('Display', null);
  private readonly canvas = make('canvas');
  private readonly mark = make('i');
  private readonly hint = make('p', 'inst-small');
  private readonly pen: Pen;
  /** The newest picture; drawn when the tab opens. */
  private px: Uint8ClampedArray | null = null;
  private light = 1;

  constructor(works: () => boolean, send: (p: TouchPoint) => void, leave: () => void, power: HTMLButtonElement) {
    this.pen = new Pen(works, (p) => {
      send(p);
      this.place();
    }, leave);
    const { canvas } = this;
    canvas.width = W;
    canvas.height = H;
    const pad = make('div', 'panel-screen', canvas, this.mark);
    this.pen.keys(pad);
    pad.addEventListener('keydown', () => this.place());
    const at = (e: PointerEvent) => {
      const r = canvas.getBoundingClientRect();
      this.pen.press((e.clientX - r.left) / r.width, (e.clientY - r.top) / r.height);
    };
    let pointer: number | null = null;
    pad.addEventListener('pointerdown', (e) => {
      if (pointer !== null || e.button !== 0 || !works()) return;
      pointer = e.pointerId;
      pad.setPointerCapture(e.pointerId);
      at(e);
    });
    pad.addEventListener('pointermove', (e) => {
      pad.style.cursor = works() ? 'pointer' : '';
      if (e.pointerId === pointer) at(e);
    });
    for (const t of ['pointerup', 'pointercancel', 'lostpointercapture'] as const) {
      pad.addEventListener(t, (e) => {
        if (e.pointerId !== pointer) return;
        pointer = null;
        this.pen.lift();
      });
    }
    this.root.append(pad, make('div', 'panel-row', this.hint, power));
  }

  private place(): void {
    this.mark.style.left = `${((this.pen.at.x + 0.5) / W) * 100}%`;
    this.mark.style.top = `${((this.pen.at.y + 0.5) / H) * 100}%`;
  }

  /** RGBA of the whole panel. */
  draw(px: Uint8ClampedArray): void {
    this.px = px;
    if (!this.root.isConnected) return;
    const picture = new ImageData(W, H);
    picture.data.set(px);
    this.canvas.getContext('2d')!.putImageData(picture, 0, 0);
  }

  /** `light`: of the backlight, 0 to 1. `words`: what a touch does. */
  tell(light: number, words: string): void {
    if (!this.root.isConnected) return;
    if (light !== this.light) this.canvas.style.opacity = String(this.light = light);
    if (this.hint.textContent !== words) this.hint.textContent = words;
  }

  mount(host: HTMLElement): () => void {
    host.append(this.root);
    this.place();
    if (this.px) this.draw(this.px);
    return () => {
      this.pen.lift();
      this.root.remove();
    };
  }
}
