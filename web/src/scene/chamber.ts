// What the camera in the chamber sees, as the JPEG file that the emulated USB
// camera takes (usb-camera.h): 640x480, at most 614400 bytes, upright.
// The place of the camera is the guess of the model; its lens is one too.
// SPDX-License-Identifier: GPL-2.0-or-later

import * as THREE from 'three';
import { Post } from './post';

export const PICTURE = { width: 640, height: 480, maxBytes: 614_400 } as const;

/** Rows of WebGL run from the bottom up, rows of a picture from the top down. */
export function topDown(px: Uint8Array, width: number, height: number): Uint8ClampedArray<ArrayBuffer> {
  const out = new Uint8ClampedArray(px.length);
  const row = width * 4;
  for (let y = 0; y < height; y++) out.set(px.subarray(y * row, (y + 1) * row), (height - 1 - y) * row);
  return out;
}

export class ChamberCamera {
  readonly camera = new THREE.PerspectiveCamera(56, PICTURE.width / PICTURE.height, 8, 6000);
  private readonly post: Post;
  private readonly out = new THREE.WebGLRenderTarget(PICTURE.width, PICTURE.height, { depthBuffer: false });
  private readonly canvas = new OffscreenCanvas(PICTURE.width, PICTURE.height);
  private readonly ctx = this.canvas.getContext('2d', { alpha: false })!;
  private readonly px = new Uint8Array(PICTURE.width * PICTURE.height * 4);

  constructor(private readonly gl: THREE.WebGLRenderer) {
    // In front of the lens of the model, turned to where the nozzle prints.
    this.camera.position.set(-126, 350, 166);
    this.camera.lookAt(4, 282, 10);
    this.camera.updateMatrixWorld();
    this.post = new Post(gl);
    this.post.configure({ samples: 4, ao: false, bloom: false, dof: false });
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
