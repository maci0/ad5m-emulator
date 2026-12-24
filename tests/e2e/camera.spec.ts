// The view "Camera", which looks through the camera in the chamber, and the view
// "Print" once the head has left the part. The page is the one of choice.spec.ts:
// its scene can be reached from here.
// SPDX-License-Identifier: GPL-2.0-or-later

import { expect, type Page, test } from '@playwright/test';
import { MACHINE } from './run.ts';

// Software rendering keeps a CI runner busy for 10 to 20 s per load.
test.describe.configure({ timeout: 90_000 });

/**
 * Waits for what comes, up to the limit of the test. Drawn in software on a busy computer, one frame can take longer than
 * the 5 s of an expect, and nothing in the page answers meanwhile.
 */
const COMES = { timeout: 0 } as const;
test.use({ viewport: { width: 1366, height: 768 }, reducedMotion: 'reduce', serviceWorkers: 'block' });

/** What the page puts on `window` in this build. */
interface Hooks {
  chamberPicture(): Promise<Uint8Array<ArrayBuffer>>;
  stage: { camera: { matrixWorld: { elements: number[] }; projectionMatrix: { elements: number[] }; rotateY(angle: number): void; updateMatrixWorld(): void } };
  growth: { lies(): { x0: number; x1: number; y0: number; y1: number; top: number } | null };
  twin: { pause(): void; snapshot(): { vtimeNs: bigint } | null };
}

async function open(page: Page): Promise<void> {
  await page.goto(MACHINE.url);
  await expect(page.locator('body')).toHaveAttribute('data-ready', '1', { timeout: 60_000 });
  // The question goes, and the printer takes its room. It may open after the first pictures.
  const question = page.getByRole('region', { name: 'What this page shows' });
  await expect(question).toBeVisible({ timeout: 60_000 });
  await page.keyboard.press('Escape');
  await expect(question).toBeHidden();
  await standsStill(page);
}
/** Waits until the view has not moved for a second: a slow computer needs long to give the printer its room. */
async function standsStill(page: Page): Promise<void> {
  let last: string | null = null;
  await expect.poll(async () => {
    const before = last;
    last = await where(page);
    return last === before;
  }, { intervals: [1000], ...COMES }).toBe(true);
}
const press = (page: Page, name: string) => page.getByRole('button', { name, exact: true }).click();
const where = (page: Page) => page.locator('#view').getAttribute('data-camera');
/** Place, direction and lens of the page's camera. */
const lens = (page: Page) => page.evaluate(() => {
  const { camera } = (window as unknown as Hooks).stage;
  return [...camera.matrixWorld.elements, ...camera.projectionMatrix.elements];
});

/**
 * Mean difference of the view and the file for the printer, 0 to 255, in blocks
 * of 8 x 8 of its 640 x 480 px: the page smooths edges in another way or, drawn
 * by software, not at all, and JPEG changes single points.
 */
async function difference(page: Page): Promise<number> {
  const file = await page.evaluate(async () => [...(await (window as unknown as Hooks).chamberPicture())]);
  const png = (await page.locator('#stage').screenshot()).toString('base64');
  return page.evaluate(async ([jpeg, shot]) => {
    const blocks = async (blob: Blob) => {
      const context = new OffscreenCanvas(80, 60).getContext('2d')!;
      context.imageSmoothingQuality = 'high';
      context.drawImage(await createImageBitmap(blob), 0, 0, 80, 60);
      return context.getImageData(0, 0, 80, 60).data;
    };
    const [taken, seen] = [await blocks(new Blob([new Uint8Array(jpeg)])), await blocks(await (await fetch(`data:image/png;base64,${shot}`)).blob())];
    return taken.reduce((sum, v, i) => sum + (i % 4 === 3 ? 0 : Math.abs(v - seen[i]!)), 0) / (80 * 60 * 3);
  }, [file, png] as const);
}

