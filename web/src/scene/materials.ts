// Surface definitions for the printer. Colours and finishes are judged from
// photographs of the real machine; detail comes from textures.ts.
// SPDX-License-Identifier: GPL-2.0-or-later

import * as THREE from 'three';
import { plain, UNDER_FLOOR, usePlain, whitePixel } from './plain';
import type { DetailKind } from './textures';
import { WOUND, WOUND_FRAG, WOUND_VERT, WOUND_VERT_PARS } from './wound';

/** Uniforms shared by every patched material. */
export const shared = {
  uThermal: { value: 0 },
  uTime: { value: 0 },
  uSmudge: { value: null as THREE.Texture | null },
  uLed: { value: 0 },
  uDust: { value: 1 },
  /** 1 while surfaces inside the chamber are lit by its own cube map. */
  uProbe: { value: 0 },
  /** 1 while the rear panel and the spool are off. */
  uBare: { value: 0 },
  /** 0 whole, 1 taken apart. */
  uApart: { value: 0 },
  /** Outermost layer of the spool that shows at the flanges, and its picture from turns.ts. */
  uFirst: { value: 1 },
  tEnds: { value: null as THREE.Texture | null },
};
/** Part of a turn that one pixel covers, where single turns begin to fade and where only their mean is left; how much softer the grooves get by then. */
const FADE = new THREE.Vector3(0.16, 0.5, 1.6);
/** One sample per pixel shows steps and dots much earlier. */
const FADE_PLAIN = new THREE.Vector3(0.1, 0.27, 8);

/** Centre of the chamber cube map and the walls it is projected on, mm. */
export const PROBE = { at: [0, 235, 30], min: [-174, 44, -135], max: [174, 428, 190] } as const;
const glVec = (v: readonly number[]): string => `vec3( ${v.map((n) => n.toFixed(1)).join(', ')} )`;

/** Half length of the chamber lamp, mm. The spot light is stretched along x. */
const LED_HALF = 108;

let chunksPatched = false;
/**
 * The scene has one spot light, the chamber lamp. It is a bar, so each
 * fragment is lit from the nearest point on the bar and its shadow lookup is
 * stretched the same way.
 */
export function patchLightChunks(): void {
  if (chunksPatched) return;
  chunksPatched = true;
  const C = THREE.ShaderChunk;
  const swap = (src: string, from: string, to: string): string => {
    if (!src.includes(from)) throw new Error(`three.js shader changed: "${from}" not found`);
    return src.replace(from, to);
  };
  C.lights_pars_begin = swap(
    C.lights_pars_begin,
    'vec3 lVector = spotLight.position - geometryPosition;',
    `vec3 barAxis = ( viewMatrix * vec4( 1.0, 0.0, 0.0, 0.0 ) ).xyz;
		vec3 lVector = spotLight.position - geometryPosition;
		lVector -= barAxis * clamp( dot( lVector, barAxis ) * 0.86, -${LED_HALF.toFixed(1)}, ${LED_HALF.toFixed(1)} );`,
  );
  // Close to a line source the light falls off with 1/r, far away with 1/r^2.
  // The diodes sit flat on a strip, so output follows the cosine to its normal.
  // The added distance softens the first 100 mm: a camera exposed for the
  // chamber would clip there. Chosen by eye against photographs.
  C.lights_pars_begin = swap(
    C.lights_pars_begin,
    'light.color = spotLight.color * spotAttenuation;',
    `light.color = spotLight.color * spotAttenuation * saturate( angleCos ) * lightDistance * lightDistance / ( lightDistance * lightDistance + 16000.0 ) * lightDistance / sqrt( lightDistance * lightDistance + ${(LED_HALF * LED_HALF).toFixed(1)} );`,
  );
  const pcf = 'float getShadow( sampler2DShadow shadowMap,';
  C.shadowmap_pars_fragment = swap(
    C.shadowmap_pars_fragment,
    pcf,
    `float getBarShadow( sampler2DShadow m, vec2 size, float intensity, float bias, float radius, vec4 c ) {
			c.xyz /= c.w; c.z += bias;
			if ( c.x < 0.0 || c.x > 1.0 || c.y < 0.0 || c.y > 1.0 || c.z > 1.0 ) return 1.0;
			float phi = interleavedGradientNoise( gl_FragCoord.xy ) * PI2;
			vec2 r = vec2( 3.2, 1.0 ) * radius / size;
			float s = 0.0;
			for ( int i = 0; i < 7; i ++ ) s += texture( m, vec3( c.xy + vogelDiskSample( i, 7, phi ) * r, c.z ) );
			return mix( 1.0, s / 7.0, intensity );
		}
		${pcf}`,
  );
  C.lights_fragment_begin = swap(C.lights_fragment_begin, 'getShadow( spotShadowMap[ i ]', 'getBarShadow( spotShadowMap[ i ]');
}

