// The address scale: from the whole 4 GiB space down to one register. Pure
// functions; drawing is in panels/memory-map.ts.
// SPDX-License-Identifier: GPL-2.0-or-later

/** A range of addresses, `hi` excluded. */
export interface Range {
  lo: number;
  hi: number;
}

export const SPACE = 2 ** 32;
export const WHOLE: Range = { lo: 0, hi: SPACE };
/** Eight registers fill the scale at the closest zoom. */
export const MIN_SPAN = 32;

/** Keep the range inside the address space and above the smallest span. */
export function clampRange(r: Range): Range {
  const span = Math.min(SPACE, Math.max(MIN_SPAN, r.hi - r.lo));
  const mid = (r.lo + r.hi) / 2;
  const lo = Math.min(SPACE - span, Math.max(0, span > r.hi - r.lo ? mid - span / 2 : r.lo));
  return { lo, hi: lo + span };
}

/** Zoom by `factor` so that the address at `k` (0 to 1 along the scale) stays in place. */
export function zoomAt(r: Range, k: number, factor: number): Range {
  const at = r.lo + (r.hi - r.lo) * k;
  const span = Math.min(SPACE, Math.max(MIN_SPAN, (r.hi - r.lo) * factor));
  return clampRange({ lo: at - span * k, hi: at + span * (1 - k) });
}

/**
 * Between two ranges at `t`: the span changes by a constant factor per time,
 * about the one address that stays in place, so that a flight from 4 GiB into
 * a register block keeps an even pace.
 */
export function flight(a: Range, b: Range, t: number): Range {
  const [sa, sb] = [a.hi - a.lo, b.hi - b.lo];
  if (Math.abs(Math.log(sb / sa)) < 0.01) return { lo: a.lo + (b.lo - a.lo) * t, hi: a.hi + (b.hi - a.hi) * t };
  const span = sa * (sb / sa) ** t;
  const k = (span - sa) / (sb - sa);
  const lo = a.lo + (b.lo - a.lo) * k;
  return { lo, hi: lo + span };
}

/** Round addresses at least `px` apart on a scale of `height` px. */
export function ticks(r: Range, height: number, px: number): number[] {
  const step = 2 ** Math.max(2, Math.ceil(Math.log2(((r.hi - r.lo) / height) * px)));
  const out: number[] = [];
  for (let a = Math.ceil(r.lo / step) * step; a <= r.hi && a < SPACE; a += step) out.push(a);
  return out;
}

/** 0x02500400 as "0250 0400". */
export function address(a: number): string {
  const h = Math.floor(a).toString(16).toUpperCase().padStart(8, '0');
  return `${h.slice(0, 4)} ${h.slice(4)}`;
}

export interface Item {
  /** Wanted place of the label, px. */
  y: number;
  /** Higher ones stay when there is no room for all. */
  rank: number;
}

export interface Placed {
  index: number;
  /** Where the label stands, px. */
  row: number;
}

/**
 * Labels in address order, `gap` px apart, inside 0 to `height`, each as near
 * to its place as the others allow. Returns fewer when they do not all fit.
 */
export function placeLabels(items: readonly Item[], height: number, gap: number): Placed[] {
  const room = Math.max(1, Math.floor(height / gap));
  const keep = items
    .map((_, i) => i)
    .sort((a, b) => items[b]!.rank - items[a]!.rank || a - b)
    .slice(0, room)
    .sort((a, b) => items[a]!.y - items[b]!.y || a - b);
  // Pool labels that touch around their mean: the least total movement.
  const pools: { from: number; n: number; sum: number }[] = [];
  const half = gap / 2;
  const start = (p: { n: number; sum: number }) => Math.min(height - p.n * gap, Math.max(0, p.sum / p.n - (p.n * gap) / 2));
  keep.forEach((i, k) => {
    pools.push({ from: k, n: 1, sum: Math.min(height - half, Math.max(half, items[i]!.y)) });
    while (pools.length > 1) {
      const b = pools.at(-1)!;
      const a = pools.at(-2)!;
      if (start(a) + a.n * gap <= start(b)) break;
      pools.pop();
      a.sum += b.sum;
      a.n += b.n;
    }
  });
  return pools.flatMap((p) => Array.from({ length: p.n }, (_, j) => ({ index: keep[p.from + j]!, row: start(p) + j * gap + half })));
}
