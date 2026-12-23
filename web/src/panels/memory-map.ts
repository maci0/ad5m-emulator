// Memory map: the address spaces of the three chips on a true scale, with the
// traffic that the backend reports. Shows nothing the backend does not report.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { TwinBackend } from '../twin/backend';
import { Ad5mFault } from '../twin/layout.gen';
import { type BlockId, link } from '../ui/link';
import { AddressMap, type Block, type Colours } from '../ui/map/address-map';
import { DramGrid, Emmc, h, PicturePath } from '../ui/map/aside';
import { CHIPS, describe, partsOf, peerOf, type Register, registersIn } from '../ui/map/blocks';
import '../ui/map/map.css';
import { type Range, WHOLE } from '../ui/map/scale';
import { CountRates, fmtRate, UNKNOWN, LastSeen, UartRates } from '../ui/map/traffic';
import type { Panel } from './panel';
import { fmtHex, fmtSize, isHostVisible } from './visibility';

const SMHC0: BlockId = { core: 0, base: 0x04020000 };
const IOMMU_TTB = 0x02010050;
const FRAME_MS = 33;

function colours(host: HTMLElement): Colours & { hot: [number, number, number] } {
  const css = getComputedStyle(host);
  const v = (name: string) => css.getPropertyValue(name).trim();
  const hex = /^#(..)(..)(..)$/.exec(v('--hot'));
  return {
    text: v('--text'), muted: v('--muted'), line: v('--line'), surface: v('--surface'), surface2: v('--surface-2'),
    read: v('--read'), write: v('--write'), accent: v('--accent'), bg: v('--bg'),
    hot: hex ? [parseInt(hex[1]!, 16), parseInt(hex[2]!, 16), parseInt(hex[3]!, 16)] : [179, 58, 18],
  };
}

function button(text: string, onclick: () => void): HTMLButtonElement {
  const b = h('button', '', text);
  b.type = 'button';
  b.addEventListener('click', onclick);
  return b;
}

/** A block with some room around it, or its registers when it is open. */
function around(b: Block): Range {
  const regs = registersIn(b.region.core, b.base, b.end);
  const lo = regs[0]?.addr ?? b.base;
  const hi = regs.length ? regs.at(-1)!.addr + 4 : b.end;
  const pad = (hi - lo) * 0.03;
  return { lo: lo - pad, hi: hi + pad };
}

