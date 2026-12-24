// The look of wound filament, as shader code for the full and the simplified
// picture. A turn is a round strand: light runs along it, and the groove to its
// neighbour is darker and of a deeper colour, because light gets there through
// plastic. Where a turn has only few pixels, the picture goes over to what an eye
// sees from there: the mean of colour and gloss, not a sample of the grooves.
// SPDX-License-Identifier: GPL-2.0-or-later

import { DIMS } from './dims';
import { OUTER } from './strand';
import { BACK, LAYER, LEVELS, OUT, THICK } from './turns';

/** What a surface of wound filament is. */
export const WOUND = { turns: 1, below: 2, ends: 3 } as const;
/** Inner face of the flanges from the middle, and their rim, mm. */
const FLANGE = DIMS.spool.width / 2 - 2;
const f = (v: number): string => v.toFixed(4);

/**
 * `turn.x`: angle on the strand from the side away from the axis, or the flange
 * (-1, 1) for the faces beside them. `turn.y`: 1 between its neighbours, 0 in the
 * air; `turn.w`: the same from afar. `turn.z`: tone of the turn, see turns.ts.
 * Below the turns, x is the tone where the layer in use has ended.
 */
export const WOUND_VERT_PARS = /* glsl */ `
#ifdef WOUND
attribute vec4 turn; varying vec4 vTurn; varying vec3 vSpool, vSpoolN; varying float vAround;
uniform float uWound, uEdge;
#endif`;
export const WOUND_VERT = /* glsl */ `
#ifdef WOUND
vTurn = turn; vSpool = position; vSpoolN = normal;
// Shade at the foot of the edge where the layer above ends.
if ( position.z > uEdge ) vTurn.z = ( uWound > 1.5 ? turn.x : turn.z ) * ( 1. - 0.3 * exp( ( uEdge - position.z ) / 3. ) );
{
	// Shade of the flanges, which stand higher than the layer. What lies below has that of the turns over it,
	// or gaps thinner than a pixel would be a row of dots.
	vec2 d = max( vec2( ${f(FLANGE)} - position.z, ${f(FLANGE)} + position.z ), 0. );
	float high = max( 0., ${f(DIMS.spool.r)} - length( position.xy ) - ( uWound > 1.5 ? ${f(LAYER + 0.35)} : 0. ) );
	vAround = 1. - 0.42 * dot( 1. - d / sqrt( d * d + high * high + 1e-3 ), vec2( 1. ) );
}
#endif`;

/**
 * WOUND_ENDS separates the faces beside the flanges at compile time: a software
 * renderer runs both sides of a branch.
 */
