#!/usr/bin/env bun
// Compares expected extrusion paths from G-code (or FlashForge .gx) against
// deposition records in an ad5m-trace directory (docs/trace-format.md).
// Reports position error and missing/extra extrusion LENGTH separately in mm,
// and the shift and scale that would explain a systematic error.
//
// Usage: bun tools/verify/compare-path.ts --gcode FILE --trace DIR
//        [--layer N] [--svg OUT.svg] [--json OUT.json] [--tol-mm 0.05]
//        [--max-gap-mm 2.5]
//
// Exit codes: 0 pass, 1 fail, 2 bad usage or nothing to compare.
// SPDX-License-Identifier: GPL-2.0-or-later

import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { decodeTraceChunk } from '../../web/src/twin/replay-codec.ts';
import type { TraceManifest } from '../../web/src/twin/trace-records.ts';

export interface Segment {
  x0: number;
  y0: number;
  z0: number;
  x1: number;
  y1: number;
  z1: number;
  eMm: number;
  layer: number;
}

export interface CompareReport {
  gcodeSegments: number;
  traceSegments: number;
  gcodeLayers: number;
  traceLayers: number;
  pass: boolean;
  failures: string[];
  /** Distance of the deposited path from the commanded extrusions. */
  deviationMm: {
    max: number;
    p99: number;
    mean: number;
  };
  commandedMm: number;
  missingExtrusionMm: number;
  /** Longest unbroken stretch of missing extrusion. */
  longestGapMm: number;
  extraExtrusionMm: number;
  /** Deposited along a commanded travel: pressure advance smoothing and ooze. */
  onTravelMm: number;
  /** Trace = shift + scale * G-code about the plate centre; null if not determined. */
  fit: { shiftMm: [number, number]; scale: [number, number]; residualMm: number } | null;
  filamentPerLayer: Array<{ layer: number; gcodeMm: number; traceMm: number; diffMm: number }>;
  notes: {
    squareCornerVelocity: string;
    inputShaping: string;
    pressureAdvance: string;
    bedMeshZ: string;
  };
}

export function stripGxHeader(raw: Uint8Array): string {
  const magic = new TextDecoder().decode(raw.subarray(0, 6));
  if (magic === 'xgcode' && raw.byteLength >= 28) {
    const dv = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
    const gcodeOffset = dv.getUint32(24, true);
    if (gcodeOffset > 0 && gcodeOffset < raw.byteLength) {
      return new TextDecoder().decode(raw.subarray(gcodeOffset));
    }
    const text = new TextDecoder('latin1').decode(raw);
    const m = /\r?\n(?:;|G\d+|M\d+)/.exec(text.slice(64));
    if (m && m.index !== undefined) {
      return text.slice(64 + m.index + 1);
    }
  }
  return new TextDecoder().decode(raw);
}

export function parseGcode(text: string): Segment[] {
  return parseMoves(text).extrusions;
}

export function parseMoves(text: string): { extrusions: Segment[]; travels: Segment[] } {
  const segs: Segment[] = [];
  const travels: Segment[] = [];
  let x = 0;
  let y = 0;
  let z = 0;
  let e = 0;
  let relPos = false;
  let relE = false;
  let layer = -1;
  let lastExtrudeZ = -999;

  for (const rawLine of text.split(/\r?\n/)) {
    const semi = rawLine.indexOf(';');
    const line = (semi >= 0 ? rawLine.slice(0, semi) : rawLine).trim();
    if (!line) continue;
    const parts = line.split(/\s+/);
    const cmd = parts[0];

    if (cmd === 'G90') {
      relPos = false;
      continue;
    }
    if (cmd === 'G91') {
      relPos = true;
      continue;
    }
    if (cmd === 'M82') {
      relE = false;
      continue;
    }
    if (cmd === 'M83') {
      relE = true;
      continue;
    }
    if (cmd === 'G92') {
      for (let i = 1; i < parts.length; i++) {
        const p = parts[i]!;
        const k = p[0];
        const v = Number.parseFloat(p.slice(1));
        if (Number.isNaN(v)) continue;
        if (k === 'X') x = v;
        else if (k === 'Y') y = v;
        else if (k === 'Z') z = v;
        else if (k === 'E') e = v;
      }
      continue;
    }
    if (cmd !== 'G0' && cmd !== 'G1') continue;

    let nx = x;
    let ny = y;
    let nz = z;
    let ne = e;
    let hasE = false;
    for (let i = 1; i < parts.length; i++) {
      const p = parts[i]!;
      const k = p[0];
      const v = Number.parseFloat(p.slice(1));
      if (Number.isNaN(v)) continue;
      if (k === 'X') nx = relPos ? x + v : v;
      else if (k === 'Y') ny = relPos ? y + v : v;
      else if (k === 'Z') nz = relPos ? z + v : v;
      else if (k === 'E') {
        ne = relE ? e + v : v;
        hasE = true;
      }
    }
    const de = hasE ? ne - e : 0;
    const dist = Math.hypot(nx - x, ny - y);
    if (de > 1e-6 && dist > 1e-6) {
      if (Math.abs(nz - lastExtrudeZ) > 0.05) {
        layer++;
        lastExtrudeZ = nz;
      }
      segs.push({ x0: x, y0: y, z0: z, x1: nx, y1: ny, z1: nz, eMm: de, layer: Math.max(0, layer) });
    } else if (dist > 1e-6) {
      travels.push({ x0: x, y0: y, z0: z, x1: nx, y1: ny, z1: nz, eMm: 0, layer: Math.max(0, layer) });
    }
    x = nx;
    y = ny;
    z = nz;
    e = ne;
  }
  return { extrusions: segs, travels };
}

