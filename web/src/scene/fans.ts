// The fans of the picture. At its true speed a rotor would stand still, creep
// backwards or flicker, because it turns by whole blades between two pictures.
// So a running fan turns slowly enough to be followed, and a disc with faint
// streaks takes the place of its blades, as the eye sees them.
// SPDX-License-Identifier: GPL-2.0-or-later

import * as THREE from 'three';
import { Ad5mFault } from '../twin/layout.gen';
import type { TwinSnapshot } from '../twin/backend';
import { FAN_RPM } from './dims';
import { followPlain } from './plain';
import type { InView } from './inview';
import { type FanName, INERTIA, spin } from './rotor';

export type FanDuty = Readonly<Record<FanName, number>>;

interface FanSpec {
  part: string;
  axis: 'x' | 'z';
  /** Direction about the axis: air goes to the heat sink, out of the rear and up the duct of the chamber blower; blades of a drum lean forwards. */
  turn: 1 | -1;
  /** As in build_printer.py: blades, radius of the hub, ring of the blades and where on the axis it is seen, mm. */
  blades: number;
  hub: number;
  ring: readonly [number, number];
  at: number;
  /** Depth of a drum of blades, whose inner wall is seen as well. */
  drum?: number;
}

export const FANS: Readonly<Record<FanName, FanSpec>> = {
  part: { part: 'part_fan_rotor', axis: 'z', turn: -1, blades: 38, hub: 12.6, ring: [18.4, 24], at: 6, drum: 12.9 },
  chamber: { part: 'chamber_rotor', axis: 'x', turn: 1, blades: 40, hub: 27, ring: [29.8, 39], at: 4, drum: 8.6 },
  heatbreak: { part: 'hb_rotor', axis: 'x', turn: -1, blades: 7, hub: 5.6, ring: [5.6, 11.6], at: 0 },
  external: { part: 'external_rotor', axis: 'z', turn: 1, blades: 5, hub: 12.9, ring: [12.9, 22.6], at: 0 },
  internal: { part: 'internal_rotor', axis: 'z', turn: 1, blades: 5, hub: 12.9, ring: [12.9, 22.6], at: 0 },
  supply: { part: 'psu_rotor', axis: 'z', turn: 1, blades: 9, hub: 11, ring: [11, 26], at: 0 },
};

/** How fast each fan is to turn, 0 to 1. That of the supply was heard at its full speed with the heaters off. The duty of the board says nothing about a fan that a fault holds. */
export function fanDuty(s: Pick<TwinSnapshot, 'fan' | 'faults'>, power: boolean): FanDuty {
  const { part, chamber, internal, external } = s.fan;
  const heatbreak = (s.faults & Ad5mFault.AD5M_FAULT_FAN_HEATBREAK_DEAD) !== 0 ? 0 : s.fan.heatbreak;
  return { part, chamber, heatbreak, internal, external, supply: Number(power) };
}

/** Most the picture shows: blades that pass a point in a second, and share of the gap between two in one picture. */
const PASS = 6;
const STEP = 0.25;
/** Longest step in which a speed is followed, seconds. */
const SPIN_S = 0.02;

/** Turn between two pictures `dt` seconds apart, radians. */
export function turnOf(rpm: number, blades: number, dt: number): number {
  const gap = (2 * Math.PI) / blades;
  return Math.min(((rpm * 2 * Math.PI) / 60) * dt, PASS * gap * dt, STEP * gap);
}

/** How far the disc has taken the place of the blades. */
export const blurOf = (rpm: number): number => THREE.MathUtils.smoothstep(rpm, 60, 300);

/** Brightness and cover around the disc: uneven, so that its turning shows. */
function streaks(): THREE.DataTexture {
  const n = 256;
  const d = new Uint8Array(n * 4);
  for (let i = 0; i < n; i++) {
    const a = (i / n) * 2 * Math.PI;
    const s = 0.5 + 0.22 * Math.sin(3 * a) + 0.16 * Math.sin(5 * a + 1) + 0.12 * Math.sin(11 * a + 2);
    d.fill(Math.round(40 + 215 * s), i * 4, i * 4 + 3);
    d[i * 4 + 3] = Math.round(205 + 50 * s);
  }
  const t = new THREE.DataTexture(d, n, 1);
  t.wrapS = THREE.RepeatWrapping;
  t.magFilter = t.minFilter = THREE.LinearFilter;
  t.needsUpdate = true;
  return t;
}

/** Split off the triangles that reach beyond `r` from the axis. */
export function blades(g: THREE.BufferGeometry, axis: 'x' | 'z', r: number): [hub: THREE.BufferGeometry, blades: THREE.BufferGeometry] {
  const p = g.getAttribute('position');
  const count = g.index?.count ?? p.count;
  const parts: [number[], number[]] = [[], []];
  for (let i = 0; i < count; i += 3) {
    const v = [i, i + 1, i + 2].map((k) => g.index?.getX(k) ?? k);
    const far = Math.max(...v.map((k) => Math.hypot(axis === 'x' ? p.getZ(k) : p.getX(k), p.getY(k))));
    parts[far > r ? 1 : 0].push(...v);
  }
  return parts.map((index) => {
    const o = new THREE.BufferGeometry();
    for (const [name, a] of Object.entries(g.attributes)) o.setAttribute(name, a);
    return o.setIndex(index);
  }) as [THREE.BufferGeometry, THREE.BufferGeometry];
}