export const memoryMapPanel: Panel = {
  id: 'memory-map',
  title: 'Memory Map',
  mount(host: HTMLElement, twin: TwinBackend): () => void {
    const regions = twin.mmioRegions();
    const c = colours(host);
    const rates = new CountRates(regions.length);
    const uart = new UartRates();
    const seen = new LastSeen();
    const still = () => matchMedia('(prefers-reduced-motion: reduce)').matches;
    const cut = () => ((twin.snapshot()?.faults ?? 0) & Ad5mFault.AD5M_FAULT_EBOARD_UART_CUT) !== 0;

    const canvas = document.createElement('canvas');
    canvas.tabIndex = 0;
    canvas.className = 'mm-map';
    canvas.setAttribute('role', 'img');
    canvas.setAttribute('aria-label', 'Address spaces of the three chips. Arrow up and down choose a block, plus and minus zoom, Enter opens the block, Escape shows the whole space.');
    const map = new AddressMap(canvas, regions, { rates, uart, seen, cut }, c);
    const stage = h('div', 'mm-stage', canvas);

    // Head: chip, views, zoom.
    const dot = (colour: string) => {
      const i = h('i');
      i.style.background = colour;
      return i;
    };
    const waiting = h('span', '', ' Counting', h('span', 'mm-why', ': a rate needs two reports from the machine'), '.');
    const legend = h('p', 'mm-legend', dot(c.read), 'read', dot(c.write), 'write, accesses per second. Dots and bars are logarithmic.', waiting);
    const chips = CHIPS.map((chip) => button(chip.name, () => activate(chip.core)));
    const chipRow = h('div', 'mm-set', ...chips);
    const views = h('div', 'mm-set');
    for (const [e, name] of [[chipRow, 'Chip'], [views, 'Part of the address space']] as const) {
      e.setAttribute('role', 'group');
      e.setAttribute('aria-label', name);
    }
    const pick = document.createElement('select');
    pick.setAttribute('aria-label', 'Go to a block');
    pick.add(new Option('Go to a block', ''));
    for (const s of map.spaces) {
      const group = document.createElement('optgroup');
      group.label = CHIPS[s.core]!.name;
      for (const b of s.blocks) group.append(new Option(`${b.name}${b.region.stub ? ' (stub)' : ''}`, `${s.core}:${b.base}`));
      if (s.blocks.length) pick.append(group);
    }
    pick.addEventListener('change', () => {
      const [core, base] = pick.value.split(':').map(Number);
      pick.value = '';
      const b = map.find({ core: core!, base: base! });
      if (!b) return;
      choose(b);
      open(b);
    });

    const zoom = h('div', 'mm-set', Object.assign(button('−', () => scale(2)), { ariaLabel: 'Zoom out' }), Object.assign(button('+', () => scale(0.5)), { ariaLabel: 'Zoom in' }));
    const bar = h('div', 'mm-bar', chipRow, views, pick, zoom);

    const activate = (core: number) => {
      map.activate(core);
      for (const [i, b] of chips.entries()) b.setAttribute('aria-pressed', String(CHIPS[i]!.core === core));
      const fly = (r: Range) => map.spaces[core]!.fly(r, still());
      views.replaceChildren(
        button('4 GiB', () => fly(WHOLE)),
        ...CHIPS[core]!.views.map((v) => button(v.label, () => fly(v))),
      );
      placeScales();
    };
    const scale = (factor: number) => {
      const { lo, hi } = map.spaces[map.active]!.range;
      const mid = (lo + hi) / 2;
      const half = ((hi - lo) / 2) * factor;
      map.spaces[map.active]!.fly({ lo: mid - half, hi: mid + half }, still());
    };
    const open = (b: Block) => {
      if (map.active !== b.region.core) activate(b.region.core);
      map.spaces[b.region.core]!.fly(around(b), still());
    };

    // Gestures on the scales: drag, wheel, two fingers.
    const scales = CHIPS.map((chip) => {
      const e = h('div', 'mm-scale');
      const at = new Map<number, number>();
      let moved = 0;
      const y = (ev: PointerEvent | WheelEvent) => ev.clientY - canvas.getBoundingClientRect().top;
      e.addEventListener('wheel', (ev) => {
        ev.preventDefault();
        map.zoom(chip.core, y(ev), 1.0016 ** ev.deltaY);
      }, { passive: false });
      e.addEventListener('pointerdown', (ev) => {
        e.setPointerCapture(ev.pointerId);
        at.set(ev.pointerId, y(ev));
        moved = 0;
      });
      e.addEventListener('pointermove', (ev) => {
        const old = at.get(ev.pointerId);
        if (old === undefined) {
          hover(ev);
          return;
        }
        const now = y(ev);
        moved += Math.abs(now - old);
        const other = [...at].find(([id]) => id !== ev.pointerId)?.[1];
        if (other === undefined) map.pan(chip.core, now - old);
        else {
          // The two fingers keep their addresses.
          map.zoom(chip.core, other, Math.max(12, Math.abs(old - other)) / Math.max(12, Math.abs(now - other)));
        }
        at.set(ev.pointerId, now);
      });
      const up = (ev: PointerEvent) => {
        if (at.delete(ev.pointerId) && moved < 4 && ev.type === 'pointerup') click(ev);
      };
      e.addEventListener('pointerup', up);
      e.addEventListener('pointercancel', up);
      stage.append(e);
      return e;
    });
    const placeScales = () => {
      scales.forEach((e, i) => {
        const b = map.scaleBox(CHIPS[i]!.core);
        e.hidden = b === null;
        if (b) Object.assign(e.style, { transform: `translate(${b.x}px, ${b.y}px)`, width: `${b.w}px`, height: `${b.h}px` });
      });
    };

    const under = (ev: MouseEvent) => {
      const r = canvas.getBoundingClientRect();
      return map.hit(ev.clientX - r.left, ev.clientY - r.top);
    };
    const hover = (ev: MouseEvent) => {
      const t = under(ev);
      map.hover = t && 'block' in t ? t : null;
      canvas.style.cursor = t ? 'pointer' : '';
    };
    const click = (ev: MouseEvent) => {
      const t = under(ev);
      if (!t) return;
      if ('core' in t) activate(t.core);
      else choose(t.block, t.register);
    };
    canvas.addEventListener('pointermove', hover);
    canvas.addEventListener('pointerleave', () => (map.hover = null));
    canvas.addEventListener('click', click);
    canvas.addEventListener('dblclick', (ev) => {
      const t = under(ev);
      if (t && 'block' in t) open(t.block);
    });
    canvas.addEventListener('keydown', (ev) => {
      const s = map.spaces[map.active]!;
      const at = s.blocks.findIndex((b) => map.selected[0]?.core === s.core && map.selected[0].base === b.base);
      const step = ev.key === 'ArrowDown' ? 1 : ev.key === 'ArrowUp' ? -1 : 0;
      if (step && s.blocks.length) {
        const b = s.blocks[(at + step + s.blocks.length + (at < 0 && step < 0 ? 1 : 0)) % s.blocks.length]!;
        choose(b);
        if (b.base < s.range.lo || b.end > s.range.hi) s.fly(CHIPS[s.core]!.views.find((v) => b.base >= v.lo && b.end <= v.hi) ?? WHOLE, still());
      } else if (ev.key === 'Enter' && at >= 0) open(s.blocks[at]!);
      else if (ev.key === '+' || ev.key === '=') scale(0.5);
      else if (ev.key === '-') scale(2);
      else if (ev.key === 'Escape' && s.range.hi - s.range.lo < WHOLE.hi) {
        s.fly(WHOLE, still());
        // Escape closes the dock only from the whole space.
        ev.stopPropagation();
      } else return;
      ev.preventDefault();
    });

    // What is selected.
    const title = h('h4');
    const what = h('p');
    const numbers = h('p', 'mm-numbers');
    const actions = h('div', 'mm-row');
    const head = h('div', '', title, what);
    head.setAttribute('aria-live', 'polite');
    const detail = h('div', 'mm-detail', head, numbers, actions);
    let shown: { block: Block; register: Register | null } | null = null;

    const show = (b: Block | null, r: Register | null = null) => {
      shown = b && { block: b, register: r };
      actions.replaceChildren();
      detail.toggleAttribute('data-empty', b === null);
      if (!b) {
        title.textContent = 'Select a block';
        what.textContent = 'Click a name. Drag or scroll on a scale to move and zoom. Blocks have their true address and size.';
        numbers.textContent = '';
        return;
      }
      const chip = CHIPS[b.region.core]!;
      title.textContent = `${b.name}${r ? `, ${r.name}` : ''} (${chip.name})`;
      const text = describe(chip.core, b.base);
      what.textContent = [text && `${text}.`, b.region.stub ? 'Stub: it keeps the values written to it and does nothing else.' : ''].filter(Boolean).join(' ');
      actions.append(button(registersIn(chip.core, b.base, b.end).length ? 'Open registers' : 'Zoom to block', () => open(b)));
      const peer = peerOf({ core: chip.core, base: b.base });
      const other = peer && map.find(peer);
      if (other) {
        actions.append(button(`Other end: ${other.name} of ${peer.core === 0 ? 'the T113' : peer.core === 1 ? 'the mainboard' : 'the toolhead'}`, () => {
          if (map.active !== peer.core) activate(peer.core);
          choose(other);
        }));
      }
      const reveal = link.reveal;
      if (reveal) actions.append(button('Show in 3D', reveal));
      numbersNow();
    };
    const numbersNow = () => {
      if (!shown) return;
      const { block: b, register: r } = shown;
      const counts = twin.mmioCounts();
      const perSecond = (r: number | undefined) => `${rates.known ? fmtRate(r ?? 0) : UNKNOWN}/s`;
      const total = (i: number) => (counts?.[b.index * 2 + i] ?? 0).toLocaleString('en');
      const lines = [
        `${fmtHex(b.base)} to ${fmtHex(b.end - 1)}, ${fmtSize(b.region.size)}`,
        counts ? `read ${total(0)} (${perSecond(rates.reads[b.index])}), written ${total(1)} (${perSecond(rates.writes[b.index])})` : 'no counters reported',
      ];
      if (r) {
        const hit = seen.get(b.region.core, r.addr);
        lines.unshift(`${r.name} at ${fmtHex(r.addr)}${hit ? `: ${hit.isWrite ? 'written' : 'read'} ${fmtHex(hit.value)}` : ''}`);
      }
      const t = lines.join('\n');
      if (numbers.textContent !== t) numbers.textContent = t;
    };
    numbers.style.whiteSpace = 'pre-line';

    const choose = (b: Block, r: Register | null = null) => {
      const id = { core: b.region.core, base: b.base };
      const peer = peerOf(id);
      map.selected = peer ? [id, peer] : [id];
      show(b, r);
      link.select({ blocks: map.selected, parts: partsOf(id), label: b.name, from: 'map' });
    };
    const offLink = link.on((s) => {
      if (s?.from === 'map') return;
      map.selected = s?.blocks ?? [];
      const b = s?.blocks[0] && map.find(s.blocks[0]);
      if (b) {
        activate(b.region.core);
        const view = CHIPS[b.region.core]!.views.find((v) => b.base >= v.lo && b.end <= v.hi);
        map.spaces[b.region.core]!.fly(view ?? WHOLE, still());
      }
      const chip = CHIPS.find((q) => q.part === s?.parts[0]);
      if (!b && chip) {
        activate(chip.core);
        map.spaces[chip.core]!.fly(chip.views[0]!, still());
      }
      show(b || null);
    });

    // Single accesses cost the machine time, so they are read on request.
    const follow = document.createElement('input');
    follow.type = 'checkbox';
    const followRow = h('label', 'mm-note', follow, ' Follow single accesses. This slows the machine down.');
    const live = twin.kind === 'native' || twin.kind === 'wasm';
    const single = h('p', 'mm-note', twin.kind === 'replay' ? 'This recording counts the accesses to each block. It holds no register values.' : '');
    followRow.hidden = !live;
    single.hidden = single.textContent === '';
    follow.addEventListener('change', () => twin.send({ op: 'mmioTrace', coreMask: follow.checked ? 7 : 0 }));

    const dram = new DramGrid(c.hot);
    const emmc = new Emmc(() => {
      const b = map.find(SMHC0);
      if (b) choose(b);
    });
    const path = new PicturePath((id) => {
      const b = map.find(id);
      if (b) choose(b);
    });

    const root = h('section', 'memmap', bar, stage, legend, detail, followRow, single, h('div', 'mm-below', dram.root, emmc.root, path.root));
    root.setAttribute('role', 'region');
    root.setAttribute('aria-label', 'Memory Map');
    host.append(root);

    const ro = new ResizeObserver(() => {
      if (stage.clientWidth === 0) return;
      map.resize(stage.clientWidth, stage.clientHeight);
      placeScales();
    });
    ro.observe(stage);
    activate(0);
    show(null);

    const off = [
      twin.onUart((e) => uart.add(e)),
      twin.onMmio((e) => {
        single.hidden = true;
        if (isHostVisible(host)) seen.add(e, performance.now());
      }),
      offLink,
    ];
    const now = link.current;
    if (now) {
      map.selected = now.blocks;
      const b = now.blocks[0] && map.find(now.blocks[0]);
      if (b) {
        activate(b.region.core);
        show(b);
      }
    }

    let raf = 0;
    let last = performance.now();
    let slow = 0;
    let frames = 0;
    let fps: number | null = null;
    let fbAt = { seq: 0, t: -1 };
    const frame = (t: number) => {
      raf = requestAnimationFrame(frame);
      if (t - last < FRAME_MS || !isHostVisible(host)) return;
      const dt = Math.min(0.1, (t - last) / 1000);
      last = t;
      const s = twin.snapshot();
      let fresh = false;
      if (s) {
        const machine = Number(s.vtimeNs) / 1e9;
        fresh = rates.update(twin.mmioCounts(), machine);
        uart.tick(machine);
        if (machine < fbAt.t || fbAt.t < 0) {
          fbAt = { seq: s.fbSeq, t: machine };
          fps = null;
        }
        else if (machine - fbAt.t >= 1) {
          fps = (s.fbSeq - fbAt.seq) / (machine - fbAt.t);
          fbAt = { seq: s.fbSeq, t: machine };
        }
      }
      map.step(twin.status().phase === 'running' || !s ? dt : 0);
      map.draw(t);
      const due = t >= slow;
      if (due) slow = t + 250;
      // A new rate shows in the text in the same frame as in the drawing.
      else if (!fresh) return;
      waiting.hidden = rates.known || twin.mmioCounts() === null;
      numbersNow();
      const rate = (id: BlockId): number | null => {
        const b = map.find(id);
        return b && (rates.reads[b.index] ?? 0) + (rates.writes[b.index] ?? 0);
      };
      const mmc = map.find(SMHC0);
      emmc.update(rates.known && mmc ? { read: rates.reads[mmc.index]!, write: rates.writes[mmc.index]! } : null);
      path.update((base) => rate({ core: 0, base }), rates.known, fps === null ? null : Math.max(0, fps), seen.get(0, IOMMU_TTB)?.value ?? null);
      // The simulated run fills its grid at random.
      if (due && frames++ % 2 === 0) dram.update(twin.kind === 'synthetic' ? null : twin.dramHeat());
      root.dataset['active'] = String(regions.reduce((n, _, i) => n + ((rates.reads[i] ?? 0) + (rates.writes[i] ?? 0) > 0 ? 1 : 0), 0));
    };
    raf = requestAnimationFrame(frame);

    return () => {
      cancelAnimationFrame(raf);
      ro.disconnect();
      for (const f of off) f();
      if (follow.checked) twin.send({ op: 'mmioTrace', coreMask: 0 });
      root.remove();
    };
  },
};
