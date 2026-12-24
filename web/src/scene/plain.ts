// The simplified picture for browsers that draw without a graphics card. One
// small shader for all surfaces: no shadows, reflections or surface texture.
// Colours, temperatures, moving parts and the display are those of the full
// picture.
// SPDX-License-Identifier: GPL-2.0-or-later

import * as THREE from 'three';
import type { Place, RoomLight } from './env';
import { WOUND_FRAG, WOUND_VERT, WOUND_VERT_PARS } from './wound';

/** Set once, before the first material is compiled or by Stage.simplify(). */
export const plain = { on: false };

/** GLSL factor: feet and frame below the floor of the chamber get next to nothing of its light. */
export const UNDER_FLOOR = 'mix( 1.0, mix( 0.15, 1.0, smoothstep( 38.0, 44.0, vWP.y ) ), uBoxed * uProbe )';

/**
 * Light on a white surface that faces +x, +y, +z, -x, -y, -z. Rendered from
 * the environment maps of env.ts and room.ts and from the chamber probe of the full
 * picture, times the intensity stage.ts gives them. `lamp` is what the
 * chamber gains when its lamp is on.
 */
const AMBIENT: Record<Place, Record<RoomLight, Record<'room' | 'chamber' | 'lamp', readonly number[]>>> = {
  room: {
    studio: {
      room: [0.235, 1.08, 0.863, 1.4, 0.28, 0.26],
      chamber: [0.134, 0.188, 0.185, 0.093, 0.094, 0.083],
      lamp: [0.025, 0.091, 0.124, 0.024, 0.009, 0],
    },
    dark: {
      room: [0.0145, 0.0244, 0.0239, 0.0312, 0.0111, 0.0141],
      chamber: [0.014, 0.022, 0.013, 0.013, 0.017, 0.017],
      lamp: [0.015, 0.078, 0.113, 0.014, 0, 0],
    },
  },
  paper: {
    studio: {
      room: [0.323, 0.66, 0.469, 0.441, 0.252, 0.278],
      chamber: [0.107, 0.263, 0.295, 0.099, 0.085, 0.06],
      lamp: [0.025, 0.091, 0.124, 0.024, 0.009, 0],
    },
    dark: {
      room: [0.015, 0.023, 0.013, 0.032, 0.006, 0.017],
      chamber: [0.014, 0.022, 0.013, 0.013, 0.017, 0.017],
      lamp: [0.015, 0.078, 0.113, 0.014, 0, 0],
    },
  },
};
const TINT: Record<Place, Record<RoomLight, THREE.Color>> = {
  room: { studio: new THREE.Color(1.02, 1, 0.97), dark: new THREE.Color(0.9, 0.98, 1.2) },
  paper: { studio: new THREE.Color(0.99, 1, 1.01), dark: new THREE.Color(0.86, 0.97, 1.2) },
};
const LAMP_TINT = new THREE.Color(1.03, 1, 0.95);

const pair = () => ({ value: [new THREE.Vector3(), new THREE.Vector3()] });
const uniforms = {
  uRoomAmb: pair(),
  uBoxAmb: pair(),
  uTint: { value: new THREE.Color(1, 1, 1) },
  /** Key and rim light: direction and intensity. */
  uSun: { value: [new THREE.Vector4(), new THREE.Vector4()] },
  /** Part of each that reaches surfaces inside the machine. */
  uSunIn: { value: new THREE.Vector2() },
  uLamp: { value: new THREE.Vector4() },
  /** 1 while the chamber is closed around what is in it. */
  uProbe: { value: 1 },
};

export interface PlainLight {
  place: Place;
  room: RoomLight;
  key: THREE.DirectionalLight;
  rim: THREE.DirectionalLight;
  lamp: THREE.SpotLight;
  /** Chamber lamp, 0 to 1. */
  level: number;
  /** Of the indirect light in the chamber. */
  gain: number;
  /** The rear panel is off, so the rim light reaches the boards. */
  bay: boolean;
  /** Taken apart, inner parts lie in the light of the room. */
  apart: boolean;
}

export function setPlainLight(l: PlainLight): void {
  const a = AMBIENT[l.place][l.room];
  const box = a.chamber.map((v, i) => (v + l.level * a.lamp[i]!) * l.gain);
  for (const i of [0, 1]) {
    uniforms.uRoomAmb.value[i]!.fromArray(a.room, i * 3);
    uniforms.uBoxAmb.value[i]!.fromArray(box, i * 3);
  }
  uniforms.uTint.value.copy(TINT[l.place][l.room]);
  // In the dark the chamber lamp is the only light that matters.
  if (l.room === 'dark') uniforms.uTint.value.lerp(LAMP_TINT, l.level);
  [l.key, l.rim].forEach((d, i) => {
    const v = d.position.clone().sub(d.target.position).normalize();
    uniforms.uSun.value[i]!.set(v.x, v.y, v.z, d.intensity);
  });
  // Judged against the shadows of the full picture.
  uniforms.uSunIn.value.set(0.3, l.bay ? 1 : 0.05);
  uniforms.uProbe.value = l.apart ? 0 : 1;
  const p = l.lamp.position;
  uniforms.uLamp.value.set(p.x, p.y, p.z, l.lamp.intensity);
}

