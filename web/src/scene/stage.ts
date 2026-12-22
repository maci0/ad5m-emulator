// The three.js stage: printer, light, camera and the frame loop. It reads the
// printer only through the timeline built from a TwinBackend.
// SPDX-License-Identifier: GPL-2.0-or-later

import * as THREE from 'three';
import groundUrl from './model/ao-ground.png?url';
import { APART, LIFT, travel } from './explode';
import { boardTexture, chipTexture, doorText, headerText, headLabel, hotendText, plateText, ratingPlate, serviceLabel, supplyLabel } from './decals';
import { DIMS, KY, NOZZLE_Y, STEPS_PER_REV } from './dims';
import { makeEnvironment, type RoomLight } from './env';
import { makeSurface, patchLightChunks, PROBE, shared, type Surface } from './materials';
import { Belt, beltMaterial, CableChain, coreXyPath, LiveTube, makeZBelt, RibbonCable } from './motion';
import { Post, type PostSettings } from './post';
import { loadPrinter, type PrinterModel } from './printer';
import { makeDetailTextures } from './textures';

export interface MachineState {
  pos: readonly [number, number, number];
  steps: readonly [number, number, number, number];
  filamentMm: number;
  temp: { hotend: number; bed: number; chamber: number; ambient: number };
  fan: { part: number; heatbreak: number; chamber: number; internal: number; external: number; pcb: number };
  led: number;
  backlight: number;
  servoDeg: number;
  power: boolean;
  doorClosed: boolean;
  lidClosed: boolean;
}

const TAU = Math.PI * 2;

const UP = new THREE.Vector3(0, 1, 0);
const ROOM = {
  studio: { bg: 0xd3d7d6, floor: 0xc3c8c7, key: 2.6, fill: 0.8, env: 0.62, exposure: 0.92 },
  dark: { bg: 0x0a0b0e, floor: 0x15161a, key: 0.0, fill: 0.1, env: 1.6, exposure: 1.9 },
} as const;

/** A flat rectangle by the corner and the edges of its picture, in the axes of the mesh. */
interface Quad {
  mesh: THREE.Mesh;
  origin: THREE.Vector3;
  across: THREE.Vector3;
  down: THREE.Vector3;
}

function quad(mesh: THREE.Mesh): Quad {
  const g = mesh.geometry as THREE.BufferGeometry;
  const uv = g.getAttribute('uv');
  const at = (u: number, v: number) => {
    for (let i = 0; i < uv.count; i++) {
      if (Math.abs(uv.getX(i) - u) < 0.01 && Math.abs(uv.getY(i) - v) < 0.01) return new THREE.Vector3().fromBufferAttribute(g.getAttribute('position'), i);
    }
    throw new Error('The display of the model has no picture corner');
  };
  const origin = at(0, 0);
  return { mesh, origin, across: at(1, 0).sub(origin), down: at(0, 1).sub(origin) };
}

export class Stage {
  readonly renderer: THREE.WebGLRenderer;
  readonly scene = new THREE.Scene();
  readonly camera = new THREE.PerspectiveCamera(28, 1, 20, 9000);
  readonly post: Post;
  readonly printer = new THREE.Group();
  /** Moves with the bed; print geometry is added here in Klipper space. */
  readonly bedSpace = new THREE.Group();
  model!: PrinterModel;
  room: RoomLight = 'studio';
  explode = 0;
  /** Frames between updates of the chamber lamp's shadow. */
  shadowEvery = 1;
  private shadowTick = 0;
  /** Called with the chamber reflection map whenever it is renewed. */
  onProbe: ((map: THREE.Texture | null, gain: number) => void) | null = null;
  thermal = false;
  private envs = new Map<RoomLight, THREE.Texture>();
  private readonly key = new THREE.DirectionalLight(0xffffff, 2);
  private readonly rim = new THREE.DirectionalLight(0xdfe9ff, 0.8);
  readonly led = new THREE.SpotLight(0xfff7ea, 0, 1400, 1.28, 0.5, 2);
  private floor!: THREE.Mesh<THREE.BufferGeometry, THREE.ShaderMaterial>;
  private beltA!: Belt;
  private beltB!: Belt;
  private readonly zOffset = { value: 0 };
  private ribbon!: RibbonCable;
  /** Fixed wiring between parts; it has no exploded position. */
  private readonly loom: THREE.Object3D[] = [];
  private chain!: CableChain;
  private feed!: LiveTube;
  private readonly fanAngle: Record<string, number> = {};
  private readonly blur: Record<string, THREE.Mesh> = {};
  private probe: THREE.WebGLRenderTarget | null = null;
  private probeKey = '';
  private doorAngle = 0;
  private lidAngle = 0;
  private lastShadowKey = '';
  screenTexture!: THREE.DataTexture;
  private lcd!: Surface;
  private display!: Quad;
  private ledMat!: Surface;
  readonly state: MachineState = {
    pos: [0, 0, 60], steps: [0, 0, 0, 0], filamentMm: 0,
    temp: { hotend: 24, bed: 24, chamber: 24, ambient: 24 },
    fan: { part: 0, heatbreak: 0, chamber: 0, internal: 0, external: 0, pcb: 0 },
    led: 1, backlight: 1, servoDeg: 90, power: true, doorClosed: true, lidClosed: true,
  };

