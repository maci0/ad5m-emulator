// Loads the generated model, assigns surfaces and exposes its named parts.
// SPDX-License-Identifier: GPL-2.0-or-later

import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { MeshoptDecoder } from 'three/examples/jsm/libs/meshopt_decoder.module.js';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import modelUrl from './model/printer.glb?url';
import aoBody from './model/ao-body.png?url';
import aoSky from './model/ao-body-sky.png?url';
import aoTool from './model/ao-tool.png?url';
import aoBed from './model/ao-bed.png?url';
import aoElec from './model/ao-elec.png?url';
import { fetchBytes } from '../fetch-bytes';
import { makeSurface, paneFilter, type Surface, type SurfaceTextures } from './materials';
import { plain } from './plain';
import type { DetailKind } from './textures';

export interface PrinterModel {
  root: THREE.Group;
  /** Named empties of the generator script; animate these. */
  parts: Map<string, THREE.Object3D>;
  surfaces: Map<string, Surface>;
  linkGeometry: THREE.BufferGeometry;
  linkMaterial: Surface;
  textures: SurfaceTextures;
  triangles: number;
}

/** Undo KHR_mesh_quantization so geometry is plain millimetres. */
function toMillimetres(mesh: THREE.Mesh, matrix: THREE.Matrix4): THREE.BufferGeometry {
  const src = mesh.geometry;
  const g = new THREE.BufferGeometry();
  const grab = (name: string, n: number): THREE.BufferAttribute | null => {
    const a = src.getAttribute(name);
    if (!a) return null;
    const out = new Float32Array(a.count * n);
    for (let i = 0; i < a.count; i++) {
      out[i * n] = a.getX(i);
      out[i * n + 1] = a.getY(i);
      if (n > 2) out[i * n + 2] = a.getZ(i);
    }
    return new THREE.BufferAttribute(out, n);
  };
  g.setAttribute('position', grab('position', 3)!);
  g.setAttribute('normal', grab('normal', 3)!);
  // Chip tops and the display carry a picture UV; the rest only the AO atlas.
  const uv0 = grab('uv', 2);
  const uv1 = grab('uv1', 2);
  g.setAttribute('uv', uv0 ?? new THREE.BufferAttribute(new Float32Array(g.getAttribute('position').count * 2), 2));
  g.setAttribute('aoUv', uv1 ?? new THREE.BufferAttribute(new Float32Array(g.getAttribute('position').count * 2), 2));
  const idx = src.getIndex();
  if (idx) g.setIndex(Array.from(idx.array));
  g.applyMatrix4(matrix);
  return g;
}

const aoTag = (o: THREE.Object3D): string | null => (o.userData['ao'] as string | undefined) ?? null;

/** Parts that stay where they are, but that the memory map can point to. */
export const MARKED: ReadonlySet<string> = new Set(['screen_glass', 'usb', 'camera', 'led_bar', 'power_button']);

/** A file without which there is no picture: tried again by itself, but not if the site does not have it. */
const modelFile = (url: string, onProgress?: (done: number) => void): Promise<ArrayBuffer> => fetchBytes(url, { triesIfMissing: 1, onProgress });

/** A picture of the model as a texture. */
export async function loadMap(url: string): Promise<THREE.Texture> {
  const at = URL.createObjectURL(new Blob([await modelFile(url)], { type: 'image/png' }));
  try {
    return await new THREE.TextureLoader().loadAsync(at);
  } finally {
    URL.revokeObjectURL(at);
  }
}

/** Parts that stand in the room although they share surfaces with the chamber: the light of the chamber does not reach them. `printer` holds the inlet tube of the filament. */
export const OUTSIDE: ReadonlySet<string> = new Set(['cover_top', 'spool_holder', 'spool', 'printer', 'header', 'power_button', 'usb', 'panel_rear', 'base_skirt']);