test('the view "Camera" is the picture that the printer gets', async ({ page }) => {
  await open(page);
  await press(page, 'Camera');
  await expect.poll(() => where(page), COMES).toBe('chamber');
  // The part grows and the head moves between the two pictures.
  await page.evaluate(() => (window as unknown as Hooks).twin.pause());
  const differ = async () => {
    await page.waitForTimeout(600);
    // One that was begun before can still show the way to the view.
    await page.evaluate(() => new Promise<void>((done) => { requestAnimationFrame(() => requestAnimationFrame(() => done())); }));
    return difference(page);
  };
  // 3.2 when drawn by software. Another direction, by 2 degrees only, makes it three times as much.
  const same = await differ();
  expect(same).toBeLessThan(4.5);
  await page.getByRole('button', { name: 'Controls', exact: true }).click();
  await page.getByRole('button', { name: 'Room lights' }).click();
  await page.getByRole('button', { name: 'Door open' }).click();
  await page.getByRole('button', { name: 'Controls', exact: true }).click();
  const dark = await differ();
  expect(dark).toBeLessThan(4.5);
  await page.evaluate(() => {
    const { camera } = (window as unknown as Hooks).stage;
    camera.rotateY(Math.PI / 90);
    camera.updateMatrixWorld();
  });
  const turned = await differ();
  expect(turned).toBeGreaterThan(8);
});

test('nothing turns the view "Camera", and the other views are as before', async ({ page }) => {
  await open(page);
  const before = await where(page);
  await press(page, 'Camera');
  await expect.poll(() => where(page), COMES).toBe('chamber');
  const at = await lens(page);
  const box = (await page.locator('#stage').boundingBox())!;
  const middle = [box.x + box.width / 2, box.y + box.height / 2] as const;
  await page.mouse.move(...middle);
  await page.mouse.down();
  await page.mouse.move(middle[0] + 120, middle[1] + 40, { steps: 4 });
  await page.mouse.up();
  await page.mouse.wheel(0, 300);
  await page.locator('#stage').focus();
  for (const key of ['ArrowLeft', '+', 'Shift+ArrowUp']) await page.keyboard.press(key);
  await page.waitForTimeout(400);
  expect(await lens(page)).toEqual(at);
  await expect(page.getByRole('button', { name: 'Camera', exact: true })).toHaveAttribute('aria-pressed', 'true');
  // A click names a part, past the housing that the camera stands in, and the name stands at the part.
  await page.mouse.click(box.x + box.width * 0.4, box.y + box.height * 0.7);
  const name = page.locator('.part-note');
  await expect(name).toContainText('Bed heater');
  await expect.poll(async () => {
    const label = (await name.boundingBox())!;
    return label.x > box.x && label.x + label.width < box.x + box.width;
  }, COMES).toBe(true);
  await page.keyboard.press('Escape');
  await press(page, 'Printer');
  await expect.poll(() => where(page)).toBe(before);
  await expect(page.locator('#hint')).toBeHidden();
  await page.mouse.move(...middle);
  await page.mouse.wheel(0, 300);
  await expect.poll(() => where(page)).not.toBe(before);
});

test('the view "Camera" is whole, 4 to 3, with its line beside it on every screen', async ({ page }) => {
  await open(page);
  await press(page, 'Camera');
  await expect(page.locator('#hint')).toHaveText('Chamber camera, 640 × 480. This view does not turn.');
  for (const [width, height] of [[1920, 1080], [1366, 768], [1024, 600], [844, 390], [390, 844], [360, 640], [320, 568]] as const) {
    await page.setViewportSize({ width, height });
    const at = `${width}x${height}`;
    await expect.poll(async () => {
      const [view, box] = [(await page.locator('#view').boundingBox())!, (await page.locator('#stage').boundingBox())!];
      return Math.abs(box.width / box.height - 4 / 3) < 0.02 && box.x >= view.x && box.y >= view.y && box.x + box.width <= view.x + view.width && box.y + box.height <= view.y + view.height;
    }, { ...COMES, message: at }).toBe(true);
    const over = await page.evaluate(() => {
      const [stage, hint, ...rest] = ['#stage', '#hint', '#note', '#shots'].map((q) => document.querySelector(q)!.getBoundingClientRect()) as [DOMRect, DOMRect, DOMRect, DOMRect];
      const meet = (a: DOMRect, b: DOMRect) => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
      return { hint: [stage, ...rest].some((r) => meet(hint, r)), size: stage.width * stage.height / (innerWidth * innerHeight) };
    });
    expect(over.hint, `the line lies over something at ${at}`).toBe(false);
    expect(over.size, at).toBeGreaterThan(0.2);
    // Seven buttons in a row, none with cut text.
    expect(await page.locator('#shots button').evaluateAll((all) => all.filter((e) => e.scrollWidth > e.clientWidth + 1).map((e) => e.textContent)), at).toEqual([]);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), at).toBe(true);
  }
});