class Fan {
  private readonly blades: THREE.Mesh[] = [];
  private readonly blur = new THREE.Group();
  private readonly haze: THREE.MeshStandardMaterial;
  speed = 0;
  private angle = 0;

  constructor(private readonly spec: FanSpec, private readonly name: FanName, private readonly rotor: THREE.Object3D, map: THREE.Texture) {
    for (const o of [...rotor.children]) {
      if (!(o instanceof THREE.Mesh)) continue;
      const [hub, outer] = blades(o.geometry as THREE.BufferGeometry, spec.axis, spec.hub * 1.01);
      const b = o.clone() as THREE.Mesh;
      o.geometry = hub;
      b.geometry = outer;
      rotor.add(b);
      this.blades.push(b);
    }
    const g = new THREE.RingGeometry(spec.ring[0], spec.ring[1], 48, 1);
    const p = g.getAttribute('position');
    const uv = g.getAttribute('uv');
    // The last corner of each ring closes the turn.
    for (let i = 0; i < p.count; i++) uv.setXY(i, (i % 49) / 48, 0.5);
    this.haze = followPlain(new THREE.MeshStandardMaterial({ color: 0x55555a, map, roughness: 0.6, transparent: true, opacity: 0, side: THREE.DoubleSide, depthWrite: false, forceSinglePass: true }));
    const disc = new THREE.Mesh(g, this.haze);
    disc.position.z = spec.at;
    this.blur.add(disc);
    if (spec.drum !== undefined) {
      const wall = new THREE.Mesh(new THREE.CylinderGeometry(spec.ring[0], spec.ring[0], spec.drum, 48, 1, true).rotateX(Math.PI / 2), this.haze);
      this.blur.add(wall);
    }
    for (const o of this.blur.children) o.renderOrder = 3;
    if (spec.axis === 'x') this.blur.rotation.y = Math.PI / 2;
    rotor.add(this.blur);
  }

  /** Bring the speed `dt` seconds on; the rotor stays where it was drawn. */
  follow(duty: number, dt: number): void {
    const n = Math.ceil(Math.min(dt, 5) / SPIN_S);
    for (let i = 0; i < n; i++) this.speed = spin(this.speed, duty, INERTIA[this.name], Math.min(dt, 5) / n);
  }

  update(duty: number, dt: number): void {
    this.follow(duty, dt);
    this.angle = (this.angle + turnOf(this.rpm, this.spec.blades, dt)) % (2 * Math.PI);
    this.rotor.rotation[this.spec.axis] = this.spec.turn * this.angle;
  }

  private get rpm(): number {
    return this.speed * FAN_RPM[this.name];
  }

  show(thermal: boolean): void {
    const f = thermal ? 0 : blurOf(this.rpm);
    this.blur.visible = f > 0;
    this.haze.opacity = f * 0.85;
    for (const b of this.blades) b.visible = f < 0.99;
  }

  /** Which of its meshes the next picture shows: blades that stand or turn, blades and disc, or the disc alone. */
  get look(): number {
    const f = blurOf(this.rpm);
    return this.speed === 0 ? 0 : f === 0 ? 1 : f < 0.99 ? 2 : 3;
  }

  /** Have the picture tell whether the rotor is in it. */
  watch(view: InView<FanName>): void {
    this.rotor.traverse((o) => {
      if (!(o instanceof THREE.Mesh)) return;
      // After all that may hide it, before the decals. The disc is transparent and comes later anyway.
      if (o.renderOrder === 0) o.renderOrder = 1.5;
      view.watch(o, this.name);
    });
  }
}

export class Fans {
  private readonly all: readonly (readonly [FanName, Fan])[];

  constructor(part: (name: string) => THREE.Object3D) {
    const map = streaks();
    this.all = (Object.keys(FANS) as FanName[]).map((n) => [n, new Fan(FANS[n], n, part(FANS[n].part), map)] as const);
  }

  /** Tell `view` what belongs to each fan. */
  watch(view: InView<FanName>): void {
    for (const [, fan] of this.all) fan.watch(view);
  }

  /** Those that turn now. */
  get turning(): FanName[] {
    return this.all.filter(([, fan]) => fan.speed > 0).map(([name]) => name);
  }

  /** Changes when a fan starts, stops or trades its blades for the disc. */
  get looks(): number[] {
    return this.all.map(([, fan]) => fan.look);
  }

  /** `dt` seconds pass without a picture. */
  rest(duty: FanDuty, dt: number): void {
    for (const [name, fan] of this.all) fan.follow(duty[name], dt);
  }

  /** `dt` is 0 while the clock of the machine stands: then the fans stand as well. */
  update(duty: FanDuty, dt: number, thermal: boolean): void {
    for (const [name, fan] of this.all) {
      fan.update(duty[name], dt);
      fan.show(thermal);
    }
  }
}
