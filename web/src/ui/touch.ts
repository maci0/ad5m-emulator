// Touch on the printer's display: mouse, finger and pen on the 3D picture, and
// the keyboard on an element laid over it. One point at a time, as on the
// resistive panel, in panel pixels from the top left.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { Stage } from '../scene/stage';
import { AD5M_FB_HEIGHT as H, AD5M_FB_WIDTH as W } from '../twin/layout.gen';

export interface TouchPoint {
  x: number;
  y: number;
  down: boolean;
}

/** Panel pixel under a place on the display, 0 to 1 in both axes; outside goes to the edge. */
export function toPixel(u: number, v: number): { x: number; y: number } {
  const at = (k: number, n: number) => Math.min(n - 1, Math.max(0, Math.floor(k * n)));
  return { x: at(u, W), y: at(v, H) };
}

const STEP = 16;
const FINE = 2;

/** The one point that touches a picture of the display, moved by a pointer or by keys. */
export class Pen {
  at = { x: W / 2, y: H / 2 };
  private key = false;
  private last = '';
  private down = false;

  constructor(
    /** Whether a touch reaches a machine now. */
    readonly works: () => boolean,
    private readonly send: (p: TouchPoint) => void,
    private readonly leave: () => void,
  ) {}

  /** Lets `pad` take the keyboard. */
  keys(pad: HTMLElement): void {
    pad.tabIndex = 0;
    pad.setAttribute('role', 'application');
    pad.setAttribute('aria-label', 'Display of the printer');
    pad.setAttribute('aria-description', 'Arrow keys move the pointer, with Shift in small steps. Enter or space presses. Escape goes back.');
    pad.addEventListener('keydown', (e) => this.keydown(e));
    pad.addEventListener('keyup', (e) => {
      if (e.key === 'Enter' || e.key === ' ') this.release();
    });
    pad.addEventListener('blur', () => this.release());
  }

  /** The finger is at this place, 0 to 1 in both axes. */
  press(u: number, v: number): void {
    this.at = toPixel(u, v);
    this.emit(true);
  }

  /** Sends nothing if there was no touch. */
  lift(): void {
    if (this.down) this.emit(false);
  }

  private keydown(e: KeyboardEvent): void {
    const d = e.shiftKey ? FINE : STEP;
    const [dx, dy] = ({ ArrowLeft: [-d, 0], ArrowRight: [d, 0], ArrowUp: [0, -d], ArrowDown: [0, d] } as Record<string, [number, number]>)[e.key] ?? [0, 0];
    if (e.key === 'Escape') this.leave();
    else if (dx || dy) {
      this.at = toPixel((this.at.x + dx + 0.5) / W, (this.at.y + dy + 0.5) / H);
      if (this.key) this.emit(true);
    } else if (e.key === 'Enter' || e.key === ' ') {
      if (!this.key && this.works()) {
        this.key = true;
        this.emit(true);
      }
    } else return;
    e.preventDefault();
    e.stopPropagation();
  }

  private release(): void {
    if (!this.key) return;
    this.key = false;
    this.emit(false);
  }

  private emit(down: boolean): void {
    const now = `${this.at.x},${this.at.y},${down}`;
    if (now === this.last) return;
    this.last = now;
    this.down = down;
    this.send({ ...this.at, down });
  }
}

export class TouchInput {
  /** The keyboard's place on the display; shown while it has the focus. */
  readonly pad = document.createElement('div');
  private readonly mark = document.createElement('i');
  private pointer: number | null = null;
  private readonly pen: Pen;

  constructor(private readonly stage: Stage, private readonly canvas: HTMLCanvasElement, works: () => boolean, send: (p: TouchPoint) => void, leave: () => void) {
    this.pen = new Pen(works, send, leave);
    const pad = this.pad;
    pad.className = 'touchpad';
    pad.hidden = true;
    this.pen.keys(pad);
    pad.append(this.mark);
    canvas.after(pad);

    // Before OrbitControls, which listens on the same element.
    canvas.addEventListener('pointerdown', (e) => this.pointerdown(e), { capture: true });
    canvas.addEventListener('pointermove', (e) => this.pointermove(e), { capture: true });
    for (const t of ['pointerup', 'pointercancel', 'lostpointercapture'] as const) canvas.addEventListener(t, (e) => this.pointerup(e), { capture: true });
  }

  private find(e: PointerEvent): { u: number; v: number; inside: boolean } | null {
    const r = this.canvas.getBoundingClientRect();
    return this.stage.onDisplay(((e.clientX - r.left) / r.width) * 2 - 1, 1 - ((e.clientY - r.top) / r.height) * 2);
  }

  private pointerdown(e: PointerEvent): void {
    if (this.pointer !== null) {
      // A second finger neither touches nor turns the view.
      e.stopImmediatePropagation();
      return;
    }
    if (e.button !== 0 || !this.pen.works()) return;
    const p = this.find(e);
    if (!p?.inside) return;
    e.stopImmediatePropagation();
    this.pointer = e.pointerId;
    this.canvas.setPointerCapture(e.pointerId);
    this.pen.press(p.u, p.v);
  }

  private pointermove(e: PointerEvent): void {
    if (this.pointer === null) {
      if (e.pointerType === 'mouse' && e.buttons === 0) this.canvas.style.cursor = this.pen.works() && this.find(e)?.inside ? 'pointer' : '';
      return;
    }
    e.stopImmediatePropagation();
    if (e.pointerId !== this.pointer) return;
    const p = this.find(e);
    if (!p) return;
    this.pen.press(p.u, p.v);
  }

  private pointerup(e: PointerEvent): void {
    if (e.pointerId !== this.pointer) return;
    e.stopImmediatePropagation();
    this.pointer = null;
    this.pen.lift();
  }

  /** Lay the keyboard's element over the display; once per frame. */
  update(show: boolean): void {
    const { at } = this.pen;
    const box = show ? this.stage.displayCorners(at.x / W, at.y / H) : null;
    this.pad.hidden = box === null;
    if (!box) return;
    const w = this.canvas.clientWidth;
    const h = this.canvas.clientHeight;
    const xs = box.corners.map((c) => c.x * w);
    const ys = box.corners.map((c) => c.y * h);
    const left = Math.min(...xs);
    const top = Math.min(...ys);
    this.pad.style.transform = `translate(${left.toFixed(1)}px, ${top.toFixed(1)}px)`;
    this.pad.style.width = `${(Math.max(...xs) - left).toFixed(1)}px`;
    this.pad.style.height = `${(Math.max(...ys) - top).toFixed(1)}px`;
    this.mark.style.transform = `translate(${(box.point.x * w - left).toFixed(1)}px, ${(box.point.y * h - top).toFixed(1)}px)`;
  }
}
