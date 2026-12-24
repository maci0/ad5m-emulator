// The picture of the memory map: three address spaces side by side, each on a
// true linear scale that zooms from 4 GiB to single registers, the serial links
// between the chips, and traffic from the counters of the backend.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { MmioRegion } from '../../twin/backend';
import type { BlockId } from '../link';
import { blockName, CHIPS, type Register, registersIn } from './blocks';
import { address, clampRange, flight, placeLabels, type Range, ticks, zoomAt } from './scale';
import { type CountRates, dotsPerSecond, fmtRate, UNKNOWN, type LastSeen, level, type UartRates } from './traffic';

const MONO = '"IBM Plex Mono", ui-monospace, monospace';
const UI = '"IBM Plex Sans Condensed", system-ui, sans-serif';
const HEAD = 62;
const EDGE = 16;
const BAR = 15;
const FLIGHT_S = 1.1;
/** A block at least this tall shows its registers instead of its name, px. */
const OPEN_PX = 150;
const DOT_SPEED = 380;
const MAX_DOTS = 700;
/** How long a register stays lit after an access, ms. */
const GLOW_MS = 900;

export interface Block {
  index: number;
  region: MmioRegion;
  base: number;
  end: number;
  name: string;
  /** Lies around other blocks, like the catch-all of a peripheral area. */
  outer: boolean;
}

interface Row {
  block: Block;
  register: Register | null;
  y: number;
  row: number;
}

interface Dot {
  space: Space;
  block: Block;
  write: boolean;
  /** Way done, px. */
  s: number;
}

export interface Colours {
  text: string;
  muted: string;
  line: string;
  surface: string;
  surface2: string;
  read: string;
  write: string;
  accent: string;
  bg: string;
}

export interface Sources {
  rates: CountRates;
  uart: UartRates;
  seen: LastSeen;
  /** True while the toolhead link is cut by a fault. */
  cut: () => boolean;
}

export class Space {
  range: Range;
  private from: Range | null = null;
  private to: Range | null = null;
  private k = 1;
  rows: Row[] = [];
  hidden = 0;
  x = 0;
  w = 0;
  shown = true;
  private key = '';
  /** Blocks that have had any traffic; they keep their label. */
  private readonly active = new Set<number>();

  constructor(readonly core: number, readonly blocks: readonly Block[]) {
    this.range = { ...CHIPS[core]!.views[0]! };
  }

  fly(to: Range, still: boolean): void {
    const r = clampRange(to);
    if (still) {
      this.range = r;
      this.to = null;
      return;
    }
    this.from = { ...this.range };
    this.to = r;
    this.k = 0;
  }

  set(r: Range): void {
    this.to = null;
    this.range = clampRange(r);
  }

  step(dt: number): void {
    if (!this.to || !this.from) return;
    this.k = Math.min(1, this.k + dt / FLIGHT_S);
    this.range = flight(this.from, this.to, this.k * this.k * (3 - 2 * this.k));
    if (this.k === 1) this.to = null;
  }

  note(b: Block): void {
    if (this.active.has(b.index)) return;
    this.active.add(b.index);
    this.key = '';
  }

  y(addr: number, top: number, height: number): number {
    return top + ((addr - this.range.lo) / (this.range.hi - this.range.lo)) * height;
  }