  constructor(readonly canvas: HTMLCanvasElement) {
    patchLightChunks();
    this.renderer = new THREE.WebGLRenderer({ canvas, antialias: false, powerPreference: 'high-performance', stencil: false });
    this.renderer.toneMapping = THREE.NoToneMapping;
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFShadowMap;
    this.renderer.shadowMap.autoUpdate = true;
    this.renderer.info.autoReset = false;
    this.post = new Post(this.renderer);
    this.scene.add(this.printer);
    this.key.position.set(-620, 1150, 760);
    this.key.target.position.set(0, 180, 0);
    this.key.castShadow = true;
    this.key.shadow.mapSize.set(2048, 2048);
    const c = this.key.shadow.camera;
    c.left = -520; c.right = 520; c.top = 560; c.bottom = -460; c.near = 300; c.far = 2600;
    this.key.shadow.bias = -0.0004;
    this.key.shadow.normalBias = 1.2;
    this.key.shadow.radius = 5;
    this.key.shadow.autoUpdate = false;
    this.key.shadow.needsUpdate = true;
    this.rim.position.set(700, 500, -900);
    this.led.position.set(0, 347, 172);
    this.led.target.position.set(0, 347 - 286, 172 - 200);
    this.led.castShadow = true;
    this.led.shadow.mapSize.set(1024, 1024);
    this.led.shadow.camera.near = 6;
    this.led.shadow.camera.far = 700;
    this.led.shadow.bias = -0.0012;
    this.led.shadow.normalBias = 0.7;
    this.led.shadow.radius = 5;
    this.led.shadow.autoUpdate = false;
    this.scene.add(this.key, this.key.target, this.rim, this.led, this.led.target);
  }

  async load(onProgress: (f: number) => void): Promise<void> {
    const gl = this.renderer;
    const aniso = Math.min(8, gl.capabilities.getMaxAnisotropy());
    const detail = makeDetailTextures(gl, aniso);
    shared.uSmudge.value = detail.smudge;
    this.envs.set('studio', makeEnvironment(gl, 'studio'));
    this.envs.set('dark', makeEnvironment(gl, 'dark'));
    await Promise.all([document.fonts.load('700 20px B612'), document.fonts.load('400 20px B612'), document.fonts.load('400 20px "B612 Mono"'), document.fonts.load('700 20px "B612 Mono"')]);
    this.model = await loadPrinter(detail, onProgress);
    this.printer.add(this.model.root);
    await this.makeFloor();
    this.dress();
    this.setRoom(this.room);
    await this.warm();
    this.applyState(0);
  }

  /** Compile every material for the HDR target without blocking the page. */
  async warm(): Promise<void> {
    this.renderer.setRenderTarget(this.post.target);
    const done = this.renderer.compileAsync(this.scene, this.camera);
    this.renderer.setRenderTarget(null);
    await done;
  }

  part(name: string): THREE.Object3D {
    const p = this.model.parts.get(name);
    if (!p) throw new Error(`Model part "${name}" is missing`);
    return p;
  }

