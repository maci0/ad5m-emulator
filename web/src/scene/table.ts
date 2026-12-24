// The table under the printer: a board of oak on four steel legs.
// SPDX-License-Identifier: GPL-2.0-or-later

import * as THREE from 'three';
import { RoundedBoxGeometry } from 'three/examples/jsm/geometries/RoundedBoxGeometry.js';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { DIMS } from './dims';
import { makeSurface, type Surface, type SurfaceTextures } from './materials';
import { plain } from './plain';

/** Millimetres. The top is at height 0, where the printer stands; `x`, `z` is the middle of the board. */
export const TABLE = { x: 0, z: -40, width: 1500, depth: 800, height: 740, thick: 30, leg: 40, inset: 60 } as const;

/** Side of the picture of the wood, mm, and of the baked contact shade around the printer. */
const WOOD = 1000;
const SHADE = 1400;

/** Board with rounded edges; the grain runs along it, also on the edges. */
export function board(): THREE.BufferGeometry {
  const { x, z, width, depth, thick } = TABLE;
  const g = new RoundedBoxGeometry(width, thick, depth, 3, 2.5);
  g.translate(x, -thick / 2, z);
  const p = g.getAttribute('position');
  const n = g.getAttribute('normal');
  const uv = new Float32Array(p.count * 2);
  const shade = new Float32Array(p.count * 2);
  for (let i = 0; i < p.count; i++) {
    const [px, py, pz] = [p.getX(i), p.getY(i), p.getZ(i)];
    const across = Math.abs(n.getZ(i)) > 0.8 ? pz + py : pz;
    uv.set([(Math.abs(n.getX(i)) > 0.8 ? px + py : px) / WOOD + 0.31, across / WOOD + 0.12], 2 * i);
    // Beside the picture its border goes on; edges and underside take that of a corner.
    shade.set(n.getY(i) > 0.5 ? [px / SHADE + 0.5, 0.5 + pz / SHADE] : [0, 0], 2 * i);
  }
  g.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
  g.setAttribute('aoUv', new THREE.BufferAttribute(shade, 2));
  return g;
}

/** Legs with feet, and the frame that carries the board. */
export function frame(): THREE.BufferGeometry {
  const { x, z, width, depth, thick, height, leg, inset } = TABLE;
  const parts: THREE.BufferGeometry[] = [];
  const box = (w: number, h: number, d: number, at: readonly [number, number, number], r = 3) => {
    const g = new RoundedBoxGeometry(w, h, d, 2, r);
    g.translate(...at);
    parts.push(g);
  };
  const [dx, dz] = [width / 2 - inset - leg / 2, depth / 2 - inset - leg / 2];
  for (const sx of [-1, 1]) for (const sz of [-1, 1]) {
    box(leg, height - thick - 8, leg, [x + sx * dx, -(height + thick - 8) / 2, z + sz * dz]);
    box(leg - 8, 8, leg - 8, [x + sx * dx, 4 - height, z + sz * dz], 1.5);
  }
  for (const s of [-1, 1]) {
    box(2 * dx - leg, 40, 20, [x, -thick - 20, z + s * dz]);
    box(20, 40, 2 * dz - leg, [x + s * dx, -thick - 20, z]);
  }
  const g = mergeGeometries(parts)!;
  const n = g.getAttribute('position').count;
  g.setAttribute('uv', new THREE.BufferAttribute(new Float32Array(2 * n), 2));
  g.setAttribute('aoUv', new THREE.BufferAttribute(new Float32Array(2 * n), 2));
  return g;
}

/** Pictures of light on the table, by the place in the world: mm from the middle to the sides, and along z. */
interface Field {
  half: number;
  from: number;
  depth: number;
  w: number;
  h: number;
}
/** From the front of the machine on. */
const LIT: Field = { half: 750, from: -DIMS.shell.front, depth: 160, w: 128, h: 32 };
/** The whole board. */
const SUN: Field = { half: 750, from: -440, depth: 800, w: 96, h: 54 };

function field(f: Field, value: (x: number, z: number) => number): Float32Array {
  const out = new Float32Array(f.w * f.h);
  for (let j = 0; j < f.h; j++) for (let i = 0; i < f.w; i++) out[j * f.w + i] = value(((i + 0.5) / f.w - 0.5) * 2 * f.half, f.from + ((j + 0.5) / f.h) * f.depth);
  return out;
}

