// The printer's power button: on the 3D picture, in the bar and beside the
// display in the instruments. It is down for as long as one of them holds it.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { Stage } from '../scene/stage';

/** The controller looks at the button some time after it was pressed, so a short click holds it this long. */
export const HOLD_MS = 300;

export class PowerButton {
  private readonly held = new Set<object>();
  private since = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(private readonly set: (down: boolean) => void, private readonly now: () => number = () => performance.now()) {}

  down(by: object): void {
    if (this.held.has(by)) return;
    this.held.add(by);
    if (this.held.size > 1) return;
    if (this.timer !== null) {
      // Still down from the click before.
      clearTimeout(this.timer);
      this.timer = null;
      return;
    }
    this.since = this.now();
    this.set(true);
  }

  up(by: object): void {
    if (!this.held.delete(by) || this.held.size > 0) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.set(false);
    }, Math.max(0, HOLD_MS - (this.now() - this.since)));
  }

  /** Makes `b` a button that is down while it is held with a mouse, a finger or a key. */
  wire(b: HTMLButtonElement): HTMLButtonElement {
    const by = {};
    b.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      b.setPointerCapture(e.pointerId);
      this.down(by);
    });
    for (const t of ['pointerup', 'pointercancel', 'lostpointercapture', 'blur'] as const) b.addEventListener(t, () => this.up(by));
    // A finger that stays opens a menu elsewhere.
    b.addEventListener('contextmenu', (e) => e.preventDefault());
    b.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter' && e.key !== ' ') return;
      e.preventDefault();
      this.down(by);
    });
    b.addEventListener('keyup', (e) => {
      if (e.key !== 'Enter' && e.key !== ' ') return;
      e.preventDefault();
      this.up(by);
    });
    // A click without a pointer or a key comes from an assistive program.
    b.addEventListener('click', (e) => {
      if (e.detail !== 0) return;
      this.down(by);
      this.up(by);
    });
    return b;
  }

  /** The button of the 3D printer. After TouchInput, whose pointer shape it adds to. */
  onPicture(stage: Stage, canvas: HTMLCanvasElement): void {
    let pointer: number | null = null;
    const over = (e: PointerEvent, near: number) => {
      const r = canvas.getBoundingClientRect();
      const at = (dx: number, dy: number) => stage.onButton(((e.clientX + dx - r.left) / r.width) * 2 - 1, 1 - ((e.clientY + dy - r.top) / r.height) * 2);
      if (at(0, 0)) return true;
      for (let i = 0; near > 0 && i < 8; i++) if (at(Math.cos((i * Math.PI) / 4) * near, Math.sin((i * Math.PI) / 4) * near)) return true;
      return false;
    };
    canvas.addEventListener('pointerdown', (e) => {
      // The button is small in a picture of the whole printer.
      if (pointer !== null || !e.isPrimary || e.button !== 0 || !over(e, e.pointerType === 'mouse' ? 3 : 12)) return;
      e.stopImmediatePropagation();
      pointer = e.pointerId;
      canvas.setPointerCapture(e.pointerId);
      this.down(canvas);
    }, { capture: true });
    canvas.addEventListener('pointermove', (e) => {
      if (pointer !== null) e.stopImmediatePropagation();
      else if (e.pointerType === 'mouse' && e.buttons === 0) {
        const on = over(e, 3);
        if (on) canvas.style.cursor = 'pointer';
        canvas.title = on ? 'Power button' : '';
      }
    }, { capture: true });
    for (const t of ['pointerup', 'pointercancel', 'lostpointercapture'] as const) {
      canvas.addEventListener(t, (e) => {
        if (e.pointerId !== pointer) return;
        e.stopImmediatePropagation();
        pointer = null;
        this.up(canvas);
      }, { capture: true });
    }
  }
}