export interface SurfaceSpec {
  color: THREE.ColorRepresentation;
  rough: number;
  metal?: number;
  kind?: DetailKind;
  /** Detail tile size in mm. */
  tile?: number;
  bump?: number;
  roughVar?: number;
  smudge?: number;
  dust?: number;
  /** Lit by the chamber probe instead of the room. */
  inside?: boolean;
  coat?: number;
  envGain?: number;
  glass?: boolean;
  /** Extra indirect light while the chamber lamp is on; the cube map holds only the first bounce. */
  bounce?: number;
  /** Share of light a glass pane lets through at normal incidence, linear RGB. */
  through?: readonly [number, number, number];
  opacity?: number;
  /** Trapezoidal screw thread along object y, right-handed: pitch in mm, four starts. */
  thread?: number;
  /** Wound filament: a value of WOUND in wound.ts. Its meshes need the attribute `turn`. */
  wound?: number;
}

const SPECS: Record<string, SurfaceSpec> = {
  shell: { color: 0x222224, rough: 0.5, kind: 'grain', tile: 17, bump: 0.32, roughVar: 0.14, smudge: 0.05, dust: 0.3 },
  liner: { color: 0x2b2b2f, rough: 0.64, kind: 'grain', tile: 15, bump: 0.36, roughVar: 0.14, smudge: 0.06, dust: 0.35, inside: true, bounce: 1.5 },
  frame: { color: 0x36373a, rough: 0.52, metal: 0.0, kind: 'powder', tile: 20, bump: 0.55, roughVar: 0.18, smudge: 0.05, dust: 0.35, inside: true, bounce: 1.5 },
  rod: { color: 0xc2c5c9, rough: 0.13, metal: 1, kind: 'polish', tile: 16, bump: 0.05, roughVar: 0.1, smudge: 0.12, inside: true },
  screw: { color: 0xb9b8b4, rough: 0.27, metal: 1, kind: 'polish', tile: 9, bump: 0.6, thread: 2, roughVar: 0.2, smudge: 0.2, inside: true },
  fastener: { color: 0x26262a, rough: 0.36, metal: 0.75, kind: 'polish', tile: 6, bump: 0.1, roughVar: 0.2, inside: true },
  alu: { color: 0xb6b9bd, rough: 0.34, metal: 1, kind: 'polish', tile: 12, bump: 0.12, roughVar: 0.25, smudge: 0.1, inside: true },
  strip: { color: 0xdfe2e5, rough: 0.34, metal: 0.55, kind: 'polish', tile: 14, bump: 0.08, roughVar: 0.2, smudge: 0.1 },
  pei: { color: 0x2a2a29, rough: 0.58, kind: 'pei', tile: 22, bump: 1.9, roughVar: 0.5, smudge: 0.05, dust: 0.15, inside: true },
  heater: { color: 0x3c2723, rough: 0.3, metal: 0.25, kind: 'polish', tile: 26, bump: 0.05, roughVar: 0.12, smudge: 0.25, inside: true },
  bedrim: { color: 0x7d8084, rough: 0.5, kind: 'grain', tile: 15, bump: 0.3, roughVar: 0.16, smudge: 0.12, dust: 0.4, inside: true },
  toolgrey: { color: 0x9a9d9f, rough: 0.52, kind: 'grain', tile: 13, bump: 0.34, roughVar: 0.18, smudge: 0.12, dust: 0.3, inside: true },
  toolgrey2: { color: 0x828588, rough: 0.52, kind: 'grain', tile: 13, bump: 0.34, roughVar: 0.18, smudge: 0.12, dust: 0.3, inside: true },
  black: { color: 0x1a1a1c, rough: 0.48, kind: 'grain', tile: 13, bump: 0.3, roughVar: 0.18, smudge: 0.12, dust: 0.4, inside: true },
  joint: { color: 0x0c0c0d, rough: 1, kind: 'grain', tile: 13, bump: 0, roughVar: 0 },
  sock: { color: 0x141414, rough: 0.66, kind: 'rubber', tile: 10, bump: 0.35, roughVar: 0.2, dust: 0.9, inside: true },
  rubber: { color: 0x121213, rough: 0.78, kind: 'rubber', tile: 10, bump: 0.3, roughVar: 0.15, dust: 0.7, inside: true },
  clip: { color: 0x8c1024, rough: 0.36, kind: 'grain', tile: 12, bump: 0.16, roughVar: 0.12, inside: true },
  brass: { color: 0xc79a45, rough: 0.3, metal: 1, kind: 'polish', tile: 9, bump: 0.12, roughVar: 0.25, smudge: 0.2, inside: true },
  copper: { color: 0xc8643a, rough: 0.27, metal: 1, kind: 'polish', tile: 9, bump: 0.1, roughVar: 0.25, smudge: 0.2, inside: true },
  nozzle: { color: 0xaea99e, rough: 0.33, metal: 1, kind: 'polish', tile: 5, bump: 0.16, roughVar: 0.35, smudge: 0.4, inside: true },
  // The panes are smoked brown acrylic. The share is read from one photo of the
  // lid in front of a brick wall, inside against outside the pane.
  glass: { color: 0x0b0908, rough: 0.05, glass: true, opacity: 0.03, smudge: 0.32, through: [0.47, 0.45, 0.43] },
  lidglass: { color: 0x101112, rough: 0.05, glass: true, opacity: 0.03, smudge: 0.4, through: [0.335, 0.32, 0.305] },
  led: { color: 0x222222, rough: 0.6, inside: true },
  pcbblack: { color: 0x0d0e10, rough: 0.34, kind: 'polish', tile: 20, bump: 0.03, roughVar: 0.1, inside: true },
  pcbgreen: { color: 0x0d4a26, rough: 0.32, kind: 'polish', tile: 20, bump: 0.03, roughVar: 0.1, inside: true },
  chip: { color: 0x151517, rough: 0.5, kind: 'grain', tile: 7, bump: 0.22, roughVar: 0.12, inside: true },
  chiptop: { color: 0xffffff, rough: 0.52, inside: true },
  sink: { color: 0xc4c6c9, rough: 0.36, metal: 1, kind: 'polish', tile: 8, bump: 0.1, roughVar: 0.2, inside: true },
  white: { color: 0xd9d7cf, rough: 0.5, kind: 'grain', tile: 9, bump: 0.12, roughVar: 0.12, inside: true },
  yellow: { color: 0xe0ac12, rough: 0.46, kind: 'grain', tile: 9, bump: 0.1, inside: true },
  blue: { color: 0x174fae, rough: 0.46, kind: 'grain', tile: 9, bump: 0.1, inside: true },
  red: { color: 0xb3141b, rough: 0.44, kind: 'grain', tile: 9, bump: 0.1, inside: true },
  psu: { color: 0x9b9ea1, rough: 0.42, metal: 0.9, kind: 'powder', tile: 24, bump: 0.12, roughVar: 0.2, smudge: 0.08, inside: true },
  label: { color: 0xe9e8e3, rough: 0.44 },
  motor: { color: 0x141416, rough: 0.4, metal: 0.3, kind: 'powder', tile: 16, bump: 0.22, roughVar: 0.15, inside: true },
  tape: { color: 0xd8b01c, rough: 0.5 },
  filter: { color: 0xb4b2aa, rough: 0.9, kind: 'rubber', tile: 8, bump: 0.8, inside: true, envGain: 1.6 },
  foam: { color: 0x38383a, rough: 0.95, kind: 'pei', tile: 16, bump: 1.6, roughVar: 0.1, inside: true },
  // The film of the resistive touch panel blurs reflections.
  screenglass: { color: 0x050506, rough: 0.24, smudge: 0.3 },
  lcd: { color: 0x000000, rough: 0.1 },
  chain: { color: 0x232324, rough: 0.4, kind: 'grain', tile: 9, bump: 0.22, roughVar: 0.14, smudge: 0.08, dust: 0.5, inside: true },
  wire: { color: 0x17171a, rough: 0.46, kind: 'grain', tile: 9, bump: 0.12, roughVar: 0.12, dust: 0.3, inside: true },
  // The table. Its colour is a photograph of the veneer.
  oak: { color: 0xebebeb, rough: 0.5, kind: 'grain', tile: 31, bump: 0.12, roughVar: 0.12, smudge: 0.03, dust: 0.1 },
  steel: { color: 0x2b2c2f, rough: 0.5, kind: 'powder', tile: 20, bump: 0.4, roughVar: 0.16 },
  filament: { color: 0xe3d51c, rough: 0.22, inside: true },
};