/** Opening behind the door, mm, as DOORWAY in framing.ts. */
const DOOR = { x: 157, low: 50, high: 347 } as const;
/** The lamp as in stage.ts and LED_HALF in materials.ts: a bar that shines down and to the rear. */
const LAMP = { half: 108, y: 347, z: 172, down: 0.8195, back: 0.5731 } as const;
/** Light of the lamp itself against that of the lit chamber, by eye. */
const DIRECT = 0.55;

/**
 * What the open door gives to the table in front of it. The opening shines like
 * a white pane, 1 where it would fill the sky, and the lamp behind it adds its own.
 */
export function doorLight(): Float32Array {
  const n = 10;
  const area = ((2 * DOOR.x) / n) * ((DOOR.high - DOOR.low) / n);
  return field(LIT, (x, wz) => {
    const z = wz - LIT.from;
    let pane = 0;
    for (let a = 0; a < n; a++) for (let b = 0; b < n; b++) {
      const dx = ((a + 0.5) / n - 0.5) * 2 * DOOR.x - x;
      const y = DOOR.low + ((b + 0.5) / n) * (DOOR.high - DOOR.low);
      const q = dx * dx + y * y + z * z;
      pane += (y * z) / (q * q);
    }
    let bar = 0;
    const m = 24;
    for (let a = 0; a < m; a++) {
      const lx = ((a + 0.5) / m - 0.5) * 2 * LAMP.half;
      const [dx, dy, dz] = [x - lx, -LAMP.y, wz - LAMP.z];
      const k = (LIT.from - LAMP.z) / dz;
      const [px, py] = [lx + dx * k, LAMP.y + dy * k];
      if (Math.abs(px) > DOOR.x || py < DOOR.low || py > DOOR.high) continue;
      const d = Math.hypot(dx, dy, dz);
      bar += (Math.max(0, (LAMP.down * LAMP.y - LAMP.back * dz) / d) * (LAMP.y / d) * LAMP.y * LAMP.y) / (d * d);
    }
    return (pane * area) / Math.PI + (DIRECT * bar) / m;
  });
}

/** Machine and spool as boxes, mm: lower and upper corner. */
const S = DIMS.spool;
const BLOCKS = [
  [-DIMS.shell.x, 0, -DIMS.shell.rear, DIMS.shell.x, DIMS.shell.top, -DIMS.shell.front],
  [S.x - 0.8 * S.r, S.z - 0.8 * S.r, -S.y - S.width / 2, S.x + 0.8 * S.r, S.z + 0.8 * S.r, -DIMS.shell.rear],
] as const;

/** Whether a ray from (x, 0, z) meets a box. */
function meets(b: (typeof BLOCKS)[number], x: number, z: number, d: readonly [number, number, number]): boolean {
  let [near, far] = [0, Infinity];
  const o = [x, 0, z];
  for (let i = 0; i < 3; i++) {
    const [p, q] = [(b[i]! - o[i]!) / d[i]!, (b[i + 3]! - o[i]!) / d[i]!];
    near = Math.max(near, Math.min(p, q));
    far = Math.min(far, Math.max(p, q));
  }
  return near < far;
}

/** The window as seen from the table, degrees: from the front to the left, and up. */
const WINDOW = { az: [-95, -30], el: [14, 56] } as const;
/** Part of the light of the room on the table that comes from there, summed over the photograph. The rest comes from all sides. */
const SHARE = 0.62;

/** Share of the window that the machine leaves to a place on the table: a wide light has a soft shadow. */
export function windowLight(): Float32Array {
  const rays: [number, number, number][] = [];
  const [n, m] = [10, 6];
  for (let i = 0; i < n; i++) for (let j = 0; j < m; j++) {
    const az = THREE.MathUtils.degToRad(WINDOW.az[0] + ((i + 0.5) / n) * (WINDOW.az[1] - WINDOW.az[0]) + 0.01);
    const el = THREE.MathUtils.degToRad(WINDOW.el[0] + ((j + (i % 2 ? 0.25 : 0.75)) / m) * (WINDOW.el[1] - WINDOW.el[0]));
    rays.push([Math.sin(az) * Math.cos(el), Math.sin(el), Math.cos(az) * Math.cos(el)]);
  }
  const all = rays.reduce((sum, d) => sum + d[1], 0);
  return field(SUN, (x, z) => rays.reduce((sum, d) => sum + (BLOCKS.some((b) => meets(b, x, z, d)) ? 0 : d[1]), 0) / all);
}