  /** Choose and place the labels of the present range. */
  layout(top: number, height: number, selected: readonly BlockId[], seen: LastSeen, row: number): void {
    const { lo, hi } = this.range;
    const key = `${lo}|${hi}|${top}|${height}|${selected.map((s) => `${s.core}:${s.base}`).join()}|${seen.any}`;
    if (key === this.key) return;
    this.key = key;
    const all: { block: Block; register: Register | null; y: number; rank: number }[] = [];
    const chosen = (b: Block) => selected.some((s) => s.core === this.core && s.base === b.base);
    for (const b of this.blocks) {
      if (b.end <= lo || b.base >= hi) continue;
      const y0 = this.y(Math.max(lo, b.base), top, height);
      const y1 = this.y(Math.min(hi, b.end), top, height);
      const regs = y1 - y0 >= OPEN_PX && !b.outer ? registersIn(this.core, Math.max(lo, b.base), Math.min(hi, b.end)) : [];
      if (regs.length) {
        for (const r of regs) all.push({ block: b, register: r, y: this.y(r.addr + 2, top, height), rank: 10 + (seen.get(this.core, r.addr) ? 5 : 0) });
        if (regs[0]!.addr - Math.max(lo, b.base) < (hi - lo) * 0.05) continue;
      }
      all.push({ block: b, register: null, y: (y0 + y1) / 2, rank: chosen(b) ? 100 : b.outer ? 0 : (b.region.stub ? 2 : 12) + (this.active.has(b.index) ? 20 : 0) });
    }
    const placed = placeLabels(all.map((a) => ({ y: a.y - top, rank: a.rank })), height, row);
    this.hidden = all.length - placed.length;
    this.rows = placed.map((p) => ({ block: all[p.index]!.block, register: all[p.index]!.register, y: all[p.index]!.y, row: top + p.row }));
  }
}

export class AddressMap {
  readonly spaces: readonly Space[];
  /** The space that the buttons and the keyboard act on. */
  active = 0;
  selected: readonly BlockId[] = [];
  hover: { block: Block; register: Register | null } | null = null;
  private dots: Dot[] = [];
  private readonly due = new Map<number, [number, number]>();
  private wire: { port: number; dir: 0 | 1; s: number }[] = [];
  private readonly wireDue = new Map<string, number>();
  private readonly ctx: CanvasRenderingContext2D;
  private w = 0;
  private h = 0;
  private narrow = false;
  /** The two sizes of the map's text, px: --small and --body in tokens.css. */
  private readonly small: number;
  private readonly body: number;
  /** Height of a label. */
  private readonly row: number;

  constructor(readonly canvas: HTMLCanvasElement, regions: readonly MmioRegion[], private readonly src: Sources, private c: Colours) {
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('2D canvas is unavailable');
    this.ctx = ctx;
    const css = getComputedStyle(document.documentElement);
    const size = (name: string) => parseFloat(css.getPropertyValue(name)) || 11;
    this.small = size('--small');
    this.body = size('--body');
    this.row = this.small + 4;
    // Names cut to fit before the typeface was there are cut again.
    void document.fonts.load(`${this.small}px ${MONO}`).then(() => this.fitted.clear(), () => {});
    this.spaces = CHIPS.map((chip) => {
      const own = regions.flatMap((region, index) => (region.core === chip.core ? [{ index, region, base: region.base >>> 0, end: (region.base >>> 0) + region.size, name: blockName(region), outer: false }] : []));
      for (const b of own) b.outer = own.some((o) => o !== b && o.base >= b.base && o.end <= b.end && b.region.size > 4 * o.region.size && b.region.size > 0x4000);
      return new Space(chip.core, own.sort((a, b) => a.base - b.base || b.end - a.end));
    });
  }

  resize(w: number, h: number): void {
    const dpr = Math.min(3, devicePixelRatio || 1);
    this.w = w;
    this.h = h;
    this.canvas.width = Math.round(w * dpr);
    this.canvas.height = Math.round(h * dpr);
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    this.narrow = w < 620;
    this.arrange();
  }

  /** Mainboard, T113, toolhead from left to right, so that both links are short. */
  private arrange(): void {
    const [soc, main, tool] = this.spaces as [Space, Space, Space];
    for (const s of this.spaces) s.shown = !this.narrow || s.core === this.active;
    if (this.narrow) {
      for (const s of this.spaces) Object.assign(s, { x: 0, w: this.w });
      return;
    }
    const side = Math.max(186, this.w * 0.265);
    Object.assign(main, { x: 0, w: side - 10 });
    Object.assign(soc, { x: side + 2, w: this.w - 2 * side - 4 });
    Object.assign(tool, { x: this.w - side + 10, w: side - 10 });
  }

