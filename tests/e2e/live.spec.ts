// The page on a machine that runs on this computer: fake-twin.c behind the
// real bridge.
// SPDX-License-Identifier: GPL-2.0-or-later

import { type ChildProcess, execFileSync, spawn } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync, rmSync, statfsSync, statSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test as base, type Page } from '@playwright/test';
import { buildUsbStick, STICK_BYTES } from '../../web/src/disk/usb-stick.ts';
import { SITE } from './run.ts';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const TOKEN = '0'.repeat(32);

/** Waits for a line of a child process, 15 s at most. */
function line(proc: ChildProcess, pattern: RegExp): Promise<RegExpExecArray> {
  return new Promise((done, fail) => {
    let text = '';
    const timer = setTimeout(() => fail(new Error(`no ${pattern} in: ${text}`)), 15_000);
    proc.stdout!.on('data', (d: Buffer) => {
      text += d.toString();
      const m = pattern.exec(text);
      if (!m) return;
      clearTimeout(timer);
      done(m);
    });
  });
}

const ended = (proc: ChildProcess) => (proc.exitCode !== null || proc.signalCode !== null ? Promise.resolve() : new Promise<void>((done) => proc.once('exit', () => done())));

interface Machine {
  /** For the fragment of the page's address. */
  address: string;
  bridge: ChildProcess;
  /** Touches the machine has taken from the command ring. */
  commands(): number;
  /** Ad5mCmdOp of the newest command. */
  lastCommand(): number;
  /** Set an input of the machine by its number in Ad5mInput. 8, on: a stick goes into the port as with `live.ts --usb`. */
  input(bit: number, on: boolean): void;
  /** The image that the bridge writes. */
  stick: string;
  stickIn(): boolean;
  /** What live.ts tells the bridge: why the machine stands still, or '' when it goes on. */
  waits(why: string): void;
  /** End the bridge and start it again at the same address. */
  again(): Promise<void>;
}

/** `length` bytes of the twin file, which has 8 MB: a busy host is slow to read them all. */
function bytes(twin: string, at: number, length: number): Buffer {
  const b = Buffer.alloc(length);
  const fd = openSync(twin, 'r');
  try {
    readSync(fd, b, 0, length, at);
  } finally {
    closeSync(fd);
  }
  return b;
}

const u32 = (twin: string, at: number) => bytes(twin, at, 4).readUInt32LE(0);

const scratch = () => {
  mkdirSync(join(ROOT, '.scratch'), { recursive: true });
  return mkdtempSync(join(ROOT, '.scratch/e2e-live-'));
};

