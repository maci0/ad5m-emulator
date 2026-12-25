// A page whose printer does nothing draws nothing, and one where something in
// the picture moves draws as often as it can. The page is the one of
// choice.spec.ts: its scene can be reached from here. It shows the simulated print,
// which the test stops: from then on its clock runs and nothing else happens.
// SPDX-License-Identifier: GPL-2.0-or-later

import { expect, type Page, test } from '@playwright/test';
import { MACHINE } from './run.ts';

// Software rendering keeps a CI runner busy for 10 to 20 s per load.
test.describe.configure({ timeout: 120_000 });
test.use({ viewport: { width: 1000, height: 600 }, reducedMotion: 'reduce', serviceWorkers: 'block' });

interface Hooks {
  stage: {
    canvas: HTMLCanvasElement;
    stale: boolean;
    state: Record<string, unknown>;
    post: object;
    camera: { rotateY(angle: number): void };
    walls: { whole: boolean; sharp: number };
    fans: { turning: readonly string[] };
    changed(clock: number): boolean;
    render(time: number): void;
    renderer: { getContext(): WebGL2RenderingContext };
    part(name: string): { rotation: { x: number; y: number; z: number } };
    uploadScreen(px: Uint8ClampedArray): void;
  };
  line: { onRecords: (r: object) => void; latest: object | null; pose: Float64Array; steps: Float64Array };
  growth: { clear(): void };
  go(shot: object, instant?: boolean): void;
  SHOTS: readonly { id: string }[];
  newScreen(): void;
  setThermal(on: boolean): void;
  setRoom(lit: boolean): void;
  /** Pictures that were due, those drawn, and the pixels of the last one. */
  seen: { due: number; drawn: number; pixels: Uint8Array };
}

/** The page with the simulated print. */
async function open(page: Page): Promise<void> {
  await page.goto(MACHINE.url);
  await expect(page.locator('body')).toHaveAttribute('data-ready', '1', { timeout: 60_000 });
  await page.keyboard.press('Escape');
  // The first pictures come before the printer has told its state.
  await page.waitForFunction(() => (window as unknown as Hooks).line.latest !== null);
  // The photograph of the room comes after them and takes the place of its small one bit by bit.
  await page.waitForFunction(() => { const { walls } = (window as unknown as Hooks).stage; return walls.whole && walls.sharp >= 1; });
  await page.evaluate(() => {
    const w = window as unknown as Hooks;
    const { stage } = w;
    w.seen = { due: 0, drawn: 0, pixels: new Uint8Array() };
    // The grain of the picture is another one at each time.
    Object.defineProperty(stage.post, 'time', { get: () => 0, set: () => {} });
    const [changed, render] = [stage.changed.bind(stage), stage.render.bind(stage)];
    stage.changed = (clock) => (w.seen.due++, changed(clock));
    stage.render = (time) => {
      render(time);
      w.seen.drawn++;
      const gl = stage.renderer.getContext();
      const { drawingBufferWidth: x, drawingBufferHeight: y } = gl;
      w.seen.pixels = new Uint8Array(x * y * 4);
      gl.readPixels(0, 0, x, y, gl.RGBA, gl.UNSIGNED_BYTE, w.seen.pixels);
    };
  });
}

/** From now on the printer stands with all that the board drives off, but its clock and its power supply run. */
async function stop(page: Page): Promise<void> {
  await page.evaluate(() => {
    const { line, growth, stage } = window as unknown as Hooks;
    const latest = { ...line.latest, fan: { part: 0, heatbreak: 0, chamber: 0, internal: 0, external: 0, pcb: 0 }, motorStepHz: [0, 0, 0, 0], motorStalled: 0, temp: { hotend: 25, bed: 25, chamber: 25, ambient: 24 },
      // As on the emulated printer, whose servo is never quite still.
      get servoDeg() { return 115 + 0.001 * Math.sin(performance.now()); } };
    const [pose, steps] = [line.pose.slice(), line.steps.slice()];
    Object.defineProperty(line, 'latest', { get: () => latest, set: () => {} });
    // Copies: the page writes the next state into what it gets.
    Object.defineProperty(line, 'pose', { get: () => pose.slice() });
    Object.defineProperty(line, 'steps', { get: () => steps.slice() });
    line.onRecords = () => {};
    growth.clear();
    // The simulated printer draws its screen twice a second.
    const upload = stage.uploadScreen.bind(stage);
    stage.uploadScreen = () => {};
    Object.assign(window, { newScreen: () => { upload(new Uint8ClampedArray(800 * 480 * 4).fill(255)); } });
  });
  // The others run down, with a picture whenever one trades its disc for blades.
  await page.waitForFunction(() => (window as unknown as Hooks).stage.fans.turning.join() === 'supply');
  await rests(page);
}

/** Pictures due and drawn in `ms`. */
async function count(page: Page, ms: number): Promise<{ due: number; drawn: number }> {
  return page.evaluate(async (ms) => {
    const { seen } = window as unknown as Hooks;
    const { due, drawn } = seen;
    await new Promise((done) => setTimeout(done, ms));
    return { due: seen.due - due, drawn: seen.drawn - drawn };
  }, ms);
}
/** Waits until the page has drawn nothing for a second. */
async function rests(page: Page): Promise<void> {
  await expect.poll(async () => (await count(page, 1000)).drawn, { intervals: [0], timeout: 40_000 }).toBe(0);
}

