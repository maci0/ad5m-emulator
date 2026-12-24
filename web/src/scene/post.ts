// HDR pipeline: scene, ambient occlusion, bloom, depth of field, tone map.
// Written as one small chain so weak GPUs only pay for the passes in use.
// SPDX-License-Identifier: GPL-2.0-or-later

import * as THREE from 'three';

const VERT = 'varying vec2 vUv; void main(){ vUv=uv; gl_Position=vec4(position.xy,0.,1.); }';

const COMMON = /* glsl */ `
precision highp float;
varying vec2 vUv;
uniform sampler2D tDepth; uniform vec4 uProj; uniform vec2 uNF; uniform vec2 uPx;
float viewZ(float d){ float z=d*2.-1.; return 2.*uNF.x*uNF.y/(uNF.y+uNF.x-z*(uNF.y-uNF.x)); }
// The place of the depth pixel that is read. At half resolution uv falls between
// pixels, and depth and place of different ones draw ridges on a grazing plane.
vec3 viewPos(vec2 uv){ uv=(floor(uv/uPx)+.5)*uPx; float z=viewZ(texture2D(tDepth,uv).r); return vec3((uv*2.-1.)*uProj.xy*z,-z); }
float ign(vec2 p){ return fract(52.9829189*fract(dot(p,vec2(.06711056,.00583715)))); }
`;

const AO = /* glsl */ `${COMMON}
uniform float uRadius; uniform float uDirs;
void main(){
  vec2 at=(floor(vUv/uPx)+.5)*uPx;
  float d0=texture2D(tDepth,at).r;
  if(d0>=.99999){ gl_FragColor=vec4(1.); return; }
  vec3 p=viewPos(at);
  vec3 r1=viewPos(at+vec2(uPx.x,0.))-p, r2=p-viewPos(at-vec2(uPx.x,0.));
  vec3 u1=viewPos(at+vec2(0.,uPx.y))-p, u2=p-viewPos(at-vec2(0.,uPx.y));
  vec3 dx=abs(r1.z)<abs(r2.z)?r1:r2, dy=abs(u1.z)<abs(u2.z)?u1:u2;
  vec3 n=normalize(cross(dx,dy)); vec3 v=normalize(-p);
  float rad=min(uRadius/(-p.z*uProj.y*2.),.12);
  float phi=ign(gl_FragCoord.xy)*3.14159, jit=ign(gl_FragCoord.yx+7.);
  float occ=0.;
  for(float i=0.;i<8.;i++){ if(i>=uDirs) break;
    float a=phi+i*3.14159*2./uDirs; vec2 dir=vec2(cos(a),sin(a))*vec2(uPx.x/uPx.y,1.);
    float h=0.;
    for(float k=0.;k<3.;k++){
      vec2 q=at+dir*rad*(k+.35+.65*jit)/3.*((k+1.)/3.+.2);
      vec3 s=viewPos(q)-p; float l=length(s)+1e-4;
      float c=dot(s/l,n)-.06; h=max(h,c*smoothstep(1.,.2,l/uRadius));
    }
    occ+=h;
  }
  // Depth is too coarse far away; the table there needs no occlusion.
  float near=smoothstep(3000.,1900.,-p.z);
  gl_FragColor=vec4(vec3(clamp(1.-1.35*near*occ/uDirs,0.,1.)),1.);
}`;

const AOBLUR = /* glsl */ `${COMMON}
uniform sampler2D tMap; uniform vec2 uDir;
void main(){
  float z=viewZ(texture2D(tDepth,vUv).r), s=0., w=0.;
  for(int i=-3;i<=3;i++){ vec2 q=vUv+uDir*float(i); float zz=viewZ(texture2D(tDepth,q).r);
    float k=exp(-float(i*i)*.14)*max(0.,1.-abs(zz-z)/(z*.006+.6)); s+=texture2D(tMap,q).r*k; w+=k; }
  gl_FragColor=vec4(vec3(s/max(w,1e-4)),1.);
}`;

