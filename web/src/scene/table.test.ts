// SPDX-License-Identifier: GPL-2.0-or-later
import { expect, test } from 'bun:test';
import * as THREE from 'three';
import { DIMS } from './dims';
import { makeSurface, type SurfaceTextures } from './materials';
import { board, doorLight, frame, TABLE, Table, windowLight } from './table';

test('the table has its size, stands on the floor and carries the printer', () => {
  const [b, f] = [board(), frame()];
  b.computeBoundingBox();
  f.computeBoundingBox();
  const [top, legs] = [b.boundingBox!, f.boundingBox!];
  expect(top.max.y).toBeCloseTo(0, 4);
  expect(top.max.x - top.min.x).toBeCloseTo(TABLE.width, 3);
  expect(top.max.z - top.min.z).toBeCloseTo(TABLE.depth, 3);
  expect(legs.min.y).toBeCloseTo(-TABLE.height, 3);
  expect(legs.max.y).toBeLessThanOrEqual(-TABLE.thick + 1e-3);
  // Room for the spool behind and an open door in front of the printer.
  expect(top.min.z).toBeLessThan(-DIMS.spool.y - DIMS.spool.width / 2 - 50);
  expect(top.max.z).toBeGreaterThan(-DIMS.shell.front + 100);
});

test('the shadow of the machine falls away from the window and has a soft edge', () => {
  const [w, h] = [96, 54];
  const v = windowLight();
  // Millimetres to the value there; the picture begins at -750 and -440.
  const at = (x: number, z: number) => v[Math.floor(((z + 440) / 800) * h) * w + Math.floor((x / 1500 + 0.5) * w)]!;
  expect(at(-600, 300)).toBeGreaterThan(0.99);
  expect(at(0, 0)).toBeLessThan(0.05);
  expect(at(260, -120)).toBeLessThan(0.2);
  expect(at(-300, 0)).toBeGreaterThan(at(300, 0));
  // From the dark to the light over more than a hand's width.
  const row = Array.from({ length: 100 }, (_, i) => at(210 + i * 5, -100));
  const partly = row.filter((k) => k > 0.1 && k < 0.9).length * 5;
  expect(partly).toBeGreaterThan(80);
});

test('the light from the door is alike on both sides and fades to them', () => {
  const [w, h] = [128, 32];
  const v = doorLight();
  for (let j = 0; j < h; j++) for (let i = 0; i < w / 2; i++) expect(v[j * w + i]!).toBeCloseTo(v[j * w + w - 1 - i]!, 3);
  const middle = v[16 * w + w / 2]!;
  expect(middle).toBeGreaterThan(0.1);
  expect(v[16 * w]!).toBeLessThan(middle / 5);
});

const none = (): THREE.Texture => new THREE.Texture();
const TEX: SurfaceTextures = { detail: {}, ao: new Map([['body', none()]]), sky: none() };
const fragment = (m: THREE.Material): string => {
  const sh = { uniforms: {}, vertexShader: THREE.ShaderLib.physical.vertexShader, fragmentShader: THREE.ShaderLib.physical.fragmentShader } as THREE.WebGLProgramParametersWithUniforms;
  m.onBeforeCompile(sh, {} as THREE.WebGLRenderer);
  return sh.fragmentShader;
};

test('the shadow takes the light of the room, not only the main light', () => {
  const top = new Table(TEX, none(), none()).surfaces[0]!;
  const ao = /float aoS = (.*);/.exec(fragment(top))?.[1] ?? '';
  const share = Number(/1\. - ([\d.]+) \* \( 1\. - sunny \)/.exec(ao)?.[1]);
  expect(share).toBeGreaterThan(0.4);
  expect(share).toBeLessThan(0.8);
});

test('the frame under the floor does not shine in the light of the chamber', () => {
  const src = fragment(makeSurface('frame', TEX, 'body'));
  expect(/ao \*= mix\( 1\.0, mix\( 0\.15, 1\.0, smoothstep\( 38\.0, 44\.0, vWP\.y \) \), uBoxed \* uProbe \)/.test(src)).toBe(true);
});