/** Lamp shape and falloff as in patchLightChunks(); cone as in stage.ts. */
const LIGHT = /* glsl */ `
uniform vec3 uRoomAmb[ 2 ]; uniform vec3 uBoxAmb[ 2 ]; uniform vec3 uTint; uniform vec4 uSun[ 2 ]; uniform vec2 uSunIn; uniform vec4 uLamp; uniform float uProbe;
// GGX lobe times pi / 4, without the visibility term.
float lobe( float nh, float a2 ) { float d = nh * nh * ( a2 - 1. ) + 1.; return 0.25 * a2 / ( d * d ); }
float around( vec3 n, vec3 p, vec3 m ) { return dot( n * n, mix( m, p, step( 0., n ) ) ); }
vec3 lit( vec3 N, vec3 V, vec3 P, vec3 base, float rough, float metal, float boxed, float ao, float direct ) {
	float nv = saturate( dot( N, V ) ), in2 = boxed * uProbe;
	vec3 hi = mix( uRoomAmb[ 0 ], uBoxAmb[ 0 ], in2 ), lo = mix( uRoomAmb[ 1 ], uBoxAmb[ 1 ], in2 );
	vec3 F = mix( vec3( 0.04 ), base, metal ), kd = base * ( 1. - metal );
	float f5 = 1. - nv; f5 *= f5 * f5 * f5 * f5;
	vec3 Fa = F + ( max( vec3( 1. - rough ), F ) - F ) * f5;
	vec3 c = ( kd * around( N, hi, lo ) + Fa * around( normalize( mix( reflect( - V, N ), N, rough * rough ) ), hi, lo ) ) * uTint * ao;
	float a2 = max( rough * rough * rough * rough, 0.004 );
	for ( int i = 0; i < 2; i ++ ) {
		vec3 L = uSun[ i ].xyz;
		float e = max( dot( N, L ), 0. ) * uSun[ i ].w * RECIPROCAL_PI * mix( 1., i == 0 ? uSunIn.x : uSunIn.y, in2 );
		c += ( kd + F * lobe( saturate( dot( N, normalize( L + V ) ) ), a2 ) ) * e * direct;
	}
	if ( boxed > 0.5 ) {
		vec3 d = uLamp.xyz - P; d.x -= clamp( d.x * 0.86, -108., 108. );
		float q = dot( d, d ), l = sqrt( q ); d /= l;
		float ca = dot( d, vec3( 0., 0.8195, 0.5731 ) );
		float e = uLamp.w * RECIPROCAL_PI * smoothstep( 0.2867, 0.8021, ca ) * saturate( ca ) * l / ( ( q + 16000. ) * sqrt( q + 11664. ) ) * max( dot( N, d ), 0. );
		// The rear wall and the floor of the chamber keep the light off the boards.
		e *= mix( 1., smoothstep( -139., -133., P.z ) * smoothstep( 38., 44., P.y ), uProbe );
		c += ( kd + F * lobe( saturate( dot( N, normalize( d + V ) ) ), a2 ) ) * e * direct;
	}
	return c;
}
`;

const VERT = /* glsl */ `
#include <common>
#include <uv_pars_vertex>
attribute vec2 aoUv;
varying vec3 vN; varying vec3 vWP; varying vec2 vAO;
${WOUND_VERT_PARS}
void main() {
	#include <uv_vertex>
	${WOUND_VERT}
	vec3 p = position, n = normal;
	#ifdef USE_INSTANCING
	p = ( instanceMatrix * vec4( p, 1. ) ).xyz; n = mat3( instanceMatrix ) * n;
	#endif
	vWP = ( modelMatrix * vec4( p, 1. ) ).xyz; vN = mat3( modelMatrix ) * n; vAO = aoUv;
	gl_Position = projectionMatrix * viewMatrix * vec4( vWP, 1. );
}`;

