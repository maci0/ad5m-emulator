// Height that a bed mesh adds to a move, and where it splits the move, from
// Klipper's documentation (Bed_Mesh.md, and [bed_mesh] in Config_Reference.md).
// The documentation names the bicubic interpolation without a formula: taken as
// a cardinal spline, the slope at a point being the tension times the
// difference of its neighbours, and an end point its own neighbour.
// SPDX-License-Identifier: GPL-2.0-or-later

export interface BedMesh {
  min: [x: number, y: number];
  max: [x: number, y: number];
  /** Heights with the interpolated points, rows of growing Y. */
  rows: number[][];
  /** A longer move is looked at every `checkMm`, and split where the height has changed by `splitMm`. */
  checkMm: number;
  splitMm: number;
  /** The mesh fades to the height `target` between two heights of the G-code. */
  fade: { start: number; end: number; target: number } | null;
}

/**
 * "section.key" to value from Klipper config files; a later text overrides an
 * earlier one. Indented lines continue a value. Sections that SAVE_CONFIG or
 * firmwareExe (levelPrint.cfg) wrote behind "#*#" count as well.
 */
export function readConfig(texts: readonly string[]): Map<string, string> {
  const v = new Map<string, string>();
  for (const text of texts) {
    let [section, key] = ['', ''];
    for (const raw of text.split(/\r?\n/)) {
      const line = raw.replace(/^#\*# ?/, '').replace(/[#;].*$/, '').trimEnd();
      const head = /^\[(.+)\]$/.exec(line);
      const pair = /^(\w+)\s*[:=]\s*(.*)$/.exec(line);
      if (head) [section, key] = [head[1]!, ''];
      else if (pair) {
        key = `${section}.${pair[1]!}`;
        v.set(key, pair[2]!.trim());
      } else if (key && /^\s+\S/.test(line)) v.set(key, `${v.get(key)!}\n${line.trim()}`);
    }
  }
  return v;
}

/** Puts `extra` points between each two values. */
function refine(p: readonly number[], extra: number, tension: number): number[] {
  const slope = p.map((_, i) => tension * (p[Math.min(p.length - 1, i + 1)]! - p[Math.max(0, i - 1)]!));
  const out = [p[0]!];
  for (let i = 0; i + 1 < p.length; i++) {
    for (let k = 1; k <= extra + 1; k++) {
      const t = k / (extra + 1);
      const [t2, t3] = [t * t, t * t * t];
      out.push((2 * t3 - 3 * t2 + 1) * p[i]! + (t3 - 2 * t2 + t) * slope[i]! + (3 * t2 - 2 * t3) * p[i + 1]! + (t3 - t2) * slope[i + 1]!);
    }
  }
  return out;
}

/** The mesh that BED_MESH_PROFILE LOAD=`profile` takes from the config files. */
export function parseMesh(texts: readonly string[], profile: string): BedMesh {
  const v = readConfig(texts);
  const num = (key: string, fallback?: number) => {
    const text = v.get(key);
    const n = text === undefined ? fallback : Number(text);
    if (n === undefined || !Number.isFinite(n)) throw new Error(`config: ${key} is missing or no number`);
    return n;
  };
  const p = `bed_mesh ${profile}`;
  const [nx, ny] = [num(`${p}.x_count`), num(`${p}.y_count`)];
  const probed = (v.get(`${p}.points`) ?? '').split('\n').filter((l) => l !== '').map((l) => l.split(',').map(Number));
  if (nx < 2 || ny < 2 || probed.length !== ny || probed.some((r) => r.length !== nx || !r.every(Number.isFinite))) {
    throw new Error(`config: the points of mesh ${profile} are not ${ny} rows of ${nx} numbers`);
  }
  const extra = [num(`${p}.mesh_x_pps`), num(`${p}.mesh_y_pps`)] as const;
  if (extra[0] + extra[1] > 0 && (v.get(`${p}.algo`) !== 'bicubic' || nx < 4 || ny < 4)) {
    throw new Error(`config: mesh ${profile}: only bicubic with 4 points or more is modelled`);
  }
  const tension = num(`${p}.tension`);
  const wide = probed.map((r) => refine(r, extra[0], tension));
  const columns = wide[0]!.map((_, i) => refine(wide.map((r) => r[i]!), extra[1], tension));
  const rows = columns[0]!.map((_, j) => columns.map((c) => c[j]!));
  // To 0.01 mm: not in the documentation, seen in the heights Klipper plans.
  const mean = Math.round((rows.flat().reduce((a, b) => a + b, 0) / rows.flat().length) * 100) / 100;
  const [start, end] = [num('bed_mesh.fade_start', 1), num('bed_mesh.fade_end', 0)];
  return {
    min: [num(`${p}.min_x`), num(`${p}.min_y`)], max: [num(`${p}.max_x`), num(`${p}.max_y`)], rows,
    checkMm: num('bed_mesh.move_check_distance', 5), splitMm: num('bed_mesh.split_delta_z', 0.025),
    fade: end > start ? { start, end, target: num('bed_mesh.fade_target', mean) } : null,
  };
}

/** Height of the mesh, linear between its points; outside, that of the edge. */
export function meshHeight(m: BedMesh, x: number, y: number): number {
  const cell = (v: number, lo: number, hi: number, n: number): [number, number] => {
    const at = Math.min(n - 1, Math.max(0, ((v - lo) / (hi - lo)) * (n - 1)));
    const i = Math.min(n - 2, Math.floor(at));
    return [i, at - i];
  };
  const [i, fx] = cell(x, m.min[0], m.max[0], m.rows[0]!.length);
  const [j, fy] = cell(y, m.min[1], m.max[1], m.rows.length);
  const along = (r: number[]) => r[i]! + (r[i + 1]! - r[i]!) * fx;
  const low = along(m.rows[j]!);
  return low + (along(m.rows[j + 1]!) - low) * fy;
}

/** What the mesh adds at a height `z` of the G-code. */
export function meshOffset(m: BedMesh, x: number, y: number, z: number): number {
  const h = meshHeight(m, x, y);
  if (!m.fade) return h;
  const part = Math.min(1, Math.max(0, (m.fade.end - z) / (m.fade.end - m.fade.start)));
  return m.fade.target + (h - m.fade.target) * part;
}

/**
 * The points a move goes through, as parts of its length up to 1, with the
 * height the mesh adds there. The whole move fades as at its end.
 */
export function splitMove(m: BedMesh, from: readonly number[], to: readonly number[]): { f: number; dz: number }[] {
  const add = (f: number) => meshOffset(m, from[0]! + (to[0]! - from[0]!) * f, from[1]! + (to[1]! - from[1]!) * f, to[2]!);
  const length = Math.hypot(to[0]! - from[0]!, to[1]! - from[1]!, to[2]! - from[2]!);
  const out: { f: number; dz: number }[] = [];
  let last = add(0);
  for (let d = m.checkMm; d < length; d += m.checkMm) {
    const dz = add(d / length);
    if (Math.abs(dz - last) < m.splitMm) continue;
    out.push({ f: d / length, dz });
    last = dz;
  }
  out.push({ f: 1, dz: add(1) });
  return out;
}