export function loadTraceDeposition(traceDir: string): Segment[] {
  const manifest = JSON.parse(readFileSync(join(traceDir, 'manifest.json'), 'utf8')) as TraceManifest;
  const segs: Segment[] = [];
  let prevX = 0;
  let prevY = 0;
  let prevZ = 0;
  let hasPrev = false;
  let layer = -1;
  let lastExtrudeZ = -999;

  for (const ch of manifest.chunks) {
    const gz = readFileSync(join(traceDir, ch.file));
    const raw = gunzipSync(gz);
    const ab = raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength);
    const decoded = decodeTraceChunk(ab);
    for (const batch of decoded.depositions) {
      for (let i = 0; i < batch.count; i++) {
        const x = batch.f32[i * 6 + 0]!;
        const y = batch.f32[i * 6 + 1]!;
        const z = batch.f32[i * 6 + 2]!;
        const eMm = batch.f32[i * 6 + 3]!;
        const meta = batch.meta[i]!;
        const isExtrude = (meta & 1) !== 0;
        const isDisc = (meta & 2) !== 0;
        if (hasPrev && !isDisc && isExtrude && eMm > 1e-6 && Math.hypot(x - prevX, y - prevY) > 1e-6) {
          if (Math.abs(z - lastExtrudeZ) > 0.05) {
            layer++;
            lastExtrudeZ = z;
          }
          segs.push({
            x0: prevX,
            y0: prevY,
            z0: prevZ,
            x1: x,
            y1: y,
            z1: z,
            eMm,
            layer: Math.max(0, layer),
          });
        }
        prevX = x;
        prevY = y;
        prevZ = z;
        hasPrev = true;
      }
    }
  }
  return segs;
}

/** Nearest point of a segment, seen from above. */
function nearestOn(px: number, py: number, s: Segment): [number, number] {
  const dx = s.x1 - s.x0;
  const dy = s.y1 - s.y0;
  const len2 = dx * dx + dy * dy;
  const t = len2 < 1e-12 ? 0 : Math.max(0, Math.min(1, ((px - s.x0) * dx + (py - s.y0) * dy) / len2));
  return [s.x0 + t * dx, s.y0 + t * dy];
}

/**
 * Segments near a height. Heights are compared directly because the layer
 * numbers of the two sides differ as soon as one side misses a layer.
 */
class AtHeight {
  private readonly cache = new Map<number, Segment[]>();
  constructor(private readonly segs: readonly Segment[], private readonly tolMm: number) {}

  near(z: number): Segment[] {
    const key = Math.round(z * 100);
    let list = this.cache.get(key);
    if (!list) {
      list = this.segs.filter((s) => Math.min(s.z0, s.z1) - this.tolMm <= key / 100 && Math.max(s.z0, s.z1) + this.tolMm >= key / 100);
      this.cache.set(key, list);
    }
    return list;
  }

  nearest(x: number, y: number, z: number): { seg: Segment | null; dist: number; at: [number, number] } {
    let seg: Segment | null = null;
    let dist = Number.POSITIVE_INFINITY;
    let at: [number, number] = [x, y];
    for (const s of this.near(z)) {
      const q = nearestOn(x, y, s);
      const d = Math.hypot(x - q[0], y - q[1]);
      if (d < dist) [seg, dist, at] = [s, d, q];
    }
    return { seg, dist, at };
  }
}

