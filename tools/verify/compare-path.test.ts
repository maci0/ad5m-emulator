// Unit tests for compare-path.ts: exact match, shifted vs missing length,
// arcs of tiny segments, differently-split segments, and relative extrusion (M83).
// SPDX-License-Identifier: GPL-2.0-or-later

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { gzipSync } from 'node:zlib';
import { AD5M_DEP_RECORD_SIZE, Ad5mDepRecordLayout as Dep } from '../../web/src/twin/layout.gen.ts';
import { TRACE_TAG } from '../../web/src/twin/trace-records.ts';
import { generateSyntheticGcode, SyntheticBackend } from '../../web/src/twin/synthetic.ts';
import { type CompareReport, compareSegments, parseGcode, renderLayerSvg, type Segment, stripGxHeader } from './compare-path.ts';

describe('compare-path', () => {
  test('matches identical extrusion path with zero deviation and zero missing length', () => {
    const gcode = parseGcode(`
      G90
      M82
      G0 X0 Y0 Z0.2
      G1 X10 Y0 E1.0
      G1 X10 Y10 E2.0
    `);
    const report = compareSegments(gcode, gcode);
    expect(report.gcodeSegments).toBe(2);
    expect(report.gcodeLayers).toBe(1);
    expect(report.deviationMm.max).toBeCloseTo(0, 6);
    expect(report.missingExtrusionMm).toBeCloseTo(0, 6);
    expect(report.extraExtrusionMm).toBeCloseTo(0, 6);
  });

  test('reports position error and missing length separately in mm', () => {
    const gcode = parseGcode(`
      G90
      M82
      G0 X0 Y0 Z0.2
      G1 X10 Y0 E1.0
      G1 X10 Y10 E2.0
    `);
    // First 10 mm segment shifted by 0.25 mm; second 10 mm segment absent.
    const trace: Segment[] = [{ ...gcode[0]!, y0: 0.25, y1: 0.25 }];
    const report = compareSegments(gcode, trace);
    expect(report.deviationMm.max).toBeCloseTo(0.25, 4);
    expect(report.missingExtrusionMm).toBeCloseTo(20, 1);
    expect(report.extraExtrusionMm).toBeCloseTo(10, 1);
    const svg = renderLayerSvg(gcode, trace, 0);
    expect(svg).toContain('<svg');
    expect(svg).toContain('<line');
  });

  test('handles segments split differently from the G-code', () => {
    const gcode = parseGcode(`
      G90
      M82
      G0 X0 Y0 Z0.2
      G1 X10 Y0 E1.0
    `);
    const trace = parseGcode(`
      G90
      M82
      G0 X0 Y0 Z0.2
      G1 X3 Y0 E0.3
      G1 X7 Y0 E0.7
      G1 X10 Y0 E1.0
    `);
    const report = compareSegments(gcode, trace);
    expect(report.deviationMm.max).toBeCloseTo(0, 6);
    expect(report.missingExtrusionMm).toBeCloseTo(0, 6);
    expect(report.extraExtrusionMm).toBeCloseTo(0, 6);
  });

  test('handles arcs made of many tiny segments and M83 relative extrusion', () => {
    const lines = ['G90', 'M83', 'G0 X10 Y0 Z0.2'];
    const steps = 60;
    for (let i = 1; i <= steps; i++) {
      const a = (i / steps) * (Math.PI / 2);
      lines.push(`G1 X${(10 * Math.cos(a)).toFixed(4)} Y${(10 * Math.sin(a)).toFixed(4)} E0.05`);
    }
    const gcode = parseGcode(lines.join('\n'));
    expect(gcode.length).toBe(steps);
    const report = compareSegments(gcode, gcode);
    expect(report.deviationMm.max).toBeCloseTo(0, 6);
    expect(report.missingExtrusionMm).toBeCloseTo(0, 6);
    expect(report.filamentPerLayer[0]!.gcodeMm).toBeCloseTo(steps * 0.05, 4);
  });
});

test('reads the G-code offset of a .gx file at byte 24', () => {
  // Header of the stock Cube-PLA-Test.gx: 58 is the bitmap, 14512 its end table.
  const gx = new Uint8Array(80);
  gx.set(new TextEncoder().encode('xgcode 1.0\n'));
  const dv = new DataView(gx.buffer);
  dv.setUint32(16, 58, true);
  dv.setUint32(24, 70, true);
  gx.set(new TextEncoder().encode('G1 X1 E1'), 70);
  expect(stripGxHeader(gx).slice(0, 8)).toBe('G1 X1 E1');
});

/**
 * The printer runs a changed copy of the G-code, the tool gets the original.
 * One pass of the simulated run is written as a trace directory.
 */