  activate(core: number): void {
    this.active = core;
    this.arrange();
  }

  private get top(): number {
    return HEAD + EDGE;
  }

  private get height(): number {
    return this.h - this.top - EDGE;
  }

  private bar(s: Space): number {
    return s.x + 59;
  }

  private labelX(s: Space): number {
    return this.bar(s) + BAR + (s.w > 240 ? 52 : 28);
  }

  /** Where the scale of a space lies, for the element that takes its gestures. */
  scaleBox(core: number): { x: number; y: number; w: number; h: number } | null {
    const s = this.spaces[core]!;
    return s.shown ? { x: s.x, y: this.top, w: this.labelX(s) - s.x - 6, h: this.height } : null;
  }

  pan(core: number, dy: number): void {
    const s = this.spaces[core]!;
    const d = (dy / this.height) * (s.range.hi - s.range.lo);
    s.set({ lo: s.range.lo - d, hi: s.range.hi - d });
  }

  zoom(core: number, y: number, factor: number): void {
    const s = this.spaces[core]!;
    s.set(zoomAt(s.range, Math.min(1, Math.max(0, (y - this.top) / this.height)), factor));
  }

  /** What lies under a point: a label, the chip of a space, or a block on the scale. */
  hit(x: number, y: number): { block: Block; register: Register | null } | { core: number } | null {
    if (y < HEAD - 6) {
      const i = this.boxes().findIndex((b) => x >= b.x && x <= b.x + b.w);
      return i < 0 ? null : { core: this.boxes()[i]!.core };
    }
    for (const s of this.spaces) {
      if (!s.shown || x < s.x || x > s.x + s.w) continue;
      if (x >= this.labelX(s) - 6) {
        const r = s.rows.find((q) => Math.abs(q.row - y) <= this.row / 2);
        return r ? { block: r.block, register: r.register } : null;
      }
      const a = s.range.lo + ((y - this.top) / this.height) * (s.range.hi - s.range.lo);
      const slack = ((s.range.hi - s.range.lo) / this.height) * 3;
      const near = s.blocks.filter((b) => a >= b.base - slack && a < b.end + slack).sort((p, q) => p.region.size - q.region.size)[0];
      return near ? { block: near, register: null } : null;
    }
    return null;
  }

  find(id: BlockId): Block | null {
    return this.spaces[id.core]?.blocks.find((b) => b.base === id.base) ?? null;
  }

  private boxes(): { core: number; x: number; w: number }[] {
    const [a, b] = this.w < 330 ? [70, 72] : this.narrow ? [84, 92] : [Math.max(126, this.w * 0.17), Math.max(160, this.w * 0.24)];
    return [
      { core: 1, x: 0, w: a },
      { core: 0, x: (this.w - b) / 2, w: b },
      { core: 2, x: this.w - a, w: a },
    ];
  }

