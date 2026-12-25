// Beside the address map: heat of the DRAM pages, the eMMC with its partitions,
// and the way of the picture from DRAM to the display.
// SPDX-License-Identifier: GPL-2.0-or-later

import { DRAM_BUCKET_SIZE, DRAM_BASE, EMMC_PARTITIONS } from '../../panels/memory-data';
import type { TwinHardware } from '../../twin/backend';
import { emmcCalculated, emmcText } from '../../twin/hardware';
import type { BlockId } from '../link';
import { address } from './scale';
import { fmtRate, UNKNOWN } from './traffic';

export function h<K extends keyof HTMLElementTagNameMap>(tag: K, className = '', ...children: (Node | string)[]): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (className) e.className = className;
  e.append(...children);
  return e;
}

/** What is counted and what is sampled: twin_state.h, at AD5M_DRAM_PAGES. */
const DRAM_TEXT = 'A row is 2 MiB, a cell 32 KiB. Counts halve every half second. '
  + 'Every transfer of the display, eMMC, Ethernet, USB and copy engine is counted. '
  + 'The two processor cores are only sampled, 200 times per second: where their code and stack lie, not each access.';

/** 128 MiB as 64 rows of 2 MiB, 32 KiB per cell. */
export class DramGrid {
  readonly root: HTMLElement;
  private readonly canvas = document.createElement('canvas');
  private readonly note = h('p', 'mm-note', 'No DRAM traffic is reported.');
  private readonly at = h('p', 'mm-note');
  private readonly image: ImageData;
  private readonly ctx: CanvasRenderingContext2D;
  private heat: Uint8Array | null = null;
  private any = false;

  constructor(private readonly hot: readonly [number, number, number]) {
    this.canvas.width = this.canvas.height = 64;
    this.canvas.className = 'mm-grid';
    this.canvas.setAttribute('role', 'img');
    this.canvas.setAttribute('aria-label', 'Recent traffic in DRAM, 32 KiB per cell, addresses from left to right and top to bottom');
    const ctx = this.canvas.getContext('2d');
    if (!ctx) throw new Error('2D canvas is unavailable');
    this.ctx = ctx;
    this.image = ctx.createImageData(64, 64);
    const frame = h('div', 'mm-dram', h('span', '', address(DRAM_BASE)), this.canvas, h('span', '', address(DRAM_BASE + 63 * 64 * DRAM_BUCKET_SIZE)));
    this.root = h('section', '', h('h4', '', 'DRAM, 128 MiB'), frame, this.note, this.at);
    this.canvas.addEventListener('pointermove', (e) => {
      const x = Math.min(63, Math.floor((e.offsetX / this.canvas.clientWidth) * 64));
      const y = Math.min(63, Math.floor((e.offsetY / this.canvas.clientHeight) * 64));
      const i = y * 64 + x;
      this.at.textContent = `${address(DRAM_BASE + i * DRAM_BUCKET_SIZE)}, 32 KiB: ${this.heat?.[i] ?? 0} recent transfers`;
    });
    this.canvas.addEventListener('pointerleave', () => this.rest());
    this.show();
  }

  private rest(): void {
    this.at.textContent = this.any ? DRAM_TEXT : '';
  }

  private show(): void {
    this.canvas.parentElement!.hidden = !this.any;
    this.note.hidden = this.any;
    this.rest();
  }

  update(heat: Uint8Array | null): void {
    this.heat = heat;
    if (!heat) return;
    let max = 0;
    for (const v of heat) max = Math.max(max, v);
    if (max > 0 && !this.any) {
      this.any = true;
      this.show();
    }
    if (!this.any) return;
    const d = this.image.data;
    const [r, g, b] = this.hot;
    for (let i = 0; i < 4096; i++) {
      const v = heat[i] ?? 0;
      d[i * 4] = r;
      d[i * 4 + 1] = g;
      d[i * 4 + 2] = b;
      d[i * 4 + 3] = v === 0 ? 0 : 40 + 215 * (Math.log2(1 + v) / 8);
    }
    this.ctx.putImageData(this.image, 0, 0);
  }
}

const SECTORS = EMMC_PARTITIONS.at(-1)!.startLba + EMMC_PARTITIONS.at(-1)!.sizeLba;
/** The second strip shows what lies before the root file system. */
const ZOOM_END = EMMC_PARTITIONS.find((p) => p.name === 'rootfs')!.startLba;

/** The eMMC on a true scale, and its first 107 MiB enlarged. */
export class Emmc {
  readonly root: HTMLElement;
  private readonly rate = h('p', 'mm-note');
  private readonly bus = h('p', 'mm-note');

