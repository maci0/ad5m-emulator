// The time bar of a recording. Its chapters are the parts of the bar: each has
// at least the width of its name, and what is left goes by duration. So the
// short chapters of the start can be read and hit. Time runs evenly within a
// chapter, not over the whole bar.
// SPDX-License-Identifier: GPL-2.0-or-later

import { button, clock } from './controls';

export interface Mark {
  label: string;
  /** Start, s. */
  at: number;
}

interface Part {
  start: number;
  end: number;
  root: HTMLElement;
  fill: HTMLElement;
  go: HTMLButtonElement | null;
}

/** A press that moves further than this drags the head and is no click on a name, px. */
const SLACK = 4;

/** Marks with the end of each, and a part without a name before a late first one. */
export function parts(marks: readonly Mark[], total: number): { label: string; start: number; end: number }[] {
  const all = marks.length === 0 || marks[0]!.at > 0 ? [{ label: '', at: 0 }, ...marks] : marks;
  return all.map((m, i) => ({ label: m.label, start: m.at, end: Math.max(m.at, all[i + 1]?.at ?? total) }));
}

export class TimeBar {
  readonly root = document.createElement('div');
  readonly time = document.createElement('output');
  private readonly head = document.createElement('i');
  /** For the keyboard and for screen readers; the mouse uses the bar. */
  private readonly slider = document.createElement('input');
  private list: Part[] = [];
  private total = 0;
  private held = false;

  constructor(private readonly seek: (at: number) => void) {
    this.root.className = 'timebar';
    this.head.className = 'head-mark';
    this.slider.type = 'range';
    this.slider.min = '0';
    this.slider.step = '5';
    this.slider.setAttribute('aria-label', 'Position in the recording');
    this.slider.addEventListener('change', () => this.seek(Number(this.slider.value)));
    this.drag();
  }

  set(marks: readonly Mark[], total: number): void {
    this.total = total;
    this.slider.max = total.toFixed(1);
    this.list = parts(marks, total).map(({ label, start, end }) => {
      const root = document.createElement('div');
      root.className = 'part-time';
      root.style.flexGrow = String(Math.max(0.001, end - start));
      const fill = document.createElement('i');
      const go = label === '' ? null : button(label, () => this.seek(start));
      if (go) {
        go.className = 'chapter';
        go.title = `${label}, ${clock(start)}`;
        root.append(go);
      }
      root.append(fill);
      return { start, end, root, fill, go };
    });
    this.root.replaceChildren(this.slider, ...this.list.map((p) => p.root));
    this.show(0);
  }

  /** The position; call a few times per second. */
  move(at: number): void {
    if (this.held) return;
    this.slider.value = String(at);
    this.show(at);
    this.slider.setAttribute('aria-valuetext', this.time.value);
  }

  private show(at: number): void {
    const total = document.createElement('span');
    total.className = 'total';
    total.textContent = ` of ${clock(this.total)}`;
    this.time.replaceChildren(clock(at), total);
    const now = this.list.findLastIndex((p) => p.start <= at);
    this.list.forEach((p, i) => {
      const k = i < now ? 1 : i > now ? 0 : Math.min(1, (at - p.start) / Math.max(0.001, p.end - p.start));
      p.fill.style.transform = `scaleX(${k.toFixed(4)})`;
      if (i === now) {
        this.head.style.left = `${(k * 100).toFixed(2)}%`;
        if (this.head.parentElement !== p.root) p.root.append(this.head);
        p.go?.setAttribute('aria-current', 'true');
      } else p.go?.removeAttribute('aria-current');
    });
  }

  private at(x: number): number {
    const p = this.list.find((q) => x < q.root.getBoundingClientRect().right) ?? this.list.at(-1);
    if (!p) return 0;
    const r = p.root.getBoundingClientRect();
    return p.start + Math.min(1, Math.max(0, (x - r.left) / r.width)) * (p.end - p.start);
  }

  private drag(): void {
    let from: number | null = null;
    this.root.addEventListener('pointerdown', (e) => {
      if (!e.isPrimary || e.button !== 0) return;
      from = e.clientX;
      if (e.target instanceof HTMLButtonElement) return;
      this.held = true;
      this.root.setPointerCapture(e.pointerId);
      this.show(this.at(e.clientX));
    });
    this.root.addEventListener('pointermove', (e) => {
      if (from === null) return;
      if (!this.held) {
        if (Math.abs(e.clientX - from) <= SLACK) return;
        // From here on the click belongs to the bar, not to the name under it.
        this.held = true;
        this.root.setPointerCapture(e.pointerId);
      }
      this.show(this.at(e.clientX));
    });
    const end = (e: PointerEvent) => {
      if (this.held && e.type === 'pointerup') this.seek(this.at(e.clientX));
      from = null;
      this.held = false;
    };
    this.root.addEventListener('pointerup', end);
    this.root.addEventListener('pointercancel', end);
  }
}
