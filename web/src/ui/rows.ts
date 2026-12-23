// Two rows of names on one side of the parts, each name with a line to its part.
// The lines of the outer row pass between the names of the inner one.
// SPDX-License-Identifier: GPL-2.0-or-later

/** Height that one name takes, px. */
export const GAP = 25;
/** Between names, and from a line to a name, px. */
const APART = 6;
/** Kept free at both ends of a row, px. */
const EDGE = 8;
/** Names change rows only for a layout that is better by this much, px. */
const STAY = 12;

export interface Tag {
  /** The part in the view, px. */
  x: number;
  y: number;
  width: number;
  /** In the row away from the parts; kept from one call to the next. */
  outer: boolean;
}

export interface Place {
  /** Left edge of the name. */
  x: number;
  /** Where its line starts. */
  start: number;
}

const clamp = (v: number, lo: number, hi: number): number => Math.max(lo, Math.min(hi, v));

/** Something in a row: a name, or a line passing through it, which cannot move. */
interface Item {
  /** Sorts the row. */
  key: number;
  at: number;
  size: number;
  tag: number;
}

/** Places for one choice of rows, and how bad they are, px. */
function lay(tags: readonly Tag[], outer: (i: number) => boolean, w: number, near: number, far: number): { places: Place[]; cost: number } {
  const dir = Math.sign(near - far);
  const places: Place[] = tags.map(() => ({ x: 0, start: 0 }));
  let cost = 0;
  const row = (mine: boolean, walls: readonly Item[]): void => {
    const items: Item[] = [...walls];
    tags.forEach((t, tag) => {
      if (outer(tag) === mine) items.push({ key: t.x, at: clamp(t.x - t.width / 2, EDGE, w - EDGE - t.width), size: t.width, tag });
    });
    items.sort((a, b) => a.key - b.key);
    let end = EDGE - APART;
    for (const i of items) {
      if (i.tag >= 0) i.at = Math.max(i.at, end + APART);
      end = i.at + i.size;
    }
    let next = w - EDGE + APART;
    for (const i of items.reverse()) {
      if (i.tag >= 0) i.at = Math.min(i.at, next - APART - i.size);
      next = i.at;
    }
    for (const i of items) {
      const t = tags[i.tag];
      if (!t) continue;
      const start = clamp(t.x, i.at + APART, i.at + i.size - APART);
      places[i.tag] = { x: i.at, start };
      cost += Math.abs(start - t.x) + 10 * Math.max(0, EDGE - i.at);
      for (const o of walls) cost += 5 * Math.max(0, APART - Math.max(o.at - i.at - i.size, i.at - o.at - o.size));
    }
  };
  /** Where the line of an outer name is at the height `y`. */
  const lineAt = (i: number, y: number): number => {
    const from = far + (dir * GAP) / 2;
    const t = tags[i]!;
    const s = places[i]!.start;
    return s + (t.x - s) * clamp((y - from) / (t.y - from || 1), 0, 1);
  };
  row(true, []);
  const walls: Item[] = [];
  tags.forEach((_, i) => {
    if (!outer(i)) return;
    const [a, b] = [lineAt(i, near - GAP / 2), lineAt(i, near + GAP / 2)];
    walls.push({ key: (a + b) / 2, at: Math.min(a, b), size: Math.abs(a - b), tag: -1 });
  });
  row(false, walls);
  // Lines that cross.
  tags.forEach((a, i) => {
    if (outer(i)) return;
    tags.forEach((b, j) => {
      if (!outer(j)) return;
      const from = near + (dir * GAP) / 2;
      const y = (a.y - b.y) * dir < 0 ? a.y : b.y;
      const s = places[i]!.start;
      const ax = s + (a.x - s) * clamp((y - from) / (a.y - from || 1), 0, 1);
      if ((s - lineAt(j, from)) * (ax - lineAt(j, y)) < 0) cost += 20;
    });
  });
  return { places, cost };
}

/**
 * Places for `tags` in a view `w` wide; `near` and `far` are the middles of the
 * inner and the outer row. Sets `outer` of each tag.
 */
export function inRows(tags: readonly Tag[], w: number, near: number, far: number): Place[] {
  const now = lay(tags, (i) => tags[i]!.outer, w, near, far);
  if (now.cost <= STAY) return now.places;
  let best = now;
  let rows = -1;
  for (let m = 0; m < 1 << tags.length; m++) {
    const l = lay(tags, (i) => ((m >> i) & 1) === 1, w, near, far);
    if (l.cost < best.cost && l.cost < now.cost - STAY) [best, rows] = [l, m];
  }
  if (rows >= 0) tags.forEach((t, i) => (t.outer = ((rows >> i) & 1) === 1));
  return best.places;
}
