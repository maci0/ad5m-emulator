// The printed part, grown from deposition records. One instance per record;
// the cross-section is the stadium that holds the extruded volume at the
// measured layer height. Near chunks are prisms with mitred joints, far
// chunks are camera-facing strips that carry the exact surface normal.
// SPDX-License-Identifier: GPL-2.0-or-later

import * as THREE from 'three';
import { FILAMENT_AREA } from './dims';
import type { Extent } from './framing';
import { shared } from './materials';
import { plain, plainBeads } from './plain';
import type { TimedRecords } from './timeline';

const CHUNK = 8192;
const FLAG_EXTRUDE = 1;
const FLAG_DISCONTINUITY = 2;
const FLAG_CLOGGED = 4;
const JOIN_START = 16;
const JOIN_END = 32;
/** mm² below which a record counts as travel: a strand under 0.1 mm. */
const MIN_AREA = 0.008;

export type BeadView = 'plastic' | 'speed' | 'temperature' | 'flow' | 'fan';
export const BEAD_VIEWS: readonly BeadView[] = ['plastic', 'speed', 'temperature', 'flow', 'fan'];

/** Width of a stadium of height h that has cross-section `area`. */
export function beadWidth(area: number, h: number): number {
  return area / h + h * (1 - Math.PI / 4);
}

/**
 * Bead width and height for a cross-section laid over a gap. Too little
 * plastic, or nothing below, gives a round strand.
 */
export function beadShape(area: number, gap: number): [w: number, h: number] {
  const h = Math.min(0.62, Math.max(0.05, gap));
  const w = beadWidth(area, h);
  if (gap <= 0.62 && w >= h) return [Math.min(w, 2.2), h];
  const d = 2 * Math.sqrt(area / Math.PI);
  return [Math.min(2.2, Math.max(d, beadWidth(area, Math.min(h, d)))), Math.min(h, d)];
}

/** Local surface height under the nozzle, with the layer below remembered. */
export class HeightField {
  static readonly CELL = 0.4;
  static readonly N = 640;
  private readonly top = new Float32Array(HeightField.N * HeightField.N);
  private readonly below = new Float32Array(HeightField.N * HeightField.N);
  private idx(x: number, y: number): number {
    const n = HeightField.N;
    const i = Math.min(n - 1, Math.max(0, Math.floor(x / HeightField.CELL + n / 2)));
    const j = Math.min(n - 1, Math.max(0, Math.floor(y / HeightField.CELL + n / 2)));
    return j * n + i;
  }
  /** Height of whatever lies under z at this point; 0 is the plate. */
  under(x: number, y: number, z: number): number {
    const k = this.idx(x, y);
    const t = this.top[k]!;
    return t < z - 0.03 ? t : this.below[k]!;
  }
  add(x: number, y: number, z: number): void {
    const k = this.idx(x, y);
    const t = this.top[k]!;
    if (z > t + 0.03) {
      this.below[k] = t;
      this.top[k] = z;
    }
  }
  clear(): void {
    this.top.fill(0);
    this.below.fill(0);
  }
}

interface Chunk {
  mesh: THREE.Mesh<THREE.InstancedBufferGeometry, THREE.Material>;
  pos: THREE.InstancedInterleavedBuffer;
  m0: THREE.InstancedBufferAttribute;
  m1: THREE.InstancedBufferAttribute;
  n: number;
  box: THREE.Box3;
  sphere: THREE.Sphere;
  dirtyFrom: number;
  dirtyTo: number;
  t0: number;
  /** The same beads as vertices, for the simplified picture. */
  flat: Flat | null;
}

/** A software renderer runs each instance as a draw of its own; vertices are 15 times cheaper there. */
interface Flat {
  mesh: THREE.Mesh<THREE.BufferGeometry, THREE.ShaderMaterial>;
  /** pB, pC, m0, m1 of the bead shader, four vertices per bead; m1.w is the corner. */
  attrs: [THREE.BufferAttribute, THREE.BufferAttribute, THREE.BufferAttribute, THREE.BufferAttribute];
}

/** Newest bead first: it is the top one, and what it hides is then not shaded. */
function flatIndex(): THREE.BufferAttribute {
  const idx = new Uint16Array(CHUNK * 6);
  for (let i = 0; i < CHUNK; i++) {
    const v = (CHUNK - 1 - i) * 4;
    idx.set([v, v + 2, v + 1, v + 1, v + 2, v + 3], i * 6);
  }
  return new THREE.BufferAttribute(idx, 1);
}

interface Template {
  position: THREE.BufferAttribute;
  index: THREE.BufferAttribute;
  /** First index and count per level of detail. */
  lod: [number, number][];
}

function makeTemplate(): Template {
  const v: number[] = [];
  const idx: number[] = [];
  const lod: [number, number][] = [];
  // corner.x: position along (−1 start cap, 0, 1, 2 end cap); corner.y: section
  // vertex angle; corner.z: +1 or −1, the side the flat top splits to.
  const prism = (angles: [number, number][], rings: number[]) => {
    const first = idx.length;
    const base = v.length / 3;
    const n = angles.length;
    for (const r of rings) for (const [a, side] of angles) v.push(r, a, side);
    for (let i = 0; i < rings.length - 1; i++)
      for (let k = 0; k < n; k++) {
        const a = base + i * n + k;
        const b = base + i * n + ((k + 1) % n);
        idx.push(a, b, a + n, b, b + n, a + n);
      }
    lod.push([first, idx.length - first]);
  };
  const q = Math.PI / 2;
  prism([[q, 1], [q * 0.5, 1], [0, 1], [-q * 0.5, 1], [-q, 1], [-q, -1], [-q * 1.5, -1], [2 * q, -1], [q * 1.5, -1], [q, -1]], [-1, -0.5, 0, 1, 1.5, 2]);
  prism([[q, 1], [0, 1], [-q, 1], [-q, -1], [2 * q, -1], [q, -1]], [-0.5, 0, 1, 1.5]);
  const first = idx.length;
  const b = v.length / 3;
  v.push(0, -1, 0, 0, 1, 0, 1, -1, 0, 1, 1, 0);
  idx.push(b, b + 2, b + 1, b + 1, b + 2, b + 3);
  lod.push([first, 6]);
  return { position: new THREE.Float32BufferAttribute(v, 3), index: new THREE.Uint16BufferAttribute(idx, 1), lod };
}