/** Material names the generator may use. */
export const SURFACE_NAMES: readonly string[] = Object.keys(SPECS);

export interface SurfaceTextures {
  /** Empty for the simplified picture. */
  detail: Partial<Record<DetailKind, THREE.Texture>>;
  /** Enclosure occlusion by surface group: how open a point is within 90 mm. */
  ao: Map<string, THREE.Texture>;
  /** Same atlas as `ao` body: how much of the room a point sees. */
  sky: THREE.Texture;
}

const VERT_PARS = /* glsl */ `#include <common>
varying vec3 vOP; varying vec3 vON; varying float vUpN; varying vec3 vWP;
#ifdef HAS_AO
attribute vec2 aoUv; varying vec2 vAO;
#endif
${WOUND_VERT_PARS}`;
const VERT_MAIN = /* glsl */ `#include <begin_vertex>
vOP = position; vON = normal; vUpN = normalize( mat3( modelMatrix ) * normal ).y; vWP = ( modelMatrix * vec4( position, 1.0 ) ).xyz;
#ifdef HAS_AO
vAO = aoUv;
#endif
${WOUND_VERT}`;
const FRAG_PARS = /* glsl */ `#include <common>
varying vec3 vOP; varying vec3 vON; varying float vUpN; varying vec3 vWP;
uniform float uBoxed; uniform float uProbe; uniform float uThermal; uniform float uTempC; uniform float uTempGrad; uniform float uDust;
uniform mat3 normalMatrix;
#ifdef HAS_AO
uniform sampler2D tAO; uniform sampler2D tSky; uniform float uOutside; uniform float uBare; uniform float uApart; varying vec2 vAO;
#endif
#ifdef HAS_DETAIL
uniform sampler2D tDetail; uniform vec4 uDS; uniform float uThread;
#endif
#ifdef HAS_SMUDGE
uniform sampler2D uSmudge; uniform vec2 uSM;
#endif
${WOUND_FRAG}`;
export const FRAG_ROUGH = /* glsl */ `
float roughnessFactor = roughness;
vec3 oN = normalize( vON );
#ifdef WOUND
float woundOpen = wound( oN, diffuseColor.rgb, roughnessFactor );
#endif
vec3 tw = abs( oN ); tw *= tw; tw *= tw; tw /= ( tw.x + tw.y + tw.z );
vec3 dGrad = vec3( 0.0 );
#ifdef HAS_DETAIL
{
	vec4 a = texture2D( tDetail, vOP.zy * uDS.x ), b = texture2D( tDetail, vOP.xz * uDS.x + 0.31 ), c = texture2D( tDetail, vOP.xy * uDS.x + 0.67 );
	dGrad = tw.x * vec3( 0.0, a.g - 0.5, a.r - 0.5 ) + tw.y * vec3( b.r - 0.5, 0.0, b.g - 0.5 ) + tw.z * vec3( c.rg - 0.5, 0.0 );
	float dr = a.b * tw.x + b.b * tw.y + c.b * tw.z;
	roughnessFactor += ( dr - 0.5 ) * uDS.z;
	diffuseColor.rgb *= 0.94 + 0.12 * dr;
	if ( uThread > 0.0 ) {
		float q = vOP.y / uThread;
		float f = fract( q + 4.0 * atan( vON.z, vON.x ) / PI2 );
		// Fade by the footprint of one pixel; atan jumps, so only height counts.
		float vis = 1.0 - smoothstep( 0.25, 0.7, fwidth( q ) );
		float flank = smoothstep( 0.14, 0.2, f ) * ( 1.0 - smoothstep( 0.3, 0.36, f ) ) - smoothstep( 0.64, 0.7, f ) * ( 1.0 - smoothstep( 0.8, 0.86, f ) );
		float root = smoothstep( 0.2, 0.32, f ) * ( 1.0 - smoothstep( 0.68, 0.8, f ) );
		dGrad.y += flank * vis * 1.1;
		roughnessFactor += 0.22 * ( 1.0 - vis );
		diffuseColor.rgb *= mix( 0.62, 1.0 - 0.72 * root, vis );
	}
}
#endif
#ifdef HAS_SMUDGE
{
	vec2 q = tw.x > 0.5 ? vOP.zy : ( tw.y > 0.5 ? vOP.xz : vOP.xy );
	vec4 s = texture2D( uSmudge, q / 210.0 );
	float s2 = texture2D( uSmudge, q.yx / 77.0 + 0.4 ).r;
	roughnessFactor += ( ( s.r - 0.5 ) * 0.7 + ( s2 - 0.5 ) * 0.5 + s.g * 0.55 ) * uSM.x + s.b * uSM.x * 0.5;
	float up = smoothstep( 0.5, 1.0, vUpN );
	float dust = uSM.y * uDust * ( 0.018 + 0.10 * up * ( 0.35 + s.r ) ) * ( 0.3 + s.a );
	diffuseColor.rgb = mix( diffuseColor.rgb, vec3( 0.42, 0.40, 0.37 ), clamp( dust, 0.0, 0.5 ) );
	roughnessFactor = mix( roughnessFactor, 0.85, clamp( dust * 2.0, 0.0, 0.6 ) );
}
#endif
roughnessFactor = clamp( roughnessFactor, 0.04, 1.0 );
`;
const FRAG_NORMAL = /* glsl */ `
#ifdef HAS_DETAIL
{
	vec3 p = oN - uDS.y * ( dGrad - dot( dGrad, oN ) * oN );
	normal = normalize( normalMatrix * p );
	#ifdef DOUBLE_SIDED
	normal *= faceDirection;
	#endif
}
#endif
`;
const FRAG_AO = /* glsl */ `
#ifdef WOUND
reflectedLight.indirectSpecular *= woundGloss;
reflectedLight.directSpecular *= woundGloss;
#endif
#ifdef HAS_AO
{
	float aoS = texture2D( tAO, vAO ).r;
	// Baked with rear panel and spool; without them the faces to the rear see the room.
	float bare = 0.6 * uBare * smoothstep( 0.2, 0.6, - vON.z ) * smoothstep( 130.0, 140.0, - vWP.z );
	aoS = max( aoS, bare );
	// Baked with the printer whole: a face behind a panel comes into the room when the panel goes.
	aoS = mix( aoS, 0.5 + 0.5 * aoS, uApart );
	float ao = aoS;
	ao *= mix( 1.0, mix( 0.12, 1.0, max( max( texture2D( tSky, vAO ).r, bare ), 0.6 * uApart ) ), uOutside );
	ao *= ${UNDER_FLOOR};
	float dnv = saturate( dot( geometryNormal, geometryViewDir ) );
	reflectedLight.indirectDiffuse *= ao;
	reflectedLight.indirectSpecular *= computeSpecularOcclusion( dnv, ao, material.roughness );
	reflectedLight.directDiffuse *= mix( 0.45, 1.0, aoS );
	// The rear light casts no shadow, so grooves would glint without this.
	reflectedLight.directSpecular *= mix( 0.04, 1.0, aoS * aoS );
}
#endif
`;
// In the thermal view the colour target carries degrees Celsius / 300 in red.
const FRAG_OUT = /* glsl */ `
#ifdef GLASS
// A rounded edge thinner than a pixel would flash in every tenth pixel along it.
totalSpecular *= 1.0 - smoothstep( 0.3, 1.0, length( fwidth( vNormal ) ) );
gl_FragColor = vec4( totalDiffuse * diffuseColor.a + totalSpecular + totalEmissiveRadiance, clamp( diffuseColor.a + 0.6 * dot( totalSpecular, vec3( 0.3333 ) ), 0.0, 1.0 ) );
#else
// Alpha is how much occlusion post.ts adds. Wound filament has its own; a gap
// thinner than a pixel of that pass would come out as black dashes.
#ifdef WOUND
gl_FragColor = vec4( outgoingLight, 0.25 );
#else
gl_FragColor = vec4( outgoingLight, 1.0 );
#endif
#endif
if ( uThermal > 0.5 ) {
	float facing = saturate( dot( normal, normalize( vViewPosition ) ) );
	float t = uTempC + uTempGrad * clamp( ( vWP.y - 200.0 ) / 200.0, -1.0, 1.0 );
	t -= ( 1.0 - facing ) * 0.05 * max( t - 18.0, 0.0 );
	gl_FragColor = vec4( t / 300.0, 0.0, 0.0, 1.0 );
}
`;