  private async makeFloor(): Promise<void> {
    const ao = await new THREE.TextureLoader().loadAsync(groundUrl);
    const g = new THREE.CircleGeometry(7000, 64);
    g.rotateX(-Math.PI / 2);
    // Seamless paper sweep: the table fades into the background tone.
    const mat = new THREE.ShaderMaterial({
      uniforms: THREE.UniformsUtils.merge([
        THREE.UniformsLib.lights,
        { tAo: { value: null }, uFloor: { value: new THREE.Color() }, uBg: { value: new THREE.Color() }, uKey: { value: 1 }, uSpill: { value: 0 }, uThermal: { value: 0 } },
      ]),
      lights: true,
      vertexShader: `#include <common>
#include <shadowmap_pars_vertex>
varying vec3 vW;
void main(){
	vec3 transformedNormal = normalMatrix * vec3(0.,1.,0.);
	vec4 worldPosition = modelMatrix * vec4(position,1.);
	vec4 mvPosition = viewMatrix * worldPosition;
	#include <shadowmap_vertex>
	vW = worldPosition.xyz; gl_Position = projectionMatrix * mvPosition;
}`,
      fragmentShader: `#include <common>
#include <packing>
#include <lights_pars_begin>
#include <shadowmap_pars_fragment>
uniform sampler2D tAo; uniform vec3 uFloor, uBg; uniform float uKey, uSpill, uThermal; varying vec3 vW;
void main(){
	vec2 uv = vec2( vW.x, vW.z ) / 1400.0; float m = max( abs( uv.x ), abs( uv.y ) );
	float ao = mix( texture2D( tAo, vec2( uv.x + 0.5, 0.5 + uv.y ) ).r, 1.0, smoothstep( 0.36, 0.5, m ) );
	float sh = 1.0;
	#if NUM_DIR_LIGHT_SHADOWS > 0
	DirectionalLightShadow s = directionalLightShadows[ 0 ];
	sh = getShadow( directionalShadowMap[ 0 ], s.shadowMapSize, s.shadowIntensity, s.shadowBias, s.shadowRadius * 2.4, vDirectionalShadowCoord[ 0 ] );
	#endif
	float r = length( vW.xz );
	float light = mix( 0.62, 1.0, sh ) * uKey + ( 1.0 - uKey );
	vec3 c = uFloor * pow( ao, 1.35 ) * light;
	// Chamber light through the door reaches the table in front.
	vec2 d = vec2( vW.x / 260.0, ( vW.z - 330.0 ) / 190.0 );
	c += uFloor * vec3( 1.0, 0.94, 0.84 ) * uSpill * exp( - dot( d, d ) ) * step( 208.0, vW.z ) * smoothstep( 208.0, 260.0, vW.z );
	c = mix( c, uBg, smoothstep( 500.0, 2100.0, r ) );
	gl_FragColor = vec4( c, 1.0 );
	if ( uThermal > 0.5 ) gl_FragColor = vec4( ( 21.5 + 2.0 * ( 1.0 - ao ) ) / 300.0, 0., 0., 1. );
}`,
    });
    mat.uniforms['tAo']!.value = ao;
    mat.uniforms['uThermal'] = shared.uThermal;
    this.floor = new THREE.Mesh(g, mat);
    this.floor.receiveShadow = true;
    this.scene.add(this.floor);
  }

