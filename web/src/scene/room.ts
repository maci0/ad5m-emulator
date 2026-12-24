// The room around the table: one photograph as backdrop and as light. It is
// seen from where the eye is, not from where the camera of the photograph stood:
// each line of sight ends on the floor or on a wall, and the photograph is read
// in the direction of that place. So the floor lies still under the table while
// the visitor turns the view.
// SPDX-License-Identifier: GPL-2.0-or-later

import * as THREE from 'three';
import type { RoomLight } from './env';
import { TABLE } from './table';

/** Height of the photograph's camera over the floor, mm; the horizon and the kitchen worktop fit 1.5 m. */
const EYE = 1500;
/** Distance of the walls as drawn, mm. Furniture stands in front of them, so this is an average. */
export const WALL = 3600;
/** Turn of the photograph about the vertical, radians: the window stands front left, where the main light comes from (KEY_FROM in stage.ts). */
export const TURN = THREE.MathUtils.degToRad(172);
/** Values at the top of the picture stand for window and lamps, which are brighter than it can hold. */
export const PEAK = 2;
/** What they shine with, linear; mean of the photograph over them. */
export const BRIGHT = 13;

/** Mean colour of the table top, linear. */
const TOP = new THREE.Color(0.55, 0.42, 0.3);

/** Side of a face of the cube that the photograph is drawn onto, px: enough for its blur. */
const FACE = 512;

/**
 * One face: `uFace` 0 to 5 as in OpenGL, +x, -x, +y, -y, +z, -z. Colour is the
 * square root of light, 1 for PEAK; alpha is where the picture was too bright to hold.
 * Done once, so that a pixel of the backdrop needs no angles: they cost most when a
 * processor draws.
 */
const ONTO = /* glsl */ `
uniform sampler2D tFlat; uniform int uFace; uniform float uTurn; varying vec2 vAt;
void main() {
	float s = vAt.x, t = vAt.y;
	vec3 d = normalize( uFace == 0 ? vec3( 1., - t, - s ) : uFace == 1 ? vec3( - 1., - t, s ) : uFace == 2 ? vec3( s, 1., t ) : uFace == 3 ? vec3( s, - 1., - t ) : uFace == 4 ? vec3( s, - t, 1. ) : vec3( - s, - t, - 1. ) );
	vec2 at = vec2( fract( ( atan( d.x, - d.z ) + uTurn ) / 6.28318531 + 0.5 ), 0.5 + asin( clamp( d.y, -1., 1. ) ) / 3.14159265 );
	vec3 v = textureLod( tFlat, at, 0. ).rgb;
	gl_FragColor = vec4( pow( v, vec3( 1.1 ) ), smoothstep( 0.93, 1., min( v.r, min( v.g, v.b ) ) ) );
}`;

/** Light of the room from a direction in the world. */
const LOOK = /* glsl */ `
uniform samplerCube tRoom, tFirst; uniform vec3 uNight; uniform float uDay, uSharp;
vec4 seen( vec3 d ) { return uSharp >= 1. ? textureLod( tRoom, d, 0. ) : mix( textureLod( tFirst, d, 0. ), textureLod( tRoom, d, 0. ), uSharp ); }
// By night the window is a little brighter than the room, and the lamps are off.
vec3 photo( vec4 v, float high, float boost ) {
	vec3 c = v.rgb * v.rgb * ${PEAK.toFixed(1)};
	if ( uDay > 0.5 ) return c + v.a * boost;
	float l = dot( c, vec3( .2126, .7152, .0722 ) );
	return mix( vec3( l ), c, 0.35 ) * uNight * mix( 1., 0.35, smoothstep( 0.4, 1.4, l ) * smoothstep( 0.45, 0.6, high ) );
}`;

const RAY = /* glsl */ `
varying vec2 vAt;
void main() { vAt = position.xy; gl_Position = vec4( position.xy, 1., 1. ); }`;

