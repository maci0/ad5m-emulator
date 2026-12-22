// Unit tests for compare-path.ts: exact match, shifted vs missing length,
// arcs of tiny segments, differently-split segments, and relative extrusion (M83).
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, test } from 'bun:test';
import { compareSegments, parseGcode, renderLayerSvg, type Segment } from './compare-path.ts';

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
    const report = compareSegments(gcode, trace, 0.05);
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
    const report = compareSegments(gcode, trace, 0.05);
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
    const report = compareSegments(gcode, gcode, 0.05);
    expect(report.deviationMm.max).toBeCloseTo(0, 6);
    expect(report.missingExtrusionMm).toBeCloseTo(0, 6);
    expect(report.filamentPerLayer[0]!.gcodeMm).toBeCloseTo(steps * 0.05, 4);
  });
});