/** Solves the symmetric 4x4 system a * x = b; null if it is near singular. */
function solve4(a: number[][], b: number[]): number[] | null {
  const m = a.map((row, i) => [...row, b[i]!]);
  for (let c = 0; c < 4; c++) {
    let p = c;
    for (let i = c + 1; i < 4; i++) if (Math.abs(m[i]![c]!) > Math.abs(m[p]![c]!)) p = i;
    [m[c], m[p]] = [m[p]!, m[c]!];
    if (Math.abs(m[c]![c]!) < 1e-6) return null;
    for (let i = 0; i < 4; i++) {
      if (i === c) continue;
      const f = m[i]![c]! / m[c]![c]!;
      for (let j = c; j < 5; j++) m[i]![j]! -= f * m[c]![j]!;
    }
  }
  return m.map((row, i) => row[4]! / row[i]!);
}

const FIT_POINTS = 4000;

/**
 * Shift and scale of the trace against the G-code, by least squares on the
 * distance across the nearest line, matched again after each step. Points far
 * off the rest are ignored, so missing or extra lines do not pull the result.
 * An error above half the line spacing can lock onto the wrong line.
 */
function fitTransform(trace: readonly Segment[], gcode: AtHeight): CompareReport['fit'] {
  const pts: [number, number, number][] = [];
  const total = trace.reduce((a, s) => a + segLength(s), 0);
  const step = Math.max(0.5, total / FIT_POINTS);
  for (const s of trace) for (const [x, y] of sampleSegment(s, step)) pts.push([x, y, (s.z0 + s.z1) / 2]);
  let [tx, ty, sx, sy] = [0, 0, 1, 1];
  let residual = 0;
  for (let round = 0; round < 12; round++) {
    const rows: { nx: number; ny: number; qx: number; qy: number; d: number }[] = [];
    for (const [px, py, z] of pts) {
      const ux = (px - tx) / sx;
      const uy = (py - ty) / sy;
      const { seg, at } = gcode.nearest(ux, uy, z);
      if (!seg) continue;
      const len = segLength(seg);
      const nx = -(seg.y1 - seg.y0) / len;
      const ny = (seg.x1 - seg.x0) / len;
      rows.push({ nx, ny, qx: at[0], qy: at[1], d: nx * (px - at[0]) + ny * (py - at[1]) });
    }
    if (rows.length < 20) return null;
    const left = (q: (typeof rows)[number]) => Math.abs(q.d - q.nx * (tx + (sx - 1) * q.qx) - q.ny * (ty + (sy - 1) * q.qy));
    const order = rows.map(left).sort((a, b) => a - b);
    const cut = Math.max(0.01, 4 * order[Math.floor(order.length * 0.5)]!);
    const a = Array.from({ length: 4 }, () => [0, 0, 0, 0]);
    const b = [0, 0, 0, 0];
    let n = 0;
    for (const q of rows) {
      if (left(q) > cut) continue;
      const k = [q.nx, q.ny, q.nx * q.qx, q.ny * q.qy];
      n++;
      for (let i = 0; i < 4; i++) {
        b[i]! += k[i]! * q.d;
        for (let j = 0; j < 4; j++) a[i]![j]! += k[i]! * k[j]!;
      }
    }
    for (let i = 0; i < 4; i++) {
      b[i]! /= n;
      for (let j = 0; j < 4; j++) a[i]![j]! /= n;
    }
    const x = solve4(a, b);
    if (!x) return null;
    const moved = Math.max(Math.abs(x[0]! - tx), Math.abs(x[1]! - ty), 100 * Math.abs(x[2]! + 1 - sx), 100 * Math.abs(x[3]! + 1 - sy));
    [tx, ty, sx, sy] = [x[0]!, x[1]!, x[2]! + 1, x[3]! + 1];
    residual = order[Math.floor(order.length * 0.5)]!;
    if (moved < 1e-5) break;
  }
  return { shiftMm: [tx, ty], scale: [sx, sy], residualMm: residual };
}

function segLength(s: Segment): number {
  return Math.hypot(s.x1 - s.x0, s.y1 - s.y0);
}

// Sample points along a segment at roughly `stepMm` spacing so that
// differently-split segments compare fairly without false missing/extra length.
function sampleSegment(s: Segment, stepMm: number): Array<[number, number, number]> {
  const len = segLength(s);
  const n = Math.max(1, Math.ceil(len / stepMm));
  const w = len / n;
  const pts: Array<[number, number, number]> = [];
  for (let i = 0; i < n; i++) {
    const t = (i + 0.5) / n;
    pts.push([s.x0 + (s.x1 - s.x0) * t, s.y0 + (s.y1 - s.y0) * t, w]);
  }
  return pts;
}