const SEEN = /* glsl */ `
${LOOK}
uniform mat4 projectionMatrix; uniform float uBoost, uGlow; uniform vec4 uTable;
varying vec2 vAt;
const float DOWN = ${TABLE.height.toFixed(1)}, EYE = ${EYE.toFixed(1)}, WALL = ${WALL.toFixed(1)}, NEAR = 1500.;
/** Share of the sky that the board hides from the floor, about: soft edges, less than one because light comes in from the sides. */
float side( float x, float half_ ) { return smoothstep( - half_ - 520., - half_ + 420., x ) * smoothstep( half_ + 520., half_ - 420., x ); }
void main() {
	vec3 ray = vec3( ( vAt.x + projectionMatrix[ 2 ][ 0 ] ) / projectionMatrix[ 0 ][ 0 ], ( vAt.y + projectionMatrix[ 2 ][ 1 ] ) / projectionMatrix[ 1 ][ 1 ], - 1. );
	vec3 d = transpose( mat3( viewMatrix ) ) * ray, c = cameraPosition;
	// A narrow window looks at the machine from farther than the room is wide: then the walls give way, and the floor beside the table with them.
	float wall = max( WALL, length( c.xz ) * 1.25 + 400. );
	float a = dot( d.xz, d.xz ), b = dot( c.xz, d.xz );
	float t = ( - b + sqrt( max( 0., b * b - a * ( dot( c.xz, c.xz ) - wall * wall ) ) ) ) / max( a, 1e-6 );
	float shade = 1.;
	float down = d.y < 0. ? ( - DOWN - c.y ) / d.y : 1e9;
	vec3 p = c + d * min( t, down );
	if ( down < t ) {
		vec2 q = abs( p.xz - uTable.xy );
		shade -= 0.55 * side( p.x - uTable.x, uTable.z ) * side( p.z - uTable.y, uTable.w );
		vec2 leg = ( q - uTable.zw + ${(TABLE.inset + TABLE.leg / 2).toFixed(1)} ) / 46.;
		shade *= 1. - 0.5 * exp( - dot( leg, leg ) );
	}
	float r = length( p.xz );
	p.xz *= ( r < NEAR ? r : NEAR + ( r - NEAR ) * ( WALL - NEAR ) / ( wall - NEAR ) ) / max( r, 1. );
	vec3 look = p - vec3( 0., EYE - DOWN, 0. );
	vec4 v = seen( look );
	vec3 light = photo( v, uDay > 0.5 ? 0. : normalize( look ).y, uBoost );
	if ( uDay < 0.5 ) {
		// The lamp in the chamber reaches floor and walls in front of the door. By day that is not seen.
		vec3 from = p - vec3( 0., 200., 150. );
		light += v.rgb * v.rgb * uGlow * vec3( 1., 0.94, 0.86 ) * ( 0.1 + 0.9 * smoothstep( - 0.2, 0.9, normalize( from ).z ) ) / ( 1. + dot( from, from ) / 2.2e6 );
	}
	gl_FragColor = vec4( light * shade, 1. );
}`;

function onto(gl: THREE.WebGLRenderer, flat: THREE.Texture, side: number): THREE.CubeTexture {
  flat.wrapS = THREE.RepeatWrapping;
  flat.generateMipmaps = false;
  flat.minFilter = THREE.LinearFilter;
  const cube = new THREE.WebGLCubeRenderTarget(side, { depthBuffer: false, generateMipmaps: false, minFilter: THREE.LinearFilter });
  const face = { value: 0 };
  const m = new THREE.ShaderMaterial({ uniforms: { tFlat: { value: flat }, uFace: face, uTurn: { value: TURN } }, vertexShader: RAY, fragmentShader: ONTO, depthTest: false, depthWrite: false, blending: THREE.NoBlending });
  const mesh = new THREE.Mesh(whole(), m);
  mesh.frustumCulled = false;
  const scene = new THREE.Scene().add(mesh);
  const camera = new THREE.Camera();
  const before = gl.getRenderTarget();
  for (; face.value < 6; face.value++) {
    gl.setRenderTarget(cube, face.value);
    gl.render(scene, camera);
  }
  gl.setRenderTarget(before);
  mesh.geometry.dispose();
  m.dispose();
  flat.dispose();
  return cube.texture;
}