  private dress(): void {
    const M = this.model;
    const add = (part: string, mesh: THREE.Object3D, x: number, y: number, z: number, rx = 0, ry = 0) => {
      mesh.position.set(x, y, z);
      mesh.rotation.set(rx, ry, 0);
      this.part(part).add(mesh);
    };
    const T = DIMS.shell.tilt;
    const head = (z: number) => (z - DIMS.shell.stripZ) / Math.cos(T);
    add('header', headerText(), -104, head(412), 2.72);
    add('door', doorText(), 176, 37, 5.3);
    add('build_plate', plateText(), 0, 0.06, 90, -Math.PI / 2);
    add('th_front', headLabel(), 0, 50.6, 30.5);
    const mark = hotendText();
    mark.scale.setScalar(0.74);
    add('hotend', mark, 0, 22.4, 9.66);
    add('panel_rear', ratingPlate(), -116.5, 61, -(DIMS.shell.rear + 0.24), 0, Math.PI);
    add('panel_rear', serviceLabel(), -42, 51, -(DIMS.shell.rear + 0.24), 0, Math.PI);
    add('psu', supplyLabel(), 0, -72, -24.6, 0, Math.PI);
    M.root.traverse((o) => {
      if (!(o instanceof THREE.Mesh)) return;
      const s = o.material as Surface;
      if (s.name === 'chiptop') {
        const part = o.name.replace(/_top.*$/, '');
        const m = makeSurface('chiptop', M.textures, null);
        m.map = chipTexture(part);
        o.material = m;
        o.name = part;
      }
      if (s.name === 'pcbblack' || s.name === 'pcbgreen') {
        const black = s.name === 'pcbblack';
        const m = s;
        const g = o.geometry as THREE.BufferGeometry;
        g.computeBoundingBox();
        const b = g.boundingBox!;
        const p = g.getAttribute('position');
        const uv = g.getAttribute('uv') as THREE.BufferAttribute;
        // Board plane is local x/z in three.js space (y is the board normal).
        for (let i = 0; i < p.count; i++) uv.setXY(i, (p.getX(i) - b.min.x) / (b.max.x - b.min.x), 1 - (p.getZ(i) - b.min.z) / (b.max.z - b.min.z));
        m.map = black
          ? boardTexture(124, 134, '#0c0d0f', '#1c1f22', '#c9cbc7', 11)
          : boardTexture(52, 46, '#0c4a25', '#13713a', '#dfe5dd', 5);
        m.color.set(0xffffff);
      }
    });

    // Display: the glass carries the live framebuffer as emission.
    const W = 800;
    const H = 480;
    this.screenTexture = new THREE.DataTexture(new Uint8Array(W * H * 4), W, H, THREE.RGBAFormat);
    this.screenTexture.colorSpace = THREE.SRGBColorSpace;
    this.screenTexture.minFilter = THREE.LinearMipmapLinearFilter;
    this.screenTexture.magFilter = THREE.LinearFilter;
    this.screenTexture.generateMipmaps = true;
    this.screenTexture.anisotropy = 8;
    const lcdMesh = this.findMesh('lcd');
    this.display = quad(lcdMesh);
    this.lcd = makeSurface('screenglass', M.textures, null);
    this.lcd.emissive.set(0xffffff);
    this.lcd.emissiveMap = this.screenTexture;
    lcdMesh.material = this.lcd;
    this.ledMat = M.surfaces.get('led|')!;
    this.ledMat.emissive.set(0xfff1dc);

    const beltMat = () => beltMaterial(makeSurface('rubber', M.textures, null), { value: 0 });
    this.beltA = new Belt(coreXyPath(0, 0, false).length, DIMS.belt.zA, DIMS.belt.width, beltMat());
    this.beltB = new Belt(coreXyPath(0, 0, true).length, DIMS.belt.zB, DIMS.belt.width, beltMat());
    this.part('gantry_fixed').add(this.beltA.mesh, this.beltB.mesh);
    this.part('zdrive').add(makeZBelt(beltMaterial(makeSurface('rubber', M.textures, null), this.zOffset)).mesh);
    const ptfeMat = makeSurface('white', M.textures, null, { color: 0xf4f8fb, rough: 0.28, kind: 'polish', bump: 0.02 });
    ptfeMat.emissive.set(0x50585e);
    this.chain = new CableChain(M.linkGeometry, M.linkMaterial, ptfeMat, makeSurface('wire', M.textures, null));
    this.printer.add(this.chain.group);
    const fil = M.surfaces.get('filament|body') ?? makeSurface('filament', M.textures, null);
    this.feed = new LiveTube(48, 7, 0.875, fil);
    this.printer.add(this.feed.mesh);
    this.part('bed').add(this.bedSpace);
    for (const m of this.part('electronics').children) if (m instanceof THREE.Mesh) this.loom.push(m);
    this.ribbon = new RibbonCable(makeSurface('wire', M.textures, null, { color: 0x222225, rough: 0.3 }), 60, 196, -125.5, -118);
    this.printer.add(this.ribbon.mesh);

    // Motion blur discs replace fan blades above a few hundred rpm.
    const disc = (part: string, r: number, rIn: number, axis: 'x' | 'z', color: number, off: number) => {
      const g = new THREE.RingGeometry(rIn, r, 40, 1);
      const m = new THREE.Mesh(g, new THREE.MeshStandardMaterial({ color, roughness: 0.5, transparent: true, opacity: 0, side: THREE.DoubleSide, depthWrite: false, forceSinglePass: true }));
      if (axis === 'x') m.rotation.y = Math.PI / 2;
      m.position[axis] = off;
      m.renderOrder = 3;
      this.part(part).add(m);
      this.blur[part] = m;
    };
    disc('part_fan_rotor', 24, 14, 'z', 0x1b1b1d, 6);
    disc('chamber_rotor', 28, 16, 'x', 0x1b1b1d, 5);
    disc('hb_rotor', 11.6, 5.6, 'x', 0x1b1b1d, -3);
    disc('external_rotor', 22.6, 10.5, 'z', 0x1b1b1d, 5);
    disc('internal_rotor', 22.6, 10.5, 'z', 0x1b1b1d, 5);
    disc('psu_rotor', 26, 11, 'z', 0x1b1b1d, -4);
  }