const FRAG = /* glsl */ `
#include <common>
#include <uv_pars_fragment>
#include <map_pars_fragment>
#include <emissivemap_pars_fragment>
uniform vec3 diffuse, emissive; uniform float roughness, metalness, opacity, uBoxed, uThermal, uTempC, uTempGrad, uOutside, uBare, uApart; uniform vec2 uSM; uniform sampler2D tAO, tSky;
varying vec3 vN; varying vec3 vWP; varying vec2 vAO;
#ifdef WOUND
uniform mat4 modelMatrix;
#endif
${LIGHT}
${WOUND_FRAG}
void main() {
	vec3 N = normalize( vN ), V = normalize( cameraPosition - vWP );
	#ifdef DOUBLE_SIDED
	if ( ! gl_FrontFacing ) N = - N;
	#endif
	if ( uThermal > 0.5 ) {
		float t = uTempC + uTempGrad * clamp( ( vWP.y - 200. ) / 200., -1., 1. );
		t -= ( 1. - saturate( dot( N, V ) ) ) * 0.05 * max( t - 18., 0. );
		gl_FragColor = vec4( t / 300., 0., 0., 1. );
		return;
	}
	vec4 diffuseColor = vec4( diffuse, opacity );
	vec3 totalEmissiveRadiance = emissive;
	#include <map_fragment>
	#include <emissivemap_fragment>
	float bare = 0.6 * uBare * smoothstep( 0.2, 0.6, - N.z ) * smoothstep( 130., 140., - vWP.z );
	float a = max( texture2D( tAO, vAO ).r, bare );
	a = mix( a, 0.5 + 0.5 * a, uApart );
	float ao = a, rough = roughness;
	#ifdef WOUND
	vec3 own = normalize( vSpoolN );
	// The colour has most of the shade already.
	ao *= mix( 1., wound( own, diffuseColor.rgb, rough ), 0.3 );
	// This light lacks what the floor and the flanges throw onto upright faces.
	#ifdef WOUND_ENDS
	diffuseColor.rgb *= 1.25;
	#endif
	N = normalize( mat3( modelMatrix ) * own );
	// Without samples the bright rim of a thin strand would be a row of dots, and so would a narrow reflection.
	N = normalize( N + V * max( 0., 0.4 + 0.45 * woundMean - dot( N, V ) ) );
	rough = max( rough, 0.5 );
	#endif
	if ( uOutside > 0.5 ) ao *= mix( 0.12, 1., max( max( texture2D( tSky, vAO ).r, bare ), 0.6 * uApart ) );
	ao *= ${UNDER_FLOOR};
	diffuseColor.rgb = mix( diffuseColor.rgb, vec3( 0.42, 0.40, 0.37 ), uSM.y * ( 0.012 + 0.055 * smoothstep( 0.5, 1., N.y ) ) );
	#ifdef GLASS
	vec3 s = lit( N, V, vWP, vec3( 0. ), roughness, 0., 0., 1., 1. );
	gl_FragColor = vec4( diffuseColor.rgb * diffuseColor.a * 0.4 + s, saturate( diffuseColor.a + 0.6 * s.g ) );
	#else
	gl_FragColor = vec4( lit( N, V, vWP, diffuseColor.rgb, rough, metalness, uBoxed, ao, mix( 0.45, 1., a ) ) + totalEmissiveRadiance, diffuseColor.a );
	#endif
}`;

let white: THREE.DataTexture | null = null;
/** A texture that changes nothing it is multiplied with. */
export function whitePixel(): THREE.DataTexture {
  if (!white) {
    white = new THREE.DataTexture(new Uint8Array([255, 255, 255, 255]), 1, 1);
    white.needsUpdate = true;
  }
  return white;
}

/** Replace a standard material's program; its own colours, maps and switches stay in use. */
export function usePlain(sh: THREE.WebGLProgramParametersWithUniforms): void {
  Object.assign(sh.uniforms, uniforms);
  const none: Record<string, unknown> = { uBoxed: 0, uThermal: 0, uTempC: 0, uTempGrad: 0, uOutside: 0, uBare: 0, uApart: 0, uSM: new THREE.Vector2(), tAO: whitePixel(), tSky: whitePixel() };
  for (const [k, value] of Object.entries(none)) sh.uniforms[k] ??= { value };
  sh.vertexShader = VERT;
  sh.fragmentShader = FRAG;
}

/**
 * Let a standard material without a shader of its own follow the simplified
 * picture. `userData.inside` puts it in the light of the chamber.
 */
export function followPlain<T extends THREE.MeshStandardMaterial>(m: T): T {
  m.onBeforeCompile = (sh) => {
    if (!plain.on) return;
    sh.uniforms['uBoxed'] = { value: m.userData['inside'] === true ? 1 : 0 };
    usePlain(sh);
  };
  m.customProgramCacheKey = () => (plain.on ? 'plain' : 'standard');
  return m;
}