/**
 * Longest time after it was laid in which plastic looks different, s. It stops
 * shining at 95 °C, after less than three of the time constants in beadTemp(),
 * of which the largest is 6 s. What falls lies after 1.4 s, see settled().
 */
const SETTLES = 18;

/**
 * A print that came loose: what was laid before uLoose.x lies turned and
 * shifted, what comes after it finds nothing to hold on to and curls up on the
 * plate, until uLoose.y. Where a strand falls is not computed, only drawn.
 */
export const VERT_LOOSE = /* glsl */ `
uniform vec3 uLoose; uniform vec4 uShift; uniform vec3 uPivot; // uLoose.z: height, uPivot.z: radius of the print
vec3 settled( vec4 p, float now ) {
	if ( now <= uLoose.x || p.w > uLoose.y ) return p.xyz;
	vec2 d = p.xz - uPivot.xy;
	// The purge line at the edge of the plate still sticks.
	if ( p.w <= uLoose.x ) return dot( d, d ) > uPivot.z * uPivot.z ? p.xyz :
		vec3( uPivot.x + uShift.x + d.x * uShift.z - d.y * uShift.w, p.y, uPivot.y + uShift.y + d.x * uShift.w + d.y * uShift.z );
	float fall = smoothstep( 0.15, 1.4, now - p.w );
	vec3 w = vec3( sin( p.w * 3.1 + p.z * 0.31 ), sin( p.w * 2.3 + p.x * 0.27 ), sin( p.w * 4.7 + p.x * 0.19 ) );
	vec2 q = p.xz + w.xz * 5. * fall, e = q - uPivot.xy - uShift.xy;
	float under = uLoose.z * ( 1. - smoothstep( 0.62, 0.8, length( e ) / uPivot.z ) );
	float heap = under + 0.4 + min( 9., ( p.w - uLoose.x ) * 0.09 ) * ( 0.5 + 0.5 * w.y );
	return vec3( q.x, mix( p.y, heap, fall ), q.y );
}
`;

const VERT = /* glsl */ `
attribute vec4 pA, pB, pC, pD; attribute vec4 m0; attribute vec4 m1;
uniform float uNow, uThin;
${VERT_LOOSE}
varying vec4 vBead; varying vec4 vInfo; varying vec3 vSide; varying vec3 vUpV; centroid varying vec4 vImp; varying float vAge; varying vec3 vWP;
vec3 dirOf( vec3 a, vec3 b, vec3 f ) { vec3 d = b - a; float l = length( d ); return l > 1e-4 ? d / l : f; }
void beadVertex( out vec3 P, out vec3 N, out bool dead ) {
	float now = uNow;
	int flags = int( m1.x + 0.5 );
	float t0 = pB.w, t1 = max( pC.w, t0 + 1e-4 );
	float f = clamp( ( now - t0 ) / ( t1 - t0 ), 0.0, 1.0 );
	dead = now <= t0 || ( flags & 1 ) == 0;
	bool js = ( flags & 16 ) != 0, je = ( flags & 32 ) != 0 && f >= 1.0;
	vec3 qA = settled( pA, now ), qB = settled( pB, now ), qC = settled( pC, now ), qD = settled( pD, now );
	vec3 b = qB, c = mix( qB, qC, f );
	vec3 d = dirOf( qB, qC, vec3( 1., 0., 0. ) );
	float w = m0.x * uThin, h = m0.y * uThin, r = h * 0.5, core = max( 0.0, ( w - h ) * 0.5 );
	// Records give the nozzle height, which is the top of the bead.
	b.y -= m0.y * 0.5; c.y -= m0.y * 0.5;
	vec3 up = abs( d.y ) > 0.95 ? vec3( 0., 0., 1. ) : vec3( 0., 1., 0. );
	vec3 s = normalize( cross( d, up ) ), u = cross( s, d );
	vAge = max( 0.0, now - mix( t0, t1, f < 1.0 ? f : 1.0 ) );
	vBead = vec4( w, h, core, r ); vInfo = vec4( m0.z, m0.w, m1.y, m1.z ); vImp = vec4( 0. );
	#ifdef IMPOSTOR
		float e = position.x;
		vec3 q = mix( b, c, e );
		vec3 wq = ( modelMatrix * vec4( q, 1. ) ).xyz;
		vec3 cam = - transpose( mat3( viewMatrix ) ) * viewMatrix[ 3 ].xyz;
		vec3 vd = transpose( mat3( modelMatrix ) ) * ( isOrthographic ? vec3( viewMatrix[ 0 ].z, viewMatrix[ 1 ].z, viewMatrix[ 2 ].z ) : normalize( cam - wq ) );
		vec2 vs = vec2( dot( vd, s ), dot( vd, u ) ); float vl = length( vs );
		vs = vl > 1e-3 ? vs / vl : vec2( 0., 1. );
		vec2 es = vec2( - vs.y, vs.x );
		float sup = core * abs( es.x ) + r;
		P = q + ( s * es.x + u * es.y ) * position.y * sup;
		// Extend free ends so the round cap is not lost.
		if ( e < 0.5 && ! js ) P -= d * r * 0.7; if ( e > 0.5 && ! je ) P += d * r * 0.7;
		N = s * vs.x + u * vs.y;
		// The outermost part of the round side faces away from the light and from
		// the view. A single pixel of it between two beads would be a dark dot.
		vImp = vec4( position.y * ( sup - r * 0.35 ), es, core );
		vSide = normalize( normalMatrix * s ); vUpV = normalize( normalMatrix * u );
	#else
		float e = clamp( position.x, 0., 1. );
		bool atStart = position.x < 0.5;
		vec3 sj = s; float m = 1.;
		if ( atStart && js ) { vec3 d0 = dirOf( qA, qB, d ); vec3 s0 = normalize( cross( d0, up ) ); vec3 a = s0 + s; float l = length( a ); if ( l > 0.7 ) { sj = a / l; m = 1. / max( 0.5, dot( sj, s ) ); } }
		if ( ! atStart && je ) { vec3 d1 = dirOf( qC, qD, d ); vec3 s1 = normalize( cross( d1, up ) ); vec3 a = s1 + s; float l = length( a ); if ( l > 0.7 ) { sj = a / l; m = 1. / max( 0.5, dot( sj, s ) ); } }
		float ca = cos( position.y ), sa = sin( position.y );
		float over = atStart ? - position.x : position.x - 1.; // 0..1 into the cap
		bool cap = over > 0.; bool open = atStart ? ! js : ! je;
		float th = over * 1.5708; float k = cap ? cos( th ) : 1.;
		float along = cap ? sin( th ) * ( core * 0.55 + r ) : 0.;
		vImp.x = position.z * core + r * ca;
		vec3 q = mix( b, c, e );
		vec3 dirOut = atStart ? - d : d;
		if ( cap && ! open ) { k = 1.; along = 0.; }
		P = q + sj * m * ( position.z * core * ( cap ? mix( 1., k, 0.75 ) : 1. ) + r * ca * k ) + u * r * sa * k + dirOut * along;
		N = normalize( ( sj * ca + u * sa ) * k + dirOut * ( cap && open ? sin( th ) : 0. ) );
		vSide = normalize( normalMatrix * sj ); vUpV = normalize( normalMatrix * u );
	#endif
}
`;