test('at rest the page draws nothing, and what it shows is what it would draw', async ({ page }) => {
  await open(page);
  await stop(page);
  const { due, drawn } = await count(page, 6000);
  expect(due).toBeGreaterThan(60);
  expect(drawn).toBe(0);
  const differ = await page.evaluate(async () => {
    const { seen, stage } = window as unknown as Hooks;
    const out: number[] = [];
    for (let i = 0; i < 4; i++) {
      await new Promise((done) => setTimeout(done, 500));
      const [was, drawn] = [seen.pixels, seen.drawn];
      stage.stale = true;
      while (seen.drawn === drawn) await new Promise((done) => requestAnimationFrame(done));
      out.push(seen.pixels.length === was.length ? was.reduce((n, v, k) => Math.max(n, Math.abs(v - seen.pixels[k]!)), 0) : 255);
    }
    return out;
  });
  expect(differ).toEqual([0, 0, 0, 0]);
});

test('each change is drawn, and then the page rests again', async ({ page }) => {
  await open(page);
  /** The state follows the printer at each picture, so a value of the test has to hold against it. */
  const hold = (key: string, value: unknown) => page.evaluate(([key, value]) => {
    Object.defineProperty((window as unknown as Hooks).stage.state, key as string, { get: () => value, set: () => {}, configurable: true });
  }, [key, value] as const);
  const change: Record<string, () => Promise<unknown>> = {
    'the camera': () => page.evaluate(() => (window as unknown as Hooks).go({ ...(window as unknown as Hooks).SHOTS.find((s) => s.id === 'screen')! }, true)),
    'the room lights': () => page.evaluate(() => (window as unknown as Hooks).setRoom(false)),
    'the size': () => page.setViewportSize({ width: 900, height: 560 }),
    'the page is seen again': () => page.evaluate(() => document.dispatchEvent(new Event('visibilitychange'))),
    'a new screen': () => page.evaluate(() => (window as unknown as Hooks).newScreen()),
    'the head': () => hold('pos', [20, 10, 60]),
    'the lamp': () => hold('led', 0.3),
    'the light of the screen': () => hold('backlight', 0.4),
    'the servo': () => hold('servoDeg', 95),
    'the stick': () => hold('usbStick', true),
    'the power button': () => hold('powerButton', true),
    'the glow': () => hold('temp', { hotend: 420, bed: 24, chamber: 24, ambient: 24 }),
  };
  await stop(page);
  for (const [what, act] of Object.entries(change)) {
    const before = await page.evaluate(() => (window as unknown as Hooks).seen.drawn);
    await act();
    await expect.poll(() => page.evaluate(() => (window as unknown as Hooks).seen.drawn), { message: what }).toBeGreaterThan(before);
    await rests(page);
  }
  // On its way for some pictures, not for one. A door that jumps would take one.
  for (const [key, value] of [['doorClosed', false], ['lidClosed', false], ['filament', false]] as const) {
    const before = await page.evaluate(() => (window as unknown as Hooks).seen.drawn);
    await hold(key, value);
    await rests(page);
    expect(await page.evaluate(() => (window as unknown as Hooks).seen.drawn), key).toBeGreaterThan(before + 3);
  }
});

test('while something in the picture moves, every picture that is due is drawn', async ({ page }) => {
  await open(page);
  const every = async (what: string) => {
    const { due, drawn } = await count(page, 2500);
    expect(due, what).toBeGreaterThan(2);
    // One can be due when the count begins, and be drawn before it.
    expect(due - drawn, what).toBeLessThanOrEqual(1);
  };
  const angle = (part: string, axis: 'x' | 'z') => page.evaluate(([part, axis]) => (window as unknown as Hooks).stage.part(part).rotation[axis], [part, axis] as const);
  await every('print');
  await stop(page);
  // The noise of the thermal view.
  await page.evaluate(() => (window as unknown as Hooks).setThermal(true));
  await count(page, 1500);
  await every('thermal view');
  await page.evaluate(() => (window as unknown as Hooks).setThermal(false));
  await rests(page);
  // The rear panel is off: the fan of the supply, which turned all the time, is in the picture.
  const was = await angle('psu_rotor', 'z');
  await page.evaluate(() => { const w = window as unknown as Hooks; w.go(w.SHOTS.find((s) => (s as { bay?: boolean }).bay === true)!, true); });
  await count(page, 1500);
  await every('fan of the supply');
  expect(await angle('psu_rotor', 'z')).not.toBe(was);
  // The context is lost and comes back: the fan goes on, and the page still rests where it is hidden.
  await page.evaluate(async () => {
    const { stage } = window as unknown as Hooks;
    const context = stage.renderer.getContext().getExtension('WEBGL_lose_context')!;
    const back = new Promise((done) => stage.canvas.addEventListener('webglcontextrestored', done, { once: true }));
    context.loseContext();
    await new Promise((done) => setTimeout(done, 1000));
    context.restoreContext();
    await back;
  });
  // The page gives up waiting for the picture that was lost after 5 s, and rests for one more, see Pacer.
  await count(page, 8000);
  const lost = await angle('psu_rotor', 'z');
  await every('fan after a lost context');
  expect(await angle('psu_rotor', 'z')).not.toBe(lost);
  expect(await page.evaluate(() => (window as unknown as Hooks).seen.pixels.some((v, i) => i % 4 !== 3 && v > 40))).toBe(true);
  await page.evaluate(() => { const w = window as unknown as Hooks; w.go(w.SHOTS[0]!, true); });
  await rests(page);
});