  private findMesh(name: string): THREE.Mesh {
    let hit: THREE.Mesh | null = null;
    this.model.root.traverse((o) => {
      if (!hit && o instanceof THREE.Mesh && o.name === name) hit = o;
    });
    if (!hit) throw new Error(`Mesh "${name}" is missing`);
    return hit;
  }

  setRoom(room: RoomLight): void {
    this.room = room;
    const r = ROOM[room];
    this.scene.environment = this.envs.get(room) ?? null;
    this.scene.environmentIntensity = r.env;
    this.setBackground();
    this.key.intensity = r.key;
    this.rim.intensity = this.bay ? 3.2 : r.fill;
    this.post.exposure = r.exposure;
    const u = this.floor.material.uniforms;
    (u['uFloor']!.value as THREE.Color).set(r.floor);
    (u['uBg']!.value as THREE.Color).set(r.bg);
    u['uKey']!.value = room === 'studio' ? 0.9 : 0;
    this.probeKey = '';
  }

  /** The thermal view reads red as degrees / 300, also where an edge pixel averages part and backdrop. */
  private setBackground(): void {
    this.scene.background = this.thermal ? new THREE.Color(this.state.temp.ambient / 300, 0, 0) : new THREE.Color(ROOM[this.room].bg);
  }

  setThermal(on: boolean): void {
    this.thermal = on;
    this.setBackground();
    this.post.thermal = on;
    shared.uThermal.value = on ? 1 : 0;
    this.model.root.traverse((o) => {
      if (o.name === 'decal' || (o instanceof THREE.Mesh && (o.material as Surface).spec?.glass)) o.visible = !on;
    });
    for (const b of Object.values(this.blur)) b.visible = !on;
  }

  /** Where a ray through the view meets the display, 0 to 1 from its top left; null from behind. */
  onDisplay(ndcX: number, ndcY: number): { u: number; v: number; inside: boolean } | null {
    const { mesh, origin, across, down } = this.display;
    const from = mesh.worldToLocal(this.camera.position.clone());
    const dir = mesh.worldToLocal(new THREE.Vector3(ndcX, ndcY, 0.5).unproject(this.camera)).sub(from);
    // The picture is seen from the side its axes point away from.
    const normal = new THREE.Vector3().crossVectors(across, down);
    const facing = dir.dot(normal);
    if (facing <= 0) return null;
    const p = from.clone().addScaledVector(dir, origin.clone().sub(from).dot(normal) / facing).sub(origin);
    const u = p.dot(across) / across.lengthSq();
    const v = p.dot(down) / down.lengthSq();
    return { u, v, inside: u >= 0 && u < 1 && v >= 0 && v < 1 };
  }

  /** The corners of the display and one point on it, 0 to 1 across the view from its top left. */
  displayCorners(u: number, v: number): { corners: { x: number; y: number }[]; point: { x: number; y: number } } {
    const { mesh, origin, across, down } = this.display;
    const at = (a: number, b: number) => {
      const p = mesh.localToWorld(origin.clone().addScaledVector(across, a).addScaledVector(down, b)).project(this.camera);
      return { x: (p.x + 1) / 2, y: (1 - p.y) / 2 };
    };
    return { corners: [at(0, 0), at(1, 0), at(1, 1), at(0, 1)], point: at(u, v) };
  }