  /** Move flights and dots on; `dt` in seconds. */
  step(dt: number): void {
    const { rates, uart } = this.src;
    for (const s of this.spaces) {
      s.step(dt);
      if (!s.shown) continue;
      for (const b of s.blocks) {
        const r = rates.reads[b.index] ?? 0;
        const w = rates.writes[b.index] ?? 0;
        if (r + w === 0) continue;
        s.note(b);
        if (b.end <= s.range.lo || b.base >= s.range.hi) continue;
        const due: [number, number] = this.due.get(b.index) ?? [Math.random(), Math.random()];
        this.due.set(b.index, due);
        for (const [i, rate] of [r, w].entries()) {
          due[i]! += dotsPerSecond(rate) * dt;
          while (due[i]! >= 1) {
            due[i]!--;
            if (this.dots.length < MAX_DOTS) this.dots.push({ space: s, block: b, write: i === 1, s: 0 });
          }
        }
      }
    }
    for (const d of this.dots) d.s += DOT_SPEED * dt;
    this.dots = this.dots.filter((d) => d.space.shown && d.block.end > d.space.range.lo && d.block.base < d.space.range.hi && d.s < this.way(d).length);
    for (const port of [1, 5]) {
      for (const dir of [0, 1] as const) {
        const k = `${port}:${dir}`;
        let due = (this.wireDue.get(k) ?? 0) + dotsPerSecond(uart.rate(port, dir)) * 1.6 * dt;
        for (; due >= 1; due--) this.wire.push({ port, dir, s: 0 });
        this.wireDue.set(k, due);
      }
    }
    for (const d of this.wire) d.s += dt * 0.9;
    this.wire = this.wire.filter((d) => d.s < 1);
  }

  private way(d: Dot): { length: number; y: number; row: number | null } {
    const y = Math.min(this.top + this.height, Math.max(this.top, d.space.y((d.block.base + d.block.end) / 2, this.top, this.height)));
    const row = d.space.rows.find((r) => r.block === d.block && !r.register)?.row ?? null;
    const lead = this.labelX(d.space) - (this.bar(d.space) + BAR + 5);
    return { length: y - HEAD + (row === null ? 0 : Math.hypot(lead, (row - y) * 0.9)), y, row };
  }

  /** A leader from the scale to a label: 0 at the scale, 1 at the label. */
  private lead(s: Space, y: number, row: number, t: number): [number, number] {
    const x0 = this.bar(s) + BAR + 5;
    const x1 = this.labelX(s) - 5;
    const e = t * t * (3 - 2 * t);
    return [x0 + (x1 - x0) * t, y + (row - y) * e];
  }

  draw(now: number): void {
    const g = this.ctx;
    g.clearRect(0, 0, this.w, this.h);
    for (const s of this.spaces) {
      if (!s.shown) continue;
      s.layout(this.top, this.height, this.selected, this.src.seen, this.row);
      this.drawSpace(s, now);
    }
    this.drawDots();
    this.drawHead();
  }

  private text(t: string, x: number, y: number, colour: string, font: string, align: CanvasTextAlign = 'left'): void {
    const g = this.ctx;
    g.font = font;
    g.fillStyle = colour;
    g.textAlign = align;
    g.textBaseline = 'middle';
    g.fillText(t, x, y);
  }

