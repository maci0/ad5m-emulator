// SPDX-License-Identifier: GPL-2.0-or-later
import { expect, test } from 'bun:test';
import * as THREE from 'three';
import { InView } from './inview';

/** Answers only when told, as a graphics card that is some pictures behind. */
function fakeGl() {
  const gl = {
    ANY_SAMPLES_PASSED: 1, QUERY_RESULT: 2, QUERY_RESULT_AVAILABLE: 3, ready: false, made: 0, began: 0, open: null as { passed: boolean } | null,
    createQuery: () => (gl.made++, { passed: false }),
    deleteQuery: () => void gl.made--,
    beginQuery: (_: number, q: { passed: boolean }) => { expect(gl.open).toBeNull(); gl.began++; q.passed = false; gl.open = q; },
    endQuery: () => { expect(gl.open).not.toBeNull(); gl.open = null; },
    getQueryParameter: (q: { passed: boolean }, what: number) => (what === gl.QUERY_RESULT ? q.passed : gl.ready),
  };
  return gl;
}

function scene() {
  const gl = fakeGl();
  const view = new InView<'a' | 'b'>(gl as unknown as WebGL2RenderingContext);
  const meshes = { a: new THREE.Object3D(), b: new THREE.Object3D() };
  view.watch(meshes.a, 'a');
  view.watch(meshes.b, 'b');
  /** A picture; of `drawn` only those in `seen` leave a pixel. */
  const raw = (seen: string, drawn = 'ab') => {
    for (const [name, mesh] of Object.entries(meshes)) {
      if (!drawn.includes(name)) continue;
      (mesh.onBeforeRender as () => void)();
      if (gl.open) gl.open.passed = seen.includes(name);
      (mesh.onAfterRender as () => void)();
    }
  };
  return { gl, view, raw, picture: (seen: string, ask = true, drawn?: string) => view.during(() => raw(seen, drawn), ask) };
}

test('until the first answer each part counts as shown, but one that stands needs nothing', () => {
  const { gl, view, picture } = scene();
  expect(view.needs(['a'])).toBe(true);
  expect(view.wantsQuery).toBe(true);
  // Non-fan draws do not start a query.
  picture('', false);
  expect(gl.began).toBe(0);
  expect(view.wantsQuery).toBe(true);
  picture('', true);
  expect(gl.began).toBe(2);
  expect(view.needs(['a'])).toBe(true);
  expect(view.wantsQuery).toBe(false);
  expect(view.needs([])).toBe(false);
});

test('a part that turns behind a panel or outside of the picture needs none, one that is seen does without re-querying', () => {
  const { gl, view, picture } = scene();
  picture('a', true);
  gl.ready = true;
  expect(view.needs(['b'])).toBe(false);
  expect(view.wantsQuery).toBe(false);
  expect(view.needs(['a', 'b'])).toBe(true);
  expect(view.wantsQuery).toBe(false);
  const began = gl.began;
  // Once answered for this pose, no more queries are issued.
  for (let i = 0; i < 20; i++) {
    picture('', true);
    expect(view.needs(['a', 'b'])).toBe(true);
  }
  expect(gl.began).toBe(began);
  // Invalidating for a new pose clears the cache and allows one new query.
  view.invalidate();
  expect(view.wantsQuery).toBe(true);
  expect(view.needs(['a', 'b'])).toBe(true);
  picture('', true, 'b');
  expect(view.needs(['a', 'b'])).toBe(false);
  expect(gl.began).toBe(began + 1);
});

test('invalidate cancels a pending query and reuses query objects', () => {
  const { gl, view, picture } = scene();
  picture('a', true);
  expect(gl.began).toBe(2);
  expect(gl.made).toBe(2);
  view.invalidate();
  expect(view.wantsQuery).toBe(true);
  picture('', true);
  expect(gl.began).toBe(4);
  expect(gl.made).toBe(2);
  gl.ready = true;
  expect(view.needs(['a'])).toBe(false);
});

test('other pictures are not asked about, and questions are used again', () => {
  const { gl, view, raw, picture } = scene();
  raw('ab');
  expect(gl.made).toBe(0);
  gl.ready = true;
  for (let i = 0; i < 20; i++) {
    picture('', true);
    expect(view.needs(['a'])).toBe(false);
  }
  expect(gl.made).toBe(2);
  expect(gl.began).toBe(2);
  view.reset();
  expect(view.needs(['a'])).toBe(true);
  expect(view.wantsQuery).toBe(true);
});

test('without an answer a part that turns is drawn all the time, also when it was hidden before', () => {
  const { gl, view, picture } = scene();
  for (let i = 0; i < 50; i++) {
    expect(view.needs(['a'])).toBe(true);
    picture('a', view.wantsQuery);
  }
  gl.ready = true;
  view.needs(['a']);
  view.invalidate();
  picture('', true);
  expect(view.needs(['a'])).toBe(false);
  // It comes into view, and from now on nothing is answered.
  view.invalidate();
  gl.ready = false;
  picture('a', true);
  const needs = Array.from({ length: 60 }, () => {
    const n = view.needs(['a']);
    if (n) picture('a', view.wantsQuery);
    return n;
  });
  expect(needs).not.toContain(false);
  expect(gl.made).toBeLessThanOrEqual(4);
  // An answer ends that.
  gl.ready = true;
  view.needs(['a']);
  view.invalidate();
  picture('', true);
  expect(view.needs(['a'])).toBe(false);
});
