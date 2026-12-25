// The three.js stage: printer, light, camera and the frame loop. It reads the
// printer only through the timeline built from a TwinBackend.
// SPDX-License-Identifier: GPL-2.0-or-later

import * as THREE from 'three';
import groundUrl from './model/ao-ground.png?url';
import photoUrl from './room/brown-photostudio-02.webp?url';
import firstUrl from './room/first.webp?inline';
import woodUrl from './room/silver-oak-veneer-01.webp?url';
import { type FanDuty, Fans } from './fans';
import { APART, apartBy, LIFT, travel } from './explode';
import { InView } from './inview';
import type { FanName } from './rotor';
import { boardTexture, chipTexture, doorText, powerMark, headerText, headLabel, hotendText, plateText, ratingPlate, spoolLabel, supplyLabel } from './decals';
import { ChamberCamera, PICTURE, PLAIN_LOOK } from './chamber';
import { DIMS, GLOW_FROM, KY, NOZZLE_Y } from './dims';
import { turns } from './drive';
import { makeEnvironment, type Place, type RoomLight } from './env';
import { PartMarks } from './marks';
import { makeSurface, PANE_FILTER, type PaneFilter, patchLightChunks, PROBE, shared, type Surface, type SurfaceTextures } from './materials';
import { Belt, beltMaterial, CableChain, coreXyPath, makeZBelt, RibbonCable } from './motion';
import { Post, type PostSettings } from './post';
import { loadMap, loadPrinter, type PrinterModel } from './printer';
import { plain, setPlainLight } from './plain';
import { looseSensor } from './sensor';
import { Spool } from './spool';
import { Room } from './room';
import { usbStick } from './stick';
import { Table } from './table';
import { makeDetailTextures } from './textures';

export interface MachineState {
  pos: readonly [number, number, number];
  steps: readonly [number, number, number, number];
  filamentMm: number;
  temp: { hotend: number; bed: number; chamber: number; ambient: number };
  fan: FanDuty;
  led: number;
  backlight: number;
  servoDeg: number;
  /** Motors A, B, Z, E that lose steps, as bits, and the step rate of each. */
  stalled: number;
  stepHz: readonly [number, number, number, number];
  /** Filament reaches the sensor at the inlet. */
  filament: boolean;
  /** A temperature sensor hangs beside its part. */
  hotendSensorLoose: boolean;
  bedSensorLoose: boolean;
  usbStick: boolean;
  power: boolean;
  /** The power button is held down. */
  powerButton: boolean;
  doorClosed: boolean;
  lidClosed: boolean;
}

/** Table and room behind it in the thermal view, °C. One value: the table has no visible end. A guess. */
const ROOM_C = 21.5;
/** Upper ends of the thermal view's range, °C. */
const HEAT_ENDS = [60, 80, 120, 180, 240, 300, 400, 600] as const;
/** The power button in the axes of the header, mm, as in model/build_printer.py. How far it goes in is a guess. */
const BUTTON = { x: 151.5, z: 1.95, radius: 9.4, travel: 1 } as const;
/** A held servo moves by some thousandths of a degree all the time. Less than this is not seen, degrees. */
const SERVO_STEP = 0.05;
const IN_FRONT: ReadonlySet<string> = new Set(['header']);
const clamp01 = (v: number): number => Math.min(1, Math.max(0, v));