/** The root of a field in 8 bits, so that dim places keep their steps. `full`: value of the brightest step. */
function picture(f: Field, values: Float32Array, full: number): THREE.DataTexture {
  const px = Uint8Array.from(values, (v) => Math.round(255 * Math.min(1, Math.sqrt(v / full))));
  const t = new THREE.DataTexture(px, f.w, f.h, THREE.RedFormat);
  t.magFilter = t.minFilter = THREE.LinearFilter;
  t.needsUpdate = true;
  return t;
}
const FULL = 0.8;

/** GLSL: value of such a picture at the place `vWP`. */
const read = (name: string, f: Field): string =>
  `squared( texture2D( ${name}, vec2( vWP.x / ${(2 * f.half).toFixed(1)} + 0.5, ( vWP.z - ${f.from.toFixed(1)} ) / ${f.depth.toFixed(1)} ) ).r )`;

export class Table {
  readonly group = new THREE.Group();
  /** Light that the chamber sends through the door, on a white surface that sees nothing else. */
  readonly glow = { value: new THREE.Color(0, 0, 0) };
  /** How much of the window the machine hides: less when it lies apart, or when the window is dim. */
  readonly casts = { value: 1 };
  readonly surfaces: readonly Surface[];

  /** `wood` is a photograph of the veneer, `shade` the baked contact shade of the printer. */
  constructor(textures: SurfaceTextures, wood: THREE.Texture, shade: THREE.Texture) {
    const top = makeSurface('oak', { ...textures, ao: new Map([['table', shade]]) }, 'table');
    top.map = wood;
    this.light(top);
    const steel = makeSurface('steel', textures, null);
    this.surfaces = [top, steel];
    for (const m of [new THREE.Mesh(board(), top), new THREE.Mesh(frame(), steel)]) {
      this.group.add(m);
    }
  }

  private light(m: Surface): void {
    const compile = m.onBeforeCompile;
    const key = m.customProgramCacheKey;
    const lit = { value: picture(LIT, doorLight(), FULL) };
    const sun = { value: picture(SUN, windowLight(), 1) };
    m.onBeforeCompile = (sh, gl) => {
      compile.call(m, sh, gl);
      Object.assign(sh.uniforms, { tLit: lit, tSun: sun, uGlow: this.glow, uCasts: this.casts });
      const swap = (at: string, by: string): void => {
        if (!sh.fragmentShader.includes(at)) throw new Error(`Shader of the table: "${at}" not found`);
        sh.fragmentShader = sh.fragmentShader.replaceAll(at, by);
      };
      swap('#include <common>', `#include <common>
uniform sampler2D tLit, tSun; uniform vec3 uGlow; uniform float uCasts;
float sunny = 1.;
float squared( float v ) { return v * v; }`);
      // The baked picture ends before the shade does.
      // Where the machine hides the window, the light of the room lacks its part. The power darkens the line at the feet.
      swap('texture2D( tAO, vAO ).r', `( mix( pow( texture2D( tAO, vAO ).r, 1.5 ), 1., smoothstep( 0.36, 0.5, max( abs( vWP.x ), abs( vWP.z ) ) / ${SHADE.toFixed(1)} ) ) * ( 1. - ${SHARE.toFixed(2)} * ( 1. - sunny ) ) )`);
      swap('#include <emissivemap_fragment>', `#include <emissivemap_fragment>
{
	float top = step( - 1., vWP.y );
	totalEmissiveRadiance += diffuseColor.rgb * uGlow * ( ${read('tLit', LIT)} * ${FULL.toFixed(2)} * top * step( ${LIT.from.toFixed(1)}, vWP.z ) );
	sunny = 1. - uCasts * top * ( 1. - ${read('tSun', SUN)} );
}`);
      // Its own pictures stand for the shadow of the main light, and for the lamp in the chamber.
      if (plain.on) swap('i == 0 ? uSunIn.x : uSunIn.y, in2 )', 'i == 0 ? uSunIn.x : uSunIn.y, in2 ) * ( i == 0 ? sunny : 1. )');
      else {
        swap('getDirectionalLightInfo( directionalLight, directLight );', 'getDirectionalLightInfo( directionalLight, directLight );\n\t\tdirectLight.color *= UNROLLED_LOOP_INDEX == 0 ? sunny : 1.;');
        swap('getSpotLightInfo( spotLight, geometryPosition, directLight );', 'getSpotLightInfo( spotLight, geometryPosition, directLight );\n\t\tdirectLight.color *= 0.;');
      }
    };
    m.customProgramCacheKey = () => `${key.call(m)}:table`;
  }
}
