// Names and leader lines for the parts of the exploded view. Labels stand in a
// column on either side of the machine, in the vertical order of their parts. A
// narrow view has no room at the sides; there they stand above and below it.
// SPDX-License-Identifier: GPL-2.0-or-later

import * as THREE from 'three';
import { APART } from '../scene/explode';

const GAP = 25;
const STUB = 12;
/** View width below which only the key parts are named, px. */
const NARROW = 720;

interface Label {
  part: THREE.Object3D;
  /** Anchor in the axes of the part. */
  at: THREE.Vector3;
  key: boolean;
  text: HTMLElement;
  line: SVGPolylineElement;
  dot: SVGCircleElement;
  width: number;
  x: number;
  y: number;
  right: boolean;
}

const svg = <K extends keyof SVGElementTagNameMap>(tag: K): SVGElementTagNameMap[K] => document.createElementNS('http://www.w3.org/2000/svg', tag);

/** Bounding box of a part in its own axes, without moving anything. */
function ownBox(part: THREE.Object3D): THREE.Box3 {
  part.updateWorldMatrix(true, true);
  const inv = part.matrixWorld.clone().invert();
  const box = new THREE.Box3();
  const one = new THREE.Box3();
  part.traverse((o) => {
    if (!(o instanceof THREE.Mesh)) return;
    const g = o.geometry as THREE.BufferGeometry;
    if (!g.boundingBox) g.computeBoundingBox();
    box.union(one.copy(g.boundingBox!).applyMatrix4(new THREE.Matrix4().multiplyMatrices(inv, o.matrixWorld)));
  });
  return box;
}

export class Callouts {
  private readonly root = document.createElement('div');
  private readonly lines = svg('svg');
  private readonly labels: Label[] = [];
  private readonly v = new THREE.Vector3();

  constructor(private readonly host: HTMLElement, find: (part: string) => THREE.Object3D) {
    this.root.className = 'callouts';
    this.root.setAttribute('role', 'list');
    this.root.setAttribute('aria-label', 'Parts');
    this.root.hidden = true;
    this.lines.setAttribute('aria-hidden', 'true');
    this.root.append(this.lines);
    for (const [name, a] of Object.entries(APART)) {
      if (!a.label) continue;
      const part = find(name);
      const box = ownBox(part);
      const [fx, fy, fz] = a.at ?? [0.5, 0.5, 0.5];
      // The table counts Y to the rear and Z up, three.js Z to the front.
      const at = new THREE.Vector3(fx, fz, 1 - fy).multiply(box.getSize(this.v)).add(box.min);
      const text = document.createElement('span');
      text.className = 'callout';
      text.setAttribute('role', 'listitem');
      text.textContent = a.label;
      const line = svg('polyline');
      const dot = svg('circle');
      dot.setAttribute('r', '2.5');
      this.root.append(text);
      this.lines.append(line, dot);
      this.labels.push({ part, at, key: a.key === true, text, line, dot, width: 0, x: 0, y: 0, right: false });
    }
    host.append(this.root);
  }

  /** Show the labels once the parts have mostly arrived. */
  update(camera: THREE.PerspectiveCamera, explode: number): void {
    const show = explode > 0.75;
    if (this.root.hidden === show) {
      this.root.hidden = !show;
      if (show) for (const l of this.labels) l.width = l.text.offsetWidth;
    }
    if (!show) return;
    this.root.style.opacity = String(Math.min(1, (explode - 0.75) / 0.2));
    const w = this.host.clientWidth;
    const h = this.host.clientHeight;
    const narrow = w < NARROW;
    const sides: [Label[], Label[]] = [[], []];
    const shown: Label[] = [];
    for (const l of this.labels) {
      const p = l.part.localToWorld(this.v.copy(l.at)).project(camera);
      l.x = ((p.x + 1) / 2) * w;
      l.y = ((1 - p.y) / 2) * h;
      const on = p.z < 1 && l.x > 0 && l.x < w && l.y > 0 && l.y < h && (l.key || !narrow);
      l.text.hidden = !on;
      l.line.style.display = l.dot.style.display = on ? '' : 'none';
      if (!on) continue;
      shown.push(l);
      // A label changes sides only when its part is clearly past the middle.
      if (Math.abs(l.x - w / 2) > w * 0.03) l.right = l.x > w / 2;
      sides[l.right ? 1 : 0].push(l);
    }
    if (narrow) {
      this.bands(shown, w, h);
      return;
    }
    sides.forEach((list, right) => {
      if (!list.length) return;
      list.sort((a, b) => a.y - b.y);
      const reach = Math.max(...list.map((l) => l.width)) + 2 * STUB;
      const edge = right ? Math.min(w - 8 - reach, Math.max(...list.map((l) => l.x)) + 28) : Math.max(8 + reach, Math.min(...list.map((l) => l.x)) - 28);
      const ys = list.map((l) => l.y);
      for (let i = 1; i < ys.length; i++) ys[i] = Math.max(ys[i]!, ys[i - 1]! + GAP);
      ys[ys.length - 1] = Math.min(ys.at(-1)!, h - GAP);
      for (let i = ys.length - 2; i >= 0; i--) ys[i] = Math.min(ys[i]!, ys[i + 1]! - GAP);
      // Neighbours whose leaders would cross change places.
      const crosses = (i: number): boolean => {
        const [a, b] = [list[i]!, list[i + 1]!];
        // The shorter leader ends at its part; see on which side the longer one passes.
        const [near, far, fy, up] = Math.abs(a.x - edge) < Math.abs(b.x - edge) ? [a, b, ys[i + 1]!, 1] : [b, a, ys[i]!, -1];
        const t = (near.x - edge) / (far.x - edge || 1);
        return (fy + (far.y - fy) * t - near.y) * up < 0;
      };
      for (let pass = 0; pass < list.length; pass++) {
        let done = true;
        for (let i = 0; i + 1 < list.length; i++)
          if (crosses(i)) {
            [list[i], list[i + 1]] = [list[i + 1]!, list[i]!];
            if (crosses(i)) [list[i], list[i + 1]] = [list[i + 1]!, list[i]!];
            else done = false;
          }
        if (done) break;
      }
      list.forEach((l, i) => {
        const y = ys[i]!;
        const x = right ? edge + STUB : edge - STUB;
        l.text.style.transform = `translate(${(right ? x : x - l.width).toFixed(1)}px, ${(y - GAP / 2).toFixed(1)}px)`;
        l.line.setAttribute('points', `${x.toFixed(1)},${y.toFixed(1)} ${edge.toFixed(1)},${y.toFixed(1)} ${l.x.toFixed(1)},${l.y.toFixed(1)}`);
        l.dot.setAttribute('cx', l.x.toFixed(1));
        l.dot.setAttribute('cy', l.y.toFixed(1));
      });
    });
  }