/** One triangle over the whole picture. */
function whole(): THREE.BufferGeometry {
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute([-1, -1, 0, 3, -1, 0, -1, 3, 0], 3));
  return g;
}

export class Room {
  /** Covers the whole picture behind everything else. */
  readonly backdrop: THREE.Mesh<THREE.BufferGeometry, THREE.ShaderMaterial>;
  private readonly look = {
    /** The photograph, and the few pixels of it that stand in until it has come. */
    tRoom: { value: null as THREE.CubeTexture | null },
    tFirst: { value: null as THREE.CubeTexture | null },
    uSharp: { value: 0 },
    uDay: { value: 1 },
    uNight: { value: new THREE.Color(0.02, 0.026, 0.042) },
  };

  constructor() {
    this.backdrop = new THREE.Mesh(whole(), new THREE.ShaderMaterial({
      uniforms: { ...this.look, uBoost: { value: 2 }, uGlow: { value: 0 }, uTable: { value: new THREE.Vector4(TABLE.x, TABLE.z, TABLE.width / 2, TABLE.depth / 2) } },
      vertexShader: RAY, fragmentShader: SEEN, depthWrite: false,
    }));
    this.backdrop.frustumCulled = false;
    // After all that hides it, at the far end of the depth.
    this.backdrop.renderOrder = 1000;
  }

  /** `t` is given up. */
  first(gl: THREE.WebGLRenderer, t: THREE.Texture): void {
    this.look.tRoom.value = this.look.tFirst.value = onto(gl, t, 64);
  }

  photograph(gl: THREE.WebGLRenderer, t: THREE.Texture): void {
    this.look.tRoom.value = onto(gl, t, FACE);
  }

  /** Whether the photograph is there. */
  get whole(): boolean {
    return this.look.tRoom.value !== this.look.tFirst.value;
  }

  /** 0 only the first pixels, 1 only the photograph. */
  get sharp(): number {
    return this.look.uSharp.value;
  }

  set sharp(k: number) {
    this.look.uSharp.value = k;
  }

  /** `glow`: how much light the chamber gives to the room, 0 to 1. */
  set(room: RoomLight, glow: number): void {
    this.look.uDay.value = Number(room === 'studio');
    this.backdrop.material.uniforms['uGlow']!.value = glow;
  }

  /** The same room as light: with the window at its full strength and the table below. */
  environment(renderer: THREE.WebGLRenderer, room: RoomLight): THREE.Texture {
    const s = new THREE.Scene();
    const ball = new THREE.Mesh(new THREE.SphereGeometry(20, 48, 32), new THREE.ShaderMaterial({
      uniforms: { ...this.look, uSharp: { value: Number(this.whole) }, uDay: { value: Number(room === 'studio') }, uTop: { value: TOP } },
      side: THREE.BackSide, depthWrite: false,
      vertexShader: 'varying vec3 d; void main() { d = position; gl_Position = projectionMatrix * modelViewMatrix * vec4( position, 1. ); }',
      fragmentShader: `${LOOK} uniform vec3 uTop; varying vec3 d;
void main() {
	vec3 v = normalize( d );
	vec3 c = photo( seen( v ), v.y, ${(BRIGHT - PEAK).toFixed(1)} );
	// Camera and eye are used to the warm walls: half of their colour would tint a grey machine brown.
	c = mix( vec3( dot( c, vec3( .2126, .7152, .0722 ) ) ), c, 0.5 );
	// Below, the machine sees the table: its colour in the light of the room.
	c = mix( c, uTop * mix( uNight * 0.3, vec3( 0.75 ), uDay ), smoothstep( - 0.12, - 0.3, v.y ) );
	gl_FragColor = vec4( c, 1. );
}`,
    }));
    s.add(ball);
    const gen = new THREE.PMREMGenerator(renderer);
    const map = gen.fromScene(s, 0.01, 0.1, 50).texture;
    gen.dispose();
    ball.geometry.dispose();
    ball.material.dispose();
    return map;
  }
}