test('the view "Print" shows the part when the bed has gone down with it, but not to someone who turned it', async ({ page }) => {
  await open(page);
  await press(page, 'Print');
  // The simulated run has no end: hold it, lower the bed to 100 mm and let the time go on.
  const end = () => page.evaluate(() => {
    const { twin, growth } = window as unknown as Hooks;
    twin.pause();
    const [now, t0] = [twin.snapshot()!, performance.now()];
    twin.snapshot = () => ({ ...now, pos: [50, 50, 100], vtimeNs: now.vtimeNs + BigInt(Math.round((performance.now() - t0) * 1e6)) });
    return growth.lies();
  });
  const target = async () => (await where(page))!.split(',').slice(3).map(Number) as [number, number, number];
  // The tip of the nozzle is 300 mm above the table.
  await expect.poll(async () => (await target())[1], COMES).toBeGreaterThan(250);
  const part = (await end())!;
  await expect.poll(async () => Math.abs((await target())[1] - (300 - 100 + part.top / 2)), COMES).toBeLessThan(1.5);
  expect(Math.abs((await target())[0] - (part.x0 + part.x1) / 2)).toBeLessThan(1.5);

  // The own turn stays when the head comes back over the part.
  const shown = await where(page);
  await page.locator('#stage').focus();
  await page.keyboard.press('ArrowLeft');
  await expect(page.getByRole('button', { name: 'Print', exact: true })).toHaveAttribute('aria-pressed', 'false');
  await expect.poll(() => where(page)).not.toBe(shown);
  const own = await where(page);
  await page.evaluate((top) => {
    const { twin } = window as unknown as Hooks;
    const s = twin.snapshot;
    twin.snapshot = () => ({ ...s()!, pos: [0, 0, top] });
  }, part.top);
  // Several of the page's updates, one every 250 ms.
  await page.waitForTimeout(1500);
  expect(await where(page)).toBe(own);
});

test('in the room the free camera stays over the table, and the plain background is a choice', async ({ page }) => {
  await open(page);
  // Turn, height, distance; target x, y, z.
  const at = async () => (await where(page))!.split(',').map(Number) as [number, number, number, number, number, number];
  const height = async () => {
    const [, el, far, , y] = await at();
    return y + far * Math.sin((el * Math.PI) / 180);
  };
  await page.locator('#stage').focus();
  for (let i = 0; i < 12; i++) await page.keyboard.press('ArrowDown');
  await standsStill(page);
  expect(await height()).toBeGreaterThan(39);
  for (let i = 0; i < 20; i++) await page.keyboard.press('-');
  await standsStill(page);
  const [az, el, far, x, , z] = await at();
  const flat = far * Math.cos((el * Math.PI) / 180);
  const out = Math.hypot(x + flat * Math.sin((az * Math.PI) / 180), z + flat * Math.cos((az * Math.PI) / 180));
  expect(out).toBeGreaterThan(2000);
  expect(out).toBeLessThan(2710);
  await page.getByRole('button', { name: 'Controls' }).click();
  const room = page.getByRole('button', { name: 'Room', exact: true });
  await expect(room).toHaveAttribute('aria-pressed', 'true');
  const place = () => page.evaluate(() => (window as unknown as { stage: { surroundings: string } }).stage.surroundings);
  expect(await place()).toBe('room');
  await room.click();
  await expect(room).toHaveAttribute('aria-pressed', 'false');
  expect(await place()).toBe('paper');
  await room.click();
  expect(await place()).toBe('room');
});