const FRAG_VARYINGS = 'varying vec4 vBead; varying vec4 vInfo; varying vec3 vSide; varying vec3 vUpV; centroid varying vec4 vImp; varying float vAge; varying vec3 vWP; uniform sampler2D uSmudge;';
const FRAG_PARS = /* glsl */ `
uniform float uMode, uThermal, uAmbient, uChamber; uniform vec2 uRange; uniform float uTopY, uPx;
vec3 ramp( float t ) {
	t = clamp( t, 0., 1. );
	vec3 a = vec3( .07, .10, .34 ), b = vec3( .02, .36, .52 ), c = vec3( .10, .60, .40 ), d = vec3( .78, .76, .13 ), e = vec3( .94, .30, .09 );
	return t < .25 ? mix( a, b, t * 4. ) : t < .5 ? mix( b, c, t * 4. - 1. ) : t < .75 ? mix( c, d, t * 4. - 2. ) : mix( d, e, t * 4. - 3. );
}
float beadTemp() {
	// Thin beads lose heat to the layer below and to the part fan.
	float tau = mix( 5.5, 1.1, vInfo.z / 255.0 ) * ( 0.4 + 2.2 * vBead.w );
	return uChamber + ( vInfo.x - uChamber ) * exp( - vAge / max( tau, 0.05 ) );
}
`;

/** Colour and gloss; `band` is the unevenness between layers, `melt` how soft the plastic is. */
const FRAG_COLOUR = /* glsl */ `
	if ( uMode > 0.5 ) {
		float v = uMode < 1.5 ? vInfo.y : uMode < 2.5 ? vInfo.x : uMode < 3.5 ? vInfo.w : vInfo.z / 2.55;
		diffuseColor.rgb = ramp( ( v - uRange.x ) / max( uRange.y - uRange.x, 1e-3 ) ); roughnessFactor = 0.6;
	} else {
		diffuseColor.rgb *= 1. + band * 0.09;
		roughnessFactor = mix( roughnessFactor + band * 0.12, 0.16, melt );
	}`;

/** The exact normal of the cross-section on a camera-facing strip, and how far beside the bead's axis the point lies. */
const FRAG_PROFILE = /* glsl */ `
{
	vec2 es = vImp.yz; vec2 vs = vec2( es.y, - es.x ); float c = vImp.w * abs( es.x ), r = vBead.w, o = vImp.x;
	float mid = r * es.y * sign( vs.y + 1e-5 );
	vec2 nn;
	float end = es.x < 0. ? - vImp.w : vImp.w;
	if ( o > mid + c ) { float x = clamp( ( o - c ) / r, -1., 1. ); nn = es * x + vs * sqrt( max( 0., 1. - x * x ) ); lateral = end + r * nn.x; }
	else if ( o < mid - c ) { float x = clamp( ( o + c ) / r, -1., 1. ); nn = es * x + vs * sqrt( max( 0., 1. - x * x ) ); lateral = r * nn.x - end; }
	else { nn = vec2( 0., sign( vs.y + 1e-5 ) ); lateral = ( o - mid ) * end; }
	normal = normalize( vSide * nn.x + vUpV * nn.y );
}`;

const FRAG_WAVE = /* glsl */ `
{
	// Extrusion is never perfectly even: a little waviness along the bead.
	float n1 = texture2D( uSmudge, vWP.xz * 0.021 + vWP.y * 0.13 ).r - 0.5;
	float n2 = texture2D( uSmudge, vWP.zx * 0.11 + vWP.y * 0.37 ).a - 0.35;
	normal = normalize( normal + vSide * ( n1 * 0.26 + n2 * 0.12 ) + vUpV * n1 * 0.06 );
}`;

const FRAG_FINE = /* glsl */ `
{
	// Beads thinner than a few pixels would beat against the pixel grid, so
	// their profile fades into the wall or the top face they form. A wall shows the
	// side towards the eye. Seen edge-on it may lean, and then still shows the outer
	// half of each bead.
	float fine = smoothstep( 1.2, 3.8, 2. * vBead.w * uPx / viewDepth );
	vec2 eye = vec2( dot( toCam, vSide ), dot( toCam, vUpV ) );
	vec3 wall = vSide * ( ( abs( eye.x ) > 0.4 * length( eye ) ? eye.x : lateral ) < 0. ? -1. : 1. );
	normal = normalize( mix( beadY > uTopY - vBead.w ? vUpV : wall, normal, max( fine, 0.1 ) ) );
}
`;

export interface BeadStyle {
  color: THREE.Color;
  roughness: number;
}

/**
 * Heights of one layer differ by up to this much, in mm: with a bed mesh the
 * printer follows the plate. Seen with Forge-X 1.4.2: 0.19 to 0.22. Below the
 * thinnest usual layer, 0.08.
 */
const SAME_LAYER = 0.05;

/** A path that rises for less than this, mm, is the end of a layer whose last plastic comes while Z moves up. */
const RAMP = 10;

/** Plastic above this height, mm, belongs to the part and not to a purge line. */
const OFF_PLATE = 0.7;
/** Lower plastic is a purge line if it is narrower than this, mm, and else a part of one layer. */
const LINE = 15;
/** The start of a print homes Z to its switch at 220 mm. No print of ours or pause gets so high above the plate, mm. */
const HOMED = 200;