  private drawSpace(s: Space, now: number): void {
    const g = this.ctx;
    const c = this.c;
    const { rates, seen } = this.src;
    const top = this.top;
    const bottom = top + this.height;
    const bx = this.bar(s);
    const lx = this.labelX(s);
    const { lo, hi } = s.range;
    const px = this.height / (hi - lo);

    // The scale: everything that is not a block is address space without one.
    g.fillStyle = c.surface2;
    g.fillRect(bx, top, BAR, this.height);
    for (const a of ticks(s.range, this.height, 46)) {
      const y = Math.round(s.y(a, top, this.height)) + 0.5;
      if (y < top - 1 || y > bottom + 1) continue;
      g.strokeStyle = c.line;
      g.lineWidth = 1;
      g.beginPath();
      g.moveTo(bx - 4, y);
      g.lineTo(bx, y);
      g.stroke();
      this.text(address(a), bx - 6, y, c.muted, `${this.small}px ${UI}`, 'right');
    }

    for (const b of s.blocks) {
      if (b.end <= lo || b.base >= hi) continue;
      const y0 = Math.max(top, s.y(b.base, top, this.height));
      const y1 = Math.min(bottom, s.y(b.end, top, this.height));
      const h = Math.max(1, y1 - y0);
      const chosen = this.isSelected(s, b);
      const heat = Math.max(level(rates.reads[b.index] ?? 0), level(rates.writes[b.index] ?? 0));
      g.globalAlpha = b.outer ? 0.12 : b.region.stub ? 0.22 : 0.42 + 0.3 * heat;
      g.fillStyle = chosen ? c.accent : c.text;
      if (chosen) g.globalAlpha = 1;
      // Neighbours stay apart as long as a pixel is to spare.
      g.fillRect(bx, y0, BAR, h > 3 ? h - 1 : h);
      g.globalAlpha = 1;
      if (b.region.stub && h > 6) {
        g.save();
        g.beginPath();
        g.rect(bx, y0, BAR, h - 1);
        g.clip();
        g.strokeStyle = c.surface;
        g.lineWidth = 1.5;
        g.beginPath();
        for (let y = y0 - BAR; y < y1; y += 6) {
          g.moveTo(bx, y + BAR);
          g.lineTo(bx + BAR, y);
        }
        g.stroke();
        g.restore();
      }
    }

    // Single registers on the scale, as soon as four bytes are a few pixels.
    if (px * 4 >= 3) {
      for (let a = Math.floor(lo / 4) * 4; a < hi; a += 4) {
        const y = s.y(a, top, this.height);
        const hit = seen.get(s.core, a);
        const glow = hit ? 1 - (now - hit.at) / GLOW_MS : 0;
        if (hit && glow > 0) {
          g.globalAlpha = glow;
          g.fillStyle = hit.isWrite ? c.write : c.read;
          g.fillRect(bx, y, BAR, px * 4);
          g.globalAlpha = 1;
        }
        if (px * 4 >= 5) {
          g.fillStyle = c.surface;
          g.fillRect(bx, y, BAR, 1);
        }
      }
    }

    // Leaders and labels.
    // Names take 80 px and more, the bars with their numbers 100.
    const wide = s.x + s.w - lx > 180;
    for (const r of s.rows) {
      // An open block is marked on the scale; its registers stay quiet.
      const chosen = !r.register && this.isSelected(s, r.block);
      const hovered = this.hover !== null && this.hover.block === r.block && this.hover.register?.addr === r.register?.addr;
      const read = r.register ? 0 : (rates.reads[r.block.index] ?? 0);
      const write = r.register ? 0 : (rates.writes[r.block.index] ?? 0);
      const y = Math.min(bottom, Math.max(top, r.y));
      g.strokeStyle = chosen ? c.accent : c.text;
      g.globalAlpha = chosen || hovered ? 0.9 : read + write > 0 ? 0.55 : r.register ? 0.22 : 0.14;
      g.lineWidth = chosen ? 1.5 : 1;
      g.beginPath();
      g.moveTo(bx + BAR, y);
      for (let i = 0; i <= 8; i++) g.lineTo(...this.lead(s, y, r.row, i / 8));
      g.stroke();
      g.globalAlpha = 1;
      if (hovered || chosen) {
        g.fillStyle = chosen ? c.accent : c.surface2;
        g.fillRect(lx - 4, r.row - this.row / 2, s.x + s.w - lx + 4, this.row);
      }
      if (r.register) {
        this.drawRegister(s, r.register, r.row, lx, now);
        continue;
      }
      const busy = read + write > 0;
      const ink = chosen ? c.surface : busy ? c.text : c.muted;
      const font = `${busy ? '600 ' : ''}${this.small}px ${UI}`;
      const right = wide ? Math.min(s.x + s.w - 3, lx + 206) : s.x + s.w - 3;
      const rate = busy ? fmtRate(read + write) : r.block.region.stub ? 'stub' : '';
      g.font = `${this.small}px ${UI}`;
      const room = right - lx - (wide && busy ? 100 : rate ? g.measureText(rate).width + 6 : 0);
      this.text(this.fit(r.block.name, room, font), lx, r.row, ink, font);
      if (rate) this.text(rate, right, r.row, ink, `${this.small}px ${UI}`, 'right');
      if (wide && busy) {
        const x = right - 94;
        g.fillStyle = chosen ? c.surface : c.read;
        g.fillRect(x, r.row - 3.5, 60 * level(read), 3);
        g.fillStyle = chosen ? c.surface : c.write;
        g.fillRect(x, r.row + 0.5, 60 * level(write), 3);
      }
    }

    // What goes on outside the visible range.
    const outside = (test: (b: Block) => boolean) => s.blocks.filter((b) => !b.outer && test(b) && (rates.reads[b.index] ?? 0) + (rates.writes[b.index] ?? 0) > 0).length;
    const above = outside((b) => b.end <= lo);
    const below = outside((b) => b.base >= hi);
    const open = s.rows.find((q) => q.register)?.block;
    if (open) {
      const rate = rates.known ? `R ${fmtRate(rates.reads[open.index] ?? 0)}  W ${fmtRate(rates.writes[open.index] ?? 0)}` : `R ${UNKNOWN}  W ${UNKNOWN}`;
      this.text(open.name, lx, top - 8, c.text, `600 ${this.small}px ${UI}`);
      this.text(rate, s.x + s.w - 3, top - 8, c.text, `${this.small}px ${UI}`, 'right');
    } else if (above) this.text(`${above} active above`, lx, top - 8, c.muted, `${this.small}px ${UI}`);
    const more = [below ? `${below} active below` : '', s.hidden ? `${s.hidden} more, zoom in` : ''].filter(Boolean).join(', ');
    if (more) this.text(this.fit(more, s.x + s.w - lx, `${this.small}px ${UI}`), lx, bottom + 9, c.muted, `${this.small}px ${UI}`);
    // The bus, from the processor along the scale.
    g.strokeStyle = c.line;
    g.lineWidth = 1;
    g.beginPath();
    g.moveTo(bx + BAR + 5, HEAD - 6);
    g.lineTo(bx + BAR + 5, bottom);
    g.stroke();
  }