  uploadScreen(px: Uint8ClampedArray): void {
    (this.screenTexture.image.data as Uint8Array).set(px);
    this.screenTexture.needsUpdate = true;
  }

  /** Base position in Blender axes plus this part's exploded offset. */
  private place(name: string, x: number, y: number, z: number): void {
    const a = APART[name];
    const k = a ? travel(a.stage, this.explode) : 0;
    const [ex, ey, ez] = a?.by ?? [0, 0, 0];
    this.part(name).position.set(x + ex * k, z + ez * k, -(y + ey * k));
  }

  /** Move everything to the current machine state. dt is wall time. */
  applyState(dt: number): void {
    const s = this.state;
    const st = s.steps;
    const k = this.explode;
    // The head rests at the centre while the printer lies apart.
    const hold = 1 - travel(1, k);
    const x = s.pos[0] * hold;
    const y = s.pos[1] * hold;
    const z = s.pos[2];
    if (k > 0 || this.wasExploded) {
      for (const [name, a] of Object.entries(APART)) {
        const o = this.part(name);
        const r = o.userData['rest'] as THREE.Vector3;
        const t = travel(a.stage, k);
        o.position.set(r.x + a.by[0] * t, r.y + a.by[2] * t, r.z - a.by[1] * t);
        if (a.yaw) o.quaternion.setFromAxisAngle(UP, (a.yaw * Math.PI * t) / 180).multiply(o.userData['turn'] as THREE.Quaternion);
      }
      this.printer.position.y = LIFT * travel(0, k);
      this.bedSpace.position.y = APART['build_plate']!.by[2] * travel(1, k);
      const bare = k > 0.02;
      this.ribbon.mesh.visible = this.part('chain_mount').visible = !bare;
      this.loom.forEach((m) => (m.visible = !bare));
      this.wasExploded = k > 0;
      this.key.shadow.needsUpdate = true;
    }
    this.place('gantry', 0, KY + y + DIMS.xRod.dy, 0);
    this.place('toolhead', x, KY + y, NOZZLE_Y);
    this.place('bed', 0, KY, NOZZLE_Y - z);
    this.ribbon.update(NOZZLE_Y - z - 12);
    const a = (st[0] / STEPS_PER_REV) * TAU;
    const b = (st[1] / STEPS_PER_REV) * TAU;
    this.part('pulley_a').rotation.y = a;
    this.part('pulley_b').rotation.y = b;
    const r = DIMS.belt.r;
    const pa = (x + y) / r;
    const pb = (x - y) / r;
    this.part('idler_fa').rotation.y = pa;
    this.part('idler_ra').rotation.y = pa;
    this.part('idler_fb').rotation.y = pb;
    this.part('idler_rb').rotation.y = pb;
    this.part('idler_xla').rotation.y = -x / r;
    this.part('idler_xrb').rotation.y = -x / r;
    this.part('idler_xra').rotation.y = x / r;
    this.part('idler_xlb').rotation.y = x / r;
    this.beltA.update(coreXyPath(x, y, false));
    this.beltB.update(coreXyPath(x, y, true));
    const za = (st[2] / STEPS_PER_REV) * TAU;
    for (const n of ['zscrew_0', 'zscrew_1', 'zscrew_2', 'zmotor_pulley']) this.part(n).rotation.y = za;
    this.zOffset.value = (za * 9.55) % 200;
    this.part('e_shaft').rotation.z = (st[3] / STEPS_PER_REV) * TAU;
    this.part('e_gear_drive').rotation.z = -s.filamentMm / 5.6;
    this.part('e_gear_idle').rotation.z = s.filamentMm / 5.6 + Math.PI / 17;
    this.part('spool').rotation.z = -s.filamentMm / DIMS.spool.wind;
    this.part('servo_horn').rotation.y = ((s.servoDeg - 90) * Math.PI) / 180;

    const spin = (part: string, duty: number, rpm: number, axis: 'x' | 'z') => {
      const w = (duty * rpm * TAU) / 60;
      this.fanAngle[part] = ((this.fanAngle[part] ?? 0) + w * dt) % TAU;
      this.part(part).rotation[axis] = this.fanAngle[part]!;
      const d = this.blur[part];
      if (d) {
        const f = THREE.MathUtils.smoothstep(duty * rpm, 250, 1500);
        ((d.material as THREE.MeshStandardMaterial).opacity = f * 0.72);
      }
    };
    // Free-air speeds of fans this size; the duty comes from the twin.
    spin('part_fan_rotor', s.fan.part, 7000, 'z');
    spin('chamber_rotor', s.fan.chamber, 4200, 'x');
    spin('hb_rotor', s.fan.heatbreak, 9000, 'x');
    spin('external_rotor', s.fan.external, 5000, 'z');
    spin('internal_rotor', s.fan.internal, 5000, 'z');
    spin('psu_rotor', s.power ? 0.4 : 0, 3000, 'z');

    const ease = 1 - Math.exp(-dt * 5);
    this.doorAngle += ((s.doorClosed ? 0 : -1.95) - this.doorAngle) * ease;
    this.lidAngle += ((s.lidClosed ? 0 : -1.15) - this.lidAngle) * ease;
    this.part('door').rotation.y = this.doorAngle;
    this.part('lid').rotation.x = this.lidAngle;

    this.chain.update(x, y);
    this.part('cable_bracket').rotation.y = this.chain.lines.bracket;
    this.chain.group.visible = this.explode < 0.02;
    this.updateFeed();
    this.updateHeat();
    this.updateLight();
  }
  private wasExploded = false;