  constructor(onSelect: () => void) {
    const strip = (end: number) => {
      const s = h('div', 'mm-strip');
      for (const p of EMMC_PARTITIONS) {
        if (p.startLba >= end) continue;
        const share = (p.sizeLba / end) * 100;
        const seg = h('span', '', share > 9 ? p.name.replace(/ \(.*/, '') : '');
        seg.style.width = `${share}%`;
        seg.title = `${p.name}, ${p.sizeMib} MiB: ${p.role}`;
        s.append(seg);
      }
      return s;
    };
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 100 10');
    svg.setAttribute('preserveAspectRatio', 'none');
    svg.setAttribute('aria-hidden', 'true');
    const wedge = document.createElementNS('http://www.w3.org/2000/svg', 'polygon');
    wedge.setAttribute('points', `0,0 ${((ZOOM_END / SECTORS) * 100).toFixed(2)},0 100,10 0,10`);
    svg.append(wedge);
    const list = h('ul');
    for (const p of EMMC_PARTITIONS) {
      if (p.id === 'reserved') continue;
      list.append(h('li', '', h('b', '', `${p.id} ${p.name}`), ` ${p.sizeMib >= 1000 ? `${(p.sizeMib / 1024).toFixed(1)} GiB` : `${p.sizeMib} MiB`}, ${p.fs}`));
    }
    const go = h('button', 'mm-go', 'Controller SMHC0');
    go.type = 'button';
    go.addEventListener('click', onSelect);
    this.root = h('section', 'mm-emmc', h('h4', '', `eMMC, ${((SECTORS * 512) / 2 ** 30).toFixed(1)} GiB`), strip(SECTORS), svg, strip(ZOOM_END), list, this.bus, this.rate, h('p', 'mm-note', 'The emulator does not report which sectors it moves.'), go);
  }

  /** `rate` is null while it is not known. */
  update(rate: { read: number; write: number } | null, hw: TwinHardware | null): void {
    this.bus.textContent = `Bus: ${emmcText(hw)}.${emmcCalculated(hw) ? ' Transfer times above 25 MHz are calculated.' : ''}`;
    // Short enough for one line at every width, so nothing below moves with the numbers.
    this.rate.textContent = `Register accesses per second: ${rate ? `${fmtRate(rate.read)} read, ${fmtRate(rate.write)} written` : 'counting'}.`;
  }
}

const STEPS: readonly { name: string; base: number; what: string }[] = [
  { name: 'DRAM', base: 0x40000000, what: 'layers of the picture' },
  { name: 'IOMMU', base: 0x02010000, what: 'finds the DRAM page' },
  { name: 'Display engine', base: 0x05000000, what: 'joins the layers' },
  { name: 'TCON', base: 0x05461000, what: 'timing, 800x480' },
];

/** From DRAM through the IOMMU to the panel, with what is reported at each step. */
export class PicturePath {
  readonly root: HTMLElement;
  private readonly rates = new Map<number, HTMLElement>();
  private readonly frames = h('b', '', UNKNOWN);
  private readonly table = h('p', 'mm-note');

  constructor(onSelect: (b: BlockId) => void) {
    const list = h('ol', 'mm-path');
    for (const s of STEPS) {
      const rate = h('small', 'mm-rate');
      this.rates.set(s.base, rate);
      const b = h('button', 'mm-step', h('b', '', s.name), h('span', 'mm-say', s.what), rate);
      b.type = 'button';
      b.addEventListener('click', () => onSelect({ core: 0, base: s.base }));
      list.append(h('li', '', b));
    }
    list.append(h('li', '', h('div', 'mm-step mm-end', h('b', '', 'Display'), h('span', 'mm-say', this.frames, ' new pictures/s'))));
    this.root = h(
      'section',
      'mm-wide',
      h('h4', '', 'Way of the picture'),
      list,
      h('p', 'mm-note', 'The processor sets up each step through its registers; the numbers are those accesses per second. The picture itself moves without the processor, and the emulator does not report single fetches or translations.'),
      this.table,
    );
  }

  /** `rate` gives null for a step without counters; `frames` is null while it is not known. */
  update(rate: (base: number) => number | null, known: boolean, frames: number | null, pageTable: number | null): void {
    for (const [base, e] of this.rates) {
      const r = base === 0x40000000 ? null : rate(base);
      e.textContent = r === null ? ' ' : `${known ? fmtRate(r) : UNKNOWN}/s`;
    }
    this.frames.textContent = frames === null ? UNKNOWN : frames < 10 ? frames.toFixed(1) : frames.toFixed(0);
    this.table.hidden = pageTable === null;
    if (pageTable !== null) this.table.textContent = `Page table of the IOMMU at ${address(pageTable)}, from the last access to IOMMU_TTB_REG.`;
  }
}