export interface CompareOptions {
  tolMm?: number;
  sampleMm?: number;
  /** Heights closer than this belong together; keep it below the layer height. */
  zTolMm?: number;
  /**
   * Longest gap still accepted. Pressure advance pulls filament back while the
   * nozzle brakes; stock Klipper on the emulated boards left up to 1.9 mm open.
   */
  maxGapMm?: number;
  travels?: readonly Segment[];
}

export function compareSegments(gcode: Segment[], trace: Segment[], opts: CompareOptions = {}): CompareReport {
  const { tolMm = 0.05, sampleMm = 0.25, zTolMm = 0.1, maxGapMm = 2.5, travels = [] } = opts;
  const wanted = new AtHeight(gcode, zTolMm);
  const made = new AtHeight(trace, zTolMm);
  const between = new AtHeight(travels, zTolMm);
  const midZ = (s: Segment) => (s.z0 + s.z1) / 2;

  const dists: number[] = [];
  let missingMm = 0;
  let extraMm = 0;
  let onTravelMm = 0;
  for (const s of trace) {
    for (const [px, py, w] of sampleSegment(s, sampleMm)) {
      const { dist } = wanted.nearest(px, py, midZ(s));
      if (dist > tolMm && between.nearest(px, py, midZ(s)).dist <= tolMm) {
        onTravelMm += w;
        continue;
      }
      if (Number.isFinite(dist)) dists.push(dist);
      if (dist > tolMm) extraMm += w;
    }
  }
  let longestGapMm = 0;
  let gap = 0;
  let end: Segment | null = null;
  for (const s of gcode) {
    if (!end || Math.hypot(s.x0 - end.x1, s.y0 - end.y1, s.z0 - end.z1) > tolMm) gap = 0;
    end = s;
    for (const [px, py, w] of sampleSegment(s, sampleMm)) {
      if (made.nearest(px, py, midZ(s)).dist > tolMm) {
        missingMm += w;
        gap += w;
        longestGapMm = Math.max(longestGapMm, gap);
      } else gap = 0;
    }
  }

  dists.sort((a, b) => a - b);
  const max = dists.length ? dists[dists.length - 1]! : 0;
  const p99 = dists.length ? dists[Math.min(dists.length - 1, Math.floor(dists.length * 0.99))]! : 0;
  const mean = dists.length ? dists.reduce((a, b) => a + b, 0) / dists.length : 0;

  const layers = new Map<number, { z: number; gcodeMm: number; traceMm: number }>();
  for (const s of gcode) {
    const l = layers.get(s.layer) ?? { z: s.z1, gcodeMm: 0, traceMm: 0 };
    l.gcodeMm += s.eMm;
    layers.set(s.layer, l);
  }
  for (const s of trace) {
    let best: { z: number; traceMm: number } | null = null;
    for (const l of layers.values()) if (!best || Math.abs(l.z - midZ(s)) < Math.abs(best.z - midZ(s))) best = l;
    if (best) best.traceMm += s.eMm;
  }
  const filamentPerLayer = [...layers].map(([layer, l]) => ({ layer, gcodeMm: l.gcodeMm, traceMm: l.traceMm, diffMm: l.traceMm - l.gcodeMm }));

  const failures: string[] = [];
  if (gcode.length === 0) failures.push('the G-code extrudes nothing');
  if (trace.length === 0) failures.push('the trace has no deposition');
  if (max > tolMm) failures.push(`the path is up to ${max.toFixed(3)} mm off, allowed ${tolMm}`);
  if (longestGapMm > maxGapMm) failures.push(`${missingMm.toFixed(1)} mm of extrusion missing, up to ${longestGapMm.toFixed(1)} mm in one piece, allowed ${maxGapMm}`);
  if (extraMm > 0) failures.push(`${extraMm.toFixed(1)} mm extruded where nothing was commanded`);

  return {
    pass: failures.length === 0,
    failures,
    gcodeSegments: gcode.length,
    traceSegments: trace.length,
    gcodeLayers: new Set(gcode.map((s) => s.layer)).size,
    traceLayers: new Set(trace.map((s) => s.layer)).size,
    deviationMm: { max, p99, mean },
    commandedMm: gcode.reduce((a, s) => a + segLength(s), 0),
    missingExtrusionMm: missingMm,
    longestGapMm,
    extraExtrusionMm: extraMm,
    onTravelMm,
    fit: fitTransform(trace, wanted),
    filamentPerLayer,
    notes: {
      squareCornerVelocity: 'Klipper changes speed at corners without rounding them; no allowance is made.',
      inputShaping: 'Not modelled: shaping moves the real path off the commanded one near corners and counts as deviation. Use compare-motion.ts with shaping on.',
      pressureAdvance: 'Compared as total extruded filament per layer rather than instantaneous E rate.',
      bedMeshZ: `Compared from above. Heights within ${zTolMm} mm belong together, so the bed mesh must stay below that.`,
    },
  };
}

