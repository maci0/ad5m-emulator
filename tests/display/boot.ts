// Boots the stock kernel and UI from a local eMMC image and looks at the screen.
//
// Usage: bun tests/display/boot.ts IMAGE OUT_DIR [options] [-- QEMU_ARGS]
//   --seconds N      end, with a picture; default 60
//   --shot T         a picture at that time, again for more
//   --tap T:X,Y      press for 0.5 s at T, again for more
//   --after-ui       times count from the first picture of the UI
//   --qemu FILE      default AD5M_QEMU, else build/native/qemu-system-arm; qemu-img is beside it
//   --append ARGS    kernel command line
//   --machine PROPS  more machine properties, as KEY=VALUE,...
//
// IMAGE comes from tools/image/build-disk.ts. It is opened with a temporary
// overlay and never written. The kernel, device tree and boot logo are read
// from its first partition with mtools. Times are host seconds since the start.
// Vendor bytes stay in OUT_DIR; keep it in .scratch.
//
// Output: console.log, qemu.log, NNN.png per picture, twin.bin, and one line
// per picture with fb_seq, the boot stage, the number of colours and the
// number of rows that differ from the guest's framebuffer.
// SPDX-License-Identifier: GPL-2.0-or-later

import { mkdirSync, readFileSync, rmSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { numberFrom, parse, run, UsageError } from '../../tools/image/args.ts';
import { AD5M_FB_HEIGHT as H, AD5M_FB_WIDTH as W, Ad5mBootStage } from '../../web/src/twin/layout.gen.ts';
import { mustRun, start, stop } from '../lib/child.ts';
import { QEMU } from '../lib/paths.ts';
import { Qmp } from '../lib/qmp.ts';
import { Twin } from '../lib/twin.ts';
import { now, until } from '../lib/wait.ts';
import { fromImage, tool } from '../usb/files.ts';

const UI_LIMIT = 150;
const PITCH = W * 4;
const FRAME = PITCH * H;
const PAGE = 4096;
const usage = 'usage: bun tests/display/boot.ts IMAGE OUT_DIR [--seconds N] [--shot T]... [--tap T:X,Y]... [--after-ui] [--qemu FILE] [--append ARGS] [--machine PROPS] [-- QEMU_ARGS]';

async function memory(qmp: Qmp, file: string, addr: number, size: number): Promise<Buffer> {
  await qmp.call('pmemsave', { val: addr, size, filename: file });
  return readFileSync(file);
}

/** The UI layer's pixels, found through its registers and page table. */
async function guestFrame(qmp: Qmp, file: string): Promise<Buffer> {
  const word = async (addr: number): Promise<number> => (await memory(qmp, file, addr, 4)).readUInt32LE(0);
  const [pitch, base] = [await word(0x510300c), await word(0x5103010)];
  if (pitch !== PITCH || base % PAGE) throw new Error(`UI layer at 0x${base.toString(16)} with ${pitch} bytes per row`);
  const translated = ((await word(0x2010020)) & 1) !== 0 && !((await word(0x2010030)) & 4);
  const table = await word(0x2010050);
  const pages: number[] = [];
  for (let va = base; va < base + FRAME; va += PAGE) {
    if (!translated) {
      pages.push(va);
      continue;
    }
    const pde = await word(((table & ~0x3fff) >>> 0) + (va >>> 20) * 4);
    const pte = await word(((pde & ~0x3ff) >>> 0) + ((va >>> 12) & 0xff) * 4);
    pages.push((pte & ~0xfff) >>> 0);
  }
  const parts: Buffer[] = [];
  for (let i = 0, j; i < pages.length; i = j) {
    for (j = i + 1; j < pages.length && pages[j] === pages[i]! + (j - i) * PAGE;) j++;
    parts.push(await memory(qmp, file, pages[i]!, (j - i) * PAGE));
  }
  return Buffer.concat(parts);
}

/**
 * How many rows of the scanout copy differ from guest memory. Writes after the
 * last frame are legitimately missing, so the best of several stops counts.
 */
async function staleRows(qmp: Qmp, twin: Twin, file: string): Promise<number> {
  let best = H;
  for (let i = 0; i < 6 && best; i++) {
    if (i) await Bun.sleep(300);
    await qmp.call('stop');
    const guest = await guestFrame(qmp, file);
    const shown = Buffer.from(twin.bytes.slice(twin.head.off_fb, twin.head.off_fb + FRAME));
    await qmp.call('cont');
    let bad = 0;
    for (let at = 0; at < FRAME; at += PITCH) if (guest.compare(shown, at, at + PITCH, at, at + PITCH)) bad++;
    best = Math.min(best, bad);
  }
  return best;
}

async function picture(qmp: Qmp, twin: Twin, out: string, at: number): Promise<string> {
  const png = join(out, `${String(Math.floor(at)).padStart(3, '0')}.png`);
  let refused = '';
  await qmp.call('screendump', { filename: png, format: 'png' }).catch((e: unknown) => (refused = ` ${String(e)}`));
  const s = await twin.state();
  const pixels = new Uint32Array(twin.bytes.slice(twin.head.off_fb, twin.head.off_fb + FRAME).buffer);
  return `${basename(png)} virtual ${(s.vtime_ns / 1e9).toFixed(1)} s, stage ${s.boot_stage}, fb_seq ${s.fb_seq}, ${new Set(pixels).size} colours, `
    + `backlight ${s.lcd_backlight.toFixed(2)}${refused}, ${await staleRows(qmp, twin, join(out, 'mem'))} stale rows`;
}

type Step = { at: number } & ({ kind: 'shot' } | { kind: 'down' | 'up'; x: number; y: number });

function taps(all: readonly string[]): Step[] {
  return all.flatMap((text): Step[] => {
    const parts = /^([^:]+):(\d+),(\d+)$/.exec(text);
    if (!parts) throw new UsageError(`--tap T:X,Y, not ${text}`);
    const [at, x, y] = parts.slice(1).map(numberFrom) as [number, number, number];
    return [{ at, kind: 'down', x, y }, { at: at + 0.5, kind: 'up', x, y }];
  });
}

await run(usage, async (args) => {
  const split = args.includes('--') ? args.indexOf('--') : args.length;
  const { values: o, positionals } = parse({
    args: args.slice(0, split), allowPositionals: true,
    options: {
      seconds: { type: 'string', default: '60' }, tap: { type: 'string', multiple: true, default: [] }, shot: { type: 'string', multiple: true, default: [] },
      append: { type: 'string' }, machine: { type: 'string' }, 'after-ui': { type: 'boolean' }, qemu: { type: 'string', default: QEMU },
    },
  });
  if (positionals.length !== 2) throw new UsageError('IMAGE and OUT_DIR are needed');
  const [image, out] = positionals.map((path) => resolve(path)) as [string, string];
  const shots = [...o.shot, o.seconds].map((at): Step => ({ at: numberFrom(at), kind: 'shot' }));
  const steps = [...shots, ...taps(o.tap)].sort((a, b) => a.at - b.at);

  mkdirSync(out, { recursive: true });
  const at = (name: string): string => join(out, name);
  for (const name of ['twin.bin', 'qmp']) rmSync(at(name), { force: true });
  const [kernel, tree, logo] = fromImage(image, out, 'uImage', 'sunxi.dtb', 'bootlogo.bmp') as [string, string, string];
  // The card model wants a power of two; the guest sees unused space.
  tool([join(dirname(o.qemu), 'qemu-img'), 'create', '-q', '-f', 'qcow2', '-F', 'raw', '-b', image, at('disk.qcow2'), '8G'], undefined, 30);

  let began = now();
  const qemu = start([
    o.qemu, '-M', `ad5m,twin=${at('twin.bin')}${o.machine ? `,${o.machine}` : ''}`, '-display', 'none',
    '-global', `t113-de.boot-logo=${logo}`, '-kernel', kernel, '-dtb', tree, '-drive', `file=${at('disk.qcow2')},if=sd,format=qcow2,index=0`,
    '-serial', `file:${at('console.log')}`, '-qmp', `unix:${at('qmp')},server=on,wait=off`, '-d', 'guest_errors', '-D', at('qemu.log'),
    ...args.slice(split + 1), ...(o.append === undefined ? [] : ['-append', o.append]),
  ]);
  try {
    const alive = mustRun(qemu);
    const qmp = await Qmp.open(at('qmp'), 20, alive);
    const twin = await Twin.open(at('twin.bin'), 10, alive);
    if (o['after-ui']) {
      await until('picture of the UI', async () => {
        alive();
        return (await twin.state()).boot_stage >= Ad5mBootStage.AD5M_STAGE_UI;
      }, UI_LIMIT, 0.5);
      console.log(`picture after ${(now() - began).toFixed(1)} s`);
      began = now();
    }
    for (const step of steps) {
      while (now() - began < step.at) {
        alive();
        await Bun.sleep(50);
      }
      let told: string;
      if (step.kind === 'shot') {
        told = await picture(qmp, twin, out, step.at);
      } else {
        await twin.command('TOUCH', [step.x, step.y, step.kind === 'down' ? 1 : 0]);
        told = `${step.kind} (${step.x}, ${step.y})`;
      }
      console.log(`${step.at.toFixed(1).padStart(6)} s  ${told}`);
    }
    qmp.close();
  } finally {
    await stop(qemu);
  }
  return 0;
});