describe('compare-path on a simulated run', () => {
  const ROOT = resolve(import.meta.dir, '../..');
  const GCODE = generateSyntheticGcode(4, 28);
  let dir = '';
  beforeAll(() => {
    mkdirSync(join(ROOT, '.scratch'), { recursive: true });
    dir = mkdtempSync(join(ROOT, '.scratch/compare-'));
    writeFileSync(join(dir, 'part.gcode'), GCODE);
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  const moved = (map: (axis: string, v: number) => number) =>
    GCODE.replace(/([XY])(-?[\d.]+)/g, (_, axis: string, v: string) => axis + map(axis, Number(v)).toFixed(4));

  function run(name: string, gcode: string): { exit: number | null; report: CompareReport } {
    const sim = new SyntheticBackend({ gcode });
    const recs: Uint8Array[] = [];
    let passes = 0;
    sim.onDeposition((b) => {
      for (let i = 0; i < b.count; i++) {
        if ((b.meta[i]! & 2) !== 0) passes++;
        if (passes > 1) return;
        const rec = new Uint8Array(AD5M_DEP_RECORD_SIZE);
        const dv = new DataView(rec.buffer);
        [Dep.x, Dep.y, Dep.z, Dep.e_mm, Dep.dt_s, Dep.temp_c].forEach((off, k) => dv.setFloat32(off, b.f32[i * 6 + k]!, true));
        dv.setUint16(Dep.flags, b.meta[i]! & 0xffff, true);
        recs.push(rec);
      }
    });
    while (passes < 2) sim.stepTick();
    const head = new Uint8Array(10);
    const dv = new DataView(head.buffer);
    dv.setUint8(0, TRACE_TAG.DEPOSITION);
    dv.setUint32(2, 4 + recs.length * AD5M_DEP_RECORD_SIZE, true);
    dv.setUint32(6, recs.length, true);
    const trace = join(dir, name);
    mkdirSync(trace);
    writeFileSync(join(trace, 'c.gz'), gzipSync(Buffer.concat([head, ...recs])));
    writeFileSync(join(trace, 'manifest.json'), JSON.stringify({ chunks: [{ file: 'c.gz' }] }));
    const r = Bun.spawnSync(['bun', join(import.meta.dir, 'compare-path.ts'), '--gcode', join(dir, 'part.gcode'), '--trace', trace], { timeout: 60_000 });
    return { exit: r.exitCode, report: JSON.parse(r.stdout.toString()) as CompareReport };
  }

  test('an exact run passes', () => {
    const { exit, report } = run('exact', GCODE);
    expect(report.failures).toEqual([]);
    expect(exit).toBe(0);
    expect(report.deviationMm.max).toBeLessThan(0.001);
    expect(report.commandedMm).toBeCloseTo(4 * (4 * 28 + 22 * Math.SQRT2), 3);
    for (const l of report.filamentPerLayer) expect(l.diffMm).toBeCloseTo(0, 3);
  });

  test('a known offset fails and is measured', () => {
    const { exit, report } = run('offset', moved((axis, v) => v + (axis === 'X' ? 0.2 : -0.1)));
    expect(exit).toBe(1);
    expect(report.deviationMm.max).toBeGreaterThan(0.19);
    expect(report.fit!.shiftMm[0]).toBeCloseTo(0.2, 2);
    expect(report.fit!.shiftMm[1]).toBeCloseTo(-0.1, 2);
    expect(report.fit!.scale[0]).toBeCloseTo(1, 3);
    expect(report.fit!.scale[1]).toBeCloseTo(1, 3);
    // Nothing is missing once the offset is removed.
    for (const l of report.filamentPerLayer) expect(l.diffMm).toBeCloseTo(0, 3);
  });

  test('an offset inside the tolerance passes', () => {
    const { exit, report } = run('small', moved((_, v) => v + 0.03));
    expect(exit).toBe(0);
    expect(report.fit!.shiftMm[0]).toBeCloseTo(0.03, 2);
  });

  test('a missing segment is reported by length, layer and filament, not as a deviation', () => {
    // Layer 2, first side: 28 mm travelled without filament.
    const lines = GCODE.split('\n');
    const at = lines.findIndex((l) => l.startsWith('G1 Z0.6')) + 2;
    const mm = 28 * 0.035;
    expect(lines[at]).toContain('E');
    lines[at] = lines[at]!.replace(/ E[\d.]+/, '');
    for (let i = at + 1; i < lines.length; i++) lines[i] = lines[i]!.replace(/E([\d.]+)/, (_, e: string) => `E${(Number(e) - mm).toFixed(4)}`);
    const { exit, report } = run('missing', lines.join('\n'));
    expect(exit).toBe(1);
    // The ends of the neighbouring sides cover up to the tolerance.
    expect(Math.abs(report.missingExtrusionMm - 28)).toBeLessThan(0.5);
    expect(report.longestGapMm).toBeCloseTo(report.missingExtrusionMm, 6);
    expect(report.deviationMm.max).toBeLessThan(0.001);
    expect(report.extraExtrusionMm).toBe(0);
    report.filamentPerLayer.forEach((l) => expect(l.diffMm).toBeCloseTo(l.layer === 2 ? -mm : 0, 2));
    expect(report.fit!.shiftMm[0]).toBeCloseTo(0, 3);
  });

  test('a missing layer does not shift the layers above it', () => {
    const blocks = GCODE.split(/(?=G1 Z)/);
    let e = 0;
    const body = blocks.filter((_, i) => i !== 2).join('');
    let last = 0;
    const text = body.split('\n').map((l) => l.replace(/E([\d.]+)/, (_, v: string) => {
      const step = Number(v) - last;
      last = Number(v);
      e += step > 2 ? 28 * 0.035 : step;
      return `E${e.toFixed(4)}`;
    })).join('\n');
    const { exit, report } = run('layer', text);
    expect(exit).toBe(1);
    expect(Math.abs(report.missingExtrusionMm - (4 * 28 + 22 * Math.SQRT2))).toBeLessThan(0.5);
    expect(report.extraExtrusionMm).toBe(0);
    expect(report.filamentPerLayer.map((l) => l.traceMm > 0)).toEqual([true, false, true, true]);
  });

  test('a wrong scale fails and is measured per axis', () => {
    const { exit, report } = run('scale', moved((axis, v) => v * (axis === 'X' ? 1.02 : 0.99)));
    expect(exit).toBe(1);
    expect(report.deviationMm.max).toBeGreaterThan(0.25);
    expect(report.fit!.scale[0]).toBeCloseTo(1.02, 3);
    expect(report.fit!.scale[1]).toBeCloseTo(0.99, 3);
    expect(report.fit!.shiftMm[0]).toBeCloseTo(0, 2);
  });
});