const test = base.extend<{ features: number; machine: Machine }, { fake: string }>({
  /** The program of fake-twin.c, compiled once per worker. */
  fake: [async ({}, use) => {
    const dir = scratch();
    try {
      const fake = join(dir, 'fake-twin');
      execFileSync('cc', ['-O1', `-I${ROOT}/qemu/overlay/include/hw/ad5m`, '-o', fake, join(ROOT, 'tools/bridge/fake-twin.c'), '-lm'], { timeout: 60_000 });
      await use(fake);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, { scope: 'worker' }],
  /** Ad5mTwinState.features. */
  features: [1, { option: true }],
  machine: async ({ fake, features }, use) => {
    // A disk that is busy can hold up a write to a mapped page for seconds, and
    // the stand-in with it. A stick of 17 MB has taken 10 s and more. In a
    // container the place can be too small for the space that the bridge wants.
    const shm = existsSync('/dev/shm') ? statfsSync('/dev/shm') : null;
    const dir = shm && shm.bavail * shm.bsize > 1e9 ? mkdtempSync('/dev/shm/ad5m-e2e-') : scratch();
    const twin = join(dir, 'twin.bin');
    const writer = spawn(fake, ['--twin', twin, '--features', String(features)], { stdio: 'ignore' });
    const procs = [writer];
    try {
      // Ad5mTwinHeader.magic is written last.
      await expect.poll(() => writer.exitCode !== null ? 'ended' : existsSync(twin) && u32(twin, 0) !== 0, { timeout: 20_000 }).toBe(true);
      const serve = async (...more: string[]) => {
        const bridge = spawn('bun', [join(ROOT, 'tools/bridge/bridge.ts'), '--twin', twin, '--stick', join(dir, 'stick.img'), '--origin', new URL(SITE.url).origin, '--waits', ...more], { stdio: ['pipe', 'pipe', 'inherit'] });
        procs.push(bridge);
        return { bridge, m: await line(bridge, /ws:\/\/127\.0\.0\.1:(\d+)\/\?token=([0-9a-f]{32})\n/) };
      };
      const { bridge, m } = await serve('--port', '0');
      await use({
        address: `${m[1]}:${m[2]}`,
        bridge,
        // Ad5mTwinHeader.off_state, Ad5mTwinState.cmd_tail
        commands: () => u32(twin, u32(twin, 12) + 248),
        // off_cmd_ring; 256 records of 32 bytes
        lastCommand: () => u32(twin, u32(twin, 40) + ((u32(twin, u32(twin, 12) + 248) - 1) & 255) * 32),
        stick: join(dir, 'stick.img'),
        // Ad5mTwinState.inputs, AD5M_IN_USB_STICK
        stickIn: () => (u32(twin, u32(twin, 12) + 216) & (1 << 8)) !== 0,
        input: (bit, on) => {
          // As the command ring takes it: the one writer of `inputs` is the machine.
          const at = u32(twin, 12) + 244;
          const head = u32(twin, at);
          const record = Buffer.alloc(32);
          for (const [i, v] of [3, 1 << bit, Number(on)].entries()) record.writeUInt32LE(v, i * 4);
          const next = Buffer.alloc(4);
          next.writeUInt32LE(head + 1);
          const fd = openSync(twin, 'r+');
          writeSync(fd, record, 0, 32, u32(twin, 40) + (head & 255) * 32);
          writeSync(fd, next, 0, 4, at);
          closeSync(fd);
        },
        waits: (why) => void bridge.stdin!.write(`${why}\n`),
        again: async () => {
          bridge.kill('SIGKILL');
          await ended(bridge);
          await serve('--port', m[1]!, '--token', m[2]!);
        },
      });
    } finally {
      for (const p of procs) p.kill('SIGKILL');
      await Promise.all(procs.map(ended));
      rmSync(dir, { recursive: true, force: true });
    }
  },
});

// Software rendering keeps a CI runner busy for 10 to 20 s per load.
test.describe.configure({ timeout: 90_000 });
test.use({ viewport: { width: 480, height: 640 }, reducedMotion: 'reduce' });

/** The page leaves a stick out for a second of the printer's clock, and waits up to 10 s for that. */
const PORT = { timeout: 15_000 };

/** Opens the page on `machine` and waits until it shows it. */
async function openLive(page: Page, machine: Machine): Promise<void> {
  await page.goto(`./#native=${machine.address}`);
  await expect(page.locator('#source')).toContainText('Real firmware, native', { timeout: 60_000 });
}

test('connects, hides the token, shows the speed and touches the machine', async ({ page, machine }) => {
  await openLive(page, machine);
  expect(page.url()).toBe(SITE.url);
  await expect(page.locator('#source')).toContainText(/at \d+\.\d\d times the real speed\. Its clock: \d+:\d\d/, { timeout: 20_000 });
  await expect(page.getByRole('button', { name: 'Real firmware', exact: true })).toBeHidden();
  // Nor a choice: what the visitor asked for runs.
  await expect(page.locator('.choice')).toBeHidden();
  await expect(page.locator('.tag:visible')).toHaveCount(1);
  await expect(page.locator('.ended')).toBeHidden();
  await expect(page.locator('.tag[data-live]:visible')).toBeVisible();
  // It is local already.
  await expect(page.locator('#locally')).toHaveAttribute('hidden');

  const controls = page.getByRole('button', { name: 'Controls', exact: true });
  await controls.click();
  await expect(page.getByRole('button', { name: 'Door open' })).toHaveAttribute('aria-disabled', 'false');
  await expect(page.getByRole('combobox', { name: 'Speed' })).toBeHidden();
  // On a narrow page the open controls take the place of the views.
  await controls.click();

  await page.getByRole('button', { name: 'Display', exact: true }).click();
  const pad = page.locator('.touchpad');
  await expect(pad).toBeVisible();
  const before = machine.commands();
  await pad.focus();
  await page.keyboard.press('Enter');
  await expect.poll(() => machine.commands()).toBe(before + 2);

  await page.getByRole('button', { name: 'Instruments', exact: true }).click();
  await expect(page.locator('.inst-tag[data-live]')).toHaveText('Real firmware');
});

test('says why the machine waits, in place of its speed, until it goes on', async ({ page, machine }) => {
  const why = 'The printer waits: less than 300 MB are free on the disk of this computer; make space, and it goes on by itself.';
  await openLive(page, machine);
  const [note, source] = [page.locator('.alerts li', { hasText: why }), page.locator('#source .tag:visible')];
  await expect(source).toContainText('speed', { timeout: 20_000 });
  await expect(note).toHaveCount(0);
  machine.waits(why);
  for (const width of [480, 320]) {
    await page.setViewportSize({ width, height: 640 });
    await expect(note).toBeVisible();
    await expect(note).toBeInViewport({ ratio: 1 });
    await expect(source).toHaveText('Real firmware, native waits');
  }
  // A page that comes later is told too.
  await openLive(page, machine);
  await expect(note).toBeVisible();
  machine.waits('');
  await expect(note).toHaveCount(0);
  await expect(source).toContainText('speed', { timeout: 20_000 });
  // Nor does it stay when the bridge ends in the middle.
  machine.waits(why);
  await expect(note).toBeVisible();
  machine.bridge.kill();
  await expect(page.locator('.ended')).toBeVisible();
  await expect(note).toHaveCount(0);
});

const RESTART = { name: 'Restart the printer', includeHidden: true } as const;

test('the keyboard gets into the console and out of it', async ({ page, machine }) => {
  await openLive(page, machine);
  await page.getByRole('button', { name: 'Instruments', exact: true }).click();
  await page.getByRole('tab', { name: 'Console' }).click();
  const terminal = page.getByRole('textbox', { name: 'Terminal input' });
  await terminal.focus();
  for (const key of ['Tab', 'Escape']) {
    await page.keyboard.press(key);
    await expect(terminal).toBeFocused();
  }
  await page.keyboard.press('Shift+Tab');
  await expect(terminal).not.toBeFocused();
  await expect(page.locator('#dock')).toBeVisible();
});

test('the console is the same terminal after a look at another tab', async ({ page, machine }) => {
  await openLive(page, machine);
  await page.getByRole('button', { name: 'Instruments', exact: true }).click();
  await page.getByRole('tab', { name: 'Console' }).click();
  const terminal = page.locator('.inst-term .xterm');
  await expect(terminal).toBeVisible();
  await terminal.evaluate((e) => { e.dataset['seen'] = 'yes'; });
  await page.getByRole('tab', { name: 'Printer' }).click();
  await expect(terminal).toHaveCount(0);
  await page.getByRole('tab', { name: 'Console' }).click();
  await expect(terminal).toHaveAttribute('data-seen', 'yes');
  // It takes keys as before.
  await page.getByRole('textbox', { name: 'Terminal input' }).focus();
  await page.keyboard.press('Shift+Tab');
  await expect(page.getByRole('textbox', { name: 'Terminal input' })).not.toBeFocused();
});

test('the display in the instruments takes touches while the view is elsewhere', async ({ page, machine }) => {
  await openLive(page, machine);
  await page.getByRole('button', { name: 'Exploded', exact: true }).click();
  await page.getByRole('button', { name: 'Instruments', exact: true }).click();
  await page.getByRole('tab', { name: 'Display' }).click();
  const pad = page.locator('.panel-screen');
  // The picture of the stand-in is not black.
  await expect.poll(() => pad.locator('canvas').evaluate((c) => (c as HTMLCanvasElement).getContext('2d')!.getImageData(0, 0, 800, 480).data.some((v, i) => i % 4 !== 3 && v > 0))).toBe(true);
  const box = (await pad.boundingBox())!;
  let sent = machine.commands();
  await page.mouse.move(box.x + box.width / 4, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await expect(page.locator('#view')).toHaveAttribute('data-touch', /^(399|400|401),(239|240|241),down$/);
  await page.mouse.up();
  await expect.poll(() => machine.commands()).toBe(sent += 3);
  expect(machine.lastCommand()).toBe(1); // AD5M_CMD_TOUCH
  await pad.focus();
  await page.keyboard.press('Enter');
  await expect.poll(() => machine.commands()).toBe(sent + 2);
  await page.keyboard.press('Escape');
  await expect(page.getByRole('tab', { name: 'Display' })).toBeFocused();
});

test('the power button is down for as long as it is held: on the printer, in the bar and with a key', async ({ page, machine }) => {
  // The view of the display leaves the button out of a narrow picture.
  await page.setViewportSize({ width: 1280, height: 720 });
  await openLive(page, machine);
  let sent = machine.commands();
  const step = async () => {
    await expect.poll(() => machine.commands()).toBe(++sent);
    expect(machine.lastCommand()).toBe(3); // AD5M_CMD_INPUT
  };
  const held = async (down: () => Promise<void>, up: () => Promise<void>) => {
    await down();
    await step();
    await page.waitForTimeout(400);
    expect(machine.commands()).toBe(sent);
    await up();
    await step();
  };
  await page.getByRole('button', { name: 'Display', exact: true }).click();
  const canvas = page.locator('#stage');
  const box = (await canvas.boundingBox())!;
  const find = async () => {
    for (let y = 0.1; y < 0.5; y += 0.05) {
      for (let x = 0.7; x < 1; x += 0.02) {
        await page.mouse.move(box.x + x * box.width, box.y + y * box.height);
        if (await canvas.getAttribute('title') === 'Power button') return true;
      }
    }
    return false;
  };
  await expect.poll(find, { timeout: 60_000 }).toBe(true);
  await held(() => page.mouse.down(), () => page.mouse.up());
  const power = page.locator('#tools').getByRole('button', { name: 'Power', exact: true });
  await power.hover();
  await held(() => page.mouse.down(), () => page.mouse.up());
  await power.focus();
  await held(() => page.keyboard.down('Space'), () => page.keyboard.up('Space'));
});

test('the page follows a printer that switches itself off and is started again', async ({ page, machine }) => {
  await openLive(page, machine);
  await page.getByRole('button', { name: 'Display', exact: true }).click();
  const hint = page.locator('#hint');
  await expect(hint).toHaveText(/^Click the display/);
  machine.input(9, true); // AD5M_IN_SWITCHED_OFF
  await expect(page.locator('.alerts')).toContainText('The printer has switched itself off. Its power button starts it again.', { timeout: 20_000 });
  // Said once in the picture.
  await expect(hint).toBeHidden();
  await expect(page.locator('#source')).toContainText('switched off');
  await expect(page.locator('#source')).not.toContainText('runs');
  machine.input(9, false);
  await expect(hint).toHaveText(/^Click the display/, { timeout: 20_000 });
  await expect(hint).toBeVisible();
  await expect(page.locator('.alerts')).not.toContainText('switched');
  await expect(page.locator('#source')).toContainText(/times the real speed/, { timeout: 20_000 });
});

for (const [says, features, clock, emmc] of [
  // The stand-in goes to and fro between two settings. 5 has AD5M_FEATURE_HARDWARE.
  ['shows the clocks that the machine reports', 5, /^(1008|1392) MHz$/, /^(25 MHz, high speed|100 MHz, HS200)$/],
  ['calls the clocks of an earlier emulator not known', 1, /^not known$/, /^not known$/],
] as const) {
  test.describe(() => {
    test.use({ features });
    test(says, async ({ page, machine }) => {
      await openLive(page, machine);
      await page.getByRole('button', { name: 'Instruments', exact: true }).click();
      const vitals = page.getByRole('region', { name: 'Emulator vitals and boot timeline' });
      const value = (name: string) => vitals.locator('dl > div').filter({ has: page.getByText(name, { exact: true }) }).locator('dd');
      await expect(value('Processor clock')).toHaveText(clock);
      await expect(value('Processor temperature')).toHaveText(features === 5 ? /^\d\d\.\d °C$/ : clock);
      await expect(value('eMMC')).toHaveText(emmc);
      expect(await vitals.evaluate((e) => [...e.querySelectorAll('dd')].filter((d) => d.scrollWidth > d.clientWidth).length)).toBe(0);
      await page.getByRole('tab', { name: 'Memory map' }).click();
      await expect(page.locator('.mm-emmc')).toContainText(features === 5 ? /Bus: (25|100) MHz, / : 'Bus: not known.');
    });
  });
}

test('single accesses are listed where they are asked for, and no longer than that', async ({ page, machine }) => {
  await openLive(page, machine);
  await page.getByRole('button', { name: 'Instruments', exact: true }).click();
  let sent = machine.commands();
  /** One more command, for the trace. */
  const traced = async () => {
    await expect.poll(() => machine.commands()).toBe(++sent);
    expect(machine.lastCommand()).toBe(6); // AD5M_CMD_MMIO_TRACE
  };
  for (const tab of ['Traffic', 'Memory map']) {
    await page.getByRole('tab', { name: tab }).click();
    await page.getByRole('checkbox', { name: /^Follow single accesses/ }).check();
    await traced();
    if (tab === 'Traffic') await expect(page.getByRole('log', { name: /^Register accesses/ }).locator('[data-write]').first()).toBeVisible();
    await page.getByRole('tab', { name: 'Printer' }).click();
    await traced();
  }
});

test('restarts the printer', async ({ page, machine }) => {
  await openLive(page, machine);
  const before = machine.commands();
  await page.locator('button.more').click();
  await page.getByRole('button', RESTART).click();
  // The printer of this test prints.
  await expect(page.getByText('The printer is printing. A restart ends it.')).toBeVisible();
  expect(machine.commands()).toBe(before);
  await page.getByRole('button', { name: 'Restart it', exact: true }).click();
  await expect.poll(() => machine.commands()).toBe(before + 1);
  // AD5M_CMD_RESET
  expect(machine.lastCommand()).toBe(7);
});

test('the button for a G-code file stands once, in a bar that keeps its rows', async ({ page, machine }) => {
  await openLive(page, machine);
  const print = page.getByRole('button', { name: 'Print a G-code file', exact: true });
  await page.locator('button.more').click();
  await expect(print).toHaveCount(1);
  await page.locator('button.more').click();
  await expect(page.locator('#tools').getByRole('button', { name: 'Print a G-code file', exact: true })).toBeVisible();
  await expect(page.locator('#shots button')).toHaveCount(7);
  for (const [width, height, rows] of [[1366, 768, 1], [1024, 700, 1], [900, 640, 1], [768, 1024, 1], [620, 700, 1], [844, 390, 1], [390, 844, 2], [360, 740, 2]] as const) {
    await page.setViewportSize({ width, height });
    const at = `${width}x${height}`;
    const bar = await page.locator('.foot').evaluate((foot) => {
      const boxes = (query: string) => [...foot.querySelectorAll(query)].map((e) => e.getBoundingClientRect());
      // A phone held sideways has the views beside the printer.
      const inBar = boxes('.row button').filter((b) => b.width > 0 && b.y >= foot.getBoundingClientRect().y);
      return {
        rows: new Set(inBar.map((b) => Math.round(b.y + b.height / 2))).size,
        left: Math.min(...inBar.map((b) => b.left)), right: Math.max(...inBar.map((b) => b.right)),
      };
    });
    expect.soft(bar.rows, at).toBe(rows);
    expect.soft(bar.left, at).toBeGreaterThanOrEqual(0);
    expect.soft(bar.right, at).toBeLessThanOrEqual(width);
    const [chooser] = await Promise.all([page.waitForEvent('filechooser'), print.click()]);
    expect(chooser.isMultiple()).toBe(true);
  }
});

test('shows and takes out a stick that the page did not put in', async ({ page, machine }) => {
  machine.input(8, true);
  await openLive(page, machine);
  const [stick, text] = [page.locator('.usb button[aria-pressed]'), page.locator('.usb .why')];
  await page.locator('button.more').click();
  await expect(stick).toHaveText('USB stick in');
  await expect(stick).toHaveAttribute('aria-pressed', 'true');
  await expect(text).toContainText('from --usb, or from another page');
  await stick.click();
  await expect(stick).toHaveAttribute('aria-pressed', 'false');
  await expect(text).toHaveText('The stick is empty.');
  expect(machine.lastCommand()).toBe(3);

  // Put in by another page while this one is open.
  machine.input(8, true);
  await expect(stick).toHaveAttribute('aria-pressed', 'true');
  await expect(text).toContainText('from another page or the instruments');

  // The connection is lost and back; the address is kept over a reload.
  await machine.again();
  await expect(page.locator('.ended')).toBeVisible();
  await page.reload();
  await expect(page.locator('#source')).toContainText('Real firmware, native', { timeout: 60_000 });
  await expect(stick).toHaveAttribute('aria-pressed', 'true');
});

test('knows its stick after a reload and takes over what the printer has written', async ({ page, machine }) => {
  await openLive(page, machine);
  const tab = page.getByRole('region', { name: 'USB stick' });
  const plugged = tab.getByRole('button', { name: 'Plugged in' });
  const rows = tab.locator('tbody tr');
  const open = async () => {
    await page.getByRole('button', { name: 'Instruments', exact: true }).click();
    await page.getByRole('tab', { name: 'USB stick' }).click();
  };
  await open();
  const [chooser] = await Promise.all([page.waitForEvent('filechooser'), tab.getByRole('button', { name: 'Add files' }).click()]);
  await chooser.setFiles({ name: 'part.gcode', mimeType: 'text/plain', buffer: Buffer.from('G28') });
  await expect(rows).toHaveCount(1);
  await plugged.click();
  await expect.poll(() => machine.stickIn(), PORT).toBe(true);

  await page.reload();
  await expect(page.locator('#source')).toContainText('Real firmware, native', { timeout: 60_000 });
  await open();
  await expect(plugged).toHaveAttribute('aria-pressed', 'true');
  await expect(tab).toContainText('What the printer writes to it shows here once it is out.');
  await expect(tab).not.toContainText('was there before the page opened');

  const { blob } = buildUsbStick([{ name: 'print.log', data: new Blob(['by the printer']) }], new Date(), { bytes: STICK_BYTES });
  const fd = openSync(machine.stick, 'r+');
  writeSync(fd, new Uint8Array(await blob.arrayBuffer()), 0, blob.size, 0);
  closeSync(fd);
  await plugged.click();
  await expect(rows).toHaveText([/print\.log/]);
  await expect(tab).toContainText('The printer wrote print.log. The printer deleted part.gcode.');
  expect(machine.stickIn()).toBe(false);
  await tab.getByRole('checkbox', { name: 'Choose print.log' }).check();
  const [log] = await Promise.all([page.waitForEvent('download'), tab.getByRole('button', { name: 'Download' }).click()]);
  expect(readFileSync(await log.path(), 'utf8')).toBe('by the printer');
});

test('keeps a stick with files that goes in and out', async ({ page, machine }) => {
  await openLive(page, machine);
  await page.getByRole('button', { name: 'Instruments', exact: true }).click();
  await page.getByRole('tab', { name: 'USB stick' }).click();
  const tab = page.getByRole('region', { name: 'USB stick' });
  const plugged = tab.getByRole('button', { name: 'Plugged in' });
  const rows = tab.locator('tbody tr');
  const add = async (...files: { name: string; text: string }[]) => {
    const [chooser] = await Promise.all([page.waitForEvent('filechooser'), tab.getByRole('button', { name: 'Add files' }).click()]);
    await chooser.setFiles(files.map((f) => ({ name: f.name, mimeType: 'text/plain', buffer: Buffer.from(f.text) })));
  };

  // The stand-in prints all the time, and its firmware is not known.
  await page.addLocatorHandler(tab.getByRole('button', { name: 'Take it out' }), (b) => b.click());

  // A name is text, whatever it looks like.
  await add({ name: 'part.gcode', text: 'G28 first' }, { name: '&amp;.gx', text: 'x' }, { name: '<b>bold<b>.gx', text: 'x' });
  await expect(rows).toHaveCount(3);
  await expect(rows.locator('b, img')).toHaveCount(0);
  await expect(plugged).toHaveAttribute('aria-pressed', 'false');
  await plugged.click();
  await expect.poll(() => machine.commands(), PORT).toBeGreaterThan(0);
  await expect(plugged).toHaveAttribute('aria-pressed', 'true');
  await expect.poll(() => machine.stickIn(), PORT).toBe(true);
  expect(statSync(machine.stick).size).toBe(8_004_304_896);
  const start = () => { const fd = openSync(machine.stick, 'r'); const b = Buffer.alloc(24 << 20); readSync(fd, b, 0, b.length, 0); closeSync(fd); return b.toString('latin1'); };
  expect(start()).toContain('G28 first');

  // A change while it is in: out, changed, in again.
  await tab.getByRole('button', { name: 'New folder' }).click();
  await page.keyboard.type('prints');
  await page.keyboard.press('Enter');
  await expect(rows).toHaveCount(4, PORT);
  await tab.getByRole('checkbox', { name: 'Choose part.gcode' }).check();
  await tab.getByRole('button', { name: 'Rename' }).click();
  await page.keyboard.type('better');
  await page.keyboard.press('Enter');
  await expect(rows.filter({ hasText: 'better.gcode' })).toHaveCount(1, PORT);
  await expect.poll(() => machine.stickIn() && start().includes('BETTER'), PORT).toBe(true);
  await tab.getByRole('checkbox', { name: 'Choose better.gcode' }).check();
  const [file] = await Promise.all([page.waitForEvent('download'), tab.getByRole('button', { name: 'Download' }).click()]);
  expect(file.suggestedFilename()).toBe('better.gcode');
  expect(readFileSync(await file.path(), 'utf8')).toBe('G28 first');

  // Into the folder by a drop.
  await tab.getByRole('button', { name: 'Open the folder prints' }).click();
  await expect(tab).toContainText('The folder is empty.');
  const list = await page.evaluateHandle(() => {
    const d = new DataTransfer();
    d.items.add(new File(['dropped'], 'in.gx'));
    return d;
  });
  await tab.dispatchEvent('drop', { dataTransfer: list });
  await expect(rows).toHaveText(/in\.gx/, PORT);
  await expect.poll(() => machine.stickIn() && start().includes('dropped'), PORT).toBe(true);

  // Out, and all is there on the next visit.
  await plugged.click();
  await expect.poll(() => machine.stickIn(), PORT).toBe(false);
  await page.reload();
  await expect(page.locator('#source')).toContainText('Real firmware, native', { timeout: 60_000 });
  await page.getByRole('button', { name: 'Instruments', exact: true }).click();
  await page.getByRole('tab', { name: 'USB stick' }).click();
  await expect(rows).toHaveCount(4);
  await expect(plugged).toHaveAttribute('aria-pressed', 'false');

  await tab.getByRole('checkbox', { name: 'Choose better.gcode' }).check();
  await tab.getByRole('button', { name: 'Delete', exact: true }).click();
  await tab.getByRole('button', { name: 'Keep' }).click();
  await expect(rows).toHaveCount(4);
  await tab.getByRole('button', { name: 'Empty the stick' }).click();
  await tab.getByRole('button', { name: 'Delete everything' }).click();
  await expect(tab).toContainText('The stick is empty.');
  await expect(tab.getByRole('button', { name: 'Empty the stick' })).toBeDisabled();
});

test.describe('an emulator of the first release', () => {
  test.use({ features: 0 });

  test('has no button for a restart', async ({ page, machine }) => {
    await openLive(page, machine);
    await page.locator('button.more').click();
    await expect(page.getByRole('button', { name: 'USB stick in' }).first()).toBeVisible();
    await expect(page.getByRole('button', RESTART)).toBeHidden();
  });
});

test('a view does not open the door or lid of the machine', async ({ page, machine }) => {
  await openLive(page, machine);
  // The stand-in starts with both open.
  const controls = page.getByRole('button', { name: 'Controls', exact: true });
  await controls.click();
  for (const name of ['Door open', 'Lid open']) {
    await page.getByRole('button', { name }).click();
    await expect(page.getByRole('button', { name })).toHaveAttribute('aria-pressed', 'false');
  }
  await controls.click();
  const before = machine.commands();
  for (const view of ['Print', 'Gantry', 'Printer']) {
    await page.getByRole('button', { name: view, exact: true }).click();
    await page.waitForTimeout(300);
  }
  expect(machine.commands()).toBe(before);
});

for (const [name, signal, text] of [
  ['the end of the machine', 'SIGTERM', 'The printer has stopped.'],
  ['a lost connection', 'SIGKILL', 'The connection was lost.'],
] as const) {
  test(`${name} is shown over the last picture`, async ({ page, machine }) => {
    await openLive(page, machine);
    machine.bridge.kill(signal);
    await expect(page.locator('.ended')).toContainText(text);
    await expect(page.locator('#source')).toContainText('Printer stopped');
    await expect(page.locator('.tag:not([data-live]):visible')).toBeVisible();
    await page.getByRole('button', { name: 'Display', exact: true }).click();
    await expect(page.locator('#hint')).toHaveText('The printer has stopped. It does not react to touch.');
    await expect(page.getByRole('button', { name: 'Door open', includeHidden: true })).toHaveAttribute('aria-disabled', 'true');
    const pad = page.locator('.touchpad');
    await expect(pad).toBeVisible();
    await pad.focus();
    await page.keyboard.press('Enter');
    await page.waitForTimeout(300);
    expect(await page.locator('#view').getAttribute('data-touch')).toBeNull();
    await page.getByRole('button', { name: 'Instruments', exact: true }).click();
    await expect(page.locator('.inst-tag:not([data-live])')).toHaveText('Printer stopped');
  });
}

test('a machine that is not there is reported, and the page still works', async ({ page }) => {
  await page.goto(`./#native=1:${TOKEN}`);
  await expect(page.locator('#source')).toContainText('Real firmware: ', { timeout: 60_000 });
  await expect(page.locator('#source')).toContainText('Simulated run');
});

test('a page from another address does not connect', async ({ page, machine }) => {
  const sockets: string[] = [];
  page.on('websocket', (ws) => sockets.push(ws.url()));
  await page.route('http://twin.example/**', async (route) => {
    const res = await route.fetch({ url: route.request().url().replace('http://twin.example/', SITE.url) });
    await route.fulfill({ response: res });
  });
  await page.goto(`http://twin.example/#native=${machine.address}`);
  await expect(page.locator('#source')).toContainText('does not connect to a printer on this computer', { timeout: 60_000 });
  await expect(page.locator('#source')).toContainText('Simulated run');
  expect(page.url()).toBe('http://twin.example/');
  expect(sockets).toEqual([]);
});
