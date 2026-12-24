import { expect, test } from 'bun:test';
import * as THREE from 'three';
import { makeSurface, shared, type SurfaceTextures } from './materials';
import { Belt, CableChain, LiveTube, RibbonCable } from './motion';

/** Share of the triangles that look against the normals of their corners. */
function insideOut(mesh: THREE.Mesh): number {
  const pos = mesh.geometry.getAttribute('position');
  const nor = mesh.geometry.getAttribute('normal');
  const idx = mesh.geometry.index!;
  const [a, b, c, n, m] = Array.from({ length: 5 }, () => new THREE.Vector3()) as [THREE.Vector3, THREE.Vector3, THREE.Vector3, THREE.Vector3, THREE.Vector3];
  let bad = 0;
  let all = 0;
  for (let i = 0; i < idx.count; i += 3) {
    const v = [idx.getX(i), idx.getX(i + 1), idx.getX(i + 2)] as const;
    a.fromBufferAttribute(pos, v[0]);
    b.fromBufferAttribute(pos, v[1]).sub(a);
    c.fromBufferAttribute(pos, v[2]).sub(a);
    b.cross(c);
    if (b.length() < 1e-9) continue;
    n.set(0, 0, 0);
    for (const k of v) n.add(m.fromBufferAttribute(nor, k));
    all++;
    if (b.dot(n) < 0) bad++;
  }
  expect(all).toBeGreaterThan(0);
  return bad / all;
}

const mat = (): THREE.MeshStandardMaterial => new THREE.MeshStandardMaterial();

test('a tube shows its outside', () => {
  const tube = new LiveTube(24, 7, 1, mat());
  tube.update([new THREE.Vector3(0, 0, 0), new THREE.Vector3(10, 30, 5), new THREE.Vector3(40, 35, -5)]);
  expect(insideOut(tube.mesh)).toBe(0);
});

test('hose and head cable show their outside', () => {
  const chain = new CableChain(new THREE.BoxGeometry(), mat(), mat(), mat());
  chain.update(40, -30);
  const tubes = chain.group.children.filter((c): c is THREE.Mesh => c instanceof THREE.Mesh && !(c instanceof THREE.InstancedMesh));
  expect(tubes.length).toBe(2);
  for (const t of tubes) expect(insideOut(t)).toBeLessThan(0.01);
});

test('the flat cable is lit along its turn and drawn from both sides', () => {
  const m = mat();
  const cable = new RibbonCable(m, 60, 196, -125.5, -118);
  for (const bed of [0, 90, 190]) {
    cable.update(bed);
    expect(insideOut(cable.mesh)).toBe(0);
  }
  expect(m.side).toBe(THREE.DoubleSide);
});

const baked = new THREE.Texture();
const TEX: SurfaceTextures = { detail: {}, ao: new Map([['body', baked]]), sky: baked };

test('a mesh made in code takes no surface with baked shade', () => {
  expect(() => new LiveTube(4, 5, 1, makeSurface('filament', TEX, 'body'))).toThrow('baked shade');
  expect(() => new Belt(4, 0, 6, makeSurface('wire', TEX, 'body'))).toThrow('baked shade');
  expect(() => new LiveTube(4, 5, 1, makeSurface('filament', TEX, null))).not.toThrow();
});

test('the shade baked with the printer whole gives way when it is taken apart', () => {
  const m = makeSurface('frame', TEX, 'body');
  const sh = { uniforms: {}, vertexShader: THREE.ShaderLib.physical.vertexShader, fragmentShader: THREE.ShaderLib.physical.fragmentShader } as THREE.WebGLProgramParametersWithUniforms;
  m.onBeforeCompile(sh, {} as THREE.WebGLRenderer);
  expect(sh.uniforms['uApart']).toBe(shared.uApart);
  expect(sh.fragmentShader).toContain('mix( aoS, 0.5 + 0.5 * aoS, uApart )');
});
