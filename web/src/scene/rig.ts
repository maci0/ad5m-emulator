// Camera: authored views plus free orbit, zoom and pan by mouse, touch and
// keyboard. Views are given by what must fit in frame, so they work in any
// aspect ratio.
// SPDX-License-Identifier: GPL-2.0-or-later

import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { DIMS } from './dims';

export interface Shot {
  id: string;
  label: string;
  target: [number, number, number];
  /** Degrees: 0 is the front, 90 the right side; elevation above the table. */
  az: number;
  el: number;
  /** Width and height that must fit, mm. */
  w: number;
  h: number;
  explode?: number;
  /** The pane the view looks through. A view does not move the machine's own door or lid. */
  through?: 'door' | 'lid';
  /** Look into the electronics bay: the rear panel and spool are off. */
  bay?: boolean;
  /** Target and size follow the nozzle and the part. */
  follows?: boolean;
}

const KY = -DIMS.klipperY0;
const MAX_DISTANCE = 3600;
const FAR = 9000;

export const SHOTS: readonly Shot[] = [
  { id: 'printer', label: 'Printer', target: [0, 212, 0], az: -24, el: 9, w: 560, h: 600 },
  { id: 'print', label: 'Print', target: [0, 281, KY], az: -20, el: 12, w: 150, h: 112, through: 'door', follows: true },
  { id: 'screen', label: 'Screen', target: [79, 402, 196], az: 0, el: 12, w: 118, h: 80 },
  { id: 'gantry', label: 'Gantry', target: [0, 360, 0], az: -14, el: 58, w: 400, h: 330, through: 'lid' },
  { id: 'boards', label: 'Electronics', target: [-2, 196, -170], az: 187, el: 7, w: 420, h: 345, bay: true },
  { id: 'exploded', label: 'Exploded', target: [20, 520, 0], az: -32, el: 16, w: 1720, h: 1330, explode: 1 },
];

export class CameraRig {
  readonly controls: OrbitControls;
  private from = { pos: new THREE.Vector3(), target: new THREE.Vector3() };
  private to = { pos: new THREE.Vector3(), target: new THREE.Vector3() };
  private k = 1;
  current: Shot | null = null;
  onFree: (() => void) | null = null;
  /** Gives the current view its frame when that follows the machine; `dt` in s. */
  live: ((s: Shot, dt: number) => Shot) | null = null;

  constructor(readonly camera: THREE.PerspectiveCamera, dom: HTMLElement, private readonly still: () => boolean) {
    this.controls = new OrbitControls(camera, dom);
    const c = this.controls;
    c.enableDamping = !still();
    c.dampingFactor = 0.09;
    c.rotateSpeed = 0.7;
    c.zoomSpeed = 0.8;
    c.minDistance = 90;
    c.maxDistance = MAX_DISTANCE;
    c.maxPolarAngle = Math.PI * 0.53;
    c.zoomToCursor = true;
    c.addEventListener('start', () => this.free());
    dom.tabIndex = 0;
    dom.addEventListener('keydown', (e) => this.key(e));
  }

  private free(): void {
    this.k = 1;
    if (this.current) {
      this.current = null;
      this.onFree?.();
    }
  }

  private key(e: KeyboardEvent): void {
    const s = new THREE.Spherical().setFromVector3(this.camera.position.clone().sub(this.controls.target));
    const step = 0.09;
    if (e.shiftKey && e.key.startsWith('Arrow')) {
      const d = s.radius * 0.03;
      const right = new THREE.Vector3().setFromMatrixColumn(this.camera.matrix, 0);
      const up = new THREE.Vector3().setFromMatrixColumn(this.camera.matrix, 1);
      const m = right.multiplyScalar(e.key === 'ArrowLeft' ? -d : e.key === 'ArrowRight' ? d : 0).add(up.multiplyScalar(e.key === 'ArrowUp' ? d : e.key === 'ArrowDown' ? -d : 0));
      this.camera.position.add(m);
      this.controls.target.add(m);
    } else {
      if (e.key === 'ArrowLeft') s.theta -= step;
      else if (e.key === 'ArrowRight') s.theta += step;
      else if (e.key === 'ArrowUp') s.phi -= step;
      else if (e.key === 'ArrowDown') s.phi += step;
      else if (e.key === '+' || e.key === '=') s.radius *= 0.9;
      else if (e.key === '-') s.radius *= 1.1;
      else return;
      s.phi = Math.min(this.controls.maxPolarAngle, Math.max(0.05, s.phi));
      s.radius = Math.min(this.controls.maxDistance, Math.max(this.controls.minDistance, s.radius));
      this.camera.position.setFromSpherical(s).add(this.controls.target);
    }
    e.preventDefault();
    this.free();
  }