const UP = new THREE.Vector3(0, 1, 0);
const LIGHTS = {
  room: {
    studio: { bg: 0xd3d7d6, floor: 0xc3c8c7, key: 2, fill: 0.8, env: 1, exposure: 0.92, chamber: 2.4 },
    dark: { bg: 0x0a0b0e, floor: 0x15161a, key: 0.0, fill: 0.3, env: 3, exposure: 1.9, chamber: 2.6 },
  },
  paper: {
    studio: { bg: 0xd3d7d6, floor: 0xc3c8c7, key: 2.6, fill: 0.8, env: 0.62, exposure: 0.92, chamber: 2.4 },
    dark: { bg: 0x0a0b0e, floor: 0x15161a, key: 0.0, fill: 0.3, env: 1.6, exposure: 1.9, chamber: 2.6 },
  },
} as const;
/** From where the main light comes, mm: the window of the photograph, or a soft box. */
const KEY_FROM = { room: [-940, 860, 790], paper: [-620, 1150, 760] } as const;
/** Time in which the photograph takes the place of its first pixels, s. */
const SHARPEN = 0.7;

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
  private envs = new Map<string, THREE.Texture>();
  private around_: Place = 'room';
  private readonly walls = new Room();
  private table!: Table;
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
  private spool!: Spool;
  private hotendSensor!: THREE.Group;
  private bedSensor!: THREE.Group;
  private stick!: THREE.Group;
  private chamber: ChamberCamera | null = null;
  private fans!: Fans;
  private readonly inView: InView<FanName>;
  private supply: THREE.Object3D[] = [];
  private probe: THREE.WebGLRenderTarget | null = null;
  private probeKey = '';
  private keepProbe = false;
  private doorAngle = 0;
  private lidAngle = 0;
  /**
   * The pane the view looks through although it is shut: its smoke colour
   * fades, because door and lid belong to the machine.
   */
  seeThrough: 'door' | 'lid' | null = null;
  private readonly panes: ['door' | 'lid', PaneFilter][] = [];
  private lidEdge!: THREE.LineSegments<THREE.EdgesGeometry, THREE.LineBasicMaterial>;
  private lastShadowKey = '';
  screenTexture!: THREE.DataTexture;
  private lcd!: Surface;
  private display!: Quad;
  private readonly marks = new PartMarks((n) => this.part(n));
  private ledMat!: Surface;
  readonly state: MachineState = {
    pos: [0, 0, 60], steps: [0, 0, 0, 0], filamentMm: 0,
    temp: { hotend: 24, bed: 24, chamber: 24, ambient: 24 },
    fan: { part: 0, heatbreak: 0, chamber: 0, internal: 0, external: 0, supply: 0 },
    led: 1, backlight: 1, servoDeg: 90, stalled: 0, stepHz: [0, 0, 0, 0], filament: true, hotendSensorLoose: false, bedSensorLoose: false, usbStick: false, power: true, powerButton: false, doorClosed: true, lidClosed: true,
  };

  private button!: { x: number; y: number; parts: [THREE.Object3D, THREE.Object3D] };
  private buttonAt: number[] = [];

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
    this.inView = new InView(this.renderer.getContext() as WebGL2RenderingContext);
    canvas.addEventListener('webglcontextrestored', () => {
      this.inView.reset();
      this.stale = true;
    });
    // A browser may give up the picture of a page that nobody sees.
    document.addEventListener('visibilitychange', () => (this.stale = true));
  }

  async load(onProgress: (f: number) => void): Promise<void> {
    const gl = this.renderer;
    const aniso = Math.min(8, gl.capabilities.getMaxAnisotropy());
    const detail: SurfaceTextures['detail'] = plain.on ? {} : makeDetailTextures(gl, aniso);
    shared.uSmudge.value = detail.smudge ?? null;
    await Promise.all([document.fonts.load('700 20px B612'), document.fonts.load('400 20px B612'), document.fonts.load('400 20px "B612 Mono"'), document.fonts.load('700 20px "B612 Mono"')])
      .catch((e: unknown) => console.warn('The writing on the printer has another font:', e));
    this.model = await loadPrinter(detail, onProgress);
    this.printer.add(this.model.root);
    const shade = await loadMap(groundUrl);
    this.makeFloor(shade);
    await this.makeRoom(shade);
    this.dress();
    this.setRoom(this.room);
    await this.warm();
    this.applyState(0);
  }

  /**
   * Go over to the simplified picture of plain.ts. Before load() this also
   * skips the maps only the full picture needs. There is no way back.
   */
  simplify(): void {
    if (plain.on) return;
    plain.on = true;
    this.renderer.shadowMap.enabled = false;
    this.key.castShadow = this.led.castShadow = false;
    this.scene.environment = null;
    this.scene.traverse((o) => {
      if (!(o instanceof THREE.Mesh)) return;
      const m = o.material as THREE.Material;
      if (m instanceof THREE.MeshStandardMaterial) m.envMap = null;
      m.needsUpdate = true;
    });
    this.probeKey = '';
    this.stale = true;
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

  private makeFloor(ao: THREE.Texture): void {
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
	if ( uThermal > 0.5 ) gl_FragColor = vec4( ( ${ROOM_C.toFixed(1)} + 2.0 * ( 1.0 - ao ) ) / 300.0, 0., 0., 1. );
}`,
    });
    mat.uniforms['tAo']!.value = ao;
    mat.uniforms['uThermal'] = shared.uThermal;
    this.floor = new THREE.Mesh(g, mat);
    this.floor.receiveShadow = true;
    this.scene.add(this.floor);
  }

  private async makeRoom(shade: THREE.Texture): Promise<void> {
    const [first, wood] = await Promise.all([new THREE.TextureLoader().loadAsync(firstUrl), loadMap(woodUrl)]);
    this.walls.first(this.renderer, first);
    wood.colorSpace = THREE.SRGBColorSpace;
    wood.wrapS = wood.wrapT = THREE.MirroredRepeatWrapping;
    wood.anisotropy = plain.on ? 1 : Math.min(8, this.renderer.capabilities.getMaxAnisotropy());
    if (plain.on) wood.minFilter = THREE.LinearMipmapNearestFilter;
    this.table = new Table(this.model.textures, wood, shade);
    this.scene.add(this.walls.backdrop, this.table.group);
  }

  /** The photograph itself, which the first picture does not wait for. */
  async sharpen(): Promise<void> {
    this.walls.photograph(this.renderer, await loadMap(photoUrl));
    // Now things that shine mirror it, too. Its light is that of the first pixels.
    for (const r of ['studio', 'dark'] as const) this.envs.get(`room ${r}`)?.dispose(), this.envs.delete(`room ${r}`);
    this.setRoom(this.room);
  }

  private environment(): THREE.Texture | null {
    if (plain.on) return null;
    const name = `${this.around_} ${this.room}`;
    let map = this.envs.get(name);
    if (!map) this.envs.set(name, (map = this.around_ === 'room' ? this.walls.environment(this.renderer, this.room) : makeEnvironment(this.renderer, this.room)));
    return map;
  }

  get surroundings(): Place {
    return this.around_;
  }

  setSurroundings(p: Place): void {
    this.around_ = p;
    this.key.shadow.needsUpdate = true;
    this.setRoom(this.room);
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
    const { x, z } = BUTTON;
    const y = head(415);
    this.button = { x, y, parts: [this.part('power_button'), powerMark()] };
    add('header', this.button.parts[1], x, y, z);
    this.buttonAt = this.button.parts.map((o) => o.position.z);
    // Printed on the outside of the pane, so drawn after it.
    const front = doorText();
    front.renderOrder = 11;
    add('door', front, 176, 37, 5.3);
    const plate = plateText();
    // It stands 0.06 mm above the plate. An offset in depth would lift it over plastic of 0.2 mm.
    (plate.material as THREE.Material).polygonOffset = false;
    const warning = headLabel();
    const mark = hotendText();
    for (const m of [plate, warning, mark]) (m.material as THREE.Material).userData['inside'] = true;
    add('build_plate', plate, 0, 0.06, 90, -Math.PI / 2);
    add('th_front', warning, 0, 50.6, 30.5);
    mark.scale.setScalar(0.82);
    add('hotend', mark, 0, 22.4, 9.95, 0.08);
    add('panel_rear', ratingPlate(), -102, 62, -(DIMS.shell.rear + 0.24), 0, Math.PI);
    add('spool', spoolLabel(), 58, 33.5, -32.4, 0, Math.PI);
    add('psu', supplyLabel(), 0, -72, -24.6, 0, Math.PI);
    for (const name of ['door', 'lid'] as const) {
      this.part(name).traverse((o) => {
        if (o.name === PANE_FILTER) this.panes.push([name, o as PaneFilter]);
      });
    }
    // The thermal view leaves the panes out, and the lid is nothing else. Its
    // bevel turns 22.5 degrees at a time, its corners 18.
    const lid = this.panes.find(([name]) => name === 'lid')![1];
    this.lidEdge = new THREE.LineSegments(new THREE.EdgesGeometry(lid.geometry, 20), new THREE.LineBasicMaterial());
    this.lidEdge.visible = false;
    this.lidEdge.raycast = () => {};
    this.part('lid').add(this.lidEdge);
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
    this.screenTexture.anisotropy = plain.on ? 1 : 8;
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
    // What is made here has no place in the baked shade of the spool.
    this.spool = new Spool(this.part('spool'), this.printer, M.textures);
    this.part('bed').add(this.bedSpace);
    this.part('hotend').add(this.hotendSensor = looseSensor([[6, -6, 34], [10, -9.5, 32], [12.8, -11, 25], [12.4, -11, 17]], M.textures));
    this.part('bed').add(this.bedSensor = looseSensor([[84, -86, -5], [85, -88, -18], [88, -91, -32], [87, -92, -42]], M.textures));
    this.part('header').add(this.stick = usbStick(M.textures));
    for (const m of this.part('electronics').children) if (m instanceof THREE.Mesh) this.loom.push(m);
    this.ribbon = new RibbonCable(makeSurface('wire', M.textures, null, { color: 0x222225, rough: 0.3 }), 60, 196, -125.5, -118);
    this.printer.add(this.ribbon.mesh);

    this.supply = this.part('psu').children.filter((o) => o instanceof THREE.Mesh);
    this.fans = new Fans((n) => this.part(n));
    this.fans.watch(this.inView);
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
    this.stale = true;
    this.room = room;
    const r = LIGHTS[this.around_][room];
    this.scene.environment = this.environment();
    this.key.position.fromArray(KEY_FROM[this.around_]);
    this.floor.visible = this.around_ === 'paper';
    this.table.group.visible = !this.floor.visible;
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
    this.scene.background = this.thermal ? new THREE.Color(ROOM_C / 300, 0, 0) : new THREE.Color(LIGHTS[this.around_][this.room].bg);
    this.walls.backdrop.visible = this.around_ === 'room' && !this.thermal;
    this.lidEdge.material.color = new THREE.Color(this.state.temp.ambient / 300, 0, 0);
  }

  setThermal(on: boolean): void {
    this.stale = true;
    this.thermal = on;
    this.setBackground();
    this.post.thermal = on;
    shared.uThermal.value = on ? 1 : 0;
    this.model.root.traverse((o) => {
      if (o.name === 'decal' || (o instanceof THREE.Mesh && (o.material as Surface).spec?.glass)) o.visible = !on;
    });
    this.lidEdge.visible = on;
    this.marks.show(!on);
  }

  /** Mark parts by name; an empty list clears the marks. */
  mark(parts: readonly string[]): void {
    this.marks.set(parts);
    this.marks.show(!this.thermal);
    this.stale = true;
  }

  /** The first of `names` that the part under a point of the view belongs to, or null. */
  pick(ndcX: number, ndcY: number, names: ReadonlySet<string>): string | null {
    const ray = new THREE.Raycaster();
    ray.setFromCamera(new THREE.Vector2(ndcX, ndcY), this.camera);
    // What the picture cuts off is not there: the camera in the chamber stands in its own housing.
    ray.near = this.camera.near / ray.ray.direction.dot(this.camera.getWorldDirection(new THREE.Vector3()));
    for (const hit of ray.intersectObject(this.model.root, true)) {
      const m = hit.object as THREE.Mesh;
      if (m.name === 'decal' || (m.material as Partial<Surface>).spec?.glass) continue;
      let seen = true;
      let name: string | null = null;
      for (let o: THREE.Object3D | null = m; o; o = o.parent) {
        seen &&= o.visible;
        if (name === null && names.has(o.name)) name = o.name;
      }
      if (seen) return name;
    }
    return null;
  }

  /** Middle and size of a part with the printer apart (`explode` 1) or whole (0), in world axes. */
  extent(part: string, explode: number): { centre: THREE.Vector3; size: THREE.Vector3 } {
    const now = this.explode;
    this.explode = explode;
    this.applyState(0);
    this.printer.updateMatrixWorld(true);
    const box = new THREE.Box3().setFromObject(this.part(part));
    this.explode = now;
    this.applyState(0);
    this.printer.updateMatrixWorld(true);
    return { centre: box.getCenter(new THREE.Vector3()), size: box.getSize(new THREE.Vector3()) };
  }

  /** Where a part stands in the view, 0 to 1 from the top left; null behind the camera. */
  spot(part: string): { x: number; y: number } | null {
    const p = new THREE.Box3().setFromObject(this.part(part)).getCenter(new THREE.Vector3()).project(this.camera);
    return p.z < 1 ? { x: (p.x + 1) / 2, y: (1 - p.y) / 2 } : null;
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

  /** Whether a point of the view is on the power button, with nothing in front of it. */
  onButton(ndcX: number, ndcY: number): boolean {
    const header = this.part('header');
    const from = header.worldToLocal(this.camera.position.clone());
    const dir = header.worldToLocal(new THREE.Vector3(ndcX, ndcY, 0.5).unproject(this.camera)).sub(from);
    if (dir.z >= 0) return false;
    const p = from.addScaledVector(dir, (BUTTON.z - from.z) / dir.z);
    return Math.hypot(p.x - this.button.x, p.y - this.button.y) <= BUTTON.radius && this.pick(ndcX, ndcY, IN_FRONT) !== null;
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
    this.stale = true;
  }

  /** Base position in Blender axes plus this part's exploded offset. */
  private place(name: string, x: number, y: number, z: number): void {
    const [ex, ey, ez] = apartBy(name, this.explode);
    this.part(name).position.set(x + ex, z + ey, ez - y);
  }

  /** Move everything to the current machine state. dt is wall time; fans stand while the machine's clock does. */
  applyState(dt: number, running = true): void {
    const s = this.state;
    const st = s.steps;
    const k = this.explode;
    // The head rests at the centre while the printer lies apart.
    const hold = 1 - travel(1, k);
    const [jx, jy, jz] = this.judder(running ? dt : 0);
    const x = (s.pos[0] + jx) * hold;
    const y = (s.pos[1] + jy) * hold;
    const z = s.pos[2] + jz;
    if (k > 0 || this.wasExploded) {
      for (const [name, a] of Object.entries(APART)) {
        const o = this.part(name);
        const r = o.userData['rest'] as THREE.Vector3;
        const [ex, ey, ez] = apartBy(name, k);
        o.position.set(r.x + ex, r.y + ey, r.z + ez);
        if (a.yaw) o.quaternion.setFromAxisAngle(UP, (a.yaw * Math.PI * travel(a.stage, k)) / 180).multiply(o.userData['turn'] as THREE.Quaternion);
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
    const shafts = turns(st, x, y, s.filamentMm);
    for (const axis of ['y', 'z'] as const) for (const [name, angle] of Object.entries(shafts[axis])) this.part(name).rotation[axis] = angle;
    this.beltA.update(coreXyPath(x, y, false));
    this.beltB.update(coreXyPath(x, y, true));
    // The pattern is counted along the path, so it moves on when the offset falls.
    this.zOffset.value = -shafts.zBelt % 200;
    this.spool.update(s.filamentMm, s.filament, running ? dt : 0);
    this.spool.made[0]!.visible = k < 0.02 && !this.bay;
    this.part('servo_horn').rotation.y = ((s.servoDeg - 90) * Math.PI) / 180;

    // Seen edge-on behind the closed panel, the case shines through as a line when drawn by software. The grille shows the fan alone.
    for (const m of this.supply) m.visible = this.bay || this.explode > 0.02;
    this.fans.update(s.fan, running ? dt : 0, this.thermal);

    const ease = 1 - Math.exp(-dt * 5);
    this.doorAngle += ((s.doorClosed ? 0 : -1.95) - this.doorAngle) * ease;
    this.lidAngle += ((s.lidClosed ? 0 : -1.15) - this.lidAngle) * ease;
    // Taken off, they have no hinge to turn on, and turned they would leave the picture.
    const hung = 1 - THREE.MathUtils.smoothstep(this.explode, 0, 0.25);
    this.part('door').rotation.y = this.doorAngle * hung;
    this.part('lid').rotation.x = this.lidAngle * hung;
    for (const [name, pane] of this.panes) {
      const clear = pane.material.uniforms.uClear;
      clear.value += (Number(this.seeThrough === name) - clear.value) * ease;
    }

    this.chain.update(x, y);
    this.part('cable_bracket').rotation.y = this.chain.lines.bracket;
    this.chain.group.visible = this.explode < 0.02;
    this.hotendSensor.visible = s.hotendSensorLoose;
    this.bedSensor.visible = s.bedSensorLoose;
    this.stick.visible = s.usbStick;
    this.button.parts.forEach((o, i) => { o.position.z = this.buttonAt[i]! - (s.powerButton ? BUTTON.travel : 0); });
    if (this.walls.whole && this.walls.sharp < 1) this.walls.sharp = Math.min(1, this.walls.sharp + dt / SHARPEN);
    this.updateHeat();
    this.updateGlow();
    this.updateLight();
  }

  /** Corners of an open door and lid, mm, as last drawn. */
  swung(): THREE.Vector3[] {
    const corners: THREE.Vector3[] = [];
    for (const [name, pane] of this.panes) {
      const { x, y } = this.part(name).rotation;
      if (Math.abs(x) + Math.abs(y) < 0.01) continue;
      if (!pane.geometry.boundingBox) pane.geometry.computeBoundingBox();
      const { min, max } = pane.geometry.boundingBox!;
      for (let i = 0; i < 8; i++) corners.push(new THREE.Vector3(i & 1 ? max.x : min.x, i & 2 ? max.y : min.y, i & 4 ? max.z : min.z).applyMatrix4(pane.matrixWorld));
    }
    return corners;
  }

  private wasExploded = false;

  private readonly slip = [0, 0, 0];
  /**
   * A rotor that cannot follow is pulled along by its field and falls back
   * one electrical turn: four full steps, 64 of the counted ones. The travel
   * is half of the 0.8 mm this is on the belt; the rest is taken up by it.
   */
  private judder(dt: number): readonly [number, number, number] {
    const s = this.state;
    if (s.stalled === 0) return [0, 0, 0];
    const [a, b, z] = [0, 1, 2].map((i) => {
      if ((s.stalled & (1 << i)) === 0) return 0;
      this.slip[i] = (this.slip[i]! + (s.stepHz[i]! / 64) * dt) % 1;
      return s.stepHz[i]! > 0 ? this.slip[i]! - 0.5 : 0;
    }) as [number, number, number];
    return [(a + b) * 0.2, (a - b) * 0.2, z * 0.06];
  }

  /**
   * An overheated hot end glows. Metal is visibly red from about 500 °C; here
   * it starts at 280 °C, above every printing temperature, so that a stuck
   * heater shows. The page says so.
   */
  private updateGlow(): void {
    const t = this.state.temp.hotend;
    const k = THREE.MathUtils.clamp((t - GLOW_FROM) / 320, 0, 1);
    for (const [name, part] of [['nozzle|tool', 1], ['copper|tool', 0.6], ['sock|tool', 0.05]] as const) {
      const m = this.model.surfaces.get(name);
      if (!m) continue;
      m.emissive.setRGB(1, 0.1 + 0.32 * k * k, 0.015 + 0.08 * k * k * k);
      m.emissiveIntensity = part * (k > 0 ? 0.25 + 4 * k : 0);
    }
  }

  /** Give each surface the temperature the thermal view should show. */
  private updateHeat(): void {
    if (!this.thermal) return;
    const t = this.state.temp;
    const shell = t.ambient + (t.chamber - t.ambient) * 0.35;
    let top = 0;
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
      top = Math.max(top, v + Math.max(0, g));
    }
    // Meshes made here have surfaces of their own.
    const as = (v: number, ...of: THREE.Object3D[]) => {
      for (const o of of) o.traverse((m) => {
        if (m instanceof THREE.Mesh && (m.material as Partial<Surface>).temp) (m.material as Surface).temp.value = v;
      });
    };
    as(t.chamber, this.chain.group, this.beltA.mesh, this.beltB.mesh, this.ribbon.mesh);
    as(t.ambient, ...this.spool.made, this.stick);
    as(ROOM_C, this.table.group);
    // From just below the room to just above the hottest part, in steps that do not follow every degree.
    this.post.range = [Math.floor(t.ambient / 5) * 5 - 5, HEAT_ENDS.find((end) => end >= top) ?? HEAT_ENDS.at(-1)!];
  }

  /**
   * How far the chamber is seen through smoked panes, 0 to 1. The eye adapts to
   * that; the picture has one exposure, so the chamber gets more light instead.
   * How much is chosen by eye.
   */
  private smoked(): number {
    let shut = clamp01(1 + this.doorAngle / 1.95) * clamp01(1 + this.lidAngle / 1.15);
    for (const [, pane] of this.panes) shut *= 1 - pane.material.uniforms.uClear.value;
    return shut;
  }

  private updateLight(): void {
    const s = this.state;
    const L = s.power ? s.led : 0;
    // The bar is about 6 W of white LEDs; scale chosen by eye against photos.
    this.led.intensity = L * (this.room === 'dark' ? 220000 : 270000);
    this.ledMat.emissiveIntensity = L * 16;
    this.lcd.emissiveIntensity = s.power ? s.backlight * (this.room === 'studio' ? 1.05 : 0.7) : 0;
    shared.uLed.value = L;
    // Dark parts on a light table: the camera opens up when they lie apart.
    shared.uApart.value = travel(0, this.explode);
    this.post.exposure = LIGHTS[this.around_][this.room].exposure * (1 + 0.32 * shared.uApart.value);
    this.floor.material.uniforms['uSpill']!.value = L * (this.room === 'dark' ? 7 : 0.05) * (1 + 0.8 * Math.min(1, -this.doorAngle));
    // What passes the door: all of it, or the share that two ways through smoked panes leave to the eye.
    const out = 0.46 + 0.54 * clamp01(-this.doorAngle / 1.95);
    this.table.casts.value = (1 - 0.75 * shared.uApart.value) * (this.room === 'dark' ? 0.5 : 1);
    this.table.glow.value.set(1, 0.94, 0.84).multiplyScalar(L * out * 1.6);
    this.walls.set(this.room, L * out);
    const sk = `${this.doorAngle.toFixed(2)}|${this.lidAngle.toFixed(2)}|${this.explode.toFixed(3)}`;
    if (sk !== this.lastShadowKey) {
      this.lastShadowKey = sk;
      this.key.shadow.needsUpdate = true;
    }
    // Taken when door and lid have come to rest, not while they swing.
    const still = Math.abs((s.doorClosed ? 0 : -1.95) - this.doorAngle) + Math.abs((s.lidClosed ? 0 : -1.15) - this.lidAngle) < 0.05;
    if (still) this.openings = `${s.doorClosed}|${s.lidClosed}`;
    else if (this.probeKey === '') this.openings = 'moving';
    const pk = `${this.around_}|${this.walls.whole}|${this.room}|${Math.round(L * 12)}|${this.openings}|${this.roomLit()}`;
    if (plain.on) {
      setPlainLight({ place: this.around_, room: this.room, key: this.key, rim: this.rim, lamp: this.led, level: L, gain: (1 + 1.25 * this.smoked()) * (1 + 0.8 * this.bounced()), bay: this.bay, apart: this.explode > 0.4 });
    } else if (pk !== this.probeKey && !this.keepProbe) {
      this.probeKey = pk;
      this.captureProbe();
    }
    this.gainProbe();
  }

  /** Parts of the chamber see the room: they lie apart, or the rear panel is off and the camera behind the machine. */
  private roomLit(): boolean {
    return this.explode > 0.4 || (this.bay && this.camera.position.z < 0);
  }

  /** Share of the lamp's light that stays: it leaves through an open lid and between parts that lie apart. */
  private bounced(): number {
    return shared.uLed.value * clamp01(1 + this.lidAngle / 1.15) * (1 - clamp01(this.explode));
  }

  /** Give the chamber the light of the cube map, more of it behind smoked panes. */
  private gainProbe(): void {
    if (!this.probe || shared.uProbe.value === 0) return;
    const gain = LIGHTS[this.around_][this.room].chamber * (1 + 1.25 * this.smoked());
    const lamp = this.bounced();
    if (Math.abs(gain - this.probeGain) + Math.abs(lamp - this.probeLamp) < 1e-3) return;
    this.probeGain = gain;
    this.probeLamp = lamp;
    for (const m of this.probed) m.envMapIntensity = gain * (m.spec.envGain ?? 1) * (1 + (m.spec.bounce ?? 0) * lamp);
    this.onProbe?.(this.probe.texture, gain);
  }
  private openings = '';
  private probeGain = 0;
  private probeLamp = 0;
  private probed: Surface[] = [];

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
    if (this.roomLit()) {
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
    // Without the old cube map: the result must not depend on what was before.
    shared.uProbe.value = 0;
    for (const m of all) {
      m.envMap = null;
      m.envMapIntensity = 0.12;
    }
    this.probe = gen.fromScene(this.scene, 0, 8, 6000, { size: 256, position: new THREE.Vector3(...PROBE.at) });
    shared.uThermal.value = thermal;
    gen.dispose();
    bed.visible = was[0]!;
    tool.visible = was[1]!;
    for (const m of all) m.envMap = this.probe.texture;
    this.probed = all;
    this.probeGain = 0;
    shared.uProbe.value = 1;
    old?.dispose();
  }

  configure(p: PostSettings): void {
    this.stale = true;
    this.look = p;
    this.post.configure(this.eye ? { ...p, ...PLAIN_LOOK } : p);
  }
  private look: PostSettings | null = null;
  private eye = false;

  /** The view is the picture of the camera in the chamber. */
  asChamber(on: boolean): void {
    if (this.eye === on) return;
    this.eye = on;
    if (this.look) this.configure(this.look);
  }

  /** The canvas takes its size with the next picture, see settle(). False when it has that size already. */
  resize(w: number, h: number, dpr: number): boolean {
    const { size } = this;
    if (size.w === w && size.h === h && size.dpr === dpr) return false;
    this.size = { w, h, dpr };
    this.stale = this.resized = true;
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    return true;
  }

  /**
   * Call before the work for a picture. A new size clears the canvas; when a
   * slow machine still draws, the page would show an empty view until it is done.
   */
  settle(): void {
    if (!this.resized) return;
    this.resized = false;
    const { w, h, dpr } = this.size;
    this.renderer.setPixelRatio(dpr);
    this.renderer.setSize(w, h, false);
    this.post.resize(Math.round(w * dpr), Math.round(h * dpr));
  }

  /** Take the rear panel and the spool off, or put them back. */
  openBay(on: boolean): void {
    this.bay = on;
    this.part('panel_rear').visible = this.part('spool_holder').visible = !on;
    shared.uBare.value = on ? 1 : 0;
    // A work lamp behind the machine; the room light barely reaches there.
    this.rim.position.set(on ? -260 : 700, on ? 620 : 500, on ? -1100 : -900);
    this.rim.color.set(on ? 0xfffaf2 : 0xdfe9ff);
    this.key.shadow.needsUpdate = true;
    this.setRoom(this.room);
  }
  private bay = false;

  /** Renew the chamber reflections now, for example after a listener change. */
  renewProbe(): void {
    this.probeKey = '';
  }

  setFilament(hex: string): void {
    this.stale = true;
    this.spool.color = hex;
  }

  /**
   * Whether the picture would differ from the last one. `clock` is the machine
   * time shown. It moves the fans, a motor that slips and the noise of the
   * thermal view; the plastic has a changed() of its own. The caller sets `stale`
   * for what is not visible from here.
   */
  changed(clock: number): boolean {
    const s = this.state;
    const c = this.camera;
    if (!(Math.abs(s.servoDeg - this.servo) < SERVO_STEP)) this.servo = s.servoDeg;
    const doorTo = s.doorClosed ? 0 : -1.95;
    const lidTo = s.lidClosed ? 0 : -1.15;
    const view = [
      ...c.position.toArray(), ...c.quaternion.toArray(), c.fov, c.aspect, c.near, this.size.w, this.size.h,
      this.explode, Number(this.bay), Number(this.thermal), this.seeThrough === 'door' ? 1 : this.seeThrough === 'lid' ? 2 : 0,
      ...s.pos, Math.abs(doorTo - this.doorAngle) < 0.002 ? doorTo : Math.round(this.doorAngle * 100) / 100,
      Math.abs(lidTo - this.lidAngle) < 0.002 ? lidTo : Math.round(this.lidAngle * 100) / 100,
      Number(s.doorClosed), Number(s.lidClosed), Number(s.filament), Number(s.hotendSensorLoose), Number(s.bedSensorLoose), Number(s.usbStick),
      ...this.fans.looks,
    ];
    if (view.length !== this.view.length || view.some((v, i) => v !== this.view[i])) this.inView.invalidate();
    this.view = view;
    const now = [
      ...c.position.toArray(), ...c.quaternion.toArray(), c.fov, c.aspect, c.near, this.explode,
      ...s.pos, ...s.steps, s.filamentMm, ...this.spool.state.map((mm) => Math.round(mm * 100)), this.servo, s.led, s.backlight, Number(s.power), Number(s.powerButton), Number(s.filament), Number(s.hotendSensorLoose), Number(s.bedSensorLoose), Number(s.usbStick), s.stalled, Math.max(GLOW_FROM, Math.round(s.temp.hotend)), Number(s.doorClosed), Number(s.lidClosed),
      ...this.fans.looks, ...(s.stalled === 0 ? [] : s.stepHz), ...(this.thermal ? Object.values(s.temp) : []),
    ];
    const runs = clock !== this.clock;
    this.clock = clock;
    const slips = s.stepHz.some((hz, i) => i < 3 && hz > 0 && (s.stalled & (1 << i)) !== 0);
    const door = Math.abs(doorTo - this.doorAngle) + Math.abs(lidTo - this.lidAngle)
      + this.panes.reduce((sum, [name, pane]) => sum + Math.abs(Number(this.seeThrough === name) - pane.material.uniforms.uClear.value), 0);
    const stateSame = !this.stale && !(this.walls.whole && this.walls.sharp < 1) && door < 0.002 && now.length === this.drawn.length && now.every((v, i) => v === this.drawn[i]);
    this.drawn = now;
    const other = !stateSame || (runs && (this.thermal || slips));
    const fan = !other && runs && this.inView.needs(this.fans.turning);
    this.askView = fan && this.inView.wantsQuery;
    return other || fan;
  }
  /** Mark the cached fan visibility stale, for example after printed plastic changed. */
  invalidateView(): void {
    this.inView.invalidate();
  }
  /** `dt` seconds pass without a picture; `running` as for applyState(). */
  rest(dt: number, running: boolean): void {
    if (running) this.fans.rest(this.state.fan, dt);
  }
  private clock = NaN;
  /** Angle of the servo that counts as shown, degrees. */
  private servo = NaN;
  /** Set when something changed that changed() does not compare. */
  stale = true;
  private drawn: number[] = [];
  private view: number[] = [];
  private askView = false;
  private size = { w: 0, h: 0, dpr: 0 };
  private resized = false;

  /**
   * A picture of the camera in the chamber as a JPEG file: the machine as it
   * is, whatever the visitor took apart, opened, coloured or looks back at.
   * `pos` is where the head is now. `beads` prepares the print for a view; it
   * is called for the camera, then for the page.
   */
  chamberPicture(pos: MachineState['pos'], beads: (view: THREE.PerspectiveCamera, height: number) => void): Promise<Uint8Array> {
    this.chamber ??= new ChamberCamera(this.renderer);
    const { explode, thermal, stale, probeKey } = this;
    const shown = this.state.pos;
    const rear = ['panel_rear', 'spool_holder'].map((n) => this.part(n));
    const seen = rear.map((o) => o.visible);
    // The light of the closed chamber is not measured again for one picture.
    this.keepProbe = true;
    if (thermal) this.setThermal(false);
    this.explode = 0;
    this.state.pos = pos;
    this.applyState(0, false);
    this.marks.show(false);
    for (const o of rear) o.visible = true;
    beads(this.chamber.camera, PICTURE.height);
    this.renderer.info.reset();
    const file = this.chamber.take(this.scene, this.post.exposure);
    rear.forEach((o, i) => (o.visible = seen[i]!));
    this.explode = explode;
    this.state.pos = shown;
    this.applyState(0, false);
    if (thermal) this.setThermal(true);
    else this.marks.show(true);
    this.keepProbe = false;
    this.probeKey = probeKey;
    beads(this.camera, this.post.height);
    this.stale = stale;
    return file;
  }

  render(time: number, allowQuery = true): void {
    const shaded = this.shadowTick++ % this.shadowEvery === 0;
    if (shaded) this.led.shadow.needsUpdate = true;
    // The last picture before a rest has the shadows of what it shows.
    this.stale = !shaded;
    this.post.time = time;
    this.renderer.info.reset();
    this.inView.during(() => this.post.render(this.scene, this.camera), this.askView && allowQuery);
  }
}