const DOWN = /* glsl */ `
precision highp float; varying vec2 vUv; uniform sampler2D tMap; uniform vec2 uPx; uniform float uFirst;
vec3 T(vec2 o){ vec3 c=min(texture2D(tMap,vUv+o*uPx).rgb,vec3(60.)); if(uFirst>.5){ float l=dot(c,vec3(.2126,.7152,.0722)); c*=smoothstep(1.5,3.,l)/(1.+l*.12); } return c; }
void main(){
  vec3 c=T(vec2(0.))*.25+(T(vec2(-1.,-1.))+T(vec2(1.,-1.))+T(vec2(-1.,1.))+T(vec2(1.,1.)))*.125
   +(T(vec2(-2.,0.))+T(vec2(2.,0.))+T(vec2(0.,-2.))+T(vec2(0.,2.)))*.0625;
  gl_FragColor=vec4(c,1.);
}`;
const UP = /* glsl */ `
precision highp float; varying vec2 vUv; uniform sampler2D tMap; uniform vec2 uPx;
#define T(x,y) texture2D(tMap,vUv+vec2(x,y)*uPx).rgb
void main(){ gl_FragColor=vec4((T(0.,0.)*4.+(T(-1.,0.)+T(1.,0.)+T(0.,-1.)+T(0.,1.))*2.+T(-1.,-1.)+T(1.,-1.)+T(-1.,1.)+T(1.,1.))/16.,1.); }`;

const DOF = /* glsl */ `${COMMON}
uniform sampler2D tMap; uniform float uFocus, uAperture, uMaxCoc;
float coc(float z){ return clamp(abs(z-uFocus)/z*uAperture-.35,0.,1.); }
void main(){
  float z0=viewZ(texture2D(tDepth,vUv).r), c0=coc(z0); float ph=ign(gl_FragCoord.xy)*6.283;
  vec4 s=vec4(min(texture2D(tMap,vUv).rgb,vec3(12.)),1.); float m=c0;
  for(int i=0;i<26;i++){
    float r=sqrt((float(i)+.5)/26.), a=float(i)*2.39996+ph; vec2 o=vec2(cos(a),sin(a))*r*uMaxCoc;
    vec2 q=vUv+o*uPx; float z=viewZ(texture2D(tDepth,q).r), c=coc(z);
    float w=(z<z0-2.)?smoothstep(r-.25,r+.05,c):smoothstep(r-.25,r+.05,min(c,c0));
    s+=vec4(min(texture2D(tMap,q).rgb,vec3(12.)),1.)*w; m=max(m,(z<z0-2.)?c*w:0.);
  }
  gl_FragColor=vec4(s.rgb/s.a,clamp(m*1.6,0.,1.));
}`;