type Bounds = Omit<Extent, 'top'>;
const nothing = (): Bounds => ({ x0: Infinity, x1: -Infinity, y0: Infinity, y1: -Infinity });
function grow(b: Bounds, ax: number, ay: number, bx: number, by: number): void {
  b.x0 = Math.min(b.x0, ax, bx);
  b.x1 = Math.max(b.x1, ax, bx);
  b.y0 = Math.min(b.y0, ay, by);
  b.y1 = Math.max(b.y1, ay, by);
}

export class PrintGrowth {
  readonly group = new THREE.Group();
  /** End time of every finished layer and its top height. */
  readonly layers: { z: number; tEnd: number; first: number }[] = [];
  records = 0;
  /** Hold the records for kept(): 36 bytes each. Set it before the first one. */
  keeps = false;
  private source: TimedRecords[] = [];
  private at = 0;
  readonly ranges = { speed: [0, 300], temperature: [180, 240], flow: [0, 20], fan: [0, 100] } as Record<Exclude<BeadView, 'plastic'>, [number, number]>;
  private readonly tpl = makeTemplate();
  private chunks: Chunk[] = [];
  private readonly field = new HeightField();
  private readonly uniforms = {
    uNow: { value: 0 }, uThin: { value: 1 }, uMode: { value: 0 }, uAmbient: { value: 24 }, uChamber: { value: 30 },
    uRange: { value: new THREE.Vector2(0, 1) }, uTopY: { value: 0 }, uPx: { value: 1 },
    uLoose: { value: new THREE.Vector3(1e9, 1e9, 0) }, uShift: { value: new THREE.Vector4(0, 0, 1, 0) }, uPivot: { value: new THREE.Vector3() },
  };
  readonly prism: THREE.MeshStandardMaterial;
  readonly strip: THREE.MeshStandardMaterial;
  private readonly depth: THREE.MeshDepthMaterial;
  private readonly plain: THREE.ShaderMaterial;
  private flatIdx: THREE.BufferAttribute | null = null;
  private lx = 0;
  private ly = 0;
  private lz = 0;
  private lt = 0;
  private has = false;
  private lastExtruded = false;
  /** Z was at its switch after the last plastic. */
  private homed = false;
  /** Length of the path that is laid, mm, since it first rose; 0 while it is level. */
  private climbed = 0;
  private lastDir: [number, number, number] = [0, 0, 0];
  private lastArea = 0;
  private lastGap = 0;
  private lastLen = 0;
  /** Virtual time of the first record; vertex times count from here. */
  private base = 0;
  private view: BeadView = 'plastic';
  /** Pixels per mm below which a chunk is drawn as strips. */
  lodPx: [number, number] = [9, 4.2];
  private readonly tmp = new THREE.Vector3();
  triangles = 0;

  constructor() {
    this.prism = this.material(false);
    this.strip = this.material(true);
    this.depth = new THREE.MeshDepthMaterial();
    this.depth.onBeforeCompile = (sh) => this.patchVertex(sh, true);
    this.depth.customProgramCacheKey = () => 'bead-depth';
    this.plain = plainBeads(
      { ...this.uniforms, uThermal: shared.uThermal, diffuse: { value: this.strip.color }, roughness: { value: this.strip.roughness } },
      VERT_LOOSE,
      FRAG_PARS,
      FRAG_PROFILE + FRAG_FINE,
      FRAG_COLOUR,
    );
  }

