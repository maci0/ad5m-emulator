// Procedural detail textures, rendered once on the GPU at start-up. Each is
// tileable: RG is the surface slope, B a roughness offset, A dust or wear.
// SPDX-License-Identifier: GPL-2.0-or-later

import * as THREE from 'three';

export type DetailKind = 'grain' | 'powder' | 'polish' | 'pei' | 'smudge' | 'rubber';
const KINDS: readonly DetailKind[] = ['grain', 'powder', 'polish', 'pei', 'smudge', 'rubber'];

const FRAG = /* glsl */ `
precision highp float;
uniform int kind;
varying vec2 vUv;
float h2(vec2 p){ p=fract(p*vec2(123.34,456.21)); p+=dot(p,p+45.32); return fract(p.x*p.y); }
vec2 h22(vec2 p){ return vec2(h2(p), h2(p+17.13)); }
float vn(vec2 p, float per){
  vec2 i=floor(p), f=fract(p); f=f*f*(3.-2.*f);
  #define H(o) h2(mod(i+o,per))
  return mix(mix(H(vec2(0,0)),H(vec2(1,0)),f.x), mix(H(vec2(0,1)),H(vec2(1,1)),f.x), f.y);
}
float fbm(vec2 u, float f, int oct){
  float a=.5,s=0.; for(int i=0;i<6;i++){ if(i>=oct) break; s+=a*vn(u*f,f); f*=2.; a*=.5; } return s;
}
float cell(vec2 u, float n){
  vec2 p=u*n, i=floor(p), f=fract(p); float d=9.;
  for(int y=-1;y<=1;y++) for(int x=-1;x<=1;x++){ vec2 g=vec2(x,y); vec2 o=h22(mod(i+g,n)); vec2 r=g+o-f; d=min(d,dot(r,r)); }
  return sqrt(d);
}
float seg(vec2 p, vec2 a, vec2 b){ vec2 q=p-a, d=b-a; return length(q-d*clamp(dot(q,d)/dot(d,d),0.,1.)); }
float height(vec2 u){
  if(kind==0) return fbm(u,96.,3)*.75 + .35*smoothstep(.55,.1,cell(u,70.));
  if(kind==1) return fbm(u,22.,3)*.9 + .25*vn(u*120.,120.);
  if(kind==2) return .5*vn(u*vec2(8.,340.),340.) + .3*vn(u*vec2(30.,500.),500.);
  if(kind==3) return 1.1*smoothstep(.62,.05,cell(u,46.)) + .5*smoothstep(.6,.1,cell(u+.37,97.)) + .2*vn(u*200.,200.);
  if(kind==5) return fbm(u,60.,3)*.5;
  return fbm(u,5.,4)*.3;
}
float prints(vec2 u){
  float s=0.;
  for(int i=0;i<9;i++){
    vec2 c=h22(vec2(float(i),3.7)); float a=h2(vec2(float(i),9.1))*6.283;
    for(int k=0;k<1;k++){
      vec2 d=u-c; d-=floor(d+.5); float sa=sin(a), ca=cos(a); d=mat2(ca,-sa,sa,ca)*d; d*=vec2(30.,21.);
      float r=length(d); float m=smoothstep(1.,.55,r);
      float ridge=.5+.5*sin(r*34.+3.*vn(d*3.+c*9.,64.)+d.x*4.);
      s=max(s, m*ridge*(.35+.65*h2(vec2(float(i),1.3)))*(.5+.5*vn(d*6.,64.)));
    }
  }
  return s;
}
void main(){
  vec2 u=vUv; float e=1./512.;
  float h=height(u), hx=height(fract(u+vec2(e,0.))), hy=height(fract(u+vec2(0.,e)));
  vec2 g=vec2(hx-h,hy-h);
  float rough=.5, wear=0.;
  if(kind==0){ g*=2.4; rough=.35+.5*fbm(u,40.,3); wear=fbm(u+.2,9.,4); }
  if(kind==1){ g*=3.2; rough=.3+.5*fbm(u,18.,3); wear=fbm(u,7.,4); }
  if(kind==2){ g*=.5; rough=.3+.4*vn(u*vec2(4.,220.),220.); wear=fbm(u,6.,3); }
  if(kind==3){ g*=2.; rough=.25+.6*vn(u*92.,92.); wear=smoothstep(.72,.95,h2(floor(u*256.))); }
  if(kind==5){ g*=1.6; rough=.4+.3*fbm(u,30.,2); wear=fbm(u,6.,3); }
  if(kind==4){
    float cloud=fbm(u,4.,5), fine=fbm(u,24.,3);
    float scr=0.;
    for(int i=0;i<14;i++){ vec2 a=h22(vec2(float(i),51.)); vec2 d=(h22(vec2(float(i),77.))-.5)*.35; vec2 q=u-a; q-=floor(q+.5); scr=max(scr, smoothstep(.0016,.0003,seg(q,vec2(0.),d))*(.3+.7*h2(vec2(float(i),5.)))); }
    float speck=0.; for(int k=0;k<2;k++){ float n=k==0?60.:140.; vec2 c=floor(u*n); vec2 o=h22(c+float(k)*9.); float r=length(fract(u*n)-.2-.6*o); speck=max(speck, step(.86,h2(c+3.1))*smoothstep(.16,.04,r)); }
    gl_FragColor=vec4(cloud, prints(u), scr, clamp(fine*.7+speck,0.,1.)); return;
  }
  gl_FragColor=vec4(clamp(g*.5+.5,0.,1.), rough, wear);
}`;

export function makeDetailTextures(renderer: THREE.WebGLRenderer, aniso: number): Record<DetailKind, THREE.Texture> {
  const geo = new THREE.PlaneGeometry(2, 2);
  const mat = new THREE.ShaderMaterial({
    uniforms: { kind: { value: 0 } },
    vertexShader: 'varying vec2 vUv; void main(){ vUv=uv; gl_Position=vec4(position.xy,0.,1.); }',
    fragmentShader: FRAG,
    depthTest: false,
  });
  const scene = new THREE.Scene();
  scene.add(new THREE.Mesh(geo, mat));
  const cam = new THREE.Camera();
  const out = {} as Record<DetailKind, THREE.Texture>;
  KINDS.forEach((kind, i) => {
    const rt = new THREE.WebGLRenderTarget(512, 512, {
      generateMipmaps: true,
      minFilter: THREE.LinearMipmapLinearFilter,
      magFilter: THREE.LinearFilter,
      wrapS: THREE.RepeatWrapping,
      wrapT: THREE.RepeatWrapping,
      anisotropy: aniso,
      depthBuffer: false,
    });
    mat.uniforms['kind']!.value = i;
    renderer.setRenderTarget(rt);
    renderer.render(scene, cam);
    out[kind] = rt.texture;
  });
  renderer.setRenderTarget(null);
  geo.dispose();
  mat.dispose();
  return out;
}