export const WOUND_FRAG = /* glsl */ `
#ifdef WOUND
varying vec4 vTurn; varying vec3 vSpool, vSpoolN; varying float vAround;
uniform float uWound, uFirst; uniform vec3 uFade; uniform sampler2D tEnds;
// Part of the room and lamps that the place mirrors.
float woundGloss = 1.;
// 0 where single turns are drawn, 1 where only their mean is.
float woundMean = 0.;
// Openness across a round strand; a pixel that covers a part of it sees no dark line, but its surroundings.
float groove( float c, float wide ) { return 0.16 + 0.84 * min( 1., sqrt( c * c + uFade.z * wide * wide ) ); }
#ifdef WOUND_ENDS
// The face beside a flange at radius r: slope of the strand there towards the rim, and how open the place is.
vec2 faceTurn( float r, float phi, float wide ) {
	float i = floor( ( ${f(OUTER)} - r ) / ${f(LAYER)} + 0.5 ), best = - 9., s = 0., back = 0.;
	for ( float j = - 1.; j < 1.5; j ++ ) {
		float l = i + j;
		if ( l < uFirst ) continue;
		vec2 e = textureLod( tEnds, vec2( phi / 6.28318531, ( l + 0.5 + ( vTurn.x > 0. ? 0. : ${f(LEVELS)} ) ) / ${f(2 * LEVELS)} ), 0. ).rg * vec2( ${f(2 * OUT)}, ${f(BACK)} ) - vec2( ${f(OUT)}, 0. );
		float d = ( r - ( ${f(OUTER)} - l * ${f(LAYER)} + e.x ) ) / ${f(THICK / 2)};
		// Between two turns that do not touch, the nearer one goes on downwards.
		float h = ${f(THICK / 2)} * ( d * d < 1. ? sqrt( 1. - d * d ) : 3. - 3. * abs( d ) ) - e.y;
		if ( h > best ) { best = h; s = d; back = e.y; }
	}
	// In a gap the next strand inwards shows, dark and with its round side.
	float gap = smoothstep( 1., 1.12 + wide, abs( s ) );
	s = clamp( s, - 0.9, 0.9 ) * ( 1. - gap );
	return vec2( s, mix( groove( sqrt( 1. - s * s ), wide ), 0.3, gap ) * mix( 1., 0.62, back / ${f(BACK)} ) );
}
#endif
// Changes normal, colour and roughness; returns how open the place is.
float wound( inout vec3 n, inout vec3 colour, inout float rough ) {
	// wide: part of a turn in one pixel. Single strands while it is small, their mean when it is large.
	vec3 P = vSpool;
	float r = length( P.xy ), open, around, spread = 1.;
	vec3 er = vec3( P.xy / r, 0. );
#ifdef WOUND_ENDS
	float wide = 0.5 * ( fwidth( r ) + length( vec2( length( dFdx( P.xy ) ), length( dFdy( P.xy ) ) ) ) * 0.8 ) / ${f(LAYER)};
	// Sampled finer than the rest, so they can hold their turns longer. All windows of a flange go over together.
	float fine = 0.65 * wide, mean = smoothstep( uFade.x, uFade.y, fine );
	vec3 flat_ = vec3( 0., 0., vTurn.x );
	float phi = atan( P.y, P.x );
	// Lines thinner than a pixel would come out as dots, so each pixel looks at three places across the
	// turns; the simplified picture at one, because it fades earlier, and at none where all is mean.
	vec2 see = vec2( 0., 0.62 );
	if ( mean < 1. ) {
		see = faceTurn( r, phi, wide );
		if ( uFade.z < 5. ) see = ( see + faceTurn( r - 0.33 * wide * ${f(LAYER)}, phi, wide ) + faceTurn( r + 0.33 * wide * ${f(LAYER)}, phi, wide ) ) / 3.;
	}
	n = normalize( er * see.x + flat_ * sqrt( 1. - see.x * see.x ) );
	open = mix( see.y, 0.62 * 2. * textureLod( tEnds, vec2( phi / 6.28318531, ( clamp( ( ${f(OUTER)} - r ) / ${f(LAYER)} + 0.5, 0.5, ${f(LEVELS - 0.5)} ) + ( vTurn.x > 0. ? 0. : ${f(LEVELS)} ) ) / ${f(2 * LEVELS)} ), 0. ).b, mean );
	// Glints of turns seen at a flat angle are the first to become dots.
	woundGloss = see.y * ( 1. - 0.8 * smoothstep( 0.08, 0.3, wide ) );
	// The edge of the window stands 3 mm before the face.
	float spoke = abs( mod( phi + 0.52359878, 1.04719755 ) - 0.52359878 ) - 0.1;
	float edge = max( 0., min( min( ${f(DIMS.spool.wind)} - r, r - 38. ), r * spoke ) );
	around = 0.3 + 0.7 * edge / sqrt( edge * edge + 9. );
#else
	// On the steep side of a strand a pixel goes inwards more than across, so both count.
	vec2 at = vec2( P.z, r );
	// Of what lies below, a gap shows much less than a turn.
	float wide = length( vec4( dFdx( at ), dFdy( at ) ) ) / ${f(THICK)}, fine = uWound > 1.5 ? 3. * wide : wide, mean = smoothstep( uFade.x, uFade.y, fine );
	woundMean = smoothstep( uFade.x, uFade.y, wide );
	vec3 flat_ = er;
	around = vAround;
	if ( uWound < 1.5 ) {
		float c = max( cos( vTurn.x ), 0. );
		spread = mix( vTurn.y, vTurn.w, mean );
		open = mix( 1., mix( groove( c, wide ), 0.8 * vTurn.z, mean ), spread );
		// Towards its foot a strand mirrors its neighbour, not the room.
		woundGloss = mix( 1., smoothstep( 0.1, 0.75, c ), spread * ( 1. - mean ) );
		n += er * 0.3 * spread;
	} else {
		float s = 2. * fract( P.z / ${f(THICK)} ) - 1.;
		// A thin gap goes over to what the turns beside it have at this distance.
		open = mix( 0.65 - 0.25 * s * s, mix( groove( 0.85, wide ), 0.8 * vTurn.z, woundMean ), mean );
		// Light comes to it from the gap alone, whatever side of a strand lies there.
		n = er;
		woundGloss = 0.;
	}
#endif
	n = normalize( mix( n, flat_, mean * spread ) );
	// The normals that one pixel holds make one broad reflection.
	rough = mix( rough, max( rough, 0.56 ), smoothstep( 0.5 * uFade.x, uFade.y, fine ) * spread );
	float all = open * around;
	woundGloss *= around;
	// Light that reached a groove went through or off the plastic more than once.
	vec3 deep = colour * mix( vec3( 1. ), 0.3 + 0.7 * colour, 1.1 * ( 1. - open ) );
	vec3 a = 2.0404 * deep - 0.3324, b = - 4.7951 * deep + 0.6417, c3 = 2.7552 * deep + 0.6903;
	colour = deep * max( vec3( all ), ( ( all * a + b ) * all + c3 ) * all );
	return all;
}
#endif
`;