const FINAL = /* glsl */ `${COMMON}
uniform sampler2D tMap, tAo, tBloom, tDof;
uniform float uAo, uBloom, uDof, uExposure, uThermal, uTime, uVig, uLift, uSmooth; uniform vec2 uRange; uniform vec3 uPaper;
vec3 iron(float t){
  t=clamp(t,0.,1.);
  vec3 a=vec3(.015,.01,.06), b=vec3(.22,.03,.42), c=vec3(.66,.09,.42), d=vec3(.93,.33,.13), e=vec3(.99,.74,.16), f=vec3(1.,.98,.86);
  return t<.18?mix(a,b,t/.18):t<.4?mix(b,c,(t-.18)/.22):t<.62?mix(c,d,(t-.4)/.22):t<.84?mix(d,e,(t-.62)/.22):mix(e,f,(t-.84)/.16);
}
// Filmic curve fitted to keep mid greys neutral and whites soft.
vec3 tone(vec3 x){
  float pk=max(x.r,max(x.g,x.b));
  vec3 y=x*(2.35*x+.06)/(x*(2.15*x+.62)+.13);
  float k=smoothstep(1.2,8.,pk); return mix(clamp(y,0.,1.),vec3(clamp(max(y.r,max(y.g,y.b)),0.,1.)),k*.55);
}
float level(vec3 c){ return dot(c,vec3(.2126,.7152,.0722)); }
// For a picture without samples. Where the depth jumps or bends it blends across
// the edge, and takes a pixel darker or lighter than all around it for a gap or
// a glint thinner than a pixel. Letters on a surface stay as they are.
vec3 smoothed(vec3 c){
  vec2 x=vec2(uPx.x,0.), y=vec2(0.,uPx.y);
  float z=viewZ(texture2D(tDepth,vUv).r);
  float v=abs(viewZ(texture2D(tDepth,vUv+y).r)+viewZ(texture2D(tDepth,vUv-y).r)-2.*z);
  float h=abs(viewZ(texture2D(tDepth,vUv+x).r)+viewZ(texture2D(tDepth,vUv-x).r)-2.*z);
  if(max(v,h)<z*.0006) return c;
  vec3 t=max(c,1.); // a neighbour in full light must not swallow the edge, one as bright as this pixel changes nothing
  vec3 n=min(texture2D(tMap,vUv+y).rgb,t), s=min(texture2D(tMap,vUv-y).rgb,t);
  vec3 e=min(texture2D(tMap,vUv+x).rgb,t), w=min(texture2D(tMap,vUv-x).rgb,t);
  float m=level(c), N=level(n), S=level(s), E=level(e), W=level(w);
  vec3 across=abs(N-S)>=abs(E-W)?(n+s)*.5:(e+w)*.5;
  bool alone=m<min(min(N,S),min(E,W))||m>max(max(N,S),max(E,W));
  return mix(c,across,alone?.85:.45);
}
void main(){
  vec4 hdr=texture2D(tMap,vUv); vec3 c=hdr.rgb;
  if(uSmooth>.5) c=smoothed(c);
  if(uThermal>.5){
    float d=texture2D(tDepth,vUv).r; float t=c.r*300.;
    float v=(t-uRange.x)/(uRange.y-uRange.x); v=pow(clamp(v,0.,1.),.62);
    float n=(ign(gl_FragCoord.xy+fract(uTime)*91.)-.5)*.012;
    vec3 h=pow(iron(v+n),vec3(1./1.06));
    // Lines where the depth bends or jumps: parts of one temperature have no other edge.
    // Not at the far end of the table, 7 m behind the parts.
    float z=viewZ(d), e=0., near=z;
    for(int i=0;i<2;i++){ vec2 o=(i==0?vec2(1.,0.):vec2(0.,1.))*uPx; float a=viewZ(texture2D(tDepth,vUv+o).r), b=viewZ(texture2D(tDepth,vUv-o).r); near=min(near,min(a,b)); e=max(e,abs(a+b-2.*z)); }
    float l=smoothstep(.0012,.006,e/z)*(1.-smoothstep(6000.,6900.,near))*.42;
    gl_FragColor=vec4(mix(h,dot(h,vec3(.3,.6,.1))<.42?h*1.5+vec3(.3,.24,.34):h*.35,l),1.); return;
  }
  if(uDof>.5){ vec4 b=texture2D(tDof,vUv); c=mix(c,b.rgb,smoothstep(.02,.35,b.a)); }
  if(uAo>0.){ float ao=texture2D(tAo,vUv).r; float l=dot(c,vec3(.2126,.7152,.0722)); c*=mix(1.,ao,uAo*hdr.a*smoothstep(4.,.6,l)); }
  if(uBloom>0.) c+=texture2D(tBloom,vUv).rgb*uBloom;
  c*=uExposure;
  vec2 q=vUv-.5; c*=1.-uVig*dot(q,q)*1.5;
  c=tone(c)+uLift;
  c=mix(c*12.92,1.055*pow(max(c,vec3(0.)),vec3(1./2.4))-.055,step(.0031308,c));
  c+=(ign(gl_FragCoord.xy+fract(uTime)*63.)-.5)/255.*1.6;
  gl_FragColor=vec4(c,1.);
}`;

export interface PostSettings {
  samples: number;
  ao: boolean;
  bloom: boolean;
  dof: boolean;
}