  private patchVertex(sh: THREE.WebGLProgramParametersWithUniforms, depth: boolean): void {
    Object.assign(sh.uniforms, this.uniforms);
    const def = depth ? '#define IMPOSTOR\n' : '';
    sh.vertexShader = `${def}${sh.vertexShader}`
      .replace('#include <common>', `#include <common>\n${VERT}`)
      .replace('#include <beginnormal_vertex>', 'vec3 beadP, beadN; bool beadDead; beadVertex( beadP, beadN, beadDead ); vec3 objectNormal = beadN;')
      .replace('#include <begin_vertex>', depth ? 'vec3 beadP, beadN; bool beadDead; beadVertex( beadP, beadN, beadDead ); vec3 transformed = beadP;' : 'vec3 transformed = beadP; vWP = beadP;')
      .replace(/\}\s*$/, '	if ( beadDead ) gl_Position = vec4( 2.0, 2.0, 2.0, 1.0 );\n}');
  }

  private material(impostor: boolean): THREE.MeshStandardMaterial {
    const m = new THREE.MeshStandardMaterial({ color: 0xe3d51c, roughness: 0.36, metalness: 0 });
    m.side = impostor ? THREE.DoubleSide : THREE.FrontSide;
    if (impostor) m.defines = { ...m.defines, IMPOSTOR: '' };
    m.onBeforeCompile = (sh) => {
      this.patchVertex(sh, false);
      sh.uniforms['uThermal'] = shared.uThermal;
      sh.uniforms['uSmudge'] = shared.uSmudge;
      sh.fragmentShader = sh.fragmentShader
        .replace('#include <common>', `#include <common>\n${FRAG_VARYINGS}${FRAG_PARS}`)
        .replace(
          '#include <roughnessmap_fragment>',
          `float roughnessFactor = roughness;
	float tB = beadTemp(); float melt = smoothstep( 95., 205., tB );
	float band = texture2D( uSmudge, vec2( vWP.y * 0.09, 0.37 ) ).r - 0.5;
	${FRAG_COLOUR}`,
        )
        .replace('#include <normal_fragment_maps>', `float beadY = vWP.y, viewDepth = vViewPosition.z, lateral = vImp.x; vec3 toCam = vViewPosition;
#ifdef IMPOSTOR${FRAG_PROFILE}
#endif${FRAG_WAVE}${FRAG_FINE}`)
        .replace(
          '#include <aomap_fragment>',
          `// Grooves between beads shade themselves; plastic lets some light through.
	{
		float g = saturate( abs( dot( normal, vUpV ) ) ); float side = 1. - g;
		float groove = mix( 1., 0.62 + 0.38 * sqrt( saturate( 1. - g * g * step( 0.02, side ) ) ), side );
		reflectedLight.indirectDiffuse *= groove; reflectedLight.directDiffuse *= mix( groove, 1., 0.5 );
		reflectedLight.indirectSpecular *= groove;
		if ( uMode < 0.5 ) reflectedLight.directDiffuse += diffuseColor.rgb * reflectedLight.directDiffuse * 0.08;
	}`,
        )
        .replace(
          '#include <opaque_fragment>',
          `// PLA at 220 C does not glow by itself; the faint warmth marks plastic
	// that is still soft and is part of the reading, not of the physics.
	if ( uMode < 0.5 ) outgoingLight += ( diffuseColor.rgb * 0.10 + vec3( 0.16, 0.045, 0.008 ) ) * melt;
	else outgoingLight = mix( outgoingLight, diffuseColor.rgb, 0.45 );
	gl_FragColor = vec4( outgoingLight, 1. );
	if ( uThermal > 0.5 ) gl_FragColor = vec4( tB / 300., 0., 0., 1. );`,
        );
    };
    m.customProgramCacheKey = () => `bead:${impostor ? 'strip' : 'prism'}`;
    return m;
  }

  setStyle(s: BeadStyle): void {
    for (const m of [this.prism, this.strip]) {
      m.color.copy(s.color);
      m.roughness = s.roughness;
    }
    this.plain.uniforms['roughness']!.value = s.roughness;
  }

  setEnvironment(map: THREE.Texture | null, k: number): void {
    for (const m of [this.prism, this.strip]) {
      if ((m.envMap === null) !== (map === null)) m.needsUpdate = true;
      m.envMap = map;
      m.envMapIntensity = k;
    }
  }

  setView(v: BeadView, thin: boolean): void {
    this.view = v;
    const i = BEAD_VIEWS.indexOf(v);
    this.uniforms.uMode.value = i;
    this.uniforms.uThin.value = v !== 'plastic' && thin ? 0.36 : 1;
    if (v !== 'plastic') this.uniforms.uRange.value.set(...this.ranges[v]);
  }
  getView(): BeadView {
    return this.view;
  }

  private readonly all = nothing();
  private readonly tall = nothing();

  /** The part in plan, without the purge line once it stands above that, up to the layer shown. */
  extent(): Extent | null {
    const b = this.tall.x1 >= this.tall.x0 ? this.tall : this.all;
    return b.x1 >= b.x0 ? { ...b, top: this.uniforms.uTopY.value } : null;
  }

  /** Machine time at which plastic was last laid, s. */
  private laid = -Infinity;
  /** Machine time since then, s. */
  idle(now: number): number {
    return now - this.laid;
  }

  /** Machine time from which nothing laid so far changes any more, s. */
  private settled = -Infinity;
  private revision = 0;
  private readonly last = { now: NaN, revision: -1 };

  /** Whether the plastic looks different at `now` than at the last call: laid, cooled, fallen, or another time shown. */
  changed(now: number): boolean {
    const { last, revision } = this;
    const same = revision === last.revision && (now === last.now || (now > last.now && last.now >= this.settled));
    Object.assign(last, { now, revision });
    // Also without a picture: setLoose() and lies() go by it.
    this.uniforms.uNow.value = now - this.base;
    return !same;
  }

  /** The part where it lies on the plate, also after it came loose; null while there is only the purge line. */
  lies(): Extent | null {
    const low = this.tall.x1 < this.tall.x0;
    const { x0, x1, y0, y1 } = low ? this.all : this.tall;
    if (low && !(Math.min(x1 - x0, y1 - y0) > LINE)) return null;
    const { uLoose, uNow, uShift, uPivot, uTopY } = this.uniforms;
    const top = uTopY.value;
    if (uNow.value <= uLoose.value.x) return { x0, x1, y0, y1, top };
    // As the shader moves it; the beads lie with -y as their z.
    const [s, p] = [uShift.value, uPivot.value];
    const out = nothing();
    for (const x of [x0, x1]) {
      for (const y of [y0, y1]) {
        const [dx, dz] = [x - p.x, -y - p.y];
        const to = [p.x + s.x + dx * s.z - dz * s.w, -(p.y + s.y + dx * s.w + dz * s.z)] as const;
        grow(out, ...to, ...to);
      }
    }
    return { ...out, top };
  }

  /** Set while plastic does not stick to the plate. */
  private loose: { reach: number; yaw: number; last: [number, number] } | null = null;

  /**
   * Tear the print off the plate, or let new plastic stick again. What has
   * moved stays where it is.
   */
  setLoose(on: boolean): void {
    const u = this.uniforms;
    if (!on) {
      if (this.loose) {
        u.uLoose.value.y = u.uNow.value;
        this.revision++;
      }
      this.loose = null;
      return;
    }
    if (this.loose || this.chunks.length === 0) return;
    // The print is what stands more than two layers high.
    const box = new THREE.Box3();
    for (const c of this.chunks) {
      const P = c.pos.array as Float32Array;
      for (let i = 8; i < (c.n + 2) * 4; i += 4) if (P[i + 1]! > OFF_PLATE && P[i + 3]! <= u.uNow.value) box.expandByPoint(this.tmp.set(P[i]!, P[i + 1]!, P[i + 2]!));
    }
    if (box.isEmpty()) return;
    const reach = Math.hypot(box.max.x - box.min.x, box.max.z - box.min.z) / 2 + 1;
    u.uPivot.value.set((box.min.x + box.max.x) / 2, (box.min.z + box.max.z) / 2, reach);
    u.uShift.value.set(0, 0, 1, 0);
    u.uLoose.value.set(u.uNow.value, 1e9, box.max.y);
    this.loose = { reach, yaw: 0, last: [NaN, NaN] };
    this.revision++;
  }

  /** The nozzle, in the space of the beads, pushes a loose print while it is over it. */
  private drag(x: number, z: number): void {
    const l = this.loose;
    if (!l) return;
    const [lx, lz] = l.last;
    l.last = [x, z];
    const s = this.uniforms.uShift.value;
    const p = this.uniforms.uPivot.value;
    const rx = x - p.x - s.x;
    const rz = z - p.y - s.y;
    const r2 = rx * rx + rz * rz;
    const dx = x - lx;
    const dz = z - lz;
    // Only a path that began and ended over the print pushes it: a jump of the clock does not.
    const from = Math.hypot(lx - p.x - s.x, lz - p.y - s.y);
    if (!(Math.abs(dx) + Math.abs(dz) > 0) || !(from <= l.reach) || r2 > l.reach * l.reach) return;
    // It slips under the nozzle, so it follows only part of the way.
    s.x = Math.max(-70 - p.x, Math.min(70 - p.x, s.x + dx * 0.3));
    s.y = Math.max(-70 - p.y, Math.min(70 - p.y, s.y + dz * 0.3));
    l.yaw += ((rx * dz - rz * dx) / Math.max(r2, l.reach * l.reach * 0.3)) * 0.3;
    s.z = Math.cos(l.yaw);
    s.w = Math.sin(l.yaw);
  }

  /**
   * Where the nozzle was at time t (as in TimedRecords.tEnd), in Klipper
   * space; false when no plastic had been laid yet.
   */
  pose(t: number, out: [number, number, number]): boolean {
    const at = t - this.base;
    const c = this.chunks.findLast((q) => q.n > 0 && (q.pos.array as Float32Array)[7]! <= at) ?? this.chunks[0];
    if (!c || c.n === 0) return false;
    const P = c.pos.array as Float32Array;
    const i = Math.max(1, this.begun(c, at));
    const t0 = P[i * 4 + 3]!;
    const t1 = P[(i + 1) * 4 + 3]!;
    const f = t1 > t0 ? Math.min(1, Math.max(0, (at - t0) / (t1 - t0))) : 1;
    const v = (k: number) => P[i * 4 + k]! + (P[(i + 1) * 4 + k]! - P[i * 4 + k]!) * f;
    out[0] = v(0);
    out[1] = -v(2);
    out[2] = v(1);
    return true;
  }

  clear(): void {
    this.source = [];
    this.loose = null;
    this.laid = this.settled = -Infinity;
    this.revision++;
    this.uniforms.uLoose.value.x = 1e9;
    for (const c of this.chunks) {
      this.group.remove(c.mesh);
      c.mesh.geometry.dispose();
      if (c.flat) {
        this.group.remove(c.flat.mesh);
        c.flat.mesh.geometry.dispose();
      }
    }
    this.chunks = [];
    this.layers.length = 0;
    Object.assign(this.all, nothing());
    Object.assign(this.tall, nothing());
    this.field.clear();
    this.records = 0;
    this.has = false;
    this.lastExtruded = false;
  }

  private newChunk(t0: number): Chunk {
    const g = new THREE.InstancedBufferGeometry();
    g.setAttribute('position', this.tpl.position);
    g.setIndex(this.tpl.index);
    const pos = new THREE.InstancedInterleavedBuffer(new Float32Array((CHUNK + 3) * 4), 4, 1);
    pos.setUsage(THREE.DynamicDrawUsage);
    (['pA', 'pB', 'pC', 'pD'] as const).forEach((n, i) => g.setAttribute(n, new THREE.InterleavedBufferAttribute(pos, 4, i * 4)));
    const m0 = new THREE.InstancedBufferAttribute(new Float32Array(CHUNK * 4), 4).setUsage(THREE.DynamicDrawUsage) as THREE.InstancedBufferAttribute;
    const m1 = new THREE.InstancedBufferAttribute(new Uint8Array(CHUNK * 4), 4, false).setUsage(THREE.DynamicDrawUsage) as THREE.InstancedBufferAttribute;
    g.setAttribute('m0', m0);
    g.setAttribute('m1', m1);
    g.instanceCount = 0;
    const mesh = new THREE.Mesh<THREE.InstancedBufferGeometry, THREE.Material>(g, this.strip);
    mesh.customDepthMaterial = this.depth;
    mesh.castShadow = mesh.receiveShadow = true;
    const c: Chunk = { mesh, pos, m0, m1, n: 0, box: new THREE.Box3(), sphere: new THREE.Sphere(), dirtyFrom: Infinity, dirtyTo: -1, t0, flat: null };
    g.boundingSphere = c.sphere;
    // Shadows always use the strips, whatever the view uses.
    mesh.onBeforeShadow = () => {
      const l = this.tpl.lod[2]!;
      g.setDrawRange(l[0], l[1]);
    };
    mesh.onAfterShadow = () => {
      const l = this.tpl.lod[(mesh.userData['lod'] as number | undefined) ?? 2]!;
      g.setDrawRange(l[0], l[1]);
    };
    const prev = this.chunks[this.chunks.length - 1];
    if (prev) {
      // Carry the last two points over.
      const s = prev.pos.array as Float32Array;
      const o = prev.n * 4;
      (pos.array as Float32Array).set(s.subarray(o, o + 8));
    }
    this.chunks.push(c);
    this.group.add(mesh);
    return c;
  }

  /** Everything that makes up the print so far; null for an empty plate or without `keeps`. */
  kept(): TimedRecords | null {
    const count = this.source.reduce((n, r) => n + r.count, 0);
    if (count === 0) return null;
    const all: TimedRecords = { count, f32: new Float32Array(count * 6), meta: new Uint32Array(count), tEnd: new Float64Array(count) };
    let at = 0;
    for (const r of this.source) {
      all.f32.set(r.f32, at * 6);
      all.meta.set(r.meta, at);
      all.tEnd.set(r.tEnd, at);
      at += r.count;
    }
    return all;
  }

  /** Puts a kept print back, which ended at `now`. */
  restore(r: TimedRecords, now: number): void {
    this.clear();
    const later = now - (r.tEnd[r.count - 1] ?? now);
    this.add({ ...r, tEnd: r.tEnd.map((t) => t + later) });
  }

  add(r: TimedRecords): void {
    if (this.keeps) this.source.push(r);
    this.revision++;
    for (let i = 0; i < r.count; i++) {
      this.at = i;
      const o = i * 6;
      const m = r.meta[i]!;
      this.record(r.f32[o]!, r.f32[o + 1]!, r.f32[o + 2]!, r.f32[o + 3]!, r.f32[o + 4]!, r.f32[o + 5]!, m & 0xffff, m >>> 24, r.tEnd[i]!);
    }
    this.flush();
  }

  /** The way lies outside of everything that was laid so far. */
  private beside(px: number, py: number, x: number, y: number): boolean {
    const [b, by] = [this.all, 3];
    return Math.min(px, x) > b.x1 + by || Math.max(px, x) < b.x0 - by || Math.min(py, y) > b.y1 + by || Math.max(py, y) < b.y0 - by;
  }

  private record(x: number, y: number, z: number, e: number, dt: number, temp: number, flags: number, fan: number, t: number): void {
    if (!this.has) this.base = t;
    // Plastic at first-layer height under a finished part or after homing: the
    // plate was cleared and a new print has begun.
    const top = this.layers[this.layers.length - 1];
    if (z > HOMED) this.homed = true;
    if (top && (top.z > 3 || this.homed) && z < 0.5 && (flags & FLAG_EXTRUDE) !== 0) {
      const { source, at } = this;
      this.clear();
      this.base = t;
      const now = source.at(-1);
      // With the move before, where the first bead starts.
      const from = Math.max(0, at - 1);
      if (now) this.source = [{ count: now.count - from, f32: now.f32.subarray(from * 6), meta: now.meta.subarray(from), tEnd: now.tEnd.subarray(from) }];
    }
    const px = this.lx;
    const py = this.ly;
    const pz = this.lz;
    const had = this.has;
    const len = had ? Math.hypot(x - px, y - py, z - pz) : 0;
    const start = this.lt;
    this.lx = x;
    this.ly = y;
    this.lz = z;
    this.lt = t;
    this.has = true;
    const area = len > 0.004 ? (e * FILAMENT_AREA) / len : 0;
    const extrude = had && (flags & FLAG_EXTRUDE) !== 0 && (flags & FLAG_CLOGGED) === 0 && area > MIN_AREA;
    if (!extrude) {
      this.lastExtruded = false;
      return;
    }
    const joined = this.lastExtruded && (flags & FLAG_DISCONTINUITY) === 0;
    // The highest support along the bead counts, so one missed cell of the
    // height field does not make a wall look unsupported.
    let floor = 0;
    for (const f of [0.1, 0.5, 0.9]) floor = Math.max(floor, this.field.under(px + (x - px) * f, py + (y - py) * f, z));
    const gap = z - floor;
    const [w, h] = beadShape(area, gap);
    const steps = Math.max(1, Math.ceil(len / 0.2));
    const nx = -(y - py) / len;
    const ny = (x - px) / len;
    for (let k = 0; k <= steps; k++) {
      const f = k / steps;
      const qx = px + (x - px) * f;
      const qy = py + (y - py) * f;
      this.field.add(qx, qy, z);
      this.field.add(qx + nx * w * 0.36, qy + ny * w * 0.36, z);
      this.field.add(qx - nx * w * 0.36, qy - ny * w * 0.36, z);
    }
    this.laid = t;
    this.settled = t + SETTLES;
    this.homed = false;
    const purged = this.beside(px, py, x, y);
    const v = dt > 0 ? len / dt : 0;
    const flow = dt > 0 ? (e * FILAMENT_AREA) / dt : 0;
    grow(this.all, px, py, x, y);
    if (z > OFF_PLATE) grow(this.tall, px, py, x, y);
    const L = this.layers[this.layers.length - 1];
    // A purge line can be two beads high. The part then begins lower, and beside
    // it: a seam that begins below its layer does so inside the part.
    if (L && L.z < 1 && z < L.z - 0.02 && purged) this.layers.length = 0;
    // A spiral vase rises while it is laid. There one turn is a layer: it lies on what the count has reached.
    this.climbed = joined && (this.climbed > 0 || z > pz) ? this.climbed + len : 0;
    if (!L || purged && this.layers.length === 0 || (z > L.z + SAME_LAYER && (this.climbed === 0 || (this.climbed > RAMP && floor >= L.z)))) this.layers.push({ z, tEnd: t, first: this.records });
    else if (z > L.z - SAME_LAYER) L.tEnd = t;
    const dx = (x - px) / len;
    const dy = (y - py) / len;
    const dz = (z - pz) / len;
    let c = this.chunks[this.chunks.length - 1];
    // Straight runs arrive in short time slices; one bead covers them, with
    // the width that holds their summed volume.
    if (c && c.n > 0 && joined && this.lastLen + len < 14 && dx * this.lastDir[0] + dy * this.lastDir[1] + dz * this.lastDir[2] > 0.99995 && Math.abs(gap - this.lastGap) < 0.02) {
      const total = this.lastLen + len;
      const mean = (this.lastArea * this.lastLen + area * len) / total;
      if (Math.abs(area - this.lastArea) < 0.02 * area || total < 4 || len < 1.6) {
        const i = c.n - 1;
        (c.pos.array as Float32Array).set([x, z, -y, t - this.base], (c.n + 1) * 4);
        const M = c.m0.array as Float32Array;
        const [mw, mh] = beadShape(mean, gap);
        M[i * 4] = mw;
        M[i * 4 + 1] = mh;
        M[i * 4 + 3] = (M[i * 4 + 3]! * this.lastLen + v * len) / total;
        this.lastLen = total;
        this.lastArea = mean;
        c.dirtyFrom = Math.min(c.dirtyFrom, i);
        c.dirtyTo = Math.max(c.dirtyTo, i);
        c.box.expandByPoint(this.tmp.set(x, z, -y));
        return;
      }
    }
    // Slots i..i+3 are the previous point, start, end and next point of bead
    // i. A free start needs its own point, so a hidden record moves there.
    if (!c || c.n >= CHUNK) c = this.newChunk(start);
    if (!joined) {
      if (c.n === 0) {
        this.point(c, 0, px, py, pz, start);
        this.point(c, 1, px, py, pz, start);
      } else {
        this.append(c, px, py, pz, start, 0, 0.1, 0.1, temp, 0, fan, 0);
        if (c.n >= CHUNK) c = this.newChunk(start);
      }
    } else {
      const pc = c.n > 0 ? c : this.chunks[this.chunks.length - 2];
      if (pc && pc.n > 0) {
        const k = pc.n - 1;
        const M = pc.m1.array as Uint8Array;
        M[k * 4] = M[k * 4]! | JOIN_END;
        pc.dirtyFrom = Math.min(pc.dirtyFrom, k);
        pc.dirtyTo = Math.max(pc.dirtyTo, k);
      }
    }
    this.append(c, x, y, z, t, FLAG_EXTRUDE | (joined ? JOIN_START : 0), w, h, temp, v, fan, flow);
    if (c.n === 1) {
      const prev = this.chunks[this.chunks.length - 2];
      if (prev) this.point(prev, CHUNK + 2, x, y, z, t);
    }
    this.lastExtruded = true;
    this.lastDir = [dx, dy, dz];
    this.lastArea = area;
    this.lastGap = gap;
    this.lastLen = len;
    this.records++;
  }

  private point(c: Chunk, slot: number, x: number, y: number, z: number, t: number): void {
    (c.pos.array as Float32Array).set([x, z, -y, t - this.base], slot * 4);
    c.dirtyFrom = Math.min(c.dirtyFrom, Math.max(0, slot - 3));
    c.dirtyTo = Math.max(c.dirtyTo, Math.min(CHUNK - 1, slot));
  }

  private append(c: Chunk, x: number, y: number, z: number, t: number, flags: number, w: number, h: number, temp: number, v: number, fan: number, flow: number): void {
    const i = c.n;
    (c.pos.array as Float32Array).set([x, z, -y, t - this.base], (i + 2) * 4);
    (c.m0.array as Float32Array).set([w, h, temp, v], i * 4);
    (c.m1.array as Uint8Array).set([flags, fan, Math.min(255, flow * 4), 0], i * 4);
    c.n++;
    c.dirtyFrom = Math.min(c.dirtyFrom, i);
    c.dirtyTo = Math.max(c.dirtyTo, i);
    if (flags & FLAG_EXTRUDE) {
      const P = c.pos.array as Float32Array;
      c.box.expandByPoint(this.tmp.set(x, z, -y));
      c.box.expandByPoint(this.tmp.set(P[(i + 1) * 4]!, P[(i + 1) * 4 + 1]!, P[(i + 1) * 4 + 2]!));
    }
  }

  private flush(): void {
    for (const c of this.chunks) {
      if (c.dirtyTo < 0) continue;
      const a = c.dirtyFrom;
      const n = c.dirtyTo - a + 1;
      c.pos.addUpdateRange(a * 4, Math.min((n + 3) * 4, c.pos.array.length - a * 4));
      c.m0.addUpdateRange(a * 4, n * 4);
      c.m1.addUpdateRange(a * 4, n * 4);
      c.pos.needsUpdate = c.m0.needsUpdate = c.m1.needsUpdate = true;
      c.mesh.geometry.instanceCount = c.n;
      c.box.getBoundingSphere(c.sphere);
      c.sphere.radius += 2;
      if (c.flat) this.expand(c, c.flat, a, Math.min(c.n, c.dirtyTo + 1));
      c.dirtyFrom = Infinity;
      c.dirtyTo = -1;
    }
  }

  private makeFlat(c: Chunk): Flat {
    const g = new THREE.BufferGeometry();
    const attr = (name: string, a: Float32Array | Uint8Array) => {
      const b = new THREE.BufferAttribute(a, 4).setUsage(THREE.DynamicDrawUsage) as THREE.BufferAttribute;
      g.setAttribute(name, b);
      return b;
    };
    const n = CHUNK * 16;
    const flat: Flat = {
      mesh: new THREE.Mesh(g, this.plain),
      attrs: [attr('pB', new Float32Array(n)), attr('pC', new Float32Array(n)), attr('m0', new Float32Array(n)), attr('m1', new Uint8Array(n))],
    };
    this.flatIdx ??= flatIndex();
    g.setIndex(this.flatIdx);
    g.boundingSphere = c.sphere;
    flat.mesh.renderOrder = -this.chunks.indexOf(c) / 1024;
    // It has no position attribute a ray could be tested against.
    flat.mesh.raycast = () => {};
    this.expand(c, flat, 0, c.n);
    this.group.add(flat.mesh);
    c.mesh.visible = false;
    return flat;
  }

  /** Copy beads a to b of a chunk to their vertices. */
  private expand(c: Chunk, flat: Flat, a: number, b: number): void {
    const from = [c.pos.array, c.pos.array, c.m0.array, c.m1.array];
    const skip = [1, 2, 0, 0];
    flat.attrs.forEach((attr, k) => {
      const src = from[k]!;
      const dst = attr.array;
      for (let i = a; i < b; i++)
        for (let v = 0; v < 4; v++)
          for (let q = 0; q < 4; q++) dst[(i * 4 + v) * 4 + q] = k === 3 && q === 3 ? v : src[(i + skip[k]!) * 4 + q]!;
      attr.addUpdateRange(a * 16, (b - a) * 16);
      attr.needsUpdate = true;
    });
  }

  /** Beads of a chunk that have begun by `now`, on the clock of the vertex times. */
  private begun(c: Chunk, now: number): number {
    const P = c.pos.array as Float32Array;
    let lo = 0;
    let hi = c.n;
    while (lo < hi) {
      const m = (lo + hi) >> 1;
      if (P[(m + 1) * 4 + 3]! < now) lo = m + 1;
      else hi = m;
    }
    return lo;
  }

  /**
   * Per frame: reveal up to `now` and pick a level of detail per chunk.
   * `nozzle` is its place in Klipper space, or null when a past layer is shown.
   */
  update(now: number, chamber: number, camera: THREE.PerspectiveCamera, viewH: number, nozzle: readonly [number, number, number] | null = null): void {
    this.uniforms.uNow.value = now - this.base;
    if (nozzle) this.drag(nozzle[0], -nozzle[1]);
    this.uniforms.uChamber.value = chamber;
    const pxAt1 = viewH / (2 * Math.tan((camera.fov * Math.PI) / 360));
    this.uniforms.uPx.value = pxAt1;
    this.uniforms.uTopY.value = (this.layers.find((l) => l.tEnd >= now) ?? this.layers.at(-1))?.z ?? 0;
    // Bounds are those of the plastic as it was laid.
    const culled = this.uniforms.uLoose.value.x === 1e9;
    this.triangles = 0;
    if (plain.on) {
      for (const c of this.chunks) {
        c.flat ??= this.makeFlat(c);
        const n = this.begun(c, now - this.base);
        c.flat.mesh.visible = n > 0;
        c.flat.mesh.frustumCulled = culled;
        c.flat.mesh.geometry.setDrawRange((CHUNK - n) * 6, n * 6);
        this.triangles += n * 2;
      }
      return;
    }
    for (const c of this.chunks) {
      this.tmp.copy(c.sphere.center).applyMatrix4(this.group.matrixWorld);
      const d = Math.max(20, this.tmp.distanceTo(camera.position) - c.sphere.radius);
      const px = pxAt1 / d;
      const lod = px > this.lodPx[0] ? 0 : px > this.lodPx[1] ? 1 : 2;
      if (c.mesh.userData['lod'] !== lod) {
        c.mesh.userData['lod'] = lod;
        c.mesh.material = lod === 2 ? this.strip : this.prism;
        const l = this.tpl.lod[lod]!;
        c.mesh.geometry.setDrawRange(l[0], l[1]);
      }
      c.mesh.visible = c.t0 <= now;
      c.mesh.frustumCulled = culled;
      this.triangles += (this.tpl.lod[lod]![1] / 3) * c.n;
    }
  }
}