  private drawRegister(s: Space, r: Register, row: number, lx: number, now: number): void {
    const c = this.c;
    const g = this.ctx;
    const hit = this.src.seen.get(s.core, r.addr);
    const right = s.x + s.w - 3;
    const glow = hit ? 1 - (now - hit.at) / GLOW_MS : 0;
    if (hit && glow > 0) {
      g.globalAlpha = 0.35 * glow;
      g.fillStyle = hit.isWrite ? c.write : c.read;
      g.fillRect(lx - 4, row - this.row / 2 + 1, right - lx + 7, this.row - 2);
      g.globalAlpha = 1;
    }
    const value = hit ? hit.value.toString(16).toUpperCase().padStart(8, '0') : '';
    this.text(this.fit(r.name, right - lx - (value ? 60 : 0), `${this.small}px ${MONO}`), lx, row, c.text, `${this.small}px ${MONO}`);
    if (value) this.text(value, right, row, c.muted, `${this.small}px ${MONO}`, 'right');
  }

  private readonly fitted = new Map<string, string>();
  private fit(t: string, room: number, font: string): string {
    const key = `${font}|${Math.floor(room)}|${t}`;
    const old = this.fitted.get(key);
    if (old !== undefined) return old;
    this.ctx.font = font;
    let s = t;
    while (s.length > 1 && this.ctx.measureText(s === t ? s : `${s}…`).width > room) s = s.slice(0, -1);
    const out = s === t ? t : `${s}…`;
    if (this.fitted.size > 4000) this.fitted.clear();
    this.fitted.set(key, out);
    return out;
  }

  private isSelected(s: Space, b: Block): boolean {
    return this.selected.some((q) => q.core === s.core && q.base === b.base);
  }