/**
 * The cube map is taken at one point. Reflections are looked up where the ray
 * meets the chamber walls, so a rod at the rear mirrors the door as a narrow
 * strip and not as if it stood at the centre.
 */
function boxedEnv(): string {
  const src = THREE.ShaderChunk.envmap_physical_pars_fragment;
  const at = 'reflectVec = transformDirectionByInverseViewMatrix( reflectVec, viewMatrix );';
  if (!src.includes(at)) throw new Error('three.js shader changed: reflection lookup not found');
  const facing = 'vec3 worldNormal = transformNormalByInverseViewMatrix( normal, viewMatrix );';
  if (!src.includes(facing)) throw new Error('three.js shader changed: irradiance lookup not found');
  // Most light enters at the top front, by the lid and the door. From the side
  // walls these openings stand more in view than from the centre, where the
  // cube map was taken, so the lookup leans that way. Strength chosen by eye.
  return src.replace(facing, `${facing}
			if ( uBoxed * uProbe > 0.5 ) worldNormal = normalize( worldNormal + 1.0 * normalize( vec3( 0.0, ${PROBE.max[1].toFixed(1)}, ${PROBE.max[2].toFixed(1)} ) - vWP ) );`).replace(at, `${at}
			if ( uBoxed * uProbe > 0.5 ) {
				vec3 p = clamp( vWP, ${glVec(PROBE.min)}, ${glVec(PROBE.max)} );
				vec3 r = reflectVec + vec3( 1e-5 );
				vec3 q = max( ( ${glVec(PROBE.min)} - p ) / r, ( ${glVec(PROBE.max)} - p ) / r );
				reflectVec = normalize( p + reflectVec * min( q.x, min( q.y, q.z ) ) - ${glVec(PROBE.at)} );
			}`);
}