const beadVert = (loose: string) => /* glsl */ `
#include <common>
attribute vec4 pB, pC, m0, m1;
uniform float uNow, uThin;
${loose}
varying vec3 vWP; varying float vHigh; varying float vAcross; varying float vAge;
flat out vec4 vBead; flat out vec4 vInfo; flat out vec3 vSide; flat out vec3 vUpV; flat out vec2 vEdge;
void main() {
	int flags = int( m1.x + 0.5 ), corner = int( m1.w + 0.5 );
	float t0 = pB.w, t1 = max( pC.w, t0 + 1e-4 ), f = clamp( ( uNow - t0 ) / ( t1 - t0 ), 0., 1. );
	float e = corner > 1 ? 1. : 0., across = ( corner & 1 ) == 1 ? 1. : -1.;
	vec3 b = settled( pB, uNow ), to = settled( pC, uNow ), c = mix( b, to, f ), d = to - b;
	float len = length( d ); d = len > 1e-4 ? d / len : vec3( 1., 0., 0. );
	float w = m0.x * uThin, h = m0.y * uThin, r = h * 0.5, core = max( 0., ( w - h ) * 0.5 );
	vec3 up = abs( d.y ) > 0.95 ? vec3( 0., 0., 1. ) : vec3( 0., 1., 0. );
	vec3 s = normalize( cross( d, up ) ), u = cross( s, d );
	vec3 q = mix( b, c, e ); q.y -= m0.y * 0.5;
	vec3 vd = normalize( cameraPosition - ( modelMatrix * vec4( q, 1. ) ).xyz );
	vec2 vs = vec2( dot( vd, s ), dot( vd, u ) ); float vl = length( vs );
	vs = vl > 1e-3 ? vs / vl : vec2( 0., 1. );
	vec2 es = vec2( - vs.y, vs.x );
	float sup = core * abs( es.x ) + r;
	q += ( s * es.x + u * es.y ) * across * sup;
	// A free end shows its round cap; joined ends overlap, which closes the corner.
	bool joined = e < 0.5 ? ( flags & 16 ) != 0 : ( flags & 32 ) != 0 && f >= 1.;
	q += d * ( e - 0.5 ) * r * ( joined ? 0.9 : 1.4 );
	vAge = max( 0., uNow - mix( t0, t1, f ) );
	vBead = vec4( w, h, core, r ); vInfo = vec4( m0.z, m0.w, m1.y, m1.z );
	// The outermost part of the round side is left out, as in the full shader.
	vSide = s; vUpV = u; vEdge = es; vAcross = across * ( sup - r * 0.35 );
	vWP = ( modelMatrix * vec4( q, 1. ) ).xyz; vHigh = q.y;
	gl_Position = ( uNow <= t0 || ( flags & 1 ) == 0 ) ? vec4( 2., 2., 2., 1. ) : projectionMatrix * viewMatrix * vec4( vWP, 1. );
}`;

/**
 * Beads as plain quads. `loose`, `pars`, `colour` and `profile` are pieces of the full
 * bead shader: legend colours, cooling and cross-section stay the same.
 */
export function plainBeads(own: Record<string, THREE.IUniform>, loose: string, pars: string, profile: string, colour: string): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    side: THREE.DoubleSide,
    uniforms: { ...own, ...uniforms },
    vertexShader: beadVert(loose),
    fragmentShader: /* glsl */ `
#include <common>
varying vec3 vWP; varying float vHigh; varying float vAcross; varying float vAge;
flat in vec4 vBead; flat in vec4 vInfo; flat in vec3 vSide; flat in vec3 vUpV; flat in vec2 vEdge;
uniform vec3 diffuse; uniform float roughness;
${pars}
${LIGHT}
void main() {
	float tB = beadTemp(), melt = smoothstep( 95., 205., tB );
	if ( uThermal > 0.5 ) { gl_FragColor = vec4( tB / 300., 0., 0., 1. ); return; }
	vec4 vImp = vec4( vAcross, vEdge, vBead.z ), diffuseColor = vec4( diffuse, 1. );
	vec3 normal, toCam = cameraPosition - vWP; float beadY = vHigh, viewDepth = length( toCam ), lateral, roughnessFactor = roughness, band = 0.;
	${colour}
	${profile}
	vec3 c = lit( normal, toCam / viewDepth, vWP, diffuseColor.rgb, roughnessFactor, 0., 1., 1., 1. );
	if ( uMode < 0.5 ) c += ( diffuseColor.rgb * 0.10 + vec3( 0.16, 0.045, 0.008 ) ) * melt;
	else c = mix( c, diffuseColor.rgb, 0.45 );
	gl_FragColor = vec4( c, 1. );
}`,
  });
}
