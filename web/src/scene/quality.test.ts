// SPDX-License-Identifier: GPL-2.0-or-later
import { describe, expect, test } from 'bun:test';
import { LEVELS, Pacer, QualityControl } from './quality';

/** Only what Pacer uses; `done` is when the current frame is drawn. */
function fakeGl() {
  const gl = {
    SYNC_STATUS: 1, SIGNALED: 2, SYNC_GPU_COMMANDS_COMPLETE: 3, signaled: false, open: 0,
    fenceSync: () => (gl.open++, (gl.signaled = false), {}),
    deleteSync: () => void gl.open--,
    getSyncParameter: () => (gl.signaled ? gl.SIGNALED : 0),
    flush: () => {},
  };
  return gl;
}

describe('Pacer', () => {
  test('fast frames follow each other without a gap', () => {
    const gl = fakeGl();
    const p = new Pacer(gl as unknown as WebGL2RenderingContext);
    for (let now = 0; now < 200; now += 16) {
      expect(p.free(now)).toBe(true);
      p.drew(now);
      gl.signaled = true;
    }
    expect(p.took()).toBeNull();
  });

  test('a graphics card one or two frames behind is not held back', () => {
    const gl = fakeGl();
    const p = new Pacer(gl as unknown as WebGL2RenderingContext);
    p.drew(0);
    expect(p.free(16)).toBe(true);
    p.drew(16);
    expect(p.free(33)).toBe(true);
    expect(gl.open).toBe(1);
  });

  test('a long frame is followed by a pause of the same length', () => {
    const gl = fakeGl();
    const p = new Pacer(gl as unknown as WebGL2RenderingContext);
    p.drew(0);
    expect(p.free(100)).toBe(false);
    gl.signaled = true;
    expect(p.free(400)).toBe(false);
    expect(p.took()).toBe(400);
    expect(p.took()).toBeNull();
    expect(p.free(799)).toBe(false);
    expect(p.free(800)).toBe(true);
  });

  test('a context that never answers does not stop the picture for good', () => {
    const p = new Pacer(fakeGl() as unknown as WebGL2RenderingContext);
    p.drew(0);
    expect(p.free(4000)).toBe(false);
    p.free(5001);
    expect(p.free(6002)).toBe(true);
  });
});

describe('QualityControl', () => {
  const feed = (q: QualityControl, ms: number, n = 400) => {
    for (let i = 0; i < n; i++) q.frame(ms);
    return q.level;
  };
  test('the simplified picture is never left', () => expect(feed(new QualityControl(0), 5)).toBe(0));
  test('a weak graphics card keeps the full picture', () => expect(feed(new QualityControl(3), 30)).toBe(1));
  test('a renderer as slow as software goes to the simplified picture', () => expect(feed(new QualityControl(3), 400)).toBe(0));
  test('a fast card reaches the highest level', () => expect(feed(new QualityControl(3), 16.7)).toBe(LEVELS.length - 1));
  // Without it the edges of the printer fall apart into black dashes; software has the filter of post.ts for that.
  test('every level for a graphics card smooths its edges', () => expect(LEVELS.slice(1).filter((l) => l.samples === 0)).toEqual([]));
});

describe('settled', () => {
  const feed = (q: QualityControl, ms: number) => {
    let n = 0;
    while (!q.settled && n < 5000) { q.frame(ms); n++; }
    return n;
  };

  test('a fast card is measured until it has the best picture, then the page may rest', () => {
    const q = new QualityControl(3);
    expect(q.settled).toBe(false);
    expect(feed(q, 16.7)).toBeLessThan(400);
    expect(q.level).toBe(LEVELS.length - 1);
    q.again();
    expect(feed(q, 16.7)).toBe(45);
  });

  test('a slow one goes down first, and the simplified picture is not measured', () => {
    const q = new QualityControl(3);
    expect(feed(q, 30)).toBeLessThan(400);
    expect(q.level).toBe(1);
    const p = new QualityControl(3);
    feed(p, 200);
    expect(p.level).toBe(0);
    p.again();
    expect(p.settled).toBe(true);
    expect(new QualityControl(0).settled).toBe(true);
  });
});