/**
 * The room light is one direction with a sharp shadow. In the chamber the real
 * soft boxes are partly hidden by the opening everywhere, so there it counts
 * for less and the light of the cube map for more. Share chosen by eye against
 * photographs.
 */
function keyInside(): string {
  const src = THREE.ShaderChunk.lights_fragment_begin;
  const at = 'getDirectionalLightInfo( directionalLight, directLight );';
  if (!src.includes(at)) throw new Error('three.js shader changed: directional light not found');
  return src.replace(at, `${at}\n\t\tdirectLight.color *= mix( 1.0, 0.4, uBoxed * uProbe );`);
}

export type Surface = THREE.MeshStandardMaterial & {
  temp: { value: number };
  /** Wound filament: where the layer over this one ends, along the axis of the mesh, mm. */
  edge: { value: number };
  grad: { value: number };
  spec: SurfaceSpec;
  /** Has baked shade, so its meshes need a place in that atlas (`aoUv`). */
  baked: boolean;
};

/** Build one surface. `ao` selects the baked occlusion atlas. */
export function makeSurface(name: string, tex: SurfaceTextures, ao: string | null, override: Partial<SurfaceSpec> = {}): Surface {
  const base = SPECS[name];
  if (!base) throw new Error(`No surface for material "${name}"`);
  const s: SurfaceSpec = { ...base, ...override };
  const m = new THREE.MeshStandardMaterial({
    name,
    color: s.color,
    roughness: s.rough,
    metalness: s.metal ?? 0,
  }) as Surface;
  m.spec = s;
  m.temp = { value: 24 };
  m.edge = { value: 1e4 };
  m.grad = { value: 0 };
  m.envMapIntensity = s.envGain ?? 1;
  if (s.glass) {
    m.transparent = true;
    m.opacity = s.opacity ?? 0.4;
    m.premultipliedAlpha = true;
    m.depthWrite = false;
  }
  const aoTex = ao ? tex.ao.get(ao) : undefined;
  m.baked = aoTex !== undefined;
  // One program serves all opaque surfaces: unused features are set to zero
  // instead of compiled out, because linking costs more than the lookups.
  const flags = ['HAS_AO', 'HAS_DETAIL', 'HAS_SMUDGE', s.glass ? 'GLASS' : '', s.wound ? 'WOUND' : '', s.wound === WOUND.ends ? 'WOUND_ENDS' : ''].filter(Boolean);
  m.defines = { ...m.defines };
  for (const f of flags) m.defines[f] = '';
  m.onBeforeCompile = (sh) => {
    sh.uniforms['uProbe'] = shared.uProbe;
    sh.uniforms['uBoxed'] = { value: s.inside ? 1 : 0 };
    sh.uniforms['uThermal'] = shared.uThermal;
    sh.uniforms['uDust'] = shared.uDust;
    sh.uniforms['uTempC'] = m.temp;
    sh.uniforms['uTempGrad'] = m.grad;
    sh.uniforms['tAO'] = { value: aoTex ?? whitePixel() };
    sh.uniforms['tSky'] = { value: tex.sky };
    // Only the enclosure atlas has a sky map.
    sh.uniforms['uOutside'] = { value: s.inside || ao !== 'body' ? 0 : 1 };
    sh.uniforms['uApart'] = shared.uApart;
    sh.uniforms['uBare'] = ao === 'body' ? shared.uBare : { value: 0 };
    sh.uniforms['tDetail'] = { value: tex.detail[s.kind ?? 'polish'] ?? null };
    sh.uniforms['uDS'] = { value: new THREE.Vector4(1 / (s.tile ?? 14), s.kind ? (s.bump ?? 0.3) * 1.6 : 0, s.roughVar ?? 0, 0) };
    sh.uniforms['uThread'] = { value: s.thread ?? 0 };
    sh.uniforms['uSmudge'] = shared.uSmudge;
    sh.uniforms['uSM'] = { value: new THREE.Vector2(s.smudge ?? 0, s.dust ?? 0) };
    if (s.wound) {
      sh.uniforms['uWound'] = { value: s.wound };
      sh.uniforms['uEdge'] = m.edge;
      sh.uniforms['uFirst'] = shared.uFirst;
      sh.uniforms['tEnds'] = shared.tEnds;
      sh.uniforms['uFade'] = { value: plain.on ? FADE_PLAIN : FADE };
    }
    if (plain.on) return usePlain(sh);
    sh.vertexShader = sh.vertexShader.replace('#include <common>', VERT_PARS).replace('#include <begin_vertex>', VERT_MAIN);
    sh.fragmentShader = sh.fragmentShader
      .replace('#include <common>', FRAG_PARS)
      .replace('#include <roughnessmap_fragment>', FRAG_ROUGH)
      .replace('#include <lights_fragment_begin>', keyInside())
      .replace('#include <normal_fragment_maps>', FRAG_NORMAL)
      .replace('#include <envmap_physical_pars_fragment>', boxedEnv())
      .replace('#include <aomap_fragment>', FRAG_AO)
      .replace('#include <opaque_fragment>', FRAG_OUT)
      .replace('#include <premultiplied_alpha_fragment>', '');
  };
  m.customProgramCacheKey = () => `${plain.on ? 'plain' : 'surface'}:${flags.join(',')}`;
  return m;
}