export function renderLayerSvg(gcode: Segment[], trace: Segment[], layer: number): string {
  const g = gcode.filter((s) => s.layer === layer);
  const t = trace.filter((s) => s.layer === layer);
  const all = [...g, ...t];
  if (all.length === 0) {
    return '<svg xmlns="http://www.w3.org/2000/svg" viewBox="-10 -10 20 20"></svg>';
  }
  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  for (const s of all) {
    minX = Math.min(minX, s.x0, s.x1);
    maxX = Math.max(maxX, s.x0, s.x1);
    minY = Math.min(minY, s.y0, s.y1);
    maxY = Math.max(maxY, s.y0, s.y1);
  }
  const pad = 2;
  const w = Math.max(1, maxX - minX + pad * 2);
  const h = Math.max(1, maxY - minY + pad * 2);
  const lines: string[] = [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${minX - pad} ${minY - pad} ${w} ${h}" width="800" height="800">`,
    `<rect x="${minX - pad}" y="${minY - pad}" width="${w}" height="${h}" fill="#111"/>`,
  ];
  for (const s of g) {
    lines.push(`<line x1="${s.x0}" y1="${s.y0}" x2="${s.x1}" y2="${s.y1}" stroke="#00d2ff" stroke-width="0.3" opacity="0.8"/>`);
  }
  for (const s of t) {
    lines.push(`<line x1="${s.x0}" y1="${s.y0}" x2="${s.x1}" y2="${s.y1}" stroke="#ff6633" stroke-width="0.2" opacity="0.9"/>`);
  }
  lines.push('</svg>');
  return lines.join('\n');
}

if (import.meta.main) {
  let gcodePath = '';
  let traceDir = '';
  let layer = 0;
  let svgPath = '';
  let jsonPath = '';
  let tolMm = 0.05;
  let maxGapMm = 2.5;
  const argv = process.argv.slice(2);
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = argv[i + 1];
    if (arg === '--gcode' && next) {
      gcodePath = next;
      i++;
    } else if (arg === '--trace' && next) {
      traceDir = next;
      i++;
    } else if (arg === '--layer' && next) {
      layer = Number.parseInt(next, 10);
      i++;
    } else if (arg === '--svg' && next) {
      svgPath = next;
      i++;
    } else if (arg === '--json' && next) {
      jsonPath = next;
      i++;
    } else if (arg === '--tol-mm' && next) {
      tolMm = Number.parseFloat(next);
      i++;
    } else if (arg === '--max-gap-mm' && next) {
      maxGapMm = Number.parseFloat(next);
      i++;
    } else {
      console.error(`Unknown or incomplete option ${arg}`);
      process.exit(2);
    }
  }
  if (!gcodePath || !traceDir) {
    console.error('Usage: compare-path.ts --gcode FILE --trace DIR [--layer N] [--svg OUT.svg] [--json OUT.json] [--tol-mm 0.05] [--max-gap-mm 2.5]');
    process.exit(2);
  }
  const gcodeText = stripGxHeader(readFileSync(gcodePath));
  const { extrusions: gcodeSegs, travels } = parseMoves(gcodeText);
  const traceSegs = loadTraceDeposition(traceDir);
  const report = compareSegments(gcodeSegs, traceSegs, { tolMm, maxGapMm, travels });
  const json = JSON.stringify(report, null, 2);
  if (jsonPath) writeFileSync(jsonPath, json);
  else console.log(json);
  if (svgPath) writeFileSync(svgPath, renderLayerSvg(gcodeSegs, traceSegs, layer));
  console.error(report.pass ? 'PASS' : `FAIL: ${report.failures.join('; ')}`);
  process.exit(gcodeSegs.length === 0 || traceSegs.length === 0 ? 2 : report.pass ? 0 : 1);
}