  /** Two staggered rows above the parts for the upper half, two below for the rest. */
  private bands(shown: Label[], w: number, h: number): void {
    shown.sort((a, b) => a.y - b.y);
    const half = Math.ceil(shown.length / 2);
    const upper = shown.slice(0, half);
    const lower = shown.slice(half);
    const row = GAP + 6;
    const top = Math.max(8 + GAP / 2 + row, (shown[0]?.y ?? 0) - 44);
    const bottom = Math.min(h - 8 - GAP / 2 - row, (shown.at(-1)?.y ?? h) + 56);
    for (const [list, first, step] of [[upper, top, -row], [lower, bottom, row]] as const) {
      list.sort((a, b) => a.x - b.x);
      for (const odd of [0, 1]) {
        const line = list.filter((_, i) => i % 2 === odd);
        const xs = line.map((l) => Math.max(8, Math.min(w - 8 - l.width, l.x - l.width / 2)));
        for (let i = 1; i < xs.length; i++) xs[i] = Math.max(xs[i]!, xs[i - 1]! + line[i - 1]!.width + 6);
        for (let i = xs.length - 1, end = w - 8; i >= 0; i--) {
          xs[i] = Math.min(xs[i]!, end - line[i]!.width);
          end = xs[i]! - 6;
        }
        const y = first + odd * step;
        const from = y + (step < 0 ? GAP / 2 : -GAP / 2);
        line.forEach((l, i) => {
          const x = xs[i]!;
          const start = Math.max(x + 6, Math.min(x + l.width - 6, l.x));
          l.text.style.transform = `translate(${x.toFixed(1)}px, ${(y - GAP / 2).toFixed(1)}px)`;
          l.line.setAttribute('points', `${start.toFixed(1)},${from.toFixed(1)} ${l.x.toFixed(1)},${l.y.toFixed(1)}`);
          l.dot.setAttribute('cx', l.x.toFixed(1));
          l.dot.setAttribute('cy', l.y.toFixed(1));
        });
      }
    }
  }
}

/** Names the selected part in the view; a click opens its registers. */
export class PartNote {
  private readonly root = document.createElement('div');
  private readonly line = svg('line');
  private readonly name = document.createElement('b');
  private readonly blocks = document.createElement('small');
  private readonly open = document.createElement('button');
  private size = { w: 0, h: 0 };

  constructor(private readonly host: HTMLElement, onOpen: () => void, onClear: () => void) {
    this.root.className = 'callouts';
    this.root.hidden = true;
    const lines = svg('svg');
    lines.setAttribute('aria-hidden', 'true');
    lines.append(this.line);
    this.open.type = 'button';
    this.open.className = 'part-note';
    this.open.append(this.name, this.blocks);
    this.open.addEventListener('click', onOpen);
    this.open.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') onClear();
    });
    this.root.append(lines, this.open);
    host.append(this.root);
  }

  set(name: string | null, blocks: string): void {
    this.root.hidden = name === null;
    this.name.textContent = name;
    this.blocks.textContent = blocks;
    this.size = { w: this.open.offsetWidth, h: this.open.offsetHeight };
  }

  /** `at` is the part in the view, 0 to 1. */
  update(at: { x: number; y: number } | null): void {
    if (this.root.hidden) return;
    const w = this.host.clientWidth;
    const h = this.host.clientHeight;
    const inside = at !== null && at.x > 0 && at.x < 1 && at.y > 0 && at.y < 1;
    this.line.style.display = inside ? '' : 'none';
    const px = (at?.x ?? 0) * w;
    const py = (at?.y ?? 0) * h;
    const fit = (v: number, room: number) => Math.min(room - 10, Math.max(10, v));
    // Out of view the note rests in the corner.
    const x = inside ? fit(px + (px > w * 0.6 ? -50 - this.size.w : 50), w - this.size.w) : 10;
    const y = inside ? fit(py - 70, h - this.size.h) : 10;
    this.open.style.transform = `translate(${x.toFixed(1)}px, ${y.toFixed(1)}px)`;
    this.line.setAttribute('x1', px.toFixed(1));
    this.line.setAttribute('y1', py.toFixed(1));
    this.line.setAttribute('x2', (px > x ? x + this.size.w : x).toFixed(1));
    this.line.setAttribute('y2', (y + this.size.h / 2).toFixed(1));
  }
}