export const PANE_FILTER = 'pane filter';

/** `uClear` goes from 0, the real pane, to 1, almost no colour. */
export type PaneFilter = THREE.Mesh<THREE.BufferGeometry, THREE.ShaderMaterial & { uniforms: { uClear: { value: number } } }>;

/**
 * The light a pane absorbs. Drawn before the pane itself, which adds only what
 * it reflects. The path through the slab grows with the angle, and along the
 * cut edges it is long, so those are dark lines.
 */
export function paneFilter(pane: THREE.BufferGeometry, through: readonly [number, number, number]): PaneFilter {
  pane.computeBoundingBox();
  const size = pane.boundingBox!.getSize(new THREE.Vector3());
  const least = Math.min(size.x, size.y, size.z);
  const thin = new THREE.Vector3(Number(size.x === least), Number(size.y === least), Number(size.z === least));
  const mesh = new THREE.Mesh(
    pane,
    new THREE.ShaderMaterial({
      uniforms: { uClear: { value: 0 }, uThrough: { value: new THREE.Vector3(...through) }, uThin: { value: thin } },
      vertexShader: `uniform vec3 uThin; varying vec3 vN; varying vec3 vV; varying float vEdge;
void main() {
	vec4 p = modelViewMatrix * vec4( position, 1.0 );
	vN = normalMatrix * normal; vV = - p.xyz; vEdge = 1.0 - abs( dot( normal, uThin ) );
	gl_Position = projectionMatrix * p;
}`,
      fragmentShader: `uniform float uClear; uniform vec3 uThrough; varying vec3 vN; varying vec3 vV; varying float vEdge;
void main() {
	// Samples outside a thin triangle extrapolate, hence the clamps.
	float c = clamp( abs( dot( normalize( vN ), normalize( vV ) ) ), 0.0, 1.0 );
	float inside = sqrt( 1.0 - ( 1.0 - c * c ) / 2.22 );
	float f = 0.04 + 0.96 * pow( 1.0 - c, 5.0 );
	gl_FragColor = vec4( pow( uThrough, vec3( mix( ( 1.0 - 0.85 * uClear ) / inside, 4.0, clamp( vEdge, 0.0, 1.0 ) ) ) ) * ( 1.0 - f ), 1.0 );
}`,
      blending: THREE.MultiplyBlending,
      premultipliedAlpha: true,
      transparent: true,
      depthWrite: false,
    }),
  ) as PaneFilter;
  mesh.name = PANE_FILTER;
  mesh.renderOrder = 9;
  mesh.raycast = () => {};
  return mesh;
}
