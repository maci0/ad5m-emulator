// The camera in the chamber: its place and lens, for the view "Camera" and for
// the JPEG file that the emulated USB camera takes (usb-camera.h): 640x480, at
// most 614400 bytes, upright. model/dims.json says where the numbers are from
// and which of them are guessed.
// SPDX-License-Identifier: GPL-2.0-or-later

import * as THREE from 'three';
import { DIMS } from './dims';
import { Post, type PostSettings } from './post';

export const PICTURE = { width: 640, height: 480, maxBytes: 614_400 } as const;

const LENS = DIMS.chamberCamera;

/** Gives a camera the place, the direction, the angle and the shape of the picture of the one in the chamber. */
export function throughLens(c: THREE.PerspectiveCamera): void {
  const [x, y, z] = LENS.lens as [number, number, number];
  const [ax, ay, az] = LENS.aim as [number, number, number];
  c.aspect = PICTURE.width / PICTURE.height;
  c.fov = 2 * THREE.MathUtils.radToDeg(Math.atan(Math.tan(THREE.MathUtils.degToRad(LENS.across) / 2) / c.aspect));
  c.near = 8;
  c.far = 6000;
  c.position.set(x, z, -y);
  c.lookAt(ax, az, -ay);
  c.updateProjectionMatrix();
  c.updateMatrixWorld();
}

/** The camera adds nothing to the picture that belongs to the look of the page. */
export const PLAIN_LOOK = { ao: false, bloom: false, dof: false } as const satisfies Partial<PostSettings>;

/**
 * The line below the view "Camera". `reads`: the software of the printer was seen to take a picture just now.
 * Nothing is said without one: the camera may be off, or the printer is slow and its next picture not yet due.
 */
export const cameraHint = (reads: boolean): string =>
  `Chamber camera, ${PICTURE.width}\u00a0×\u00a0${PICTURE.height}. This view does not turn.${reads ? " The printer's software reads it now." : ''}`;

/** Rows of WebGL run from the bottom up, rows of a picture from the top down. */
export function topDown(px: Uint8Array, width: number, height: number): Uint8ClampedArray<ArrayBuffer> {
  const out = new Uint8ClampedArray(px.length);
  const row = width * 4;
  for (let y = 0; y < height; y++) out.set(px.subarray(y * row, (y + 1) * row), (height - 1 - y) * row);
  return out;
}

export class ChamberCamera {
  readonly camera = new THREE.PerspectiveCamera();
  private readonly post: Post;
  private readonly out = new THREE.WebGLRenderTarget(PICTURE.width, PICTURE.height, { depthBuffer: false });
  private readonly canvas = new OffscreenCanvas(PICTURE.width, PICTURE.height);
  private readonly ctx = this.canvas.getContext('2d', { alpha: false })!;
  private readonly px = new Uint8Array(PICTURE.width * PICTURE.height * 4);

  constructor(private readonly gl: THREE.WebGLRenderer) {
    throughLens(this.camera);
    this.post = new Post(gl);
    this.post.configure({ samples: 4, ...PLAIN_LOOK });
    this.post.resize(PICTURE.width, PICTURE.height);
  }

  /** Draws at once; the scene may change again as soon as this returns. One call at a time. */
  async take(scene: THREE.Scene, exposure: number, quality = 0.85): Promise<Uint8Array> {
    this.post.exposure = exposure;
    this.post.render(scene, this.camera, this.out);
    this.gl.setRenderTarget(null);
    // The wait for the graphics card polls with timers, which a hidden tab slows to seconds.
    if (document.hidden) this.gl.readRenderTargetPixels(this.out, 0, 0, PICTURE.width, PICTURE.height, this.px);
    else await this.gl.readRenderTargetPixelsAsync(this.out, 0, 0, PICTURE.width, PICTURE.height, this.px);
    this.ctx.putImageData(new ImageData(topDown(this.px, PICTURE.width, PICTURE.height), PICTURE.width), 0, 0);
    const file = await this.canvas.convertToBlob({ type: 'image/jpeg', quality });
    if (file.type !== 'image/jpeg') throw new Error('This browser cannot write a JPEG file');
    if (file.size > PICTURE.maxBytes) throw new Error(`The picture has ${file.size} bytes, the camera takes ${PICTURE.maxBytes}`);
    return new Uint8Array(await file.arrayBuffer());
  }
}