  private drawDots(): void {
    const g = this.ctx;
    for (const write of [false, true]) {
      g.fillStyle = write ? this.c.write : this.c.read;
      g.beginPath();
      for (const d of this.dots) {
        if (d.write !== write) continue;
        const { length, y, row } = this.way(d);
        // Written data runs from the processor to the block, read data back.
        const s = write ? d.s : length - d.s;
        const down = y - HEAD;
        let px = this.bar(d.space) + BAR + 5;
        let py = HEAD + s;
        if (s > down && row !== null) [px, py] = this.lead(d.space, y, row, Math.min(1, (s - down) / Math.max(1, length - down)));
        g.moveTo(px + 2, py);
        g.arc(px, py, 2, 0, Math.PI * 2);
      }
      g.fill();
    }
  }

  private drawHead(): void {
    const g = this.ctx;
    const c = this.c;
    const { rates, uart } = this.src;
    const boxes = this.boxes();
    const mid = boxes[1]!;
    for (const [port, box] of [[5, boxes[0]!], [1, boxes[2]!]] as const) {
      const left = box.core === 1;
      const x0 = left ? box.x + box.w : box.x;
      const x1 = left ? mid.x : mid.x + mid.w;
      const cut = port === 1 && this.src.cut();
      g.strokeStyle = cut ? c.write : c.muted;
      g.lineWidth = 1;
      g.setLineDash(cut ? [4, 5] : []);
      for (const dy of [-3, 3]) {
        g.beginPath();
        g.moveTo(x0, 30 + dy);
        g.lineTo(x1, 30 + dy);
        g.stroke();
      }
      g.setLineDash([]);
      const to = uart.rate(port, 0);
      const back = uart.rate(port, 1);
      for (const d of this.wire) {
        if (d.port !== port) continue;
        // Direction 0 leaves the T113.
        const x = d.dir === 0 ? x1 + (x0 - x1) * d.s : x0 + (x1 - x0) * d.s;
        g.fillStyle = d.dir === 0 ? c.write : c.read;
        g.beginPath();
        g.arc(x, 30 + (d.dir === 0 ? -3 : 3), 2.4, 0, Math.PI * 2);
        g.fill();
      }
      const cx = (x0 + x1) / 2;
      this.text(cut ? 'cut' : `UART${port}`, cx, 16, cut ? c.write : c.text, `${this.small}px ${UI}`, 'center');
      const sum = `${uart.known ? fmtRate(to + back) : UNKNOWN} B/s`;
      this.text(sum, cx, 43, c.muted, `${this.small}px ${UI}`, 'center');
    }
    for (const b of boxes) {
      const chip = CHIPS[b.core]!;
      const on = this.active === b.core;
      g.fillStyle = on ? c.text : c.surface;
      g.strokeStyle = c.text;
      g.lineWidth = 1;
      g.fillRect(b.x + 0.5, 4.5, b.w - 1, HEAD - 11);
      g.strokeRect(b.x + 0.5, 4.5, b.w - 1, HEAD - 11);
      const ink = on ? c.surface : c.text;
      let r = 0;
      let w = 0;
      for (const q of this.spaces[b.core]!.blocks) {
        r += rates.reads[q.index] ?? 0;
        w += rates.writes[q.index] ?? 0;
      }
      this.text(this.fit(chip.name, b.w - 14, `600 ${this.body}px ${UI}`), b.x + 8, 17, ink, `600 ${this.body}px ${UI}`);
      if (!this.narrow) this.text(this.fit(chip.cpu, b.w - 14, `${this.small}px ${UI}`), b.x + 8, 32, ink, `${this.small}px ${UI}`);
      const y = this.narrow ? 32 : 46;
      this.text(`R ${rates.known ? fmtRate(r) : UNKNOWN}`, b.x + 8, y, ink, `${this.small}px ${UI}`);
      this.text(`W ${rates.known ? fmtRate(w) : UNKNOWN}`, b.x + (this.narrow ? 8 : b.w / 2), 46, ink, `${this.small}px ${UI}`);
    }
  }
}
