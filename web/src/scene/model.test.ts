// The packed model against the tables that name its parts and surfaces.
// SPDX-License-Identifier: GPL-2.0-or-later

import { expect, test } from 'bun:test';
import { PLACES } from '../audio/engine';
import { APART, travel } from './explode';
import { linkedParts } from '../ui/map/blocks';
import { SURFACE_NAMES } from './materials';
import { MARKED, OUTSIDE } from './printer';

interface Gltf {
  materials: { name: string }[];
  nodes: { name?: string; mesh?: number; extras?: { n?: number } }[];
}

const buf = Buffer.from(await Bun.file(`${import.meta.dir}/model/printer.glb`).arrayBuffer());
const gltf = JSON.parse(buf.subarray(20, 20 + buf.readUInt32LE(12)).toString()) as Gltf;
const materials = new Set(gltf.materials.map((m) => m.name));

test('every surface survives merging and packing', () => {
  // Merged parts once lost all but their first material, and the packer
  // joined materials of equal preview colour.
  // The filament is drawn by spool.ts, the table by table.ts.
  expect([...materials, 'filament', 'oak', 'steel'].sort()).toEqual([...SURFACE_NAMES].sort());
});

test('every part of the exploded view exists', () => {
  const parts = new Set(gltf.nodes.filter((n) => n.extras?.n === 1).map((n) => n.name));
  expect(Object.keys(APART).filter((n) => !parts.has(n))).toEqual([]);
});

test('every part that makes a sound exists', () => {
  const parts = new Set(gltf.nodes.filter((n) => n.extras?.n === 1).map((n) => n.name));
  expect(PLACES.filter((n) => !parts.has(n))).toEqual([]);
});

test('every part the memory map points to can be marked', () => {
  const parts = new Set(gltf.nodes.filter((n) => n.extras?.n === 1 || MARKED.has(n.name ?? '')).map((n) => n.name));
  expect(linkedParts().filter((n) => !parts.has(n))).toEqual([]);
});

test('parts that stand in the room exist and take no light of the chamber', () => {
  const parts = new Set(gltf.nodes.filter((n) => n.extras?.n === 1 || MARKED.has(n.name ?? '')).map((n) => n.name));
  expect([...OUTSIDE].filter((n) => !parts.has(n) && n !== 'printer')).toEqual([]);
  // Behind the rear panel: the spool on its holder and the white inlet tube, which belongs to the whole.
  for (const n of ['spool_holder', 'spool', 'printer']) expect(OUTSIDE.has(n)).toBe(true);
});

test('parts move one way, the enclosure ahead of the inside', () => {
  for (const stage of [0, 1] as const) {
    let last = 0;
    for (let k = 0; k <= 1.0001; k += 0.05) {
      const t = travel(stage, k);
      expect(t).toBeGreaterThanOrEqual(last);
      last = t;
    }
    expect(travel(stage, 0)).toBe(0);
    expect(travel(stage, 1)).toBe(1);
  }
  expect(travel(0, 0.4)).toBeGreaterThan(travel(1, 0.4));
});