  private readonly feedPts = Array.from({ length: 6 }, () => new THREE.Vector3());
  private updateFeed(): void {
    const sp = DIMS.spool;
    const F = this.feedPts;
    const wob = ((this.state.filamentMm / (TAU * sp.wind)) % 1) * TAU;
    const oy = Math.sin(wob * 0.06) * 18;
    F[0]!.set(sp.x + sp.wind, sp.z - 12, -(sp.y + oy));
    F[1]!.set(sp.x + sp.wind, sp.z + 34, -(sp.y + oy * 0.8));
    F[2]!.set(sp.x + sp.wind - 14, sp.z + 76, -(sp.y - 5 + oy * 0.4));
    // Into the white inlet tube at the rear edge of the cover.
    F[3]!.set(177, 369, -222);
    F[4]!.set(162.5, 388, -219.8);
    F[5]!.set(158, 407, -215.6);
    this.feed.mesh.visible = this.explode < 0.02 && !this.bay;
    this.feed.update(F);
  }

  /** Give each surface the temperature the thermal view should show. */
  private updateHeat(): void {
    if (!this.thermal) return;
    const t = this.state.temp;
    const shell = t.ambient + (t.chamber - t.ambient) * 0.35;
    for (const [key, s] of this.model.surfaces) {
      const [name, ao] = key.split('|');
      let v = shell;
      let g = (t.chamber - t.ambient) * 0.2;
      if (ao === 'bed') {
        v = name === 'pei' || name === 'heater' ? t.bed : name === 'bedrim' ? t.chamber + (t.bed - t.chamber) * 0.55 : t.chamber + (t.bed - t.chamber) * 0.15;
        g = 0;
      } else if (ao === 'tool') {
        g = 0;
        v = t.chamber + 4;
        if (name === 'nozzle') v = t.hotend;
        else if (name === 'sock') v = t.chamber + (t.hotend - t.chamber) * 0.34;
        else if (name === 'copper') v = t.chamber + (t.hotend - t.chamber) * 0.12;
        else if (name === 'motor') v = t.chamber + 16;
      } else if (ao === 'elec') {
        v = t.ambient + (this.state.power ? (name === 'sink' || name === 'chip' || name === 'chiptop' ? 26 : 12) : 0);
      } else if (s.spec.inside) v = t.chamber;
      if (name === 'motor' && ao === 'body') v = t.chamber + 14;
      s.temp.value = v;
      s.grad.value = g;
    }
  }

