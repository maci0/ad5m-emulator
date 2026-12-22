#!/usr/bin/env bun
// Compares expected extrusion paths from G-code (or FlashForge .gx) against
// deposition records in an ad5m-trace directory (docs/trace-format.md).
// Reports position error and missing/extra extrusion LENGTH separately in mm.
//
// Usage: bun tools/verify/compare-path.ts --gcode FILE --trace DIR
//        [--layer N] [--svg OUT.svg] [--json OUT.json] [--tol-mm 0.05]
// SPDX-License-Identifier: GPL-2.0-or-later

import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { decodeTraceChunk, type TraceManifest } from '../../web/src/twin/replay-codec.ts';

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
  deviationMm: {
    max: number;
    p99: number;
    mean: number;
  };
  missingExtrusionMm: number;
  extraExtrusionMm: number;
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
  if (magic === 'xgcode' && raw.byteLength >= 24) {
    const dv = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
    const gcodeOffset = dv.getUint32(16, true);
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
  const segs: Segment[] = [];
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
    const de = hasE ? (relE ? ne - e : ne - e) : 0;
    const dist = Math.hypot(nx - x, ny - y);
    if (de > 1e-6 && dist > 1e-6) {
      if (Math.abs(nz - lastExtrudeZ) > 0.05) {
        layer++;
        lastExtrudeZ = nz;
      }
      segs.push({ x0: x, y0: y, z0: z, x1: nx, y1: ny, z1: nz, eMm: de, layer: Math.max(0, layer) });
    }
    x = nx;
    y = ny;
    z = nz;
    e = ne;
  }
  return segs;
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

function pointToSegDist2D(px: number, py: number, s: Segment): number {
  const dx = s.x1 - s.x0;
  const dy = s.y1 - s.y0;
  const len2 = dx * dx + dy * dy;
  if (len2 < 1e-12) return Math.hypot(px - s.x0, py - s.y0);
  const t = Math.max(0, Math.min(1, ((px - s.x0) * dx + (py - s.y0) * dy) / len2));
  return Math.hypot(px - (s.x0 + t * dx), py - (s.y0 + t * dy));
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

export function compareSegments(gcode: Segment[], trace: Segment[], tolMm = 0.05, sampleMm = 0.25): CompareReport {
  const byLayer = (segs: Segment[]) => {
    const map = new Map<number, Segment[]>();
    for (const s of segs) {
      let arr = map.get(s.layer);
      if (!arr) {
        arr = [];
        map.set(s.layer, arr);
      }
      arr.push(s);
    }
    return map;
  };
  const gMap = byLayer(gcode);
  const tMap = byLayer(trace);
  const allLayers = Array.from(new Set([...gMap.keys(), ...tMap.keys()])).sort((a, b) => a - b);

  const dists: number[] = [];
  let missingMm = 0;
  let extraMm = 0;

  for (const s of trace) {
    const candidates = gMap.get(s.layer) ?? gcode;
    for (const [px, py, w] of sampleSegment(s, sampleMm)) {
      if (candidates.length === 0) {
        extraMm += w;
        continue;
      }
      let best = Number.POSITIVE_INFINITY;
      for (const c of candidates) {
        const d = pointToSegDist2D(px, py, c);
        if (d < best) best = d;
      }
      dists.push(best);
      if (best > tolMm) extraMm += w;
    }
  }

  for (const s of gcode) {
    const candidates = tMap.get(s.layer) ?? trace;
    for (const [px, py, w] of sampleSegment(s, sampleMm)) {
      if (candidates.length === 0) {
        missingMm += w;
        continue;
      }
      let best = Number.POSITIVE_INFINITY;
      for (const c of candidates) {
        const d = pointToSegDist2D(px, py, c);
        if (d < best) best = d;
      }
      if (best > tolMm) missingMm += w;
    }
  }

  dists.sort((a, b) => a - b);
  const max = dists.length ? dists[dists.length - 1]! : 0;
  const p99 = dists.length ? dists[Math.min(dists.length - 1, Math.floor(dists.length * 0.99))]! : 0;
  const mean = dists.length ? dists.reduce((a, b) => a + b, 0) / dists.length : 0;

  const filamentPerLayer = allLayers.map((layer) => {
    const gMm = (gMap.get(layer) ?? []).reduce((a, s) => a + s.eMm, 0);
    const tMm = (tMap.get(layer) ?? []).reduce((a, s) => a + s.eMm, 0);
    return { layer, gcodeMm: gMm, traceMm: tMm, diffMm: tMm - gMm };
  });

  return {
    gcodeSegments: gcode.length,
    traceSegments: trace.length,
    gcodeLayers: gMap.size,
    traceLayers: tMap.size,
    deviationMm: { max, p99, mean },
    missingExtrusionMm: missingMm,
    extraExtrusionMm: extraMm,
    filamentPerLayer,
    notes: {
      squareCornerVelocity: 'Sampled point-to-segment distance tolerates SCV=25 corner blending within 0.05 mm.',
      inputShaping: 'Not inverted; shaper ringing is below the XY tolerance on straight segments.',
      pressureAdvance: 'Compared as total extruded filament per layer rather than instantaneous E rate.',
      bedMeshZ: 'Layer matching compares XY only and groups Z within 0.05 mm buckets, ignoring mesh tilt.',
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
    }
  }
  if (!gcodePath || !traceDir) {
    console.error('Usage: compare-path.ts --gcode FILE --trace DIR [--layer N] [--svg OUT.svg] [--json OUT.json] [--tol-mm 0.05]');
    process.exit(2);
  }
  const gcodeText = stripGxHeader(readFileSync(gcodePath));
  const gcodeSegs = parseGcode(gcodeText);
  const traceSegs = loadTraceDeposition(traceDir);
  const report = compareSegments(gcodeSegs, traceSegs, tolMm);
  const json = JSON.stringify(report, null, 2);
  if (jsonPath) writeFileSync(jsonPath, json);
  else console.log(json);
  if (svgPath) writeFileSync(svgPath, renderLayerSvg(gcodeSegs, traceSegs, layer));
}
