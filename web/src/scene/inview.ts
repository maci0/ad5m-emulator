// Which moving parts the last picture shows. The graphics card counts whether a
// pixel of them passed the depth test, so a part behind a panel is told from one
// behind a grille. Its answer comes some pictures later. Without one each part
// counts as shown, so a browser that never answers draws as if nobody had asked.
// SPDX-License-Identifier: GPL-2.0-or-later

import type * as THREE from 'three';

type Queries = Pick<WebGL2RenderingContext, 'ANY_SAMPLES_PASSED' | 'QUERY_RESULT' | 'QUERY_RESULT_AVAILABLE' | 'createQuery' | 'deleteQuery' | 'beginQuery' | 'endQuery' | 'getQueryParameter'>;

/** An answer later than this many calls of needs() is not waited for. */
const LATE = 10;

export class InView<K> {
  /** The questions of one picture, until all are answered. */
  private asked: { of: K; query: WebGLQuery }[] | null = null;
  private readonly spare: WebGLQuery[] = [];
  /** By the last answer; null before the first, when each counts as shown. */
  private shown: ReadonlySet<K> | null = null;
  private asking = false;
  /** Calls of needs() since the question. */
  private waited = 0;

  constructor(private readonly gl: Queries) {}

  /** True when no answer is cached or pending for the current view. */
  get wantsQuery(): boolean {
    return this.shown === null && this.asked === null;
  }

  /**
   * Ask for `mesh` as a piece of `of`. What can hide it has to be drawn before
   * it, so an opaque mesh needs a renderOrder above that of the others.
   */
  watch(mesh: THREE.Object3D, of: K): void {
    const { gl } = this;
    mesh.onBeforeRender = () => {
      if (!this.asking) return;
      const query = this.spare.pop() ?? gl.createQuery();
      this.asked!.push({ of, query });
      gl.beginQuery(gl.ANY_SAMPLES_PASSED, query);
    };
    mesh.onAfterRender = () => {
      if (this.asking) gl.endQuery(gl.ANY_SAMPLES_PASSED);
    };
  }

  /**
   * Draw a picture of the page. Only asks when `ask` is true and no answer is
   * cached or pending for the current view.
   */
  during(draw: () => void, ask = false): void {
    if (ask && this.asked === null && this.shown === null) {
      this.asked = [];
      this.waited = 0;
      this.asking = true;
    }
    try {
      draw();
    } finally {
      this.asking = false;
    }
  }

  /**
   * Whether one of `turning` needs another picture: it is in the last one, or
   * no answer is known for the current view yet.
   */
  needs(turning: readonly K[]): boolean {
    const { gl, asked } = this;
    if (asked?.every((a) => gl.getQueryParameter(a.query, gl.QUERY_RESULT_AVAILABLE) as boolean)) {
      this.shown = new Set(asked.filter((a) => gl.getQueryParameter(a.query, gl.QUERY_RESULT) as boolean).map((a) => a.of));
      this.spare.push(...asked.map((a) => a.query));
      this.asked = null;
    } else if (asked && ++this.waited > LATE) {
      for (const a of asked) gl.deleteQuery(a.query);
      this.asked = this.shown = null;
    }
    if (turning.length === 0) return false;
    const { shown } = this;
    return shown === null || turning.some((k) => shown.has(k));
  }

  /** The camera, viewport or an occluder changed: drop the cached answer and any pending query. */
  invalidate(): void {
    if (this.asked !== null) {
      this.spare.push(...this.asked.map((a) => a.query));
      this.asked = null;
    }
    this.shown = null;
    this.waited = 0;
  }

  /** The context was lost, and its questions with it. */
  reset(): void {
    this.asked = this.shown = null;
    this.spare.length = 0;
    this.waited = 0;
  }
}
