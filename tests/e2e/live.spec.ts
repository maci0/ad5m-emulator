// The page on a machine that runs on this computer: fake-twin.c behind the
// real bridge.
// SPDX-License-Identifier: GPL-2.0-or-later

import { type ChildProcess, execFileSync, spawn } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test as base, type Page } from '@playwright/test';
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
  /** Put a stick into the port as `live.ts --usb` does. */
  plug(): void;
  /** End the bridge and start it again at the same address. */
  again(): Promise<void>;
}

const test = base.extend<{ features: number; machine: Machine }>({
  /** Ad5mTwinState.features. */
  features: [1, { option: true }],
  machine: async ({ features }, use) => {
    mkdirSync(join(ROOT, '.scratch'), { recursive: true });
    const dir = mkdtempSync(join(ROOT, '.scratch/e2e-live-'));
    const [fake, twin] = [join(dir, 'fake-twin'), join(dir, 'twin.bin')];
    execFileSync('cc', ['-O1', `-I${ROOT}/qemu/overlay/include/hw/ad5m`, '-o', fake, join(ROOT, 'tools/bridge/fake-twin.c'), '-lm'], { timeout: 20_000 });
    const writer = spawn(fake, ['--twin', twin, '--features', String(features)], { stdio: 'ignore' });
    const procs = [writer];
    try {
      await expect.poll(() => existsSync(twin) && readFileSync(twin).readUInt32LE(0) !== 0).toBe(true);
      const serve = async (...more: string[]) => {
        const bridge = spawn('bun', [join(ROOT, 'tools/bridge/bridge.ts'), '--twin', twin, '--stick', join(dir, 'stick.img'), '--origin', new URL(SITE.url).origin, ...more], { stdio: ['ignore', 'pipe', 'inherit'] });
        procs.push(bridge);
        return { bridge, m: await line(bridge, /ws:\/\/127\.0\.0\.1:(\d+)\/\?token=([0-9a-f]{32})\n/) };
      };
      const { bridge, m } = await serve('--port', '0');
      await use({
        address: `${m[1]}:${m[2]}`,
        bridge,
        commands: () => {
          const b = readFileSync(twin);
          // Ad5mTwinHeader.off_state, Ad5mTwinState.cmd_tail
          return b.readUInt32LE(b.readUInt32LE(12) + 248);
        },
        lastCommand: () => {
          const b = readFileSync(twin);
          // off_cmd_ring; 256 records of 32 bytes
          return b.readUInt32LE(b.readUInt32LE(40) + ((b.readUInt32LE(b.readUInt32LE(12) + 248) - 1) & 255) * 32);
        },
        plug: () => {
          // As the command ring takes it: the one writer of `inputs` is the machine.
          const b = readFileSync(twin);
          const at = b.readUInt32LE(12) + 244;
          const head = b.readUInt32LE(at);
          const record = Buffer.alloc(32);
          for (const [i, v] of [3, 1 << 8, 1].entries()) record.writeUInt32LE(v, i * 4);
          const next = Buffer.alloc(4);
          next.writeUInt32LE(head + 1);
          const fd = openSync(twin, 'r+');
          writeSync(fd, record, 0, 32, b.readUInt32LE(40) + (head & 255) * 32);
          writeSync(fd, next, 0, 4, at);
          closeSync(fd);
        },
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

  const controls = page.getByRole('button', { name: 'Controls', exact: true });
  await controls.click();
  await expect(page.getByRole('button', { name: 'Door open' })).toHaveAttribute('aria-disabled', 'false');
  await expect(page.getByRole('combobox', { name: 'Speed' })).toBeHidden();
  // On a narrow page the open controls take the place of the views.
  await controls.click();

  await page.getByRole('button', { name: 'Screen', exact: true }).click();
  const pad = page.locator('.touchpad');
  await expect(pad).toBeVisible();
  const before = machine.commands();
  await pad.focus();
  await page.keyboard.press('Enter');
  await expect.poll(() => machine.commands()).toBe(before + 2);

  await page.getByRole('button', { name: 'Instruments', exact: true }).click();
  await expect(page.locator('.inst-tag[data-live]')).toHaveText('Real firmware');
});

const RESTART = { name: 'Restart the printer', includeHidden: true } as const;

test('restarts the printer', async ({ page, machine }) => {
  await openLive(page, machine);
  const before = machine.commands();
  await page.locator('button.more').click();
  await page.getByRole('button', RESTART).click();
  await expect.poll(() => machine.commands()).toBe(before + 1);
  // AD5M_CMD_RESET
  expect(machine.lastCommand()).toBe(7);
});

test('shows and takes out a stick that the page did not put in', async ({ page, machine }) => {
  machine.plug();
  await openLive(page, machine);
  const [stick, text] = [page.locator('.usb button').first(), page.locator('.usb .why')];
  await page.locator('button.more').click();
  await expect(stick).toHaveText('USB stick in');
  await expect(stick).toHaveAttribute('aria-pressed', 'true');
  await expect(text).toContainText('from --usb, or from another page');
  await stick.click();
  await expect(stick).toHaveAttribute('aria-pressed', 'false');
  await expect(text).toBeEmpty();
  expect(machine.lastCommand()).toBe(3);

  // Put in by another page while this one is open.
  machine.plug();
  await expect(stick).toHaveAttribute('aria-pressed', 'true');
  await expect(text).toContainText('from another page or the instruments');

  // The connection is lost and back; the address is kept over a reload.
  await machine.again();
  await expect(page.locator('.ended')).toBeVisible();
  await page.reload();
  await expect(page.locator('#source')).toContainText('Real firmware, native', { timeout: 60_000 });
  await expect(stick).toHaveAttribute('aria-pressed', 'true');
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
  ['the end of the machine', 'SIGTERM', 'The machine has ended.'],
  ['a lost connection', 'SIGKILL', 'The connection was lost.'],
] as const) {
  test(`${name} is shown over the last picture`, async ({ page, machine }) => {
    await openLive(page, machine);
    machine.bridge.kill(signal);
    await expect(page.locator('.ended')).toContainText(text);
    await expect(page.locator('#source')).toContainText('Machine stopped');
    await expect(page.locator('.tag:not([data-live]):visible')).toBeVisible();
    await page.getByRole('button', { name: 'Screen', exact: true }).click();
    await expect(page.locator('#hint')).toHaveText('The machine has stopped. It does not react to touch.');
    await expect(page.getByRole('button', { name: 'Door open', includeHidden: true })).toHaveAttribute('aria-disabled', 'true');
    const pad = page.locator('.touchpad');
    await expect(pad).toBeVisible();
    await pad.focus();
    await page.keyboard.press('Enter');
    await page.waitForTimeout(300);
    expect(await page.locator('#view').getAttribute('data-touch')).toBeNull();
    await page.getByRole('button', { name: 'Instruments', exact: true }).click();
    await expect(page.locator('.inst-tag:not([data-live])')).toHaveText('Machine stopped');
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
  await expect(page.locator('#source')).toContainText('does not connect to a machine on this computer', { timeout: 60_000 });
  await expect(page.locator('#source')).toContainText('Simulated run');
  expect(page.url()).toBe('http://twin.example/');
  expect(sockets).toEqual([]);
});
