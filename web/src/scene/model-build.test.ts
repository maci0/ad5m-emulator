// The packed model and its baked maps as the build script leaves them.
// SPDX-License-Identifier: GPL-2.0-or-later

import { expect, test } from 'bun:test';
import { inflateSync } from 'node:zlib';
import * as THREE from 'three';
import { loadPacked } from './model/packed';

const model = await loadPacked();
model.root.updateMatrixWorld(true);

function* triangles(root: THREE.Object3D): Generator<{ mesh: THREE.Mesh; at: [number, number, number]; v: [THREE.Vector3, THREE.Vector3, THREE.Vector3] }> {
  const meshes: THREE.Mesh[] = [];
  root.traverse((o) => {
    if (o instanceof THREE.Mesh) meshes.push(o);
  });
  for (const mesh of meshes) {
    const { index, attributes } = mesh.geometry as THREE.BufferGeometry;
    const p = attributes['position']!;
    for (let i = 0; i < index!.count; i += 3) {
      const at: [number, number, number] = [index!.getX(i), index!.getX(i + 1), index!.getX(i + 2)];
      const corner = (k: number) => new THREE.Vector3().fromBufferAttribute(p, k).applyMatrix4(mesh.matrixWorld);
      yield { mesh, at, v: [corner(at[0]), corner(at[1]), corner(at[2])] };
    }
  }
}

/** An 8 bit grey PNG, as pack.sh writes them. */
async function grey(name: string): Promise<{ size: number; at(x: number, y: number): number }> {
  const file = Buffer.from(await Bun.file(`${import.meta.dir}/model/${name}`).arrayBuffer());
  const size = file.readUInt32BE(16);
  if (file[24] !== 8 || file[25] !== 0) throw new Error(`${name} is not an 8 bit grey picture`);
  const parts: Buffer[] = [];
  for (let at = 8; at < file.length; at += file.readUInt32BE(at) + 12)
    if (file.toString('latin1', at + 4, at + 8) === 'IDAT') parts.push(file.subarray(at + 8, at + 8 + file.readUInt32BE(at)));
  const raw = inflateSync(Buffer.concat(parts));
  const px = new Uint8Array(size * file.readUInt32BE(20));
  for (let y = 0; y * size < px.length; y++) {
    const filter = raw[y * (size + 1)]!;
    for (let x = 0; x < size; x++) {
      const a = x > 0 ? px[y * size + x - 1]! : 0;
      const b = y > 0 ? px[(y - 1) * size + x]! : 0;
      const c = x > 0 && y > 0 ? px[(y - 1) * size + x - 1]! : 0;
      const [pa, pb, pc] = [Math.abs(b - c), Math.abs(a - c), Math.abs(a + b - 2 * c)];
      const paeth = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      px[y * size + x] = raw[y * (size + 1) + 1 + x]! + [0, a, b, (a + b) >> 1, paeth][filter]!;
    }
  }
  return { size, at: (x, y) => px[Math.min(size - 1, Math.max(0, y)) * size + Math.min(size - 1, Math.max(0, x))]! };
}

test('few triangles are so thin that a renderer gets their depth wrong', () => {
  // Such strips were drawn as single black and white pixels, some of them over parts in front.
  let [flat, thin] = [0, 0];
  for (const { v: [a, b, c] } of triangles(model.root)) {
    const longest = Math.max(a.distanceTo(b), b.distanceTo(c), c.distanceTo(a));
    const height = b.clone().sub(a).cross(c.clone().sub(a)).length() / longest;
    if (!(height > 0)) flat++;
    else if (height < 0.06 && longest > 20) thin++;
  }
  expect(flat).toBeLessThan(50);
  expect(thin).toBeLessThan(300);
});

test('no foreign shade reaches the long edges of the sheet on the build plate', async () => {
  // The bake of a neighbour once wrote its margin over an edge: a black smudge in the picture.
  // Nothing lies on the sheet there, unlike at the grip in front and the clips at the rear.
  const map = await grey('ao-bed.png');
  const black = new Set<string>();
  const looked = [0, 0];
  for (const { mesh, at, v } of triangles(model.part('build_plate'))) {
    const { attributes } = mesh.geometry as THREE.BufferGeometry;
    const [uv, n] = [attributes['uv1'], attributes['normal']!];
    if (!uv || (mesh.material as THREE.Material).name !== 'pei' || at.some((k) => n.getY(k) < 0.9)) continue;
    for (const [k, l] of [[0, 1], [1, 2], [2, 0]] as const) {
      if (Math.min(Math.abs(v[k].x), Math.abs(v[l].x)) < 115 || v[k].distanceTo(v[l]) < 100) continue;
      looked[v[k].x > 0 ? 1 : 0]!++;
      for (let t = 0.05; t < 0.95; t += 1 / 1000) {
        const [x, y] = [uv.getX(at[k]) * (1 - t) + uv.getX(at[l]) * t, uv.getY(at[k]) * (1 - t) + uv.getY(at[l]) * t].map((q) => Math.floor(q * map.size - 0.5)) as [number, number];
        const least = Math.min(map.at(x, y), map.at(x + 1, y), map.at(x, y + 1), map.at(x + 1, y + 1));
        if (least < 128) black.add(`${x},${y} ${least}`);
      }
    }
  }
  expect(Math.min(...looked)).toBeGreaterThan(0);
  expect([...black]).toEqual([]);
});
