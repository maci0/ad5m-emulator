#!/usr/bin/env bun
// Draws folded stacks, one "outer;inner COUNT" a line as wasm/test/profile.ts
// --save writes them, as a flamegraph: one SVG without a script.
//
// Usage: bun tools/bench/flame.ts STACKS OUT.svg [--against BASE]
//   --against  colours a frame by the change of its share against BASE: red has
//              grown, blue has shrunk. The widths are those of STACKS.
// Generated blocks count as one frame per guest CPU, or thousands would be too
// narrow to see. What is below 0.1 % is left out.
// SPDX-License-Identifier: GPL-2.0-or-later
import { readFileSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';

const WIDTH = 1400;
const ROW = 17;
const MIN_SHARE = 0.001;

export interface Frame { name: string; count: number; self: number; children: Map<string, Frame> }

const frame = (name: string): Frame => ({ name, count: 0, self: 0, children: new Map() });

/** The tree of `text`. Throws with the line that is no stack. */
export function readFolded(text: string): Frame {
  const root = frame('all');
  for (const [i, line] of text.split('\n').entries()) {
    if (line === '') continue;
    const m = /^(.+) (\d+)$/.exec(line);
    if (!m) throw new Error(`line ${i + 1}: no "STACK COUNT"`);
    const count = Number(m[2]);
    root.count += count;
    let at = root;
    for (const raw of m[1]!.split(';')) {
      const name = raw.replace(/^tb(loop)?_[0-9a-f]+_([0-9a-f]+)_.*/, (_, _loop, a: string) => (Number.parseInt(a, 16) < 0x8000000 ? 'blocks of the A7 cores' : 'blocks of the controllers'));
      let next = at.children.get(name);
      if (!next) {
        next = frame(name);
        at.children.set(name, next);
      }
      next.count += count;
      at = next;
    }
    at.self += count;
  }
  if (root.count === 0) throw new Error('no stacks');
  return root;
}

const escapeXml = (s: string): string => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
const percent = (x: number): string => `${(x * 100).toFixed(1)} %`;

/** A colour that stays the same for a name, or that of a change of the share. */
function color(name: string, change: number | null): string {
  if (change !== null) {
    const strength = Math.min(1, Math.abs(change) / 0.03);
    return Math.abs(change) < 0.001 ? '#e4e4e4' : `hsl(${change > 0 ? 8 : 214} 75% ${(88 - 33 * strength).toFixed(0)}%)`;
  }
  let hash = 0;
  for (const c of name) hash = (hash * 31 + c.charCodeAt(0)) % 997;
  return `hsl(${18 + hash % 32} 80% ${66 + hash % 13}%)`;
}

export function flameSvg(root: Frame, title: string, base: Frame | null = null): string {
  const boxes: string[] = [];
  let deepest = 0;
  const draw = (f: Frame, was: Frame | undefined, x: number, depth: number): void => {
    const share = f.count / root.count;
    if (share < MIN_SHARE) return;
    deepest = Math.max(deepest, depth);
    const w = share * WIDTH;
    const change = base ? share - (was?.count ?? 0) / base.count : null;
    const y = 30 + depth * ROW;
    const tip = `${f.name}: ${percent(share)}, itself ${percent(f.self / root.count)}, ${f.count} samples${change === null ? '' : `, ${change >= 0 ? '+' : ''}${(change * 100).toFixed(1)} points`}`;
    const letters = Math.floor((w - 6) / 6.6);
    const label = f.name.length <= letters ? f.name : letters > 3 ? `${f.name.slice(0, letters - 2)}..` : '';
    boxes.push(`<g><title>${escapeXml(tip)}</title><rect x="${x.toFixed(1)}" y="${y}" width="${Math.max(0.5, w - 0.5).toFixed(1)}" height="${ROW - 1}" fill="${color(f.name, change)}"/>${label ? `<text x="${(x + 3).toFixed(1)}" y="${y + 12}">${escapeXml(label)}</text>` : ''}</g>`);
    let at = x;
    for (const c of [...f.children.values()].sort((a, b) => b.count - a.count || (a.name < b.name ? -1 : 1))) {
      draw(c, was?.children.get(c.name), at, depth + 1);
      at += c.count / root.count * WIDTH;
    }
  };
  draw(root, base ?? undefined, 0, 0);
  const height = 40 + (deepest + 1) * ROW;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${WIDTH} ${height}" font-family="monospace" font-size="11"><rect width="${WIDTH}" height="${height}" fill="#fff"/><text x="4" y="18" font-size="13">${escapeXml(title)}</text>\n${boxes.join('\n')}\n</svg>\n`;
}

if (import.meta.main) {
  const { values: v, positionals: [stacks, out] } = parseArgs({ allowPositionals: true, options: { against: { type: 'string' } } });
  if (!stacks || !out) {
    console.error('usage: bun tools/bench/flame.ts STACKS OUT.svg [--against BASE]');
    process.exit(2);
  }
  const root = readFolded(readFileSync(stacks, 'utf8'));
  const base = v.against ? readFolded(readFileSync(v.against, 'utf8')) : null;
  writeFileSync(out, flameSvg(root, `${stacks}, ${root.count} samples${v.against ? `, colours against ${v.against}` : ''}. Point at a frame for its numbers.`, base));
}