  private updateLight(): void {
    const s = this.state;
    const L = s.power ? s.led : 0;
    // The bar is about 6 W of white LEDs; scale chosen by eye against photos.
    this.led.intensity = L * (this.room === 'dark' ? 190000 : 340000);
    this.ledMat.emissiveIntensity = L * 16;
    this.lcd.emissiveIntensity = s.power ? s.backlight * (this.room === 'studio' ? 1.05 : 0.7) : 0;
    shared.uLed.value = L;
    // Dark parts on a light table: the camera opens up when they lie apart.
    this.post.exposure = ROOM[this.room].exposure * (1 + 0.32 * travel(0, this.explode));
    this.floor.material.uniforms['uSpill']!.value = L * (this.room === 'dark' ? 1.5 : 0.05) * (1 + 0.8 * Math.min(1, -this.doorAngle));
    const sk = `${this.doorAngle.toFixed(2)}|${this.lidAngle.toFixed(2)}|${this.explode.toFixed(3)}`;
    if (sk !== this.lastShadowKey) {
      this.lastShadowKey = sk;
      this.key.shadow.needsUpdate = true;
    }
    const pk = `${this.room}|${Math.round(L * 12)}|${s.doorClosed}|${s.lidClosed}|${this.explode > 0.4}`;
    if (pk !== this.probeKey) {
      this.probeKey = pk;
      this.captureProbe();
    }
  }

  /**
   * Reflections and bounce light inside the chamber come from a cube map
   * rendered at its centre. It is refreshed when the lamp, door or room change.
   */
  private captureProbe(): void {
    const inside = [...this.model.surfaces.values()].filter((m) => m.spec.inside);
    const extra: Surface[] = [];
    this.printer.traverse((o) => {
      if (o instanceof THREE.Mesh) {
        const m = o.material as Surface;
        if (m.spec?.inside && !inside.includes(m) && !extra.includes(m)) extra.push(m);
      }
    });
    const all = [...inside, ...extra];
    if (this.explode > 0.4) {
      for (const m of all) {
        m.envMap = null;
        m.envMapIntensity = m.spec.envGain ?? 1;
      }
      shared.uProbe.value = 0;
      this.onProbe?.(null, 1);
      return;
    }
    const bed = this.part('bed');
    const tool = this.part('toolhead');
    const was = [bed.visible, tool.visible];
    tool.visible = false;
    bed.visible = false;
    const old = this.probe;
    const gen = new THREE.PMREMGenerator(this.renderer);
    const thermal = shared.uThermal.value;
    shared.uThermal.value = 0;
    for (const m of all) {
      if (!m.envMap) m.envMapIntensity = 0.12;
    }
    this.probe = gen.fromScene(this.scene, 0, 8, 6000, { size: 256, position: new THREE.Vector3(...PROBE.at) });
    shared.uThermal.value = thermal;
    gen.dispose();
    bed.visible = was[0]!;
    tool.visible = was[1]!;
    for (const m of all) {
      const first = !m.envMap;
      m.envMap = this.probe.texture;
      m.envMapIntensity = 1.25 * (m.spec.envGain ?? 1);
      if (first) m.needsUpdate = true;
    }
    shared.uProbe.value = 1;
    this.onProbe?.(this.probe.texture, 1.25);
    old?.dispose();
  }

  configure(p: PostSettings): void {
    this.post.configure(p);
  }

  resize(w: number, h: number, dpr: number): void {
    this.renderer.setPixelRatio(dpr);
    this.renderer.setSize(w, h, false);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    this.post.resize(Math.round(w * dpr), Math.round(h * dpr));
  }

  /** Take the rear panel and the spool off, or put them back. */
  openBay(on: boolean): void {
    this.bay = on;
    this.part('panel_rear').visible = this.part('spool_holder').visible = !on;
    // A work lamp behind the machine; the room light barely reaches there.
    this.rim.position.set(on ? -260 : 700, on ? 620 : 500, on ? -1100 : -900);
    this.key.shadow.needsUpdate = true;
    this.setRoom(this.room);
  }
  private bay = false;

  /** Renew the chamber reflections now, for example after a listener change. */
  renewProbe(): void {
    this.probeKey = '';
  }

  setFilament(hex: string): void {
    for (const [key, s] of this.model.surfaces) if (key.startsWith('filament|')) s.color.set(hex);
    (this.feed.mesh.material as Surface).color.set(hex);
  }

  render(time: number): void {
    if (this.shadowTick++ % this.shadowEvery === 0) this.led.shadow.needsUpdate = true;
    this.post.time = time;
    this.renderer.info.reset();
    this.post.render(this.scene, this.camera);
  }
}