  private pose(s: Shot, pos: THREE.Vector3, target: THREE.Vector3): void {
    const t = Math.tan((this.camera.fov * Math.PI) / 360);
    const d = Math.max(s.h / 2 / t, s.w / 2 / (t * this.camera.aspect));
    const a = (s.az * Math.PI) / 180;
    const e = (s.el * Math.PI) / 180;
    // A tall, narrow window needs a longer distance to fit a wide view.
    this.controls.maxDistance = Math.max(MAX_DISTANCE, d * 1.15);
    this.camera.far = Math.max(FAR, d + 2600);
    target.set(...s.target);
    pos.set(Math.sin(a) * Math.cos(e), Math.sin(e), Math.cos(a) * Math.cos(e)).multiplyScalar(d).add(target);
  }

  go(s: Shot, instant = false): void {
    this.current = s;
    this.from.pos.copy(this.camera.position);
    this.from.target.copy(this.controls.target);
    this.pose(this.live?.(s, Infinity) ?? s, this.to.pos, this.to.target);
    this.k = instant || this.still() ? 1 : 0;
    if (this.k === 1) this.place(1);
  }

  /** Keep an authored view framed when the window changes shape. */
  reframe(): void {
    if (!this.current) return;
    this.pose(this.live?.(this.current, 0) ?? this.current, this.to.pos, this.to.target);
    if (this.k >= 1) this.place(1);
  }

  private place(k: number): void {
    // Move on an arc around the moving target instead of cutting through.
    const t = this.controls.target;
    if (k >= 1) {
      t.copy(this.to.target);
      this.camera.position.copy(this.to.pos);
      this.camera.lookAt(t);
      return;
    }
    t.lerpVectors(this.from.target, this.to.target, k);
    const a = new THREE.Spherical().setFromVector3(this.from.pos.clone().sub(this.from.target));
    const b = new THREE.Spherical().setFromVector3(this.to.pos.clone().sub(this.to.target));
    let dt = b.theta - a.theta;
    dt = Math.atan2(Math.sin(dt), Math.cos(dt));
    a.set(Math.exp(Math.log(a.radius) + (Math.log(b.radius) - Math.log(a.radius)) * k), a.phi + (b.phi - a.phi) * k, a.theta + dt * k);
    this.camera.position.setFromSpherical(a).add(t);
    this.camera.lookAt(t);
  }

  /** Turn and height in degrees, distance and target in mm. */
  where(): string {
    const c = this.controls;
    const deg = 180 / Math.PI;
    return [c.getAzimuthalAngle() * deg, 90 - c.getPolarAngle() * deg, c.getDistance(), ...c.target.toArray()].map((v) => v.toFixed(1)).join(',');
  }

  update(dt: number): void {
    if (this.current && this.live) {
      this.pose(this.live(this.current, dt), this.to.pos, this.to.target);
      if (this.k >= 1) this.place(1);
    }
    if (this.k < 1) {
      this.k = Math.min(1, this.k + dt / 1.5);
      const e = this.k * this.k * this.k * (this.k * (this.k * 6 - 15) + 10);
      this.place(e);
    } else if (!this.current || !this.live) this.controls.update(dt);
    // Keep the near plane as far out as the view allows; depth is precious.
    const d = this.camera.position.distanceTo(this.controls.target);
    this.camera.near = Math.min(60, Math.max(8, d * 0.06));
    this.camera.updateProjectionMatrix();
  }
}
