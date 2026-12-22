// SPDX-License-Identifier: GPL-2.0-or-later
import { expect, test } from 'bun:test';
import { SyntheticBackend } from '../twin/synthetic';
import { beadWidth, HeightField } from './beads';
import { DEMO, demoGcode } from './demo-gcode';
import { FILAMENT_AREA } from './dims';

test('the demo part stays on the plate and grows by one layer height', () => {
  let z = 0;
  const seen = new Set<number>();
  for (const line of demoGcode().split('\n')) {
    const x = /X(-?[\d.]+)/.exec(line);
    const y = /Y(-?[\d.]+)/.exec(line);
    if (x) expect(Math.abs(Number(x[1]))).toBeLessThanOrEqual(110);
    if (y) expect(Math.abs(Number(y[1]))).toBeLessThanOrEqual(110);
    const zz = /Z([\d.]+)/.exec(line);
    if (zz) z = Number(zz[1]);
    if (/ E/.test(line) && !/F16800|F13200|F10800|F12000/.test(line)) seen.add(z);
  }
  expect(seen.size).toBe(DEMO.layers);
});

test('bead width follows from extruded volume', () => {
  const area = (DEMO.width - DEMO.layerHeight) * DEMO.layerHeight + (Math.PI * DEMO.layerHeight ** 2) / 4;
  expect(beadWidth(area, DEMO.layerHeight)).toBeCloseTo(DEMO.width, 6);
});

test('the height field reports the surface below the current layer', () => {
  const f = new HeightField();
  expect(f.under(3, 4, 0.28)).toBe(0);
  f.add(3, 4, 0.28);
  expect(f.under(3, 4, 0.28)).toBe(0);
  expect(f.under(3, 4, 0.56)).toBeCloseTo(0.28, 5);
});

test('the simulated run extrudes the volume in the G-code', () => {
  const twin = new SyntheticBackend({ gcode: demoGcode() });
  let e = 0;
  let len = 0;
  let last: [number, number, number] | null = null;
  twin.onDeposition((b) => {
    for (let i = 0; i < b.count; i++) {
      const p: [number, number, number] = [b.f32[i * 6]!, b.f32[i * 6 + 1]!, b.f32[i * 6 + 2]!];
      const d = last ? Math.hypot(p[0] - last[0], p[1] - last[1]) : 0;
      // Skip travels, which carry a trace of filament in this G-code.
      if (p[2] > 0.5 && (b.f32[i * 6 + 3]! * FILAMENT_AREA) / d > 0.008) {
        e += b.f32[i * 6 + 3]!;
        len += d;
      }
      last = p;
    }
  });
  for (let i = 0; i < 1500; i++) twin.stepTick(0.2);
  expect(len).toBeGreaterThan(5000);
  expect(beadWidth((e * FILAMENT_AREA) / len, DEMO.layerHeight)).toBeCloseTo(DEMO.width, 1);
});