export class Post {
  private readonly quad: THREE.Mesh<THREE.PlaneGeometry, THREE.ShaderMaterial>;
  private readonly cam = new THREE.Camera();
  private readonly scene = new THREE.Scene();
  private main!: THREE.WebGLRenderTarget;
  private aoA!: THREE.WebGLRenderTarget;
  private aoB!: THREE.WebGLRenderTarget;
  private dofT!: THREE.WebGLRenderTarget;
  private chain: THREE.WebGLRenderTarget[] = [];
  private readonly mats: Record<'ao' | 'blur' | 'down' | 'up' | 'dof' | 'final', THREE.ShaderMaterial>;
  private w = 1;
  private h = 1;
  get target(): THREE.WebGLRenderTarget {
    return this.main;
  }
  /** Drawing height in device pixels. */
  get height(): number {
    return this.h;
  }
  settings: PostSettings = { samples: 4, ao: true, bloom: true, dof: true };
  /** Focus distance in mm; aperture 0 turns depth of field off. */
  focus = 800;
  aperture = 0;
  exposure = 1;
  thermal = false;
  range: [number, number] = [18, 230];
  time = 0;
  bloom = 0.09;
  vignette = 0.35;

  constructor(private readonly gl: THREE.WebGLRenderer) {
    const u = () => ({
      tDepth: { value: null }, uProj: { value: new THREE.Vector4() }, uNF: { value: new THREE.Vector2() }, uPx: { value: new THREE.Vector2() },
      tMap: { value: null },
    });
    const mk = (frag: string, extra: Record<string, THREE.IUniform> = {}, blend = false) =>
      new THREE.ShaderMaterial({
        vertexShader: VERT, fragmentShader: frag, uniforms: { ...u(), ...extra }, depthTest: false, depthWrite: false,
        ...(blend ? { blending: THREE.AdditiveBlending } : { blending: THREE.NoBlending }),
      });
    this.mats = {
      ao: mk(AO, { uRadius: { value: 26 }, uDirs: { value: 5 } }),
      blur: mk(AOBLUR, { uDir: { value: new THREE.Vector2() } }),
      down: mk(DOWN, { uFirst: { value: 0 } }),
      up: mk(UP, {}, true),
      dof: mk(DOF, { uFocus: { value: 1 }, uAperture: { value: 0 }, uMaxCoc: { value: 9 } }),
      final: mk(FINAL, {
        tAo: { value: null }, tBloom: { value: null }, tDof: { value: null }, uAo: { value: 0 }, uBloom: { value: 0 }, uDof: { value: 0 },
        uExposure: { value: 1 }, uThermal: { value: 0 }, uTime: { value: 0 }, uVig: { value: 0.3 }, uLift: { value: 0 }, uSmooth: { value: 0 },
        uRange: { value: new THREE.Vector2(18, 230) }, uPaper: { value: new THREE.Color() },
      }),
    };
    this.quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), this.mats.final);
    this.quad.frustumCulled = false;
    this.scene.add(this.quad);
    this.scene.matrixWorldAutoUpdate = false;
    this.resize(2, 2);
  }

  configure(s: PostSettings): void {
    this.settings = s;
    this.resize(this.w, this.h);
  }

  resize(w: number, h: number): void {
    this.w = Math.max(2, w | 0);
    this.h = Math.max(2, h | 0);
    this.disposeTargets();
    const depth = new THREE.DepthTexture(this.w, this.h, THREE.UnsignedIntType);
    this.main = new THREE.WebGLRenderTarget(this.w, this.h, {
      type: THREE.HalfFloatType, samples: this.settings.samples, depthTexture: depth,
      minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter,
    });
    const half = (type: THREE.TextureDataType, div: number, format: THREE.PixelFormat = THREE.RGBAFormat) =>
      new THREE.WebGLRenderTarget(Math.max(2, Math.ceil(this.w / div)), Math.max(2, Math.ceil(this.h / div)), {
        type, format, depthBuffer: false, minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter,
      });
    this.aoA = half(THREE.UnsignedByteType, 2, THREE.RedFormat);
    this.aoB = half(THREE.UnsignedByteType, 2, THREE.RedFormat);
    this.dofT = half(THREE.HalfFloatType, 2);
    this.chain = [2, 4, 8, 16, 32].map((d) => half(THREE.HalfFloatType, d));
  }

  private disposeTargets(): void {
    for (const t of [this.main, this.aoA, this.aoB, this.dofT, ...this.chain]) {
      t?.depthTexture?.dispose();
      t?.dispose();
    }
  }

  private pass(mat: THREE.ShaderMaterial, target: THREE.WebGLRenderTarget | null, clear = false): void {
    this.quad.material = mat;
    this.gl.setRenderTarget(target);
    if (clear) this.gl.clear();
    this.gl.render(this.scene, this.cam);
  }

  /** To the canvas, or to `out` of the same size. */
  render(scene: THREE.Scene, camera: THREE.PerspectiveCamera, out: THREE.WebGLRenderTarget | null = null): void {
    const gl = this.gl;
    const s = this.settings;
    gl.setRenderTarget(this.main);
    gl.clear();
    gl.render(scene, camera);
    const auto = gl.autoClear;
    const shadowAuto = gl.shadowMap.autoUpdate;
    gl.autoClear = false;
    gl.shadowMap.autoUpdate = false;
    const ty = Math.tan((camera.fov * Math.PI) / 360) / camera.zoom;
    for (const m of [this.mats.ao, this.mats.blur, this.mats.dof, this.mats.final]) {
      m.uniforms['tDepth']!.value = this.main.depthTexture;
      (m.uniforms['uProj']!.value as THREE.Vector4).set(ty * camera.aspect, ty, 0, 0);
      (m.uniforms['uNF']!.value as THREE.Vector2).set(camera.near, camera.far);
      (m.uniforms['uPx']!.value as THREE.Vector2).set(1 / this.w, 1 / this.h);
    }
    const F = this.mats.final.uniforms;
    const useAo = s.ao && !this.thermal;
    const useDof = s.dof && this.aperture > 0 && !this.thermal;
    const useBloom = s.bloom && !this.thermal;
    if (useAo) {
      this.pass(this.mats.ao, this.aoA);
      const B = this.mats.blur.uniforms;
      B['tMap']!.value = this.aoA.texture;
      (B['uDir']!.value as THREE.Vector2).set(2 / this.w, 0);
      this.pass(this.mats.blur, this.aoB);
      B['tMap']!.value = this.aoB.texture;
      (B['uDir']!.value as THREE.Vector2).set(0, 2 / this.h);
      this.pass(this.mats.blur, this.aoA);
    }
    if (useDof) {
      const U = this.mats.dof.uniforms;
      U['tMap']!.value = this.main.texture;
      U['uFocus']!.value = this.focus;
      U['uAperture']!.value = this.aperture;
      U['uMaxCoc']!.value = Math.max(3, this.h * 0.011);
      this.pass(this.mats.dof, this.dofT);
    }
    if (useBloom) {
      let src: THREE.WebGLRenderTarget = this.main;
      const U = this.mats.down.uniforms;
      this.chain.forEach((t, i) => {
        U['tMap']!.value = src.texture;
        (U['uPx']!.value as THREE.Vector2).set(1 / src.width, 1 / src.height);
        U['uFirst']!.value = i === 0 ? 1 : 0;
        this.pass(this.mats.down, t);
        src = t;
      });
      for (let i = this.chain.length - 1; i > 0; i--) {
        const V = this.mats.up.uniforms;
        const from = this.chain[i]!;
        V['tMap']!.value = from.texture;
        (V['uPx']!.value as THREE.Vector2).set(1 / from.width, 1 / from.height);
        this.pass(this.mats.up, this.chain[i - 1]!);
      }
    }
    F['tMap']!.value = this.main.texture;
    F['tAo']!.value = this.aoA.texture;
    F['tBloom']!.value = this.chain[0]!.texture;
    F['tDof']!.value = this.dofT.texture;
    F['uAo']!.value = useAo ? 0.8 : 0;
    F['uBloom']!.value = useBloom ? this.bloom : 0;
    F['uDof']!.value = useDof ? 1 : 0;
    F['uExposure']!.value = this.exposure;
    F['uThermal']!.value = this.thermal ? 1 : 0;
    F['uTime']!.value = this.time;
    F['uVig']!.value = this.vignette;
    F['uSmooth']!.value = s.samples === 0 && !this.thermal ? 1 : 0;
    (F['uRange']!.value as THREE.Vector2).set(...this.range);
    this.pass(this.mats.final, out);
    gl.autoClear = auto;
    gl.shadowMap.autoUpdate = shadowAuto;
  }

  dispose(): void {
    this.disposeTargets();
    this.quad.geometry.dispose();
    for (const m of Object.values(this.mats)) m.dispose();
  }
}