export async function loadPrinter(detail: Partial<Record<DetailKind, THREE.Texture>>, onProgress: (f: number) => void): Promise<PrinterModel> {
  const loader = new GLTFLoader();
  loader.setMeshoptDecoder(MeshoptDecoder);
  const loadAo = async (url: string): Promise<THREE.Texture> => {
    const t = await loadMap(url);
    t.flipY = false;
    t.anisotropy = plain.on ? 1 : 4;
    t.generateMipmaps = true;
    if (plain.on) t.minFilter = THREE.LinearMipmapNearestFilter;
    return t;
  };
  const [gltf, body, sky, tool, bed, elec] = await Promise.all([
    modelFile(modelUrl, (done) => onProgress(done / Number(import.meta.env['MODEL_BYTES']))).then((data) => loader.parseAsync(data, '')),
    loadAo(aoBody),
    loadAo(aoSky),
    loadAo(aoTool),
    loadAo(aoBed),
    loadAo(aoElec),
  ]);
  const textures: SurfaceTextures = {
    detail,
    sky,
    ao: new Map([
      ['body', body],
      ['tool', tool],
      ['bed', bed],
      ['elec', elec],
    ]),
  };
  const surfaces = new Map<string, Surface>();
  const surfaceFor = (name: string, ao: string | null, room = false): Surface => {
    const key = `${name}|${ao ?? ''}${room ? '|room' : ''}`;
    let s = surfaces.get(key);
    if (!s) {
      s = makeSurface(name, textures, ao, room ? { inside: false } : {});
      surfaces.set(key, s);
    }
    return s;
  };

  const root = new THREE.Group();
  const parts = new Map<string, THREE.Object3D>();
  let triangles = 0;
  let linkGeometry = new THREE.BufferGeometry();

  /**
   * A node the generator marks with `n` becomes a part that can move. Meshes
   * below it that are not parts themselves merge into one draw call per
   * surface.
   */
  const convert = (src: THREE.Object3D, parent: THREE.Object3D): void => {
    const o = new THREE.Group();
    o.name = src.name;
    parent.add(o);
    parts.set(src.name, o);
    const buckets = new Map<Surface, THREE.BufferGeometry[]>();
    const own = (g: THREE.BufferGeometry, s: Surface, name: string): void => {
      triangles += (g.getIndex()?.count ?? 0) / 3;
      const mesh = new THREE.Mesh(g, s);
      mesh.name = name;
      mesh.castShadow = !s.spec.glass;
      mesh.receiveShadow = true;
      if (s.spec.glass) mesh.renderOrder = 10;
      if (s.spec.through) mesh.add(paneFilter(g, s.spec.through));
      o.add(mesh);
    };
    const walk = (node: THREE.Object3D, base: THREE.Matrix4, tag: string | null): void => {
      node.updateMatrix();
      const m = base.clone().multiply(node.matrix);
      if (node instanceof THREE.Mesh) {
        const name = (node.material as THREE.Material).name;
        // The baked map holds only shade for the filters: they lie behind a grille.
        const s = surfaceFor(name, name === 'filter' ? null : tag, OUTSIDE.has(src.name));
        const g = toMillimetres(node, m);
        if (name === 'chiptop' || name === 'lcd') own(g, s, node.name);
        else buckets.set(s, [...(buckets.get(s) ?? []), g]);
      }
      for (const c of node.children) descend(c, m, tag);
    };
    const descend = (c: THREE.Object3D, base: THREE.Matrix4, tag: string | null): void => {
      // The packer moves a mesh with children to an unnamed child node, and
      // the loader splits meshes by material; both keep the tags of the node.
      const split = c.userData['name'] === undefined;
      if (!split && (c.userData['n'] === 1 || MARKED.has(c.name))) convert(c, o);
      else walk(c, base, split ? tag : aoTag(c));
    };
    // The packer stores the quantisation of a mesh as scale and offset of its
    // node. The generator itself never scales a part, so scale means that.
    const packed = Math.abs(src.scale.x - 1) > 1e-6;
    if (src instanceof THREE.Mesh) walk(src, new THREE.Matrix4(), aoTag(src));
    else if (packed) {
      src.updateMatrix();
      for (const c of src.children) descend(c, src.matrix, aoTag(src));
    } else {
      o.position.copy(src.position);
      o.quaternion.copy(src.quaternion);
      o.scale.copy(src.scale);
      for (const c of src.children) descend(c, new THREE.Matrix4(), aoTag(src));
    }
    o.userData['rest'] = o.position.clone();
    o.userData['turn'] = o.quaternion.clone();
    for (const [s, list] of buckets) {
      const g = list.length === 1 ? list[0]! : mergeGeometries(list, false);
      if (!g) throw new Error(`Cannot merge parts of ${src.name}`);
      if (src.name === 'chain_link') linkGeometry = g;
      else own(g, s, `${src.name}:${s.name}`);
    }
  };
  const top = gltf.scene.children.find((c) => c.name === 'printer');
  if (!top) throw new Error('printer.glb has no root node');
  convert(top, root);
  return { root, parts, surfaces, linkGeometry, linkMaterial: surfaceFor('chain', null), textures, triangles };
}
